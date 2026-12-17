(function () {
  'use strict';
  var s = document.currentScript;
  // A site's own file (/js/<id>.js) arrives with C filled in: d = the site, and false for each
  // measurement turned off in the dashboard. In the shared /js/s.js it stays empty.
  var C = {};
  var endpoint = (s && s.getAttribute('data-api')) || new URL('/e', s.src).href;
  var domain = C.d || (s && s.getAttribute('data-domain')) || location.hostname;
  // A measurement runs unless the dashboard or the tag's data-* attribute turns it off.
  function on(key, attr) { return C[key] !== false && !(s && s.getAttribute(attr) === 'off'); }
  var last;

  // extra: fields for the built-in measurements ($vitals: v, $rage / $dead: c).
  function send(name, props, extra) {
    if (/^localhost$|^127\.|^0\.0\.0\.0$/.test(location.hostname) && !s.hasAttribute('data-allow-local')) return;
    if (localStorage.getItem('analytics_ignore') === 'true') return;
    // w: the browser is driven by automation (Selenium, Playwright...), counted as a bot.
    var msg = { n: name, u: location.href, d: domain, r: document.referrer || null, p: props || null,
      w: navigator.webdriver ? 1 : undefined };
    for (var k in extra) msg[k] = extra[k];
    var body = JSON.stringify(msg);
    if (navigator.sendBeacon) {
      navigator.sendBeacon(endpoint, new Blob([body], { type: 'text/plain' }));
    } else {
      fetch(endpoint, { method: 'POST', body: body, keepalive: true });
    }
  }

  function pageview() {
    if (last === location.pathname) return;
    last = location.pathname;
    send('pageview');
  }

  // Single-page-app support
  var push = history.pushState;
  if (push) {
    history.pushState = function () { push.apply(this, arguments); pageview(); };
    addEventListener('popstate', pageview);
  }

  // Custom events: analytics('Signup'). Calls made before this file loaded wait in analytics.q.
  var queued = (window.analytics && window.analytics.q) || [];
  window.analytics = function (name, props) { send(name, props); };

  // Automatic events, no code needed. Turn them off with data-auto="off" on the script tag.
  // Outbound link clicks and file downloads: one listener for the whole page, so links
  // added later count too. sendBeacon survives the page being left.
  var FILES = /\.(pdf|zip|rar|7z|gz|tar|docx?|xlsx?|pptx?|csv|txt|rtf|odt|ods|epub|mp3|wav|mp4|mov|avi|mkv|dmg|exe|msi|apk|ipa|iso)$/i;
  if (on('links', 'data-auto')) {
    var onLink = function (e) {
      if (e.type === 'auxclick' && e.button !== 1) return;          // middle click opens a new tab
      var a = e.target && e.target.closest && e.target.closest('a[href]');
      if (!a) return;
      var u;
      try { u = new URL(a.href, location.href); } catch (err) { return; }
      if (!/^https?:$/.test(u.protocol)) return;
      var link = u.origin + u.pathname;
      if (FILES.test(u.pathname)) send('File Download', { url: link });
      else if (u.hostname.replace(/^www\./, '') !== location.hostname.replace(/^www\./, '')) send('Outbound Link: Click', { url: link });
    };
    document.addEventListener('click', onLink, true);
    document.addEventListener('auxclick', onLink, true);
  }

  if (document.visibilityState === 'prerender') {
    document.addEventListener('visibilitychange', function f() {
      if (document.visibilityState === 'visible') { pageview(); document.removeEventListener('visibilitychange', f); }
    });
  } else {
    pageview();
  }
  for (var qi = 0; qi < queued.length; qi++) send(queued[qi][0], queued[qi][1]);

  // ---------- Rage clicks and dead clicks ----------
  // Rage: 3 clicks in under a second on the same spot. Dead: a click on something that looks
  // clickable (button, pointer cursor) where nothing at all happens within a second.
  // Only a short description of the element is sent, never what people type.
  function describe(el) {
    var target = el.closest('button, [role=button], [role=link], [role=tab], summary, a') || el;
    var sel = '', node = target;
    for (var depth = 0; node && node.nodeType === 1 && depth < 3; depth++, node = node.parentElement) {
      var part = node.tagName.toLowerCase();
      if (node.id && /^[A-Za-z][\w-]{0,30}$/.test(node.id)) { sel = part + '#' + node.id + (sel ? ' > ' + sel : ''); break; }
      var cls = [].slice.call(node.classList || []).filter(function (c) { return /^[A-Za-z][\w-]{0,30}$/.test(c) && !/\d{3}/.test(c); }).slice(0, 2);
      if (cls.length) part += '.' + cls.join('.');
      sel = part + (sel ? ' > ' + sel : '');
    }
    var text = '';
    if (!target.closest('[data-private], input, textarea, select, [contenteditable]')) {
      text = (target.getAttribute('aria-label') || target.innerText || target.getAttribute('alt') || target.getAttribute('title') || '')
        .replace(/\s+/g, ' ').trim().replace(/\S+@\S+/g, '[email]').replace(/\d{4,}/g, '####').slice(0, 60);
    }
    return { s: sel.slice(0, 200), t: text };
  }
  if (on('clicks', 'data-auto')) {
    var recent = [];
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || t.nodeType !== 1 || !t.closest) return;
      var now = Date.now();
      recent = recent.filter(function (c) { return now - c.t < 1000; });
      recent.push({ t: now, x: e.clientX, y: e.clientY });
      var near = recent.filter(function (c) { return Math.abs(c.x - e.clientX) < 30 && Math.abs(c.y - e.clientY) < 30; });
      // Quick clicks on form fields and options, or to select text, are normal, not rage.
      var calm = t.closest('input, textarea, select, label, option, [contenteditable]') || String(getSelection ? getSelection() : '').length;
      if (near.length === 3 && !calm) send('$rage', null, { c: describe(t) });

      // Dead click: watch for any change for one second.
      if (near.length > 1 || t.closest('a[href], input, textarea, select, label, [contenteditable], video, audio')) return;
      var looks = t.closest('button, [role=button], summary') || getComputedStyle(t).cursor === 'pointer';
      if (!looks || !window.MutationObserver) return;
      var changed = false, href = location.href, y = scrollY;
      var mo = new MutationObserver(function () { changed = true; });
      mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      setTimeout(function () {
        mo.disconnect();
        if (!changed && location.href === href && scrollY === y && document.visibilityState === 'visible') send('$dead', null, { c: describe(t) });
      }, 1000);
    }, true);
  }

  // ---------- Real-user speed (Core Web Vitals) ----------
  // Measured in the visitor's own browser for the page they opened, sent once when they leave it.
  // Turn off with data-speed="off".
  if (on('speed', 'data-speed') && window.PerformanceObserver) {
    var v = {}, firstUrl = location.href, vSent = false;
    // A page opened in a background tab only paints when the tab is shown: its loading times say
    // nothing about speed, so paints after the page was first hidden are left out.
    var hiddenAt = document.visibilityState === 'hidden' ? 0 : Infinity, act = 0;
    addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden' && hiddenAt === Infinity) hiddenAt = performance.now(); }, true);
    var watch = function (type, cb, opts) {
      try {
        var o = new PerformanceObserver(function (list) { list.getEntries().forEach(cb); });
        var cfg = { type: type, buffered: true }; for (var k in opts) cfg[k] = opts[k];
        o.observe(cfg);
      } catch (err) {}
    };
    watch('largest-contentful-paint', function (e) { if (e.startTime < hiddenAt) v.lcp = Math.max(0, e.startTime - act); });
    watch('paint', function (e) { if (e.name === 'first-contentful-paint' && e.startTime < hiddenAt) v.fcp = Math.max(0, e.startTime - act); });
    var cls = 0, win = 0, winStart = 0, winLast = 0;
    watch('layout-shift', function (e) {
      if (e.hadRecentInput) return;
      if (win && e.startTime - winLast < 1000 && e.startTime - winStart < 5000) { win += e.value; winLast = e.startTime; }
      else { win = e.value; winStart = winLast = e.startTime; }
      if (win > cls) cls = win;
      v.cls = cls;
    });
    watch('event', function (e) { if (e.interactionId && !(e.duration <= v.inp)) v.inp = e.duration; }, { durationThreshold: 16 });
    try {
      var nav = performance.getEntriesByType('navigation')[0];
      act = (nav && nav.activationStart) || 0;   // prerendered pages count from when they were shown
      if (nav && nav.responseStart > 0) v.ttfb = Math.max(0, nav.responseStart - act);
    } catch (err) {}
    var flush = function () {
      if (vSent || (v.lcp == null && v.fcp == null)) return;
      vSent = true;
      var out = {};
      for (var k in v) out[k] = k === 'cls' ? Math.round(v[k] * 1000) / 1000 : Math.round(v[k]);
      send('$vitals', null, { v: out, u: firstUrl });   // the page that was loaded, even after SPA navigation
    };
    addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') flush(); });
    addEventListener('pagehide', flush);
  }

  // 404 pages: put the same script tag on your "page not found" page with data-404 added.
  if (s && s.hasAttribute('data-404')) send('404', { path: location.pathname });
})();
