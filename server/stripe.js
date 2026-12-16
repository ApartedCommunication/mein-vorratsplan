// Zahlung über Stripe Checkout (PayPal, Klarna, Karte, SEPA). Ohne Zusatzpaket, direkt über die REST-API.
import { createHmac, timingSafeEqual } from 'node:crypto';

const METHODS = { PayPal: 'paypal', Klarna: 'klarna', Kreditkarte: 'card', 'SEPA-Lastschrift': 'sepa_debit' };
export const stripeMethods = Object.keys(METHODS);

// Stripe erwartet application/x-www-form-urlencoded mit Klammer-Schreibweise
function form(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') form(v, key, out); else out.append(key, String(v));
  }
  return out;
}

export async function createCheckout({ order, lines, discount, shipping, payment, baseUrl }) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw Object.assign(new Error('Stripe ist nicht eingerichtet'), { status: 503 });
  const pack = lines.filter(l => l.in_pack), single = lines.filter(l => !l.in_pack);
  const items = [];
  if (pack.length) items.push({ quantity: 1, price_data: { currency: 'eur', unit_amount: pack.reduce((s, l) => s + l.line_cents, 0) - discount,
    product_data: { name: order.packLabel || 'Vorratspaket', description: `${pack.length} Produkte, inkl. 5 % Paketrabatt` } } });
  for (const l of single) items.push({ quantity: l.qty, price_data: { currency: 'eur', unit_amount: l.unit_cents, product_data: { name: l.name } } });
  const body = form({
    mode: 'payment',
    customer_email: order.email,
    client_reference_id: order.number,
    metadata: { order_number: order.number },
    payment_method_types: [METHODS[payment] || 'card'],
    line_items: items,
    shipping_options: [{ shipping_rate_data: { type: 'fixed_amount', display_name: shipping ? 'Versand DHL' : 'Kostenloser Versand',
      fixed_amount: { amount: shipping, currency: 'eur' } } }],
    locale: 'de',
    success_url: `${baseUrl}/#bestellt-${order.number}`,
    cancel_url: `${baseUrl}/#kasse`,
  });
  const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/x-www-form-urlencoded' }, body,
    signal: AbortSignal.timeout(20000),
  });
  const j = await r.json();
  if (!r.ok) throw Object.assign(new Error('Stripe: ' + (j.error?.message || r.status)), { status: 502 });
  return { id: j.id, url: j.url };
}

// Prüft die Signatur eines Stripe-Webhooks, damit niemand Zahlungen vortäuschen kann
export function verifyWebhook(raw, header, secret = process.env.STRIPE_WEBHOOK_SECRET, toleranceSec = 300) {
  if (!secret) throw Object.assign(new Error('STRIPE_WEBHOOK_SECRET fehlt'), { status: 503 });
  const parts = Object.fromEntries(String(header || '').split(',').map(p => p.split('=')).filter(p => p.length === 2).map(([k, v]) => [k, v]));
  const sigs = String(header || '').split(',').filter(p => p.startsWith('v1=')).map(p => p.slice(3));
  const t = Number(parts.t);
  if (!t || !sigs.length) throw Object.assign(new Error('Signatur fehlt'), { status: 400 });
  if (Math.abs(Date.now() / 1000 - t) > toleranceSec) throw Object.assign(new Error('Signatur zu alt'), { status: 400 });
  const expected = createHmac('sha256', secret).update(`${t}.${raw}`).digest();
  const ok = sigs.some(s => { const b = Buffer.from(s, 'hex'); return b.length === expected.length && timingSafeEqual(b, expected); });
  if (!ok) throw Object.assign(new Error('Signatur ungültig'), { status: 400 });
  return JSON.parse(raw);
}
