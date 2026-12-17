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
process.env.BASE_URL = 'https://stats.example.com';
process.env.TRIAL_SITES = '1000';   // most tests add many sites on a trial account
process.env.TRIAL_PAGEVIEWS = '1000000';   // ...and send many pageviews
process.env.GOOGLE_CLIENT_ID = 'test-client.apps.googleusercontent.com';   // Google Analytics import, against a fake Google
process.env.GOOGLE_CLIENT_SECRET = 'test-secret';

const mailer = require('../mailer');
const { detectBot, runHealth, checkAlerts, onTelegramMessage, resetRateLimits, server, normalizeDomain, sourceName, channelOf, sourceFrom } = require('../server');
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

const event = (domain, n = 'pageview', { path = '/', r = null, ua = UA, p = null, w } = {}) =>
  fetch(base + '/e', { method: 'POST', headers: { 'User-Agent': ua, 'Content-Type': 'text/plain' },
    body: JSON.stringify({ n, u: `https://${domain}${path}`, d: domain, r, p, w }) }).then(x => ({ status: x.status }));

test('normalizes domains', () => {
  assert.equal(normalizeDomain('https://www.Example.com/path?x=1'), 'example.com');
  assert.equal(normalizeDomain('shop.example.co.in'), 'shop.example.co.in');
  assert.equal(normalizeDomain('not a domain'), null);
  assert.equal(normalizeDomain('localhost'), null);
});

test('names sources and channels', () => {
  assert.equal(sourceName('google.co.in'), 'Google');
  assert.equal(sourceName('l.facebook.com'), 'Facebook');
  assert.equal(sourceName('gemini.google.com'), 'Gemini');
  assert.equal(sourceName('fb'), 'Facebook');
  assert.equal(sourceName('blog.example.org'), 'blog.example.org');
  assert.equal(channelOf('Google', null), 'Organic Search');
  assert.equal(channelOf('Google', 'cpc'), 'Paid Search');
  assert.equal(channelOf('Instagram', null), 'Organic Social');
  assert.equal(channelOf('Direct / None', null), 'Direct');
  assert.equal(channelOf('newsletter', 'email'), 'Email');
  assert.equal(channelOf('ChatGPT', null), 'AI Assistants');
  assert.equal(channelOf('blog.example.org', null), 'Referral');
  const u = new URL('https://shop.com/?utm_source=instagram');
  assert.equal(sourceFrom(u, '', 'shop.com'), 'Instagram');
  assert.equal(sourceFrom(new URL('https://shop.com/'), 'https://www.shop.com/a', 'shop.com'), 'Direct / None');
});

test('logged-out visitors get the landing page, not the dashboard', async () => {
  const r = await req('/');
  assert.equal(r.status, 200);
  assert.match(r.data, /Know your visitors/);
  assert.doesNotMatch(r.data, /\{\{[A-Z_]+\}\}/);          // every placeholder filled in
  assert.match(r.data, /https:\/\/stats\.example\.com\/js\/[A-Za-z0-9]+\.js/);
  assert.doesNotMatch(r.data, /id="kpis"/);
  assert.equal((await req('/api/sites')).status, 401);
  const img = await fetch(base + '/img/overview-light.webp');
  assert.equal(img.headers.get('content-type'), 'image/webp');
  assert.equal((await fetch(base + '/img/../server.js')).status, 404);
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
  assert.deepEqual(s.data.goals, [{ label: 'Signup', visitors: 1, events: 1, cr: 100 }]);
});

test('recognises bots by user agent', () => {
  const g = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/120 Safari/537.36';
  assert.deepEqual(detectBot(g), { name: 'Googlebot', kind: 'Search' });
  assert.deepEqual(detectBot('Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)'), { name: 'GPTBot', kind: 'AI' });
  assert.deepEqual(detectBot('facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)'), { name: 'Facebook preview', kind: 'Social' });
  assert.deepEqual(detectBot('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/120.0 Safari/537.36'), { name: 'Headless browser', kind: 'Automation' });
  assert.deepEqual(detectBot('python-requests/2.31'), { name: 'Script', kind: 'Automation' });
  assert.deepEqual(detectBot('FooCrawler/1.0'), { name: 'Other bot', kind: 'Other' });
  assert.deepEqual(detectBot(''), { name: 'Unknown bot', kind: 'Other' });
  assert.deepEqual(detectBot(UA, true), { name: 'Automated browser', kind: 'Automation' });
  // People, including a phone brand that ends in "bot".
  assert.equal(detectBot(UA), null);
  assert.equal(detectBot('Mozilla/5.0 (Linux; Android 12; Cubot P40) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36'), null);
});

test('bots are counted apart and never as visitors', async () => {
  assert.equal((await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'bot-test.com' } })).status, 201);
  const g = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
  await event('bot-test.com', 'pageview', { path: '/' });
  await event('bot-test.com', 'pageview', { path: '/', ua: g });
  await event('bot-test.com', 'pageview', { path: '/blog', ua: g });
  await event('bot-test.com', 'pageview', { path: '/blog', ua: 'GPTBot/1.2' });
  await event('bot-test.com', 'Signup', { ua: g });                     // bot goals are not counted
  await event('bot-test.com', 'pageview', { path: '/pricing', w: 1 });  // automated browser
  const s = (await req('/api/stats?site=bot-test.com', { cookie: alice })).data;
  assert.equal(s.visitors, 1);
  assert.equal(s.pageviews, 1);
  assert.deepEqual(s.goals, []);
  assert.equal(s.bots.total, 4);
  assert.equal(s.bots.realtime, 4);
  assert.equal(s.bots.change, null);
  assert.deepEqual(s.bots.list, [
    { label: 'Googlebot', kind: 'Search', visits: 2 },
    { label: 'Automated browser', kind: 'Automation', visits: 1 },
    { label: 'GPTBot', kind: 'AI', visits: 1 },
  ]);
  assert.deepEqual(s.bots.kinds, [{ label: 'Search', visits: 2 }, { label: 'AI', visits: 1 }, { label: 'Automation', visits: 1 }]);
  assert.deepEqual(s.bots.pages, [{ label: '/blog', visits: 2 }, { label: '/', visits: 1 }, { label: '/pricing', visits: 1 }]);
  const l = await req('/api/live?site=bot-test.com', { cookie: alice });
  assert.equal(l.data.visitors, 1);
  assert.equal(l.data.bots, 4);
  assert.equal(l.data.minutes.length, 30);
  assert.equal(l.data.minutes[29], 1);
  assert.deepEqual(l.data.pages, [{ label: '/', visitors: 1 }]);
  assert.equal(l.data.countries.length, 1);
  assert.equal((await req('/api/live?site=legacy.com', { cookie: alice })).status, 404);
  // Bots on a site nobody added are still refused.
  assert.equal((await event('nobody-added-this.com', 'pageview', { ua: g })).status, 403);
  // Removing the site removes its bot counts too.
  assert.equal((await req('/api/sites?domain=bot-test.com', { method: 'DELETE', cookie: alice })).status, 200);
  const { db } = require('../server');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM bots WHERE domain = 'bot-test.com'").get().n, 0);
});

test('tracker sends outbound clicks, downloads and 404s on its own', async () => {
  const js = await (await fetch(base + '/js/s.js')).text();
  assert.match(js, /Outbound Link: Click/);
  assert.match(js, /File Download/);
  assert.match(js, /data-404/);
});

test('AI visibility: AI visitors and AI crawler reads per page', async () => {
  assert.equal((await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'ai-site.com' } })).status, 201);
  await event('ai-site.com', 'pageview', { path: '/guide', r: 'https://chatgpt.com/' });
  await event('ai-site.com', 'pageview', { path: '/guide', r: 'https://www.perplexity.ai/search', ua: UA + ' p' });
  await event('ai-site.com', 'pageview', { path: '/', r: 'https://www.google.com/', ua: UA + ' g' });
  await event('ai-site.com', 'pageview', { path: '/guide', ua: 'GPTBot/1.2' });
  await event('ai-site.com', 'pageview', { path: '/pricing', ua: 'GPTBot/1.2' });
  await event('ai-site.com', 'pageview', { path: '/pricing', ua: 'ClaudeBot/1.0' });
  await event('ai-site.com', 'pageview', { path: '/pricing', ua: 'Mozilla/5.0 (compatible; Googlebot/2.1)' });  // not AI
  const { ai } = (await req('/api/stats?site=ai-site.com', { cookie: alice })).data;
  assert.equal(ai.visitors, 2);
  assert.equal(ai.reads, 3);
  assert.equal(ai.share, 66.7);
  assert.deepEqual(ai.changes, { visitors: null, reads: null });
  assert.deepEqual(ai.assistants, [{ label: 'ChatGPT', visitors: 1 }, { label: 'Perplexity', visitors: 1 }]);
  assert.deepEqual(ai.crawlers.map(({ label, visits, purpose }) => ({ label, visits, purpose })),
    [{ label: 'GPTBot', visits: 2, purpose: 'training' }, { label: 'ClaudeBot', visits: 1, purpose: 'training' }]);
  assert.ok(ai.crawlers.every(c => c.last_seen > Date.now() - 60_000));
  assert.equal(ai.live, 0);
  assert.equal(ai.conversions, 0);
  assert.equal(ai.access, null);
  assert.equal(ai.server_snippet, false);
  assert.deepEqual(ai.pages, [{ label: '/guide', reads: 1, visitors: 2 }, { label: '/pricing', reads: 2, visitors: 0 }]);
  await req('/api/sites?domain=ai-site.com', { method: 'DELETE', cookie: alice });
});

test('AI crawlers: server snippet, live answers, journey, stopped-coming alert', async () => {
  assert.equal((await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'ai-two.com' } })).status, 201);
  const fromServer = (path, ua) => fetch(base + '/e', { method: 'POST', headers: { 'User-Agent': 'curl/8', 'Content-Type': 'text/plain' },
    body: JSON.stringify({ n: 'pageview', u: `https://ai-two.com${path}`, d: 'ai-two.com', ua, s: 1 }) }).then(x => x.status);
  assert.equal(await fromServer('/guide', 'Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)'), 202);
  assert.equal(await fromServer('/guide', 'Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)'), 202);  // same hit twice
  assert.equal(await fromServer('/pricing', 'Claude-User/1.0'), 202);
  assert.equal(await fromServer('/style.css', 'GPTBot/1.2'), 202);                    // files are not page reads
  assert.equal(await fromServer('/', UA), 202);                                       // people: the script counts them
  await event('ai-two.com', 'pageview', { path: '/guide', r: 'https://chatgpt.com/' });
  await event('ai-two.com', 'Signup', { path: '/guide' });
  const { ai, visitors } = (await req('/api/stats?site=ai-two.com', { cookie: alice })).data;
  assert.equal(ai.reads, 2);
  assert.equal(ai.live, 2);
  assert.equal(ai.visitors, 1);
  assert.equal(ai.conversions, 1);
  assert.equal(ai.server_snippet, true);
  assert.deepEqual(ai.crawlers.map(c => [c.label, c.visits, c.purpose]).sort(), [['ChatGPT-User', 1, 'live'], ['Claude-User', 1, 'live']]);
  assert.equal(detectBot('Claude-SearchBot/1.0').name, 'Claude Search');

  // A crawler that came 5+ times and then stayed away 14 days: one message, not repeated.
  const { db, checkAiGone } = require('../server');
  const old = Date.now() - 20 * 864e5;
  for (let i = 0; i < 5; i++) db.prepare("INSERT INTO bots(ts, domain, bot, kind, pathname) VALUES (?, 'ai-two.com', 'GPTBot', 'AI', '/')").run(old + i);
  const sent = [];
  const orig = mailer.send; mailer.send = async m => { sent.push(m); return 'log'; };
  try {
    assert.deepEqual(await checkAiGone('ai-two.com'), ['GPTBot']);
    assert.deepEqual(await checkAiGone('ai-two.com'), []);
    assert.equal(sent.length, 1);
    assert.match(sent[0].subject, /GPTBot stopped reading your site/);
  } finally { mailer.send = orig; }
  const gone = (await req('/api/stats?site=ai-two.com', { cookie: alice })).data.ai.crawlers.find(c => c.label === 'GPTBot');
  assert.equal(gone.visits, 0);
  await req('/api/sites?domain=ai-two.com', { method: 'DELETE', cookie: alice });
});

