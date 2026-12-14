// Minimal, privacy-friendly web analytics (Plausible-style) — zero dependencies.
// Run: node server.js   (Node 22.5+)
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const geoip = require('./geoip');

const PORT = Number(process.env.PORT || 8000);
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'analytics.db');
// Comma-separated list of domains allowed to send events. Empty = accept any.
const SITES = (process.env.SITES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
// If set, the dashboard and stats API require HTTP Basic auth (any username).
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || '';
// Set to 1 when running behind a reverse proxy (nginx, Cloudflare) so the real IP is used.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const SESSION_TIMEOUT_MS = 30 * 60 * 1000;

// ---------- Database ----------
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,          -- unix ms
    domain TEXT NOT NULL,
    name TEXT NOT NULL,           -- 'pageview' or custom event name
    pathname TEXT NOT NULL,
    visitor_id TEXT NOT NULL,     -- daily-rotating anonymous hash
    session_id TEXT NOT NULL,
    source TEXT,
    country TEXT,
    browser TEXT,
    os TEXT,
    device TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_events_domain_ts ON events(domain, ts);
  CREATE TABLE IF NOT EXISTS salts (day TEXT PRIMARY KEY, salt TEXT NOT NULL);
`);

// ---------- Daily salt (rotates every UTC day; old salts deleted) ----------
let saltCache = { day: '', salt: '' };
function dailySalt() {
  const day = new Date().toISOString().slice(0, 10);
  if (saltCache.day === day) return saltCache.salt;
  let row = db.prepare('SELECT salt FROM salts WHERE day = ?').get(day);
  if (!row) {
    row = { salt: crypto.randomBytes(32).toString('hex') };
    db.prepare('INSERT OR IGNORE INTO salts(day, salt) VALUES (?, ?)').run(day, row.salt);
    row = db.prepare('SELECT salt FROM salts WHERE day = ?').get(day);
  }
  db.prepare('DELETE FROM salts WHERE day < ?').run(day);
  saltCache = { day, salt: row.salt };
  return row.salt;
}

// ---------- In-memory sessions (visitor -> session, 30 min inactivity) ----------
const sessions = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, s] of sessions) if (now - s.last > SESSION_TIMEOUT_MS) sessions.delete(k);
}, 60_000).unref();

function sessionFor(visitorId, now) {
  const s = sessions.get(visitorId);
  if (s && now - s.last < SESSION_TIMEOUT_MS) { s.last = now; return s.id; }
  const id = crypto.randomBytes(8).toString('hex');
  sessions.set(visitorId, { id, last: now });
  return id;
}

// ---------- Parsing helpers ----------
function parseUA(ua = '') {
  let browser = 'Other', os = 'Other', device = 'Desktop';
  if (/Edg\//.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/.test(ua)) browser = 'Opera';
  else if (/SamsungBrowser/.test(ua)) browser = 'Samsung Internet';
  else if (/Firefox\//.test(ua)) browser = 'Firefox';
  else if (/Chrome\//.test(ua)) browser = 'Chrome';
  else if (/Safari\//.test(ua)) browser = 'Safari';

  if (/Windows/.test(ua)) os = 'Windows';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/.test(ua)) os = 'iOS';
  else if (/Mac OS X/.test(ua)) os = 'macOS';
  else if (/Linux/.test(ua)) os = 'Linux';

  if (/iPad|Tablet/.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua))) device = 'Tablet';
  else if (/Mobi|iPhone|Android/.test(ua)) device = 'Mobile';
  return { browser, os, device };
}

const BOT_RE = /bot|crawl|spider|slurp|headless|lighthouse|preview|curl|wget|python-requests/i;

function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim();
    if (req.headers['x-real-ip']) return String(req.headers['x-real-ip']);
  }
  return req.socket.remoteAddress || '';
}

function countryFrom(req) {
  // Prefer a CDN header (Cloudflare / Vercel); otherwise look the IP up in the local GeoIP DB.
  const c = req.headers['cf-ipcountry'] || req.headers['x-vercel-ip-country'];
  if (c && /^[A-Z]{2}$/.test(String(c)) && c !== 'XX') return String(c);
  return geoip.country(clientIp(req)) || 'Unknown';
}

function sourceFrom(url, referrer, domain) {
  try {
    const utm = url.searchParams.get('utm_source') || url.searchParams.get('ref');
    if (utm) return utm.slice(0, 100).toLowerCase();
  } catch {}
  if (!referrer) return 'Direct / None';
  try {
    const host = new URL(referrer).hostname.replace(/^www\./, '').toLowerCase();
    if (!host || host === domain) return 'Direct / None';
    return host;
  } catch { return 'Direct / None'; }
}

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ---------- Ingest ----------
const insertEvent = db.prepare(`INSERT INTO events
  (ts, domain, name, pathname, visitor_id, session_id, source, country, browser, os, device)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

async function handleEvent(req, res) {
  let body;
  try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, 'bad request'); }
  const ua = String(req.headers['user-agent'] || '');
  if (!ua || BOT_RE.test(ua)) return send(res, 202, 'ok'); // silently drop bots

  const domain = String(body.d || '').toLowerCase().replace(/^www\./, '').slice(0, 253);
  if (!/^[a-z0-9.-]+(:\d+)?$/.test(domain)) return send(res, 400, 'bad domain');
  if (SITES.length && !SITES.includes(domain)) return send(res, 403, 'unknown site');

  let url;
  try { url = new URL(String(body.u || '')); } catch { return send(res, 400, 'bad url'); }
  const name = String(body.n || 'pageview').slice(0, 120);
  const pathname = (url.pathname || '/').slice(0, 2000);
  const referrer = body.r ? String(body.r).slice(0, 2000) : '';

  const now = Date.now();
  const visitorId = crypto.createHash('sha256')
    .update(dailySalt() + domain + clientIp(req) + ua).digest('hex').slice(0, 32);
  const sessionId = sessionFor(visitorId, now);
  const { browser, os, device } = parseUA(ua);

  insertEvent.run(now, domain, name, pathname, visitorId, sessionId,
    sourceFrom(url, referrer, domain), countryFrom(req), browser, os, device);
  send(res, 202, 'ok');
}

