// Mein Vorratsplan – Shop-Server. Liefert die Seite aus und stellt Shop- und Admin-API bereit.
// Start: node server.js   (Einstellungen in .env, siehe .env.example)
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync, createReadStream } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { openDb, all, get, run, log } from './db.js';
import { seed } from './seed.js';
import * as shop from './shop.js';
import { createCheckout, verifyWebhook, stripeMethods } from './stripe.js';
import { deliver } from './mail.js';

// .env einlesen (ohne Zusatzpaket)
const envFile = new URL('./.env', import.meta.url).pathname;
if (existsSync(envFile)) for (const l of readFileSync(envFile, 'utf8').split('\n')) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}

const PORT = Number(process.env.PORT || 8787);
const ROOT = new URL('..', import.meta.url).pathname;
const ADMIN_DIR = new URL('./admin', import.meta.url).pathname;
const SECRET = process.env.SESSION_SECRET || randomBytes(32).toString('hex');
const FAKE_PAY = process.env.DEV_FAKE_PAYMENTS === '1';

export const db = openDb();
seed(db);

// ---------- kleine Hilfen ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json' };
const PUBLIC = /^\/(index\.html|obj\/[\w.-]+|life\/[\w.-]+|fotos\/[\w.-]+)$/;

function send(res, status, data, headers = {}) {
  const body = typeof data === 'string' ? data : JSON.stringify(data);
  res.writeHead(status, { 'content-type': typeof data === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(body);
}
async function readBody(req, limit = 2e6) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > limit) throw Object.assign(new Error('Anfrage zu groß'), { status: 413 }); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}
const json = async req => { const t = await readBody(req); try { return t ? JSON.parse(t) : {}; } catch { throw Object.assign(new Error('Ungültiges JSON'), { status: 400 }); } };
const baseUrl = req => process.env.PUBLIC_URL || `http://${req.headers.host}`;

function serveFile(res, file) {
  res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': extname(file) === '.html' ? 'no-cache' : 'public, max-age=86400' });
  createReadStream(file).pipe(res);
}

// ---------- Admin-Anmeldung (ein Passwort, signiertes Cookie, 12 h gültig) ----------
const sign = v => createHmac('sha256', SECRET).update(v).digest('hex');
function isAdmin(req) {
  const c = Object.fromEntries((req.headers.cookie || '').split(';').map(s => s.trim().split('=')));
  const [exp, sig] = (c.mv_admin || '').split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const a = Buffer.from(sig), b = Buffer.from(sign(exp));
  return a.length === b.length && timingSafeEqual(a, b);
}
const tries = new Map();
function login(req, res, password) {
  const ip = req.socket.remoteAddress, t = tries.get(ip) || { n: 0, at: 0 };
  if (t.n >= 5 && Date.now() - t.at < 15 * 60e3) return send(res, 429, { error: 'Zu viele Versuche, bitte 15 Minuten warten' });
  const pw = process.env.ADMIN_PASSWORD;
  const ok = pw && password && Buffer.byteLength(pw) === Buffer.byteLength(String(password)) && timingSafeEqual(Buffer.from(pw), Buffer.from(String(password)));
  if (!ok) { tries.set(ip, { n: t.n + 1, at: Date.now() }); return send(res, 401, { error: pw ? 'Passwort falsch' : 'ADMIN_PASSWORD ist nicht gesetzt' }); }
  tries.delete(ip);
  const exp = String(Date.now() + 12 * 3600e3);
  const secure = baseUrl(req).startsWith('https') ? '; Secure' : '';
  send(res, 200, { ok: true }, { 'set-cookie': `mv_admin=${exp}.${sign(exp)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secure}` });
}