test('AI access: reads robots.txt and llms.txt', async () => {
  const monitor = require('../monitor');
  const http = require('node:http');
  let robots = 'User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /admin\n';
  const site = http.createServer((q, r) => {
    if (q.url === '/robots.txt') return robots == null ? (r.writeHead(404), r.end()) : r.end(robots);
    if (q.url === '/llms.txt') return r.end('# Site\n> About');
    r.end('<html></html>');
  });
  await new Promise(r => site.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${site.address().port}`;
  try {
    let a = await monitor.checkAiAccess('x.test', { allowPrivate: true, base: b });
    const st = t => a.agents.find(x => x.token === t).status;
    assert.equal(a.robots, 'found'); assert.equal(a.llms, true);
    assert.equal(st('GPTBot'), 'blocked'); assert.equal(st('ClaudeBot'), 'partial');
    robots = null; a = await monitor.checkAiAccess('x.test', { allowPrivate: true, base: b });
    assert.equal(a.robots, 'none'); assert.ok(a.agents.every(x => x.status === 'allowed'));
    assert.equal((await monitor.checkAiAccess('x.test', { base: b })).robots, 'error');   // private address refused

    const { runAiAccess } = require('../server');
    assert.equal((await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'ai-three.com' } })).status, 201);
    robots = 'User-agent: *\nDisallow: /\n';
    await runAiAccess('ai-three.com', { allowPrivate: true, base: b });
    const { access } = (await req('/api/stats?site=ai-three.com', { cookie: alice })).data.ai;
    assert.ok(access.checked_at > 0);
    assert.ok(access.agents.every(x => x.status === 'blocked'));
    assert.equal((await req('/api/ai-access', { method: 'POST', cookie: await carolCookie(), body: { site: 'ai-three.com' } })).status, 404);
    await req('/api/sites?domain=ai-three.com', { method: 'DELETE', cookie: alice });
  } finally { site.close(); }
});

test('real-user speed: Core Web Vitals at the 75th percentile', async () => {
  assert.equal((await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'fast.com' } })).status, 201);
  const vital = (path, v, ua = UA) => fetch(base + '/e', { method: 'POST', headers: { 'User-Agent': ua, 'Content-Type': 'text/plain' },
    body: JSON.stringify({ n: '$vitals', u: `https://fast.com${path}`, d: 'fast.com', v }) }).then(x => x.status);
  for (const lcp of [1000, 1200, 1400, 5000]) assert.equal(await vital('/', { lcp, cls: 0.01, inp: 80, fcp: 600, ttfb: 200 }), 202);
  await vital('/slow', { lcp: 6000, cls: 0.3, inp: 700 });
  await vital('/bad', { lcp: -5, cls: 'x', inp: 1e9 });                                  // nonsense is dropped
  await vital('/', { lcp: 9000 }, 'GPTBot/1.2');                                         // bots are not measured
  const { speed, visitors, goals } = (await req('/api/stats?site=fast.com', { cookie: alice })).data;
  assert.equal(speed.n, 5);
  assert.equal(speed.lcp.p75, 5000);
  assert.equal(speed.lcp.rating, 'poor');
  assert.deepEqual(speed.lcp.dist, { good: 60, ni: 0, poor: 40 });
  assert.equal(speed.cls.p75, 0.01); assert.equal(speed.cls.rating, 'good');
  assert.equal(speed.passes, false);
  assert.equal(speed.pages[0].label, '/slow');
  assert.equal(speed.devices[0].label, 'Desktop');
  assert.equal(visitors, 0);                                                             // not visits
  assert.equal(goals.length, 0);                                                         // not events
  await req('/api/sites?domain=fast.com', { method: 'DELETE', cookie: alice });
});

test('rage and dead clicks: stored apart, counted per spot', async () => {
  assert.equal((await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'rage.com' } })).status, 201);
  const click = (n, c, ua = UA) => fetch(base + '/e', { method: 'POST', headers: { 'User-Agent': ua, 'Content-Type': 'text/plain' },
    body: JSON.stringify({ n, u: 'https://rage.com/pricing', d: 'rage.com', c }) }).then(x => x.status);
  await event('rage.com', 'pageview', { path: '/pricing' });
  await event('rage.com', 'pageview', { path: '/pricing', ua: UA + ' b' });
  assert.equal(await click('$rage', { s: 'button.buy', t: 'Buy now' }), 202);
  assert.equal(await click('$rage', { s: 'button.buy', t: 'Buy now' }, UA + ' b'), 202);
  assert.equal(await click('$dead', { s: 'div.card > img', t: '' }), 202);
  const { frustration: f, goals } = (await req('/api/stats?site=rage.com', { cookie: alice })).data;
  assert.deepEqual(f.rage, { clicks: 2, visitors: 2 });
  assert.deepEqual(f.dead, { clicks: 1, visitors: 1 });
  assert.equal(f.visitors, 2); assert.equal(f.share, 100);
  assert.equal(f.spots[0].selector, 'button.buy'); assert.equal(f.spots[0].label, 'Buy now'); assert.equal(f.spots[0].visitors, 2);
  assert.deepEqual(f.pages, [{ label: '/pricing', rage: 2, dead: 1, visitors: 2 }]);
  assert.equal(goals.length, 0);
  const js = await (await fetch(base + '/js/s.js')).text();
  assert.match(js, /\$rage/); assert.match(js, /\$dead/); assert.match(js, /\$vitals/);
  await req('/api/sites?domain=rage.com', { method: 'DELETE', cookie: alice });
});

test('short links and QR codes: own pages only, scans counted, UTM tags added', async () => {
  assert.equal((await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'shop.in' } })).status, 201);
  const make = body => req('/api/links', { method: 'POST', cookie: alice, body: { site: 'shop.in', ...body } });
  assert.equal((await make({ name: 'x', url: 'https://evil.com/' })).status, 400);       // not an open redirect
  assert.equal((await make({ name: '', url: 'https://shop.in/' })).status, 400);
  assert.equal((await req('/api/links', { method: 'POST', cookie: await carolCookie(), body: { site: 'shop.in', name: 'x' } })).status, 404);
  const r = await make({ name: 'Diwali Poster', url: 'https://www.shop.in/sale', use: 'qr' });
  assert.equal(r.status, 201);
  const link = r.data.links[0];
  assert.match(link.code, /^[A-Za-z0-9]{6}$/);
  assert.equal(link.url, 'https://www.shop.in/sale?utm_source=qr&utm_medium=print&utm_campaign=diwali-poster');
  const go = await fetch(base + '/go/' + link.code, { redirect: 'manual', headers: { 'User-Agent': UA } });
  assert.equal(go.status, 302); assert.equal(go.headers.get('location'), link.url);
  await fetch(base + '/go/' + link.code, { redirect: 'manual', headers: { 'User-Agent': 'Googlebot/2.1' } });   // not a scan
  assert.equal((await fetch(base + '/go/zzzzzz', { redirect: 'manual' })).status, 404);
  await event('shop.in', 'pageview', { path: '/sale?utm_source=qr&utm_medium=print&utm_campaign=diwali-poster' });
  await event('shop.in', 'Signup', { path: '/sale' });
  const list = (await req('/api/links?site=shop.in', { cookie: alice })).data.links;
  assert.equal(list[0].scans, 1); assert.equal(list[0].scans_week, 1);
  assert.equal(list[0].visitors, 1); assert.equal(list[0].converted, 1);
  assert.equal((await req('/api/links?id=' + link.id, { method: 'DELETE', cookie: await carolCookie() })).status, 404);
  assert.equal((await req('/api/links?id=' + link.id, { method: 'DELETE', cookie: alice })).data.links.length, 0);
  assert.equal((await fetch(base + '/go/' + link.code, { redirect: 'manual' })).status, 404);

  const { qrMatrix, qrSvg } = require('../public/qr.js');
  const m = qrMatrix('https://stats.example.com/go/' + link.code);
  assert.equal(m.length, 29);                                   // version 3
  assert.ok(m[0][0] && m[0][6] && !m[1][1] && m[2][2]);         // finder pattern corner
  assert.match(qrSvg('hi'), /^<svg[^>]+viewBox="0 0 29 29"/);
  await req('/api/sites?domain=shop.in', { method: 'DELETE', cookie: alice });
});

test('site health: explains what is wrong', async () => {
  const monitor = require('../monitor');
  const http = require('node:http');
  let mode = 'ok';
  const site = http.createServer((q, r) => {
    if (mode === 'ok') return r.end('<!doctype html><html><head><script defer src="https://x.test/js/s.js"></script></head></html>');
    if (mode === 'own') return r.end('<!doctype html><html><head><script defer src="/js/naDtG_ezhqdNPpfK.js"></script></head></html>');
    if (mode === 'notrack') return r.end('<!doctype html><html><head></head></html>');
    if (mode === 'loop') { r.writeHead(302, { Location: '/again' }); return r.end(); }
    r.writeHead(503); r.end('down');
  });
  await new Promise(r => site.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${site.address().port}/`;
  const check = () => monitor.checkSite('x.test', { allowPrivate: true, url });
  try {
    let c = await check();
    assert.equal(c.ok, true); assert.equal(c.status, 200); assert.deepEqual(c.warnings, []);
    mode = 'own'; c = await check();   // the site's own tracking file counts as the tracking code
    assert.deepEqual(c.warnings, []);
    mode = 'notrack'; c = await check();
    assert.equal(c.ok, true); assert.equal(c.warnings[0].reason, 'no_tracking');
    mode = '503'; c = await check();
    assert.equal(c.ok, false); assert.equal(c.reason, 'http'); assert.equal(c.title, 'Server error 503');
    mode = 'loop'; c = await check();
    assert.equal(c.reason, 'redirect');
    // Without allowPrivate a domain may never lead this server to a private address.
    c = await monitor.checkSite('x.test', { url });
    assert.equal(c.ok, false); assert.equal(c.title, 'Domain points to a private address');

    // Down only after two failed checks; the owner hears it once, and again when it is back.
    const { db, healthInfo } = require('../server');
    assert.equal((await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'health.com' } })).status, 201);
    const sent = [];
    const orig = mailer.send; mailer.send = async m => { sent.push(m); return 'log'; };
    try {
      const t0 = Date.now(), opts = n => ({ now: t0 + n * 300_000, checkOpts: { allowPrivate: true, url } });
      mode = 'ok';  assert.equal((await runHealth('health.com', opts(0))).status, 'up');
      mode = '503'; assert.equal((await runHealth('health.com', opts(1))).status, 'up');     // one blip
      assert.equal(sent.length, 0);
      const down = await runHealth('health.com', opts(2));
      assert.equal(down.status, 'down');
      assert.equal(sent.length, 1);
      assert.match(sent[0].subject, /health\.com is down: Server error 503/);
      assert.equal((await runHealth('health.com', opts(3))).status, 'down');
      assert.equal(sent.length, 1);                                                          // no repeat
      mode = 'ok'; const up = await runHealth('health.com', opts(4));
      assert.equal(up.status, 'up');
      assert.equal(sent.length, 2);
      assert.match(sent[1].subject, /back up/);
      assert.match(sent[1].text, /down for about 10 minutes/);
      assert.equal(up.incidents.length, 1);
      assert.equal(up.incidents[0].title, 'Server error 503');
      assert.equal(up.incidents[0].ended - up.incidents[0].started, 600_000);
      const api = await req('/api/health?site=health.com', { cookie: alice });
      assert.equal(api.data.status, 'up');
      assert.equal((await req('/api/health?site=health.com', { cookie: await carolCookie() })).status, 404);
    } finally { mailer.send = orig; }
    await req('/api/sites?domain=health.com', { method: 'DELETE', cookie: alice });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM incidents WHERE domain = 'health.com'").get().n, 0);
  } finally { site.close(); }

  // A stopped server, a missing domain, SSL problems.
  const closed = http.createServer(); await new Promise(r => closed.listen(0, '127.0.0.1', r));
  const port = closed.address().port; closed.close();
  assert.equal((await monitor.checkSite('x.test', { allowPrivate: true, url: `http://127.0.0.1:${port}/` })).reason, 'refused');
  assert.equal((await monitor.checkSite('no-such-host.invalid')).reason, 'dns');
  assert.equal(monitor.explainError({ code: 'CERT_HAS_EXPIRED' }, 'a.com').title, 'SSL certificate has expired');
  assert.equal(monitor.explainError({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }, 'a.com').reason, 'ssl');
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '172.20.0.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1']) {
    assert.equal(monitor.isPrivate(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '164.92.86.35', '2606:4700::1111']) assert.equal(monitor.isPrivate(ip), false, ip);
});

