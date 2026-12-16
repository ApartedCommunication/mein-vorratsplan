// Startdaten: übernimmt die Produkte aus index.html in die Datenbank.
// Aufruf: node seed.js        (füllt nur eine leere Datenbank)
//         node seed.js --reset (löscht Produkte, Angebote und Lieferanten vorher)
//
// Einkaufspreise, Artikelnummern und Bestände sind PLATZHALTER (EK = 60 % vom Netto-VK),
// bis echte Lieferanten-Daten importiert sind.
import { readFileSync } from 'node:fs';
import { openDb, get, run, tx } from './db.js';

const SITE = new URL('../index.html', import.meta.url);

export function readFrontendCatalog(html = readFileSync(SITE, 'utf8')) {
  const a = html.indexOf('const I=(');
  const b = html.indexOf('\n];', html.indexOf('const ITEMS=['));
  if (a < 0 || b < 0) throw new Error('Produktliste in index.html nicht gefunden');
  const ITEMS = new Function(html.slice(a, b + 3) + ';return ITEMS')();
  const p = html.indexOf('const PACKS=');
  const PACKS = new Function(html.slice(p, html.indexOf('\n', p)) + ';return PACKS')();
  return { ITEMS, PACKS };
}

// Lieferanten-Kürzel im Frontend (Feld s) → Lieferant in der Datenbank
const SUPPLIER_META = {
  Lager: { id: 'kern', name: 'Kernvorrat-Lieferant (noch offen)', kind: 'kern', lead: [1, 3], ship: 590 },
};

const vatFor = it => (it.c === 'Nahrung' || /futter|nass|trocken/i.test(it.id + it.n) ? 7 : 19);

export function seed(db, { reset = false } = {}) {
  const { ITEMS, PACKS } = readFrontendCatalog();
  if (!reset && get(db, 'SELECT COUNT(*) n FROM products').n > 0) return { skipped: true };
  return tx(db, () => {
    if (reset) {
      run(db, 'DELETE FROM offers'); run(db, 'DELETE FROM products');
      run(db, 'DELETE FROM packages');
      run(db, 'DELETE FROM suppliers WHERE id NOT IN (SELECT supplier_id FROM fulfillments)');
    }
    const sup = db.prepare(`INSERT OR IGNORE INTO suppliers (id,name,kind,lead_min,lead_max,ship_cost_cents,notes)
      VALUES (?,?,?,?,?,?,?)`);
    const prod = db.prepare(`INSERT INTO products (id,name,category,price_cents,vat_rate,gf_extra_cents,weight_g)
      VALUES (?,?,?,?,?,?,?)`);
    const off = db.prepare(`INSERT INTO offers (product_id,supplier_id,supplier_sku,cost_cents,stock,priority)
      VALUES (?,?,?,?,?,1)`);
    const seen = new Set();
    for (const it of ITEMS) {
      const m = SUPPLIER_META[it.s] || { id: it.s.toLowerCase().replace(/[^a-z0-9]+/g, '-'), name: it.s, kind: 'partner', lead: [3, 5], ship: 490 };
      if (!seen.has(m.id)) {
        sup.run(m.id, m.name, m.kind, m.lead[0], m.lead[1], m.ship, 'Beispiel aus dem Prototyp, noch nicht angefragt.');
        seen.add(m.id);
      }
      const price = Math.round(it.p * 100), vat = vatFor(it);
      prod.run(it.id, it.n, it.c, price, vat, it.id.startsWith('alltag') ? 100 : 0, Math.round((it.kg || 0) * 1000));
      off.run(it.id, m.id, `${m.id}-${it.id}`.toUpperCase(), Math.round(price / (1 + vat / 100) * 0.6), 50);
    }
    const pk = db.prepare('INSERT INTO packages (id,name,discount_pct,settings_json) VALUES (?,?,5,?)');
    for (const [name, , , settings] of PACKS) pk.run(name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), name, JSON.stringify(settings));
    return { products: ITEMS.length, suppliers: seen.size, packages: PACKS.length };
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = seed(openDb(), { reset: process.argv.includes('--reset') });
  console.log(r.skipped ? 'Datenbank hat schon Produkte, nichts geändert (--reset zum Neu-Anlegen).' : r);
}
