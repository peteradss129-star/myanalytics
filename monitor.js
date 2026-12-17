// Site health checks: is the site up, and if not, what exactly is wrong.
// Each check opens the home page over HTTPS from this server and turns any failure into
// a plain reason (DNS, SSL, server error, timeout...).
'use strict';

const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');

const TIMEOUT_MS = 15_000;
const SLOW_MS = 5_000;
const MAX_BODY = 512 * 1024;

// Never let a customer's domain point this server at itself or a private network.
function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivate(v.slice(7));
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8') ||
    v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb') || v.startsWith('ff');
}

function safeLookup(allowPrivate) {
  return (host, opts, cb) => {
    dns.lookup(host, { all: true }, (err, addrs) => {
      if (err) return cb(err);
      const ok = allowPrivate ? addrs : addrs.filter(a => !isPrivate(a.address));
      if (!ok.length) { const e = new Error('Private address'); e.code = 'EPRIVATE'; return cb(e); }
      if (opts && opts.all) return cb(null, ok);
      cb(null, ok[0].address, ok[0].family);
    });
  };
}

// One request; resolves { status, headers, body, ms, cert } or rejects with the socket/TLS error.
function request(url, allowPrivate) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    // IP addresses in a URL skip DNS lookup, so check them here (a redirect could point to one).
    const literal = u.hostname.replace(/^\[|\]$/g, '');
    if (!allowPrivate && net.isIP(literal) && isPrivate(literal)) {
      const e = new Error('Private address'); e.code = 'EPRIVATE'; return reject(e);
    }
    const t0 = Date.now();
    const req = lib.request(u, {
      method: 'GET', lookup: safeLookup(allowPrivate), timeout: TIMEOUT_MS, agent: false,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SiteHealthCheck/1.0)', Accept: 'text/html,*/*' },
    }, res => {
      const cert = res.socket.getPeerCertificate ? res.socket.getPeerCertificate() : null;
      const chunks = []; let size = 0;
      res.on('data', c => { if (size < MAX_BODY) { chunks.push(c); size += c.length; } });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'),
        ms: Date.now() - t0, cert: cert && cert.valid_to ? cert : null }));
      res.on('error', reject);
    });
    req.on('timeout', () => { const e = new Error('Timed out'); e.code = 'ETIMEDOUT'; req.destroy(e); });
    req.on('error', reject);
    req.end();
  });
}

const fmtDate = ms => new Date(ms).toISOString().slice(0, 10);

// Socket and TLS errors -> what a site owner needs to hear.
function explainError(e, host) {
  const code = (e && (e.code || (e.cause && e.cause.code))) || '';
  switch (code) {
    case 'ENOTFOUND': case 'EAI_AGAIN': case 'ENODATA':
      return { reason: 'dns', title: 'Domain not found',
        detail: `${host} doesn't point to any server. The domain may have expired, or its DNS records were changed or deleted.` };
    case 'EPRIVATE':
      return { reason: 'dns', title: 'Domain points to a private address',
        detail: `${host} points to a private network address, so nobody on the internet can open it.` };
    case 'ECONNREFUSED':
      return { reason: 'refused', title: 'Server refused the connection',
        detail: 'The server is reachable but nothing answers on the web port. The web server may be stopped or crashed.' };
    case 'ETIMEDOUT': case 'UND_ERR_CONNECT_TIMEOUT': case 'ECONNRESET': case 'EHOSTUNREACH': case 'ENETUNREACH':
      return { reason: 'timeout', title: 'Site is not responding',
        detail: `The site didn't answer within ${TIMEOUT_MS / 1000} seconds. The server may be overloaded, down or blocked by a firewall.` };
    case 'CERT_HAS_EXPIRED':
      return { reason: 'ssl', title: 'SSL certificate has expired',
        detail: 'Browsers show a red "Your connection is not private" warning and most visitors leave. Renew the certificate at your host.' };
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return { reason: 'ssl', title: 'SSL certificate is for a different domain',
        detail: `The certificate doesn't cover ${host}, so browsers show a red security warning. Add this domain to the certificate.` };
    case 'DEPTH_ZERO_SELF_SIGNED_CERT': case 'SELF_SIGNED_CERT_IN_CHAIN': case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY': case 'CERT_UNTRUSTED': case 'CERT_NOT_YET_VALID':
      return { reason: 'ssl', title: 'SSL certificate is not trusted',
        detail: 'Browsers show a red security warning because the certificate is self-signed, incomplete or not valid yet.' };
    case 'EPROTO': case 'ERR_SSL_WRONG_VERSION_NUMBER':
      return { reason: 'ssl', title: 'HTTPS is not set up correctly',
        detail: 'The server answered, but not with a working HTTPS connection.' };
    default:
      return { reason: 'error', title: 'Site could not be opened', detail: `Connection failed (${code || (e && e.message) || 'unknown error'}).` };
  }
}

function explainStatus(status) {
  if (status >= 500) {
    const names = { 500: 'Internal server error', 502: 'Bad gateway', 503: 'Service unavailable', 504: 'Gateway timeout',
      520: 'Unknown error (Cloudflare)', 521: 'Web server is down (Cloudflare)', 522: 'Connection timed out (Cloudflare)',
      523: 'Origin is unreachable (Cloudflare)', 524: 'A timeout occurred (Cloudflare)', 525: 'SSL handshake failed (Cloudflare)', 526: 'Invalid SSL certificate (Cloudflare)' };
    return { reason: 'http', title: `Server error ${status}`,
      detail: `${names[status] || 'The server failed'}. Visitors see an error page instead of your site. Check your hosting or app logs.` };
  }
  if (status === 404) return { reason: 'http', title: 'Home page not found (404)', detail: 'The server works but your home page is missing.' };
  if (status === 401 || status === 403) return { reason: 'http', title: `Access denied (${status})`,
    detail: 'The home page asks for a password or blocks visitors. A firewall or hosting setting may be blocking people.' };
  if (status === 429) return null;   // rate limited our check: not the site being down
  if (status >= 400) return { reason: 'http', title: `Error ${status}`, detail: 'The home page answers with an error.' };
  return null;
}

// Full check of https://<domain>/ following up to 5 redirects.
// Returns { ok, reason, title, detail, status, ms, url, sslExpires, warnings: [{ reason, title, detail }] }.
async function checkSite(domain, { allowPrivate = false, url: start = `https://${domain}/` } = {}) {
  let url = start, res, sslExpires = null;
  const host = new URL(start).hostname;
  for (let hop = 0; ; hop++) {
    try { res = await request(url, allowPrivate); } catch (e) {
      return { ok: false, ...explainError(e, new URL(url).hostname), url };
    }
    if (res.cert && sslExpires == null && new URL(url).hostname === host) sslExpires = Date.parse(res.cert.valid_to) || null;
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      if (hop >= 5) return { ok: false, reason: 'redirect', title: 'Too many redirects',
        detail: 'The home page keeps redirecting and never loads. Browsers show "This page isn\'t working".', url };
      try { url = new URL(res.headers.location, url).href; } catch { break; }
      if (!/^https?:$/.test(new URL(url).protocol)) break;
      continue;
    }
    break;
  }
  const bad = explainStatus(res.status);
  if (bad) return { ok: false, ...bad, status: res.status, ms: res.ms, url, sslExpires };
  const warnings = [];
  if (sslExpires) {
    const days = Math.floor((sslExpires - Date.now()) / 864e5);
    if (days <= 14) warnings.push({ reason: 'ssl_expiring', title: `SSL certificate expires in ${Math.max(0, days)} day${days === 1 ? '' : 's'}`,
      detail: `It runs out on ${fmtDate(sslExpires)}. After that browsers show a red security warning. Renew it or turn on auto-renew.` });
  }
  if (res.ms > SLOW_MS) warnings.push({ reason: 'slow', title: `Slow: home page took ${(res.ms / 1000).toFixed(1)} s`,
    detail: 'Most visitors leave if a page takes more than 3 seconds.' });
  if (res.status < 300 && /<html|<!doctype/i.test(res.body) && !/\/js\/s\.js|\/js\/[A-Za-z0-9_-]{16}\.js|\/script\.js/.test(res.body)) {
    warnings.push({ reason: 'no_tracking', title: 'Tracking code not found on the home page',
      detail: 'Your stats may stop. Check that the script tag is still in the <head> of your pages.' });
  }
  return { ok: true, status: res.status, ms: res.ms, url, sslExpires, warnings };
}

// ---------- Can AI read the site? robots.txt and llms.txt ----------
// The robots.txt names AI companies honour. "Live answers" fetch a page the moment someone asks
// the assistant; "search" builds the AI's search index; "training" collects text to train models.
const AI_AGENTS = [
  ['GPTBot', 'OpenAI', 'training'], ['OAI-SearchBot', 'ChatGPT', 'search'], ['ChatGPT-User', 'ChatGPT', 'live'],
  ['ClaudeBot', 'Anthropic', 'training'], ['Claude-SearchBot', 'Claude', 'search'], ['Claude-User', 'Claude', 'live'],
  ['PerplexityBot', 'Perplexity', 'search'], ['Perplexity-User', 'Perplexity', 'live'],
  ['Google-Extended', 'Gemini', 'training'], ['Applebot-Extended', 'Apple Intelligence', 'training'],
  ['meta-externalagent', 'Meta AI', 'training'], ['CCBot', 'Common Crawl', 'training'],
];

// GET with redirects (same rules as checkSite). Resolves the final response.
async function fetchFollow(url, allowPrivate) {
  for (let hop = 0; hop <= 5; hop++) {
    const res = await request(url, allowPrivate);
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      url = new URL(res.headers.location, url).href;
      if (!/^https?:$/.test(new URL(url).protocol)) return res;
      continue;
    }
    return res;
  }
  const e = new Error('Too many redirects'); e.code = 'EREDIRECT'; throw e;
}

// robots.txt -> [{ agents: ['gptbot'], rules: [{ allow, pattern }] }] (RFC 9309 groups).
function parseRobots(text) {
  const groups = []; let cur = null, lastWasAgent = false;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === 'user-agent') {
      if (!cur || !lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase()); lastWasAgent = true;
    } else if ((key === 'allow' || key === 'disallow') && cur) {
      if (val) cur.rules.push({ allow: key === 'allow', pattern: val });
      lastWasAgent = false;
    } else lastWasAgent = false;
  }
  return groups;
}
const ruleMatches = (pattern, path) => new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, c => c === '$' ? c : '\\' + c)
  .replace(/\*/g, '.*').replace(/\$(?!$)/g, '\\$')).test(path);

