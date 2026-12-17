// Minimal, privacy-friendly web analytics (Plausible-style) — zero dependencies.
// Run: node server.js   (Node 22.5+)
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const geoip = require('./geoip');
const mailer = require('./mailer');
const telegram = require('./telegram');
const monitor = require('./monitor');
const ga = require('./gaimport');
const { legalPages } = require('./legal');

const PORT = Number(process.env.PORT || 8000);
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'analytics.db');
// Legacy: domains from the single-user version. They are registered on startup as
// unclaimed sites and handed to ADMIN_EMAIL's account when that user signs up or logs in.
const SITES = (process.env.SITES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
// SIGNUPS=closed stops new accounts (existing users can still log in).
const SIGNUPS_OPEN = process.env.SIGNUPS !== 'closed';
// Product name shown in the dashboard and login pages.
const APP_NAME = (process.env.APP_NAME || 'Analytics').slice(0, 40);
// Paid plans can be bought only with PAID_PLANS=open. Until then they show as "coming soon": the free
// trial works as usual, and the owner can still give someone a plan from the admin portal.
const PLANS_OPEN = String(process.env.PAID_PLANS || '').trim().toLowerCase() === 'open';
const SOON_LINE = 'Paid plans open soon. We\'ll e-mail you as soon as they do, and your data is kept until then.';
// Google Analytics import (optional): an OAuth client from Google Cloud. Without it the feature is hidden.
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const GOOGLE_CLIENT_SECRET = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
const TRIAL_DAYS = Math.max(0, Number(process.env.TRIAL_DAYS || 14));
// Links in the account menu; each is hidden when not set.
const httpsUrl = v => (/^https:\/\/[^\s"'<>]+$/.test(v || '') ? v : null);
const LINKS = {
  help: httpsUrl(process.env.HELP_URL),
  feedback: httpsUrl(process.env.FEEDBACK_URL),
  support: /^[^\s@"'<>]+@[^\s@"'<>]+\.[a-z]{2,}$/i.test(process.env.SUPPORT_EMAIL || '') ? process.env.SUPPORT_EMAIL : null,
};
const LOGIN_TTL_MS = 30 * 864e5;
const RESET_TTL_MS = 60 * 60_000;
// Public address of this server, used in emailed links. Never taken from the request's Host
// header, so nobody can make a reset email point to their own site.
const BASE_URL = (() => {
  const v = (process.env.BASE_URL || (process.env.DOMAIN ? `https://${process.env.DOMAIN}` : '')).trim().replace(/\/+$/, '');
  return /^https?:\/\/[^\s"'<>/]+$/.test(v) ? v : `http://localhost:${process.env.PORT || 8000}`;
})();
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
  CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS funnels (
    id INTEGER PRIMARY KEY,
    domain TEXT NOT NULL REFERENCES sites(domain) ON DELETE CASCADE,
    name TEXT NOT NULL,
    steps TEXT NOT NULL,          -- JSON: [{ "type": "page" | "goal", "value": "/pricing" }]
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_funnels_domain ON funnels(domain);
  CREATE TABLE IF NOT EXISTS resets (
    token TEXT PRIMARY KEY,       -- sha256 of the emailed token
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_resets_user ON resets(user_id);
  -- Bots are kept apart from people so they never change visitor numbers.
  -- Only the bot's name is stored: no IP, no visitor id.
  CREATE TABLE IF NOT EXISTS bots (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    domain TEXT NOT NULL,
    bot TEXT NOT NULL,            -- e.g. 'Googlebot', 'GPTBot', 'Other bot'
    kind TEXT NOT NULL,           -- Search, AI, Social, SEO, Monitoring, Automation, Other
    pathname TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_bots_domain_ts ON bots(domain, ts);
  -- Traffic spike alerts, one row per site that has them on.
  CREATE TABLE IF NOT EXISTS alerts (
    domain TEXT PRIMARY KEY REFERENCES sites(domain) ON DELETE CASCADE,
    threshold INTEGER NOT NULL,   -- alert when this many visitors are online at once
    email INTEGER NOT NULL,
    telegram INTEGER NOT NULL,
    last_sent INTEGER NOT NULL DEFAULT 0
  );
  -- Site health: the latest check of each site's home page.
  CREATE TABLE IF NOT EXISTS monitors (
    domain TEXT PRIMARY KEY REFERENCES sites(domain) ON DELETE CASCADE,
    status TEXT NOT NULL,         -- up, warn, down
    result TEXT NOT NULL,         -- JSON from monitor.checkSite
    checked_at INTEGER NOT NULL,
    since INTEGER NOT NULL,       -- when the current status started
    fails INTEGER NOT NULL DEFAULT 0,
    notified INTEGER NOT NULL DEFAULT 0,   -- 1 = owner was told the site is down
    warn_sent_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS incidents (
    id INTEGER PRIMARY KEY,
    domain TEXT NOT NULL REFERENCES sites(domain) ON DELETE CASCADE,
    started INTEGER NOT NULL,
    ended INTEGER,
    title TEXT NOT NULL,
    detail TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_incidents_domain ON incidents(domain, started);
  -- Which AI crawlers robots.txt lets in, and whether llms.txt exists (monitor.checkAiAccess).
  CREATE TABLE IF NOT EXISTS ai_access (
    domain TEXT PRIMARY KEY REFERENCES sites(domain) ON DELETE CASCADE,
    result TEXT NOT NULL,
    checked_at INTEGER NOT NULL
  );
  -- Real-user speed: Core Web Vitals of one page load (ms; cls is unitless).
  CREATE TABLE IF NOT EXISTS vitals (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    domain TEXT NOT NULL,
    pathname TEXT NOT NULL,
    device TEXT,
    lcp REAL, cls REAL, inp REAL, fcp REAL, ttfb REAL
  );
  CREATE INDEX IF NOT EXISTS idx_vitals_domain_ts ON vitals(domain, ts);
  -- Frustration: rage clicks (3 fast clicks on one spot) and dead clicks (nothing happened).
  CREATE TABLE IF NOT EXISTS clicks (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    domain TEXT NOT NULL,
    pathname TEXT NOT NULL,
    kind TEXT NOT NULL,           -- rage, dead
    selector TEXT NOT NULL,
    label TEXT,
    device TEXT,
    visitor_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_clicks_domain_ts ON clicks(domain, ts);
  -- Short links and their QR codes: /go/<code> redirects to the page with UTM tags.
  CREATE TABLE IF NOT EXISTS links (
    id INTEGER PRIMARY KEY,
    domain TEXT NOT NULL REFERENCES sites(domain) ON DELETE CASCADE,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    url TEXT NOT NULL,            -- final address, UTM tags included
    campaign TEXT NOT NULL,
    created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS link_hits (
    id INTEGER PRIMARY KEY,
    link_id INTEGER NOT NULL REFERENCES links(id) ON DELETE CASCADE,
    ts INTEGER NOT NULL,
    device TEXT,
    country TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_link_hits ON link_hits(link_id, ts);
  -- AI crawlers that stopped coming: the last visit we already told the owner about.
  CREATE TABLE IF NOT EXISTS ai_gone (
    domain TEXT NOT NULL REFERENCES sites(domain) ON DELETE CASCADE,
    bot TEXT NOT NULL,
    last_seen INTEGER NOT NULL,
    PRIMARY KEY (domain, bot)
  );
`);

// Columns added after the first release.
{
  const cols = new Set(db.prepare('PRAGMA table_info(events)').all().map(c => c.name));
  for (const c of ['utm_medium', 'utm_campaign', 'channel', 'region', 'city', 'props']) {
    if (!cols.has(c)) db.exec(`ALTER TABLE events ADD COLUMN ${c} TEXT`);
  }
}

{
  const cols = new Set(db.prepare('PRAGMA table_info(users)').all().map(c => c.name));
  if (!cols.has('name')) db.exec('ALTER TABLE users ADD COLUMN name TEXT');
  if (!cols.has('theme')) db.exec('ALTER TABLE users ADD COLUMN theme TEXT');
  if (!cols.has('telegram_chat')) db.exec('ALTER TABLE users ADD COLUMN telegram_chat TEXT');
  if (!cols.has('telegram_code')) db.exec('ALTER TABLE users ADD COLUMN telegram_code TEXT');
  // Paid plan: key in PLANS, paid up to plan_until (ms), billed monthly or yearly.
  if (!cols.has('plan')) db.exec('ALTER TABLE users ADD COLUMN plan TEXT');
  if (!cols.has('plan_until')) db.exec('ALTER TABLE users ADD COLUMN plan_until INTEGER');
  if (!cols.has('plan_period')) db.exec('ALTER TABLE users ADD COLUMN plan_period TEXT');
  // When the current paid plan started: its pageviews are counted per month from this day.
  if (!cols.has('plan_start')) db.exec('ALTER TABLE users ADD COLUMN plan_start INTEGER');
  // Plan emails already sent, e.g. "trial-3d,trial-end,2026-12:80" so none goes out twice.
  if (!cols.has('plan_notes')) db.exec('ALTER TABLE users ADD COLUMN plan_notes TEXT');
  // The admin's own notes about a customer (only the admin sees them).
  if (!cols.has('admin_note')) db.exec('ALTER TABLE users ADD COLUMN admin_note TEXT');
}
// Admin record of every plan given or removed, with the payment received for it, if any.
db.exec(`CREATE TABLE IF NOT EXISTS plan_log (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, at INTEGER NOT NULL, plan TEXT NOT NULL, period TEXT,
  until INTEGER, amount REAL, currency TEXT, note TEXT)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_plan_log_user ON plan_log(user_id, at)');
// Messages sent with the contact form (bug reports, ideas, questions). No IP address is kept.
db.exec(`CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, topic TEXT NOT NULL, name TEXT, email TEXT NOT NULL,
  page TEXT, body TEXT NOT NULL, user_id INTEGER, done INTEGER NOT NULL DEFAULT 0)`);
// Starter, Growth and Business became Pro 10k, Pro 100k and Pro 1M: same pageviews, same dates,
// and no website limit any more. The plan log keeps the old names as they were sold.
function moveOldPlans() {
  for (const [old, to] of [['starter', 'pro_10k'], ['growth', 'pro_100k'], ['business', 'pro_1m']])
    db.prepare('UPDATE users SET plan = ? WHERE plan = ?').run(to, old);
}
moveOldPlans();
{
  // Secret for the read-only shared dashboard link; NULL = not shared.
  const cols = new Set(db.prepare('PRAGMA table_info(sites)').all().map(c => c.name));
  if (!cols.has('share_token')) db.exec('ALTER TABLE sites ADD COLUMN share_token TEXT');
  // When the "one step left" email went out for a site whose code never connected.
  if (!cols.has('setup_reminded')) db.exec('ALTER TABLE sites ADD COLUMN setup_reminded INTEGER');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_sites_share ON sites(share_token)');
  // Each site's own tracking file, /js/<script_id>.js, with the site and its settings built in, so
  // settings change from the dashboard without touching the site's code. Not a secret: it sits in the page.
  if (!cols.has('script_id')) db.exec('ALTER TABLE sites ADD COLUMN script_id TEXT');
  if (!cols.has('script_opts')) db.exec('ALTER TABLE sites ADD COLUMN script_opts TEXT');   // JSON; NULL = everything on
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_sites_script ON sites(script_id)');
}
// Numbers copied from Google Analytics: daily totals only, one row per day, kind and label.
// kind: total (label '') | page | entry | source | channel | country | device | browser | os.
db.exec(`
  CREATE TABLE IF NOT EXISTS imported (
    domain TEXT NOT NULL REFERENCES sites(domain) ON DELETE CASCADE,
    day TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL,
    visitors INTEGER NOT NULL DEFAULT 0, pageviews INTEGER NOT NULL DEFAULT 0, visits INTEGER NOT NULL DEFAULT 0,
    bounces INTEGER NOT NULL DEFAULT 0, duration INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (domain, kind, day, label)
  );
  CREATE TABLE IF NOT EXISTS ga_imports (
    domain TEXT PRIMARY KEY REFERENCES sites(domain) ON DELETE CASCADE,
    property TEXT NOT NULL, property_name TEXT, state TEXT NOT NULL,   -- running | done | failed
    started_at INTEGER NOT NULL, finished_at INTEGER, from_day TEXT, to_day TEXT,
    step INTEGER NOT NULL DEFAULT 0, steps INTEGER NOT NULL DEFAULT 0, error TEXT
  );
`);
// An import can't outlive the server (its Google token lived in memory only).
db.prepare("UPDATE ga_imports SET state = 'failed', finished_at = ?, error = ? WHERE state = 'running'")
  .run(Date.now(), 'The import stopped when the server restarted. Connect Google Analytics again to finish it.');
{
  // 'server' = sent by the site's server snippet (crawlers that don't run JavaScript); NULL = tracker script.
  const cols = new Set(db.prepare('PRAGMA table_info(bots)').all().map(c => c.name));
  if (!cols.has('via')) db.exec('ALTER TABLE bots ADD COLUMN via TEXT');
}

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

// A visit keeps the source it started with: later pages of the same visit have the
// site itself as referrer and must not be counted as "Direct".
function sessionFor(visitorId, now, attribution) {
  const s = sessions.get(visitorId);
  if (s && now - s.last < SESSION_TIMEOUT_MS) { s.last = now; return s; }
  const fresh = { id: crypto.randomBytes(8).toString('hex'), last: now, ...attribution() };
  sessions.set(visitorId, fresh);
  return fresh;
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

// Known bots by user agent: [pattern, name, kind]. First match wins, so specific names
// come before the generic catch-all.
const BOTS = [
  // AI crawlers and assistants
  [/GPTBot/i, 'GPTBot', 'AI'], [/ChatGPT-User/i, 'ChatGPT-User', 'AI'], [/OAI-SearchBot/i, 'OpenAI Search', 'AI'],
  [/Claude-User/i, 'Claude-User', 'AI'], [/Claude-SearchBot/i, 'Claude Search', 'AI'], [/ClaudeBot|anthropic-ai/i, 'ClaudeBot', 'AI'],
  [/Perplexity-User/i, 'Perplexity-User', 'AI'], [/PerplexityBot/i, 'PerplexityBot', 'AI'], [/Bytespider/i, 'Bytespider', 'AI'],
  [/CCBot/i, 'Common Crawl', 'AI'], [/Amazonbot/i, 'Amazonbot', 'AI'],
  [/meta-externalfetcher/i, 'Meta AI live', 'AI'], [/meta-externalagent/i, 'Meta AI', 'AI'], [/cohere-ai/i, 'Cohere', 'AI'],
  [/MistralAI-User/i, 'Mistral', 'AI'], [/YouBot/i, 'YouBot', 'AI'], [/Diffbot/i, 'Diffbot', 'AI'],
  // Search engines
  [/Googlebot|Google-InspectionTool|Storebot-Google|AdsBot-Google|Mediapartners-Google|GoogleOther/i, 'Googlebot', 'Search'],
  [/bingbot|BingPreview|adidxbot/i, 'Bingbot', 'Search'], [/DuckDuckBot|DuckAssistBot/i, 'DuckDuckBot', 'Search'],
  [/YandexBot|YandexRenderResourcesBot|YandexMobileBot/i, 'YandexBot', 'Search'], [/Baiduspider/i, 'Baiduspider', 'Search'],
  [/Applebot/i, 'Applebot', 'Search'], [/Slurp/i, 'Yahoo! Slurp', 'Search'], [/PetalBot/i, 'PetalBot', 'Search'],
  [/SeznamBot/i, 'SeznamBot', 'Search'], [/Yeti\//, 'Naver', 'Search'], [/Sogou/i, 'Sogou', 'Search'],
  // Link previews
  [/facebookexternalhit|facebookcatalog/i, 'Facebook preview', 'Social'], [/Twitterbot/i, 'Twitterbot', 'Social'],
  [/LinkedInBot/i, 'LinkedInBot', 'Social'], [/Slackbot|Slack-ImgProxy/i, 'Slackbot', 'Social'],
  [/Discordbot/i, 'Discordbot', 'Social'], [/TelegramBot/i, 'TelegramBot', 'Social'], [/^WhatsApp\//, 'WhatsApp preview', 'Social'],
  [/Pinterestbot/i, 'Pinterestbot', 'Social'], [/redditbot/i, 'Redditbot', 'Social'], [/SkypeUriPreview/i, 'Skype preview', 'Social'],
  // SEO tools
  [/AhrefsBot|AhrefsSiteAudit/i, 'AhrefsBot', 'SEO'], [/SemrushBot|SiteAuditBot/i, 'SemrushBot', 'SEO'],
  [/MJ12bot/i, 'Majestic', 'SEO'], [/DotBot/i, 'Moz DotBot', 'SEO'], [/rogerbot/i, 'Moz Rogerbot', 'SEO'],
  [/Screaming Frog/i, 'Screaming Frog', 'SEO'], [/BLEXBot/i, 'BLEXBot', 'SEO'], [/SerpstatBot/i, 'SerpstatBot', 'SEO'],
  [/DataForSeoBot/i, 'DataForSeoBot', 'SEO'],
  // Speed and uptime checks
  [/Lighthouse|PageSpeed/i, 'Lighthouse', 'Monitoring'], [/GTmetrix/i, 'GTmetrix', 'Monitoring'],
  [/Pingdom/i, 'Pingdom', 'Monitoring'], [/UptimeRobot/i, 'UptimeRobot', 'Monitoring'],
  [/StatusCake/i, 'StatusCake', 'Monitoring'], [/Site24x7/i, 'Site24x7', 'Monitoring'],
  // Scripts and automated browsers
  [/HeadlessChrome|PhantomJS|puppeteer|playwright|selenium/i, 'Headless browser', 'Automation'],
  [/^curl\/|^Wget\/|python-requests|python-urllib|aiohttp|Go-http-client|axios\/|node-fetch|undici|okhttp|^Java\/|Apache-HttpClient|libwww-perl|Scrapy/i,
    'Script', 'Automation'],
  // Anything else that calls itself a bot. "Cubot" is a phone brand, not a bot.
  [/(?<!cu)bot\b|bot\/|crawl|spider|scrape|preview/i, 'Other bot', 'Other'],
];
// Why an AI bot came. 'live': someone asked the assistant just now and it opened the page to answer;
// 'search': building the assistant's search index; anything else: collecting text for training.
const AI_PURPOSE = {
  'ChatGPT-User': 'live', ChatGPT: 'live', 'Claude-User': 'live', 'Perplexity-User': 'live', 'Meta AI live': 'live', Mistral: 'live',
  'OpenAI Search': 'search', 'Claude Search': 'search', PerplexityBot: 'search', YouBot: 'search',
};
const aiPurpose = bot => AI_PURPOSE[bot] || 'training';

function detectBot(ua, automated) {
  if (!ua) return { name: 'Unknown bot', kind: 'Other' };
  for (const [re, name, kind] of BOTS) if (re.test(ua)) return { name, kind };
  // The tracker reports navigator.webdriver: a browser run by Selenium, Playwright or similar.
  if (automated) return { name: 'Automated browser', kind: 'Automation' };
  return null;
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim();
    if (req.headers['x-real-ip']) return String(req.headers['x-real-ip']);
  }
  return req.socket.remoteAddress || '';
}

function locationFrom(req) {
  // Look the IP up in the local GeoIP DB; fall back to a CDN country header (Cloudflare / Vercel).
  const l = geoip.lookup(clientIp(req));
  if (l) return l;
  const c = req.headers['cf-ipcountry'] || req.headers['x-vercel-ip-country'];
  if (c && /^[A-Z]{2}$/.test(String(c)) && c !== 'XX') return { country: String(c), region: null, city: null };
  return { country: 'Unknown', region: null, city: null };
}

// Referrer hosts and utm_source values -> one friendly source name, so google.com,
// google.co.in and utm_source=google all count as "Google".
const SOURCE_HOSTS = [
  [/(^|\.)gemini\.google\.com$/, 'Gemini'],
  [/(^|\.)google\.[a-z.]+$/, 'Google'], [/(^|\.)bing\.com$/, 'Bing'], [/(^|\.)duckduckgo\.com$/, 'DuckDuckGo'],
  [/(^|\.)yahoo\.[a-z.]+$/, 'Yahoo!'], [/(^|\.)yandex\.[a-z.]+$/, 'Yandex'], [/(^|\.)baidu\.com$/, 'Baidu'],
  [/(^|\.)ecosia\.org$/, 'Ecosia'], [/^search\.brave\.com$/, 'Brave Search'], [/(^|\.)naver\.com$/, 'Naver'],
  [/(^|\.)facebook\.com$|^fb\.(com|me)$/, 'Facebook'], [/(^|\.)instagram\.com$/, 'Instagram'],
  [/^t\.co$|(^|\.)twitter\.com$|(^|\.)x\.com$/, 'Twitter'], [/(^|\.)linkedin\.com$|^lnkd\.in$/, 'LinkedIn'],
  [/(^|\.)reddit\.com$/, 'Reddit'], [/(^|\.)youtube\.com$|^youtu\.be$/, 'YouTube'],
  [/(^|\.)pinterest\.[a-z.]+$|^pin\.it$/, 'Pinterest'], [/(^|\.)tiktok\.com$/, 'TikTok'],
  [/(^|\.)whatsapp\.com$|^wa\.me$/, 'WhatsApp'], [/^t\.me$|(^|\.)telegram\.org$/, 'Telegram'],
  [/(^|\.)quora\.com$/, 'Quora'], [/(^|\.)threads\.net$/, 'Threads'], [/(^|\.)snapchat\.com$/, 'Snapchat'],
  [/(^|\.)chatgpt\.com$|^chat\.openai\.com$/, 'ChatGPT'], [/(^|\.)perplexity\.ai$/, 'Perplexity'],
  [/(^|\.)claude\.ai$/, 'Claude'], [/^copilot\.microsoft\.com$/, 'Copilot'],
  [/(^|\.)github\.com$/, 'GitHub'], [/^news\.ycombinator\.com$/, 'Hacker News'],
];
const SOURCE_ALIASES = {
  google: 'Google', bing: 'Bing', duckduckgo: 'DuckDuckGo', yahoo: 'Yahoo!', facebook: 'Facebook', fb: 'Facebook',
  instagram: 'Instagram', ig: 'Instagram', twitter: 'Twitter', x: 'Twitter', linkedin: 'LinkedIn',
  reddit: 'Reddit', youtube: 'YouTube', pinterest: 'Pinterest', tiktok: 'TikTok', whatsapp: 'WhatsApp',
  telegram: 'Telegram', quora: 'Quora', threads: 'Threads', chatgpt: 'ChatGPT', 'chatgpt.com': 'ChatGPT',
  perplexity: 'Perplexity', claude: 'Claude', gemini: 'Gemini', copilot: 'Copilot', github: 'GitHub',
};
const SEARCH = new Set(['Google', 'Bing', 'DuckDuckGo', 'Yahoo!', 'Yandex', 'Baidu', 'Ecosia', 'Brave Search', 'Naver']);
const SOCIAL = new Set(['Facebook', 'Instagram', 'Twitter', 'LinkedIn', 'Reddit', 'YouTube', 'Pinterest', 'TikTok',
  'WhatsApp', 'Telegram', 'Quora', 'Threads', 'Snapchat']);
const AI = new Set(['ChatGPT', 'Perplexity', 'Claude', 'Gemini', 'Copilot']);
const DIRECT = 'Direct / None';

function sourceName(raw) {
  const v = String(raw || '').trim();
  if (!v) return DIRECT;
  const host = v.toLowerCase().replace(/^www\./, '');
  for (const [re, name] of SOURCE_HOSTS) if (re.test(host)) return name;
  return SOURCE_ALIASES[host] || v;
}

function channelOf(source, medium) {
  const m = String(medium || '').toLowerCase();
  const paid = /^(cpc|ppc|paid|cpm|cpv|cpa|display|banner|retargeting)/.test(m) || m.includes('paid');
  if (source === DIRECT && !m) return 'Direct';
  if (SEARCH.has(source)) return paid ? 'Paid Search' : 'Organic Search';
  if (SOCIAL.has(source)) return paid ? 'Paid Social' : 'Organic Social';
  if (/e-?mail|newsletter/.test(m) || /mail/i.test(source)) return 'Email';
  if (AI.has(source)) return 'AI Assistants';
  if (m.includes('affiliate')) return 'Affiliates';
  if (paid) return 'Paid Other';
  if (m.includes('social')) return 'Organic Social';
  return source === DIRECT ? 'Direct' : 'Referral';
}

function sourceFrom(url, referrer, domain) {
  const utm = url.searchParams.get('utm_source') || url.searchParams.get('ref');
  if (utm) return sourceName(utm.slice(0, 100));
  if (!referrer) return DIRECT;
  try {
    const host = new URL(referrer).hostname.replace(/^www\./, '').toLowerCase();
    if (!host || host === domain || host.endsWith('.' + domain)) return DIRECT;
    return sourceName(host);
  } catch { return DIRECT; }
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
  return db.prepare(`SELECT u.id, u.email, u.name, u.theme, u.created_at, u.pass, u.telegram_chat, u.telegram_code, u.plan, u.plan_until, u.plan_period, u.plan_start FROM logins l JOIN users u ON u.id = l.user_id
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
  db.prepare('DELETE FROM resets WHERE expires <= ?').run(now);
  for (const [k, a] of attempts) if (now > a.reset) attempts.delete(k);
  for (const [k, t] of contactSent) if (!t.some(x => x > now - 60 * 60_000)) contactSent.delete(k);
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
  const name = String(body.name || '').trim().slice(0, 60) || null;
  const r = db.prepare('INSERT INTO users(email, pass, created_at, name) VALUES (?, ?, ?, ?)')
    .run(email, await hashPassword(password), Date.now(), name);
  const user = { id: Number(r.lastInsertRowid), email };
  claimLegacySites(user);
  startLogin(req, res, user.id);
  json(res, 201, { email });
}

// Contact form. Anyone can write; at most 5 messages an hour from one connection.
const CONTACT_TOPICS = { bug: '🐞 Bug report', idea: '💡 Suggestion', question: '💬 Question', billing: '💳 Billing' };
const contactSent = new Map();
async function handleContact(req, res, user) {
  const ip = clientIp(req), now = Date.now();
  const recent = (contactSent.get(ip) || []).filter(t => t > now - 60 * 60_000);
  if (recent.length >= 5) return json(res, 429, { error: 'You sent a few messages already. Please try again in an hour, or write to us by e-mail.' });
  const body = await readJson(req);
  if (!body) return json(res, 400, { error: 'Bad request' });
  if (String(body.website || '')) return json(res, 200, { ok: true });   // filled by a spam bot, quietly dropped
  const clean = (v, max) => String(v || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
  const topic = CONTACT_TOPICS[body.topic] ? body.topic : 'question';
  const email = clean(body.email, 254).toLowerCase();
  const name = clean(body.name, 80).replace(/\s+/g, ' ');
  const page = clean(body.page, 300).replace(/\s+/g, ' ');
  const text = clean(body.message, 4000);
  if (!EMAIL_RE.test(email)) return json(res, 400, { error: 'Enter a valid e-mail so we can reply.' });
  if (text.length < 5) return json(res, 400, { error: 'Write a few words in the message.' });
  recent.push(now); contactSent.set(ip, recent);
  const r = db.prepare('INSERT INTO messages(at, topic, name, email, page, body, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(now, topic, name || null, email, page || null, text, user ? user.id : null);
  json(res, 201, { ok: true });
  notifyContact({ id: Number(r.lastInsertRowid), topic, name, email, page, text, user }).catch(e => console.error('[contact] notify:', e.message));
}
async function notifyContact(m) {
  const subject = `${CONTACT_TOPICS[m.topic]} from ${m.name || m.email}`;
  const lines = [subject, `From: ${m.name ? `${m.name} <${m.email}>` : m.email}${m.user ? ' (customer)' : ''}`,
    ...(m.page ? [`Page: ${m.page}`] : []), '', m.text];
  const owner = ADMIN_EMAIL ? db.prepare('SELECT email, telegram_chat FROM users WHERE email = ?').get(ADMIN_EMAIL) : null;
  const to = (owner && owner.email) || LINKS.support || ADMIN_EMAIL;
  const html = `<div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.55;color:#1D1B18">` +
    `<p style="margin:0 0 6px;font-size:18px"><b>${escapeHtml(subject)}</b></p>` +
    lines.slice(1, m.page ? 3 : 2).map(l => `<p style="margin:0 0 4px;color:#6E6A63">${escapeHtml(l)}</p>`).join('') +
    `<p style="margin:14px 0 0;white-space:pre-wrap">${escapeHtml(m.text)}</p>` +
    `<p style="margin:18px 0 0;color:#6E6A63;font-size:13px">Reply to this e-mail to answer them. All messages: ${escapeHtml(BASE_URL)}/admin</p></div>`;
  await Promise.allSettled([
    to ? mailer.send({ to, fromName: `${APP_NAME} contact form`, replyTo: m.email, subject, text: lines.join('\n'), html }) : null,
    owner && owner.telegram_chat ? telegram.send(owner.telegram_chat, `📩 ${lines.join('\n')}`.slice(0, 4000)) : null,
  ]).then(r => r.forEach(x => x.status === 'rejected' && console.error('[contact] notify:', x.reason && x.reason.message)));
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

// ---------- Password reset ----------
// Always answers the same way, so the form can't be used to find out who has an account.
async function handleForgot(req, res) {
  if (tooManyAttempts(clientIp(req))) return json(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
  const body = await readJson(req);
  if (!body) return json(res, 400, { error: 'Bad request' });
  const email = String(body.email || '').trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) return json(res, 400, { error: 'Enter a valid email address.' });
  const user = db.prepare('SELECT id, email FROM users WHERE email = ?').get(email);
  const now = Date.now();
  // At most one email a minute per account.
  if (user && !db.prepare('SELECT 1 FROM resets WHERE user_id = ? AND created_at > ?').get(user.id, now - 60_000)) {
    const token = crypto.randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO resets(token, user_id, created_at, expires) VALUES (?, ?, ?, ?)')
      .run(sha256(token), user.id, now, now + RESET_TTL_MS);
    mailer.send(resetEmail(user.email, `${BASE_URL}/reset?token=${token}`))
      .catch(e => console.error('Could not send the password reset email:', e.message));
  }
  json(res, 200, { ok: true });
}

function resetEmail(to, link) {
  const app = APP_NAME, h = escapeHtml;
  return {
    to, fromName: app,
    subject: `Reset your ${app} password`,
    text: `Someone (hopefully you) asked to reset the password of your ${app} account.\n\n` +
      `Open this link to choose a new password. It works once and expires in 1 hour:\n${link}\n\n` +
      `If you didn't ask for this, ignore this email. Your password stays the same.`,
    html: `<div style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:15px;line-height:1.5;color:#1D1B18;max-width:480px">
<p>Someone (hopefully you) asked to reset the password of your <b>${h(app)}</b> account.</p>
<p><a href="${h(link)}" style="display:inline-block;background:#CF2F22;color:#fff;text-decoration:none;font-weight:600;padding:10px 18px;border-radius:999px">Choose a new password</a></p>
<p style="color:#6E6A63;font-size:13px">The link works once and expires in 1 hour. If the button doesn't work, copy this into your browser:<br>${h(link)}</p>
<p style="color:#6E6A63;font-size:13px">If you didn't ask for this, ignore this email. Your password stays the same.</p>
</div>`,
  };
}

async function handleReset(req, res) {
  if (tooManyAttempts(clientIp(req))) return json(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
  const body = await readJson(req);
  if (!body) return json(res, 400, { error: 'Bad request' });
  const password = String(body.password || '');
  if (password.length < 8 || password.length > 200) return json(res, 400, { error: 'Password must be at least 8 characters.' });
  const row = db.prepare('SELECT user_id FROM resets WHERE token = ? AND expires > ?')
    .get(sha256(String(body.token || '')), Date.now());
  if (!row) return json(res, 400, { error: 'This reset link is invalid or has expired. Ask for a new one.' });
  const pass = await hashPassword(password);
  db.prepare('UPDATE users SET pass = ? WHERE id = ?').run(pass, row.user_id);
  // Every old link and every logged-in device stops working; this browser gets a fresh login.
  db.prepare('DELETE FROM resets WHERE user_id = ?').run(row.user_id);
  db.prepare('DELETE FROM logins WHERE user_id = ?').run(row.user_id);
  startLogin(req, res, row.user_id);
  json(res, 200, { ok: true });
}

// Theme: 'system' follows the device; 'light'/'dark' are forced. Stored per account, and also in a
// plain (non-secret) cookie so the login page matches after logging out.
const THEMES = ['system', 'light', 'dark'];
const themeOf = v => (THEMES.includes(v) ? v : 'system');
function themeCookie(req, theme) {
  const secure = isHttps(req) ? '; Secure' : '';
  return theme === 'system' ? `theme=; Path=/; Max-Age=0; SameSite=Lax${secure}`
    : `theme=${theme}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
}
const withTheme = (html, theme) => (theme === 'light' || theme === 'dark')
  ? html.replace('<html lang="en">', `<html lang="en" data-theme="${theme}">`) : html;

function accountInfo(user) {
  const pl = planOf(user);
  const trialEnds = user.created_at + TRIAL_DAYS * DAY;
  const used = pl.limit ? cycleUsage(user.id, pl.cycle) : null;
  return {
    email: user.email, name: user.name || null, created_at: user.created_at, theme: themeOf(user.theme),
    plan: pl.plan, plan_name: pl.name, active: pl.active, period: pl.period || null, plan_until: pl.until || null,
    trial_ends: pl.plan === 'owner' ? null : trialEnds,
    trial_days_left: pl.plan === 'owner' ? null : Math.max(0, Math.ceil((trialEnds - Date.now()) / DAY)),
    usage: pl.limit ? { pageviews: used, limit: pl.limit, since: pl.cycle.start, resets_at: pl.cycle.end } : null,
    sites: { used: userSites(user).length, limit: pl.sites ?? null },
    plans: PLAN_LIST, plans_open: PLANS_OPEN, is_admin: pl.plan === 'owner',
    links: LINKS,
  };
}

async function handleUpdateAccount(req, res, user) {
  const body = await readJson(req);
  if (!body) return json(res, 400, { error: 'Bad request' });
  const next = { ...user };
  if ('name' in body) next.name = String(body.name || '').trim().slice(0, 60) || null;
  if ('theme' in body) {
    if (!THEMES.includes(body.theme)) return json(res, 400, { error: 'Unknown theme' });
    next.theme = body.theme;
  }
  db.prepare('UPDATE users SET name = ?, theme = ? WHERE id = ?').run(next.name, next.theme, user.id);
  const headers = {};
  if ('theme' in body) headers['Set-Cookie'] = themeCookie(req, next.theme);
  json(res, 200, accountInfo(next), headers);
}

async function handleChangePassword(req, res, user) {
  if (tooManyAttempts(clientIp(req))) return json(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
  const body = await readJson(req);
  if (!body) return json(res, 400, { error: 'Bad request' });
  if (!(await verifyPassword(String(body.current || ''), user.pass))) return json(res, 400, { error: 'Your current password is wrong.' });
  const password = String(body.password || '');
  if (password.length < 8 || password.length > 200) return json(res, 400, { error: 'New password must be at least 8 characters.' });
  db.prepare('UPDATE users SET pass = ? WHERE id = ?').run(await hashPassword(password), user.id);
  db.prepare('DELETE FROM resets WHERE user_id = ?').run(user.id);
  // Log out every other device; keep this one.
  db.prepare('DELETE FROM logins WHERE user_id = ? AND token != ?').run(user.id, sha256(cookies(req).sid || ''));
  json(res, 200, { ok: true });
}

async function handleDeleteAccount(req, res, user) {
  if (tooManyAttempts(clientIp(req))) return json(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
  const body = await readJson(req);
  if (!body || !(await verifyPassword(String(body.password || ''), user.pass))) {
    return json(res, 400, { error: 'Your password is wrong.' });
  }
  db.exec('BEGIN');
  try {
    for (const { domain } of db.prepare('SELECT domain FROM sites WHERE user_id = ?').all(user.id)) {
      db.prepare('DELETE FROM events WHERE domain = ?').run(domain);
      db.prepare('DELETE FROM bots WHERE domain = ?').run(domain);
      db.prepare('DELETE FROM vitals WHERE domain = ?').run(domain);
      db.prepare('DELETE FROM clicks WHERE domain = ?').run(domain);
      db.prepare('DELETE FROM funnels WHERE domain = ?').run(domain);
      db.prepare('DELETE FROM imported WHERE domain = ?').run(domain);
      db.prepare('DELETE FROM ga_imports WHERE domain = ?').run(domain);
    }
    db.prepare('DELETE FROM sites WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM logins WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM resets WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
    // Payments stay in the books, but without the admin's notes about this person.
    db.prepare('UPDATE plan_log SET note = NULL WHERE user_id = ?').run(user.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  json(res, 200, { ok: true });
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
// What the site's own tracking file measures. Each is on unless the owner turns it off.
const SCRIPT_OPTS = ['links', 'clicks', 'speed'];
const SCRIPT_ID_RE = /^[A-Za-z0-9_-]{16}$/;
function scriptOpts(raw) {
  let o = {};
  try { o = JSON.parse(raw || '{}') || {}; } catch { o = {}; }
  return Object.fromEntries(SCRIPT_OPTS.map(k => [k, o[k] !== false]));
}
// The site's script id, made the first time it is asked for (sites added before this feature have none).
function scriptIdOf(domain) {
  const row = db.prepare('SELECT script_id FROM sites WHERE domain = ?').get(domain);
  if (!row) return null;
  if (row.script_id) return row.script_id;
  const id = crypto.randomBytes(12).toString('base64url');
  db.prepare('UPDATE sites SET script_id = ? WHERE domain = ? AND script_id IS NULL').run(id, domain);
  return db.prepare('SELECT script_id FROM sites WHERE domain = ?').get(domain).script_id;
}
function scriptInfo(domain) {
  const id = scriptIdOf(domain);
  const row = db.prepare('SELECT script_opts FROM sites WHERE domain = ?').get(domain);
  return { id, src: `${BASE_URL}/js/${id}.js`, options: scriptOpts(row && row.script_opts) };
}
// The tracker with the site and its settings filled in. Only "off" settings are written.
function siteTracker(id) {
  const row = db.prepare('SELECT domain, script_opts FROM sites WHERE script_id = ?').get(id);
  if (!row) return null;
  const cfg = { d: row.domain };
  for (const [k, on] of Object.entries(scriptOpts(row.script_opts))) if (!on) cfg[k] = false;
  return Buffer.from(trackerJs.toString().replace('var C = {};', `var C = ${JSON.stringify(cfg).replace(/</g, '\\u003c')};`));
}

// Our own website counts its visitors with our own script: once the owner (ADMIN_EMAIL) adds
// this site's domain in the dashboard, every public page gets that site's tracking tag.
const SELF_DOMAIN = normalizeDomain(BASE_URL);
function selfTag() {
  if (!SELF_DOMAIN || !ADMIN_EMAIL) return '';
  const own = db.prepare('SELECT 1 FROM sites s JOIN users u ON u.id = s.user_id WHERE s.domain = ? AND u.email = ?').get(SELF_DOMAIN, ADMIN_EMAIL);
  return own ? `<script defer src="/js/${scriptIdOf(SELF_DOMAIN)}.js"></script>\n` : '';
}
const withSelfTag = html => { const t = selfTag(); return t ? html.replace('</head>', `${t}</head>`) : html; };

// ---------- Google Analytics import ----------
const GA_REDIRECT = `${BASE_URL}/ga/callback`;
const gaStates = new Map();    // OAuth state -> { userId, domain, exp }: the sign-in we sent to Google
const gaPending = new Map();   // key -> { userId, domain, token, expiresAt, props, exp }: signed in, property not picked yet
const gaJobs = new Set();      // domains with an import running in this process
const sweep = m => { const now = Date.now(); for (const [k, v] of m) if (v.exp < now) m.delete(k); };
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);

// The import stops the day before this site's first visit was recorded here, so no day is counted twice.
function gaLastDay(domain, now = Date.now()) {
  const first = db.prepare('SELECT MIN(ts) AS t FROM events WHERE domain = ?').get(domain).t;
  return isoDay((first || now) - DAY);
}

function gaInfo(domain) {
  const job = db.prepare('SELECT * FROM ga_imports WHERE domain = ?').get(domain);
  const range = db.prepare("SELECT MIN(day) AS a, MAX(day) AS b FROM imported WHERE domain = ? AND kind = 'total'").get(domain);
  return {
    available: !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET),
    job: job ? { state: job.state, property: job.property_name || job.property, started_at: job.started_at, finished_at: job.finished_at,
      step: job.step, steps: job.steps, error: job.error } : null,
    imported: range.a ? { from: range.a, to: range.b } : null,
    last_day: gaLastDay(domain),
  };
}

const gaNames = (src, medium) => {
  const source = /^\(direct\)$|^\(not set\)$|^$/.test(src) ? DIRECT : sourceName(src);
  const m = /^\((none|not set)\)$/.test(medium) ? '' : medium;
  return { source, channel: channelOf(source, m) };
};

// Copies every report into `imported`, replacing an earlier import. Runs in the background.
async function runGaImport(domain, prop, token) {
  const from = ga.FIRST_DAY, to = gaLastDay(domain);
  const steps = ga.REPORTS.length;
  db.prepare(`INSERT INTO ga_imports(domain, property, property_name, state, started_at, step, steps) VALUES (?, ?, ?, 'running', ?, 0, ?)
    ON CONFLICT(domain) DO UPDATE SET property = excluded.property, property_name = excluded.property_name, state = 'running',
    started_at = excluded.started_at, finished_at = NULL, from_day = NULL, to_day = NULL, step = 0, steps = excluded.steps, error = NULL`)
    .run(domain, prop.id, prop.name, Date.now(), steps);
  gaJobs.add(domain);
  try {
    if (to < from) throw new ga.GaError('There is nothing to import: this site was already recorded here before Google Analytics 4 existed.');
    const fetched = [];
    for (const [i, r] of ga.REPORTS.entries()) {
      fetched.push(...ga.toRows(r.kind, await ga.report(token, prop.id, { from, to, ...r }), gaNames));
      db.prepare('UPDATE ga_imports SET step = ? WHERE domain = ?').run(i + 1, domain);
    }
    // Several GA values can share one name here (google and google.com are both "Google"), so add them up.
    const put = db.prepare(`INSERT INTO imported(domain, day, kind, label, visitors, pageviews, visits, bounces, duration)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(domain, kind, day, label) DO UPDATE SET
      visitors = visitors + excluded.visitors, pageviews = pageviews + excluded.pageviews, visits = visits + excluded.visits,
      bounces = bounces + excluded.bounces, duration = duration + excluded.duration`);
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM imported WHERE domain = ?').run(domain);
      for (const x of fetched) put.run(domain, x.day, x.kind, x.label, x.visitors, x.pageviews, x.visits, x.bounces, x.duration);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    const range = db.prepare("SELECT MIN(day) AS a, MAX(day) AS b FROM imported WHERE domain = ? AND kind = 'total'").get(domain);
    db.prepare("UPDATE ga_imports SET state = 'done', finished_at = ?, from_day = ?, to_day = ?, error = ? WHERE domain = ?")
      .run(Date.now(), range.a, range.b, range.a ? null : 'Google Analytics had no visits for this property.', domain);
  } catch (e) {
    const msg = e instanceof ga.GaError ? e.message : 'Something went wrong while importing. Try again.';
    if (!(e instanceof ga.GaError)) console.error('GA import', domain, e);
    db.prepare("UPDATE ga_imports SET state = 'failed', finished_at = ?, error = ? WHERE domain = ?").run(Date.now(), msg, domain);
  } finally {
    gaJobs.delete(domain);
    ga.revoke(token);
  }
}

// Imported numbers for a day range ('YYYY-MM-DD'), or null when there are none.
function importedTotals(domain, a, b) {
  const r = db.prepare(`SELECT SUM(visitors) AS visitors, SUM(pageviews) AS pageviews, SUM(visits) AS visits,
    SUM(bounces) AS bounces, SUM(duration) AS duration FROM imported WHERE domain = ? AND kind = 'total' AND day BETWEEN ? AND ?`).get(domain, a, b);
  return r.visits || r.visitors || r.pageviews ? r : null;
}

const domainOfScript = id => (db.prepare('SELECT domain FROM sites WHERE script_id = ?').get(id) || {}).domain || null;
function ownsSite(user, domain) {
  return !!db.prepare('SELECT 1 FROM sites WHERE domain = ? AND user_id = ?').get(domain, user.id);
}

async function handleAddSite(req, res, user) {
  const body = await readJson(req);
  if (!body) return json(res, 400, { error: 'Bad request' });
  const domain = normalizeDomain(body.domain);
  if (!domain) return json(res, 400, { error: 'Enter a domain like example.com' });
  if (siteExists.get(domain)) return json(res, 409, { error: 'This site is already registered.' });
  const pl = planOf(user);
  if (pl.sites != null && userSites(user).length >= pl.sites) {
    return json(res, 403, { error: `Your ${pl.plan === 'trial' ? 'free trial' : `${pl.name} plan`} allows ${pl.sites === 1 ? '1 website' : `up to ${pl.sites} websites`}. ${pl.plan === 'trial' ? (PLANS_OPEN ? 'Choose Pro in Settings for unlimited websites.' : 'Pro, with unlimited websites, opens soon.') : 'Contact us to add more.'}`, site_limit: pl.sites });
  }
  db.prepare('INSERT INTO sites(domain, user_id, created_at) VALUES (?, ?, ?)').run(domain, user.id, Date.now());
  json(res, 201, { domain });
}

function handleDeleteSite(res, user, domain) {
  if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM events WHERE domain = ?').run(domain);
    db.prepare('DELETE FROM bots WHERE domain = ?').run(domain);
    db.prepare('DELETE FROM vitals WHERE domain = ?').run(domain);
    db.prepare('DELETE FROM clicks WHERE domain = ?').run(domain);
    db.prepare('DELETE FROM funnels WHERE domain = ?').run(domain);
    db.prepare('DELETE FROM imported WHERE domain = ?').run(domain);
    db.prepare('DELETE FROM ga_imports WHERE domain = ?').run(domain);
    db.prepare('DELETE FROM sites WHERE domain = ?').run(domain);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  json(res, 200, { ok: true });
}

// ---------- Plans and limits ----------
// One plan, Pro, with every feature and as many websites as you like, priced by pageviews a month
// across all of an account's sites. Each step: [pageviews, ₹ a month, $ a month]; yearly = 10 months.
// Above the last step: "Contact us".
const PRO_STEPS = [
  [10_000, 499, 9], [25_000, 799, 14], [50_000, 1099, 19], [100_000, 1499, 25],
  [250_000, 1999, 34], [500_000, 2999, 49], [1_000_000, 4199, 69], [2_000_000, 5999, 99],
];
const pvShort = n => n >= 1e6 ? `${n / 1e6}M` : `${n / 1000}k`;
const PLANS = Object.fromEntries(PRO_STEPS.map(([pv, inr, usd]) => [`pro_${pvShort(pv).toLowerCase()}`,
  { name: `Pro ${pvShort(pv)}`, pageviews: pv, sites: null, inr: [inr, inr * 10], usd: [usd, usd * 10] }]));
const PLAN_LIST = Object.entries(PLANS).map(([key, p]) => ({ key, ...p }));
// Plans sold before Pro, still named in the plan log.
const OLD_PLAN_NAMES = { starter: 'Starter', growth: 'Growth', business: 'Business' };
const planName = key => (PLANS[key] || {}).name || OLD_PLAN_NAMES[key] || key;
const TRIAL_PAGEVIEWS = Math.max(100, Math.floor(Number(process.env.TRIAL_PAGEVIEWS || 10_000)));
const TRIAL_SITES = Math.max(1, Math.floor(Number(process.env.TRIAL_SITES || 1)));
// Pageviews are counted per plan month: from the day the plan started, to the same day next month
// (bought on the 10th: 10 Dec to 10 Jan, 10 Jan to 10 Feb...). A trial is counted as a whole.
// Days past a month's end are clamped: bought on 31 January, the next month starts on 28 February.
function addMonths(anchor, k) {
  const d = new Date(anchor), y = d.getUTCFullYear(), m = d.getUTCMonth() + k;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}
function cycleOf(anchor, now = Date.now()) {
  const a = new Date(anchor), n = new Date(now);
  let k = (n.getUTCFullYear() - a.getUTCFullYear()) * 12 + n.getUTCMonth() - a.getUTCMonth();
  if (addMonths(anchor, k) > now) k--;
  k = Math.max(0, k);
  return { start: addMonths(anchor, k), end: addMonths(anchor, k + 1) };
}
// Plans given before plan_start existed: work it back from the end date.
const planStartOf = user => user.plan_start || addMonths(user.plan_until, user.plan_period === 'yearly' ? -12 : -1);
const dayKey = ms => new Date(ms).toISOString().slice(0, 10);
const isOwner = user => !!ADMIN_EMAIL && user.email === ADMIN_EMAIL;

// { plan, name, active, limit, until, period, reason }. Not active = dashboard locked, nothing tracked.
function planOf(user, now = Date.now()) {
  if (isOwner(user)) return { plan: 'owner', name: 'Owner', active: true, limit: null, sites: null };
  if (user.plan && PLANS[user.plan] && user.plan_until > now) {
    return { plan: user.plan, name: PLANS[user.plan].name, active: true, limit: PLANS[user.plan].pageviews, sites: PLANS[user.plan].sites, until: user.plan_until, period: user.plan_period,
      cycle: cycleOf(planStartOf(user), now) };
  }
  const trialEnds = user.created_at + TRIAL_DAYS * DAY;
  if (!user.plan && now < trialEnds) return { plan: 'trial', name: 'Free trial', active: true, limit: TRIAL_PAGEVIEWS, sites: TRIAL_SITES, until: trialEnds, cycle: { start: user.created_at, end: trialEnds } };
  if (user.plan) return { plan: 'expired', name: `${planName(user.plan)} (expired)`, active: false, limit: null, until: user.plan_until, reason: 'expired' };
  return { plan: 'trial_ended', name: 'Trial ended', active: false, limit: null, until: trialEnds, reason: 'trial_ended' };
}

// Pageviews this plan month on all of a user's sites. Counted from the database once a
// minute and kept up to date in memory in between, so the limit check costs nothing per event.
const usageCache = new Map();   // user id -> { start, n, at }
function cycleUsage(userId, cycle, now = Date.now()) {
  let u = usageCache.get(userId);
  if (!u || u.start !== cycle.start || now - u.at > 60_000) {
    const n = db.prepare(`SELECT COUNT(*) AS n FROM events WHERE name = 'pageview' AND ts >= ?
      AND domain IN (SELECT domain FROM sites WHERE user_id = ?)`).get(cycle.start, userId).n;
    u = { start: cycle.start, n, at: now }; usageCache.set(userId, u);
  }
  return u.n;
}

// Can this site record anything right now? Owner lookups are cached for a minute.
const gateCache = new Map();    // domain -> { user, at }
const siteOwnerQ = db.prepare('SELECT u.* FROM sites s JOIN users u ON u.id = s.user_id WHERE s.domain = ?');
// A site's place among its owner's sites, oldest first (1 = first added).
const siteRankQ = db.prepare(`SELECT COUNT(*) AS n FROM sites a, sites b WHERE b.domain = ? AND a.user_id = b.user_id
  AND (a.created_at < b.created_at OR (a.created_at = b.created_at AND a.domain <= b.domain))`);
function siteGate(domain, now = Date.now()) {
  let g = gateCache.get(domain);
  if (!g || now - g.at > 60_000) {
    g = { user: siteOwnerQ.get(domain) || null, rank: siteRankQ.get(domain).n, at: now }; gateCache.set(domain, g);
  }
  return g;
}
const siteOwner = (domain, now = Date.now()) => siteGate(domain, now).user;
// Sites past the plan's site count (newest first) stop recording until the plan allows them again.
function siteOverLimit(domain, pl, now = Date.now()) {
  return pl.sites != null && siteGate(domain, now).rank > pl.sites;
}
function trackingAllowed(domain, now = Date.now()) {
  const user = siteOwner(domain, now);
  if (!user) return true;                  // legacy site without an account
  const pl = planOf(user, now);
  if (!pl.active || siteOverLimit(domain, pl, now)) return false;
  return pl.limit == null || cycleUsage(user.id, pl.cycle, now) < pl.limit;
}
// After a pageview is stored: count it, and warn the owner at 80 % and 100 % (once a month each).
function countPageview(domain, now = Date.now()) {
  const user = siteOwner(domain, now);
  if (!user) return;
  const pl = planOf(user, now);
  if (pl.limit == null) return;
  const u = usageCache.get(user.id);
  if (u && u.start === pl.cycle.start) u.n++;
  const n = cycleUsage(user.id, pl.cycle, now);
  for (const [pct, at] of [[100, pl.limit], [80, Math.floor(pl.limit * 0.8)]]) {
    if (n < at) continue;
    const note = `${dayKey(pl.cycle.start)}:${pct}`;
    if (addPlanNote(user.id, note)) usageEmail(user, pl, pct, now).catch(e => console.error('[plan] usage email:', e.message));
    break;
  }
}
// Records a sent plan email; false if it was already sent.
function addPlanNote(userId, note) {
  const row = db.prepare('SELECT plan_notes FROM users WHERE id = ?').get(userId);
  const notes = String((row && row.plan_notes) || '').split(',').filter(Boolean);
  if (notes.includes(note)) return false;
  // Keep only this and last month's usage notes plus the trial notes.
  const keep = notes.filter(x => !/^\d{4}-\d{2}(-\d{2})?:/.test(x) || x >= dayKey(Date.now() - 70 * DAY));
  db.prepare('UPDATE users SET plan_notes = ? WHERE id = ?').run([...keep, note].join(','), userId);
  return true;
}
const fmtInt = n => Number(n).toLocaleString('en-US');
const fmtDay = ms => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
async function usageEmail(user, pl, pct, now) {
  const link = `${BASE_URL}/settings#plan`;
  const used = cycleUsage(user.id, pl.cycle, now);
  const lines = pl.plan === 'trial' ? (pct >= 100
    ? [`⛔ Tracking paused: you've used all ${fmtInt(pl.limit)} pageviews of your free trial`,
      PLANS_OPEN ? 'New visits are not being recorded. Choose a plan to start tracking again right away: your data so far is kept.'
        : `New visits are not being recorded. ${SOON_LINE}`]
    : [`⚠️ You've used 80% of your free trial's pageviews`,
      `${fmtInt(used)} of ${fmtInt(pl.limit)} pageviews. When the limit is reached, new visits stop being recorded${PLANS_OPEN ? ' until you choose a plan' : ''}.`])
    : pct >= 100
    ? [`⛔ Tracking paused: you've used all ${fmtInt(pl.limit)} pageviews for this month`,
      `Your ${pl.name} plan includes ${fmtInt(pl.limit)} pageviews a month across all your sites. New visits are not being recorded until ${fmtDay(pl.cycle.end)}, when your next month starts.`,
      'Move up a step of Pro to start tracking again right away.']
    : [`⚠️ You've used 80% of this month's pageviews`,
      `${fmtInt(used)} of ${fmtInt(pl.limit)} pageviews on your ${pl.name} plan, counted since ${fmtDay(pl.cycle.start)}. When the limit is reached, new visits stop being recorded until ${fmtDay(pl.cycle.end)}.`];
  await notifyUser(user, lines[0].replace(/^\S+ /, ''), lines, link, 'See plans');
}

// Hourly: trial ending in 3 days, trial ended, paid plan running out in 3 days / ran out.
async function checkPlanReminders(now = Date.now()) {
  const sent = [];
  for (const user of db.prepare('SELECT * FROM users').all()) {
    if (isOwner(user)) continue;
    const pl = planOf(user, now);
    const link = `${BASE_URL}/settings#plan`;
    let note, lines;
    if (pl.plan === 'trial' && pl.until - now <= 3 * DAY) {
      note = 'trial-3d';
      lines = [`Your free trial ends on ${fmtDay(pl.until)}`, !PLANS_OPEN ? `After that your dashboard is locked and new visits are no longer recorded. ${SOON_LINE}` : `Choose a plan to keep your dashboard and keep tracking visitors. Pro starts at ${money('inr', PLAN_LIST[0].inr[0])} / ${money('usd', PLAN_LIST[0].usd[0])} a month, with every feature and unlimited websites.`];
    } else if (pl.plan === 'trial_ended') {
      note = 'trial-end';
      lines = ['Your free trial has ended', `Your dashboard is locked and new visits are no longer recorded. ${PLANS_OPEN ? 'Choose a plan to pick up where you left off: your data so far is kept.' : SOON_LINE}`];
    } else if (pl.active && pl.plan !== 'trial' && pl.until - now <= 3 * DAY) {
      note = `renew-${pl.until}`;
      lines = [`Your ${pl.name} plan runs out on ${fmtDay(pl.until)}`, 'Renew it to keep your dashboard and keep tracking visitors.'];
    } else if (pl.plan === 'expired') {
      note = `expired-${pl.until}`;
      lines = ['Your plan has run out', 'Your dashboard is locked and new visits are no longer recorded. Renew to pick up where you left off: your data so far is kept.'];
    }
    if (!note || !addPlanNote(user.id, note)) continue;
    sent.push(`${user.email}:${note}`);
    await notifyUser(user, lines[0], lines, link, PLANS_OPEN ? 'Choose a plan' : 'See plans').catch(e => console.error('[plan] reminder:', e.message));
  }
  return sent;
}

// Admin: give or extend a plan by hand (until online payments are switched on).
function setPlan(userId, plan, period, now = Date.now(), pay = {}) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) return null;
  let until = null;
  if (plan === 'none') {
    db.prepare('UPDATE users SET plan = NULL, plan_until = NULL, plan_period = NULL, plan_start = NULL WHERE id = ?').run(userId);
  } else {
    // Extending the same, still-running plan adds to its end date and keeps its monthly reset day;
    // anything else (first plan, a different plan, a lapsed one) starts today with a fresh month.
    const extend = user.plan === plan && user.plan_until > now;
    const from = extend ? user.plan_until : now;
    const start = extend ? planStartOf(user) : now;
    const d = new Date(from);
    until = period === 'yearly' ? Date.UTC(d.getUTCFullYear() + 1, d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes())
      : Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes());
    db.prepare('UPDATE users SET plan = ?, plan_until = ?, plan_period = ?, plan_start = ? WHERE id = ?').run(plan, until, period, start, userId);
  }
  gateCache.clear(); usageCache.delete(userId);
  const amount = Number(pay.amount) > 0 ? Math.round(Number(pay.amount) * 100) / 100 : null;
  db.prepare('INSERT INTO plan_log(user_id, at, plan, period, until, amount, currency, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(userId, now, plan, plan === 'none' ? null : period, until, amount, amount ? (pay.currency === 'usd' ? 'usd' : 'inr') : null,
      String(pay.note || '').trim().slice(0, 300) || null);
  return db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
}
function adminUsers(now = Date.now()) {
  return db.prepare('SELECT * FROM users ORDER BY created_at DESC LIMIT 500').all().map(u => {
    const pl = planOf(u, now);
    return { id: u.id, email: u.email, name: u.name || null, created_at: u.created_at, plan: pl.plan, plan_name: pl.name,
      active: pl.active, until: pl.until || null, period: pl.period || null,
      pageviews: pl.cycle ? cycleUsage(u.id, pl.cycle, now) : null, limit: pl.limit, resets_at: pl.cycle && pl.plan !== 'trial' ? pl.cycle.end : null,
      sites: db.prepare('SELECT COUNT(*) AS n FROM sites WHERE user_id = ?').get(u.id).n };
  });
}

// The admin portal: every customer with their plan, usage, sites and last activity, plus totals.
const lastEventQ = db.prepare('SELECT MAX(ts) AS t FROM events WHERE domain = ?');
function adminCustomer(u, now = Date.now()) {
  const pl = planOf(u, now);
  const sites = db.prepare('SELECT domain, created_at FROM sites WHERE user_id = ? ORDER BY created_at').all(u.id)
    .map(x => ({ domain: x.domain, created_at: x.created_at, last_seen: lastEventQ.get(x.domain).t || null }));
  const last = Math.max(0, ...sites.map(x => x.last_seen || 0)) || null;
  return {
    id: u.id, email: u.email, name: u.name || null, created_at: u.created_at, plan: pl.plan, plan_name: pl.name,
    active: pl.active, until: pl.until || null, period: pl.period || null,
    pageviews: pl.cycle ? cycleUsage(u.id, pl.cycle, now) : null, limit: pl.limit,
    resets_at: pl.cycle && pl.plan !== 'trial' ? pl.cycle.end : null,
    sites, last_seen: last, telegram: !!u.telegram_chat, note: u.admin_note || '',
  };
}
function adminOverview(now = Date.now()) {
  const customers = db.prepare('SELECT * FROM users ORDER BY created_at DESC').all().filter(u => !isOwner(u)).map(u => adminCustomer(u, now));
  const paying = customers.filter(c => PLANS[c.plan] && c.active);
  const since = (ms, cur) => db.prepare('SELECT COALESCE(SUM(amount), 0) AS n FROM plan_log WHERE at >= ? AND currency = ?').get(ms, cur).n;
  const d = new Date(now), monthStartAt = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const dayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const signups = [];
  for (let i = 29; i >= 0; i--) {
    const from = dayStart - i * DAY;
    signups.push({ day: from, n: customers.filter(c => c.created_at >= from && c.created_at < from + DAY).length });
  }
  return {
    summary: {
      customers: customers.length, paying: paying.length,
      trial: customers.filter(c => c.plan === 'trial').length,
      ended: customers.filter(c => !c.active).length,
      ending_soon: customers.filter(c => c.active && c.until && c.until - now <= 7 * DAY).length,
      near_limit: customers.filter(c => c.limit && c.pageviews >= c.limit * 0.8).length,
      by_plan: Object.fromEntries(PLAN_LIST.map(p => [p.key, paying.filter(c => c.plan === p.key).length])),
      collected_month: { inr: since(monthStartAt, 'inr'), usd: since(monthStartAt, 'usd') },
      signups_30d: signups.reduce((t, x) => t + x.n, 0),
    },
    signups, customers, plans: PLAN_LIST,
  };
}
const adminHistory = userId => db.prepare('SELECT at, plan, period, until, amount, currency, note FROM plan_log WHERE user_id = ? ORDER BY at DESC, id DESC').all(userId)
  .map(h => ({ ...h, name: h.plan === 'none' ? null : planName(h.plan) }));
const csvCell = v => { const t = v == null ? '' : String(v); return /[",\n\r]|^[=+\-@]/.test(t) ? `"${(/^[=+\-@]/.test(t) ? "'" : '') + t.replace(/"/g, '""')}"` : t; };
function adminCsv(now = Date.now()) {
  const day = ms => (ms ? new Date(ms).toISOString().slice(0, 10) : '');
  const rows = [['email', 'name', 'plan', 'active', 'period', 'plan_until', 'pageviews', 'limit', 'resets_on', 'sites', 'domains', 'last_seen', 'joined', 'telegram', 'note']];
  for (const c of adminOverview(now).customers) {
    rows.push([c.email, c.name, c.plan_name, c.active ? 'yes' : 'no', c.period, day(c.until), c.pageviews, c.limit, day(c.resets_at),
      c.sites.length, c.sites.map(x => x.domain).join(' '), day(c.last_seen), day(c.created_at), c.telegram ? 'yes' : 'no', c.note]);
  }
  return '\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

// ---------- Ingest ----------
// Older rows: rename raw hosts to friendly source names and fill in the channel.
{
  const rename = db.prepare('UPDATE events SET source = ? WHERE source = ?');
  for (const { source } of db.prepare('SELECT DISTINCT source FROM events WHERE channel IS NULL').all()) {
    const name = source === DIRECT ? DIRECT : sourceName(source);
    if (name !== source) rename.run(name, source);
  }
  const setChannel = db.prepare('UPDATE events SET channel = ? WHERE channel IS NULL AND source IS ? AND utm_medium IS ?');
  for (const r of db.prepare('SELECT DISTINCT source, utm_medium FROM events WHERE channel IS NULL').all()) {
    setChannel.run(channelOf(r.source, r.utm_medium), r.source, r.utm_medium);
  }
}

// One-time fix for data recorded before visits kept their first source: give every
// event the source, campaign and channel of the first event of its visit.
if (!db.prepare("SELECT 1 FROM meta WHERE key = 'visit_attribution'").get()) {
  db.exec(`UPDATE events SET (source, utm_medium, utm_campaign, channel) = (
      SELECT f.source, f.utm_medium, f.utm_campaign, f.channel FROM events f
      WHERE f.session_id = events.session_id ORDER BY f.ts, f.id LIMIT 1);
    INSERT INTO meta(key, value) VALUES ('visit_attribution', '1');`);
}

const insertBot = db.prepare('INSERT INTO bots(ts, domain, bot, kind, pathname, via) VALUES (?, ?, ?, ?, ?, ?)');
// The same crawler hit reported by both the server snippet and the script counts once.
const insertVital = db.prepare('INSERT INTO vitals(ts, domain, pathname, device, lcp, cls, inp, fcp, ttfb) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
const insertClick = db.prepare('INSERT INTO clicks(ts, domain, pathname, kind, selector, label, device, visitor_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
const recentBot = db.prepare('SELECT 1 FROM bots WHERE domain = ? AND bot = ? AND pathname = ? AND ts >= ? LIMIT 1');
const ASSET_RE = /\.(css|js|mjs|map|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|pdf|zip|xml|txt|json)$/i;
const insertEvent = db.prepare(`INSERT INTO events
  (ts, domain, name, pathname, visitor_id, session_id, source, country, browser, os, device,
   utm_medium, utm_campaign, channel, region, city, props)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

// Custom properties: analytics('Signup', { plan: 'Pro' }). Flat key -> text, at most 30.
const PROP_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_ .:-]{0,63}$/;
function cleanProps(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(p)) {
    if (n >= 30) break;
    const key = String(k).trim();
    if (!PROP_KEY_RE.test(key) || v == null || typeof v === 'object') continue;
    const val = String(v).trim().slice(0, 200);
    if (!val) continue;
    out[key] = val; n++;
  }
  return n ? JSON.stringify(out) : null;
}

async function handleEvent(req, res) {
  let body;
  try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, 'bad request'); }
  // s: 1 = sent by the site's own server for a crawler (see the server snippet); ua is the crawler's.
  const fromServer = body.s === 1;
  const ua = fromServer ? String(body.ua || '').slice(0, 1000) : String(req.headers['user-agent'] || '');
  const bot = detectBot(ua, body.w === 1);
  if (fromServer && !bot) return send(res, 202, 'ok');   // people are counted by the script, not twice

  const domain = String(body.d || '').toLowerCase().replace(/^www\./, '').slice(0, 253);
  if (!/^[a-z0-9.-]+(:\d+)?$/.test(domain)) return send(res, 400, 'bad domain');
  if (!siteExists.get(domain)) return send(res, 403, 'unknown site');
  // Trial over, plan ran out, or this month's pageviews used up: accept quietly, record nothing.
  if (!trackingAllowed(domain)) return send(res, 202, 'paused');

  let url;
  try { url = new URL(String(body.u || '')); } catch { return send(res, 400, 'bad url'); }
  const name = String(body.n || 'pageview').slice(0, 120);
  const pathname = (url.pathname || '/').slice(0, 2000);
  if (bot) {
    // Counted on their own, never as visitors. A bot's page loads are its visits.
    const now = Date.now();
    if (name === 'pageview' && !(fromServer && ASSET_RE.test(pathname)) && !recentBot.get(domain, bot.name, pathname, now - 30_000)) {
      insertBot.run(now, domain, bot.name, bot.kind, pathname, fromServer ? 'server' : null);
    }
    return send(res, 202, 'ok');
  }
  const referrer = body.r ? String(body.r).slice(0, 2000) : '';

  const now = Date.now();
  const visitorId = crypto.createHash('sha256')
    .update(dailySalt() + domain + clientIp(req) + ua).digest('hex').slice(0, 32);
  // Built-in measurements from the script: stored on their own, never as events or visits.
  if (name.startsWith('$')) {
    const device = parseUA(ua).device;
    if (name === '$vitals') {
      const v = body.v && typeof body.v === 'object' ? body.v : {};
      const num = (x, max) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= max ? x : null;
      const row = [num(v.lcp, 120_000), num(v.cls, 20), num(v.inp, 60_000), num(v.fcp, 120_000), num(v.ttfb, 120_000)];
      if (row.some(x => x !== null)) insertVital.run(now, domain, pathname, device, ...row);
    } else if (name === '$rage' || name === '$dead') {
      const c = body.c && typeof body.c === 'object' ? body.c : {};
      const sel = String(c.s || '').slice(0, 200) || 'unknown element';
      insertClick.run(now, domain, pathname, name.slice(1), sel, String(c.t || '').slice(0, 80) || null, device, visitorId);
    }
    return send(res, 202, 'ok');
  }
  const utm = k => (url.searchParams.get(k) || '').trim().slice(0, 100) || null;
  const visit = sessionFor(visitorId, now, () => {
    const source = sourceFrom(url, referrer, domain);
    const medium = utm('utm_medium');
    return { source, medium, campaign: utm('utm_campaign'), channel: channelOf(source, medium) };
  });
  const { browser, os, device } = parseUA(ua);

  const loc = locationFrom(req);
  insertEvent.run(now, domain, name, pathname, visitorId, visit.id, visit.source, loc.country,
    browser, os, device, visit.medium, visit.campaign, visit.channel, loc.region, loc.city, cleanProps(body.p));
  if (name === 'pageview') countPageview(domain, now);
  send(res, 202, 'ok');
}

// ---------- AI crawlers ----------
// AI crawlers seen in the range, plus ones seen in the last 90 days that stopped coming
// (visits 0), each with when it last came and why it comes (purpose).
function aiCrawlers(domain, start, end) {
  const rows = db.prepare(`SELECT bot AS label, SUM(ts >= ? AND ts <= ?) AS visits, MAX(ts) AS last_seen FROM bots
    WHERE domain = ? AND kind = 'AI' AND ts >= ? GROUP BY bot`).all(start, end, domain, Math.min(start, Date.now() - 90 * DAY));
  return rows.filter(r => r.visits > 0 || r.last_seen < start)
    .map(r => ({ label: r.label, visits: r.visits, purpose: aiPurpose(r.label), last_seen: r.last_seen }))
    .sort((a, b) => b.visits - a.visits || b.last_seen - a.last_seen || a.label.localeCompare(b.label));
}

function aiAccessInfo(domain) {
  const r = db.prepare('SELECT result, checked_at FROM ai_access WHERE domain = ?').get(domain);
  return r ? { ...JSON.parse(r.result), checked_at: r.checked_at } : null;
}
const accessRuns = new Map();
function runAiAccess(domain, opts = {}) {
  if (accessRuns.has(domain)) return accessRuns.get(domain);
  const p = monitor.checkAiAccess(domain, opts).then(result => {
    db.prepare(`INSERT INTO ai_access(domain, result, checked_at) VALUES (?, ?, ?)
      ON CONFLICT(domain) DO UPDATE SET result = excluded.result, checked_at = excluded.checked_at`)
      .run(domain, JSON.stringify(result), Date.now());
    return aiAccessInfo(domain);
  }).finally(() => accessRuns.delete(domain));
  accessRuns.set(domain, p);
  return p;
}

// An AI crawler that came regularly and has now stayed away 14 days: usually a robots.txt or
// firewall change. One message per site per check, and once per crawler until it comes back.
const GONE_AFTER = 14 * 864e5;
async function checkAiGone(domain, now = Date.now()) {
  const gone = db.prepare(`SELECT bot, MAX(ts) AS last_seen, COUNT(*) AS n FROM bots WHERE domain = ? AND kind = 'AI' AND ts >= ?
    GROUP BY bot HAVING n >= 5 AND last_seen < ?`).all(domain, now - 90 * DAY, now - GONE_AFTER)
    .filter(r => { const g = db.prepare('SELECT last_seen FROM ai_gone WHERE domain = ? AND bot = ?').get(domain, r.bot); return !g || g.last_seen < r.last_seen; });
  if (!gone.length) return [];
  for (const g of gone) {
    db.prepare(`INSERT INTO ai_gone(domain, bot, last_seen) VALUES (?, ?, ?)
      ON CONFLICT(domain, bot) DO UPDATE SET last_seen = excluded.last_seen`).run(domain, g.bot, g.last_seen);
  }
  const names = gone.map(g => g.bot).join(', ');
  const lines = [`🤖 ${domain}: ${names} stopped reading your site`,
    ...gone.map(g => `${g.bot} last came ${Math.floor((now - g.last_seen) / DAY)} days ago.`),
    'This usually means robots.txt or a firewall (for example Cloudflare "Block AI bots") now keeps it out. If you want AI assistants to recommend you, let it back in.'];
  await notifyOwner(domain, `🤖 ${domain}: ${names} stopped reading your site`, lines, `${BASE_URL}/?site=${encodeURIComponent(domain)}#ai`);
  return gone.map(g => g.bot);
}

// ---------- Real-user speed ----------
// Google's Core Web Vitals limits: [good up to, needs work up to]; above is poor.
const VITALS = { lcp: [2500, 4000], inp: [200, 500], cls: [0.1, 0.25], fcp: [1800, 3000], ttfb: [800, 1800] };
const rateVital = (k, x) => x == null ? null : x <= VITALS[k][0] ? 'good' : x <= VITALS[k][1] ? 'ni' : 'poor';
// 75th percentile, the number Google uses: 3 of 4 page loads are at least this fast.
function p75(values) {
  const a = values.filter(x => x != null).sort((x, y) => x - y);
  if (!a.length) return null;
  return a[Math.max(0, Math.ceil(a.length * 0.75) - 1)];
}
function vitalSummary(rows) {
  const out = { n: rows.length };
  for (const k of Object.keys(VITALS)) {
    const vals = rows.map(r => r[k]).filter(x => x != null);
    const v = p75(vals);
    const dist = { good: 0, ni: 0, poor: 0 };
    for (const x of vals) dist[rateVital(k, x)]++;
    const pct = n => vals.length ? Math.round((n / vals.length) * 100) : 0;
    out[k] = { p75: v == null ? null : k === 'cls' ? Math.round(v * 100) / 100 : Math.round(v), rating: rateVital(k, v), n: vals.length,
      dist: { good: pct(dist.good), ni: pct(dist.ni), poor: pct(dist.poor) } };
  }
  return out;
}
function speedStats(domain, start, end) {
  const rows = db.prepare(`SELECT pathname, device, lcp, cls, inp, fcp, ttfb FROM vitals WHERE domain = ? AND ts >= ? AND ts <= ?
    ORDER BY ts DESC LIMIT 50000`).all(domain, start, end);
  const all = vitalSummary(rows);
  const group = key => {
    const m = new Map();
    for (const r of rows) { const g = r[key] || 'Unknown'; if (!m.has(g)) m.set(g, []); m.get(g).push(r); }
    return [...m].map(([label, list]) => ({ label, ...vitalSummary(list) }));
  };
  const severity = { poor: 2, ni: 1, good: 0 };
  const worst = p => Math.max(...['lcp', 'inp', 'cls'].map(k => p[k].rating ? severity[p[k].rating] : -1));
  const pages = group('pathname').sort((a, b) => worst(b) - worst(a) || (b.lcp.p75 || 0) - (a.lcp.p75 || 0) || b.n - a.n).slice(0, 30);
  const devices = group('device').sort((a, b) => b.n - a.n);
  const core = ['lcp', 'inp', 'cls'].filter(k => all[k].rating);
  return { ...all, passes: core.length ? core.every(k => all[k].rating === 'good') : null, devices, pages };
}

// ---------- Rage and dead clicks ----------
function clickStats(domain, start, end, visitors) {
  const q = sql => db.prepare(sql).all(domain, start, end);
  const kinds = { rage: { clicks: 0, visitors: 0 }, dead: { clicks: 0, visitors: 0 } };
  for (const r of q(`SELECT kind, COUNT(*) AS n, COUNT(DISTINCT visitor_id) AS v FROM clicks
      WHERE domain = ? AND ts >= ? AND ts <= ? GROUP BY kind`)) if (kinds[r.kind]) kinds[r.kind] = { clicks: r.n, visitors: r.v };
  const people = q('SELECT COUNT(DISTINCT visitor_id) AS n FROM clicks WHERE domain = ? AND ts >= ? AND ts <= ?')[0].n;
  return {
    ...kinds,
    visitors: people,
    share: visitors ? Math.round((people / visitors) * 1000) / 10 : 0,   // % of all visitors who got stuck
    spots: q(`SELECT kind, pathname AS page, selector, MAX(label) AS label, COUNT(*) AS clicks, COUNT(DISTINCT visitor_id) AS visitors,
        MAX(ts) AS last FROM clicks WHERE domain = ? AND ts >= ? AND ts <= ?
        GROUP BY kind, pathname, selector ORDER BY visitors DESC, clicks DESC LIMIT 30`),
    pages: q(`SELECT pathname AS label, SUM(kind = 'rage') AS rage, SUM(kind = 'dead') AS dead, COUNT(DISTINCT visitor_id) AS visitors
        FROM clicks WHERE domain = ? AND ts >= ? AND ts <= ? GROUP BY pathname ORDER BY visitors DESC, label LIMIT 20`),
  };
}

// ---------- Short links and QR codes ----------
const LINK_CODE_RE = /^[A-Za-z0-9]{6}$/;
const LINK_USES = {   // where the link will be used -> utm_source, utm_medium
  qr: ['qr', 'print'], whatsapp: ['whatsapp', 'social'], instagram: ['instagram', 'social'], facebook: ['facebook', 'social'],
  youtube: ['youtube', 'social'], sms: ['sms', 'sms'], email: ['newsletter', 'email'], other: ['link', 'referral'],
};
const slug = v => String(v).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'link';
function newLinkCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  for (;;) {
    const bytes = crypto.randomBytes(6);
    const code = [...bytes].map(b => A[b % A.length]).join('');
    if (!db.prepare('SELECT 1 FROM links WHERE code = ?').get(code)) return code;
  }
}
function linkList(domain) {
  const weekAgo = Date.now() - 7 * DAY;
  return db.prepare(`SELECT id, code, name, url, campaign, created,
      (SELECT COUNT(*) FROM link_hits h WHERE h.link_id = l.id) AS scans,
      (SELECT COUNT(*) FROM link_hits h WHERE h.link_id = l.id AND h.ts >= ?) AS scans_week,
      (SELECT COUNT(DISTINCT visitor_id) FROM events e WHERE e.domain = l.domain AND e.utm_campaign = l.campaign) AS visitors,
      (SELECT COUNT(DISTINCT visitor_id) FROM events e WHERE e.domain = l.domain AND e.utm_campaign = l.campaign AND e.name != 'pageview') AS converted
    FROM links l WHERE domain = ? ORDER BY created DESC`).all(weekAgo, domain);
}
// The link must lead to the site itself (or a subdomain), so /go/ can't be used to send people elsewhere.
async function handleCreateLink(req, res, user) {
  const b = (await readJson(req)) || {};
  const domain = String(b.site || '').toLowerCase();
  if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
  const name = String(b.name || '').trim().slice(0, 80);
  if (!name) return json(res, 400, { error: 'Give the link a name, like "Shop poster".' });
  let url;
  try { url = new URL(String(b.url || '').trim() || `https://${domain}/`); } catch { return json(res, 400, { error: 'That page address is not valid.' }); }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (!/^https?:$/.test(url.protocol) || (host !== domain && !host.endsWith('.' + domain))) {
    return json(res, 400, { error: `The page must be on ${domain}.` });
  }
  if (db.prepare('SELECT COUNT(*) AS n FROM links WHERE domain = ?').get(domain).n >= 200) return json(res, 400, { error: 'This site already has 200 links.' });
  const [source, medium] = LINK_USES[b.use] || LINK_USES.qr;
  const campaign = slug(name);
  url.searchParams.set('utm_source', source); url.searchParams.set('utm_medium', medium); url.searchParams.set('utm_campaign', campaign);
  const code = newLinkCode();
  db.prepare('INSERT INTO links(domain, code, name, url, campaign, created) VALUES (?, ?, ?, ?, ?, ?)')
    .run(domain, code, name, url.href, campaign, Date.now());
  return json(res, 201, { links: linkList(domain) });
}

// ---------- Stats ----------
// Dates come from the browser as YYYY-MM-DD in the viewer's time zone; tzo is that
// zone's offset from UTC in minutes (India = 330).
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 864e5;
const FILTERS = {
  page: 'pathname', source: 'source', channel: 'channel', campaign: 'utm_campaign', medium: 'utm_medium',
  country: 'country', region: 'region', city: 'city', browser: 'browser', os: 'os', device: 'device', goal: 'name',
};

function parseQuery(q) {
  let tzo = Math.trunc(Number(q.get('tzo')) || 0);
  if (Math.abs(tzo) > 14 * 60) tzo = 0;
  const today = new Date(Date.now() + tzo * 60_000).toISOString().slice(0, 10);
  let to = DATE_RE.test(q.get('to') || '') ? q.get('to') : today;
  let from = DATE_RE.test(q.get('from') || '') ? q.get('from') : null;
  const dayMs = d => Date.parse(d + 'T00:00:00Z');
  if (!from || dayMs(from) > dayMs(to)) from = new Date(dayMs(to) - 6 * DAY).toISOString().slice(0, 10);
  const days = Math.min(Math.round((dayMs(to) - dayMs(from)) / DAY) + 1, 731);
  const start = dayMs(to) - (days - 1) * DAY - tzo * 60_000;
  const end = start + days * DAY - 1;

  const filters = {};
  try {
    const f = JSON.parse(q.get('filters') || '{}');
    for (const k of Object.keys(FILTERS)) if (typeof f[k] === 'string' && f[k]) filters[k] = f[k].slice(0, 2000);
    let props = 0;
    for (const k of Object.keys(f)) {
      if (k.startsWith('prop:') && PROP_KEY_RE.test(k.slice(5)) && typeof f[k] === 'string' && f[k] && props++ < 5) {
        filters[k] = f[k].slice(0, 200);
      }
    }
  } catch {}
  const prop = PROP_KEY_RE.test(q.get('prop') || '') ? q.get('prop') : null;
  const funnel = /^\d{1,12}$/.test(q.get('funnel') || '') ? Number(q.get('funnel')) : null;
  return { tzo, days, start, end, filters, prop, funnel, bucket: days === 1 ? 'hour' : days <= 92 ? 'day' : 'month' };
}

// WHERE clause for a time window. Filters keep whole visits (sessions) that match,
// so "page = /pricing" shows everything those visitors did, as people expect.
function scope(domain, start, end, filters) {
  let sql = 'domain = ? AND ts >= ? AND ts <= ?';
  const params = [domain, start, end];
  for (const [k, v] of Object.entries(filters)) {
    if (k.startsWith('prop:')) {
      // The key is passed as a bound JSON path, never spliced into the SQL.
      sql += ` AND session_id IN (SELECT session_id FROM events WHERE domain = ? AND ts >= ? AND ts <= ?
        AND json_extract(props, ?) = ?)`;
      params.push(domain, start, end, '$."' + k.slice(5) + '"', v);
      continue;
    }
    const col = FILTERS[k];
    sql += ` AND session_id IN (SELECT session_id FROM events WHERE domain = ? AND ts >= ? AND ts <= ? AND ${col} ${v === '(none)' ? 'IS NULL' : '= ?'})`;
    params.push(domain, start, end);
    if (v !== '(none)') params.push(v);
  }
  return { sql, params };
}

const sessionsSql = w => `SELECT session_id, MIN(ts) AS start, SUM(name = 'pageview') AS pv,
  (MAX(ts) - MIN(ts)) / 1000.0 AS dur FROM events WHERE ${w} GROUP BY session_id HAVING pv > 0`;

// imp: imported Google Analytics totals for the same days (or null), added on top.
function totals(w, imp) {
  const a = db.prepare(`SELECT COUNT(DISTINCT visitor_id) AS visitors, SUM(name = 'pageview') AS pageviews
    FROM events WHERE ${w.sql}`).get(...w.params);
  const b = db.prepare(`SELECT COUNT(*) AS visits, SUM(pv = 1) AS bounces, AVG(dur) AS dur, SUM(pv) AS pv
    FROM (${sessionsSql(w.sql)})`).get(...w.params);
  const i = imp || {};
  const visits = (b.visits || 0) + (i.visits || 0);
  const pv = (b.pv || 0) + (i.pageviews || 0);
  const dur = (b.dur || 0) * (b.visits || 0) + (i.duration || 0);
  return {
    visitors: (a.visitors || 0) + (i.visitors || 0),
    visits,
    pageviews: (a.pageviews || 0) + (i.pageviews || 0),
    views_per_visit: visits ? Math.round((pv / visits) * 100) / 100 : 0,
    bounce_rate: visits ? Math.round((((b.bounces || 0) + (i.bounces || 0)) / visits) * 100) : 0,
    visit_duration: visits ? Math.round(dur / visits) : 0,
  };
}

// One point of the chart: live events (e: visitors/pageviews, s: visits) plus imported numbers (im).
function point(e, s, im = {}) {
  const visits = (s.visits || 0) + (im.visits || 0);
  const pv = (s.pv || 0) + (im.pageviews || 0);
  const dur = (s.dur || 0) * (s.visits || 0) + (im.duration || 0);
  return {
    visitors: (e.visitors || 0) + (im.visitors || 0), pageviews: (e.pageviews || 0) + (im.pageviews || 0), visits,
    // Averages have no value in a bucket without visits (a gap, not 0%).
    views_per_visit: visits ? Math.round((pv / visits) * 100) / 100 : null,
    bounce_rate: visits ? Math.round((((s.bounces || 0) + (im.bounces || 0)) / visits) * 100) : null,
    visit_duration: visits ? Math.round(dur / visits) : null,
  };
}

function change(cur, prev) {
  if (!prev) return cur ? null : 0;   // null = new (no data before)
  return Math.round(((cur - prev) / prev) * 100);
}

// ---------- Funnels ----------
function parseSteps(raw) {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 8) return null;
  const steps = [];
  for (const st of raw) {
    const type = st && st.type, value = String((st && st.value) || '').trim().slice(0, 200);
    if (!['page', 'goal'].includes(type) || !value) return null;
    if (type === 'page' && !value.startsWith('/')) return null;
    steps.push({ type, value });
  }
  return steps;
}

// Counts visitors who did the steps in order within one visit. A page step ending
// in * matches every page under it (/blog/*).
function funnelResult(w, steps) {
  const conds = [], params = [...w.params];
  const like = v => v.slice(0, -1).replace(/[\\%_]/g, c => '\\' + c) + '%';
  for (const st of steps) {
    if (st.type === 'goal') { conds.push('name = ?'); params.push(st.value); }
    else if (st.value.endsWith('*')) { conds.push("(name = 'pageview' AND pathname LIKE ? ESCAPE '\\')"); params.push(like(st.value)); }
    else { conds.push("(name = 'pageview' AND pathname = ?)"); params.push(st.value); }
  }
  const rows = db.prepare(`SELECT session_id, visitor_id, name, pathname FROM events
    WHERE ${w.sql} AND (${conds.join(' OR ')}) ORDER BY session_id, ts, id`).all(...params);
  const matches = (st, r) => st.type === 'goal' ? r.name === st.value
    : r.name === 'pageview' && (st.value.endsWith('*') ? r.pathname.startsWith(st.value.slice(0, -1)) : r.pathname === st.value);
  const reached = steps.map(() => new Set());
  let session = null, at = 0;
  for (const r of rows) {
    if (r.session_id !== session) { session = r.session_id; at = 0; }
    if (at < steps.length && matches(steps[at], r)) { reached[at].add(r.visitor_id); at++; }
  }
  // A visitor counts once per step even across several visits.
  return steps.map((st, i) => ({ ...st, visitors: reached[i].size }));
}

function stats(domain, q) {
  const { tzo, days, start, end, filters, bucket, prop, funnel } = parseQuery(q);
  const w = scope(domain, start, end, filters);
  // Imported Google Analytics days count too, but only without filters: GA gave us daily totals,
  // not visits we could filter.
  const dayOf = ms => new Date(ms + tzo * 60_000).toISOString().slice(0, 10);
  const fromDay = dayOf(start), toDay = dayOf(end), prevFrom = dayOf(start - days * DAY), prevTo = dayOf(start - 1);
  const filtered = Object.keys(filters).length > 0;
  const impNow = importedTotals(domain, fromDay, toDay), impPrev = importedTotals(domain, prevFrom, prevTo);
  const useImp = !filtered && !!impNow, useImpPrev = !filtered && !!impPrev;
  const now = totals(w, useImp ? impNow : null);
  const liveVisitors = useImp ? totals(w).visitors : now.visitors;   // for rates of things GA didn't give us
  const prevW = scope(domain, start - days * DAY, start - 1, filters);
  const prev = totals(prevW, useImpPrev ? impPrev : null);
  const changes = {};
  for (const k of Object.keys(now)) changes[k] = change(now[k], prev[k]);

  // Time series: every bucket of the range, zero-filled.
  const fmt = { hour: '%Y-%m-%d %H:00', day: '%Y-%m-%d', month: '%Y-%m' }[bucket];
  const key = col => `strftime('${fmt}', (${col}) / 1000 + ${tzo * 60}, 'unixepoch')`;
  const ev = new Map(db.prepare(`SELECT ${key('ts')} AS t, COUNT(DISTINCT visitor_id) AS visitors,
      SUM(name = 'pageview') AS pageviews FROM events WHERE ${w.sql} GROUP BY t`).all(...w.params).map(r => [r.t, r]));
  const se = new Map(db.prepare(`SELECT ${key('start')} AS t, COUNT(*) AS visits, SUM(pv) AS pv,
      SUM(pv = 1) AS bounces, AVG(dur) AS dur FROM (${sessionsSql(w.sql)}) GROUP BY t`).all(...w.params).map(r => [r.t, r]));
  // Imported days, summed per bucket (hours can't be split out of a daily total).
  const impBuckets = (a, b, shift) => {
    const m = new Map();
    if (bucket === 'hour') return m;
    for (const r of db.prepare(`SELECT day, visitors, pageviews, visits, bounces, duration FROM imported
        WHERE domain = ? AND kind = 'total' AND day BETWEEN ? AND ?`).all(domain, a, b)) {
      const d = shift ? isoDay(Date.parse(r.day + 'T00:00:00Z') + shift * DAY) : r.day;
      const t = bucket === 'month' ? d.slice(0, 7) : d;
      const x = m.get(t) || { visitors: 0, pageviews: 0, visits: 0, bounces: 0, duration: 0 };
      for (const k of Object.keys(x)) x[k] += r[k];
      m.set(t, x);
    }
    return m;
  };
  const impSeries = useImp ? impBuckets(fromDay, toDay, 0) : new Map();
  const impPrevSeries = useImpPrev ? impBuckets(prevFrom, prevTo, days) : new Map();
  const series = [];
  const cur = new Date(start + tzo * 60_000);
  const last = end + tzo * 60_000;
  const pad = n => String(n).padStart(2, '0');
  const nowShifted = Date.now() + tzo * 60_000;
  while (cur.getTime() <= last && cur.getTime() <= nowShifted) {   // no buckets in the future
    const t = `${cur.getUTCFullYear()}-${pad(cur.getUTCMonth() + 1)}` +
      (bucket === 'month' ? '' : `-${pad(cur.getUTCDate())}`) + (bucket === 'hour' ? ` ${pad(cur.getUTCHours())}:00` : '');
    series.push({ t, ...point(ev.get(t) || {}, se.get(t) || {}, impSeries.get(t)) });
    if (bucket === 'hour') cur.setUTCHours(cur.getUTCHours() + 1);
    else if (bucket === 'day') cur.setUTCDate(cur.getUTCDate() + 1);
    else { cur.setUTCDate(1); cur.setUTCMonth(cur.getUTCMonth() + 1); }
  }
  // The previous period, aligned bucket by bucket, for the comparison line.
  const prevEv = db.prepare(`SELECT ${key('ts + ' + days * DAY)} AS t, COUNT(DISTINCT visitor_id) AS visitors,
      SUM(name = 'pageview') AS pageviews FROM events WHERE ${prevW.sql} GROUP BY t`).all(...prevW.params);
  const prevSe = db.prepare(`SELECT ${key('start + ' + days * DAY)} AS t, COUNT(*) AS visits, SUM(pv) AS pv,
      SUM(pv = 1) AS bounces, AVG(dur) AS dur FROM (${sessionsSql(prevW.sql)}) GROUP BY t`).all(...prevW.params);
  const pe = new Map(prevEv.map(r => [r.t, r])), ps = new Map(prevSe.map(r => [r.t, r]));
  for (const p of series) {
    p.prev = point(pe.get(p.t) || {}, ps.get(p.t) || {}, impPrevSeries.get(p.t));
  }

  const all = (sql) => db.prepare(sql).all(...w.params);
  const top = (col, where = `name = 'pageview'`) => all(`SELECT ${col} AS label,
      COUNT(DISTINCT visitor_id) AS visitors FROM events WHERE ${w.sql} AND ${where} AND ${col} IS NOT NULL
      GROUP BY ${col} ORDER BY visitors DESC, label LIMIT 50`);
  // Regions and cities share names across countries (Punjab, Hyderabad), so keep the country too.
  const place = col => all(`SELECT ${col} AS label, country, COUNT(DISTINCT visitor_id) AS visitors
      FROM events WHERE ${w.sql} AND name = 'pageview' AND ${col} IS NOT NULL
      GROUP BY ${col}, country ORDER BY visitors DESC, label LIMIT 50`);
  const edge = dir => all(`SELECT pathname AS label, COUNT(DISTINCT visitor_id) AS visitors FROM (
      SELECT pathname, visitor_id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY ts ${dir}, id ${dir}) AS rn
      FROM events WHERE ${w.sql} AND name = 'pageview') WHERE rn = 1
      GROUP BY pathname ORDER BY visitors DESC, label LIMIT 50`);
  const goals = all(`SELECT name AS label, COUNT(DISTINCT visitor_id) AS visitors, COUNT(*) AS events
      FROM events WHERE ${w.sql} AND name != 'pageview' GROUP BY name ORDER BY visitors DESC, label LIMIT 50`);
  for (const g of goals) g.cr = liveVisitors ? Math.round((g.visitors / liveVisitors) * 1000) / 10 : 0;

  // Lists with imported rows of the same kind added in, by label.
  const merged = (list, kind, limit = 50) => {
    if (!useImp) return list;
    const m = new Map(list.map(r => [r.label, { ...r }]));
    for (const r of db.prepare(`SELECT label, SUM(visitors) AS visitors FROM imported WHERE domain = ? AND kind = ?
        AND day BETWEEN ? AND ? GROUP BY label`).all(domain, kind, fromDay, toDay)) {
      const x = m.get(r.label);
      if (x) x.visitors += r.visitors; else m.set(r.label, { label: r.label, visitors: r.visitors });
    }
    return [...m.values()].sort((a, b) => b.visitors - a.visitors || String(a.label).localeCompare(String(b.label))).slice(0, limit);
  };

  const propKeys = all(`SELECT j.key AS key, COUNT(DISTINCT visitor_id) AS visitors
      FROM events, json_each(events.props) AS j WHERE ${w.sql} AND props IS NOT NULL
      GROUP BY j.key ORDER BY visitors DESC, j.key LIMIT 100`).map(r => r.key);
  const propKey = prop && propKeys.includes(prop) ? prop : propKeys[0] || null;
  const propValues = propKey ? db.prepare(`SELECT j.value AS label, COUNT(DISTINCT visitor_id) AS visitors, COUNT(*) AS events
      FROM events, json_each(events.props) AS j WHERE ${w.sql} AND props IS NOT NULL AND j.key = ?
      GROUP BY j.value ORDER BY visitors DESC, label LIMIT 50`).all(...w.params, propKey) : [];

  // Bots: the date range applies, visitor filters do not (bots have no visits to filter).
  const botQ = (sql, a = start, b = end) => db.prepare(sql).all(domain, a, b);
  const botTotal = (a, b) => botQ('SELECT COUNT(*) AS n FROM bots WHERE domain = ? AND ts >= ? AND ts <= ?', a, b)[0].n;
  const botsNow = botTotal(start, end);
  const bots = {
    total: botsNow,
    change: change(botsNow, botTotal(start - days * DAY, start - 1)),
    realtime: botTotal(Date.now() - 5 * 60_000, Date.now()),
    list: botQ(`SELECT bot AS label, kind, COUNT(*) AS visits FROM bots WHERE domain = ? AND ts >= ? AND ts <= ?
      GROUP BY bot, kind ORDER BY visits DESC, label LIMIT 50`),
    kinds: botQ(`SELECT kind AS label, COUNT(*) AS visits FROM bots WHERE domain = ? AND ts >= ? AND ts <= ?
      GROUP BY kind ORDER BY visits DESC, label`),
    pages: botQ(`SELECT pathname AS label, COUNT(*) AS visits FROM bots WHERE domain = ? AND ts >= ? AND ts <= ?
      GROUP BY pathname ORDER BY visits DESC, label LIMIT 50`),
  };

  // AI visibility: people sent by AI assistants and AI crawlers reading the site, side by side.
  // Date range only, like bots (crawlers have no visits to filter).
  const aiVisitors = (a, b) => db.prepare(`SELECT COUNT(DISTINCT visitor_id) AS n FROM events
    WHERE domain = ? AND ts >= ? AND ts <= ? AND channel = 'AI Assistants'`).get(domain, a, b).n;
  const aiReads = (a, b) => db.prepare(`SELECT COUNT(*) AS n FROM bots WHERE domain = ? AND ts >= ? AND ts <= ? AND kind = 'AI'`)
    .get(domain, a, b).n;
  const aiPages = new Map();
  for (const r of botQ(`SELECT pathname AS label, COUNT(*) AS n FROM bots WHERE domain = ? AND ts >= ? AND ts <= ? AND kind = 'AI'
      GROUP BY pathname`)) aiPages.set(r.label, { label: r.label, reads: r.n, visitors: 0 });
  for (const r of botQ(`SELECT pathname AS label, COUNT(DISTINCT visitor_id) AS n FROM events
      WHERE domain = ? AND ts >= ? AND ts <= ? AND channel = 'AI Assistants' AND name = 'pageview' GROUP BY pathname`)) {
    const p = aiPages.get(r.label) || { label: r.label, reads: 0, visitors: 0 };
    p.visitors = r.n; aiPages.set(r.label, p);
  }
  const aiNow = { visitors: aiVisitors(start, end), reads: aiReads(start, end) };
  const ai = {
    visitors: aiNow.visitors,
    reads: aiNow.reads,
    changes: { visitors: change(aiNow.visitors, aiVisitors(start - days * DAY, start - 1)),
      reads: change(aiNow.reads, aiReads(start - days * DAY, start - 1)) },
    share: liveVisitors ? Math.round((aiNow.visitors / liveVisitors) * 1000) / 10 : 0,   // % of all visitors
    assistants: botQ(`SELECT source AS label, COUNT(DISTINCT visitor_id) AS visitors FROM events
      WHERE domain = ? AND ts >= ? AND ts <= ? AND channel = 'AI Assistants' GROUP BY source ORDER BY visitors DESC, label`),
    crawlers: aiCrawlers(domain, start, end),
    pages: [...aiPages.values()].sort((a, b) => (b.reads + b.visitors) - (a.reads + a.visitors) || a.label.localeCompare(b.label)).slice(0, 50),
    // The AI journey: read by AI -> opened to answer someone -> visitor -> did a goal.
    live: 0,
    conversions: db.prepare(`SELECT COUNT(DISTINCT visitor_id) AS n FROM events
      WHERE domain = ? AND ts >= ? AND ts <= ? AND channel = 'AI Assistants' AND name != 'pageview'`).get(domain, start, end).n,
    access: aiAccessInfo(domain),
    server_snippet: !!db.prepare("SELECT 1 FROM bots WHERE domain = ? AND via = 'server' AND ts >= ? LIMIT 1").get(domain, Date.now() - 30 * DAY),
  };
  ai.live = ai.crawlers.filter(c => c.purpose === 'live').reduce((n, c) => n + c.visits, 0);

  // Real-user speed and frustration clicks: date range only, like bots.
  const speed = speedStats(domain, start, end);
  const frustration = clickStats(domain, start, end, liveVisitors);

  let funnelOut = null;
  if (funnel) {
    const f = db.prepare('SELECT id, name, steps FROM funnels WHERE id = ? AND domain = ?').get(funnel, domain);
    if (f) funnelOut = { id: f.id, name: f.name, steps: funnelResult(w, JSON.parse(f.steps)) };
  }

  return {
    domain, from: new Date(start + tzo * 60_000).toISOString().slice(0, 10),
    to: new Date(end + tzo * 60_000).toISOString().slice(0, 10), days, bucket, filters,
    ...now, changes,
    installed: !!db.prepare('SELECT 1 FROM events WHERE domain = ? LIMIT 1').get(domain),
    realtime: db.prepare(`SELECT COUNT(DISTINCT visitor_id) AS n FROM events WHERE domain = ? AND ts >= ?`)
      .get(domain, Date.now() - 5 * 60_000).n,
    series,
    channels: merged(top('channel'), 'channel'), sources: merged(top('source'), 'source'),
    campaigns: top('utm_campaign'), mediums: top('utm_medium'),
    pages: merged(top('pathname'), 'page'), entry_pages: merged(edge('ASC'), 'entry'), exit_pages: edge('DESC'),
    countries: merged(top('country'), 'country'),
    regions: place('region'), cities: place('city'),
    map: merged(all(`SELECT country AS label, COUNT(DISTINCT visitor_id) AS visitors FROM events
      WHERE ${w.sql} AND name = 'pageview' GROUP BY country`), 'country', 300),
    browsers: merged(top('browser'), 'browser'), os: merged(top('os'), 'os'), devices: merged(top('device'), 'device'),
    // Google Analytics days in this range: shown (included), or left out because a filter is on.
    imported: impNow ? { included: useImp, from: fromDay, to: toDay } : null,
    goals,
    prop_keys: propKeys, prop: propKey, props: propValues,
    funnel: funnelOut,
    bots,
    ai,
    speed,
    frustration,
  };
}

// Small and cheap, for the dashboard's live card: visitors and bots in the last 5 minutes,
// visitors per minute over the last 30 minutes (oldest first), and where and what now.
function live(domain) {
  const now = Date.now();
  const since = now - 5 * 60_000;
  const perMin = new Array(30).fill(0);
  for (const r of db.prepare(`SELECT (? - ts) / 60000 AS ago, COUNT(DISTINCT visitor_id) AS n FROM events
      WHERE domain = ? AND ts > ? GROUP BY ago`).all(now, domain, now - 30 * 60_000)) {
    const i = 29 - Math.floor(r.ago);
    if (i >= 0 && i < 30) perMin[i] = r.n;
  }
  return {
    visitors: db.prepare('SELECT COUNT(DISTINCT visitor_id) AS n FROM events WHERE domain = ? AND ts >= ?').get(domain, since).n,
    bots: db.prepare('SELECT COUNT(*) AS n FROM bots WHERE domain = ? AND ts >= ?').get(domain, since).n,
    minutes: perMin,
    // Counts only, never single visitors: where people are and what they read right now.
    countries: db.prepare(`SELECT country AS label, COUNT(DISTINCT visitor_id) AS visitors FROM events
      WHERE domain = ? AND ts >= ? GROUP BY country ORDER BY visitors DESC, label LIMIT 40`).all(domain, since),
    pages: db.prepare(`SELECT pathname AS label, COUNT(DISTINCT visitor_id) AS visitors FROM events
      WHERE domain = ? AND ts >= ? AND name = 'pageview' GROUP BY pathname ORDER BY visitors DESC, label LIMIT 3`).all(domain, since),
  };
}

// ---------- Shared dashboard links ----------
const SHARE_RE = /^[A-Za-z0-9_-]{32}$/;
const shareInfo = domain => {
  const r = db.prepare('SELECT share_token FROM sites WHERE domain = ?').get(domain);
  return { token: r && r.share_token, url: r && r.share_token ? `${BASE_URL}/share/${r.share_token}` : null };
};
const sharedSite = token => SHARE_RE.test(token)
  ? (db.prepare('SELECT domain FROM sites WHERE share_token = ?').get(token) || {}).domain : null;

// ---------- Traffic spike alerts ----------
const ALERT_COOLDOWN_MS = 60 * 60_000;   // at most one alert per site per hour
function alertInfo(user, domain) {
  const a = db.prepare('SELECT threshold, email, telegram FROM alerts WHERE domain = ?').get(domain);
  let link = null;
  if (telegram.enabled() && !user.telegram_chat && telegram.username()) {
    let code = user.telegram_code;
    if (!code) {
      code = crypto.randomBytes(12).toString('base64url');
      db.prepare('UPDATE users SET telegram_code = ? WHERE id = ?').run(code, user.id);
    }
    link = `https://t.me/${telegram.username()}?start=${code}`;
  }
  return {
    on: !!a, threshold: a ? a.threshold : 20, email: a ? !!a.email : true, telegram: a ? !!a.telegram : false,
    telegram_ready: telegram.enabled(), telegram_linked: !!user.telegram_chat, telegram_link: link,
  };
}
async function handleSaveAlert(req, res, user) {
  const body = await readJson(req);
  if (!body) return json(res, 400, { error: 'Bad request' });
  const domain = String(body.site || '').toLowerCase();
  if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
  if (!body.on) {
    db.prepare('DELETE FROM alerts WHERE domain = ?').run(domain);
    return json(res, 200, alertInfo(user, domain));
  }
  const threshold = Math.trunc(Number(body.threshold));
  if (!(threshold >= 1 && threshold <= 1e6)) return json(res, 400, { error: 'Pick a number of visitors from 1 up.' });
  const email = !!body.email, tg = !!body.telegram;
  if (!email && !tg) return json(res, 400, { error: 'Choose email, Telegram or both.' });
  db.prepare(`INSERT INTO alerts(domain, threshold, email, telegram) VALUES (?, ?, ?, ?)
    ON CONFLICT(domain) DO UPDATE SET threshold = excluded.threshold, email = excluded.email, telegram = excluded.telegram`)
    .run(domain, threshold, email ? 1 : 0, tg ? 1 : 0);
  json(res, 200, alertInfo(user, domain));
}

async function checkAlerts(now = Date.now()) {
  const rows = db.prepare(`SELECT a.domain, a.threshold, a.email, a.telegram, a.last_sent, u.email AS user_email, u.telegram_chat
    FROM alerts a JOIN sites s ON s.domain = a.domain JOIN users u ON u.id = s.user_id`).all();
  for (const a of rows) {
    if (now - a.last_sent < ALERT_COOLDOWN_MS) continue;
    const online = db.prepare('SELECT COUNT(DISTINCT visitor_id) AS n FROM events WHERE domain = ? AND ts >= ?')
      .get(a.domain, now - 5 * 60_000).n;
    if (online < a.threshold) continue;
    db.prepare('UPDATE alerts SET last_sent = ? WHERE domain = ?').run(now, a.domain);
    const top = db.prepare(`SELECT pathname, COUNT(DISTINCT visitor_id) AS n FROM events WHERE domain = ? AND ts >= ?
      AND name = 'pageview' GROUP BY pathname ORDER BY n DESC LIMIT 1`).get(a.domain, now - 5 * 60_000);
    const link = `${BASE_URL}/?site=${encodeURIComponent(a.domain)}`;
    const lines = [`🔥 ${a.domain} is busy: ${online} people are on the site right now.`,
      top ? `Most of them are on ${top.pathname} (${top.n}).` : '',
      `Your alert is set at ${a.threshold} visitors. Watch it live: ${link}`].filter(Boolean);
    const text = lines.join('\n');
    if (a.email) {
      const esc = escapeHtml;
      mailer.send({ to: a.user_email, fromName: APP_NAME, subject: `🔥 ${online} people on ${a.domain} right now`, text,
        html: `<div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.5;color:#1D1B18">
          <p style="font-size:20px;margin:0 0 8px"><b>🔥 ${online} people</b> are on ${esc(a.domain)} right now.</p>
          ${top ? `<p style="margin:0 0 8px">Most of them are on <b>${esc(top.pathname)}</b> (${top.n}).</p>` : ''}
          <p style="margin:0 0 16px;color:#6E6A63">Your alert is set at ${a.threshold} visitors. You get at most one alert per hour for this site.</p>
          <a href="${esc(link)}" style="display:inline-block;background:#CF2F22;color:#fff;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:600">Watch it live</a></div>` })
        .catch(e => console.error('[alerts] email:', e.message));
    }
    if (a.telegram && a.telegram_chat) telegram.send(a.telegram_chat, text).catch(e => console.error('[alerts] telegram:', e.message));
  }
}

// Messages to the bot: "/start <code>" links a Telegram chat to an account, "/stop" unlinks it.
async function onTelegramMessage({ chatId, text }) {
  const m = /^\/start(?:\s+([A-Za-z0-9_-]{16}))?\s*$/.exec(text.trim());
  if (m && m[1]) {
    const u = db.prepare('SELECT id FROM users WHERE telegram_code = ?').get(m[1]);
    if (!u) return telegram.send(chatId, 'That link has expired. Open it again from your dashboard.');
    db.prepare('UPDATE users SET telegram_chat = NULL WHERE telegram_chat = ?').run(chatId);
    db.prepare('UPDATE users SET telegram_chat = ?, telegram_code = NULL WHERE id = ?').run(chatId, u.id);
    return telegram.send(chatId, `✅ Connected to ${APP_NAME}. You'll get a message here when a site gets a rush of visitors. Send /stop to turn this off.`);
  }
  if (/^\/stop\b/.test(text.trim())) {
    db.prepare('UPDATE users SET telegram_chat = NULL WHERE telegram_chat = ?').run(chatId);
    return telegram.send(chatId, 'Done. You will not get alerts here any more.');
  }
  return telegram.send(chatId, `This bot sends traffic alerts from ${APP_NAME}. Turn them on from your dashboard.`);
}

// ---------- Site health ----------
// Every 5 minutes each site's home page is opened. Two failed checks in a row count as down
// (one blip is not an outage); the owner hears when it goes down, why, and when it is back.
const MONITOR_EVERY_MS = 5 * 60_000;

async function notifyOwner(domain, subject, lines, button) {
  const u = db.prepare('SELECT u.email, u.telegram_chat FROM sites s JOIN users u ON u.id = s.user_id WHERE s.domain = ?').get(domain);
  if (u) await notifyUser(u, subject, lines, button);
}
async function notifyUser(u, subject, lines, button, label = 'Open dashboard') {
  const text = lines.join('\n');
  const html = `<div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.5;color:#1D1B18">` +
    lines.map((l, i) => `<p style="margin:0 0 8px${i ? '' : ';font-size:18px'}">${i ? escapeHtml(l) : '<b>' + escapeHtml(l) + '</b>'}</p>`).join('') +
    (button ? `<a href="${escapeHtml(button)}" style="display:inline-block;margin-top:8px;background:#CF2F22;color:#fff;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:600">${escapeHtml(label)}</a>` : '') + '</div>';
  await Promise.allSettled([
    mailer.send({ to: u.email, fromName: APP_NAME, subject, text: button ? `${text}\n${button}` : text, html }),
    u.telegram_chat ? telegram.send(u.telegram_chat, button ? `${text}\n${button}` : text) : null,
  ]).then(r => r.forEach(x => x.status === 'rejected' && console.error('[health] notify:', x.reason && x.reason.message)));
}

const healthRuns = new Map();   // domain -> running check promise (one at a time per site)
function runHealth(domain, opts = {}) {
  if (healthRuns.has(domain)) return healthRuns.get(domain);
  const p = runHealthOnce(domain, opts).finally(() => healthRuns.delete(domain));
  healthRuns.set(domain, p);
  return p;
}
async function runHealthOnce(domain, { now = Date.now(), checkOpts = {} } = {}) {
  const prev = db.prepare('SELECT * FROM monitors WHERE domain = ?').get(domain);
  const result = await monitor.checkSite(domain, checkOpts);
  const fails = result.ok ? 0 : (prev ? prev.fails : 0) + 1;
  const wasDown = prev && prev.status === 'down';
  // Down only after two failed checks in a row; bad SSL (the browser's red "not private"
  // screen) or a site's very first check needs no second look.
  const confirmed = !result.ok && (fails >= 2 || !prev || result.reason === 'ssl');
  const status = confirmed ? 'down' : !result.ok ? (wasDown ? 'down' : (prev ? prev.status : 'up')) : result.warnings.length ? 'warn' : 'up';
  const since = !prev || (prev.status === 'down') !== (status === 'down') ? now : prev.since;
  let notified = prev ? prev.notified : 0, warnSent = prev ? prev.warn_sent_at : 0;
  const link = `${BASE_URL}/?site=${encodeURIComponent(domain)}#health`;

  if (status === 'down' && !wasDown) {
    db.prepare('INSERT INTO incidents(domain, started, title, detail) VALUES (?, ?, ?, ?)').run(domain, now, result.title, result.detail);
    notified = 1;
    await notifyOwner(domain, `🔴 ${domain} is down: ${result.title}`, [`🔴 ${domain} is down`, `Problem: ${result.title}`, result.detail], link);
  } else if (status !== 'down' && wasDown) {
    db.prepare('UPDATE incidents SET ended = ? WHERE domain = ? AND ended IS NULL').run(now, domain);
    const mins = Math.max(1, Math.round((now - prev.since) / 60_000));
    if (prev.notified) await notifyOwner(domain, `🟢 ${domain} is back up`, [`🟢 ${domain} is back up`, `It was down for about ${mins} minute${mins === 1 ? '' : 's'}.`], link);
    notified = 0;
  }
  const sslWarn = result.ok && result.warnings.find(w => w.reason === 'ssl_expiring');
  if (sslWarn && now - warnSent >= 24 * 60 * 60_000) {
    warnSent = now;
    await notifyOwner(domain, `⚠️ ${domain}: ${sslWarn.title}`, [`⚠️ ${domain}: ${sslWarn.title}`, sslWarn.detail], link);
  }
  db.prepare(`INSERT INTO monitors(domain, status, result, checked_at, since, fails, notified, warn_sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(domain) DO UPDATE SET status = excluded.status, result = excluded.result,
    checked_at = excluded.checked_at, since = excluded.since, fails = excluded.fails,
    notified = excluded.notified, warn_sent_at = excluded.warn_sent_at`)
    .run(domain, status, JSON.stringify(result), now, since, fails, notified, warnSent);
  return healthInfo(domain);
}

function healthInfo(domain) {
  const m = db.prepare('SELECT * FROM monitors WHERE domain = ?').get(domain);
  return {
    status: m ? m.status : 'unknown',
    checked_at: m ? m.checked_at : null,
    since: m ? m.since : null,
    result: m ? JSON.parse(m.result) : null,
    incidents: db.prepare('SELECT started, ended, title, detail FROM incidents WHERE domain = ? ORDER BY started DESC LIMIT 10').all(domain),
  };
}

// ---------- Setup wizard: is the code connected? ----------
const INSTALL_HINTS = {
  cache: 'Your site uses a cache, so visitors may still get the old page without the code. Clear the cache (in your cache plugin, hosting panel or Cloudflare), then test again.',
  gtm: 'Your site uses Google Tag Manager. If you added the code there, publish the GTM container: the code then loads after the page, so we look for a visit instead.',
};
function siteVisits(domain) {
  const r = db.prepare("SELECT COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last FROM events WHERE domain = ? AND name = 'pageview'").get(domain);
  return { visits: r.n, first_at: r.first, last_at: r.last };
}
const installChecks = new Map();   // domain -> { at, promise }: one home-page fetch per site every 5 s
async function installCheck(domain, { quick = false, checkOpts = {} } = {}) {
  const v = siteVisits(domain);
  if (quick) return { ...v, connected: v.visits > 0 };
  let c = installChecks.get(domain);
  if (!c || Date.now() - c.at > 5000) {
    c = { at: Date.now(), promise: monitor.checkInstall(domain, { ...checkOpts, domainOfScript }) };
    installChecks.set(domain, c);
  }
  const r = await c.promise;
  return { ...v, connected: v.visits > 0, ...r, hints: r.hints.map(h => INSTALL_HINTS[h]).filter(Boolean) };
}

// A day after a site was added with no visit yet, its owner gets one "one step left" email.
async function checkSetupReminders(now = Date.now()) {
  const due = db.prepare(`SELECT domain FROM sites s WHERE user_id IS NOT NULL AND setup_reminded IS NULL
    AND created_at <= ? AND created_at > ? AND NOT EXISTS (SELECT 1 FROM events e WHERE e.domain = s.domain)`)
    .all(now - DAY, now - 7 * DAY).map(r => r.domain);
  for (const domain of due) {
    db.prepare('UPDATE sites SET setup_reminded = ? WHERE domain = ?').run(now, domain);
    await notifyOwner(domain, `One step left: connect ${domain}`, [
      `One step left for ${domain}`,
      `You added ${domain} yesterday, but we haven't seen a visit yet, so the tracking code probably isn't on the site.`,
      'It takes about 2 minutes: copy the code, paste it into your site (we show where for WordPress, Shopify, Wix and more), then press "Test installation".',
    ], `${BASE_URL}/?site=${encodeURIComponent(domain)}&setup=1`);
  }
  return due;
}

const ACCESS_EVERY_MS = 6 * 60 * 60_000;
let lastGoneCheck = 0;
async function checkAllSites() {
  const domains = db.prepare('SELECT domain FROM sites WHERE user_id IS NOT NULL').all().map(r => r.domain);
  const now = Date.now(), gone = now - lastGoneCheck >= 60 * 60_000;
  if (gone) lastGoneCheck = now;
  for (let i = 0; i < domains.length; i += 4) {   // four at a time
    await Promise.all(domains.slice(i, i + 4).map(async d => {
      await runHealth(d).catch(e => console.error('[health]', d, e.message));
      const a = db.prepare('SELECT checked_at FROM ai_access WHERE domain = ?').get(d);
      if (!a || now - a.checked_at >= ACCESS_EVERY_MS) await runAiAccess(d).catch(e => console.error('[ai access]', d, e.message));
      if (gone) await checkAiGone(d, now).catch(e => console.error('[ai gone]', d, e.message));
    }));
  }
  if (gone) await checkSetupReminders(now).catch(e => console.error('[setup reminder]', e.message));
  if (gone) await checkPlanReminders(now).catch(e => console.error('[plan reminder]', e.message));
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
// The tracker without its comment lines and indentation: about a fifth smaller once gzipped.
const trackerJs = Buffer.from(pub('script.js').toString().split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('//')).join('\n'));
const escapeHtml = v => v.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// "Vasera | Analytics": the word Analytics after a thin divider, unless the name already says it.
const brandSub = /analytics/i.test(APP_NAME) ? '' : '<i class="brand-sep" aria-hidden="true"></i><span class="brand-sub">Analytics</span>';
// ---------- Installable app (PWA) ----------
// PWA=off in .env takes the app away again: pages lose the manifest, and /sw.js becomes a worker that
// removes itself from every browser that installed it.
const PWA_ON = process.env.PWA !== 'off';
const APP_FULL_NAME = /analytics/i.test(APP_NAME) ? APP_NAME : `${APP_NAME} Analytics`;
const appHead = [
  '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
  '<meta name="theme-color" content="#F7F3EC" media="(prefers-color-scheme: light)">',
  '<meta name="theme-color" content="#0E0F13" media="(prefers-color-scheme: dark)">',
  ...(PWA_ON ? [
    '<link rel="manifest" href="/manifest.webmanifest">',
    '<meta name="mobile-web-app-capable" content="yes">',
    '<meta name="apple-mobile-web-app-capable" content="yes">',
    `<meta name="apple-mobile-web-app-title" content="${escapeHtml(APP_NAME)}">`,
    '<meta name="apple-mobile-web-app-status-bar-style" content="default">',
    '<script src="/pwa.js" defer></script>',
  ] : []),
].join('\n');
const manifestJson = JSON.stringify({
  id: '/', name: APP_FULL_NAME, short_name: APP_NAME,
  description: 'Cookie-free website analytics: visitors, sources, live view, site health and alerts.',
  // Logged in, /login goes straight to the dashboard; otherwise it asks to sign in (not the sales page).
  start_url: '/login', scope: '/', display: 'standalone', orientation: 'any',
  background_color: '#F7F3EC', theme_color: '#F7F3EC', lang: 'en', dir: 'ltr', categories: ['business', 'productivity'],
  icons: [
    { src: '/img/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/img/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/img/icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
    { src: '/img/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
  shortcuts: [
    { name: 'Dashboard', short_name: 'Dashboard', url: '/', icons: [{ src: '/img/shortcut-dashboard.png', sizes: '96x96', type: 'image/png' }] },
    { name: 'Account settings', short_name: 'Settings', url: '/settings', icons: [{ src: '/img/shortcut-settings.png', sizes: '96x96', type: 'image/png' }] },
    { name: 'Contact us', short_name: 'Contact', url: '/contact', icons: [{ src: '/img/shortcut-contact.png', sizes: '96x96', type: 'image/png' }] },
  ],
  screenshots: [
    { src: '/img/app-wide.webp', sizes: '1600x900', type: 'image/webp', form_factor: 'wide', label: 'Every number that matters, on one page' },
    { src: '/img/mobile.webp', sizes: '600x1169', type: 'image/webp', form_factor: 'narrow', label: 'Your dashboard on the phone' },
  ],
});
const page = f => pub(f).toString().replaceAll('{{APP_NAME}}', escapeHtml(APP_NAME)).replaceAll('{{BRAND_SUB}}', brandSub)
  .replace('</head>', `${appHead}\n</head>`);
const dashboardHtml = page('index.html');
const authHtml = page('auth.html');
const settingsHtml = page('settings.html');
const adminHtml = page('admin.html');
// The footer names the business behind the service (LEGAL_NAME, e.g. "Vasera IT Services"), or the app.
const footerHtml = page('footer.html').replaceAll('{{LEGAL_NAME}}', escapeHtml((process.env.LEGAL_NAME || '').trim() || APP_NAME));
const money = (cur, n) => (cur === 'inr' ? '₹' : '$') + Number(n).toLocaleString(cur === 'inr' ? 'en-IN' : 'en-US');
// The Pro card: a slider over the steps in PRO_STEPS, then "Contact us". Without JavaScript it shows
// the first step (the terms page lists every step).
const contactHref = subject => LINKS.support ? `mailto:${escapeHtml(LINKS.support)}?subject=${encodeURIComponent(subject)}` : '/contact';
const proCard = (() => {
  const p = PLAN_LIST[0];
  const price = ['inr', 'usd'].map(c => [['m', p[c][0]], ['y', p[c][1]]].map(([per, v]) =>
    `<span data-cur="${c}" data-per="${per}">${money(c, v)}</span>`).join('')).join('');
  const eq = ['inr', 'usd'].map(c => `<span data-cur="${c}">${money(c, Math.round(p[c][1] / 12))}</span>`).join('');
  const steps = escapeHtml(JSON.stringify(PLAN_LIST.map(x => [x.pageviews, x.inr[0], x.usd[0]])));
  const scale = [...PLAN_LIST.map(x => pvShort(x.pageviews)), `${pvShort(PLAN_LIST.at(-1).pageviews)}+`].map(t => `<span>${t}</span>`).join('');
  const big = PLAN_LIST.at(-1).pageviews.toLocaleString('en-US');
  return `<div class="pro" id="pro" data-steps="${steps}" data-contact="${contactHref('Pro plan for more than ' + big + ' pageviews')}" data-reveal>
      <div class="pro-head">
        <span class="pro-mark" aria-hidden="true"><i></i><i></i><i></i></span>
        <div>
          <h3>Pro${PLANS_OPEN ? '' : ' <span class="pro-soon">Coming soon</span>'}</h3>
          <p>One plan with every feature and as many websites as you like. Just pick your traffic.</p>
        </div>
      </div>
      <div class="pro-dial">
        <div class="pro-read">
          <div class="pro-pv">
            <label for="pro-pv">Pageviews a month</label>
            <output id="pro-pv-out" for="pro-pv">${p.pageviews.toLocaleString('en-US')}</output>
            <small id="pro-day">About ${Math.round(p.pageviews / 30).toLocaleString('en-US')} a day</small>
          </div>
          <div class="pro-cost" aria-live="polite">
            <p class="pro-price" id="pro-price">${price}<small data-per="m">/month</small><small data-per="y">/year</small></p>
            <p class="pro-eq" id="pro-eq"><span data-per="m">Billed monthly. Cancel anytime.</span><span data-per="y">${eq} a month, billed yearly</span></p>
            <p class="pro-talk" id="pro-talk" hidden><b>Let's talk</b><span>A price made for your traffic.</span></p>
          </div>
        </div>
        <input type="range" id="pro-pv" min="0" max="${PLAN_LIST.length}" step="1" value="0" hidden>
        <div class="pro-scale" aria-hidden="true" hidden>${scale}</div>
      </div>
      <ul class="pro-ticks">
        <li>Unlimited websites</li>
        <li>Every feature, nothing locked</li>
        <li>Live visitors, goals &amp; funnels</li>
        <li>AI visibility</li>
        <li>Site down &amp; SSL alerts</li>
        <li>Real-user speed &amp; rage clicks</li>
        <li>QR codes &amp; short links</li>
        <li>Alerts by e-mail &amp; Telegram</li>
      </ul>
      <a class="btn btn-primary btn-lg pro-cta" id="pro-cta" href="/signup" data-signup="/signup">Start your {{TRIAL_DAYS}}-day free trial <span aria-hidden="true">→</span></a>
      <p class="pro-fine" id="pro-fine">${PLANS_OPEN ? '' : `Paid plans open soon. Start free today: your trial has every feature, and we'll e-mail you when you can pick a plan. `}No card needed. Above ${big} pageviews a month? <a href="${contactHref('Pro plan for more than ' + big + ' pageviews')}">Contact us</a>.</p>
    </div>`;
})();
const YEAR = String(new Date().getFullYear());
// Marketing pages share one nav (the current page is marked) and footer.
const navPart = page('nav.html');
const navHtml = path => navPart.replaceAll(`href="${path}">`, `href="${path}" aria-current="page">`);
const pricingBlock = page('pricing-block.html').replace('{{PRO_CARD}}', proCard);
const AI_PURPOSE_TEXT = { live: 'Opens a page to answer someone right now', search: 'Reads pages for AI search answers', training: 'Collects pages to train AI models' };
const aiAgentRows = monitor.AI_AGENTS.map(([token, company, purpose]) =>
  `<tr><td><code>${escapeHtml(token)}</code></td><td>${escapeHtml(company)}</td><td><span class="purpose ${purpose}">${AI_PURPOSE_TEXT[purpose]}</span></td></tr>`).join('');
// ---------- Search engines and link previews ----------
// Tags every public page shares: the preview picture for WhatsApp, LinkedIn, X and others, and the icons.
const seoCommon = [
  `<meta property="og:site_name" content="${escapeHtml(APP_NAME)}">`,
  `<meta property="og:image" content="${escapeHtml(BASE_URL)}/img/og.png">`,
  '<meta property="og:image:width" content="1200">', '<meta property="og:image:height" content="630">',
  '<meta property="og:image:alt" content="Know your visitors. Not their secrets. Cookie-free website analytics.">',
  '<meta name="twitter:card" content="summary_large_image">',
  '<link rel="icon" href="/favicon.ico" sizes="48x48">',
].join('\n');
// Structured data (JSON-LD) so search engines know what the product is and what it costs. It is data, not
// a script, so the CSP does not block it; "<" is escaped so no text can close the tag.
const ldJson = obj => `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, '\\u003c')}</script>`;
const stripTags = h => h.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
// The questions and answers of a page's FAQ (<details><summary>Q</summary><p>A</p>).
const faqLd = html => {
  const qa = [...html.matchAll(/<summary>([\s\S]*?)<\/summary>\s*<p>([\s\S]*?)<\/p>/g)]
    .map(([, q, a]) => [stripTags(q), stripTags(a).replaceAll('{{TRIAL_DAYS}}', String(TRIAL_DAYS))]);
  return qa.length ? ldJson({ '@context': 'https://schema.org', '@type': 'FAQPage',
    mainEntity: qa.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) }) : '';
};
const productLd = ldJson({
  '@context': 'https://schema.org', '@type': 'SoftwareApplication', name: APP_NAME, url: `${BASE_URL}/`,
  applicationCategory: 'BusinessApplication', operatingSystem: 'Web',
  description: 'Cookie-free website analytics with AI visibility, site health alerts, real-user speed, rage clicks and QR codes.',
  image: `${BASE_URL}/img/og.png`,
  offers: ['usd', 'inr'].map(c => ({ '@type': 'AggregateOffer', priceCurrency: c.toUpperCase(), offerCount: PLAN_LIST.length,
    lowPrice: PLAN_LIST[0][c][0], highPrice: PLAN_LIST.at(-1)[c][0], url: `${BASE_URL}/pricing` })),
});
const websiteLd = ldJson({ '@context': 'https://schema.org', '@type': 'WebSite', name: APP_NAME, url: `${BASE_URL}/` });
// After the product name in the nav and footer: a thin divider, then "Analytics" (left out when the name says it already).
const fillCommon = (html, path) => html.replace('{{NAV}}', navHtml(path)).replace('{{FOOTER}}', footerHtml).replaceAll('{{BRAND_SUB}}', brandSub).replace('{{SEO}}', seoCommon)
  .replaceAll('{{TRIAL_DAYS}}', String(TRIAL_DAYS)).replaceAll('{{BASE_URL}}', escapeHtml(BASE_URL)).replaceAll('{{YEAR}}', YEAR);
const landingHtml = fillCommon(page('landing.html').replace('{{LD}}', websiteLd + productLd + faqLd(page('landing.html'))), '/home');
const SITE_PAGES = {
  '/features': ['features.html', `Features · ${APP_NAME}`, 'Traffic, sources, maps, goals and funnels, plus AI visibility, site health, real-user speed, rage clicks and QR codes. Every feature on every plan.'],
  '/ai-visibility': ['ai-visibility.html', `AI visibility: see what ChatGPT reads · ${APP_NAME}`, 'See which AI crawlers read your website, which pages ChatGPT, Claude and Perplexity open to answer people, and how many visitors AI sends you.', 'ai-page'],
  '/pricing': ['pricing.html', `Pricing · ${APP_NAME}`, `One plan, Pro, with every feature and unlimited websites, priced by pageviews from $${PLAN_LIST[0].usd[0]} or ₹${PLAN_LIST[0].inr[0]} a month. ${TRIAL_DAYS}-day free trial, no card needed.`],
  '/docs': ['docs.html', `Docs: setup guides · ${APP_NAME}`, `Add ${APP_NAME} to WordPress, Shopify, Wix, Webflow, Blogger, Squarespace or any HTML site, and track goals and events.`, 'docs-page'],
  '/why-switch': ['why-switch.html', `Why switch to ${APP_NAME}`, `Analytics, uptime alerts, real-user speed, rage clicks, AI visibility and QR codes in one small script. Ten reasons people switch to ${APP_NAME}.`],
  '/changelog': ['changelog.html', `What's new · ${APP_NAME}`, `New features and improvements to ${APP_NAME}.`],
};
const siteHtml = Object.fromEntries(Object.entries(SITE_PAGES).map(([path, [file, title, desc, cls = '']]) => {
  const body = page(`pages/${file}`).replace('{{PRICING}}', pricingBlock).replace('{{AI_AGENTS}}', aiAgentRows);
  const ld = (path === '/pricing' ? productLd : '') + faqLd(body);
  return [path, fillCommon(page('site.html').replace('{{BODY}}', body), path).replaceAll('{{TITLE}}', escapeHtml(title))
    .replaceAll('{{DESC}}', escapeHtml(desc)).replaceAll('{{PATH}}', path).replace('{{BODY_CLASS}}', cls).replace('{{LD}}', ld)];
}));
const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${
  ['/', ...Object.keys(SITE_PAGES), '/privacy', '/terms', '/refund', '/delivery', '/contact'].map(p => `  <url><loc>${escapeHtml(BASE_URL + p)}</loc></url>`).join('\n')}\n</urlset>\n`;
const robotsTxt = `User-agent: *\nDisallow: /api/\nDisallow: /share/\nDisallow: /settings\nSitemap: ${BASE_URL}/sitemap.xml\n`;
// Privacy, terms, refund, delivery and contact pages (details from .env, see legal.js).
const LEGAL = legalPages({ app: APP_NAME, base: BASE_URL, trialDays: TRIAL_DAYS, plans: PLAN_LIST, trialPageviews: TRIAL_PAGEVIEWS, trialSites: TRIAL_SITES });
if (LEGAL.missing.length) console.warn(`[legal] Set ${LEGAL.missing.join(', ')} in .env: payment providers check the policy and contact pages.`);
const LEGAL_TABS = [['privacy', 'Privacy'], ['terms', 'Terms'], ['refund', 'Refunds'], ['delivery', 'Delivery'], ['contact', 'Contact']];
const legalHtml = Object.fromEntries(Object.entries(LEGAL.pages).map(([k, [title, body]]) => [`/${k}`,
  fillCommon(page('legal.html'), `/${k}`).replace('{{MAIN_CLASS}}', k === 'contact' ? ' legal-contact' : '').replaceAll('{{TITLE}}', escapeHtml(title)).replaceAll('{{PATH}}', `/${k}`).replace('{{UPDATED}}', LEGAL.updated)
    .replace('{{TABS}}', LEGAL_TABS.map(([t, n]) => `<a href="/${t}"${t === k ? ' aria-current="page"' : ''}>${n}</a>`).join(''))
    .replace('{{BODY}}', body).replaceAll('{{YEAR}}', String(new Date().getFullYear()))]));
const ASSETS = {
  '/dashboard.js': [pub('dashboard.js'), 'application/javascript; charset=utf-8'],
  '/auth.js': [pub('auth.js'), 'application/javascript; charset=utf-8'],
  '/account.js': [pub('account.js'), 'application/javascript; charset=utf-8'],
  '/settings.js': [pub('settings.js'), 'application/javascript; charset=utf-8'],
  '/admin.js': [pub('admin.js'), 'application/javascript; charset=utf-8'],
  '/app.css': [pub('app.css'), 'text/css; charset=utf-8'],
  '/logo.svg': [pub('logo.svg'), 'image/svg+xml'],
  '/logo-dark.svg': [pub('logo-dark.svg'), 'image/svg+xml'],
  '/world.json': [pub('world.json'), 'application/json'],
  '/landing.css': [pub('landing.css'), 'text/css; charset=utf-8'],
  '/qr.js': [pub('qr.js'), 'application/javascript; charset=utf-8'],
  '/fx.js': [pub('fx.js'), 'application/javascript; charset=utf-8'],
  '/theme.js': [pub('theme.js'), 'application/javascript; charset=utf-8'],
  '/contact.js': [pub('contact.js'), 'application/javascript; charset=utf-8'],
  '/pwa.js': [pub('pwa.js'), 'application/javascript; charset=utf-8'],
  '/offline.js': [pub('offline.js'), 'application/javascript; charset=utf-8'],
  '/img/world-dots.svg': [pub('img/world-dots.svg'), 'image/svg+xml'],
};
// Landing page screenshots (public/img), cached by browsers for a day.
const IMAGES = Object.fromEntries(fs.readdirSync(path.join(__dirname, 'public', 'img'))
  .filter(f => /^[\w-]+\.(webp|png)$/.test(f)).map(f => [`/img/${f}`, [pub(`img/${f}`), f.endsWith('.png') ? 'image/png' : 'image/webp']]));
// Browsers and tools that ask for /favicon.ico or /apple-touch-icon.png get the PNG icons.
IMAGES['/favicon.ico'] = IMAGES['/img/favicon-48.png'];
IMAGES['/apple-touch-icon.png'] = IMAGES['/img/apple-touch-icon.png'];
const HTML = 'text/html; charset=utf-8';
const swJs = pub('sw.js');
const swOffJs = pub('sw-off.js');
// The offline page is kept on the device, so it gets no app tags (no worker sign-up from inside it).
const offlineHtml = pub('offline.html').toString().replaceAll('{{APP_NAME}}', escapeHtml(APP_NAME));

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
    const own = /^\/js\/([A-Za-z0-9_-]{16})\.js$/.exec(p);
    if (own) {
      const js = siteTracker(own[1]);
      if (!js) return send(res, 404, '// Unknown site. Copy the tracking code from your dashboard again.', 'application/javascript; charset=utf-8', { 'Access-Control-Allow-Origin': '*' });
      // Short cache, so a setting changed in the dashboard reaches visitors within minutes.
      return send(res, 200, js, 'application/javascript; charset=utf-8',
        { 'Cache-Control': 'public, max-age=600', 'Access-Control-Allow-Origin': '*' });
    }
    if (p === '/js/s.js' || p === '/script.js') {
      return send(res, 200, trackerJs, 'application/javascript; charset=utf-8',
        { 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' });
    }
    // Short links: count the scan or click (never bots), then go to the page with its UTM tags.
    if (p.startsWith('/go/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const code = p.slice(4);
      const link = LINK_CODE_RE.test(code) ? db.prepare('SELECT id, url FROM links WHERE code = ?').get(code) : null;
      if (!link) return send(res, 404, 'This link does not exist or was removed.', 'text/plain; charset=utf-8', SECURITY_HEADERS);
      const ua = String(req.headers['user-agent'] || '');
      if (req.method === 'GET' && !detectBot(ua)) {
        db.prepare('INSERT INTO link_hits(link_id, ts, device, country) VALUES (?, ?, ?, ?)').run(link.id, Date.now(), parseUA(ua).device, locationFrom(req).country);
      }
      res.writeHead(302, { Location: link.url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      return res.end();
    }
    if (ASSETS[p]) return send(res, 200, ASSETS[p][0], ASSETS[p][1], SECURITY_HEADERS);
    if (p === '/manifest.webmanifest' && PWA_ON) return send(res, 200, manifestJson, 'application/manifest+json; charset=utf-8', { ...SECURITY_HEADERS, 'Cache-Control': 'public, max-age=3600' });
    // The worker is always checked fresh, so a change (or PWA=off) reaches installed apps quickly.
    if (p === '/sw.js') return send(res, 200, PWA_ON ? swJs : swOffJs, 'application/javascript; charset=utf-8', { ...SECURITY_HEADERS, 'Cache-Control': 'no-cache' });
    if (p === '/offline') return send(res, 200, offlineHtml, HTML, { ...SECURITY_HEADERS, 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex' });
    if (IMAGES[p]) return send(res, 200, IMAGES[p][0], IMAGES[p][1], { ...SECURITY_HEADERS, 'Cache-Control': 'public, max-age=86400' });

    // Read-only shared dashboards: no login, the secret in the link picks the site.
    if (p.startsWith('/share/')) {
      const token = p.slice(7);
      const domain = sharedSite(token);
      if (!domain) return send(res, 404, 'This shared link does not exist or was turned off.', 'text/plain; charset=utf-8', SECURITY_HEADERS);
      const html = withTheme(dashboardHtml, themeOf(cookies(req).theme))
        .replace('<body>', `<body class="shared" data-share="${token}" data-site="${escapeHtml(domain)}">`)
        .replace('<script src="/account.js"></script>', '');
      return send(res, 200, html, HTML, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
    }
    {
      const m = /^\/api\/public\/([^/]+)\/(stats|live|funnels)$/.exec(p);
      if (m) {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
        const domain = sharedSite(m[1]);
        if (!domain) return json(res, 404, { error: 'Not found' });
        const extra = { 'X-Robots-Tag': 'noindex' };
        const owner = siteOwner(domain);
        if (owner && !planOf(owner).active) return json(res, 402, { error: 'This dashboard is paused.', locked: true }, extra);
        if (m[2] === 'stats') return json(res, 200, stats(domain, url.searchParams), extra);
        if (m[2] === 'live') return json(res, 200, live(domain), extra);
        return json(res, 200, db.prepare('SELECT id, name, steps FROM funnels WHERE domain = ? ORDER BY name')
          .all(domain).map(f => ({ id: f.id, name: f.name, steps: JSON.parse(f.steps) })), extra);
      }
    }

    const user = currentUser(req);

    if (p === '/forgot' || p === '/reset') {
      return send(res, 200, withTheme(authHtml, themeOf(cookies(req).theme)), HTML,
        { ...SECURITY_HEADERS, 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' });
    }
    if (p === '/login' || p === '/signup') {
      if (user) return redirect(res, '/');
      return send(res, 200, withTheme(authHtml, themeOf(cookies(req).theme)), HTML, SECURITY_HEADERS);
    }
    if (p === '/admin') {
      if (!user) return redirect(res, '/login');
      if (!isOwner(user)) return send(res, 404, 'Not found', 'text/plain; charset=utf-8', SECURITY_HEADERS);
      return send(res, 200, withTheme(adminHtml, themeOf(user.theme)), HTML, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
    }
    if (p === '/settings') {
      if (!user) return redirect(res, '/login');
      return send(res, 200, withTheme(settingsHtml, themeOf(user.theme)), HTML, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });
    }
    if (legalHtml[p]) return send(res, 200, withSelfTag(withTheme(legalHtml[p], themeOf(cookies(req).theme || (user && user.theme)))), HTML,
      { ...SECURITY_HEADERS, 'Cache-Control': 'no-cache' });
    if (siteHtml[p]) return send(res, 200, withSelfTag(withTheme(siteHtml[p], themeOf(cookies(req).theme || (user && user.theme)))), HTML,
      { ...SECURITY_HEADERS, 'Cache-Control': 'no-cache' });
    if (p === '/sitemap.xml') return send(res, 200, sitemapXml, 'application/xml; charset=utf-8', { 'Cache-Control': 'public, max-age=3600' });
    if (p === '/robots.txt') return send(res, 200, robotsTxt, 'text/plain; charset=utf-8', { 'Cache-Control': 'public, max-age=3600' });
    // Visitors who aren't logged in see the landing page; /home always shows it.
    if (p === '/home' || ((p === '/' || p === '/index.html') && !user)) {
      return send(res, 200, withSelfTag(withTheme(landingHtml, themeOf(cookies(req).theme || (user && user.theme)))), HTML,
        { ...SECURITY_HEADERS, 'Cache-Control': 'no-cache' });
    }
    // Google Analytics import: off to Google's sign-in, and back.
    if (p === '/ga/connect' && req.method === 'GET') {
      if (!user) return redirect(res, '/login');
      const domain = String(url.searchParams.get('site') || '').toLowerCase();
      if (!ownsSite(user, domain) || !GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return redirect(res, '/');
      sweep(gaStates);
      const state = crypto.randomBytes(24).toString('base64url');
      gaStates.set(state, { userId: user.id, domain, exp: Date.now() + 15 * 60_000 });
      return redirect(res, ga.authUrl({ clientId: GOOGLE_CLIENT_ID, redirectUri: GA_REDIRECT, state }));
    }
    if (p === '/ga/callback' && req.method === 'GET') {
      const st = gaStates.get(String(url.searchParams.get('state') || ''));
      gaStates.delete(String(url.searchParams.get('state') || ''));
      if (!st || st.exp < Date.now() || !user || user.id !== st.userId) return redirect(res, '/');
      const back = q => redirect(res, `/?site=${encodeURIComponent(st.domain)}&${q}#ga-import`);
      if (!url.searchParams.get('code')) return back('ga_error=denied');
      try {
        const t = await ga.exchangeCode({ clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET, redirectUri: GA_REDIRECT, code: String(url.searchParams.get('code')) });
        const props = await ga.properties(t.token);
        sweep(gaPending);
        const key = crypto.randomBytes(24).toString('base64url');
        gaPending.set(key, { userId: user.id, domain: st.domain, token: t.token, props, exp: Math.min(t.expiresAt - 5 * 60_000, Date.now() + 20 * 60_000) });
        if (!props.length) { ga.revoke(t.token); gaPending.delete(key); return back('ga_error=none'); }
        return back(`ga=${key}`);
      } catch (e) {
        if (!(e instanceof ga.GaError)) console.error('GA sign-in', e);
        return back('ga_error=failed');
      }
    }
    if (p === '/' || p === '/index.html') {
      return send(res, 200, withTheme(dashboardHtml, themeOf(user.theme)), HTML, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });
    }

    if (p.startsWith('/api/')) {
      if (req.method !== 'GET' && !sameOrigin(req)) return json(res, 403, { error: 'Bad origin' });
      if (p === '/api/signup' && req.method === 'POST') return await handleSignup(req, res);
      if (p === '/api/login' && req.method === 'POST') return await handleLogin(req, res);
      if (p === '/api/forgot' && req.method === 'POST') return await handleForgot(req, res);
      if (p === '/api/reset' && req.method === 'POST') return await handleReset(req, res);
      if (p === '/api/logout' && req.method === 'POST') return handleLogout(req, res);
      if (p === '/api/contact' && req.method === 'POST') return await handleContact(req, res, user);
      // Fills in the form for logged-in customers; empty for everyone else.
      if (p === '/api/contact' && req.method === 'GET') return json(res, 200, user ? { email: user.email, name: user.name || '' } : {});

      if (!user) return json(res, 401, { error: 'Not logged in' });
      if (p === '/api/me') {
        if (req.method === 'GET') return json(res, 200, accountInfo(user));
        if (req.method === 'PATCH') return await handleUpdateAccount(req, res, user);
        if (req.method === 'DELETE') return await handleDeleteAccount(req, res, user);
      }
      if (p === '/api/password' && req.method === 'POST') return await handleChangePassword(req, res, user);
      if (p.startsWith('/api/admin/')) {
        if (!isOwner(user)) return json(res, 404, { error: 'Not found' });
        if (p === '/api/admin/users' && req.method === 'GET') return json(res, 200, { users: adminUsers(), plans: PLAN_LIST });
        if (p === '/api/admin/overview' && req.method === 'GET') return json(res, 200, adminOverview());
        if (p === '/api/admin/messages' && req.method === 'GET') {
          return json(res, 200, { messages: db.prepare('SELECT id, at, topic, name, email, page, body, user_id, done FROM messages ORDER BY done, at DESC LIMIT 200').all() });
        }
        {
          const m = /^\/api\/admin\/messages\/(\d+)$/.exec(p);
          if (m && req.method === 'PATCH') {
            const b = await readJson(req);
            if (!b) return json(res, 400, { error: 'Bad request' });
            db.prepare('UPDATE messages SET done = ? WHERE id = ?').run(b.done ? 1 : 0, Number(m[1]));
            return json(res, 200, { ok: true });
          }
          if (m && req.method === 'DELETE') {
            db.prepare('DELETE FROM messages WHERE id = ?').run(Number(m[1]));
            return json(res, 200, { ok: true });
          }
        }
        if (p === '/api/admin/export.csv' && req.method === 'GET') {
          return send(res, 200, adminCsv(), 'text/csv; charset=utf-8', { ...SECURITY_HEADERS, 'Cache-Control': 'no-store',
            'Content-Disposition': `attachment; filename="customers-${new Date().toISOString().slice(0, 10)}.csv"` });
        }
        {
          const m = /^\/api\/admin\/customers\/(\d+)$/.exec(p);
          if (m && req.method === 'GET') {
            const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(m[1]));
            if (!u || isOwner(u)) return json(res, 404, { error: 'Customer not found' });
            return json(res, 200, { customer: adminCustomer(u), history: adminHistory(u.id) });
          }
        }
        if (p === '/api/admin/note' && req.method === 'POST') {
          const body = (await readJson(req)) || {};
          const r = db.prepare('UPDATE users SET admin_note = ? WHERE id = ?').run(String(body.note || '').slice(0, 4000) || null, Number(body.id));
          if (!r.changes) return json(res, 404, { error: 'Customer not found' });
          return json(res, 200, { ok: true });
        }
        if (p === '/api/admin/plan' && req.method === 'POST') {
          const body = (await readJson(req)) || {};
          const plan = String(body.plan || ''), period = body.period === 'yearly' ? 'yearly' : 'monthly';
          if (plan !== 'none' && !PLANS[plan]) return json(res, 400, { error: 'Unknown plan' });
          if (body.amount != null && body.amount !== '' && !(Number(body.amount) >= 0)) return json(res, 400, { error: 'Amount must be a number' });
          const u = setPlan(Number(body.id), plan, period, Date.now(), { amount: body.amount, currency: body.currency, note: body.note });
          if (!u) return json(res, 404, { error: 'User not found' });
          return json(res, 200, { users: adminUsers(), plans: PLAN_LIST, customer: isOwner(u) ? null : adminCustomer(u), history: adminHistory(u.id) });
        }
      }
      // Trial over or plan run out: the dashboard is locked until a plan is chosen.
      if ((p === '/api/stats' || p === '/api/live') && !planOf(user).active) {
        const pl = planOf(user);
        return json(res, 402, { error: pl.reason === 'expired' ? 'Your plan has run out.' : 'Your free trial has ended.', locked: pl.reason });
      }
      if (p === '/api/sites') {
        if (req.method === 'GET') return json(res, 200, userSites(user));
        if (req.method === 'POST') return await handleAddSite(req, res, user);
        if (req.method === 'DELETE') return handleDeleteSite(res, user, String(url.searchParams.get('domain') || '').toLowerCase());
      }
      if (p === '/api/ga') {
        if (req.method === 'GET') {
          const domain = String(url.searchParams.get('site') || '').toLowerCase();
          if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
          const out = gaInfo(domain);
          // Just back from Google: the properties to pick from (names only, never the token).
          const pend = gaPending.get(String(url.searchParams.get('key') || ''));
          if (pend && pend.userId === user.id && pend.domain === domain && pend.exp > Date.now()) out.properties = pend.props;
          return json(res, 200, out);
        }
        if (req.method === 'POST') {
          const body = (await readJson(req)) || {};
          const domain = String(body.site || '').toLowerCase();
          if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
          const pend = gaPending.get(String(body.key || ''));
          if (!pend || pend.userId !== user.id || pend.domain !== domain || pend.exp < Date.now()) {
            return json(res, 400, { error: 'The Google sign-in has expired. Connect Google Analytics again.' });
          }
          const prop = pend.props.find(x => x.id === String(body.property || ''));
          if (!prop) return json(res, 400, { error: 'Pick one of your Google Analytics properties.' });
          if (gaJobs.has(domain)) return json(res, 409, { error: 'An import for this site is already running.' });
          gaPending.delete(String(body.key));
          runGaImport(domain, prop, pend.token);   // in the background; the dashboard polls GET
          return json(res, 202, gaInfo(domain));
        }
        if (req.method === 'DELETE') {
          const domain = String(url.searchParams.get('site') || '').toLowerCase();
          if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
          if (gaJobs.has(domain)) return json(res, 409, { error: 'Wait for the import to finish first.' });
          db.prepare('DELETE FROM imported WHERE domain = ?').run(domain);
          db.prepare('DELETE FROM ga_imports WHERE domain = ?').run(domain);
          return json(res, 200, gaInfo(domain));
        }
      }
      if (p === '/api/script') {
        if (req.method === 'GET') {
          const domain = String(url.searchParams.get('site') || '').toLowerCase();
          if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
          return json(res, 200, scriptInfo(domain));
        }
        if (req.method === 'PUT') {
          const body = await readJson(req);
          if (!body || typeof body.options !== 'object' || !body.options) return json(res, 400, { error: 'Bad request' });
          const domain = String(body.site || '').toLowerCase();
          if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
          const opts = Object.fromEntries(SCRIPT_OPTS.map(k => [k, body.options[k] !== false]));
          db.prepare('UPDATE sites SET script_opts = ? WHERE domain = ?').run(JSON.stringify(opts), domain);
          return json(res, 200, scriptInfo(domain));
        }
      }
      if (p === '/api/funnels') {
        if (req.method === 'GET') {
          const domain = String(url.searchParams.get('site') || '').toLowerCase();
          if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
          return json(res, 200, db.prepare('SELECT id, name, steps FROM funnels WHERE domain = ? ORDER BY name')
            .all(domain).map(f => ({ id: f.id, name: f.name, steps: JSON.parse(f.steps) })));
        }
        if (req.method === 'POST') {
          const body = await readJson(req);
          if (!body) return json(res, 400, { error: 'Bad request' });
          const domain = String(body.site || '').toLowerCase();
          if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
          const name = String(body.name || '').trim().slice(0, 60);
          if (!name) return json(res, 400, { error: 'Give the funnel a name.' });
          const steps = parseSteps(body.steps);
          if (!steps) return json(res, 400, { error: 'A funnel needs 2 to 8 steps. Page steps start with /.' });
          if (db.prepare('SELECT COUNT(*) AS n FROM funnels WHERE domain = ?').get(domain).n >= 20) {
            return json(res, 400, { error: 'A site can have up to 20 funnels.' });
          }
          const r = db.prepare('INSERT INTO funnels(domain, name, steps, created_at) VALUES (?, ?, ?, ?)')
            .run(domain, name, JSON.stringify(steps), Date.now());
          return json(res, 201, { id: Number(r.lastInsertRowid), name, steps });
        }
        if (req.method === 'DELETE') {
          const id = Number(url.searchParams.get('id'));
          const f = db.prepare('SELECT domain FROM funnels WHERE id = ?').get(id);
          if (!f || !ownsSite(user, f.domain)) return json(res, 404, { error: 'Funnel not found' });
          db.prepare('DELETE FROM funnels WHERE id = ?').run(id);
          return json(res, 200, { ok: true });
        }
      }
      if (p === '/api/share') {
        const domain = String((req.method === 'POST' ? ((await readJson(req)) || {}).site : url.searchParams.get('site')) || '').toLowerCase();
        if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
        if (req.method === 'POST') {
          db.prepare('UPDATE sites SET share_token = ? WHERE domain = ?').run(crypto.randomBytes(24).toString('base64url'), domain);
        } else if (req.method === 'DELETE') {
          db.prepare('UPDATE sites SET share_token = NULL WHERE domain = ?').run(domain);
        } else if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
        return json(res, 200, shareInfo(domain));
      }
      if (p === '/api/alerts') {
        if (req.method === 'GET') {
          const domain = String(url.searchParams.get('site') || '').toLowerCase();
          if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
          return json(res, 200, alertInfo(user, domain));
        }
        if (req.method === 'PUT') return await handleSaveAlert(req, res, user);
      }
      if (p === '/api/telegram' && req.method === 'DELETE') {
        db.prepare('UPDATE users SET telegram_chat = NULL, telegram_code = NULL WHERE id = ?').run(user.id);
        return json(res, 200, { ok: true });
      }
      if (p === '/api/health') {
        if (req.method === 'GET') {
          const domain = String(url.searchParams.get('site') || '').toLowerCase();
          if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
          const info = healthInfo(domain);
          // First visit: check right away instead of waiting for the next round.
          if (info.status === 'unknown') return json(res, 200, await runHealth(domain));
          return json(res, 200, info);
        }
        if (req.method === 'POST') {
          const domain = String(((await readJson(req)) || {}).site || '').toLowerCase();
          if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
          const last = db.prepare('SELECT checked_at FROM monitors WHERE domain = ?').get(domain);
          if (last && Date.now() - last.checked_at < 30_000) return json(res, 200, healthInfo(domain));
          return json(res, 200, await runHealth(domain));
        }
      }
      if (p === '/api/links') {
        if (req.method === 'GET') {
          const domain = String(url.searchParams.get('site') || '').toLowerCase();
          if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
          return json(res, 200, { links: linkList(domain) });
        }
        if (req.method === 'POST') return await handleCreateLink(req, res, user);
        if (req.method === 'DELETE') {
          const id = Number(url.searchParams.get('id'));
          const l = db.prepare('SELECT domain FROM links WHERE id = ?').get(id);
          if (!l || !ownsSite(user, l.domain)) return json(res, 404, { error: 'Link not found' });
          db.prepare('DELETE FROM links WHERE id = ?').run(id);
          return json(res, 200, { links: linkList(l.domain) });
        }
      }
      // Can AI read the site (robots.txt / llms.txt)? POST checks again, at most every 30 s.
      if (p === '/api/install-check' && req.method === 'POST') {
        const body = (await readJson(req)) || {};
        const domain = String(body.site || '').toLowerCase();
        if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
        return json(res, 200, await installCheck(domain, { quick: !!body.quick }));
      }
      if (p === '/api/ai-access' && req.method === 'POST') {
        const domain = String(((await readJson(req)) || {}).site || '').toLowerCase();
        if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
        const last = aiAccessInfo(domain);
        if (last && Date.now() - last.checked_at < 30_000) return json(res, 200, last);
        return json(res, 200, await runAiAccess(domain));
      }
      if (p === '/api/live' && req.method === 'GET') {
        const domain = String(url.searchParams.get('site') || '').toLowerCase();
        if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
        return json(res, 200, live(domain));
      }
      if (p === '/api/stats' && req.method === 'GET') {
        const domain = String(url.searchParams.get('site') || '').toLowerCase();
        if (!ownsSite(user, domain)) return json(res, 404, { error: 'Site not found' });
        const pl = planOf(user);
        const out = stats(domain, url.searchParams);
        if (siteOverLimit(domain, pl)) out.site_paused = { limit: pl.sites, plan: pl.plan === 'trial' ? 'free trial' : `${pl.name} plan` };
        return json(res, 200, out);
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
  setInterval(() => checkAlerts().catch(e => console.error('[alerts]', e.message)), 60_000).unref();
  if (process.env.HEALTH_CHECKS !== '0') {
    setTimeout(() => checkAllSites().catch(e => console.error('[health]', e.message)), 30_000).unref();
    setInterval(() => checkAllSites().catch(e => console.error('[health]', e.message)), MONITOR_EVERY_MS).unref();
  }
  telegram.poll(onTelegramMessage);
  server.listen(PORT, () => {
    console.log(`Analytics running on http://localhost:${PORT}`);
    if (!SIGNUPS_OPEN) console.log('Sign-ups are closed (SIGNUPS=closed).');
  });
}
module.exports = { server, db, runGaImport, gaInfo, parseUA, detectBot, checkAlerts, runHealth, healthInfo, runAiAccess, checkAiGone, installCheck, checkSetupReminders, checkPlanReminders, planOf, setPlan, PLANS, moveOldPlans, onTelegramMessage, sourceFrom, sourceName, channelOf, normalizeDomain, resetRateLimits: () => { attempts.clear(); contactSent.clear(); usageCache.clear(); gateCache.clear(); } };