// ---------- Stats ----------
function periodRange(period) {
  const now = Date.now();
  const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
  switch (period) {
    case 'today': return { from: startOfToday.getTime(), to: now, bucket: 'hour' };
    case '30d': return { from: now - 30 * 864e5, to: now, bucket: 'day' };
    case '90d': return { from: now - 90 * 864e5, to: now, bucket: 'day' };
    default: return { from: now - 7 * 864e5, to: now, bucket: 'day' };
  }
}

function stats(domain, period) {
  const { from, to, bucket } = periodRange(period);
  const p = [domain, from, to];
  const W = `domain = ? AND ts >= ? AND ts <= ?`;
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const all = (sql, ...a) => db.prepare(sql).all(...a);

  const totals = one(`SELECT COUNT(DISTINCT visitor_id) AS visitors,
      SUM(name = 'pageview') AS pageviews FROM events WHERE ${W}`, ...p);
  const sess = one(`SELECT COUNT(*) AS sessions,
      SUM(pv <= 1) AS bounces, AVG(dur) AS avg_duration FROM (
        SELECT session_id, SUM(name = 'pageview') AS pv, (MAX(ts) - MIN(ts)) / 1000.0 AS dur
        FROM events WHERE ${W} GROUP BY session_id)`, ...p);

  const fmt = bucket === 'hour' ? '%Y-%m-%d %H:00' : '%Y-%m-%d';
  const rows = all(`SELECT strftime('${fmt}', ts / 1000, 'unixepoch', 'localtime') AS t,
      COUNT(DISTINCT visitor_id) AS visitors, SUM(name = 'pageview') AS pageviews
      FROM events WHERE ${W} GROUP BY t ORDER BY t`, ...p);
  // Zero-fill empty hours/days so the chart shows the whole period.
  const byKey = new Map(rows.map(r => [r.t, r]));
  const pad = n => String(n).padStart(2, '0');
  const keyOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    (bucket === 'hour' ? ` ${pad(d.getHours())}:00` : '');
  const series = [];
  const cur = new Date(from);
  if (bucket === 'hour') cur.setMinutes(0, 0, 0); else cur.setHours(0, 0, 0, 0);
  while (cur.getTime() <= to) {
    const k = keyOf(cur);
    series.push(byKey.get(k) || { t: k, visitors: 0, pageviews: 0 });
    if (bucket === 'hour') cur.setHours(cur.getHours() + 1); else cur.setDate(cur.getDate() + 1);
  }

  const top = (col, extra = `name = 'pageview'`) => all(`SELECT ${col} AS label,
      COUNT(DISTINCT visitor_id) AS visitors FROM events WHERE ${W} AND ${extra}
      GROUP BY ${col} ORDER BY visitors DESC LIMIT 10`, ...p);

  return {
    domain, period, bucket,
    visitors: totals.visitors || 0,
    pageviews: totals.pageviews || 0,
    bounce_rate: sess.sessions ? Math.round((sess.bounces / sess.sessions) * 100) : 0,
    visit_duration: Math.round(sess.avg_duration || 0),
    realtime: one(`SELECT COUNT(DISTINCT visitor_id) AS n FROM events
      WHERE domain = ? AND ts >= ?`, domain, Date.now() - 5 * 60_000).n,
    series,
    pages: top('pathname'),
    sources: top('source'),
    countries: top('country'),
    browsers: top('browser'),
    os: top('os'),
    devices: top('device'),
    goals: top('name', `name != 'pageview'`),
  };
}