let carol;
const carolCookie = async () => carol || (carol = (await req('/api/signup', { method: 'POST',
  body: { email: 'carol@example.com', password: 'carol-password' } })).cookie);

test('share links: read-only, owner only, can be turned off', async () => {
  assert.equal((await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'shared.com' } })).status, 201);
  await event('shared.com');
  assert.deepEqual((await req('/api/share?site=shared.com', { cookie: alice })).data, { token: null, url: null });
  const on = await req('/api/share', { method: 'POST', cookie: alice, origin: base, body: { site: 'shared.com' } });
  assert.equal(on.status, 200);
  const token = on.data.token;
  assert.match(token, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(on.data.url, `https://stats.example.com/share/${token}`);
  // Another user can't share or read someone else's site.
  assert.equal((await req('/api/share', { method: 'POST', cookie: await carolCookie(), origin: base, body: { site: 'shared.com' } })).status, 404);

  const page = await fetch(base + '/share/' + token);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
  const html = await page.text();
  assert.match(html, new RegExp(`data-share="${token}" data-site="shared.com"`));
  assert.doesNotMatch(html, /account\.js/);
  const pub = await (await fetch(base + `/api/public/${token}/stats`)).json();
  assert.equal(pub.visitors, 1);
  assert.equal((await fetch(base + `/api/public/${token}/live`)).status, 200);
  assert.deepEqual(await (await fetch(base + `/api/public/${token}/funnels`)).json(), []);
  assert.equal((await fetch(base + `/api/public/${token}/stats`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(base + '/share/' + 'x'.repeat(32))).status, 404);
  assert.equal((await fetch(base + `/api/public/${'x'.repeat(32)}/stats`)).status, 404);

  // A new link replaces the old one; turning it off ends access.
  const again = await req('/api/share', { method: 'POST', cookie: alice, origin: base, body: { site: 'shared.com' } });
  assert.notEqual(again.data.token, token);
  assert.equal((await fetch(base + '/share/' + token)).status, 404);
  assert.equal((await req('/api/share?site=shared.com', { method: 'DELETE', cookie: alice, origin: base })).data.url, null);
  assert.equal((await fetch(base + '/share/' + again.data.token)).status, 404);
  await req('/api/sites?domain=shared.com', { method: 'DELETE', cookie: alice });
});

test('traffic alerts: settings, sending, once an hour', async () => {
  assert.equal((await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'busy.com' } })).status, 201);
  const off = await req('/api/alerts?site=busy.com', { cookie: alice });
  assert.equal(off.data.on, false);
  assert.equal(off.data.telegram_ready, false);       // no bot token in tests
  const put = body => req('/api/alerts', { method: 'PUT', cookie: alice, origin: base, body: { site: 'busy.com', ...body } });
  assert.equal((await put({ on: true, threshold: 0, email: true })).status, 400);
  assert.equal((await put({ on: true, threshold: 2, email: false, telegram: false })).status, 400);
  assert.equal((await req('/api/alerts', { method: 'PUT', cookie: await carolCookie(), origin: base, body: { site: 'busy.com', on: true, threshold: 2, email: true } })).status, 404);
  const saved = await put({ on: true, threshold: 2, email: true });
  assert.equal(saved.status, 200);
  assert.deepEqual([saved.data.on, saved.data.threshold, saved.data.email], [true, 2, true]);

  const sent = [];
  const orig = mailer.send;
  mailer.send = async m => { sent.push(m); return 'log'; };
  try {
    await event('busy.com', 'pageview', { path: '/sale' });
    await checkAlerts();
    assert.equal(sent.length, 0);                       // 1 online, alert is at 2
    await event('busy.com', 'pageview', { path: '/sale', ua: UA + ' second' });
    await checkAlerts();
    assert.equal(sent.length, 1);
    assert.match(sent[0].subject, /2 people on busy\.com/);
    assert.match(sent[0].text, /Most of them are on \/sale \(2\)/);
    assert.match(sent[0].text, /https:\/\/stats\.example\.com\/\?site=busy\.com/);
    await checkAlerts();
    assert.equal(sent.length, 1);                       // cooldown: one per hour
    await checkAlerts(Date.now() + 61 * 60_000);        // an hour later the crowd is gone
    assert.equal(sent.length, 1);
  } finally { mailer.send = orig; }
  assert.equal((await put({ on: false })).data.on, false);
  await req('/api/sites?domain=busy.com', { method: 'DELETE', cookie: alice });
});

test('telegram: /start with a code links the account, /stop unlinks', async () => {
  const { db } = require('../server');
  const id = db.prepare("SELECT id FROM users WHERE email = 'alice@example.com'").get().id;
  db.prepare('UPDATE users SET telegram_code = ? WHERE id = ?').run('abcdefghijklmnop', id);
  await onTelegramMessage({ chatId: '555', text: '/start abcdefghijklmnop' });
  assert.deepEqual({ ...db.prepare('SELECT telegram_chat, telegram_code FROM users WHERE id = ?').get(id) },
    { telegram_chat: '555', telegram_code: null });
  assert.equal((await req('/api/alerts?site=alice-shop.com', { cookie: alice })).data.telegram_linked, true);
  await onTelegramMessage({ chatId: '555', text: '/stop' });
  assert.equal(db.prepare('SELECT telegram_chat FROM users WHERE id = ?').get(id).telegram_chat, null);
});

test('breakdowns, entry/exit pages, filters and comparison', async () => {
  await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'flow.com' } });
  const v1 = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1';
  const v2 = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36';
  // Visitor 1: from Google, lands on /, goes to /pricing, signs up.
  await event('flow.com', 'pageview', { path: '/', r: 'https://www.google.co.in/', ua: v1 });
  await event('flow.com', 'pageview', { path: '/pricing', r: 'https://flow.com/', ua: v1 });
  await event('flow.com', 'Signup', { path: '/pricing', ua: v1 });
  // Visitor 2: campaign link, single page (bounce).
  await event('flow.com', 'pageview', { path: '/blog?utm_source=newsletter&utm_medium=email&utm_campaign=dec', ua: v2 });

  const q = '/api/stats?site=flow.com&tzo=330';
  const s = (await req(q, { cookie: alice })).data;
  assert.equal(s.visitors, 2);
  assert.equal(s.visits, 2);
  assert.equal(s.pageviews, 3);
  assert.equal(s.views_per_visit, 1.5);
  assert.equal(s.bounce_rate, 50);
  assert.equal(s.changes.visitors, null);   // nothing in the previous period
  assert.equal(s.series.length, 7);
  assert.deepEqual(s.channels.map(r => r.label).sort(), ['Email', 'Organic Search']);
  assert.deepEqual(s.sources.map(r => r.label).sort(), ['Google', 'newsletter']);
  assert.deepEqual(s.campaigns, [{ label: 'dec', visitors: 1 }]);
  assert.deepEqual(s.sources.find(r => r.label === 'Google'), { label: 'Google', visitors: 1 });
  assert.deepEqual(s.entry_pages.map(r => r.label).sort(), ['/', '/blog']);
  assert.deepEqual(s.exit_pages.map(r => r.label).sort(), ['/blog', '/pricing']);
  assert.deepEqual(s.devices.map(r => r.label).sort(), ['Desktop', 'Mobile']);
  assert.equal(s.goals[0].cr, 50);

  // Filter by page keeps the whole visit of whoever saw that page.
  const f = (await req(q + '&filters=' + encodeURIComponent(JSON.stringify({ page: '/pricing' })), { cookie: alice })).data;
  assert.equal(f.visitors, 1);
  assert.equal(f.pageviews, 2);
  assert.deepEqual(f.sources, [{ label: 'Google', visitors: 1 }]);
  assert.deepEqual(f.filters, { page: '/pricing' });

  // A single day is shown by the hour.
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  const d = (await req(`${q}&from=${today}&to=${today}`, { cookie: alice })).data;
  assert.equal(d.bucket, 'hour');
  const hour = new Date(Date.now() + 330 * 60_000).getUTCHours();
  assert.equal(d.series.length, hour + 1);   // up to the current hour, not the future
  const empty = d.series.find(p => !p.visits);
  if (empty) assert.equal(empty.bounce_rate, null);
  assert.equal(d.series.reduce((n, p) => n + p.pageviews, 0), 3);

  // Bad filter keys are ignored, not passed to SQL.
  const bad = (await req(q + '&filters=' + encodeURIComponent(JSON.stringify({ 'name; DROP TABLE events': 'x' })), { cookie: alice }));
  assert.equal(bad.status, 200);
  assert.equal(bad.data.visitors, 2);
});

test('stores region and city and shows them by country', async () => {
  const geoip = require('../geoip');
  const real = geoip.lookup;
  geoip.lookup = () => ({ country: 'IN', region: 'Karnataka', city: 'Mangaluru' });
  try {
    await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'geo.com' } });
    assert.equal((await event('geo.com')).status, 202);
  } finally { geoip.lookup = real; }
  assert.equal((await event('geo.com', 'pageview', { ua: 'Mozilla/5.0 (X11; Linux x86_64) Firefox/120.0' })).status, 202);
  const s = (await req('/api/stats?site=geo.com', { cookie: alice })).data;
  assert.deepEqual(s.regions, [{ label: 'Karnataka', country: 'IN', visitors: 1 }]);
  assert.deepEqual(s.cities, [{ label: 'Mangaluru', country: 'IN', visitors: 1 }]);
  assert.deepEqual(s.map.map(r => r.label).sort(), ['IN', 'Unknown']);
  const f = (await req('/api/stats?site=geo.com&filters=' + encodeURIComponent(JSON.stringify({ city: 'Mangaluru' })), { cookie: alice })).data;
  assert.equal(f.visitors, 1);
  await req('/api/sites?domain=geo.com', { method: 'DELETE', cookie: alice });
});

test('custom properties: breakdown and filter', async () => {
  await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'props.com' } });
  const a = 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36';
  const b = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Firefox/120.0';
  await event('props.com', 'pageview', { ua: a });
  await event('props.com', 'Signup', { ua: a, p: { plan: 'Pro', seats: 3, nested: { x: 1 }, 'bad"key': 'x' } });
  await event('props.com', 'pageview', { ua: b });
  await event('props.com', 'Signup', { ua: b, p: { plan: 'Free' } });

  const s = (await req('/api/stats?site=props.com', { cookie: alice })).data;
  assert.deepEqual(s.prop_keys, ['plan', 'seats']);
  assert.equal(s.prop, 'plan');
  assert.deepEqual(s.props.map(r => r.label).sort(), ['Free', 'Pro']);
  const seats = (await req('/api/stats?site=props.com&prop=seats', { cookie: alice })).data;
  assert.deepEqual(seats.props, [{ label: '3', visitors: 1, events: 1 }]);

  const f = (await req('/api/stats?site=props.com&filters=' + encodeURIComponent(JSON.stringify({ 'prop:plan': 'Pro' })), { cookie: alice })).data;
  assert.equal(f.visitors, 1);
  assert.equal(f.pageviews, 1);
  const bad = (await req('/api/stats?site=props.com&filters=' + encodeURIComponent(JSON.stringify({ 'prop:x") = 1 OR (1': '1' })), { cookie: alice })).data;
  assert.equal(bad.visitors, 2);
});