// ---------- Shop-API ----------
async function api(req, res, path) {
  if (req.method === 'GET' && path === '/api/catalog') return send(res, 200, shop.catalog(db));

  if (req.method === 'POST' && path === '/api/checkout') {
    const b = await json(req);
    const payment = String(b.payment || '');
    if (![...stripeMethods, 'Vorkasse'].includes(payment)) throw Object.assign(new Error('Zahlungsart unbekannt'), { status: 400 });
    const order = shop.createOrder(db, { cart: b.cart, address: b.address, shipping: b.shipping, payment });
    order.email = shop.orderByNumber(db, order.number).email;
    if (payment === 'Vorkasse') {
      return send(res, 200, { number: order.number, total: order.total / 100, vorkasse: {
        iban: process.env.BANK_IBAN || 'DE00 0000 0000 0000 0000 00', name: process.env.BANK_NAME || 'Mein Vorratsplan', reference: order.number } });
    }
    if (FAKE_PAY && !process.env.STRIPE_SECRET_KEY) {
      shop.markPaid(db, order.id, 'Testzahlung (DEV_FAKE_PAYMENTS)');
      return send(res, 200, { number: order.number, total: order.total / 100, url: `${baseUrl(req)}/#bestellt-${order.number}` });
    }
    let s;
    try { s = await createCheckout({ order, lines: order.lines, discount: order.discount, shipping: order.shipping, payment, baseUrl: baseUrl(req) }); }
    catch (e) { shop.cancelOrder(db, order.id, 'Zahlung konnte nicht gestartet werden'); throw e; }
    run(db, 'UPDATE orders SET stripe_session=? WHERE id=?', s.id, order.id);
    return send(res, 200, { number: order.number, total: order.total / 100, url: s.url });
  }

  if (req.method === 'POST' && path === '/api/stripe/webhook') {
    const ev = verifyWebhook(await readBody(req), req.headers['stripe-signature']);
    const s = ev.data?.object || {};
    const o = s.client_reference_id && shop.orderByNumber(db, s.client_reference_id);
    if (o) {
      if ((ev.type === 'checkout.session.completed' && s.payment_status === 'paid') || ev.type === 'checkout.session.async_payment_succeeded')
        shop.markPaid(db, o.id, 'Zahlung über Stripe');
      else if (ev.type === 'checkout.session.async_payment_failed') log(db, 'Lastschrift fehlgeschlagen', { order_id: o.id });
      else if (ev.type === 'checkout.session.expired' && o.status === 'wartet_zahlung') shop.cancelOrder(db, o.id, 'Bezahlung abgebrochen');
    }
    return send(res, 200, { received: true });
  }
  return send(res, 404, { error: 'Nicht gefunden' });
}

