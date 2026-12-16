// Datenbank (SQLite, eingebaut in Node ≥ 22.13). Eine Datei, keine Zusatzpakete.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const SCHEMA = `
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

-- Lieferanten: wer liefert was, wie wird bestellt
CREATE TABLE IF NOT EXISTS suppliers (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'partner' CHECK (kind IN ('kern','partner')),
  email         TEXT,
  order_channel TEXT NOT NULL DEFAULT 'email' CHECK (order_channel IN ('email','csv','api','manuell')),
  feed_url      TEXT,
  feed_synced_at TEXT,
  ship_cost_cents INTEGER NOT NULL DEFAULT 0,   -- was uns der Lieferant pro Sendung berechnet
  lead_min      INTEGER NOT NULL DEFAULT 1,     -- Werktage bis Versand
  lead_max      INTEGER NOT NULL DEFAULT 3,
  active        INTEGER NOT NULL DEFAULT 1,
  notes         TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Produkte: was die Kundin sieht. Die ID ist dieselbe wie im Frontend.
CREATE TABLE IF NOT EXISTS products (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  category      TEXT NOT NULL,
  price_cents   INTEGER NOT NULL,
  vat_rate      INTEGER NOT NULL DEFAULT 19,
  gf_extra_cents INTEGER NOT NULL DEFAULT 0,    -- Aufpreis glutenfreie Variante (0 = gibt es nicht)
  weight_g      INTEGER NOT NULL DEFAULT 0,
  active        INTEGER NOT NULL DEFAULT 1,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Lieferanten-Angebote: pro Produkt ein Hauptlieferant (priority 1) und optional Ersatz
CREATE TABLE IF NOT EXISTS offers (
  id            INTEGER PRIMARY KEY,
  product_id    TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  supplier_id   TEXT NOT NULL REFERENCES suppliers(id),
  supplier_sku  TEXT NOT NULL,
  cost_cents    INTEGER NOT NULL,               -- Einkaufspreis netto pro Stück
  stock         INTEGER NOT NULL DEFAULT 0,
  priority      INTEGER NOT NULL DEFAULT 1,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (product_id, supplier_id)
);

-- Pakete: Vorlagen für den Rechner (Starter, BBK, Familie, Langzeit)
CREATE TABLE IF NOT EXISTS packages (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  discount_pct  REAL NOT NULL DEFAULT 5,
  settings_json TEXT NOT NULL DEFAULT '{}',
  active        INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS orders (
  id            INTEGER PRIMARY KEY,
  number        TEXT NOT NULL UNIQUE,
  status        TEXT NOT NULL DEFAULT 'wartet_zahlung'
                CHECK (status IN ('wartet_zahlung','bezahlt','in_arbeit','teilversendet','versendet','storniert')),
  email         TEXT NOT NULL,
  phone         TEXT,
  address_json  TEXT NOT NULL,
  shipping_method TEXT NOT NULL DEFAULT 'std',
  payment_method TEXT NOT NULL,
  package_label TEXT,
  subtotal_cents INTEGER NOT NULL,
  discount_cents INTEGER NOT NULL DEFAULT 0,
  shipping_cents INTEGER NOT NULL DEFAULT 0,
  total_cents   INTEGER NOT NULL,
  cost_cents    INTEGER NOT NULL DEFAULT 0,     -- EK + Lieferanten-Versand, für die Marge
  stripe_session TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at       TEXT
);

CREATE TABLE IF NOT EXISTS order_items (
  id            INTEGER PRIMARY KEY,
  order_id      INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id    TEXT NOT NULL,
  name          TEXT NOT NULL,
  qty           INTEGER NOT NULL,
  unit_cents    INTEGER NOT NULL,
  in_pack       INTEGER NOT NULL DEFAULT 0,
  glutenfrei    INTEGER NOT NULL DEFAULT 0,
  line_cents    INTEGER NOT NULL,
  vat_rate      INTEGER NOT NULL,
  supplier_id   TEXT,
  supplier_sku  TEXT,
  cost_cents    INTEGER NOT NULL DEFAULT 0
);

-- Lieferaufträge: der Teil einer Bestellung, den genau ein Lieferant verschickt
CREATE TABLE IF NOT EXISTS fulfillments (
  id            INTEGER PRIMARY KEY,
  order_id      INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  supplier_id   TEXT NOT NULL REFERENCES suppliers(id),
  status        TEXT NOT NULL DEFAULT 'offen'
                CHECK (status IN ('offen','gesendet','bestaetigt','versendet','problem','storniert')),
  due_at        TEXT,                           -- bis wann versendet sein sollte
  sent_at       TEXT,
  confirmed_at  TEXT,
  shipped_at    TEXT,
  carrier       TEXT,
  tracking      TEXT,
  note          TEXT,
  UNIQUE (order_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS events (
  id            INTEGER PRIMARY KEY,
  at            TEXT NOT NULL DEFAULT (datetime('now')),
  order_id      INTEGER,
  supplier_id   TEXT,
  text          TEXT NOT NULL
);

-- Postausgang: jede Mail an Kundin oder Lieferant. Ohne Mail-Dienst bleibt sie hier liegen.
CREATE TABLE IF NOT EXISTS outbox (
  id            INTEGER PRIMARY KEY,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  to_addr       TEXT NOT NULL,
  subject       TEXT NOT NULL,
  body          TEXT NOT NULL,
  attachment_name TEXT,
  attachment    TEXT,
  status        TEXT NOT NULL DEFAULT 'wartet' CHECK (status IN ('wartet','gesendet','fehler')),
  sent_at       TEXT,
  error         TEXT,
  fulfillment_id INTEGER
);

CREATE INDEX IF NOT EXISTS idx_offers_product ON offers(product_id, priority);
CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_ful_order ON fulfillments(order_id);
CREATE INDEX IF NOT EXISTS idx_ful_status ON fulfillments(status);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, created_at);
`;

export function openDb(file = process.env.DB_FILE || new URL('./data/shop.db', import.meta.url).pathname) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  return db;
}

// Kleine Helfer, damit der restliche Code lesbar bleibt
export const all = (db, sql, ...p) => db.prepare(sql).all(...p);
export const get = (db, sql, ...p) => db.prepare(sql).get(...p);
export const run = (db, sql, ...p) => db.prepare(sql).run(...p);

export function tx(db, fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

export const log = (db, text, { order_id = null, supplier_id = null } = {}) =>
  run(db, 'INSERT INTO events (order_id, supplier_id, text) VALUES (?,?,?)', order_id, supplier_id, text);