test('funnels: create, compute in order, delete', async () => {
  await req('/api/sites', { method: 'POST', cookie: alice, body: { domain: 'funnel.com' } });
  const other = (await req('/api/signup', { method: 'POST', body: { email: 'mallory@example.com', password: 'mallory-pass' } })).cookie;
  const ua = n => `Mozilla/5.0 (Windows NT 10.0) Chrome/12${n}.0 Safari/537.36`;
  // v0: / -> /pricing -> Signup  (completes)
  await event('funnel.com', 'pageview', { path: '/', ua: ua(0) });
  await event('funnel.com', 'pageview', { path: '/pricing', ua: ua(0) });
  await event('funnel.com', 'Signup', { path: '/pricing', ua: ua(0) });
  // v1: / -> /blog/post (drops after step 1)
  await event('funnel.com', 'pageview', { path: '/', ua: ua(1) });
  await event('funnel.com', 'pageview', { path: '/blog/post', ua: ua(1) });
  // v2: /pricing before / (wrong order: only step 1 counts)
  await event('funnel.com', 'pageview', { path: '/pricing', ua: ua(2) });
  await event('funnel.com', 'pageview', { path: '/', ua: ua(2) });

  const bad = await req('/api/funnels', { method: 'POST', cookie: alice, body: { site: 'funnel.com', name: 'x', steps: [{ type: 'page', value: '/' }] } });
  assert.equal(bad.status, 400);
  assert.equal((await req('/api/funnels', { method: 'POST', cookie: other, body: { site: 'funnel.com', name: 'x', steps: [] } })).status, 404);

  const made = await req('/api/funnels', { method: 'POST', cookie: alice, body: { site: 'funnel.com', name: 'Signup flow',
    steps: [{ type: 'page', value: '/' }, { type: 'page', value: '/pricing' }, { type: 'goal', value: 'Signup' }] } });
  assert.equal(made.status, 201);
  const blog = await req('/api/funnels', { method: 'POST', cookie: alice, body: { site: 'funnel.com', name: 'Blog',
    steps: [{ type: 'page', value: '/' }, { type: 'page', value: '/blog/*' }] } });

  const list = (await req('/api/funnels?site=funnel.com', { cookie: alice })).data;
  assert.deepEqual(list.map(f => f.name), ['Blog', 'Signup flow']);
  assert.equal((await req('/api/funnels?site=funnel.com', { cookie: other })).status, 404);

  const s = (await req(`/api/stats?site=funnel.com&funnel=${made.data.id}`, { cookie: alice })).data;
  assert.equal(s.funnel.name, 'Signup flow');
  assert.deepEqual(s.funnel.steps.map(x => x.visitors), [3, 1, 1]);
  const s2 = (await req(`/api/stats?site=funnel.com&funnel=${blog.data.id}`, { cookie: alice })).data;
  assert.deepEqual(s2.funnel.steps.map(x => x.visitors), [3, 1]);
  // Another user's funnel id gives nothing.
  assert.equal((await req(`/api/stats?site=funnel.com&funnel=999`, { cookie: alice })).data.funnel, null);

  assert.equal((await req(`/api/funnels?id=${made.data.id}`, { method: 'DELETE', cookie: other })).status, 404);
  assert.equal((await req(`/api/funnels?id=${made.data.id}`, { method: 'DELETE', cookie: alice })).status, 200);
  assert.deepEqual((await req('/api/funnels?site=funnel.com', { cookie: alice })).data.map(f => f.name), ['Blog']);
  await req('/api/sites?domain=funnel.com', { method: 'DELETE', cookie: alice });
  await req('/api/sites?domain=props.com', { method: 'DELETE', cookie: alice });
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
  assert.ok((await req('/api/sites', { cookie: alice })).data.includes('alice-shop.com'));
});

test('cross-site requests are rejected', async () => {
  const r = await req('/api/sites', { method: 'POST', cookie: alice, origin: 'https://evil.example', body: { domain: 'x.com' } });
  assert.equal(r.status, 403);
});

test('deleting a site removes its data and stops tracking', async () => {
  assert.equal((await req('/api/sites?domain=alice-shop.com', { method: 'DELETE', cookie: alice })).status, 200);
  assert.deepEqual((await req('/api/sites', { cookie: alice })).data, ['flow.com']);
  assert.equal((await event('alice-shop.com')).status, 403);
});

test('account: trial, name, password change, delete', async () => {
  const su = await req('/api/signup', { method: 'POST', body: { email: 'bob@example.com', password: 'bob-password', name: 'Bob Builder' } });
  const bob = su.cookie;
  const me = (await req('/api/me', { cookie: bob })).data;
  assert.equal(me.name, 'Bob Builder');
  assert.equal(me.plan, 'trial');
  assert.equal(me.trial_days_left, 14);
  assert.equal(me.pass, undefined);
  assert.equal((await req('/api/me', { cookie: owner })).data.plan, 'owner');

  const upd = await req('/api/me', { method: 'PATCH', cookie: bob, body: { name: '  Bobby  ' } });
  assert.equal(upd.data.name, 'Bobby');

  // Theme: saved per account, keeps the name, forces data-theme on pages, cookie for the login page.
  assert.equal(me.theme, 'system');
  const dark = await req('/api/me', { method: 'PATCH', cookie: bob, body: { theme: 'dark' } });
  assert.equal(dark.data.theme, 'dark');
  assert.equal(dark.data.name, 'Bobby');
  assert.equal(dark.cookie, 'theme=dark');
  assert.match((await req('/', { cookie: bob })).data, /<html lang="en" data-theme="dark">/);
  assert.match((await req('/', { cookie: bob })).data, /id="kpis"/);          // logged in: dashboard, not landing
  assert.match((await req('/home', { cookie: bob })).data, /Know your visitors/);
  assert.match((await req('/login', { cookie: 'theme=dark' })).data, /data-theme="dark"/);
  assert.doesNotMatch((await req('/login', { cookie: 'theme=evil"><x' })).data, /data-theme/);
  assert.equal((await req('/api/me', { method: 'PATCH', cookie: bob, body: { theme: 'pink' } })).status, 400);
  await req('/api/me', { method: 'PATCH', cookie: bob, body: { theme: 'system' } });
  assert.doesNotMatch((await req('/settings', { cookie: bob })).data, /data-theme/);

  const second = (await req('/api/login', { method: 'POST', body: { email: 'bob@example.com', password: 'bob-password' } })).cookie;
  assert.equal((await req('/api/password', { method: 'POST', cookie: bob, body: { current: 'wrong-one', password: 'new-password' } })).status, 400);
  assert.equal((await req('/api/password', { method: 'POST', cookie: bob, body: { current: 'bob-password', password: 'short' } })).status, 400);
  assert.equal((await req('/api/password', { method: 'POST', cookie: bob, body: { current: 'bob-password', password: 'new-password' } })).status, 200);
  assert.equal((await req('/api/me', { cookie: bob })).status, 200);       // this device stays logged in
  assert.equal((await req('/api/me', { cookie: second })).status, 401);    // others are logged out
  assert.equal((await req('/api/login', { method: 'POST', body: { email: 'bob@example.com', password: 'bob-password' } })).status, 401);

  await req('/api/sites', { method: 'POST', cookie: bob, body: { domain: 'bob.com' } });
  await event('bob.com');
  assert.equal((await req('/api/me', { method: 'DELETE', cookie: bob, body: { password: 'bob-password' } })).status, 400);
  assert.equal((await req('/api/me', { method: 'DELETE', cookie: bob, body: { password: 'new-password' } })).status, 200);
  assert.equal((await req('/api/me', { cookie: bob })).status, 401);
  assert.equal((await event('bob.com')).status, 403);
  const again = await req('/api/signup', { method: 'POST', body: { email: 'bob@example.com', password: 'bob-password' } });
  assert.equal(again.status, 201);
  assert.deepEqual((await req('/api/sites', { cookie: again.cookie })).data, []);
});

test('settings page needs a login', async () => {
  assert.equal((await req('/settings')).location, '/login');
  assert.equal((await req('/settings', { cookie: owner })).status, 200);
});

test('logout ends the session', async () => {
  assert.equal((await req('/api/logout', { method: 'POST', cookie: alice })).status, 200);
  assert.equal((await req('/api/me', { cookie: alice })).status, 401);
});

test('password reset by email', async () => {
  resetRateLimits();
  const sent = [];
  const realSend = mailer.send;
  mailer.send = async m => { sent.push(m); return 'test'; };
  try {
    await req('/api/signup', { method: 'POST', body: { email: 'rita@example.com', password: 'rita-password' } });
    const rita = (await req('/api/login', { method: 'POST', body: { email: 'rita@example.com', password: 'rita-password' } })).cookie;

    // Same answer for unknown emails, and no email goes out.
    assert.equal((await req('/api/forgot', { method: 'POST', body: { email: 'nobody@example.com' } })).status, 200);
    assert.equal(sent.length, 0);
    assert.equal((await req('/api/forgot', { method: 'POST', body: { email: 'not-an-email' } })).status, 400);

    assert.equal((await req('/api/forgot', { method: 'POST', body: { email: ' Rita@Example.com ' } })).status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'rita@example.com');
    const link = sent[0].text.match(/https:\/\/stats\.example\.com\/reset\?token=([\w-]+)/);
    assert.ok(link, 'email links to BASE_URL, never the Host header');
    const token = link[1];

    // A second request within a minute sends nothing more.
    await req('/api/forgot', { method: 'POST', body: { email: 'rita@example.com' } });
    assert.equal(sent.length, 1);

    assert.equal((await req('/api/reset', { method: 'POST', body: { token: 'made-up', password: 'brand-new-pass' } })).status, 400);
    assert.equal((await req('/api/reset', { method: 'POST', body: { token, password: 'short' } })).status, 400);
    const ok = await req('/api/reset', { method: 'POST', body: { token, password: 'brand-new-pass' } });
    assert.equal(ok.status, 200);
    assert.match(ok.cookie, /^sid=/);
    assert.equal((await req('/api/me', { cookie: ok.cookie })).status, 200);   // logged in right away
    assert.equal((await req('/api/me', { cookie: rita })).status, 401);        // other devices logged out
    assert.equal((await req('/api/reset', { method: 'POST', body: { token, password: 'again-new-pass' } })).status, 400); // one use
    assert.equal((await req('/api/login', { method: 'POST', body: { email: 'rita@example.com', password: 'rita-password' } })).status, 401);
    assert.equal((await req('/api/login', { method: 'POST', body: { email: 'rita@example.com', password: 'brand-new-pass' } })).status, 200);

    const page = await fetch(base + '/reset?token=x', { headers: { 'User-Agent': UA } });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
    assert.equal((await req('/forgot')).status, 200);
  } finally {
    mailer.send = realSend;
  }
});

