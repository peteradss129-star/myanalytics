// Site health checks: is the site up, and if not, what exactly is wrong.
// Each check opens the home page over HTTPS from this server and turns any failure into
// a plain reason (DNS, SSL, server error, timeout...). Google Web Risk (optional key)
// tells us if browsers show the red "Dangerous site" screen.
'use strict';

const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');

const TIMEOUT_MS = 15_000;
const SLOW_MS = 5_000;
const MAX_BODY = 512 * 1024;
const WEBRISK_KEY = (process.env.WEBRISK_API_KEY || '').trim();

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
  if (res.status < 300 && /<html|<!doctype/i.test(res.body) && !/\/js\/s\.js|\/script\.js/.test(res.body)) {
    warnings.push({ reason: 'no_tracking', title: 'Tracking code not found on the home page',
      detail: 'Your stats may stop. Check that the script tag is still in the <head> of your pages.' });
  }
  return { ok: true, status: res.status, ms: res.ms, url, sslExpires, warnings };
}

// Google Web Risk: is the site on Google's list of dangerous sites (the red browser screen)?
// Resolves { checked: false } without a key, else { checked: true, threats: [...] }.
const THREAT_NAMES = { MALWARE: 'malware', SOCIAL_ENGINEERING: 'phishing / deceptive', UNWANTED_SOFTWARE: 'unwanted software',
  SOCIAL_ENGINEERING_EXTENDED_COVERAGE: 'deceptive content' };
async function webRisk(domain) {
  if (!WEBRISK_KEY) return { checked: false };
  const q = new URLSearchParams();
  for (const t of ['MALWARE', 'SOCIAL_ENGINEERING', 'UNWANTED_SOFTWARE']) q.append('threatTypes', t);
  q.set('uri', `https://${domain}/`);
  q.set('key', WEBRISK_KEY);
  const r = await fetch(`https://webrisk.googleapis.com/v1/uris:search?${q}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`Web Risk answered ${r.status}`);
  const d = await r.json();
  return { checked: true, threats: ((d.threat && d.threat.threatTypes) || []).map(t => THREAT_NAMES[t] || t.toLowerCase()) };
}

module.exports = { checkSite, webRisk, isPrivate, explainError, explainStatus, webRiskEnabled: () => !!WEBRISK_KEY };
