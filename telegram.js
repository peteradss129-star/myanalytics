// Telegram alerts through one bot that the server owner creates with @BotFather.
// Customers connect by opening t.me/<bot>?start=<code>; the bot reads that message by
// long polling (no public webhook needed) and remembers their chat id.
// With no TELEGRAM_BOT_TOKEN set, Telegram is simply off.
'use strict';

const TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
let USERNAME = (process.env.TELEGRAM_BOT_USERNAME || '').trim().replace(/^@/, '');

const enabled = () => !!TOKEN;
const username = () => USERNAME;

async function call(method, body, timeoutMs = 15_000) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const d = await r.json().catch(() => ({}));
  if (!d.ok) throw new Error(`Telegram ${method}: ${d.description || r.status}`);
  return d.result;
}

// Plain text only, so nothing a visitor typed can turn into formatting or links.
function send(chatId, text) {
  if (!TOKEN) return Promise.resolve(false);
  return call('sendMessage', { chat_id: chatId, text, disable_web_page_preview: true }).then(() => true);
}

// Calls onMessage({ chatId, text }) for each private text message. Runs until the process ends.
async function poll(onMessage) {
  if (!TOKEN) return;
  if (!USERNAME) {
    try { USERNAME = (await call('getMe')).username || ''; } catch (e) { console.error('[telegram]', e.message); }
  }
  let offset = 0;
  for (;;) {
    try {
      const updates = await call('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] }, 35_000);
      for (const u of updates) {
        offset = u.update_id + 1;
        const m = u.message;
        if (m && m.chat && m.chat.type === 'private' && typeof m.text === 'string') {
          try { await onMessage({ chatId: String(m.chat.id), text: m.text }); } catch (e) { console.error('[telegram]', e.message); }
        }
      }
    } catch (e) {
      console.error('[telegram]', e.message);
      await new Promise(r => setTimeout(r, 10_000));
    }
  }
}

module.exports = { enabled, username, send, poll };