// What one crawler may do: 'blocked' (whole site), 'partial' (some paths) or 'allowed'.
function robotsVerdict(groups, token) {
  const t = token.toLowerCase();
  let rules = groups.filter(g => g.agents.includes(t)).flatMap(g => g.rules);
  const named = groups.some(g => g.agents.includes(t));
  if (!named) rules = groups.filter(g => g.agents.includes('*')).flatMap(g => g.rules);
  // Longest matching rule for "/" wins; Allow wins a tie.
  let best = null;
  for (const r of rules) {
    if (!ruleMatches(r.pattern, '/')) continue;
    if (!best || r.pattern.length > best.pattern.length || (r.pattern.length === best.pattern.length && r.allow)) best = r;
  }
  if (best && !best.allow) return { status: 'blocked', named };
  return { status: rules.some(r => !r.allow) ? 'partial' : 'allowed', named };
}

// { robots: 'found' | 'none' | 'error', agents: [{ token, company, purpose, status, named }], llms: bool }
async function checkAiAccess(domain, { allowPrivate = false, base = `https://${domain}` } = {}) {
  const out = { robots: 'none', agents: [], llms: false };
  let groups = [];
  try {
    const r = await fetchFollow(`${base}/robots.txt`, allowPrivate);
    if (r.status >= 200 && r.status < 300 && !/^\s*</.test(r.body)) { out.robots = 'found'; groups = parseRobots(r.body); }
    else if (r.status >= 500) out.robots = 'error';
  } catch { out.robots = 'error'; }
  for (const [token, company, purpose] of AI_AGENTS) {
    // Crawlers treat a robots.txt that fails with a server error as "keep out".
    const v = out.robots === 'error' ? { status: 'blocked', named: false } : robotsVerdict(groups, token);
    out.agents.push({ token, company, purpose, ...v });
  }
  try {
    const r = await fetchFollow(`${base}/llms.txt`, allowPrivate);
    out.llms = r.status >= 200 && r.status < 300 && r.body.trim().length > 0 && !/^\s*</.test(r.body);
  } catch {}
  return out;
}

