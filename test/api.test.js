// Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'analytics-test-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.SITES = 'legacy.com';
process.env.ADMIN_EMAIL = 'owner@example.com';

const { server, normalizeDomain } = require('../server');
let base;

before(() => new Promise(r => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15';

async function req(p, { method = 'GET', body, cookie, origin } = {}) {
  const headers = { 'User-Agent': UA };
  if (body) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  if (origin) headers.Origin = origin;
  const r = await fetch(base + p, { method, headers, body: body && JSON.stringify(body), redirect: 'manual' });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  const sc = r.headers.get('set-cookie');
  return { status: r.status, data, cookie: sc && sc.split(';')[0], location: r.headers.get('location') };
}

const event = (domain, n = 'pageview') => req('/e', { method: 'POST', body: { n, u: `https://${domain}/`, d: domain } });

test('normalizes domains', () => {
  assert.equal(normalizeDomain('https://www.Example.com/path?x=1'), 'example.com');
  assert.equal(normalizeDomain('shop.example.co.in'), 'shop.example.co.in');
  assert.equal(normalizeDomain('not a domain'), null);
  assert.equal(normalizeDomain('localhost'), null);
});

test('dashboard redirects to login when logged out', async () => {
  const r = await req('/');
  assert.equal(r.status, 302);
  assert.equal(r.location, '/login');
  assert.equal((await req('/api/sites')).status, 401);
});

test('legacy site keeps receiving events before anyone claims it', async () => {
  assert.equal((await event('legacy.com')).status, 202);
  assert.equal((await event('unregistered.com')).status, 403);
});

let alice, owner;

test('signup validates input and logs the user in', async () => {
  assert.equal((await req('/api/signup', { method: 'POST', body: { email: 'bad', password: 'longenough' } })).status, 400);
  assert.equal((await req('/api/signup', { method: 'POST', body: { email: 'a@example.com', password: 'short' } })).status, 400);
  const r = await req('/api/signup', { method: 'POST', body: { email: 'Alice@Example.com', password: 'alice-password' } });
  assert.equal(r.status, 201);
  assert.match(r.cookie, /^sid=/);
  alice = r.cookie;
  assert.equal((await req('/api/me', { cookie: alice })).data.email, 'alice@example.com');
  const dup = await req('/api/signup', { method: 'POST', body: { email: 'alice@example.com', password: 'another-pass' } });
  assert.equal(dup.status, 409);
});

test('a normal user does not get the legacy sites', async () => {
  assert.deepEqual((await req('/api/sites', { cookie: alice })).data, []);
  assert.equal((await req('/api/stats?site=legacy.com', { cookie: alice })).status, 404);
});

test('login checks the password', async () => {
  assert.equal((await req('/api/login', { method: 'POST', body: { email: 'alice@example.com', password: 'wrong-password' } })).status, 401);
  assert.equal((await req('/api/login', { method: 'POST', body: { email: 'nobody@example.com', password: 'whatever1' } })).status, 401);
  const r = await req('/api/login', { method: 'POST', body: { email: 'alice@example.com', password: 'alice-password' } });
  assert.equal(r.status, 200);
  assert.match(r.cookie, /^sid=/);
});

test('users add sites, collect events and see only their own stats', async () => {
  const add = await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'https://www.alice-shop.com/' } });
  assert.equal(add.status, 201);
  assert.equal(add.data.domain, 'alice-shop.com');
  assert.equal((await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'legacy.com' } })).status, 409);

  assert.equal((await event('alice-shop.com')).status, 202);
  assert.equal((await event('alice-shop.com', 'Signup')).status, 202);
  const s = await req('/api/stats?site=alice-shop.com&period=today', { cookie: alice });
  assert.equal(s.status, 200);
  assert.equal(s.data.pageviews, 1);
  assert.equal(s.data.visitors, 1);
  assert.deepEqual(s.data.goals, [{ label: 'Signup', visitors: 1 }]);
});

test('admin email claims the legacy sites with their old data', async () => {
  const r = await req('/api/signup', { method: 'POST', body: { email: 'owner@example.com', password: 'owner-password' } });
  assert.equal(r.status, 201);
  owner = r.cookie;
  assert.deepEqual((await req('/api/sites', { cookie: owner })).data, ['legacy.com']);
  assert.equal((await req('/api/stats?site=legacy.com&period=today', { cookie: owner })).data.pageviews, 1);
  assert.equal((await req('/api/stats?site=alice-shop.com', { cookie: owner })).status, 404);
});

test('a user cannot delete another user\'s site', async () => {
  assert.equal((await req('/api/sites?domain=alice-shop.com', { method: 'DELETE', cookie: owner })).status, 404);
  assert.deepEqual((await req('/api/sites', { cookie: alice })).data, ['alice-shop.com']);
});

test('cross-site requests are rejected', async () => {
  const r = await req('/api/sites', { method: 'POST', cookie: alice, origin: 'https://evil.example', body: { domain: 'x.com' } });
  assert.equal(r.status, 403);
});

test('deleting a site removes its data and stops tracking', async () => {
  assert.equal((await req('/api/sites?domain=alice-shop.com', { method: 'DELETE', cookie: alice })).status, 200);
  assert.deepEqual((await req('/api/sites', { cookie: alice })).data, []);
  assert.equal((await event('alice-shop.com')).status, 403);
});

test('logout ends the session', async () => {
  assert.equal((await req('/api/logout', { method: 'POST', cookie: alice })).status, 200);
  assert.equal((await req('/api/me', { cookie: alice })).status, 401);
});
