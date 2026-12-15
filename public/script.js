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

  if (document.visibilityState === 'prerender') {
    document.addEventListener('visibilitychange', function f() {
      if (document.visibilityState === 'visible') { pageview(); document.removeEventListener('visibilitychange', f); }
    });
  } else {
    pageview();
  }
})();