test('setup wizard: install check and the one-step-left reminder', async () => {
  const http = require('node:http');
  const monitor = require('../monitor');
  const { installCheck, checkSetupReminders, db } = require('../server');
  resetRateLimits();
  const dana = (await req('/api/signup', { method: 'POST', body: { email: 'dana@example.com', password: 'dana-password' } })).cookie;
  let html = '';
  const site = http.createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end(html); });
  await new Promise(r => site.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${site.address().port}/`;
  const check = () => monitor.checkInstall('setup.com', { allowPrivate: true, url });
  try {
    html = '<!doctype html><head><link href="/wp-content/x.css"><script defer data-domain="www.setup.com" src="https://stats.example.com/js/s.js"></script></head>';
    let r = await check();
    assert.equal(r.code, 'found'); assert.equal(r.platform, 'wordpress');
    html = '<html><head><script defer data-domain="other.com" src="https://stats.example.com/js/s.js"></script><script src="https://cdn.shopify.com/a.js"></script>';
    r = await check(); assert.equal(r.code, 'mismatch'); assert.equal(r.found_domain, 'other.com'); assert.equal(r.platform, 'shopify');
    html = '<html><body><p>&lt;script defer data-domain="setup.com" src="https://stats.example.com/js/s.js"&gt;&lt;/script&gt;</p>';
    assert.equal((await check()).code, 'escaped');
    html = '<html><head><script src="/script.js"></script><!-- LiteSpeed Cache --></head>';   // someone else's /script.js
    r = await check(); assert.equal(r.code, 'missing'); assert.deepEqual(r.hints, ['cache']);
    assert.equal((await monitor.checkInstall('setup.com', { url })).reach.ok, false);       // private address refused

    assert.equal((await req('/api/sites', { method: 'POST', cookie: dana, body: { domain: 'setup.com' } })).status, 201);
    const quick = () => req('/api/install-check', { method: 'POST', cookie: dana, body: { site: 'setup.com', quick: true } });
    assert.deepEqual((await quick()).data, { visits: 0, first_at: null, last_at: null, connected: false });
    assert.equal((await req('/api/stats?site=setup.com', { cookie: dana })).data.installed, false);
    const full = await installCheck('setup.com', { checkOpts: { allowPrivate: true, url } });
    assert.equal(full.code, 'missing'); assert.match(full.hints[0], /cache/i);
    assert.equal((await req('/api/install-check', { method: 'POST', cookie: await carolCookie(), body: { site: 'setup.com' } })).status, 404);

    // A day later with no visit: one reminder, never twice.
    db.prepare('UPDATE sites SET created_at = ? WHERE domain = ?').run(Date.now() - 2 * 864e5, 'setup.com');
    const sent = [];
    const orig = mailer.send; mailer.send = async m => { sent.push(m); return 'log'; };
    try {
      assert.ok((await checkSetupReminders()).includes('setup.com'));
      assert.ok(!(await checkSetupReminders()).includes('setup.com'));
      const mine = sent.filter(m => /setup\.com/.test(m.subject));
      assert.equal(mine.length, 1); assert.match(mine[0].subject, /One step left/); assert.match(mine[0].text, /setup=1/);
    } finally { mailer.send = orig; }

    await event('setup.com');
    const after = (await quick()).data;
    assert.equal(after.connected, true); assert.equal(after.visits, 1);
    assert.equal((await req('/api/stats?site=setup.com', { cookie: dana })).data.installed, true);
    await req('/api/sites?domain=setup.com', { method: 'DELETE', cookie: dana });
  } finally { site.close(); }
});

test('plans: trial, limits, locked dashboard, admin, reminders', async () => {
  resetRateLimits();
  const { db, planOf, checkPlanReminders } = require('../server');
  const signup = async email => (await req('/api/signup', { method: 'POST', body: { email, password: 'plan-password-1' } })).cookie;
  const erin = await signup('erin@example.com');
  const erinId = db.prepare("SELECT id FROM users WHERE email = 'erin@example.com'").get().id;
  let me = (await req('/api/me', { cookie: erin })).data;
  assert.equal(me.plan, 'trial'); assert.equal(me.active, true); assert.equal(me.usage.limit, 1_000_000);
  assert.deepEqual(me.plans.map(p => [p.key, p.pageviews, p.sites, p.inr[0], p.usd[0]]),
    [['pro_10k', 10_000, null, 499, 9], ['pro_25k', 25_000, null, 799, 14], ['pro_50k', 50_000, null, 1099, 19], ['pro_100k', 100_000, null, 1499, 25],
      ['pro_250k', 250_000, null, 1999, 34], ['pro_500k', 500_000, null, 2999, 49], ['pro_1m', 1_000_000, null, 4199, 69], ['pro_2m', 2_000_000, null, 5999, 99]]);
  assert.ok(me.plans.every(p => p.name.startsWith('Pro ') && p.inr[1] === p.inr[0] * 10 && p.usd[1] === p.usd[0] * 10));
  assert.equal(me.is_admin, false);
  assert.equal((await req('/api/admin/users', { cookie: erin })).status, 404);

  // Trial over: dashboard locked, nothing recorded.
  assert.equal((await req('/api/sites', { method: 'POST', cookie: erin, body: { domain: 'erin.com' } })).status, 201);
  db.prepare('UPDATE users SET created_at = ? WHERE id = ?').run(Date.now() - 40 * 864e5, erinId);
  const stats = await req('/api/stats?site=erin.com', { cookie: erin });
  assert.equal(stats.status, 402); assert.equal(stats.data.locked, 'trial_ended');
  await new Promise(r => setTimeout(r, 1));
  assert.equal(planOf(db.prepare('SELECT * FROM users WHERE id = ?').get(erinId)).active, false);

  // The admin gives a plan: unlocked at once.
  const ownerCookie = (await req('/api/login', { method: 'POST', body: { email: 'owner@example.com', password: 'owner-password' } })).cookie
    || (await req('/api/signup', { method: 'POST', body: { email: 'owner@example.com', password: 'owner-password' } })).cookie;
  const list = await req('/api/admin/users', { cookie: ownerCookie });
  assert.equal(list.status, 200);
  assert.equal(list.data.users.find(u => u.email === 'erin@example.com').plan, 'trial_ended');
  assert.equal((await req('/api/admin/plan', { method: 'POST', cookie: ownerCookie, body: { id: erinId, plan: 'gold' } })).status, 400);
  const set = await req('/api/admin/plan', { method: 'POST', cookie: ownerCookie, body: { id: erinId, plan: 'pro_10k', period: 'monthly' } });
  assert.equal(set.data.users.find(u => u.email === 'erin@example.com').plan, 'pro_10k');
  me = (await req('/api/me', { cookie: erin })).data;
  assert.equal(me.plan, 'pro_10k'); assert.equal(me.active, true); assert.equal(me.usage.limit, 10_000);
  assert.ok(me.plan_until > Date.now() + 27 * 864e5);
  assert.equal((await req('/api/stats?site=erin.com', { cookie: erin })).status, 200);
  // Extending the same plan adds to its end date.
  await req('/api/admin/plan', { method: 'POST', cookie: ownerCookie, body: { id: erinId, plan: 'pro_10k', period: 'yearly' } });
  assert.ok((await req('/api/me', { cookie: erin })).data.plan_until > Date.now() + 390 * 864e5);

  // Monthly limit: the 10,000th pageview is stored and e-mails the owner; the next is not.
  const ins = db.prepare("INSERT INTO events(ts, domain, name, pathname, visitor_id, session_id) VALUES (?, 'erin.com', 'pageview', '/', 'v', 's')");
  const now = Date.now();
  // Before the plan started: not counted in this plan month.
  db.exec('BEGIN'); for (let i = 0; i < 500; i++) ins.run(now - 40 * 864e5); for (let i = 0; i < 9_999; i++) ins.run(now); db.exec('COMMIT');
  resetRateLimits();   // also drops the cached monthly counts
  const sent = [];
  const orig = mailer.send; mailer.send = async m => { sent.push(m); return 'log'; };
  try {
    const count = () => db.prepare("SELECT COUNT(*) AS n FROM events WHERE domain = 'erin.com' AND ts > ?").get(now - 864e5).n;
    assert.equal((await event('erin.com')).status, 202);
    assert.equal(count(), 10_000);
    await event('erin.com', 'pageview', { path: '/two' });
    assert.equal(count(), 10_000);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(sent.filter(m => m.to === 'erin@example.com' && /Tracking paused/.test(m.subject)).length, 1);
    assert.equal((await req('/api/me', { cookie: erin })).data.usage.pageviews, 10_000);
    // Moving to a bigger plan starts a fresh plan month at once.
    await req('/api/admin/plan', { method: 'POST', cookie: ownerCookie, body: { id: erinId, plan: 'pro_100k', period: 'monthly' } });
    const up = (await req('/api/me', { cookie: erin })).data;
    assert.equal(up.usage.pageviews, 0); assert.equal(up.usage.limit, 100_000);
    assert.equal((await event('erin.com', 'pageview', { path: '/three' })).status, 202);
    assert.equal(count(), 10_001);

    // Reminders: a trial that has ended gets one e-mail, never two.
    const frank = await signup('frank@example.com');
    assert.ok(frank);
    db.prepare("UPDATE users SET created_at = ? WHERE email = 'frank@example.com'").run(Date.now() - 31 * 864e5);
    assert.ok((await checkPlanReminders()).includes('frank@example.com:trial-end'));
    assert.ok(!(await checkPlanReminders()).some(x => x.startsWith('frank@')));
    const gina = await signup('gina@example.com');
    assert.ok(gina);
    db.prepare("UPDATE users SET created_at = ? WHERE email = 'gina@example.com'").run(Date.now() - 12 * 864e5);
    assert.ok((await checkPlanReminders()).includes('gina@example.com:trial-3d'));
  } finally { mailer.send = orig; }
  await req('/api/sites?domain=erin.com', { method: 'DELETE', cookie: erin });
});

test('plans: Pro has unlimited websites, and old plans move to Pro', async () => {
  resetRateLimits();
  const { db, setPlan, moveOldPlans, planOf } = require('../server');
  const c = (await req('/api/signup', { method: 'POST', body: { email: 'hana@example.com', password: 'plan-password-1' } })).cookie;
  const id = db.prepare("SELECT id FROM users WHERE email = 'hana@example.com'").get().id;
  const add = d => req('/api/sites', { method: 'POST', cookie: c, body: { domain: d } });
  setPlan(id, 'pro_10k', 'monthly');
  for (let i = 1; i <= 12; i++) assert.equal((await add(`h${i}.com`)).status, 201);
  assert.deepEqual((await req('/api/me', { cookie: c })).data.sites, { used: 12, limit: null });
  assert.equal((await event('h12.com')).status, 202);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE domain = 'h12.com'").get().n, 1);
  // Starter, Growth and Business customers keep their pageviews and dates, now on Pro.
  const until = Date.now() + 20 * 864e5;
  for (const [old, to, pv] of [['starter', 'pro_10k', 10_000], ['growth', 'pro_100k', 100_000], ['business', 'pro_1m', 1_000_000]]) {
    db.prepare('UPDATE users SET plan = ?, plan_until = ? WHERE id = ?').run(old, until, id);
    moveOldPlans();
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    assert.equal(u.plan, to); assert.equal(u.plan_until, until);
    const pl = planOf(u); assert.equal(pl.limit, pv); assert.equal(pl.sites, null); assert.equal(pl.active, true);
  }
});

test('pricing and policy pages', async () => {
  const home = (await req('/home')).data;
  assert.doesNotMatch(home, /id="pricing"/); assert.match(home, /href="\/pricing"/); assert.match(home, /href="\/refund"/); assert.doesNotMatch(home, /\{\{/);
  const pricing = (await req('/pricing')).data;
  assert.match(pricing, /id="pro"/); assert.doesNotMatch(pricing, /plan-table|side by side/); assert.match(pricing, /One plan\. <em>Every feature/); assert.doesNotMatch(pricing, /Starter|Growth|Enterprise/);
  for (const t of ['₹499', '$9', '₹4,990', '$90', 'Unlimited websites', 'Above 2,000,000']) assert.ok(pricing.includes(t), t);
  const steps = JSON.parse(pricing.match(/data-steps="([^"]+)"/)[1].replaceAll('&quot;', '"'));
  assert.equal(steps.length, 8); assert.deepEqual(steps[0], [10_000, 499, 9]); assert.deepEqual(steps.at(-1), [2_000_000, 5999, 99]);
  assert.match(pricing, /type="range" id="pro-pv" min="0" max="8"/);
  assert.doesNotMatch(home, /class="reasons"/); assert.match(home, /href="\/why-switch"/); assert.doesNotMatch(home.split("<header")[1].split("</header>")[0], /changelog/);
  const why = (await req("/why-switch")).data;
  assert.match(why, /Why switch/); assert.equal((why.match(/class="r-n"/g) || []).length, 10); assert.equal((why.match(/role="tabpanel"/g) || []).length, 4); assert.match(why, /aria-current="page"/);
  assert.match(pricing, />Contact us</); assert.match(pricing, /Everything in Pro/);
  for (const [p, title] of [['/privacy', 'Privacy Policy'], ['/terms', 'Terms of Service'], ['/refund', 'Cancellation &amp; Refund Policy'],
    ['/delivery', 'Delivery Policy'], ['/contact', 'Contact us']]) {
    const r = await req(p);
    assert.equal(r.status, 200, p); assert.ok(r.data.includes(`<h1>${title}</h1>`), p);
    assert.ok(!r.data.includes('{{'), p);
  }
  // The marketing pages: each one complete, with the shared nav marking where you are.
  for (const [p, text] of [['/features', 'Find exactly where you lose people'], ['/ai-visibility', 'OAI-SearchBot'], ['/pricing', 'One plan. <em>Every feature'],
    ['/docs', 'data-404'], ['/why-switch', 'One small script'], ['/changelog', "What's new"]]) {
    const r = await req(p);
    assert.equal(r.status, 200, p); assert.ok(r.data.includes(text), p); assert.doesNotMatch(r.data, /\{\{/, p);
    if (p !== '/changelog') assert.ok(r.data.includes(`href="${p}" aria-current="page"`), p); // What's new is only in the footer
  }
  // Search engines and link previews.
  const ld = html => [...html.matchAll(/<script type="application\/ld\+json">([^<]*)<\/script>/g)].map(m => JSON.parse(m[1]));
  for (const p of ['/home', '/pricing', '/features', '/why-switch', '/terms']) {
    const h = (await req(p)).data;
    assert.equal((h.match(/<h1[\s>]/g) || []).length, 1, p);
    assert.match(h, /<link rel="canonical" href="https:\/\/stats\.example\.com\//, p);
    assert.match(h, /<meta property="og:image" content="https:\/\/stats\.example\.com\/img\/og\.png">/, p);
    assert.match(h, /<meta name="twitter:card" content="summary_large_image">/, p);
  }
  const homeLd = ld(home), priceLd = ld(pricing);
  assert.deepEqual(homeLd.map(x => x['@type']), ['WebSite', 'SoftwareApplication', 'FAQPage']);
  assert.ok(!JSON.stringify(homeLd).includes('{{'));
  const app = priceLd.find(x => x['@type'] === 'SoftwareApplication');
  assert.deepEqual(app.offers.map(o => [o.priceCurrency, o.lowPrice, o.highPrice]), [['USD', 9, 99], ['INR', 499, 5999]]);
  assert.ok(priceLd.find(x => x['@type'] === 'FAQPage').mainEntity.length >= 5);
  assert.match((await req('/login')).data, /<meta name="robots" content="noindex">/);
  for (const u of ['/favicon.ico', '/apple-touch-icon.png', '/img/og.png']) {
    const r = await fetch(base + u); assert.equal(r.status, 200, u); assert.equal(r.headers.get('content-type'), 'image/png', u);
  }
  const sitemap = await req('/sitemap.xml');
  assert.match(sitemap.data, /<loc>https:\/\/stats\.example\.com\/ai-visibility<\/loc>/);
  assert.match((await req('/robots.txt')).data, /Sitemap: https:\/\/stats\.example\.com\/sitemap\.xml/);
  const tracker = await fetch(base + '/js/s.js').then(r => r.text());
  assert.doesNotMatch(tracker, /^\s*\/\//m); assert.ok(require('node:zlib').gzipSync(tracker).length < 3000);
});

test('plans: pageviews are counted per month from the day the plan started', () => {
  const { planOf } = require('../server');
  const user = (start, period = 'monthly') => ({ id: 1, email: 'x@example.com', created_at: start - 864e5, plan: 'pro_10k', plan_start: start, plan_until: Date.UTC(2030, 0, 1), plan_period: period });
  const ten = Date.UTC(2026, 11, 10, 9, 30);
  // Bought on 10 December: 10 Dec to 10 Jan, then 10 Jan to 10 Feb.
  assert.deepEqual(planOf(user(ten), Date.UTC(2026, 11, 20)).cycle, { start: ten, end: Date.UTC(2027, 0, 10, 9, 30) });
  assert.deepEqual(planOf(user(ten), Date.UTC(2027, 0, 10, 9, 29)).cycle, { start: ten, end: Date.UTC(2027, 0, 10, 9, 30) });
  assert.deepEqual(planOf(user(ten), Date.UTC(2027, 0, 10, 9, 30)).cycle, { start: Date.UTC(2027, 0, 10, 9, 30), end: Date.UTC(2027, 1, 10, 9, 30) });
  // A yearly plan still resets every month.
  assert.equal(planOf(user(ten, 'yearly'), Date.UTC(2027, 5, 15)).cycle.start, Date.UTC(2027, 5, 10, 9, 30));
  // Bought on 31 January: 28 February, then back to 31 March.
  const jan31 = Date.UTC(2027, 0, 31);
  assert.equal(planOf(user(jan31), Date.UTC(2027, 1, 15)).cycle.end, Date.UTC(2027, 1, 28));
  assert.equal(planOf(user(jan31), Date.UTC(2027, 2, 1)).cycle.end, Date.UTC(2027, 2, 31));
  // Plans given before the start date was stored: worked back from the end date.
  const old = { ...user(ten), plan_start: null, plan_until: Date.UTC(2027, 0, 10) };
  assert.equal(planOf(old, Date.UTC(2026, 11, 20)).cycle.start, Date.UTC(2026, 11, 10));
});

test('admin portal: only the owner, customers, payments, notes and CSV', async () => {
  resetRateLimits();
  const login = async (email, password) => (await req('/api/login', { method: 'POST', body: { email, password } })).cookie
    || (await req('/api/signup', { method: 'POST', body: { email, password } })).cookie;
  const own = await login('owner@example.com', 'owner-password');
  const ivy = await login('ivy@example.com', 'ivy-password-1');
  await req('/api/me', { method: 'PATCH', cookie: ivy, body: { name: '=HYPERLINK("x")' } });
  await req('/api/sites', { method: 'POST', cookie: ivy, body: { domain: 'ivy-shop.com' } });

  // The page and its API are the owner's alone.
  assert.equal((await req('/admin')).status, 302);
  assert.equal((await req('/admin', { cookie: ivy })).status, 404);
  assert.equal((await req('/api/admin/overview', { cookie: ivy })).status, 404);
  const page = await req('/admin', { cookie: own });
  assert.equal(page.status, 200); assert.match(page.data, /admin\.js/); assert.doesNotMatch(page.data, /\{\{/);

  let o = (await req('/api/admin/overview', { cookie: own })).data;
  const c = o.customers.find(x => x.email === 'ivy@example.com');
  assert.ok(c); assert.equal(c.plan, 'trial'); assert.deepEqual(c.sites.map(s => s.domain), ['ivy-shop.com']); assert.equal(c.last_seen, null);
  assert.ok(!o.customers.some(x => x.email === 'owner@example.com'));
  assert.equal(o.signups.length, 30); assert.ok(o.summary.signups_30d >= 1);
  const before = o.summary.collected_month.inr;

  // Visits show up as last activity.
  await event('ivy-shop.com');
  o = (await req('/api/admin/overview', { cookie: own })).data;
  assert.ok(o.customers.find(x => x.email === 'ivy@example.com').last_seen > Date.now() - 60_000);

  // A plan with a payment: recorded in the history and in this month's total.
  assert.equal((await req('/api/admin/plan', { method: 'POST', cookie: own, body: { id: c.id, plan: 'pro_10k', amount: 'abc' } })).status, 400);
  const set = await req('/api/admin/plan', { method: 'POST', cookie: own, body: { id: c.id, plan: 'pro_10k', period: 'monthly', amount: '299', currency: 'inr', note: 'UPI ref 4521' } });
  assert.equal(set.status, 200); assert.equal(set.data.customer.plan, 'pro_10k');
  assert.equal(set.data.history[0].amount, 299); assert.equal(set.data.history[0].note, 'UPI ref 4521');
  o = (await req('/api/admin/overview', { cookie: own })).data;
  assert.equal(o.summary.collected_month.inr, before + 299); assert.ok(o.summary.paying >= 1);

  // Notes, and the detail view.
  assert.equal((await req('/api/admin/note', { method: 'POST', cookie: own, body: { id: c.id, note: 'Called on Monday' } })).status, 200);
  const one = (await req('/api/admin/customers/' + c.id, { cookie: own })).data;
  assert.equal(one.customer.note, 'Called on Monday'); assert.equal(one.history.length, 1);
  assert.equal((await req('/api/admin/customers/999999', { cookie: own })).status, 404);

  // CSV: one row per customer; cells that a spreadsheet would run as a formula are made plain text.
  const csv = await req('/api/admin/export.csv', { cookie: own });
  assert.equal(csv.status, 200); assert.match(csv.data, /^﻿?email,name,plan/);
  assert.match(csv.data, /ivy@example\.com,"'=HYPERLINK\(""x""\)",Pro 10k/);
  assert.equal((await req('/api/admin/export.csv', { cookie: ivy })).status, 404);
});

test("each site has its own tracking file with its settings built in", async () => {
  const vm = require('node:vm');
  const monitor = require('../monitor');
  resetRateLimits();
  const erin = (await req('/api/signup', { method: 'POST', body: { email: 'own-file@example.com', password: 'own-file-password' } })).cookie;
  assert.equal((await req('/api/sites', { method: 'POST', cookie: erin, body: { domain: 'own-file.com' } })).status, 201);
  const info = (await req('/api/script?site=own-file.com', { cookie: erin })).data;
  assert.match(info.id, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(info.src, `https://stats.example.com/js/${info.id}.js`);
  assert.deepEqual(info.options, { links: true, clicks: true, speed: true });
  // Same id every time; nobody else can read or change it.
  assert.equal((await req('/api/script?site=own-file.com', { cookie: erin })).data.id, info.id);
  assert.equal((await req('/api/script?site=own-file.com', { cookie: await carolCookie() })).status, 404);
  assert.equal((await req('/api/script', { method: 'PUT', cookie: await carolCookie(), body: { site: 'own-file.com', options: {} } })).status, 404);

  // Run the served file in a fake page and see what it sets up and sends.
  const run = async () => {
    const r = await fetch(`${base}/js/${info.id}.js`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /javascript/);
    assert.equal(r.headers.get('cache-control'), 'public, max-age=600');
    const sent = [], listeners = [];
    const doc = { currentScript: { src: `${base}/js/${info.id}.js`, getAttribute: () => null, hasAttribute: () => false },
      visibilityState: 'visible', referrer: '', addEventListener: t => listeners.push(t) };
    const win = { analytics: Object.assign(() => {}, { q: [['Early', { a: 1 }]] }), PerformanceObserver: function () { return { observe() {} }; } };
    const ctx = { window: win, document: doc, location: { href: 'https://own-file.com/', hostname: 'own-file.com', pathname: '/' },
      navigator: { sendBeacon: (u, b) => sent.push(b) }, localStorage: { getItem: () => null }, history: {},
      addEventListener: t => listeners.push(t), URL, Blob: class { constructor(parts) { this.text = parts.join(''); } },
      PerformanceObserver: function () { return { observe() {} }; }, performance: { getEntriesByType: () => [] }, JSON, Date, Math };
    vm.runInNewContext(await r.text(), ctx);
    return { msgs: sent.map(b => JSON.parse(b.text)), listeners };
  };
  let { msgs, listeners } = await run();
  assert.deepEqual(msgs.map(m => [m.n, m.d]), [['pageview', 'own-file.com'], ['Early', 'own-file.com']]);   // queued event sent too
  assert.ok(listeners.includes('click') && listeners.includes('pagehide'));

  // Turn everything off: the file no longer listens for clicks or measures speed.
  const put = await req('/api/script', { method: 'PUT', cookie: erin, body: { site: 'own-file.com', options: { links: false, clicks: false, speed: false } } });
  assert.deepEqual(put.data.options, { links: false, clicks: false, speed: false });
  ({ listeners } = await run());
  assert.ok(!listeners.includes('click') && !listeners.includes('pagehide'));

  assert.equal((await fetch(`${base}/js/AAAAAAAAAAAAAAAA.js`)).status, 404);
  assert.match(await (await fetch(base + '/js/s.js')).text(), /var C = \{\};/);   // the shared file is unchanged

  // The install check recognises the site's own file, and another site's file as a mismatch.
  const http = require('node:http');
  let html = '';
  const site = http.createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end(html); });
  await new Promise(r => site.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${site.address().port}/`;
  const domainOfScript = id => (id === info.id ? 'own-file.com' : null);
  try {
    html = `<head><script defer src="https://stats.example.com/js/${info.id}.js"></script></head>`;
    assert.equal((await monitor.checkInstall('own-file.com', { allowPrivate: true, url, domainOfScript })).code, 'found');
    const r = await monitor.checkInstall('other-site.com', { allowPrivate: true, url, domainOfScript });
    assert.equal(r.code, 'mismatch'); assert.equal(r.found_domain, 'own-file.com');
  } finally { site.close(); }
});


test('Google Analytics import: sign in, pick a property, see the history in the dashboard', async () => {
  const http = require('node:http');
  const ga = require('../gaimport');
  resetRateLimits();
  // A fake Google: token, account list, reports, revoke.
  const calls = { revoked: [], reports: 0 };
  const REPORT_ROWS = {
    'date': [[['20240101'], [10, 25, 12, 0.5, 60]], [['20240102'], [20, 40, 22, 0.25, 120]]],
    'date,pagePath': [[['20240101', '/blog?x=1'], [6, 15]], [['20240102', '/'], [20, 40]], [['20240102', '(not set)'], [1, 1]]],
    'date,landingPage': [[['20240101', '/blog'], [6]]],
    'date,sessionSource,sessionMedium': [[['20240101', 'google', 'organic'], [5]], [['20240101', 'www.google.com', 'referral'], [2]], [['20240101', '(direct)', '(none)'], [3]]],
    'date,countryId': [[['20240101', 'IN'], [10]]],
    'date,deviceCategory': [[['20240101', 'mobile'], [10]]],
    'date,browser': [[['20240101', 'Android Webview'], [4]], [['20240101', 'Chrome'], [6]]],
    'date,operatingSystem': [[['20240101', 'Macintosh'], [10]]],
  };
  const google = http.createServer(async (q, r) => {
    let body = ''; for await (const c of q) body += c;
    const send = (st, o) => { r.writeHead(st, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(o)); };
    if (q.url === '/token') {
      const f = new URLSearchParams(body);
      if (f.get('code') !== 'good-code' || f.get('client_secret') !== 'test-secret') return send(400, { error: 'invalid_grant' });
      return send(200, { access_token: 'tok-1', expires_in: 3599 });
    }
    if (q.url === '/revoke') { calls.revoked.push(new URLSearchParams(body).get('token')); return send(200, {}); }
    if (q.headers.authorization !== 'Bearer tok-1') return send(401, { error: { message: 'no' } });
    if (q.url.startsWith('/admin')) return send(200, { accountSummaries: [{ displayName: 'My company',
      propertySummaries: [{ property: 'properties/123', displayName: 'Main site' }] }] });
    const m = /^\/data\/properties\/(\d+):runReport$/.exec(q.url);
    if (m) {
      if (m[1] !== '123') return send(403, { error: { message: 'denied' } });
      calls.reports++;
      const rq = JSON.parse(body);
      const rows = REPORT_ROWS[rq.dimensions.map(d => d.name).join(',')] || [];
      return send(200, { rowCount: rows.length, rows: rows.map(([d, mt]) => ({
        dimensionValues: d.map(value => ({ value })), metricValues: mt.map(v => ({ value: String(v) })) })) });
    }
    send(404, {});
  });
  await new Promise(r => google.listen(0, '127.0.0.1', r));
  const g = `http://127.0.0.1:${google.address().port}`;
  Object.assign(ga.urls, { auth: g + '/auth', token: g + '/token', revoke: g + '/revoke', admin: g + '/admin', data: g + '/data' });
  try {
    const gina = (await req('/api/signup', { method: 'POST', body: { email: 'ga-import@example.com', password: 'ga-import-pass' } })).cookie;
    assert.equal((await req('/api/sites', { method: 'POST', cookie: gina, body: { domain: 'ga-site.com' } })).status, 201);
    const info0 = (await req('/api/ga?site=ga-site.com', { cookie: gina })).data;
    assert.equal(info0.available, true); assert.equal(info0.imported, null);

    // To Google and back.
    const go = await req('/ga/connect?site=ga-site.com', { cookie: gina });
    assert.equal(go.status, 302);
    const auth = new URL(go.location);
    assert.equal(auth.origin + auth.pathname, g + '/auth');
    assert.equal(auth.searchParams.get('scope'), 'https://www.googleapis.com/auth/analytics.readonly');
    assert.equal(auth.searchParams.get('redirect_uri'), 'https://stats.example.com/ga/callback');
    const state = auth.searchParams.get('state');
    // Someone else can't finish this sign-in, and a state works only once.
    assert.equal((await req(`/ga/callback?code=good-code&state=${state}`, { cookie: await carolCookie() })).location, '/');
    const go2 = new URL((await req('/ga/connect?site=ga-site.com', { cookie: gina })).location);
    const back = await req(`/ga/callback?code=good-code&state=${go2.searchParams.get('state')}`, { cookie: gina });
    assert.match(back.location, /^\/\?site=ga-site\.com&ga=[\w-]+#ga-import$/);
    assert.equal((await req(`/ga/callback?code=good-code&state=${go2.searchParams.get('state')}`, { cookie: gina })).location, '/');
    const key = new URL(back.location, 'https://x').searchParams.get('ga');
    const denied = (await req(`/ga/callback?error=access_denied&state=${new URL((await req('/ga/connect?site=ga-site.com', { cookie: gina })).location).searchParams.get('state')}`, { cookie: gina })).location;
    assert.match(denied, /ga_error=denied/);

    const picked = (await req(`/api/ga?site=ga-site.com&key=${key}`, { cookie: gina })).data;
    assert.deepEqual(picked.properties, [{ id: '123', name: 'Main site', account: 'My company' }]);
    assert.equal((await req(`/api/ga?site=ga-site.com&key=${key}`, { cookie: await carolCookie() })).status, 404);
    assert.equal((await req('/api/ga', { method: 'POST', cookie: gina, body: { site: 'ga-site.com', key, property: '999' } })).status, 400);
    const started = await req('/api/ga', { method: 'POST', cookie: gina, body: { site: 'ga-site.com', key, property: '123' } });
    assert.equal(started.status, 202);
    let info;
    for (let i = 0; i < 100; i++) {
      info = (await req('/api/ga?site=ga-site.com', { cookie: gina })).data;
      if (info.job.state !== 'running') break;
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(info.job.state, 'done', info.job.error);
    assert.deepEqual(info.imported, { from: '2024-01-01', to: '2024-01-02' });
    assert.equal(calls.reports, 8);
    assert.deepEqual(calls.revoked, ['tok-1']);   // access handed back after the import
    // The key was used up.
    assert.equal((await req('/api/ga', { method: 'POST', cookie: gina, body: { site: 'ga-site.com', key, property: '123' } })).status, 400);

    // The dashboard shows the history, with names matching live data.
    const st = (await req('/api/stats?site=ga-site.com&from=2024-01-01&to=2024-01-02', { cookie: gina })).data;
    assert.equal(st.visitors, 30); assert.equal(st.pageviews, 65); assert.equal(st.visits, 34);
    assert.equal(st.bounce_rate, 35); assert.equal(st.visit_duration, 99);
    assert.deepEqual(st.imported, { included: true, from: '2024-01-01', to: '2024-01-02' });
    assert.deepEqual(st.series.map(p => p.visitors), [10, 20]);
    const lab = list => Object.fromEntries(list.map(r => [r.label, r.visitors]));
    assert.deepEqual(lab(st.pages), { '/': 20, '/blog': 6 });
    assert.deepEqual(lab(st.entry_pages), { '/blog': 6 });
    assert.deepEqual(lab(st.sources), { 'Google': 7, 'Direct / None': 3 });
    assert.deepEqual(lab(st.channels), { 'Organic Search': 7, 'Direct': 3 });
    assert.deepEqual(lab(st.countries), { IN: 10 });
    assert.deepEqual(lab(st.devices), { Mobile: 10 });
    assert.deepEqual(lab(st.browsers), { Chrome: 10 });
    assert.deepEqual(lab(st.os), { macOS: 10 });
    // The next period compares against it too.
    const next = (await req('/api/stats?site=ga-site.com&from=2024-01-03&to=2024-01-04', { cookie: gina })).data;
    assert.equal(next.imported, null); assert.equal(next.changes.visitors, -100);
    assert.deepEqual(next.series.map(p => p.prev.visitors), [10, 20]);
    // Filters leave imported days out.
    const f = (await req('/api/stats?site=ga-site.com&from=2024-01-01&to=2024-01-02&filters=' + encodeURIComponent('{"country":"IN"}'), { cookie: gina })).data;
    assert.equal(f.visitors, 0); assert.equal(f.imported.included, false);

    // Remove it again.
    const rm = await req('/api/ga?site=ga-site.com', { method: 'DELETE', cookie: gina });
    assert.equal(rm.data.imported, null);
    assert.equal((await req('/api/stats?site=ga-site.com&from=2024-01-01&to=2024-01-02', { cookie: gina })).data.visitors, 0);
  } finally { google.close(); }
});

test('paid plans show as coming soon until PAID_PLANS=open', async () => {
  resetRateLimits();
  const page = (await req('/pricing')).data;
  assert.match(page, /<span class="pro-soon">Coming soon<\/span>/);
  assert.match(page, /Paid plans open soon/);
  assert.match(page, /id="pro-cta" href="\/signup"/);   // the free trial still starts from here
  const c = (await req('/api/signup', { method: 'POST', body: { email: 'soon@example.com', password: 'soon-password' } })).cookie;
  assert.equal((await req('/api/me', { cookie: c })).data.plans_open, false);
});

test('contact form: saved, sent to the owner, listed in admin, rate limited', async () => {
  const sent = [];
  const orig = mailer.send; mailer.send = async m => { sent.push(m); return 'log'; };
  try {
    const page = (await req('/contact')).data;
    assert.match(page, /id="contact-form"/);
    assert.match(page, /src="\/contact.js"/);
    assert.equal((await req('/contact.js')).status, 200);

    assert.equal((await req('/api/contact', { method: 'POST', body: { email: 'nope', message: 'Hello there' } })).status, 400);
    assert.equal((await req('/api/contact', { method: 'POST', body: { email: 'fan@example.com', message: 'hi' } })).status, 400);
    // A spam bot fills the hidden field: answered OK, nothing saved.
    assert.equal((await req('/api/contact', { method: 'POST', body: { email: 'bot@example.com', message: 'Buy cheap stuff', website: 'x' } })).status, 200);
    const ok = await req('/api/contact', { method: 'POST', body: { topic: 'bug', name: 'Fan', email: 'Fan@Example.com', page: 'https://stats.example.com/pricing', message: 'The slider <b>jumps</b>.' } });
    assert.equal(ok.status, 201);
    await new Promise(r => setTimeout(r, 50));
    const mail = sent.find(m => m.replyTo === 'fan@example.com');
    assert.ok(mail, 'owner gets an e-mail they can reply to');
    assert.equal(mail.to, 'owner@example.com');
    assert.match(mail.subject, /Bug report from Fan/);
    assert.match(mail.html, /&lt;b&gt;jumps&lt;\/b&gt;/);

    const owner = (await req('/api/login', { method: 'POST', body: { email: 'owner@example.com', password: 'owner-password' } })).cookie;
    const list = (await req('/api/admin/messages', { cookie: owner })).data.messages;
    const m = list.find(x => x.email === 'fan@example.com');
    assert.equal(m.topic, 'bug');
    assert.equal(m.page, 'https://stats.example.com/pricing');
    assert.ok(!list.some(x => x.email === 'bot@example.com'));
    assert.equal((await req(`/api/admin/messages/${m.id}`, { method: 'PATCH', cookie: owner, body: { done: true } })).status, 200);
    assert.equal((await req('/api/admin/messages', { cookie: owner })).data.messages.find(x => x.id === m.id).done, 1);
    const someone = (await req('/api/signup', { method: 'POST', body: { email: 'curious@example.com', password: 'curious-password' } })).cookie;
    assert.equal((await req('/api/admin/messages', { cookie: someone })).status, 404);
    assert.equal((await req(`/api/admin/messages/${m.id}`, { method: 'DELETE', cookie: owner })).status, 200);

    // At most 5 messages an hour from one connection (one is in already).
    let last;
    for (let i = 0; i < 5; i++) last = await req('/api/contact', { method: 'POST', body: { email: 'fan@example.com', message: 'Message number ' + i } });
    assert.equal(last.status, 429);
  } finally { mailer.send = orig; }
});

test('our own site carries its tracking tag once the owner adds it', async () => {
  assert.doesNotMatch((await req('/home')).data, /src="\/js\/[A-Za-z0-9_-]{16}\.js"/);
  const owner = (await req('/api/login', { method: 'POST', body: { email: 'owner@example.com', password: 'owner-password' } })).cookie;
  assert.equal((await req('/api/sites', { method: 'POST', cookie: owner, body: { domain: 'stats.example.com' } })).status, 201);
  const tag = (await req('/home')).data.match(/<script defer src="\/js\/([A-Za-z0-9_-]{16})\.js"><\/script>\n<\/head>/);
  assert.ok(tag, 'landing page has the tag');
  assert.match((await req('/pricing')).data, new RegExp(`/js/${tag[1]}\\.js`));
  assert.match((await req('/privacy')).data, new RegExp(`/js/${tag[1]}\\.js`));
  assert.match((await req(`/js/${tag[1]}.js`)).data, /"d":"stats.example.com"/);
  assert.doesNotMatch((await req('/', { cookie: owner })).data, new RegExp(`/js/${tag[1]}\\.js`));   // not in the dashboard
});

test('tracker: background tabs give no loading time, form clicks are not rage', async () => {
  const vm = require('node:vm');
  const code = await (await fetch(base + '/js/s.js')).text();
  const page = ({ hidden = false } = {}) => {
    const sent = [], on = {}, obs = {};
    const add = (t, f) => { (on[t] = on[t] || []).push(f); };
    const doc = { currentScript: { src: base + '/js/s.js', getAttribute: n => (n === 'data-domain' ? 'vitals.test' : null), hasAttribute: () => false },
      visibilityState: hidden ? 'hidden' : 'visible', referrer: '', addEventListener: add, documentElement: {} };
    function PO(cb) { return { observe: c => { obs[c.type] = cb; } }; }
    const ctx = { window: { PerformanceObserver: PO }, document: doc, location: { href: 'https://vitals.test/', hostname: 'vitals.test', pathname: '/' },
      navigator: { sendBeacon: (u, b) => sent.push(JSON.parse(b.text)) }, localStorage: { getItem: () => null }, history: {},
      addEventListener: add, URL, Blob: class { constructor(p) { this.text = p.join(''); } }, PerformanceObserver: PO,
      performance: { getEntriesByType: () => [{ responseStart: 120, activationStart: 0 }], now: () => 20000 },
      getComputedStyle: () => ({ cursor: 'auto' }), getSelection: () => '', scrollY: 0, JSON, Date, Math, String };
    vm.runInNewContext(code, ctx);
    const paint = (type, e) => obs[type] && obs[type]({ getEntries: () => [e] });
    const leave = () => { doc.visibilityState = 'hidden'; (on.visibilitychange || []).forEach(f => f()); };
    const el = (tag, cls) => { const e = { nodeType: 1, tagName: tag.toUpperCase(), classList: [cls], parentElement: null, getAttribute: () => null, innerText: 'Question' };
      e.closest = sel => (sel.split(',').some(s => s.trim() === tag) ? e : null); return e; };
    const clicks = (t, n, x = 10) => { for (let i = 0; i < n; i++) (on.click || []).forEach(f => f({ target: t, clientX: x, clientY: 10 })); };
    return { sent, paint, leave, el, clicks };
  };

  // Seen from the start: loading times are sent when the visitor leaves.
  let p = page();
  p.paint('paint', { name: 'first-contentful-paint', startTime: 400 });
  p.paint('largest-contentful-paint', { startTime: 900 });
  p.leave();
  assert.deepEqual(p.sent.find(m => m.n === '$vitals').v, { lcp: 900, fcp: 400, ttfb: 120 });

  // Opened in a background tab: the late paint is not a loading time, so nothing is sent.
  p = page({ hidden: true });
  p.paint('paint', { name: 'first-contentful-paint', startTime: 15900 });
  p.paint('largest-contentful-paint', { startTime: 24300 });
  p.leave();
  assert.ok(!p.sent.some(m => m.n === '$vitals'));

  // Three quick clicks on a form option are normal; on anything else they are rage.
  p = page();
  p.clicks(p.el('label', 'topic'), 3);
  assert.ok(!p.sent.some(m => m.n === '$rage'));
  p.clicks(p.el('div', 'price'), 3, 400);
  assert.equal(p.sent.filter(m => m.n === '$rage').length, 1);
});

// Width and height of a WebP picture, from whichever of its three header kinds it has.
const webpSize = b => {
  const kind = b.toString('ascii', 12, 16);
  if (kind === 'VP8X') return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
  if (kind === 'VP8L') { const n = b.readUInt32LE(21); return [1 + (n & 0x3fff), 1 + ((n >> 14) & 0x3fff)]; }
  return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
};

test('installable app: manifest, icons, worker and offline page', async () => {
  const m = await fetch(base + '/manifest.webmanifest');
  assert.equal(m.status, 200);
  assert.match(m.headers.get('content-type'), /application\/manifest\+json/);
  const man = await m.json();
  assert.equal(man.display, 'standalone');
  assert.equal(man.start_url, '/login');
  assert.ok(man.icons.some(i => i.purpose === 'maskable' && i.sizes === '512x512'));
  assert.ok(man.icons.some(i => i.purpose === 'any' && i.sizes === '192x192'));
  // Every picture the manifest names is served, with the size it claims.
  const pics = [...man.icons, ...man.shortcuts.flatMap(s => s.icons), ...man.screenshots];
  for (const pic of pics) {
    const r = await fetch(base + pic.src);
    assert.equal(r.status, 200, pic.src);
    const buf = Buffer.from(await r.arrayBuffer());
    const [w, h] = pic.sizes.split('x').map(Number);
    if (pic.type === 'image/png') assert.deepEqual([buf.readUInt32BE(16), buf.readUInt32BE(20)], [w, h], pic.src);
    else assert.deepEqual(webpSize(buf), [w, h], pic.src);
  }
  // Each page carries the app tags once; the dashboard and settings load the install script.
  const home = (await req('/home')).data;
  assert.equal(home.split('rel="manifest"').length, 2);
  assert.equal(home.split('rel="apple-touch-icon"').length, 2);
  assert.match(home, /<script src="\/pwa.js" defer><\/script>/);
  assert.match((await req('/login')).data, /rel="manifest"/);
  const { cookie } = await req('/api/signup', { method: 'POST', body: { email: 'pwa@example.com', password: 'correct horse battery' }, origin: base });
  for (const p of ['/', '/settings']) assert.match((await req(p, { cookie })).data, /src="\/pwa.js"/, p);

  const sw = await fetch(base + '/sw.js');
  assert.equal(sw.status, 200);
  assert.equal(sw.headers.get('cache-control'), 'no-cache');
  assert.match(sw.headers.get('content-type'), /javascript/);
  const off = await fetch(base + '/offline');
  assert.equal(off.status, 200);
  const offHtml = await off.text();
  assert.match(offHtml, /You're offline/);
  assert.doesNotMatch(offHtml, /pwa\.js|rel="manifest"/);
  assert.equal((await fetch(base + '/offline.js')).status, 200);
});

test('app worker: only pages fall back to the offline page; API and other files are never touched', async () => {
  const vm = require('node:vm');
  const code = await (await fetch(base + '/sw.js')).text();
  const on = {};
  const stored = new Map();
  let online = true;
  const ctx = {
    self: { location: { origin: 'https://stats.example.com' }, addEventListener: (t, f) => { on[t] = f; },
      skipWaiting: async () => {}, clients: { claim: async () => {} }, registration: { navigationPreload: { enable: async () => {} } } },
    caches: {
      open: async () => ({ addAll: async list => list.forEach(u => stored.set(u, `cached ${u}`)) }),
      keys: async () => ['vasera-offline-v0', 'vasera-offline-v1', 'other-app'],
      delete: async k => { stored.set(`deleted ${k}`, true); },
      match: async u => stored.get(typeof u === 'string' ? u : u.url) || undefined,
    },
    fetch: async r => { if (!online) throw new TypeError('offline'); return `network ${r.url || r}`; },
    URL, Response: { error: () => 'error' },
  };
  vm.runInNewContext(code, ctx);
  const wait = [];
  on.install({ waitUntil: p => wait.push(p) });
  on.activate({ waitUntil: p => wait.push(p) });
  await Promise.all(wait);
  assert.equal(stored.get('/offline'), 'cached /offline');
  assert.ok(stored.get('deleted vasera-offline-v0') && !stored.has('deleted other-app') && !stored.has('deleted vasera-offline-v1'));

  const fire = (url, mode = 'cors', method = 'GET') => {
    let answer = null;
    on.fetch({ request: { url: `https://stats.example.com${url}`, mode, method }, preloadResponse: Promise.resolve(undefined), respondWith: p => { answer = p; } });
    return answer;
  };
  // Online, a page comes from the network; offline, the kept offline page answers instead.
  assert.equal(await fire('/settings', 'navigate'), 'network https://stats.example.com/settings');
  online = false;
  assert.equal(await fire('/settings', 'navigate'), 'cached /offline');
  assert.equal(await fire('/offline.js'), 'cached /offline.js');
  // Data, the tracker, styles and other sites are left to the browser: no respondWith at all.
  for (const u of ['/api/stats?site=a.com', '/api/sites', '/app.css', '/dashboard.js', '/js/naDtG_ezhqdNPpfK.js', '/e']) assert.equal(fire(u), null, u);
  assert.equal(fire('/api/me', 'cors', 'POST'), null);
  let other = null;
  on.fetch({ request: { url: 'https://cdn.example.org/x.js', mode: 'cors', method: 'GET' }, respondWith: p => { other = p; } });
  assert.equal(other, null);
});
