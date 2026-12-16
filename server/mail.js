// Postausgang. Jede Mail landet zuerst in der Tabelle outbox.
// Mit BREVO_API_KEY wird sie über Brevo (EU-Anbieter) verschickt, sonst bleibt sie
// im Postausgang der Admin-Übersicht und kann von Hand kopiert werden.
import { get, run } from './db.js';

export function queueMail(db, { to, subject, body, attachment_name = null, attachment = null, fulfillment_id = null }) {
  const { lastInsertRowid } = run(db, `INSERT INTO outbox (to_addr,subject,body,attachment_name,attachment,fulfillment_id)
    VALUES (?,?,?,?,?,?)`, to, subject, body, attachment_name, attachment, fulfillment_id);
  if (process.env.BREVO_API_KEY) deliver(db, Number(lastInsertRowid)).catch(() => {});
  return Number(lastInsertRowid);
}

export async function deliver(db, id) {
  const m = get(db, 'SELECT * FROM outbox WHERE id=?', id);
  if (!m || m.status === 'gesendet') return;
  if (!process.env.BREVO_API_KEY) throw new Error('Kein Mail-Dienst eingerichtet (BREVO_API_KEY fehlt)');
  try {
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: process.env.MAIL_FROM_NAME || 'Mein Vorratsplan', email: process.env.MAIL_FROM },
        replyTo: process.env.MAIL_REPLY_TO ? { email: process.env.MAIL_REPLY_TO } : undefined,
        to: [{ email: m.to_addr }],
        subject: m.subject,
        textContent: m.body,
        attachment: m.attachment ? [{ name: m.attachment_name, content: Buffer.from(m.attachment, 'utf8').toString('base64') }] : undefined,
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) throw new Error(`Brevo ${r.status}: ${(await r.text()).slice(0, 200)}`);
    run(db, "UPDATE outbox SET status='gesendet', sent_at=datetime('now'), error=NULL WHERE id=?", id);
  } catch (e) {
    run(db, "UPDATE outbox SET status='fehler', error=? WHERE id=?", String(e.message).slice(0, 300), id);
    throw e;
  }
}
