(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var siteSel = $('site'), periodSel = $('period');

  function fmtNum(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(n);
  }
  function fmtDur(s) {
    if (!s) return '0s';
    var m = Math.floor(s / 60), r = s % 60;
    return m ? m + 'm ' + r + 's' : r + 's';
  }

  // Build DOM with textContent only (labels come from visitors, never use innerHTML).
  function list(id, rows) {
    var el = $(id); el.textContent = '';
    if (!rows.length) { var e = document.createElement('div'); e.className = 'empty'; e.textContent = 'No data yet'; el.appendChild(e); return; }
    var max = rows[0].visitors || 1;
    rows.forEach(function (r) {
      var row = document.createElement('div'); row.className = 'row';
      var fill = document.createElement('div'); fill.className = 'fill'; fill.style.width = (r.visitors / max * 100) + '%';
      var label = document.createElement('span'); label.textContent = r.label; label.title = r.label;
      var n = document.createElement('span'); n.className = 'n'; n.textContent = fmtNum(r.visitors);
      row.append(fill, label, n); el.appendChild(row);
    });
  }

  function svg(tag, attrs) {
    var e = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }

  function chart(series) {
    var box = $('chart'); box.textContent = '';
    var W = 1000, H = 240, P = { l: 40, r: 28, t: 12, b: 26 };
    var s = svg('svg', { viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', role: 'img', 'aria-label': 'Visitors over time' });
    var cs = getComputedStyle(document.documentElement);
    var accent = cs.getPropertyValue('--accent').trim(), line = cs.getPropertyValue('--line').trim(), muted = cs.getPropertyValue('--muted').trim();
    if (!series.length) {
      var t = svg('text', { x: W / 2, y: H / 2, 'text-anchor': 'middle', fill: muted, 'font-size': 14 }); t.textContent = 'No data for this period';
      s.appendChild(t); box.appendChild(s); return;
    }
    var raw = Math.max.apply(null, series.map(function (d) { return d.visitors; }));
    var max = Math.max(2, Math.ceil(raw / 2) * 2); // even number so the middle gridline is a whole number
    var iw = W - P.l - P.r, ih = H - P.t - P.b;
    var x = function (i) { return P.l + (series.length === 1 ? iw / 2 : i * iw / (series.length - 1)); };
    var y = function (v) { return P.t + ih - v / max * ih; };
    [0, 0.5, 1].forEach(function (f) {
      var yy = P.t + ih - f * ih;
      s.appendChild(svg('line', { x1: P.l, x2: W - P.r, y1: yy, y2: yy, stroke: line, 'stroke-width': 1 }));
      var lab = svg('text', { x: P.l - 6, y: yy + 4, 'text-anchor': 'end', fill: muted, 'font-size': 11 }); lab.textContent = fmtNum(Math.round(max * f));
      s.appendChild(lab);
    });
    var pts = series.map(function (d, i) { return x(i) + ',' + y(d.visitors); });
    s.appendChild(svg('polygon', { points: x(0) + ',' + (P.t + ih) + ' ' + pts.join(' ') + ' ' + x(series.length - 1) + ',' + (P.t + ih), fill: accent, opacity: 0.12 }));
    s.appendChild(svg('polyline', { points: pts.join(' '), fill: 'none', stroke: accent, 'stroke-width': 2.5, 'vector-effect': 'non-scaling-stroke' }));
    var step = Math.ceil(series.length / 8);
    series.forEach(function (d, i) {
      var c = svg('circle', { cx: x(i), cy: y(d.visitors), r: 3, fill: accent });
      var tip = svg('title', {}); tip.textContent = d.t + ': ' + d.visitors + ' visitors, ' + d.pageviews + ' pageviews';
      c.appendChild(tip); s.appendChild(c);
      if (i % step === 0) {
        var lab = svg('text', { x: x(i), y: H - 6, 'text-anchor': 'middle', fill: muted, 'font-size': 11 });
        lab.textContent = d.t.length > 10 ? d.t.slice(11) : d.t.slice(5);
        s.appendChild(lab);
      }
    });
    box.appendChild(s);
  }

  // fetch() wrapper: JSON in/out, sends the user to /login when the session has expired.
  function api(path, opts) {
    opts = opts || {};
    if (opts.body) opts.headers = { 'Content-Type': 'application/json' };
    return fetch(path, opts).then(function (r) {
      if (r.status === 401) { location.href = '/login'; throw new Error('Not logged in'); }
      return r.json().then(function (d) {
        if (!r.ok) throw new Error(d.error || 'Something went wrong');
        return d;
      });
    });
  }

  function showAddSite(show, required) {
    $('add-site').classList.toggle('hidden', !show);
    $('add-site-cancel').classList.toggle('hidden', !!required);
    $('add-site-error').textContent = '';
    if (show) $('new-domain').focus();
  }

  function load() {
    var site = siteSel.value; if (!site) return;
    $('snippet').textContent = '<script defer data-domain="' + site + '" src="' + location.origin + '/js/s.js"></script>';
    api('/api/stats?site=' + encodeURIComponent(site) + '&period=' + periodSel.value).then(function (d) {
      $('k-visitors').textContent = fmtNum(d.visitors);
      $('k-pageviews').textContent = fmtNum(d.pageviews);
      $('k-bounce').textContent = d.bounce_rate + '%';
      $('k-duration').textContent = fmtDur(d.visit_duration);
      $('realtime').textContent = d.realtime;
      $('site-status').textContent = d.pageviews ? '' : 'Waiting for the first pageview. Add the snippet, then open your site.';
      chart(d.series);
      ['sources', 'pages', 'countries', 'devices', 'browsers', 'os', 'goals'].forEach(function (k) { list(k, d[k]); });
    });
  }

  function loadSites(select) {
    return api('/api/sites').then(function (sites) {
      siteSel.textContent = '';
      var none = !sites.length;
      ['stats', 'live-box', 'site', 'period', 'add-site-btn'].forEach(function (id) { $(id).classList.toggle('hidden', none); });
      if (none) { showAddSite(true, true); return; }
      showAddSite(false);
      sites.forEach(function (s) { var o = document.createElement('option'); o.value = o.textContent = s; siteSel.appendChild(o); });
      var saved = select || localStorage.getItem('site');
      if (saved && sites.indexOf(saved) !== -1) siteSel.value = saved;
      load();
    });
  }

  api('/api/me').then(function (me) { $('me').textContent = me.email; loadSites(); });

  siteSel.addEventListener('change', function () { localStorage.setItem('site', siteSel.value); load(); });
  periodSel.addEventListener('change', load);
  $('add-site-btn').addEventListener('click', function () { showAddSite(true); });
  $('add-site-cancel').addEventListener('click', function () { showAddSite(false); });
  $('add-site-form').addEventListener('submit', function (e) {
    e.preventDefault();
    api('/api/sites', { method: 'POST', body: JSON.stringify({ domain: $('new-domain').value }) })
      .then(function (d) { $('new-domain').value = ''; localStorage.setItem('site', d.domain); return loadSites(d.domain); })
      .catch(function (err) { $('add-site-error').textContent = err.message; });
  });
  $('delete-site').addEventListener('click', function () {
    var site = siteSel.value;
    if (!site || !confirm('Remove ' + site + ' and delete all its data? This cannot be undone.')) return;
    api('/api/sites?domain=' + encodeURIComponent(site), { method: 'DELETE' }).then(function () { loadSites(); });
  });
  $('logout').addEventListener('click', function () {
    api('/api/logout', { method: 'POST' }).then(function () { location.href = '/login'; });
  });
  setInterval(function () { if (!document.hidden) load(); }, 30000);
})();
