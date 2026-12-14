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
// Legacy: domains from the single-user version. They are registered on startup as
// unclaimed sites and handed to ADMIN_EMAIL's account when that user signs up or logs in.
const SITES = (process.env.SITES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
// SIGNUPS=closed stops new accounts (existing users can still log in).
const SIGNUPS_OPEN = process.env.SIGNUPS !== 'closed';
const LOGIN_TTL_MS = 30 * 864e5;
// Set to 1 when running behind a reverse proxy (nginx, Cloudflare) so the real IP is used.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const SESSION_TIMEOUT_MS = 30 * 60 * 1000;

// ---------- Database ----------
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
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
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    pass TEXT NOT NULL,           -- scrypt: salt_hex:hash_hex
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS logins (
    token TEXT PRIMARY KEY,       -- sha256 of the cookie value
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sites (
    domain TEXT PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,  -- NULL = unclaimed (legacy)
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sites_user ON sites(user_id);
`);

// Register domains from the single-user version so their tracking keeps working.
{
  const now = Date.now();
  const add = db.prepare('INSERT OR IGNORE INTO sites(domain, user_id, created_at) VALUES (?, NULL, ?)');
  const legacy = new Set(SITES);
  for (const r of db.prepare('SELECT DISTINCT domain FROM events').all()) legacy.add(r.domain);
  for (const d of legacy) add.run(d, now);
}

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

// ---------- Accounts ----------
const siteExists = db.prepare('SELECT 1 AS ok FROM sites WHERE domain = ?');
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return new Promise((resolve, reject) => crypto.scrypt(pw, salt, 64, (err, key) =>
    err ? reject(err) : resolve(salt.toString('hex') + ':' + key.toString('hex'))));
}
const DUMMY_HASH = '00'.repeat(16) + ':' + '00'.repeat(64);
function verifyPassword(pw, stored) {
  const [salt, hash] = String(stored).split(':');
  return new Promise(resolve => crypto.scrypt(pw, Buffer.from(salt, 'hex'), 64, (err, key) =>
    resolve(!err && crypto.timingSafeEqual(key, Buffer.from(hash, 'hex')))));
}

const sha256 = v => crypto.createHash('sha256').update(v).digest('hex');

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function isHttps(req) {
  return req.socket.encrypted || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https');
}

function startLogin(req, res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO logins(token, user_id, expires) VALUES (?, ?, ?)')
    .run(sha256(token), userId, Date.now() + LOGIN_TTL_MS);
  res.setHeader('Set-Cookie', `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${LOGIN_TTL_MS / 1000}` +
    (isHttps(req) ? '; Secure' : ''));
}

function currentUser(req) {
  const token = cookies(req).sid;
  if (!token) return null;
  return db.prepare(`SELECT u.id, u.email FROM logins l JOIN users u ON u.id = l.user_id
    WHERE l.token = ? AND l.expires > ?`).get(sha256(token), Date.now()) || null;
}

function claimLegacySites(user) {
  if (ADMIN_EMAIL && user.email === ADMIN_EMAIL) {
    db.prepare('UPDATE sites SET user_id = ? WHERE user_id IS NULL').run(user.id);
  }
}

// Simple in-memory limit on login/signup attempts per IP.
const attempts = new Map();
function tooManyAttempts(ip) {
  const now = Date.now();
  let a = attempts.get(ip);
  if (!a || now > a.reset) { a = { n: 0, reset: now + 15 * 60_000 }; attempts.set(ip, a); }
  return ++a.n > 20;
}

setInterval(() => {
  const now = Date.now();
  db.prepare('DELETE FROM logins WHERE expires <= ?').run(now);
  for (const [k, a] of attempts) if (now > a.reset) attempts.delete(k);
}, 60 * 60_000).unref();

function normalizeDomain(input) {
  let d = String(input || '').trim().toLowerCase();
  d = d.replace(/^[a-z]+:\/\//, '').split(/[/?#]/)[0].replace(/:\d+$/, '').replace(/^www\./, '').replace(/\.$/, '');
  return DOMAIN_RE.test(d) ? d : null;
}

async function readJson(req) {
  try { return JSON.parse(await readBody(req)) || {}; } catch { return null; }
}

async function handleSignup(req, res) {
  if (tooManyAttempts(clientIp(req))) return json(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
  if (!SIGNUPS_OPEN) return json(res, 403, { error: 'Sign-ups are closed.' });
  const body = await readJson(req);
  if (!body) return json(res, 400, { error: 'Bad request' });
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (email.length > 254 || !EMAIL_RE.test(email)) return json(res, 400, { error: 'Enter a valid email address.' });
  if (password.length < 8 || password.length > 200) return json(res, 400, { error: 'Password must be at least 8 characters.' });
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
    return json(res, 409, { error: 'An account with this email already exists. Log in instead.' });
  }
  const r = db.prepare('INSERT INTO users(email, pass, created_at) VALUES (?, ?, ?)')
    .run(email, await hashPassword(password), Date.now());
  const user = { id: Number(r.lastInsertRowid), email };
  claimLegacySites(user);
  startLogin(req, res, user.id);
  json(res, 201, { email });
}

async function handleLogin(req, res) {
  if (tooManyAttempts(clientIp(req))) return json(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
  const body = await readJson(req);
  if (!body) return json(res, 400, { error: 'Bad request' });
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  const user = db.prepare('SELECT id, email, pass FROM users WHERE email = ?').get(email);
  const ok = await verifyPassword(password, user ? user.pass : DUMMY_HASH);
  if (!user || !ok) return json(res, 401, { error: 'Wrong email or password.' });
  claimLegacySites(user);
  startLogin(req, res, user.id);
  json(res, 200, { email: user.email });
}

function handleLogout(req, res) {
  const token = cookies(req).sid;
  if (token) db.prepare('DELETE FROM logins WHERE token = ?').run(sha256(token));
  res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  json(res, 200, { ok: true });
}

function userSites(user) {
  return db.prepare('SELECT domain FROM sites WHERE user_id = ? ORDER BY domain').all(user.id).map(r => r.domain);
}
function ownsSite(user, domain) {
  return !!db.prepare('SELECT 1 FROM sites WHERE domain = ? AND user_id = ?').get(domain, user.id);
}

async function handleAddSite(req, res, user) {
  const body = await readJson(req);
  if (!body) return json(res, 400, { error: 'Bad request' });
  const domain = normalizeDomain(body.domain);
  if (!domain) return json(res, 400, { error: 'Enter a domain like example.com' });
  if (siteExists.get(domain)) return json(res, 409, { error: 'This site is already registered.' });
  db.prepare('INSERT INTO sites(domain, user_id, created_at) VALUES (?, ?, ?)').run(domain, user.id, Date.now());
  json(res, 201, { domain });
}

function handleDeleteSite(res, user, domain) {
  if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM events WHERE domain = ?').run(domain);
    db.prepare('DELETE FROM sites WHERE domain = ?').run(domain);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  json(res, 200, { ok: true });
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
  if (!siteExists.get(domain)) return send(res, 403, 'unknown site');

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

function json(res, code, obj, extra = {}) {
  send(res, code, JSON.stringify(obj), 'application/json; charset=utf-8', { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', ...extra });
}

function redirect(res, to) {
  res.writeHead(302, { Location: to }); res.end();
}

// Browsers always send Origin on fetch POST/DELETE; reject requests coming from another site.
function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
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
const pub = f => fs.readFileSync(path.join(__dirname, 'public', f));
const trackerJs = pub('script.js');
const dashboardHtml = pub('index.html');
const authHtml = pub('auth.html');
const ASSETS = {
  '/dashboard.js': [pub('dashboard.js'), 'application/javascript; charset=utf-8'],
  '/auth.js': [pub('auth.js'), 'application/javascript; charset=utf-8'],
  '/app.css': [pub('app.css'), 'text/css; charset=utf-8'],
};
const HTML = 'text/html; charset=utf-8';

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    // '/e' and '/js/s.js' are neutral names that ad-block lists don't match; old paths still work.
    if (p === '/e' || p === '/api/event') {
      if (req.method === 'OPTIONS') return send(res, 204, '', 'text/plain', CORS);
      if (req.method !== 'POST') return send(res, 405, 'method not allowed');
      Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));
      return await handleEvent(req, res);
    }
    if (p === '/js/s.js' || p === '/script.js') {
      return send(res, 200, trackerJs, 'application/javascript; charset=utf-8',
        { 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' });
    }
    if (ASSETS[p]) return send(res, 200, ASSETS[p][0], ASSETS[p][1], SECURITY_HEADERS);

    const user = currentUser(req);

    if (p === '/login' || p === '/signup') {
      if (user) return redirect(res, '/');
      return send(res, 200, authHtml, HTML, SECURITY_HEADERS);
    }
    if (p === '/' || p === '/index.html') {
      if (!user) return redirect(res, '/login');
      return send(res, 200, dashboardHtml, HTML, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });
    }

    if (p.startsWith('/api/')) {
      if (req.method !== 'GET' && !sameOrigin(req)) return json(res, 403, { error: 'Bad origin' });
      if (p === '/api/signup' && req.method === 'POST') return await handleSignup(req, res);
      if (p === '/api/login' && req.method === 'POST') return await handleLogin(req, res);
      if (p === '/api/logout' && req.method === 'POST') return handleLogout(req, res);

      if (!user) return json(res, 401, { error: 'Not logged in' });
      if (p === '/api/me') return json(res, 200, { email: user.email });
      if (p === '/api/sites') {
        if (req.method === 'GET') return json(res, 200, userSites(user));
        if (req.method === 'POST') return await handleAddSite(req, res, user);
        if (req.method === 'DELETE') return handleDeleteSite(res, user, String(url.searchParams.get('domain') || '').toLowerCase());
      }
      if (p === '/api/stats' && req.method === 'GET') {
        const domain = String(url.searchParams.get('site') || '').toLowerCase();
        if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
        return json(res, 200, stats(domain, String(url.searchParams.get('period') || '7d')));
      }
      return json(res, 404, { error: 'Not found' });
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
    if (!SIGNUPS_OPEN) console.log('Sign-ups are closed (SIGNUPS=closed).');
  });
}
module.exports = { server, db, parseUA, sourceFrom, normalizeDomain };