// ---------- Admin-API ----------
async function adminApi(req, res, path, url) {
  if (req.method === 'POST' && path === '/admin/api/login') return login(req, res, (await json(req)).password);
  if (req.method === 'POST' && path === '/admin/api/logout') return send(res, 200, { ok: true }, { 'set-cookie': 'mv_admin=; Path=/; Max-Age=0' });
  if (!isAdmin(req)) return send(res, 401, { error: 'Bitte anmelden' });
  const m = (re) => path.match(re);
  let r;

  if (req.method === 'GET' && path === '/admin/api/dashboard') return send(res, 200, shop.dashboard(db));

  if (req.method === 'GET' && path === '/admin/api/orders') {
    const st = url.searchParams.get('status'), q = url.searchParams.get('q');
    const rows = all(db, `SELECT o.number, o.status, o.email, o.total_cents, o.cost_cents, o.payment_method, o.created_at, o.package_label,
        json_extract(o.address_json,'$.vn')||' '||json_extract(o.address_json,'$.nn') kunde,
        (SELECT COUNT(*) FROM fulfillments f WHERE f.order_id=o.id) lieferungen,
        (SELECT COUNT(*) FROM fulfillments f WHERE f.order_id=o.id AND f.status='problem') probleme
      FROM orders o WHERE (? IS NULL OR o.status=?) AND (? IS NULL OR o.number LIKE ? OR o.email LIKE ? OR o.address_json LIKE ?)
      ORDER BY o.id DESC LIMIT 300`, st, st, q, `%${q}%`, `%${q}%`, `%${q}%`);
    return send(res, 200, rows.map(o => ({ ...o, marge: o.cost_cents ? shop.margin(db, o.number) : null })));
  }
  if ((r = m(/^\/admin\/api\/orders\/([\w-]+)$/)) && req.method === 'GET') {
    const o = shop.orderByNumber(db, r[1]);
    if (!o) return send(res, 404, { error: 'Bestellung nicht gefunden' });
    return send(res, 200, {
      order: { ...o, address: JSON.parse(o.address_json) },
      items: all(db, 'SELECT i.*, s.name supplier FROM order_items i LEFT JOIN suppliers s ON s.id=i.supplier_id WHERE order_id=?', o.id),
      fulfillments: all(db, 'SELECT f.*, s.name supplier, s.email supplier_email, s.order_channel FROM fulfillments f JOIN suppliers s ON s.id=f.supplier_id WHERE order_id=?', o.id),
      events: all(db, 'SELECT * FROM events WHERE order_id=? ORDER BY id DESC', o.id),
      marge: o.cost_cents ? shop.margin(db, o.number) : null,
    });
  }
  if ((r = m(/^\/admin\/api\/orders\/([\w-]+)\/(paid|cancel)$/)) && req.method === 'POST') {
    const o = shop.orderByNumber(db, r[1]);
    if (!o) return send(res, 404, { error: 'Bestellung nicht gefunden' });
    if (r[2] === 'paid') shop.markPaid(db, o.id, 'Überweisung (von Hand bestätigt)');
    else shop.cancelOrder(db, o.id, (await json(req)).reason);
    return send(res, 200, { ok: true });
  }
  if ((r = m(/^\/admin\/api\/fulfillments\/(\d+)\/send$/)) && req.method === 'POST') { shop.sendFulfillment(db, +r[1]); return send(res, 200, { ok: true }); }
  if ((r = m(/^\/admin\/api\/fulfillments\/(\d+)\/doc$/)) && req.method === 'GET') {
    const d = shop.fulfillmentDoc(db, +r[1]);
    if (url.searchParams.get('csv')) return send(res, 200, d.csv, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${d.ref}.csv"` });
    return send(res, 200, { ref: d.ref, subject: d.subject, text: d.text, to: d.s.email });
  }
  if ((r = m(/^\/admin\/api\/fulfillments\/(\d+)$/)) && req.method === 'POST') { shop.updateFulfillment(db, +r[1], await json(req)); return send(res, 200, { ok: true }); }

  if (req.method === 'GET' && path === '/admin/api/products') {
    return send(res, 200, {
      products: all(db, 'SELECT * FROM products ORDER BY category, name'),
      offers: all(db, 'SELECT o.*, s.name supplier FROM offers o JOIN suppliers s ON s.id=o.supplier_id ORDER BY product_id, priority'),
      suppliers: all(db, 'SELECT id, name FROM suppliers ORDER BY name'),
    });
  }
  if ((r = m(/^\/admin\/api\/products\/([\w-]+)$/)) && req.method === 'POST') {
    const b = await json(req);
    const p = get(db, 'SELECT * FROM products WHERE id=?', r[1]);
    if (!p) return send(res, 404, { error: 'Produkt nicht gefunden' });
    const price = b.price_cents != null ? Math.round(+b.price_cents) : p.price_cents;
    if (!(price >= 0)) return send(res, 400, { error: 'Preis ungültig' });
    run(db, "UPDATE products SET price_cents=?, active=?, vat_rate=?, updated_at=datetime('now') WHERE id=?", price, b.active != null ? (b.active ? 1 : 0) : p.active, [7, 19].includes(+b.vat_rate) ? +b.vat_rate : p.vat_rate, p.id);
    return send(res, 200, { ok: true });
  }
  if (path === '/admin/api/offers' && req.method === 'POST') {
    const b = await json(req);
    if (!get(db, 'SELECT 1 FROM products WHERE id=?', b.product_id) || !get(db, 'SELECT 1 FROM suppliers WHERE id=?', b.supplier_id)) return send(res, 400, { error: 'Produkt oder Lieferant unbekannt' });
    if (!b.supplier_sku || !(+b.cost_cents >= 0)) return send(res, 400, { error: 'Artikelnummer und EK sind Pflicht' });
    run(db, `INSERT INTO offers (product_id,supplier_id,supplier_sku,cost_cents,stock,priority) VALUES (?,?,?,?,?,?)
      ON CONFLICT(product_id,supplier_id) DO UPDATE SET supplier_sku=excluded.supplier_sku, cost_cents=excluded.cost_cents, stock=excluded.stock, priority=excluded.priority, updated_at=datetime('now')`,
      b.product_id, b.supplier_id, String(b.supplier_sku), Math.round(+b.cost_cents), Math.max(0, parseInt(b.stock) || 0), Math.max(1, parseInt(b.priority) || 1));
    return send(res, 200, { ok: true });
  }
  if ((r = m(/^\/admin\/api\/offers\/(\d+)$/)) && req.method === 'DELETE') { run(db, 'DELETE FROM offers WHERE id=?', +r[1]); return send(res, 200, { ok: true }); }

  if (req.method === 'GET' && path === '/admin/api/suppliers') return send(res, 200, { suppliers: all(db, 'SELECT * FROM suppliers ORDER BY kind, name'), stats: shop.supplierStats(db) });
  if ((r = m(/^\/admin\/api\/suppliers\/([\w-]+)$/)) && req.method === 'POST') {
    const b = await json(req), id = r[1];
    const v = { name: String(b.name || '').trim(), kind: b.kind === 'kern' ? 'kern' : 'partner', email: b.email || null,
      order_channel: ['email', 'csv', 'api', 'manuell'].includes(b.order_channel) ? b.order_channel : 'email', feed_url: b.feed_url || null,
      ship_cost_cents: Math.max(0, Math.round(+b.ship_cost_cents || 0)), lead_min: Math.max(0, +b.lead_min || 1), lead_max: Math.max(0, +b.lead_max || 3),
      active: b.active === false || b.active === 0 ? 0 : 1, notes: b.notes || null };
    if (!v.name) return send(res, 400, { error: 'Name fehlt' });
    run(db, `INSERT INTO suppliers (id,name,kind,email,order_channel,feed_url,ship_cost_cents,lead_min,lead_max,active,notes) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, email=excluded.email, order_channel=excluded.order_channel, feed_url=excluded.feed_url,
      ship_cost_cents=excluded.ship_cost_cents, lead_min=excluded.lead_min, lead_max=excluded.lead_max, active=excluded.active, notes=excluded.notes`,
      id, v.name, v.kind, v.email, v.order_channel, v.feed_url, v.ship_cost_cents, v.lead_min, v.lead_max, v.active, v.notes);
    return send(res, 200, { ok: true });
  }
  if ((r = m(/^\/admin\/api\/suppliers\/([\w-]+)\/import$/)) && req.method === 'POST') return send(res, 200, shop.importSupplierCsv(db, r[1], await readBody(req, 20e6)));
  if (path === '/admin/api/sync' && req.method === 'POST') { await shop.syncFeeds(db); return send(res, 200, { ok: true }); }

  if (req.method === 'GET' && path === '/admin/api/outbox') return send(res, 200, all(db, 'SELECT id, created_at, to_addr, subject, body, attachment_name, status, error, sent_at FROM outbox ORDER BY id DESC LIMIT 200'));
  if ((r = m(/^\/admin\/api\/outbox\/(\d+)\/(send|done)$/)) && req.method === 'POST') {
    if (r[2] === 'done') run(db, "UPDATE outbox SET status='gesendet', sent_at=datetime('now'), error='von Hand verschickt' WHERE id=?", +r[1]);
    else await deliver(db, +r[1]);
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'Nicht gefunden' });
}