// ---------- HTTP ----------
function send(res, code, body, type = 'text/plain; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'Content-Type': type, ...extra });
  res.end(body);
}

function authorized(req) {
  if (!DASHBOARD_PASSWORD) return true;
  const h = String(req.headers.authorization || '');
  if (!h.startsWith('Basic ')) return false;
  const pass = Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':');
  const a = Buffer.from(pass), b = Buffer.from(DASHBOARD_PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
};
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const trackerJs = fs.readFileSync(path.join(__dirname, 'public', 'script.js'));
const dashboardHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const dashboardJs = fs.readFileSync(path.join(__dirname, 'public', 'dashboard.js'));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    // '/e' and '/js/s.js' are neutral names that ad-block lists don't match; old paths still work.
    if (url.pathname === '/e' || url.pathname === '/api/event') {
      if (req.method === 'OPTIONS') return send(res, 204, '', 'text/plain', CORS);
      if (req.method !== 'POST') return send(res, 405, 'method not allowed');
      Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));
      return await handleEvent(req, res);
    }
    if (url.pathname === '/js/s.js' || url.pathname === '/script.js') {
      return send(res, 200, trackerJs, 'application/javascript; charset=utf-8',
        { 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' });
    }

    // Everything below is the private dashboard.
    if (!authorized(req)) {
      return send(res, 401, 'auth required', 'text/plain', { 'WWW-Authenticate': 'Basic realm="analytics"' });
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return send(res, 200, dashboardHtml, 'text/html; charset=utf-8', SECURITY_HEADERS);
    }
    if (url.pathname === '/dashboard.js') {
      return send(res, 200, dashboardJs, 'application/javascript; charset=utf-8', SECURITY_HEADERS);
    }
    if (url.pathname === '/api/sites') {
      const rows = db.prepare('SELECT DISTINCT domain FROM events ORDER BY domain').all();
      const list = [...new Set([...SITES, ...rows.map(r => r.domain)])];
      return send(res, 200, JSON.stringify(list), 'application/json', SECURITY_HEADERS);
    }
    if (url.pathname === '/api/stats') {
      const domain = String(url.searchParams.get('site') || '').toLowerCase();
      const period = String(url.searchParams.get('period') || '7d');
      return send(res, 200, JSON.stringify(stats(domain, period)), 'application/json', SECURITY_HEADERS);
    }
    send(res, 404, 'not found');
  } catch (err) {
    console.error(err);
    if (!res.headersSent) send(res, 500, 'server error');
  }
});

if (require.main === module) {
  geoip.init(path.dirname(DB_PATH));
  server.listen(PORT, () => {
    console.log(`Analytics running on http://localhost:${PORT}`);
    if (!DASHBOARD_PASSWORD) console.log('WARNING: DASHBOARD_PASSWORD not set — dashboard is public.');
  });
}
module.exports = { server, parseUA, sourceFrom };
