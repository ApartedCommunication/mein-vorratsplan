import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { openDb, get, all, run } from '../db.js';
import { seed } from '../seed.js';
import * as shop from '../shop.js';
import { verifyWebhook } from '../stripe.js';

const fresh = () => { const db = openDb(':memory:'); seed(db); return db; };
const ADDR = { vn: 'Erika', nn: 'Muster', st: 'Hauptstr. 1', pl: '10115', or: 'Berlin', em: 'erika@example.org' };

test('Startdaten kommen aus index.html', () => {
  const db = fresh();
  assert.equal(get(db, 'SELECT COUNT(*) n FROM products').n, 68);
  assert.equal(get(db, "SELECT kind FROM suppliers WHERE id='kern'").kind, 'kern');
  assert.equal(get(db, 'SELECT COUNT(*) n FROM products p WHERE NOT EXISTS (SELECT 1 FROM offers o WHERE o.product_id=p.id)').n, 0);
});

test('Preise rechnet der Server, Paketrabatt nur bei echten Paketen', () => {
  const db = fresh();
  const p = id => get(db, 'SELECT price_cents FROM products WHERE id=?', id).price_cents;
  const one = shop.price(db, { items: { wasser: 2 } });
  assert.equal(one.subtotal, 2 * p('wasser'));
  assert.equal(one.discount, 0);
  assert.equal(one.shipping, 590);
  const lines = [{ id: 'wasser', q: 10 }, { id: 'kanister', q: 1 }, { id: 'radio', q: 1 }, { id: 'pmr', q: 1 }];
  const pack = shop.price(db, { pack: { label: 'Test', lines } });
  const sub = lines.reduce((s, l) => s + l.q * p(l.id), 0);
  assert.equal(pack.discount, sub - Math.round(sub * 0.95));
  assert.equal(pack.shipping, sub - pack.discount >= 8000 ? 0 : 590);
  const tiny = shop.price(db, { pack: { lines: lines.slice(0, 2) } });
  assert.equal(tiny.discount, 0, 'zwei Positionen sind kein Paket');
  assert.throws(() => shop.price(db, { items: { gibtsnicht: 1 } }), /nicht mehr verfügbar/);
  assert.throws(() => shop.price(db, { items: {} }), /leer/);
});

test('Bestellung wird nach Zahlung auf Lieferanten aufgeteilt', () => {
  const db = fresh();
  run(db, "UPDATE suppliers SET email='lieferant@example.org'");
  const o = shop.createOrder(db, { cart: { items: { wasser: 2, pmr: 1, radio: 1 } }, address: ADDR, payment: 'PayPal' });
  assert.equal(shop.orderByNumber(db, o.number).status, 'wartet_zahlung');
  shop.markPaid(db, o.id);
  shop.markPaid(db, o.id); // doppelter Webhook schadet nicht
  const ful = all(db, 'SELECT * FROM fulfillments WHERE order_id=?', o.id);
  const sups = new Set(all(db, 'SELECT supplier_id FROM order_items WHERE order_id=?', o.id).map(r => r.supplier_id));
  assert.equal(ful.length, sups.size);
  assert.ok(ful.every(f => f.status === 'offen' && f.due_at));
  assert.equal(shop.orderByNumber(db, o.number).status, 'in_arbeit');
  assert.ok(shop.orderByNumber(db, o.number).cost_cents > 0);
  assert.equal(get(db, "SELECT COUNT(*) n FROM outbox WHERE to_addr=?", ADDR.em).n, 1, 'Bestätigung an Kundin');

  const doc = shop.fulfillmentDoc(db, ful[0].id);
  assert.match(doc.csv, /Hauptstr\. 1/);
  assert.match(doc.text, new RegExp(o.number));
  shop.sendFulfillment(db, ful[0].id);
  assert.throws(() => shop.sendFulfillment(db, ful[0].id), /schon gesendet/);
  assert.throws(() => shop.updateFulfillment(db, ful[0].id, { status: 'versendet' }), /Sendungsnummer/);
  for (const f of ful) shop.updateFulfillment(db, f.id, { status: 'versendet', carrier: 'DHL', tracking: 'JJD' + f.id });
  assert.equal(shop.orderByNumber(db, o.number).status, 'versendet');
});

test('Zu wenig Bestand: Ersatzlieferant oder Problem in der Übersicht', () => {
  const db = fresh();
  run(db, "UPDATE offers SET stock=0 WHERE product_id='radio'");
  const o = shop.createOrder(db, { cart: { items: { radio: 1 } }, address: ADDR, payment: 'Vorkasse' });
  shop.markPaid(db, o.id, 'Überweisung');
  const f = get(db, 'SELECT * FROM fulfillments WHERE order_id=?', o.id);
  assert.equal(f.status, 'problem');
  const d = shop.dashboard(db);
  assert.ok(d.todo.some(t => t.level === 'rot' && t.text.includes(o.number)));

  run(db, "INSERT INTO suppliers (id,name) VALUES ('ersatz','Ersatz GmbH')");
  run(db, "INSERT INTO offers (product_id,supplier_id,supplier_sku,cost_cents,stock,priority) VALUES ('radio','ersatz','E-1',1000,5,2)");
  const o2 = shop.createOrder(db, { cart: { items: { radio: 1 } }, address: ADDR, payment: 'Vorkasse' });
  shop.markPaid(db, o2.id);
  assert.equal(get(db, 'SELECT supplier_id FROM fulfillments WHERE order_id=?', o2.id).supplier_id, 'ersatz');
});

test('CSV-Import aktualisiert Bestand und EK', () => {
  const db = fresh();
  const sku = get(db, "SELECT supplier_sku FROM offers WHERE product_id='pmr'").supplier_sku;
  const sup = get(db, "SELECT supplier_id FROM offers WHERE product_id='pmr'").supplier_id;
  const r = shop.importSupplierCsv(db, sup, `Artikelnummer;Bestand;EK\n${sku};7;12,50\nUNBEKANNT;1;1`);
  assert.deepEqual(r, { matched: 1, unknown: 1 });
  const o = get(db, "SELECT stock, cost_cents FROM offers WHERE product_id='pmr'");
  assert.deepEqual({ ...o }, { stock: 7, cost_cents: 1250 });
});

test('Adresse wird geprüft', () => {
  assert.throws(() => shop.cleanAddress({ ...ADDR, pl: '123' }), /Adresse/);
  assert.throws(() => shop.cleanAddress({ ...ADDR, em: 'kaputt' }), /E-Mail/);
});

test('Stripe-Webhook nur mit gültiger Signatur', () => {
  const secret = 'whsec_test', raw = JSON.stringify({ type: 'x' }), t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  assert.equal(verifyWebhook(raw, `t=${t},v1=${sig}`, secret).type, 'x');
  assert.throws(() => verifyWebhook(raw, `t=${t},v1=${'0'.repeat(64)}`, secret), /ungültig/);
  assert.throws(() => verifyWebhook(raw, `t=${t - 1000},v1=${sig}`, secret), /zu alt/);
});
