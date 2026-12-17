// Google Analytics 4 import: the owner signs in with Google (read-only access), picks a property,
// and we copy its daily totals. Only aggregate numbers are read; GA has no visitor-level data to give.
// The access token is kept in memory for the import only, never written to disk, and revoked after.
'use strict';

const SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
// Overridable so tests can point them at a fake Google.
const urls = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
  admin: 'https://analyticsadmin.googleapis.com/v1beta/accountSummaries',
  data: 'https://analyticsdata.googleapis.com/v1beta',
};
const FIRST_DAY = '2015-08-14';   // the earliest date the GA4 Data API accepts
const PAGE = 100_000;             // rows per request

class GaError extends Error {}

function authUrl({ clientId, redirectUri, state }) {
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
    scope: SCOPE, state, access_type: 'online', include_granted_scopes: 'false', prompt: 'select_account' });
  return `${urls.auth}?${q}`;
}

// Turns Google's error answers into a sentence a site owner can act on.
function explain(status, body) {
  const g = (body && body.error) || {};
  const msg = typeof g === 'string' ? g : g.message || '';
  if (status === 401) return 'Google signed us out. Connect Google Analytics again.';
  if (status === 403) return 'This Google account can\'t read that property. Pick a property you have access to, or ask its owner for Viewer access.';
  if (status === 429) return 'Google\'s daily limit for this property was reached. Try again tomorrow.';
  return `Google answered: ${msg || `error ${status}`}`.slice(0, 300);
}

async function call(url, opts = {}) {
  let r;
  try {
    r = await fetch(url, { ...opts, signal: AbortSignal.timeout(60_000) });
  } catch {
    throw new GaError('We couldn\'t reach Google. Try again in a minute.');
  }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new GaError(explain(r.status, body));
  return body;
}

async function exchangeCode({ clientId, clientSecret, redirectUri, code }) {
  const body = await call(urls.token, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
  });
  if (!body.access_token) throw new GaError('Google didn\'t give access. Connect Google Analytics again.');
  return { token: body.access_token, expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000 };
}

// Every GA4 property the account can read: [{ id: '123456', name, account }].
async function properties(token) {
  const out = [];
  let pageToken = '';
  for (let i = 0; i < 20; i++) {
    const q = new URLSearchParams({ pageSize: '200' });
    if (pageToken) q.set('pageToken', pageToken);
    const body = await call(`${urls.admin}?${q}`, { headers: { Authorization: `Bearer ${token}` } });
    for (const a of body.accountSummaries || []) {
      for (const p of a.propertySummaries || []) {
        const id = String(p.property || '').replace(/^properties\//, '');
        if (/^\d{1,20}$/.test(id)) out.push({ id, name: String(p.displayName || id).slice(0, 120), account: String(a.displayName || '').slice(0, 120) });
      }
    }
    pageToken = body.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}

async function revoke(token) {
  try {
    await fetch(urls.revoke, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }), signal: AbortSignal.timeout(10_000) });
  } catch {}
}

// One GA report, all pages of it: rows of { dims: [...], mets: [numbers] }.
async function report(token, property, { from, to, dimensions, metrics }) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const body = await call(`${urls.data}/properties/${property}:runReport`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateRanges: [{ startDate: from, endDate: to }], dimensions: dimensions.map(name => ({ name })),
        metrics: metrics.map(name => ({ name })), limit: PAGE, offset }),
    });
    for (const r of body.rows || []) {
      rows.push({ dims: (r.dimensionValues || []).map(d => String(d.value || '')), mets: (r.metricValues || []).map(m => Number(m.value) || 0) });
    }
    if (!body.rows || offset + PAGE >= (Number(body.rowCount) || 0)) break;
  }
  return rows;
}

// What we copy. kind = where it shows up in the dashboard; the first dimension is always the date.
const REPORTS = [
  { kind: 'total', dimensions: ['date'], metrics: ['totalUsers', 'screenPageViews', 'sessions', 'bounceRate', 'averageSessionDuration'] },
  { kind: 'page', dimensions: ['date', 'pagePath'], metrics: ['totalUsers', 'screenPageViews'] },
  { kind: 'entry', dimensions: ['date', 'landingPage'], metrics: ['totalUsers'] },
  { kind: 'source', dimensions: ['date', 'sessionSource', 'sessionMedium'], metrics: ['totalUsers'] },
  { kind: 'country', dimensions: ['date', 'countryId'], metrics: ['totalUsers'] },
  { kind: 'device', dimensions: ['date', 'deviceCategory'], metrics: ['totalUsers'] },
  { kind: 'browser', dimensions: ['date', 'browser'], metrics: ['totalUsers'] },
  { kind: 'os', dimensions: ['date', 'operatingSystem'], metrics: ['totalUsers'] },
];

const BROWSERS = { 'Chrome': 'Chrome', 'Safari': 'Safari', 'Safari (in-app)': 'Safari', 'Edge': 'Edge', 'Firefox': 'Firefox',
  'Opera': 'Opera', 'Samsung Internet': 'Samsung Internet', 'Android Webview': 'Chrome' };
const SYSTEMS = { 'Windows': 'Windows', 'Android': 'Android', 'iOS': 'iOS', 'Macintosh': 'macOS', 'Linux': 'Linux' };
const NOT_SET = /^\(not set\)$|^$/;
const day = d => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;   // 20240131 -> 2024-01-31
const path = p => (String(p).split('?')[0] || '/').slice(0, 500);

// GA rows -> our rows { day, kind, label, visitors, pageviews, visits, bounces, duration }, using the
// same names the dashboard uses for live data (sources, channels, browsers...). `names` gives the
// server's own source and channel naming.
function toRows(kind, rows, names) {
  const out = [];
  const add = (d, k, label, m) => out.push({ day: day(d), kind: k, label, visitors: 0, pageviews: 0, visits: 0, bounces: 0, duration: 0, ...m });
  for (const { dims: [d, a, b], mets } of rows) {
    if (!/^\d{8}$/.test(d)) continue;
    const visitors = Math.round(mets[0]);
    if (kind === 'total') {
      const visits = Math.round(mets[2]);
      add(d, 'total', '', { visitors, pageviews: Math.round(mets[1]), visits,
        bounces: Math.round(visits * mets[3]), duration: Math.round(visits * mets[4]) });
    } else if (kind === 'page') {
      if (!NOT_SET.test(a)) add(d, 'page', path(a), { visitors, pageviews: Math.round(mets[1]) });
    } else if (kind === 'entry') {
      if (!NOT_SET.test(a)) add(d, 'entry', path(a), { visitors });
    } else if (kind === 'source') {
      const { source, channel } = names(a, b);
      add(d, 'source', source, { visitors });
      add(d, 'channel', channel, { visitors });
    } else if (kind === 'country') {
      add(d, 'country', /^[A-Z]{2}$/.test(a) ? a : 'Unknown', { visitors });
    } else if (kind === 'device') {
      const v = String(a).toLowerCase();
      add(d, 'device', v === 'mobile' ? 'Mobile' : v === 'tablet' ? 'Tablet' : 'Desktop', { visitors });
    } else if (kind === 'browser') {
      add(d, 'browser', BROWSERS[a] || 'Other', { visitors });
    } else if (kind === 'os') {
      add(d, 'os', SYSTEMS[a] || 'Other', { visitors });
    }
  }
  return out;
}

module.exports = { urls, authUrl, exchangeCode, properties, revoke, report, toRows, REPORTS, FIRST_DAY, GaError };
