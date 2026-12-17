// Sends email through an HTTP API (Resend or Brevo). Many hosts, DigitalOcean included, block
// SMTP ports on new servers, so plain HTTPS is the reliable way out.
// With no API key set, the message is printed to the server log instead, so the owner can
// still copy a reset link from `docker compose logs`.
'use strict';

const FROM = (process.env.MAIL_FROM || '').trim();
const RESEND_KEY = (process.env.RESEND_API_KEY || '').trim();
const BREVO_KEY = (process.env.BREVO_API_KEY || '').trim();

const provider = () => (!FROM ? null : RESEND_KEY ? 'resend' : BREVO_KEY ? 'brevo' : null);

async function post(url, headers, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
}

// { to, subject, text, html, fromName, replyTo } -> resolves to the provider used ('resend', 'brevo' or 'log').
async function send({ to, subject, text, html, fromName = '', replyTo = '' }) {
  const name = String(fromName).replace(/["<>\r\n]/g, '').trim();
  const reply = /^[^\s@"'<>,;]+@[^\s@"'<>,;]+$/.test(replyTo) ? replyTo : '';
  switch (provider()) {
    case 'resend':
      await post('https://api.resend.com/emails', { Authorization: `Bearer ${RESEND_KEY}` },
        { from: name ? `${name} <${FROM}>` : FROM, to: [to], subject, text, html, ...(reply && { reply_to: reply }) });
      return 'resend';
    case 'brevo':
      await post('https://api.brevo.com/v3/smtp/email', { 'api-key': BREVO_KEY },
        { sender: { email: FROM, ...(name && { name }) }, to: [{ email: to }], subject, textContent: text, htmlContent: html, ...(reply && { replyTo: { email: reply } }) });
      return 'brevo';
    default:
      console.log(`[mail] Email is not set up (MAIL_FROM + RESEND_API_KEY or BREVO_API_KEY), so here it is:\n` +
        `  To: ${to}\n${reply ? `  Reply-To: ${reply}\n` : ''}  Subject: ${subject}\n  ${text.replace(/\n/g, '\n  ')}`);
      return 'log';
  }
}

module.exports = { send, provider };
