'use strict';
// Server-side email only. The provider key lives in Secret Manager (EMAIL_API_KEY); the browser never sends mail.
// Written for SendGrid's v3 API; to use another provider, change only sendRaw().
const { defineSecret } = require('firebase-functions/params');
const { logger } = require('firebase-functions/v2');
const { retry } = require('./util');
const EMAIL_API_KEY = defineSecret('EMAIL_API_KEY');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// lines: plain strings (escaped here). link: { label, url } where url must be our own app URL. Never put media links in email.
function render({ lines, link }) {
  const text = lines.join('\n\n') + (link ? `\n\n${link.label}: ${link.url}` : '');
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:15px;color:#14232b;max-width:560px">` +
    lines.map((l) => `<p>${esc(l)}</p>`).join('') +
    (link ? `<p><a href="${esc(link.url)}" style="background:#0b6e6e;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">${esc(link.label)}</a></p>` : '') +
    `<p style="color:#52646b;font-size:12px">Automated message. Do not forward: it may contain a sign-in link.</p></div>`;
  return { text, html };
}

async function sendRaw(to, subject, { text, html }) {
  const key = EMAIL_API_KEY.value();
  if (!key) { logger.info('EMAIL (dry run, no key)', { to, subject, text }); return; }       // emulator only
  const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ personalizations: [{ to: [{ email: to }] }], from: { email: process.env.EMAIL_FROM, name: process.env.EMAIL_FROM_NAME || 'Leadership Assessment' },
      subject, content: [{ type: 'text/plain', value: text }, { type: 'text/html', value: html }],
      tracking_settings: { click_tracking: { enable: false }, open_tracking: { enable: false } } }) });
  if (res.status >= 500 || res.status === 429) throw new Error('mail provider ' + res.status);       // retried
  if (!res.ok) { const e = new Error('mail rejected ' + res.status); e.permanent = true; throw e; }
}
async function sendMail(to, subject, body) {
  const content = render(body);
  await retry(() => sendRaw(to, subject, content).catch((e) => { if (e.permanent) { e.noRetry = true; } throw e; }), 3, 700);
}
module.exports = { sendMail, EMAIL_API_KEY, esc };
