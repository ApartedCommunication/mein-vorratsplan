// Geschäftslogik: Preise, Bestellungen, Aufteilung auf Lieferanten, Übersicht.
import { randomBytes } from 'node:crypto';
import { all, get, run, tx, log } from './db.js';
import { queueMail } from './mail.js';

export const RULES = {
  freeShippingFrom: 8000,   // ab 80 € versandfrei
  shipping: 590,
  express: 690,
  packDiscountPct: 5,
  minPackLines: 3,          // Paketrabatt nur bei echten Paketen
  maxQty: 200,
};

const eur = c => (c / 100).toFixed(2).replace('.', ',') + ' €';
const httpErr = (status, message) => Object.assign(new Error(message), { status });

// ---------- Katalog für das Frontend ----------
export function catalog(db) {
  const rows = all(db, `
    SELECT p.id, p.price_cents, p.gf_extra_cents, p.active,
           COALESCE((SELECT SUM(o.stock) FROM offers o JOIN suppliers s ON s.id=o.supplier_id AND s.active=1
                     WHERE o.product_id=p.id),0) AS stock
    FROM products p`);
  return {
    rules: { freeShippingFrom: RULES.freeShippingFrom / 100, shipping: RULES.shipping / 100, express: RULES.express / 100 },
    products: rows.map(r => ({ id: r.id, p: r.price_cents / 100, gf: r.gf_extra_cents / 100, ok: !!r.active && r.stock > 0 })),
  };
}

// ---------- Preis aus Warenkorb berechnen (nie dem Browser trauen) ----------
// cart = { items: {id: qty}, pack: { label, lines: [{id, q, gf}] } | null }
export function price(db, cart, shippingMethod = 'std') {
  const lines = [];
  const prod = db.prepare('SELECT * FROM products WHERE id=? AND active=1');
  const add = (id, q, inPack, gf) => {
    q = Math.floor(Number(q));
    if (!Number.isFinite(q) || q <= 0) return;
    if (q > RULES.maxQty) throw httpErr(400, `Menge zu groß: ${id}`);
    const p = prod.get(String(id));
    if (!p) throw httpErr(409, `Artikel nicht mehr verfügbar: ${id}`);
    const glutenfrei = gf && p.gf_extra_cents > 0 ? 1 : 0;
    const unit = p.price_cents + (glutenfrei ? p.gf_extra_cents : 0);
    lines.push({ product_id: p.id, name: p.name + (glutenfrei ? ' (glutenfrei)' : ''), qty: q, unit_cents: unit,
      in_pack: inPack ? 1 : 0, glutenfrei, line_cents: unit * q, vat_rate: p.vat_rate });
  };
  const packLines = Array.isArray(cart?.pack?.lines) ? cart.pack.lines : [];
  for (const l of packLines) add(l.id, l.q, true, !!l.gf);
  for (const [id, q] of Object.entries(cart?.items || {})) add(id, q, false, false);
  if (!lines.length) throw httpErr(400, 'Warenkorb ist leer');

  const subtotal = lines.reduce((s, l) => s + l.line_cents, 0);
  const packSub = lines.filter(l => l.in_pack).reduce((s, l) => s + l.line_cents, 0);
  const isPack = lines.filter(l => l.in_pack).length >= RULES.minPackLines;
  const discount = isPack ? packSub - Math.round(packSub * (100 - RULES.packDiscountPct) / 100) : 0;
  const goods = subtotal - discount;
  const shipping = (goods >= RULES.freeShippingFrom ? 0 : RULES.shipping) + (shippingMethod === 'exp' ? RULES.express : 0);
  return { lines, subtotal, discount, shipping, total: goods + shipping, packLabel: isPack ? String(cart.pack.label || 'Vorratspaket').slice(0, 120) : null };
}

// ---------- Bestellung anlegen ----------
const ADDR_FIELDS = ['vn', 'nn', 'st', 'az', 'pl', 'or', 'em', 'te', 'an'];
export function cleanAddress(a = {}) {
  const o = {};
  for (const k of ADDR_FIELDS) o[k] = String(a[k] ?? '').trim().slice(0, 120);
  if (!o.vn || !o.nn || !o.st || !/^\d{5}$/.test(o.pl) || !o.or) throw httpErr(400, 'Adresse unvollständig');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.em)) throw httpErr(400, 'E-Mail ungültig');
  return o;
}

export function newOrderNumber() {
  const d = new Date();
  return `MV-${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}-${randomBytes(3).toString('hex').toUpperCase()}`;
}