// ---------- Is the tracking code installed? ----------
// Opens the home page and looks for the tag, so the setup wizard can say exactly what is wrong.
const PLATFORMS = [
  ['wordpress', /wp-content|wp-includes|<meta[^>]+generator[^>]+WordPress/i],
  ['shopify', /cdn\.shopify\.com|Shopify\.theme/i],
  ['wix', /static\.wixstatic\.com|static\.parastorage\.com|wix-warmup-data/i],
  ['webflow', /data-wf-site|assets\.website-files\.com|webflow\.js/i],
  ['blogger', /<meta[^>]+generator[^>]+Blogger|blogger\.com\/static|\.blogspot\.com/i],
  ['squarespace', /static1\.squarespace\.com|Static\.SQUARESPACE_CONTEXT/i],
];
const CACHE_RE = /wp-super-cache|W3 Total Cache|litespeed|wp-rocket|WP Fastest Cache|autoptimize|Cache Enabler|breeze/i;
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i')); return m ? m[1] : null; };

// { reach: { ok, title?, detail? }, platform, code: 'found'|'mismatch'|'escaped'|'missing'|'unknown', found_domain?, hints: [] }
async function checkInstall(domain, { allowPrivate = false, url = `https://${domain}/`, domainOfScript = () => null } = {}) {
  let res;
  try { res = await fetchFollow(url, allowPrivate); } catch (e) {
    return { reach: { ok: false, ...explainError(e, new URL(url).hostname) }, platform: null, code: 'unknown', hints: [] };
  }
  const bad = explainStatus(res.status);
  if (bad) return { reach: { ok: false, ...bad }, platform: null, code: 'unknown', hints: [] };
  const html = res.body || '';
  const platform = (PLATFORMS.find(([, re]) => re.test(html)) || [null])[0];
  // Our tag: the site's own /js/<id>.js, or /js/s.js (or the older /script.js) with a data-domain attribute.
  const OWN = /\/js\/([A-Za-z0-9_-]{16})\.js(\?|$)/;
  const tags = [...html.matchAll(/<script\b[^>]*>/gi)].map(m => m[0]).filter(t => {
    const src = attr(t, 'src') || '';
    return OWN.test(src) || /\/js\/s\.js(\?|$)/.test(src) || (/\/script\.js(\?|$)/.test(src) && attr(t, 'data-domain') != null);
  });
  const out = { reach: { ok: true }, platform, code: 'missing', hints: [] };
  if (tags.length) {
    // The site each tag counts for: the one its own file belongs to, else its data-domain.
    const doms = tags.map(t => {
      const own = OWN.exec(attr(t, 'src') || '');
      return own ? (domainOfScript(own[1]) || '') : (attr(t, 'data-domain') || '').toLowerCase().trim();
    });
    if (doms.some(d => d.split(',').map(x => x.trim().replace(/^www\./, '')).includes(domain))) out.code = 'found';
    else { out.code = 'mismatch'; out.found_domain = doms.find(Boolean) || ''; }
    return out;
  }
  if (/&lt;script[^<]{0,300}(\/js\/s\.js|\/js\/[A-Za-z0-9_-]{16}\.js|data-domain)/i.test(html)) { out.code = 'escaped'; return out; }
  const cacheHeader = /hit/i.test(String(res.headers['cf-cache-status'] || res.headers['x-cache'] || res.headers['x-litespeed-cache'] || ''));
  if (CACHE_RE.test(html) || cacheHeader) out.hints.push('cache');
  if (/googletagmanager\.com\/gtm\.js/i.test(html)) out.hints.push('gtm');
  return out;
}

module.exports = { checkSite, checkAiAccess, checkInstall, parseRobots, robotsVerdict, AI_AGENTS, isPrivate, explainError, explainStatus };
