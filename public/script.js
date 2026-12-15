(function () {
  'use strict';
  var s = document.currentScript;
  var endpoint = (s && s.getAttribute('data-api')) || new URL('/e', s.src).href;
  var domain = (s && s.getAttribute('data-domain')) || location.hostname;
  var last;

  function send(name, props) {
    if (/^localhost$|^127\.|^0\.0\.0\.0$/.test(location.hostname) && !s.hasAttribute('data-allow-local')) return;
    if (localStorage.getItem('analytics_ignore') === 'true') return;
    // w: the browser is driven by automation (Selenium, Playwright...), counted as a bot.
    var body = JSON.stringify({ n: name, u: location.href, d: domain, r: document.referrer || null, p: props || null,
      w: navigator.webdriver ? 1 : undefined });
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

  // Custom events: analytics('Signup')
  window.analytics = function (name, props) { send(name, props); };

  // Automatic events, no code needed. Turn them off with data-auto="off" on the script tag.
  // Outbound link clicks and file downloads: one listener for the whole page, so links
  // added later count too. sendBeacon survives the page being left.
  var FILES = /\.(pdf|zip|rar|7z|gz|tar|docx?|xlsx?|pptx?|csv|txt|rtf|odt|ods|epub|mp3|wav|mp4|mov|avi|mkv|dmg|exe|msi|apk|ipa|iso)$/i;
  if (!s || s.getAttribute('data-auto') !== 'off') {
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

  // 404 pages: put the same script tag on your "page not found" page with data-404 added.
  if (s && s.hasAttribute('data-404')) send('404', { path: location.pathname });
})();