export function createOrder(db, { cart, address, shipping = 'std', payment }) {
  const addr = cleanAddress(address);
  const ship = shipping === 'exp' ? 'exp' : 'std';
  const pr = price(db, cart, ship);
  return tx(db, () => {
    const number = newOrderNumber();
    const { lastInsertRowid: id } = run(db, `INSERT INTO orders
      (number,email,phone,address_json,shipping_method,payment_method,package_label,subtotal_cents,discount_cents,shipping_cents,total_cents)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      number, addr.em, addr.te || null, JSON.stringify(addr), ship, String(payment).slice(0, 40), pr.packLabel,
      pr.subtotal, pr.discount, pr.shipping, pr.total);
    const ins = db.prepare(`INSERT INTO order_items (order_id,product_id,name,qty,unit_cents,in_pack,glutenfrei,line_cents,vat_rate)
      VALUES (?,?,?,?,?,?,?,?,?)`);
    for (const l of pr.lines) ins.run(id, l.product_id, l.name, l.qty, l.unit_cents, l.in_pack, l.glutenfrei, l.line_cents, l.vat_rate);
    log(db, `Bestellung angelegt (${payment}), ${eur(pr.total)}`, { order_id: Number(id) });
    return { id: Number(id), number, ...pr };
  });
}

export const orderByNumber = (db, number) => get(db, 'SELECT * FROM orders WHERE number=?', number);

// ---------- Zahlung eingegangen → auf Lieferanten aufteilen ----------
export function markPaid(db, orderId, via = 'Zahlung') {
  const o = get(db, 'SELECT * FROM orders WHERE id=?', orderId);
  if (!o) throw httpErr(404, 'Bestellung nicht gefunden');
  if (o.status !== 'wartet_zahlung') return o; // doppelte Webhooks ignorieren
  tx(db, () => {
    run(db, "UPDATE orders SET status='bezahlt', paid_at=datetime('now') WHERE id=?", orderId);
    log(db, `${via} eingegangen`, { order_id: orderId });
    routeOrder(db, orderId);
  });
  const fresh = get(db, 'SELECT * FROM orders WHERE id=?', orderId);
  const addr = JSON.parse(fresh.address_json);
  const items = all(db, 'SELECT * FROM order_items WHERE order_id=?', orderId);
  const ful = all(db, 'SELECT f.*, s.kind, s.lead_min, s.lead_max FROM fulfillments f JOIN suppliers s ON s.id=f.supplier_id WHERE order_id=?', orderId);
  queueMail(db, {
    to: fresh.email,
    subject: `Deine Bestellung ${fresh.number} bei Mein Vorratsplan`,
    body: `Hallo ${addr.vn},\n\ndanke für deine Bestellung ${fresh.number}. Wir haben sie an unsere Lieferanten weitergegeben.\n\n`
      + items.map(i => `${i.qty} × ${i.name}  ${eur(i.line_cents)}`).join('\n')
      + `\n\nVersand: ${fresh.shipping_cents ? eur(fresh.shipping_cents) : 'kostenlos'}\nGesamt: ${eur(fresh.total_cents)} (inkl. MwSt.)\n\n`
      + `Deine Bestellung kommt in ${ful.length} ${ful.length === 1 ? 'Paket' : 'Paketen'}. `
      + `Sobald etwas unterwegs ist, bekommst du die Sendungsnummer.\n\nDein Team von Mein Vorratsplan`,
  });
  if (process.env.AUTO_SEND_SUPPLIER_ORDERS === '1') for (const f of ful) sendFulfillment(db, f.id);
  return fresh;
}

// Für jede Position den besten Lieferanten wählen: Hauptlieferant, sonst Ersatz mit Bestand.
export function routeOrder(db, orderId) {
  const items = all(db, 'SELECT * FROM order_items WHERE order_id=?', orderId);
  const offersFor = db.prepare(`SELECT o.*, s.lead_max, s.ship_cost_cents FROM offers o JOIN suppliers s ON s.id=o.supplier_id
    WHERE o.product_id=? AND s.active=1 ORDER BY o.priority, o.cost_cents`);
  const groups = new Map();
  const problems = [];
  for (const it of items) {
    const offers = offersFor.all(it.product_id);
    if (!offers.length) { problems.push({ text: `Kein Lieferant für ${it.name}` }); continue; }
    const pick = offers.find(o => o.stock >= it.qty) || offers[0];
    if (pick.stock < it.qty) problems.push({ text: `Bestand reicht nicht: ${it.name} (${pick.stock} da, ${it.qty} bestellt)`, supplier: pick.supplier_id });
    run(db, 'UPDATE order_items SET supplier_id=?, supplier_sku=?, cost_cents=? WHERE id=?', pick.supplier_id, pick.supplier_sku, pick.cost_cents * it.qty, it.id);
    run(db, "UPDATE offers SET stock=MAX(0,stock-?), updated_at=datetime('now') WHERE id=?", it.qty, pick.id);
    if (!groups.has(pick.supplier_id)) groups.set(pick.supplier_id, pick);
  }
  let shipCost = 0;
  for (const [supplierId, s] of groups) {
    shipCost += s.ship_cost_cents;
    run(db, `INSERT OR IGNORE INTO fulfillments (order_id,supplier_id,status,due_at,note)
      VALUES (?,?,?,datetime('now', ?),?)`, orderId, supplierId, 'offen', `+${workdaysToDays(s.lead_max)} days`, null);
  }
  const cost = get(db, 'SELECT COALESCE(SUM(cost_cents),0) c FROM order_items WHERE order_id=?', orderId).c + shipCost;
  run(db, "UPDATE orders SET status='in_arbeit', cost_cents=? WHERE id=?", cost, orderId);
  log(db, `Aufgeteilt auf ${groups.size} Lieferant${groups.size === 1 ? '' : 'en'}: ${[...groups.keys()].join(', ')}`, { order_id: orderId });
  for (const p of problems) {
    log(db, 'Problem: ' + p.text, { order_id: orderId });
    if (p.supplier) run(db, "UPDATE fulfillments SET status='problem', note=? WHERE order_id=? AND supplier_id=?", p.text, orderId, p.supplier);
  }
}
const workdaysToDays = wd => wd + Math.floor((wd + 4) / 5) * 2;

// ---------- Lieferauftrag: Text und CSV für den Lieferanten ----------
export function fulfillmentDoc(db, fid) {
  const f = get(db, 'SELECT * FROM fulfillments WHERE id=?', fid);
  if (!f) throw httpErr(404, 'Lieferauftrag nicht gefunden');
  const o = get(db, 'SELECT * FROM orders WHERE id=?', f.order_id);
  const s = get(db, 'SELECT * FROM suppliers WHERE id=?', f.supplier_id);
  const a = JSON.parse(o.address_json);
  const items = all(db, 'SELECT * FROM order_items WHERE order_id=? AND supplier_id=?', o.id, f.supplier_id);
  const ref = `${o.number}-${f.supplier_id.toUpperCase()}`;
  const csvEsc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = ['Referenz;Artikelnummer;Bezeichnung;Menge;Name;Strasse;Zusatz;PLZ;Ort;Land;Telefon']
    .concat(items.map(i => [ref, i.supplier_sku, i.name, i.qty, `${a.vn} ${a.nn}`, a.st, a.az, a.pl, a.or, 'DE', a.te].map(csvEsc).join(';')))
    .join('\r\n');
  const text = `Guten Tag${s.name ? ' ' + s.name : ''},\n\nbitte liefern Sie folgende Dropshipping-Bestellung neutral (Absender: Mein Vorratsplan) direkt an unsere Kundin:\n\n`
    + `Referenz: ${ref}\nVersand: ${o.shipping_method === 'exp' ? 'EXPRESS' : 'Standard'}\n\n`
    + items.map(i => `${i.qty} × ${i.supplier_sku}  ${i.name}`).join('\n')
    + `\n\nLieferadresse:\n${a.vn} ${a.nn}\n${a.st}${a.az ? '\n' + a.az : ''}\n${a.pl} ${a.or}\nDeutschland${a.te ? '\nTel. ' + a.te : ''}\n\n`
    + `Bitte bestätigen Sie den Auftrag und schicken Sie uns die Sendungsnummer.\n\nVielen Dank\nMein Vorratsplan`;
  return { f, o, s, ref, csv, text, subject: `Bestellung ${ref}`, items };
}

export function sendFulfillment(db, fid) {
  const d = fulfillmentDoc(db, fid);
  if (!['offen', 'problem'].includes(d.f.status)) throw httpErr(409, 'Lieferauftrag wurde schon gesendet');
  if (d.s.order_channel === 'email' || d.s.order_channel === 'csv') {
    if (!d.s.email) throw httpErr(400, `Für ${d.s.name} ist keine Bestell-E-Mail hinterlegt`);
    queueMail(db, { to: d.s.email, subject: d.subject, body: d.text, attachment_name: `${d.ref}.csv`, attachment: d.csv, fulfillment_id: fid });
  }
  run(db, "UPDATE fulfillments SET status='gesendet', sent_at=datetime('now') WHERE id=?", fid);
  log(db, `Lieferauftrag an ${d.s.name} gesendet`, { order_id: d.o.id, supplier_id: d.s.id });
  return d;
}

const FUL_NEXT = {
  bestaetigt: ['gesendet', 'problem'],
  versendet: ['offen', 'gesendet', 'bestaetigt', 'problem'],
  problem: ['offen', 'gesendet', 'bestaetigt'],
  storniert: ['offen', 'gesendet', 'bestaetigt', 'problem'],
  gesendet: ['offen', 'problem'],
};
export function updateFulfillment(db, fid, { status, carrier, tracking, note }) {
  const f = get(db, 'SELECT * FROM fulfillments WHERE id=?', fid);
  if (!f) throw httpErr(404, 'Lieferauftrag nicht gefunden');
  if (!FUL_NEXT[status]?.includes(f.status)) throw httpErr(409, `Von „${f.status}“ geht es nicht zu „${status}“`);
  if (status === 'versendet' && !tracking) throw httpErr(400, 'Sendungsnummer fehlt');
  const col = { bestaetigt: 'confirmed_at', versendet: 'shipped_at', gesendet: 'sent_at' }[status];
  run(db, `UPDATE fulfillments SET status=?, carrier=COALESCE(?,carrier), tracking=COALESCE(?,tracking), note=COALESCE(?,note)
    ${col ? `, ${col}=datetime('now')` : ''} WHERE id=?`, status, carrier || null, tracking || null, note || null, fid);
  const s = get(db, 'SELECT name FROM suppliers WHERE id=?', f.supplier_id);
  log(db, `Lieferauftrag ${s.name}: ${status}${tracking ? ` (${carrier || ''} ${tracking})` : ''}${note ? ' – ' + note : ''}`, { order_id: f.order_id, supplier_id: f.supplier_id });
  if (status === 'versendet') {
    const o = get(db, 'SELECT * FROM orders WHERE id=?', f.order_id);
    const a = JSON.parse(o.address_json);
    const items = all(db, 'SELECT qty,name FROM order_items WHERE order_id=? AND supplier_id=?', o.id, f.supplier_id);
    queueMail(db, { to: o.email, subject: `Deine Bestellung ${o.number} ist unterwegs`,
      body: `Hallo ${a.vn},\n\nein Paket deiner Bestellung ist unterwegs:\n\n${items.map(i => `${i.qty} × ${i.name}`).join('\n')}\n\nSendungsnummer: ${carrier ? carrier + ' ' : ''}${tracking}\n\nDein Team von Mein Vorratsplan` });
  }
  refreshOrderStatus(db, f.order_id);
}

export function refreshOrderStatus(db, orderId) {
  const o = get(db, 'SELECT status FROM orders WHERE id=?', orderId);
  if (['wartet_zahlung', 'storniert'].includes(o.status)) return;
  const fs = all(db, "SELECT status FROM fulfillments WHERE order_id=? AND status<>'storniert'", orderId);
  const shipped = fs.filter(f => f.status === 'versendet').length;
  const st = fs.length && shipped === fs.length ? 'versendet' : shipped ? 'teilversendet' : 'in_arbeit';
  if (st !== o.status) run(db, 'UPDATE orders SET status=? WHERE id=?', st, orderId);
}

export function cancelOrder(db, orderId, reason = '') {
  tx(db, () => {
    run(db, "UPDATE orders SET status='storniert' WHERE id=?", orderId);
    run(db, "UPDATE fulfillments SET status='storniert' WHERE order_id=? AND status<>'versendet'", orderId);
    log(db, 'Bestellung storniert' + (reason ? ': ' + reason : ''), { order_id: orderId });
  });
}

// ---------- Lieferanten-Bestand und EK importieren (CSV: Artikelnummer;Bestand;EK) ----------
export function importSupplierCsv(db, supplierId, csv) {
  const s = get(db, 'SELECT * FROM suppliers WHERE id=?', supplierId);
  if (!s) throw httpErr(404, 'Lieferant nicht gefunden');
  const lines = String(csv).replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim());
  const sep = (lines[0] || '').includes(';') ? ';' : ',';
  const head = lines[0].toLowerCase().split(sep).map(h => h.replace(/"/g, '').trim());
  const ix = names => head.findIndex(h => names.includes(h));
  const iSku = ix(['sku', 'artikelnummer', 'artikelnr', 'art.-nr.', 'ean']);
  const iStock = ix(['bestand', 'stock', 'menge', 'qty', 'lagerbestand']);
  const iCost = ix(['ek', 'preis', 'einkaufspreis', 'cost', 'price', 'netto']);
  if (iSku < 0 || (iStock < 0 && iCost < 0)) throw httpErr(400, 'Spalten erwartet: Artikelnummer; Bestand; EK');
  const upd = db.prepare(`UPDATE offers SET stock=COALESCE(?,stock), cost_cents=COALESCE(?,cost_cents), updated_at=datetime('now')
    WHERE supplier_id=? AND supplier_sku=?`);
  let matched = 0, unknown = 0;
  tx(db, () => {
    for (const l of lines.slice(1)) {
      const c = l.split(sep).map(v => v.replace(/^"|"$/g, '').trim());
      const stock = iStock >= 0 && c[iStock] !== '' ? parseInt(c[iStock], 10) : null;
      const cost = iCost >= 0 && c[iCost] !== '' ? Math.round(parseFloat(c[iCost].replace(',', '.')) * 100) : null;
      const r = upd.run(Number.isFinite(stock) ? stock : null, Number.isFinite(cost) ? cost : null, supplierId, c[iSku]);
      r.changes ? matched++ : unknown++;
    }
    run(db, "UPDATE suppliers SET feed_synced_at=datetime('now') WHERE id=?", supplierId);
    log(db, `Bestandsabgleich: ${matched} Artikel aktualisiert, ${unknown} unbekannt`, { supplier_id: supplierId });
  });
  return { matched, unknown };
}

export async function syncFeeds(db) {
  for (const s of all(db, "SELECT * FROM suppliers WHERE active=1 AND feed_url IS NOT NULL AND feed_url<>''")) {
    try {
      const r = await fetch(s.feed_url, { signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      importSupplierCsv(db, s.id, await r.text());
    } catch (e) { log(db, `Bestandsabgleich fehlgeschlagen: ${e.message}`, { supplier_id: s.id }); }
  }
}

// ---------- Übersicht: was braucht heute Aufmerksamkeit ----------
export function dashboard(db) {
  const todo = [];
  const push = (level, text, link, action) => todo.push({ level, text, link, action });

  for (const f of all(db, `SELECT f.id, f.status, f.note, f.due_at, f.sent_at, o.number, s.name supplier
      FROM fulfillments f JOIN orders o ON o.id=f.order_id JOIN suppliers s ON s.id=f.supplier_id
      WHERE f.status IN ('offen','gesendet','bestaetigt','problem') ORDER BY f.id`)) {
    const link = `#bestellung-${f.number}`;
    if (f.status === 'problem') push('rot', `${f.number}: ${f.supplier} – ${f.note || 'Problem gemeldet'}`, link);
    else if (f.status === 'offen') push('gelb', `${f.number}: Lieferauftrag an ${f.supplier} noch nicht gesendet`, link, { send: f.id });
    else if (f.due_at && f.due_at < nowSql()) push('rot', `${f.number}: ${f.supplier} hat bis ${fmtDate(f.due_at)} nicht versendet`, link);
    else if (f.status === 'gesendet' && f.sent_at < ago(1)) push('gelb', `${f.number}: ${f.supplier} hat seit über einem Tag nicht bestätigt`, link);
  }
  for (const o of all(db, `SELECT DISTINCT o.number FROM orders o JOIN order_items i ON i.order_id=o.id
      WHERE o.status NOT IN ('wartet_zahlung','storniert','versendet') AND i.supplier_id IS NULL`))
    push('rot', `${o.number}: Artikel ohne Lieferant, bitte von Hand bestellen`, `#bestellung-${o.number}`);
  for (const o of all(db, "SELECT number, payment_method, created_at FROM orders WHERE status='wartet_zahlung' AND created_at < ?", ago(3)))
    push('gelb', `${o.number}: wartet seit ${fmtDate(o.created_at)} auf Zahlung (${o.payment_method})`, `#bestellung-${o.number}`);
  for (const o of all(db, "SELECT number, total_cents, cost_cents FROM orders WHERE status NOT IN ('wartet_zahlung','storniert') AND cost_cents>0 AND created_at > ?", ago(14))) {
    const m = margin(db, o.number);
    if (m.pct < 15) push(m.pct < 0 ? 'rot' : 'gelb', `${o.number}: Marge nur ${m.pct.toFixed(0)} % (${eur(m.cents)})`, `#bestellung-${o.number}`);
  }
  for (const p of all(db, `SELECT p.id, p.name, COALESCE(SUM(o.stock),0) stock, COUNT(o.id) n FROM products p
      LEFT JOIN offers o ON o.product_id=p.id WHERE p.active=1 GROUP BY p.id HAVING n=0 OR stock<5 ORDER BY stock`))
    push(p.n ? 'gelb' : 'rot', p.n ? `${p.name}: nur noch ${p.stock} auf Lager` : `${p.name}: kein Lieferant hinterlegt`, `#produkt-${p.id}`);
  for (const s of all(db, "SELECT id,name FROM suppliers WHERE active=1 AND feed_url<>'' AND (feed_synced_at IS NULL OR feed_synced_at < ?)", ago(1)))
    push('gelb', `${s.name}: Bestand seit über 24 h nicht abgeglichen`, `#lieferant-${s.id}`);

  const since = ago(7);
  const week = get(db, `SELECT COUNT(*) n, COALESCE(SUM(total_cents),0) umsatz FROM orders WHERE status NOT IN ('wartet_zahlung','storniert') AND paid_at > ?`, since);
  const weekOrders = all(db, `SELECT number FROM orders WHERE status NOT IN ('wartet_zahlung','storniert') AND paid_at > ?`, since);
  const weekMargin = weekOrders.reduce((s, o) => s + margin(db, o.number).cents, 0);
  const counts = Object.fromEntries(all(db, 'SELECT status, COUNT(*) n FROM orders GROUP BY status').map(r => [r.status, r.n]));
  const order = { rot: 0, gelb: 1 };
  todo.sort((a, b) => order[a.level] - order[b.level]);
  return { todo, kpi: { bestellungen7: week.n, umsatz7: week.umsatz, marge7: weekMargin, offen: (counts.in_arbeit || 0) + (counts.teilversendet || 0) + (counts.bezahlt || 0), wartetZahlung: counts.wartet_zahlung || 0 }, counts, suppliers: supplierStats(db) };
}

export function margin(db, number) {
  const o = orderByNumber(db, number);
  const items = all(db, 'SELECT line_cents, in_pack, vat_rate FROM order_items WHERE order_id=?', o.id);
  // Netto-Umsatz: Rabatt anteilig auf Paket-Positionen, Versand mit 19 %
  const packSub = items.filter(i => i.in_pack).reduce((s, i) => s + i.line_cents, 0) || 1;
  const net = items.reduce((s, i) => s + (i.line_cents - (i.in_pack ? o.discount_cents * i.line_cents / packSub : 0)) / (1 + i.vat_rate / 100), 0)
    + o.shipping_cents / 1.19;
  const cents = Math.round(net - o.cost_cents);
  return { net: Math.round(net), cost: o.cost_cents, cents, pct: net ? cents / net * 100 : 0 };
}

export function supplierStats(db) {
  return all(db, `SELECT s.id, s.name, s.kind, s.active, s.order_channel, s.email, s.feed_synced_at,
      COUNT(f.id) auftraege,
      SUM(f.status IN ('offen','gesendet','bestaetigt')) offen,
      SUM(f.status='problem') probleme,
      SUM(f.status='versendet') versendet,
      SUM(f.status='versendet' AND f.shipped_at<=f.due_at) puenktlich,
      AVG(CASE WHEN f.status='versendet' THEN julianday(f.shipped_at)-julianday(f.sent_at) END) tage,
      (SELECT COUNT(*) FROM offers o WHERE o.supplier_id=s.id) artikel
    FROM suppliers s LEFT JOIN fulfillments f ON f.supplier_id=s.id AND f.id IN
      (SELECT id FROM fulfillments WHERE sent_at > datetime('now','-30 days') OR status IN ('offen','problem'))
    GROUP BY s.id ORDER BY s.kind, s.name`).map(r => ({
      ...r,
      ampel: !r.active ? 'grau' : r.probleme ? 'rot' : r.versendet && r.puenktlich / r.versendet < 0.9 ? 'gelb' : 'gruen',
    }));
}

const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const ago = days => new Date(Date.now() - days * 864e5).toISOString().replace('T', ' ').slice(0, 19);
const fmtDate = s => { const d = new Date(s.replace(' ', 'T') + 'Z'); return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' }); };