// ---------- Server ----------
export const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = decodeURIComponent(url.pathname);
  try {
    if (path.startsWith('/admin/api/')) return await adminApi(req, res, path, url);
    if (path.startsWith('/api/')) return await api(req, res, path);
    if (path === '/admin' || path === '/admin/') return serveFile(res, join(ADMIN_DIR, 'index.html'));
    if (path === '/' ) return serveFile(res, join(ROOT, 'index.html'));
    if (PUBLIC.test(path)) {
      const file = normalize(join(ROOT, path));
      if (file.startsWith(ROOT) && existsSync(file) && statSync(file).isFile()) return serveFile(res, file);
    }
    send(res, 404, 'Nicht gefunden');
  } catch (e) {
    if (!e.status || e.status >= 500) console.error(e);
    send(res, e.status || 500, { error: e.status ? e.message : 'Serverfehler' });
  }
});

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(PORT, () => {
    console.log(`Shop:  http://localhost:${PORT}\nAdmin: http://localhost:${PORT}/admin`);
    if (!process.env.ADMIN_PASSWORD) console.warn('Achtung: ADMIN_PASSWORD fehlt, die Admin-Übersicht ist gesperrt.');
    if (!process.env.STRIPE_SECRET_KEY) console.warn(FAKE_PAY ? 'Testmodus: Zahlungen werden nur simuliert.' : 'Stripe fehlt: nur Vorkasse möglich.');
  });
  const mins = Number(process.env.FEED_INTERVAL_MIN || 180);
  setInterval(() => shop.syncFeeds(db), mins * 60e3).unref();
}
