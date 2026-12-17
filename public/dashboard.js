(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;   // visitor data is only ever set as text
    return e;
  };
  const SVG = 'http://www.w3.org/2000/svg';
  const svg = (tag, attrs) => {
    const e = document.createElementNS(SVG, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  };

  // ---------- Formatting ----------
  const fmtNum = n => n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M'
    : n >= 1e4 ? Math.round(n / 1e3) + 'k' : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k' : String(n);
  const fmtDur = s => {
    s = Math.round(s || 0);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    return m < 60 ? m + 'm ' + (s % 60) + 's' : Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  };
  const METRICS = [
    { key: 'visitors', label: 'Unique visitors', fmt: fmtNum },
    { key: 'visits', label: 'Total visits', fmt: fmtNum },
    { key: 'pageviews', label: 'Pageviews', fmt: fmtNum },
    { key: 'views_per_visit', label: 'Views per visit', fmt: n => String(Math.round(n * 100) / 100), decimal: true },
    { key: 'bounce_rate', label: 'Bounce rate', fmt: n => n + '%', lowerIsBetter: true },
    { key: 'visit_duration', label: 'Visit duration', fmt: fmtDur },
  ];
  const metricOf = k => METRICS.find(m => m.key === k) || METRICS[0];

  const regionNames = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(['en'], { type: 'region' }) : null;
  const countryName = c => { try { return (regionNames && /^[A-Z]{2}$/.test(c) && regionNames.of(c)) || c; } catch { return c; } };
  const flag = c => /^[A-Z]{2}$/.test(c) ? String.fromCodePoint(...[...c].map(ch => 0x1F1A5 + ch.charCodeAt(0))) : '🌐';

  // ---------- Dates (all in the viewer's local time) ----------
  const pad = n => String(n).padStart(2, '0');
  const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const parse = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return ymd(d); };
  const today = () => ymd(new Date());
  const monthStart = (s, delta = 0) => { const d = parse(s); return ymd(new Date(d.getFullYear(), d.getMonth() + delta, 1)); };
  const monthEnd = s => { const d = parse(s); return ymd(new Date(d.getFullYear(), d.getMonth() + 1, 0)); };
  const daysBetween = (a, b) => Math.round((parse(b) - parse(a)) / 864e5) + 1;
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const fmtDay = (s, year) => { const d = parse(s); return d.getDate() + ' ' + MONTHS[d.getMonth()] + (year ? ' ' + d.getFullYear() : ''); };

  const PRESETS = [
    { key: 'today', label: 'Today', range: t => [t, t] },
    { key: 'yesterday', label: 'Yesterday', range: t => [addDays(t, -1), addDays(t, -1)] },
    { key: '7d', label: 'Last 7 days', range: t => [addDays(t, -6), t] },
    { key: '30d', label: 'Last 30 days', range: t => [addDays(t, -29), t] },
    { key: 'month', label: 'This month', range: t => [monthStart(t), t] },
    { key: 'lastmonth', label: 'Last month', range: t => [monthStart(t, -1), monthEnd(monthStart(t, -1))] },
    { key: '12mo', label: 'Last 12 months', range: t => [monthStart(t, -11), t] },
  ];

  // ---------- State (kept in the URL so reload and sharing keep the view) ----------
  const qs = new URLSearchParams(location.search);
  const state = { site: qs.get('site') || localStorage.getItem('site') || '', from: '', to: '',
    filters: {}, metric: qs.get('metric') || 'visitors', tabs: {}, expanded: {},
    prop: null, funnels: [], funnel: null, editingFunnel: false, tv: qs.get('tv') === '1' };
  try { const f = JSON.parse(qs.get('filters') || '{}'); if (f && typeof f === 'object') state.filters = f; } catch {}
  {
    const p = PRESETS.find(x => x.key === (qs.get('period') || 'today'));
    const r = p ? p.range(today()) : PRESETS[0].range(today());
    const valid = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
    state.from = valid(qs.get('from')) ? qs.get('from') : r[0];
    state.to = valid(qs.get('to')) ? qs.get('to') : r[1];
  }

  function saveUrl() {
    const p = new URLSearchParams();
    if (state.site) p.set('site', state.site);
    const preset = currentPreset();
    if (preset) { if (preset.key !== 'today') p.set('period', preset.key); }
    else { p.set('from', state.from); p.set('to', state.to); }
    if (Object.keys(state.filters).length) p.set('filters', JSON.stringify(state.filters));
    if (state.metric !== 'visitors') p.set('metric', state.metric);
    if (state.tv) p.set('tv', '1');
    history.replaceState(null, '', p.toString() ? '?' + p : location.pathname);
  }

  const currentPreset = () => PRESETS.find(p => { const r = p.range(today()); return r[0] === state.from && r[1] === state.to; });

  // ---------- API ----------
  // A shared link (/share/<secret>) shows one site read-only through /api/public/<secret>/...
  const SHARE = document.body.dataset.share || null;
  const SHARED_SITE = document.body.dataset.site || null;
  const endpoint = (kind, site) => SHARE
    ? `/api/public/${SHARE}/${kind}?`
    : `/api/${kind}?site=${encodeURIComponent(site)}&`;
  function api(path, opts = {}) {
    if (opts.body) opts.headers = { 'Content-Type': 'application/json' };
    return fetch(path, opts).then(r => {
      if (r.status === 401) { location.href = '/login'; throw new Error('Not logged in'); }
      return r.json().then(d => { if (!r.ok) throw Object.assign(new Error(d.error || 'Something went wrong'), { status: r.status, data: d }); return d; });
    });
  }

  // ---------- Date picker ----------
  function renderRange() {
    const p = currentPreset();
    const sameYear = parse(state.from).getFullYear() === parse(state.to).getFullYear();
    $('range-btn').textContent = p ? p.label : state.from === state.to ? fmtDay(state.from, true)
      : fmtDay(state.from, !sameYear) + ' – ' + fmtDay(state.to, true);
    $('next').disabled = state.to >= today();
    const box = $('presets'); box.textContent = '';
    for (const pr of PRESETS) {
      const b = el('button', 'opt' + (p && p.key === pr.key ? ' on' : ''), pr.label);
      b.type = 'button'; b.setAttribute('role', 'menuitem');
      b.addEventListener('click', () => { [state.from, state.to] = pr.range(today()); closeMenu(); refresh(); });
      box.appendChild(b);
    }
    $('custom-from').value = state.from; $('custom-to').value = state.to;
    $('custom-from').max = $('custom-to').max = today();
  }
  const openMenu = () => { $('range-menu').classList.remove('hidden'); $('range-btn').setAttribute('aria-expanded', 'true'); };
  const closeMenu = () => { $('range-menu').classList.add('hidden'); $('range-btn').setAttribute('aria-expanded', 'false'); };
  $('range-btn').addEventListener('click', e => { e.stopPropagation(); $('range-menu').classList.contains('hidden') ? openMenu() : closeMenu(); });
  $('range-menu').addEventListener('click', e => e.stopPropagation());
  document.addEventListener('click', closeMenu);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });
  $('custom-form').addEventListener('submit', e => {
    e.preventDefault();
    let a = $('custom-from').value, b = $('custom-to').value;
    if (!a || !b) return;
    if (a > b) [a, b] = [b, a];
    state.from = a; state.to = b; closeMenu(); refresh();
  });
  function shift(dir) {
    const wholeMonths = state.from === monthStart(state.from) && (state.to === monthEnd(state.to) || state.to === today()) &&
      monthStart(state.to) === state.from;
    if (wholeMonths) {
      state.from = monthStart(state.from, dir);
      state.to = monthEnd(state.from);
    } else {
      const n = daysBetween(state.from, state.to) * dir;
      state.from = addDays(state.from, n); state.to = addDays(state.to, n);
    }
    refresh();
  }
  $('prev').addEventListener('click', () => shift(-1));
  $('next').addEventListener('click', () => shift(1));

  // ---------- Filters ----------
  const FILTER_OF = { channels: 'channel', sources: 'source', campaigns: 'campaign', pages: 'page', entry_pages: 'page',
    exit_pages: 'page', countries: 'country', regions: 'region', cities: 'city', map: 'country', devices: 'device', browsers: 'browser', os: 'os', goals: 'goal' };
  const FILTER_NAMES = { channel: 'Channel', source: 'Source', campaign: 'Campaign', page: 'Page', country: 'Country', region: 'Region', city: 'City',
    device: 'Device', browser: 'Browser', os: 'OS', goal: 'Goal' };

  function renderChips() {
    const box = $('chips'); box.textContent = '';
    for (const [k, v] of Object.entries(state.filters)) {
      const chip = el('span', 'chip');
      chip.append((FILTER_NAMES[k] || k.slice(5)) + ' is ', el('b', null, k === 'country' ? countryName(v) : v));
      const x = el('button', null, '×'); x.type = 'button'; x.setAttribute('aria-label', 'Remove filter ' + (FILTER_NAMES[k] || k.slice(5)));
      x.addEventListener('click', () => { delete state.filters[k]; refresh(); });
      chip.appendChild(x); box.appendChild(chip);
    }
    if (Object.keys(state.filters).length > 1) {
      const clear = el('button', 'ghost', 'Clear all'); clear.type = 'button';
      clear.addEventListener('click', () => { state.filters = {}; refresh(); });
      box.appendChild(clear);
    }
  }

  // ---------- KPIs ----------
  function renderKpis(d) {
    const box = $('kpis'); box.textContent = '';
    for (const m of METRICS) {
      const b = el('button', 'kpi'); b.type = 'button'; b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(m.key === state.metric));
      b.append(el('span', 'label', m.label), el('span', 'value', m.fmt(d[m.key])));
      const c = d.changes[m.key];
      let cls = 'delta', txt;
      if (c === null) txt = 'new';
      else if (c === 0) txt = 'no change';
      else {
        const up = c > 0;
        txt = (up ? '▲ ' : '▼ ') + Math.abs(c) + '%';
        cls += (up !== !!m.lowerIsBetter) ? ' good' : ' bad';
      }
      const delta = el('span', cls, txt); delta.title = 'Compared with the previous ' + d.days + (d.days === 1 ? ' day' : ' days');
      b.appendChild(delta);
      b.addEventListener('click', () => { state.metric = m.key; saveUrl(); renderKpis(d); chart(d); });
      box.appendChild(b);
    }
  }

  // ---------- Chart ----------
  function niceMax(raw, decimal) {
    if (!raw) return decimal ? 1 : 2;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    for (const f of [1, 2, 4, 5, 10]) {
      const v = f * mag;
      if (v >= raw && (decimal || Number.isInteger(v / 2))) return v;
    }
    return 10 * mag;
  }
  function bucketLabel(t, bucket, long) {
    if (bucket === 'hour') return long ? fmtDay(t.slice(0, 10), true) + ', ' + t.slice(11) : t.slice(11);
    if (bucket === 'month') { const [y, m] = t.split('-'); return MONTHS[m - 1] + (long ? ' ' + y : " '" + y.slice(2)); }
    return fmtDay(t, long);
  }

  let lastData = null;
  function chart(d) {
    lastData = d;
    const m = metricOf(state.metric);
    $('chart-title').textContent = m.label;
    const box = $('chart'); box.textContent = '';
    const W = Math.max(box.clientWidth, 300), H = box.clientHeight || 260;
    const P = { l: 44, r: 16, t: 14, b: 28 };
    const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', tabindex: '0',
      'aria-label': `${m.label} over time. Use the arrow keys to read values.` });
    const cs = getComputedStyle(document.documentElement);
    const col = v => cs.getPropertyValue(v).trim();
    const series = d.series, n = series.length;
    const cur = series.map(p => p[m.key]), prev = series.map(p => p.prev[m.key]);
    const max = niceMax(Math.max(0, ...cur.filter(v => v != null), ...prev.filter(v => v != null)), m.decimal);
    const iw = W - P.l - P.r, ih = H - P.t - P.b;
    const x = i => P.l + (n === 1 ? iw / 2 : (i * iw) / (n - 1));
    const y = v => P.t + ih - (v / max) * ih;

    for (const f of [0, 0.5, 1]) {
      const yy = y(max * f);
      s.appendChild(svg('line', { x1: P.l, x2: W - P.r, y1: yy, y2: yy, stroke: col('--line'), 'stroke-width': 1 }));
      const lab = svg('text', { x: P.l - 8, y: yy + 4, 'text-anchor': 'end', fill: col('--muted'), 'font-size': 11 });
      lab.textContent = m.fmt(m.decimal ? Math.round(max * f * 100) / 100 : Math.round(max * f));
      s.appendChild(lab);
    }
    const step = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 90))));
    series.forEach((p, i) => {
      if (i % step) return;
      const lab = svg('text', { x: x(i), y: H - 8, 'text-anchor': i === 0 && n > 1 ? 'start' : 'middle', fill: col('--muted'), 'font-size': 11 });
      lab.textContent = bucketLabel(p.t, d.bucket);
      s.appendChild(lab);
    });

    const defs = svg('defs', {});
    const grad = svg('linearGradient', { id: 'area', x1: 0, y1: 0, x2: 0, y2: 1 });
    grad.append(svg('stop', { offset: 0, 'stop-color': col('--accent'), 'stop-opacity': 0.22 }),
      svg('stop', { offset: 1, 'stop-color': col('--accent'), 'stop-opacity': 0 }));
    defs.appendChild(grad); s.appendChild(defs);

    // Averages are null where there were no visits: draw separate runs with gaps between them.
    const runs = arr => {
      const out = []; let run = [];
      arr.forEach((v, i) => { if (v == null) { if (run.length) out.push(run); run = []; } else run.push(i); });
      if (run.length) out.push(run);
      return out;
    };
    const pts = (arr, idx) => idx.map(i => x(i) + ',' + y(arr[i])).join(' ');
    for (const r of runs(prev)) s.appendChild(svg('polyline', { points: pts(prev, r), fill: 'none', stroke: col('--prev'),
      'stroke-width': 1.5, 'stroke-dasharray': '6 4', 'stroke-linejoin': 'round' }));
    for (const r of runs(cur)) {
      s.appendChild(svg('polygon', { points: `${x(r[0])},${P.t + ih} ${pts(cur, r)} ${x(r[r.length - 1])},${P.t + ih}`, fill: 'url(#area)' }));
      s.appendChild(svg('polyline', { points: pts(cur, r), fill: 'none', stroke: col('--accent'), 'stroke-width': 2,
        'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
    }
    if (n <= 31) cur.forEach((v, i) => { if (v != null) s.appendChild(svg('circle', { cx: x(i), cy: y(v), r: 3, fill: col('--accent') })); });

    // Crosshair + tooltip: snaps to the nearest bucket, works with mouse, touch and keyboard.
    const hair = svg('line', { y1: P.t, y2: P.t + ih, stroke: col('--muted'), 'stroke-width': 1, visibility: 'hidden' });
    const dot = svg('circle', { r: 5, fill: col('--accent'), stroke: col('--card'), 'stroke-width': 2, visibility: 'hidden' });
    s.append(hair, dot);
    const hit = svg('rect', { x: P.l - 10, y: 0, width: iw + 20, height: H, fill: 'transparent' });
    s.appendChild(hit);
    const tip = $('tooltip');
    let active = -1;
    const show = i => {
      active = i = Math.max(0, Math.min(n - 1, i));
      hair.setAttribute('x1', x(i)); hair.setAttribute('x2', x(i)); hair.setAttribute('visibility', 'visible');
      dot.setAttribute('cx', x(i)); dot.setAttribute('cy', y(cur[i] || 0)); dot.setAttribute('visibility', cur[i] == null ? 'hidden' : 'visible');
      tip.textContent = '';
      tip.appendChild(el('div', 'when', bucketLabel(series[i].t, d.bucket, true)));
      const line = (val, label, key) => { const r = el('div', 'line'); r.append(el('i', 'key ' + key), el('b', null, val == null ? 'no visits' : m.fmt(val)), el('span', 'muted', val == null ? '' : label)); return r; };
      tip.append(line(cur[i], m.label.toLowerCase(), 'now'), line(prev[i], 'previous period', 'prev'));
      tip.classList.remove('hidden');
      const box2 = box.getBoundingClientRect(), host = box.parentElement.getBoundingClientRect();
      const left = box2.left - host.left + (x(i) / W) * box2.width;
      const tw = tip.offsetWidth;
      tip.style.left = Math.min(Math.max(left - tw / 2, 8), host.width - tw - 8) + 'px';
      tip.style.top = Math.max(4, box2.top - host.top + (y(cur[i] || 0) / H) * box2.height - tip.offsetHeight - 14) + 'px';
    };
    const hide = () => { active = -1; hair.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); tip.classList.add('hidden'); };
    const fromEvent = e => {
      const r = s.getBoundingClientRect();
      const px = ((e.clientX - r.left) / r.width) * W;
      return n === 1 ? 0 : Math.round(((px - P.l) / iw) * (n - 1));
    };
    s.addEventListener('pointermove', e => show(fromEvent(e)));
    s.addEventListener('pointerleave', hide);
    s.addEventListener('blur', hide);
    s.addEventListener('keydown', e => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault(); show(active < 0 ? n - 1 : active + (e.key === 'ArrowRight' ? 1 : -1));
      }
    });
    box.appendChild(s);

    // Same numbers as a table for screen readers.
    const table = $('chart-table'); table.textContent = '';
    const head = el('tr'); head.append(el('th', null, 'Period'), el('th', null, m.label), el('th', null, 'Previous period'));
    table.appendChild(head);
    series.forEach((p, i) => { const r = el('tr'); r.append(el('td', null, bucketLabel(p.t, d.bucket, true)), el('td', null, cur[i] == null ? '–' : m.fmt(cur[i])), el('td', null, prev[i] == null ? '–' : m.fmt(prev[i]))); table.appendChild(r); });
  }
  let resizeTimer;
  window.addEventListener('themechange', () => lastData && chart(lastData));

  // ---------- Breakdown panels ----------
  const EMPTY = {
    campaigns: 'No campaign visits yet. Add ?utm_campaign=name to the links you share.',
    goals: 'No goals yet. Call analytics(\'Signup\') from your site to track one.',
    regions: 'No region data for this period yet.',
    cities: 'No city data for this period yet.',
  };

  // ---------- Funnels ----------
  function loadFunnels(select) {
    state.editingFunnel = false;
    return api(endpoint('funnels', state.site)).then(list => {
      state.funnels = list;
      const want = select || state.funnel;
      state.funnel = list.some(f => f.id === want) ? want : list.length ? list[0].id : null;
    });
  }
  const stepText = st => (st.type === 'goal' ? 'Goal: ' : 'Visit ') + st.value;
  const goalsPanel = () => document.querySelector('.panel[data-panel=goals]');

  function renderFunnels(list, d) {
    if (state.editingFunnel) return renderFunnelForm(list, d);
    const tools = el('div', 'panel-tools');
    if (state.funnels.length) {
      const sel = el('select'); sel.setAttribute('aria-label', 'Funnel');
      for (const f of state.funnels) { const o = el('option', null, f.name); o.value = f.id; sel.appendChild(o); }
      sel.value = String(state.funnel);
      sel.addEventListener('change', () => { state.funnel = Number(sel.value); load(); });
      tools.appendChild(sel);
    }
    const add = el('button', 'ghost funnel-admin', '+ New funnel'); add.type = 'button';
    add.addEventListener('click', () => { state.editingFunnel = true; renderPanel(goalsPanel(), d); });
    tools.appendChild(add);
    if (state.funnel) {
      const del = el('button', 'ghost danger funnel-admin', 'Delete'); del.type = 'button';
      del.addEventListener('click', () => {
        const f = state.funnels.find(x => x.id === state.funnel);
        if (!f || !confirm(`Delete the funnel "${f.name}"?`)) return;
        api('/api/funnels?id=' + f.id, { method: 'DELETE' }).then(() => { state.funnel = null; return loadFunnels(); }).then(load);
      });
      tools.appendChild(del);
    }
    list.appendChild(tools);

    if (!state.funnels.length) {
      list.appendChild(el('div', 'empty', 'A funnel shows how many visitors go through a set of steps in order, e.g. Home → Pricing → Signup, and where they drop off.'));
      return;
    }
    const f = d.funnel;
    if (!f || f.id !== state.funnel) return;
    const first = f.steps[0].visitors;
    const box = el('div', 'funnel');
    f.steps.forEach((st, i) => {
      if (i) {
        const lost = f.steps[i - 1].visitors - st.visitors;
        const pct = f.steps[i - 1].visitors ? Math.round((lost / f.steps[i - 1].visitors) * 100) : 0;
        box.appendChild(el('div', 'drop', lost > 0 ? `↓ ${fmtNum(lost)} dropped off (${pct}%)` : '↓ no drop-off'));
      }
      const row = el('div', 'row static');
      const fill = el('span', 'fill'); fill.style.width = (first ? (st.visitors / first) * 100 : 0) + '%';
      const name = el('span', 'name');
      name.append(el('span', 'step-num', String(i + 1)), el('span', null, stepText(st)));
      const cols = el('span', 'cols');
      cols.append(el('span', null, fmtNum(st.visitors)), el('span', 'sub', (first ? Math.round((st.visitors / first) * 100) : 0) + '%'));
      row.append(fill, name, cols);
      box.appendChild(row);
    });
    const last = f.steps[f.steps.length - 1].visitors;
    const summary = el('div', 'funnel-summary');
    summary.append(el('span', 'muted', 'Conversion rate'), el('b', null, (first ? Math.round((last / first) * 1000) / 10 : 0) + '%'),
      el('span', 'muted', `${fmtNum(last)} of ${fmtNum(first)} visitors completed every step`));
    box.appendChild(summary);
    list.appendChild(box);
  }

  function renderFunnelForm(list, d) {
    // Suggestions: this period's pages and goals.
    const opts = $('step-options'); opts.textContent = '';
    for (const r of (d.pages || []).slice(0, 30)) { const o = el('option'); o.value = r.label; opts.appendChild(o); }
    for (const r of d.goals || []) { const o = el('option'); o.value = r.label; opts.appendChild(o); }

    const form = el('form', 'funnel-form');
    const nameIn = el('input'); nameIn.type = 'text'; nameIn.placeholder = 'Funnel name, e.g. Signup flow'; nameIn.required = true; nameIn.maxLength = 60;
    const steps = el('div', 'steps');
    const addStep = (type = 'page', value = '') => {
      const row = el('div', 'step-row');
      const num = el('span', 'step-num');
      const t = el('select'); t.setAttribute('aria-label', 'Step type');
      for (const [v, label] of [['page', 'Page visit'], ['goal', 'Goal']]) { const o = el('option', null, label); o.value = v; t.appendChild(o); }
      t.value = type;
      const v = el('input'); v.type = 'text'; v.required = true; v.value = value; v.setAttribute('list', 'step-options');
      const ph = () => { v.placeholder = t.value === 'page' ? '/pricing  (use /blog/* for a section)' : 'Goal name, e.g. Signup'; };
      ph(); t.addEventListener('change', ph);
      const rm = el('button', 'ghost icon', '×'); rm.type = 'button'; rm.setAttribute('aria-label', 'Remove step');
      rm.addEventListener('click', () => { if (steps.children.length > 2) { row.remove(); renumber(); } });
      row.append(num, t, v, rm);
      steps.appendChild(row);
      renumber();
    };
    const renumber = () => [...steps.children].forEach((r, i) => { r.firstChild.textContent = String(i + 1); });
    addStep('page', '/'); addStep('page', '');
    const more = el('button', 'ghost', '+ Add step'); more.type = 'button';
    more.addEventListener('click', () => { if (steps.children.length < 8) addStep(); });
    const err = el('p', 'error'); err.setAttribute('role', 'alert');
    const save = el('button', 'primary', 'Save funnel'); save.type = 'submit';
    const cancel = el('button', 'ghost', 'Cancel'); cancel.type = 'button';
    cancel.addEventListener('click', () => { state.editingFunnel = false; renderPanel(goalsPanel(), d); });
    const actions = el('div', 'form-actions'); actions.append(more, el('span', 'spacer'), cancel, save);
    form.append(nameIn, steps, err, actions);
    form.addEventListener('submit', e => {
      e.preventDefault();
      const body = { site: state.site, name: nameIn.value,
        steps: [...steps.children].map(r => ({ type: r.children[1].value, value: r.children[2].value.trim() })) };
      api('/api/funnels', { method: 'POST', body: JSON.stringify(body) })
        .then(f => loadFunnels(f.id)).then(() => { state.tabs.goals = 'funnels'; load(); })
        .catch(e2 => { err.textContent = e2.message; });
    });
    list.appendChild(form);
    nameIn.focus();
  }

  // ---------- World map ----------
  let world = null;
  const getWorld = () => world || (world = fetch('/world.json').then(r => r.json()));
  function renderMap(list, d) {
    const rows = (d.map || []).filter(r => /^[A-Z]{2}$/.test(r.label));
    const by = new Map(rows.map(r => [r.label, r.visitors]));
    const max = Math.max(1, ...rows.map(r => r.visitors));
    // Sequential scale: one hue, 5 steps from a light wash to the full accent.
    const STEPS = [30, 48, 65, 82, 100];
    const step = v => STEPS[Math.min(4, Math.floor((v / max) * 5 - 1e-9))];
    const fillFor = v => `color-mix(in oklab, var(--accent) ${step(v)}%, var(--card))`;
    const wrap = el('div', 'map');
    list.appendChild(wrap);
    getWorld().then(wd => {
      const s = svg('svg', { viewBox: `0 0 ${wd.w} ${wd.h}`, role: 'img', 'aria-label': 'Visitors by country on a world map' });
      const tip = list.parentElement.querySelector('.map-tip');
      for (const [iso, name, path] of wd.countries) {
        const v = by.get(iso) || 0;
        const p = svg('path', { d: path, class: v ? 'land on' : 'land' });
        if (v) {
          p.style.fill = fillFor(v);
          p.setAttribute('tabindex', '0');
          p.setAttribute('aria-label', `${countryName(iso)}: ${v} visitors`);
          const showTip = e => {
            tip.textContent = '';
            const line = el('div', 'line');
            line.append(el('span', 'flag', flag(iso)), el('b', null, fmtNum(v)), el('span', 'muted', (v === 1 ? 'visitor from ' : 'visitors from ') + countryName(iso)));
            tip.appendChild(line);
            tip.classList.remove('hidden');
            const host = list.parentElement.getBoundingClientRect();
            const r = e && e.clientX != null ? { x: e.clientX, y: e.clientY } : (() => { const b = p.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top }; })();
            tip.style.left = Math.min(Math.max(r.x - host.left - tip.offsetWidth / 2, 8), host.width - tip.offsetWidth - 8) + 'px';
            tip.style.top = Math.max(8, r.y - host.top - tip.offsetHeight - 14) + 'px';
          };
          p.addEventListener('pointermove', showTip);
          p.addEventListener('focus', () => showTip());
          const hideTip = () => tip.classList.add('hidden');
          p.addEventListener('pointerleave', hideTip);
          p.addEventListener('blur', hideTip);
          p.addEventListener('click', () => { state.filters.country = iso; refresh(); });
          p.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); state.filters.country = iso; refresh(); } });
        } else {
          const t = svg('title', {}); t.textContent = name || ''; p.appendChild(t);
        }
        s.appendChild(p);
      }
      wrap.appendChild(s);
      // Legend: the five steps with the visitor counts they stand for.
      const legend = el('div', 'map-legend');
      legend.appendChild(el('span', 'muted', rows.length ? '1' : 'No visitors yet'));
      if (rows.length) {
        const bar = el('span', 'scale');
        for (const st of STEPS) { const c = el('i'); c.style.background = `color-mix(in oklab, var(--accent) ${st}%, var(--card))`; bar.appendChild(c); }
        legend.append(bar, el('span', 'muted', fmtNum(max) + ' visitors'));
      }
      wrap.appendChild(legend);
    });
  }
  function renderPanel(panel, d) {
    const tabs = [...panel.querySelectorAll('.tabs button')];
    const key = state.tabs[panel.dataset.panel] || tabs[0].dataset.key;
    tabs.forEach(t => t.classList.toggle('on', t.dataset.key === key));
    const list = panel.querySelector('.list'); list.textContent = '';
    if (key === 'map') return renderMap(list, d);
    if (key === 'funnels') return renderFunnels(list, d);
    if (key === 'props') {
      if (!d.prop_keys.length) {
        list.appendChild(el('div', 'empty', 'No properties yet. Send them with a goal: analytics(\'Signup\', { plan: \'Pro\' })'));
        return;
      }
      const tools = el('div', 'panel-tools');
      const sel = el('select'); sel.setAttribute('aria-label', 'Property');
      for (const k of d.prop_keys) { const o = el('option', null, k); o.value = k; sel.appendChild(o); }
      sel.value = d.prop;
      sel.addEventListener('change', () => { state.prop = sel.value; load(); });
      tools.append(el('span', 'muted', 'Property'), sel);
      list.appendChild(tools);
    }
    if (BOT_KEYS[key]) return renderBots(panel, list, key, d);
    const rows = d[key] || [];
    if (!rows.length) { list.appendChild(el('div', 'empty', EMPTY[key] || 'No data for this period')); return; }

    const goal = key === 'goals', props = key === 'props';
    const head = el('div', 'list-head');
    const hc = el('span', 'cols');
    if (goal) hc.append(el('span', null, 'Visitors'), el('span', null, 'Events'), el('span', null, 'Conv.'));
    else if (props) hc.append(el('span', null, 'Visitors'), el('span', null, 'Events'));
    else hc.append(el('span', null, 'Visitors'));
    head.append(el('span', null, { pages: 'Page', entry_pages: 'Entry page', exit_pages: 'Exit page', countries: 'Country', regions: 'Region', cities: 'City',
      channels: 'Channel', sources: 'Source', campaigns: 'Campaign', devices: 'Device', browsers: 'Browser', os: 'OS', goals: 'Goal', props: 'Value' }[key]), hc);
    list.appendChild(head);

    const open = state.expanded[key];
    const max = rows[0].visitors || 1;
    rows.slice(0, open ? 50 : 8).forEach(r => {
      const row = el('button', 'row'); row.type = 'button';
      const filterKey = props ? 'prop:' + d.prop : FILTER_OF[key];
      const label = key === 'countries' ? countryName(r.label) : r.label;
      row.title = 'Filter by ' + label;
      const fill = el('span', 'fill'); fill.style.width = (r.visitors / max) * 100 + '%';
      const name = el('span', 'name');
      if (key === 'countries') name.appendChild(el('span', 'flag', flag(r.label)));
      if (r.country) { const f = el('span', 'flag', flag(r.country)); f.title = countryName(r.country); name.appendChild(f); }
      name.appendChild(el('span', null, label));
      const cols = el('span', 'cols');
      cols.appendChild(el('span', null, fmtNum(r.visitors)));
      if (goal) cols.append(el('span', 'sub', fmtNum(r.events)), el('span', 'sub', r.cr + '%'));
      if (props) cols.appendChild(el('span', 'sub', fmtNum(r.events)));
      row.append(fill, name, cols);
      row.addEventListener('click', () => { state.filters[filterKey] = r.label; refresh(); });
      list.appendChild(row);
    });
    if (rows.length > 8) {
      const more = el('button', 'ghost more', open ? 'Show less' : `Show all ${rows.length}`); more.type = 'button';
      more.addEventListener('click', () => { state.expanded[key] = !open; renderPanel(panel, d); });
      list.appendChild(more);
    }
  }
  // ---------- AI visibility ----------
  const changeTag = c => {
    if (c == null) return el('span', 'ai-change new', 'new');
    if (!c) return el('span', 'ai-change', 'no change');
    return el('span', 'ai-change ' + (c > 0 ? 'up' : 'down'), (c > 0 ? '▲ ' : '▼ ') + Math.abs(c) + '%');
  };
  function aiList(title, rows, key, unit, empty) {
    const box = el('div', 'ai-list');
    box.appendChild(el('h3', null, title));
    if (!rows.length) { box.appendChild(el('p', 'muted small', empty)); return box; }
    const max = rows[0][key] || 1;
    for (const r of rows.slice(0, 6)) {
      const row = el('div', 'row static');
      const fill = el('span', 'fill'); fill.style.width = (r[key] / max) * 100 + '%';
      const cols = el('span', 'cols'); cols.appendChild(el('span', null, fmtNum(r[key])));
      row.append(fill, el('span', 'name', r.label), cols);
      row.title = `${r.label}: ${fmtNum(r[key])} ${unit}`;
      box.appendChild(row);
    }
    return box;
  }
  // Why an AI bot came, in the order the orbit draws them (inside -> outside).
  const AI_PURPOSES = [
    ['live', 'Live answers', 'opened a page to answer someone'],
    ['search', 'AI search', 'indexing for AI search'],
    ['training', 'Training', 'collecting text to train AI'],
  ];
  const AI_GONE_DAYS = 14;
  const daysSince = ms => Math.floor((Date.now() - ms) / 864e5);
  const agoText = ms => {
    const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
    return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
  };

  // The AI orbit: your site in the middle, every AI crawler a planet on the ring of why it came.
  // Bigger planet = more reads; a dashed outline = it used to come and stopped. Planets drift
  // slowly (paused on hover, off for reduced motion); labels always sit on the outer side.
  let orbitRaf = 0;
  function renderOrbit(ai) {
    cancelAnimationFrame(orbitRaf);
    const wrap = el('div', 'ai-orbit');
    const W = 480, H = 340, CX = W / 2, CY = H / 2, R = { live: 58, search: 98, training: 138 };
    const SPEED = { live: 2 * Math.PI / 140, search: -2 * Math.PI / 220, training: 2 * Math.PI / 320 };   // radians per second
    const total = ai.crawlers.reduce((n, c) => n + c.visits, 0);
    const small = matchMedia('(max-width: 600px)').matches;
    const root = svg('svg', { viewBox: small ? `-40 -6 ${W + 80} ${H + 12}` : `0 0 ${W} ${H}`, role: 'img',
      'aria-label': `${ai.crawlers.length} AI crawlers, ${total} page reads in this period` });
    for (const [k] of AI_PURPOSES) root.appendChild(svg('circle', { cx: CX, cy: CY, r: R[k], class: 'orbit-ring' }));
    root.appendChild(svg('circle', { cx: CX, cy: CY, r: 32, class: 'orbit-glow' }));
    root.appendChild(svg('circle', { cx: CX, cy: CY, r: 22, class: 'orbit-sun' }));
    const sunText = svg('text', { x: CX, y: CY, class: 'orbit-sun-text', 'text-anchor': 'middle', 'dominant-baseline': 'central' });
    sunText.textContent = (state.site || '?').replace(/^www\./, '')[0].toUpperCase();
    root.appendChild(sunText);

    const read = el('p', 'orbit-read', 'Point at a planet to see who it is.');
    const idle = read.textContent;
    const max = Math.max(1, ...ai.crawlers.map(c => c.visits));
    const startDeg = { live: -60, search: 15, training: 95 };
    // Small screens shrink the drawing, so the labels get a bigger font to stay readable.
    const fs = small ? 18 : 10.5;
    const planets = [];
    for (const [k, name, why] of AI_PURPOSES) {
      const list = ai.crawlers.filter(c => c.purpose === k).slice(0, 8);
      list.forEach((c, i) => {
        const gone = !c.visits;
        const r = gone ? 6 : 6 + 11 * Math.sqrt(c.visits / max);
        const g = svg('g', { class: `orbit-planet ${k}${gone ? ' gone' : ''}`, tabindex: '0' });
        g.appendChild(svg('circle', { r: Math.max(r + 6, 16), class: 'orbit-hit' }));
        g.appendChild(svg('circle', { r, class: 'orbit-body' }));
        const t = svg('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central', class: 'orbit-label', 'font-size': fs });
        t.textContent = c.label; g.appendChild(t);
        const say = () => {
          read.textContent = gone ? `${c.label} (${name}) hasn't come for ${daysSince(c.last_seen)} days.`
            : `${c.label} · ${fmtNum(c.visits)} read${c.visits === 1 ? '' : 's'} · ${why} · last came ${agoText(c.last_seen)}`;
        };
        g.addEventListener('mouseenter', say); g.addEventListener('focus', say);
        g.addEventListener('mouseleave', () => { read.textContent = idle; }); g.addEventListener('blur', () => { read.textContent = idle; });
        root.appendChild(g);
        planets.push({ g, t, r, R: R[k], speed: SPEED[k], a0: (startDeg[k] + (360 / list.length) * i) * Math.PI / 180, hw: c.label.length * fs * 0.29 });
      });
    }
    const place = sec => {
      for (const p of planets) {
        const a = p.a0 + p.speed * sec, cos = Math.cos(a), sin = Math.sin(a);
        p.g.setAttribute('transform', `translate(${(CX + p.R * cos).toFixed(1)} ${(CY + p.R * sin).toFixed(1)})`);
        // Label just outside the planet, pushed outward from the sun.
        p.t.setAttribute('x', (cos * (p.r + 6 + p.hw)).toFixed(1));
        p.t.setAttribute('y', (sin * (p.r + fs)).toFixed(1));
      }
    };
    let sec = 0, last = 0, held = false;
    place(0);
    wrap.addEventListener('mouseenter', () => { held = true; }); wrap.addEventListener('mouseleave', () => { held = false; });
    wrap.addEventListener('focusin', () => { held = true; }); wrap.addEventListener('focusout', () => { held = false; });
    if (planets.length && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const tick = now => {
        if (!wrap.isConnected) return;
        if (last && !held && !document.hidden) { sec += Math.min(0.1, (now - last) / 1000); place(sec); }
        last = now; orbitRaf = requestAnimationFrame(tick);
      };
      orbitRaf = requestAnimationFrame(tick);
    }
    const legend = el('div', 'orbit-legend');
    for (const [k, name] of AI_PURPOSES) {
      const n = ai.crawlers.filter(c => c.purpose === k).reduce((s, c) => s + c.visits, 0);
      const item = el('span', 'orbit-key'); item.append(el('i', 'dot ' + k), el('span', null, name), el('b', null, fmtNum(n)));
      legend.appendChild(item);
    }
    wrap.append(root, legend, read);
    return wrap;
  }

  // The AI journey: AI reads your pages -> opens one to answer someone -> a person comes -> does a goal.
  function renderJourney(ai) {
    const box = el('div', 'ai-journey');
    const pagesRead = ai.pages.filter(p => p.reads).length;
    const steps = [
      ['AI crawled your pages', ai.reads - ai.live, null, pagesRead ? `${fmtNum(pagesRead)} page${pagesRead === 1 ? '' : 's'}` : ''],
      ['Opened to answer someone', ai.live, null, 'ChatGPT, Claude, Perplexity…'],
      ['People came from AI', ai.visitors, ai.changes.visitors, ai.share ? `${ai.share}% of all visitors` : ''],
      ['Then did a goal', ai.conversions, null, ai.visitors ? `${Math.round((ai.conversions / ai.visitors) * 100)}% of AI visitors` : ''],
    ];
    steps.forEach(([label, value, ch, sub], i) => {
      const s = el('div', 'journey-step');
      const top = el('div', 'journey-top'); top.append(el('span', 'journey-n', String(i + 1)), el('span', 'journey-label', label));
      const foot = el('div', 'ai-foot'); if (ch !== null && ch !== undefined) foot.appendChild(changeTag(ch));
      if (sub) foot.appendChild(el('span', 'muted', sub));
      s.append(top, el('div', 'journey-value', fmtNum(value)), foot);
      box.appendChild(s);
    });
    return box;
  }

  // Can AI read the site? From robots.txt, plus whether llms.txt exists.
  const accessTried = new Set();
  function renderAccess(ai, d) {
    const box = el('div', 'ai-access');
    const head = el('div', 'ai-access-head');
    head.appendChild(el('h3', null, 'Can AI read your site?'));
    const a = ai.access;
    if (a) head.appendChild(el('span', 'muted small', 'Checked ' + agoText(a.checked_at)));
    if (!SHARE) {
      const b = el('button', 'ghost small-btn', a ? 'Check again' : 'Check now'); b.type = 'button';
      b.addEventListener('click', () => checkAccess(d, b));
      head.appendChild(b);
    }
    box.appendChild(head);
    if (!a) { box.appendChild(el('p', 'muted small', 'Not checked yet.')); return box; }

    const blockedLive = a.agents.filter(x => x.purpose !== 'training' && x.status === 'blocked');
    if (a.robots === 'error') {
      box.appendChild(el('p', 'access-alert', 'Your robots.txt answers with a server error, so AI crawlers treat the whole site as off limits. Fix robots.txt so it loads.'));
    } else if (blockedLive.length) {
      const names = [...new Set(blockedLive.map(x => x.company))].join(', ');
      box.appendChild(el('p', 'access-alert', `robots.txt blocks ${names} from opening your pages, so ${blockedLive.length > 1 ? 'they' : 'it'} can't quote or link you in answers.`));
    }
    box.appendChild(el('p', 'muted small', a.robots === 'none' ? 'No robots.txt on your site, so every AI crawler may read it.'
      : 'From your robots.txt. "Training" only decides if your text may train AI models; blocking it doesn\'t stop answers or links.'));
    const grid = el('div', 'access-grid');
    const TXT = { allowed: ['✓', 'Allowed'], blocked: ['✕', 'Blocked'], partial: ['~', 'Some pages'] };
    for (const [k, name] of AI_PURPOSES) {
      const g = el('div', 'access-group');
      g.appendChild(el('h4', null, name));
      for (const x of a.agents.filter(y => y.purpose === k)) {
        const [icon, word] = TXT[x.status];
        const row = el('div', 'access-row ' + x.status);
        row.title = `${x.token}: ${word}${x.named ? ' (named in robots.txt)' : ''}`;
        const who = el('span', 'access-who'); who.append(el('span', null, x.company), el('code', null, x.token));
        row.append(who, el('span', 'access-state', `${icon} ${word}`));
        g.appendChild(row);
      }
      grid.appendChild(g);
    }
    box.appendChild(grid);
    const llms = el('p', 'access-llms ' + (a.llms ? 'yes' : 'no'));
    if (a.llms) llms.textContent = '✓ llms.txt found: AI has a short guide to your site.';
    else {
      llms.append('No llms.txt. Optional: a short Markdown file at /llms.txt that tells AI what your site is about and which pages matter. ');
      const l = el('a', null, 'How to write one'); l.href = 'https://llmstxt.org'; l.target = '_blank'; l.rel = 'noopener';
      llms.appendChild(l);
    }
    box.appendChild(llms);
    return box;
  }
  function checkAccess(d, btn) {
    const site = state.site;
    if (btn) { btn.disabled = true; btn.textContent = 'Checking…'; }
    return api('/api/ai-access', { method: 'POST', body: JSON.stringify({ site }) })
      .then(r => { if (site === state.site && d.ai) { d.ai.access = r; renderAi(d); } })
      .catch(() => { if (btn) { btn.disabled = false; btn.textContent = 'Check again'; } });
  }

  // AI crawlers with when each last came; one that stopped coming is flagged.
  function crawlerList(rows) {
    const box = el('div', 'ai-list');
    box.appendChild(el('h3', null, 'AI crawlers reading your site'));
    if (!rows.length) { box.appendChild(el('p', 'muted small', 'No AI crawlers seen yet.')); return box; }
    const max = Math.max(1, ...rows.map(r => r.visits));
    for (const r of rows.slice(0, 8)) {
      const gone = !r.visits && daysSince(r.last_seen) >= AI_GONE_DAYS;
      const row = el('div', 'row static' + (gone ? ' gone' : ''));
      const fill = el('span', 'fill'); fill.style.width = (r.visits / max) * 100 + '%';
      const name = el('span', 'name'); name.append(el('i', 'dot ' + r.purpose), el('span', null, r.label));
      const cols = el('span', 'cols');
      cols.append(el('span', 'seen', gone ? `⚠ ${daysSince(r.last_seen)} d ago` : agoText(r.last_seen)), el('span', null, fmtNum(r.visits)));
      row.append(fill, name, cols);
      const why = AI_PURPOSES.find(p => p[0] === r.purpose);
      row.title = gone ? `${r.label} stopped coming ${daysSince(r.last_seen)} days ago. Check robots.txt and your firewall.`
        : `${r.label}: ${fmtNum(r.visits)} reads (${why ? why[2] : ''}), last came ${agoText(r.last_seen)}`;
      box.appendChild(row);
    }
    return box;
  }

  function renderAi(d) {
    const ai = d.ai, body = $('ai-body'); body.textContent = '';
    if (!ai) return;
    // Most AI crawlers don't run JavaScript: until the server snippet is in, their reads are missing.
    if (!SHARE && !ai.server_snippet) {
      const n = el('div', 'ai-nudge');
      n.appendChild(el('span', null, 'ChatGPT, Claude and most AI crawlers don\'t run JavaScript, so the tracking tag misses most of their visits. Add the 3-line server snippet to count them all.'));
      const b = el('button', 'ghost small-btn', 'Show snippet'); b.type = 'button';
      b.addEventListener('click', () => { const t = $('ai-server'); t.scrollIntoView({ behavior: 'smooth', block: 'center' }); t.classList.add('flash'); setTimeout(() => t.classList.remove('flash'), 1600); });
      n.appendChild(b); body.appendChild(n);
    }
    if (!ai.access && !SHARE && !accessTried.has(state.site)) { accessTried.add(state.site); checkAccess(d); }

    if (!ai.visitors && !ai.reads && !ai.crawlers.length) {
      body.appendChild(el('div', 'empty', 'No AI activity in this period yet. When ChatGPT, Perplexity, Gemini or Claude send people here, or their crawlers read your pages, it shows up here.'));
      body.appendChild(renderAccess(ai, d));
      return;
    }

    const hero = el('div', 'ai-hero');
    const right = el('div', 'ai-hero-side');
    right.appendChild(renderJourney(ai));
    // One line in plain words
    const topBot = ai.crawlers.find(c => c.visits), topAsst = ai.assistants[0];
    const unread = ai.pages.filter(p => p.reads && !p.visitors).length;
    const gone = ai.crawlers.filter(c => !c.visits && daysSince(c.last_seen) >= AI_GONE_DAYS);
    const lines = [];
    if (topAsst) lines.push(`${topAsst.label} sends you the most AI visitors (${fmtNum(topAsst.visitors)}).`);
    if (topBot) lines.push(`${topBot.label} reads your pages the most (${fmtNum(topBot.visits)} times).`);
    if (ai.live) lines.push(`AI opened your pages ${fmtNum(ai.live)} time${ai.live === 1 ? '' : 's'} to answer someone's question.`);
    if (unread) lines.push(`${unread} page${unread === 1 ? ' is' : 's are'} read by AI but no one has come from AI to ${unread === 1 ? 'it' : 'them'} yet.`);
    if (gone.length) lines.push(`${gone.map(g => g.label).join(', ')} stopped coming. Check robots.txt and your firewall.`);
    if (lines.length) right.appendChild(el('p', 'ai-insight', lines.join(' ')));
    hero.append(renderOrbit(ai), right);
    body.appendChild(hero);

    body.appendChild(renderAccess(ai, d));

    const cols = el('div', 'ai-cols');
    cols.append(aiList('Assistants sending visitors', ai.assistants, 'visitors', 'visitors', 'No visitors from AI assistants yet.'), crawlerList(ai.crawlers));
    body.appendChild(cols);

    // Pages: read by AI vs visitors from AI
    if (ai.pages.length) {
      const table = el('table', 'ai-pages');
      const head = el('tr');
      head.append(el('th', null, 'Page'), el('th', 'num', 'AI reads'), el('th', 'num', 'Visitors from AI'), el('th', null, ''));
      const thead = el('thead'); thead.appendChild(head); table.appendChild(thead);
      const tb = el('tbody');
      const open = state.expanded.ai_pages;
      for (const p of ai.pages.slice(0, open ? 50 : 8)) {
        const tr = el('tr');
        const status = p.reads && p.visitors ? ['good', 'Working'] : p.reads ? ['wait', 'Read, no visitors yet'] : ['good', 'Getting AI visitors'];
        const tag = el('span', 'ai-status ' + status[0], status[1]);
        const name = el('td', 'page'); name.appendChild(el('span', null, p.label)); name.title = p.label;
        const st = el('td'); st.appendChild(tag);
        tr.append(name, el('td', 'num', fmtNum(p.reads)), el('td', 'num', fmtNum(p.visitors)), st);
        tb.appendChild(tr);
      }
      table.appendChild(tb);
      body.appendChild(table);
      if (ai.pages.length > 8) {
        const more = el('button', 'ghost more', open ? 'Show less' : `Show all ${ai.pages.length}`); more.type = 'button';
        more.addEventListener('click', () => { state.expanded.ai_pages = !open; renderAi(d); });
        body.appendChild(more);
      }
    }
  }

  // ---------- Real-user speed ----------
  // Google's Core Web Vitals: [good up to, needs work up to]. Gauges run to 1.5x the "poor" line.
  const VITALS = {
    lcp: { name: 'Loading', what: 'Main content shows', lim: [2500, 4000] },
    inp: { name: 'Responsiveness', what: 'Reacts to taps and clicks', lim: [200, 500] },
    cls: { name: 'Visual stability', what: "Page doesn't jump around", lim: [0.1, 0.25] },
    fcp: { name: 'First paint', what: 'Something appears', lim: [1800, 3000] },
    ttfb: { name: 'Server response', what: 'Server starts answering', lim: [800, 1800] },
  };
  const RATING = { good: ['✓', 'Good'], ni: ['!', 'Needs work'], poor: ['✕', 'Poor'] };
  const fmtVital = (k, v) => v == null ? '–' : k === 'cls' ? v.toFixed(2) : v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(1)} s`;
  const ratingTag = (r, text) => {
    const t = el('span', 'rate ' + (r || 'none'));
    t.append(el('i', null, r ? RATING[r][0] : '–'), el('span', null, text || (r ? RATING[r][1] : 'No data')));
    return t;
  };

  // Half-circle gauge: three bands (good, needs work, poor); the needle sits at the 75th percentile.
  function gauge(k, m) {
    const lim = VITALS[k].lim, max = lim[1] * 1.5;
    const W = 180, cx = 90, cy = 92, r = 72;
    const pt = (v, rad = r) => { const a = Math.PI * (1 - Math.min(Math.max(v, 0), max) / max); return [cx + rad * Math.cos(a), cy - rad * Math.sin(a)]; };
    const arc = (a, b) => { const [x1, y1] = pt(a), [x2, y2] = pt(b); return `M${x1.toFixed(1)} ${y1.toFixed(1)}A${r} ${r} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`; };
    const s = svg('svg', { viewBox: `0 0 ${W} 104`, class: 'gauge', 'aria-hidden': 'true' });
    const gap = max * 0.012;
    [['good', 0, lim[0] - gap], ['ni', lim[0] + gap, lim[1] - gap], ['poor', lim[1] + gap, max]].forEach(([cls, a, b]) => {
      s.appendChild(svg('path', { d: arc(a, b), class: 'g-band ' + cls + (m.rating === cls ? ' on' : '') }));
    });
    if (m.p75 != null) {
      const [x, y] = pt(m.p75, r - 16);
      s.appendChild(svg('line', { x1: cx, y1: cy, x2: x.toFixed(1), y2: y.toFixed(1), class: 'g-needle' }));
      s.appendChild(svg('circle', { cx, cy, r: 5, class: 'g-hub' }));
    }
    return s;
  }

  function renderSpeed(d) {
    const sp = d.speed, body = $('speed-body'); body.textContent = '';
    if (!sp || !sp.n) {
      body.appendChild(el('div', 'empty', 'No speed data yet. Speed is measured in your visitors\' own browsers by the tracking script, so it shows up as soon as people open your pages.'));
      return;
    }
    // Verdict in plain words
    const fails = ['lcp', 'inp', 'cls'].filter(k => sp[k].rating && sp[k].rating !== 'good');
    const v = el('div', 'speed-verdict ' + (sp.passes ? 'good' : sp.passes === false ? 'poor' : 'none'));
    v.append(el('span', 'sv-icon', sp.passes ? '✓' : '✕'),
      el('div', null, sp.passes ? 'Your site passes Google\'s Core Web Vitals for real visitors.'
        : `Needs work: ${fails.map(k => VITALS[k].name.toLowerCase()).join(' and ')} ${fails.length > 1 ? 'are' : 'is'} below Google's bar. Google uses this for ranking.`));
    v.appendChild(el('span', 'muted small sv-n', `${fmtNum(sp.n)} page load${sp.n === 1 ? '' : 's'} · 75th percentile`));
    body.appendChild(v);

    const row = el('div', 'gauges');
    for (const k of ['lcp', 'inp', 'cls']) {
      const m = sp[k], c = el('div', 'gauge-card');
      c.append(el('div', 'g-name', VITALS[k].name), el('div', 'muted small', VITALS[k].what));
      const wrap = el('div', 'g-wrap'); wrap.appendChild(gauge(k, m));
      wrap.appendChild(el('div', 'g-value', fmtVital(k, m.p75)));
      c.appendChild(wrap);
      c.appendChild(ratingTag(m.rating, m.n ? null : k === 'inp' ? 'No taps or clicks yet' : 'No data'));
      if (m.n) {
        const bar = el('div', 'dist');
        for (const r of ['good', 'ni', 'poor']) if (m.dist[r]) { const seg = el('span', 'seg ' + r); seg.style.flexGrow = m.dist[r]; seg.title = `${m.dist[r]}% ${RATING[r][1].toLowerCase()}`; bar.appendChild(seg); }
        c.appendChild(bar);
        c.appendChild(el('div', 'dist-text muted small', `${m.dist.good}% good · ${m.dist.ni}% needs work · ${m.dist.poor}% poor`));
      }
      c.title = `${k.toUpperCase()}: good up to ${fmtVital(k, VITALS[k].lim[0])}, poor above ${fmtVital(k, VITALS[k].lim[1])}`;
      row.appendChild(c);
    }
    body.appendChild(row);

    // Smaller numbers and the device split
    const extra = el('div', 'speed-extra');
    for (const k of ['fcp', 'ttfb']) {
      const it = el('span', 'speed-chip'); it.append(el('span', 'muted', VITALS[k].name), el('b', null, fmtVital(k, sp[k].p75)), ratingTag(sp[k].rating));
      extra.appendChild(it);
    }
    for (const dv of sp.devices) {
      const it = el('span', 'speed-chip'); it.append(el('span', 'muted', `${dv.label} loading`), el('b', null, fmtVital('lcp', dv.lcp.p75)), ratingTag(dv.lcp.rating));
      it.title = `${fmtNum(dv.n)} page loads on ${dv.label}`;
      extra.appendChild(it);
    }
    body.appendChild(extra);

    // Pages, worst first
    if (sp.pages.length) {
      body.appendChild(el('h3', 'sub-h', 'Pages, slowest first'));
      const table = el('table', 'ai-pages speed-pages');
      const head = el('tr');
      head.append(el('th', null, 'Page'), el('th', 'num', 'Loads'), el('th', null, 'Loading'), el('th', null, 'Responsiveness'), el('th', null, 'Stability'));
      const thead = el('thead'); thead.appendChild(head); table.appendChild(thead);
      const tb = el('tbody'), open = state.expanded.speed_pages;
      for (const p of sp.pages.slice(0, open ? 30 : 6)) {
        const tr = el('tr');
        const name = el('td', 'page'); name.appendChild(el('span', null, p.label)); name.title = p.label;
        tr.append(name, el('td', 'num', fmtNum(p.n)));
        for (const k of ['lcp', 'inp', 'cls']) { const td = el('td'); td.appendChild(ratingTag(p[k].rating, fmtVital(k, p[k].p75))); tr.appendChild(td); }
        tb.appendChild(tr);
      }
      table.appendChild(tb); body.appendChild(table);
      if (sp.pages.length > 6) {
        const more = el('button', 'ghost more', open ? 'Show less' : `Show all ${sp.pages.length}`); more.type = 'button';
        more.addEventListener('click', () => { state.expanded.speed_pages = !open; renderSpeed(d); });
        body.appendChild(more);
      }
    }
  }

  // ---------- Rage and dead clicks ----------
  function renderFrustration(d) {
    const f = d.frustration, body = $('frust-body'); body.textContent = '';
    if (!f) return;
    if (!f.rage.clicks && !f.dead.clicks) {
      body.appendChild(el('div', 'empty', 'Nobody got stuck in this period. When people click the same spot again and again, or click something that does nothing, it shows up here.'));
      return;
    }
    const tiles = el('div', 'frust-tiles');
    const tile = (cls, label, n, sub) => { const t = el('div', 'frust-tile ' + cls); t.append(el('div', 'frust-label', label), el('div', 'frust-n', fmtNum(n)), el('div', 'muted small', sub)); return t; };
    tiles.append(
      tile('rage', 'Rage clicks', f.rage.clicks, `by ${fmtNum(f.rage.visitors)} ${f.rage.visitors === 1 ? 'person' : 'people'}`),
      tile('dead', 'Dead clicks', f.dead.clicks, `by ${fmtNum(f.dead.visitors)} ${f.dead.visitors === 1 ? 'person' : 'people'}`),
      tile('', 'Visitors who got stuck', f.visitors, f.share ? `${f.share}% of all visitors` : ''),
    );
    body.appendChild(tiles);
    body.appendChild(el('h3', 'sub-h', 'Problem spots'));
    const list = el('div', 'spots'), open = state.expanded.spots;
    for (const sp of f.spots.slice(0, open ? 30 : 6)) {
      const r = el('div', 'spot ' + sp.kind);
      const tag = el('span', 'spot-kind ' + sp.kind, sp.kind === 'rage' ? 'Rage' : 'Dead');
      const main = el('div', 'spot-main');
      const what = el('div', 'spot-what');
      if (sp.label) what.appendChild(el('b', null, `“${sp.label}”`));
      what.appendChild(el('code', null, sp.selector));
      main.append(what, el('div', 'muted small', `${sp.page} · ${sp.kind === 'rage' ? 'clicked again and again: slow, broken or confusing' : 'looks clickable but nothing happens'}`));
      const n = el('div', 'spot-n'); n.append(el('b', null, fmtNum(sp.visitors)), el('span', 'muted small', sp.visitors === 1 ? 'person' : 'people'));
      r.append(tag, main, n);
      r.title = `${fmtNum(sp.clicks)} ${sp.kind} clicks, last ${agoText(sp.last)}`;
      list.appendChild(r);
    }
    body.appendChild(list);
    if (f.spots.length > 6) {
      const more = el('button', 'ghost more', open ? 'Show less' : `Show all ${f.spots.length}`); more.type = 'button';
      more.addEventListener('click', () => { state.expanded.spots = !open; renderFrustration(d); });
      body.appendChild(more);
    }
  }

  // ---------- QR codes and short links ----------
  const shortUrl = code => `${location.origin}/go/${code}`;
  const fileSlug = v => String(v).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'qr';
  function download(name, blob) {
    const a = el('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  // Print-ready PNG: the code, the link's name and its short address under it.
  function downloadPng(link) {
    const m = window.QR.qrMatrix(shortUrl(link.code)), n = m.length;
    const W = 1200, pad = 80, cell = Math.floor((W - pad * 2) / n), qr = cell * n, off = (W - qr) / 2;
    const c = document.createElement('canvas'); c.width = W; c.height = W + 150;
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = '#000';
    m.forEach((row, y) => row.forEach((on, x) => { if (on) g.fillRect(off + x * cell, off + y * cell, cell, cell); }));
    g.textAlign = 'center';
    g.font = '600 52px system-ui, sans-serif'; g.fillText(link.name, W / 2, W + 30);
    g.fillStyle = '#555'; g.font = '34px system-ui, sans-serif'; g.fillText(shortUrl(link.code).replace(/^https?:\/\//, ''), W / 2, W + 90);
    c.toBlob(b => download(`qr-${fileSlug(link.name)}.png`, b), 'image/png');
  }
  function renderLinks(links) {
    const box = $('links'); box.textContent = '';
    if (!links.length) { box.appendChild(el('p', 'muted small', 'No links yet. Create one above: you get a short link and a QR code to print.')); return; }
    for (const l of links) {
      const item = el('div', 'link-item');
      const img = el('img', 'link-qr'); img.alt = `QR code for ${l.name}`; img.width = 84; img.height = 84;
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(window.QR.qrSvg(shortUrl(l.code)));
      const main = el('div', 'link-main');
      main.appendChild(el('b', null, l.name));
      const sh = el('div', 'link-short'); sh.appendChild(el('code', null, shortUrl(l.code).replace(/^https?:\/\//, '')));
      const copy = el('button', 'ghost small-btn', 'Copy'); copy.type = 'button';
      copy.addEventListener('click', () => navigator.clipboard.writeText(shortUrl(l.code)).then(() => { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1500); }));
      sh.appendChild(copy); main.appendChild(sh);
      let dest = l.url; try { const u = new URL(l.url); dest = u.host + u.pathname; } catch {}
      main.appendChild(el('div', 'muted small link-dest', '→ ' + dest));
      const stats = el('div', 'link-stats');
      for (const [n, label] of [[l.scans, 'scans & clicks'], [l.scans_week, 'this week'], [l.visitors, 'visitors'], [l.converted, 'did a goal']]) {
        const s = el('div'); s.append(el('b', null, fmtNum(n)), el('span', null, label)); stats.appendChild(s);
      }
      const acts = el('div', 'link-actions');
      const png = el('button', 'ghost small-btn', 'Download PNG'); png.type = 'button'; png.addEventListener('click', () => downloadPng(l));
      const svgB = el('button', 'ghost small-btn', 'SVG'); svgB.type = 'button';
      svgB.addEventListener('click', () => download(`qr-${fileSlug(l.name)}.svg`, new Blob([window.QR.qrSvg(shortUrl(l.code))], { type: 'image/svg+xml' })));
      const del = el('button', 'ghost small-btn danger', 'Delete'); del.type = 'button';
      del.addEventListener('click', () => {
        if (!confirm(`Delete "${l.name}"? Its QR code will stop working.`)) return;
        api('/api/links?id=' + l.id, { method: 'DELETE' }).then(r => renderLinks(r.links)).catch(() => {});
      });
      acts.append(png, svgB, del);
      item.append(img, main, stats, acts);
      box.appendChild(item);
    }
  }
  const loadLinks = () => {
    const site = state.site;
    $('link-url').value = ''; $('link-url').placeholder = `https://${site}/`;
    return api('/api/links?site=' + encodeURIComponent(site)).then(r => { if (site === state.site) renderLinks(r.links); }).catch(() => {});
  };
  $('link-form').addEventListener('submit', e => {
    e.preventDefault();
    const b = $('link-form').querySelector('button'); b.disabled = true; $('link-error').textContent = '';
    api('/api/links', { method: 'POST', body: JSON.stringify({ site: state.site, name: $('link-name').value, url: $('link-url').value, use: $('link-use').value }) })
      .then(r => { $('link-name').value = ''; $('link-url').value = ''; renderLinks(r.links); })
      .catch(err => { $('link-error').textContent = err.message || 'Could not create the link.'; })
      .finally(() => { b.disabled = false; });
  });

  // ---------- Bots ----------
  // Bots have no visits to filter by, so their rows are plain lines, not filter buttons.
  const BOT_KEYS = { bots_list: 'list', bot_kinds: 'kinds', bot_pages: 'pages' };
  const BOT_KIND_INFO = {
    Search: 'Search engines', AI: 'AI crawlers & assistants', Social: 'Link previews', SEO: 'SEO tools',
    Monitoring: 'Speed & uptime checks', Automation: 'Scripts & automated browsers', Other: 'Other bots',
  };
  function renderBots(panel, list, key, d) {
    const rows = (d.bots && d.bots[BOT_KEYS[key]]) || [];
    if (!rows.length) {
      list.appendChild(el('div', 'empty', 'No bots ran your pages in this period.'));
      return;
    }
    const head = el('div', 'list-head');
    const hc = el('span', 'cols'); hc.appendChild(el('span', null, 'Visits'));
    head.append(el('span', null, { bots_list: 'Bot', bot_kinds: 'Type', bot_pages: 'Page' }[key]), hc);
    list.appendChild(head);
    const open = state.expanded[key];
    const max = rows[0].visits || 1;
    rows.slice(0, open ? 50 : 8).forEach(r => {
      const row = el('div', 'row static');
      const fill = el('span', 'fill'); fill.style.width = (r.visits / max) * 100 + '%';
      const name = el('span', 'name');
      name.appendChild(el('span', null, key === 'bot_kinds' ? BOT_KIND_INFO[r.label] || r.label : r.label));
      if (r.kind) name.appendChild(el('span', 'kind-tag', r.kind));
      const cols = el('span', 'cols'); cols.appendChild(el('span', null, fmtNum(r.visits)));
      row.append(fill, name, cols);
      list.appendChild(row);
    });
    if (rows.length > 8) {
      const more = el('button', 'ghost more', open ? 'Show less' : `Show all ${rows.length}`); more.type = 'button';
      more.addEventListener('click', () => { state.expanded[key] = !open; renderPanel(panel, d); });
      list.appendChild(more);
    }
  }
  // ---------- Live card ----------
  // Polls a small endpoint every 10 s. The number rolls like an odometer, the line shows
  // visitors per minute for the last 30 minutes, and each visitor online is a bubble
  // with their country's flag.
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const svgEl = (tag, attrs) => { const e = document.createElementNS(SVG_NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };
  let liveShown = null, lastLive = null;

  function setLive(n) {
    const box = $('live-box'), num = $('realtime');
    box.classList.toggle('quiet', !n);
    $('live-label').textContent = n === 0 ? 'no one on your site right now' : n === 1 ? 'visitor on your site right now' : 'visitors on your site right now';
    if (n === liveShown) return;
    liveShown = n;
    const text = n < 1e4 ? String(n) : fmtNum(n);
    // Keep the reels already there so digits roll from their old value.
    const old = [...num.querySelectorAll('.digit, .char')];
    num.textContent = '';
    const sr = el('span', 'sr-only', fmtNum(n) + ' online now');
    num.appendChild(sr);
    const offset = old.length - text.length;
    [...text].forEach((ch, i) => {
      if (!/\d/.test(ch)) { const c = el('span', 'char', ch); c.setAttribute('aria-hidden', 'true'); num.appendChild(c); return; }
      const prev = old[i + offset];
      const wrap = prev && prev.classList.contains('digit') ? prev : el('span', 'digit');
      wrap.setAttribute('aria-hidden', 'true');
      let reel = wrap.querySelector('.reel');
      if (!reel) {
        reel = el('span', 'reel');
        for (let d = 0; d <= 9; d++) reel.appendChild(el('span', null, String(d)));
        reel.style.transform = 'translateY(0)';
        wrap.appendChild(reel);
      }
      num.appendChild(wrap);
      const target = `translateY(-${Number(ch)}em)`;
      if (reduceMotion.matches) reel.style.transform = target;
      else requestAnimationFrame(() => requestAnimationFrame(() => { reel.style.transform = target; }));
    });
  }

  // Smooth line through the points (Catmull-Rom as cubic Béziers), kept inside the plot.
  function smoothPath(pts) {
    let d = `M${pts[0][0]},${pts[0][1]}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
      const c1y = Math.min(90, Math.max(0, p1[1] + (p2[1] - p0[1]) / 6));
      const c2y = Math.min(90, Math.max(0, p2[1] - (p3[1] - p1[1]) / 6));
      d += ` C${p1[0] + (p2[0] - p0[0]) / 6},${c1y} ${p2[0] - (p3[0] - p1[0]) / 6},${c2y} ${p2[0]},${p2[1]}`;
    }
    return d;
  }
  let sparkDrawn = false;
  function renderSpark(minutes) {
    const svg = $('live-spark'); svg.textContent = '';
    const max = Math.max(1, ...minutes);
    const pts = minutes.map((v, i) => [(i / 29) * 300, 86 - (v / max) * 76]);
    const defs = svgEl('defs');
    const grad = svgEl('linearGradient', { id: 'live-grad', x1: 0, y1: 0, x2: 0, y2: 1 });
    const s1 = svgEl('stop', { offset: '0%' }); s1.style.cssText = 'stop-color: var(--good); stop-opacity: .32';
    const s2 = svgEl('stop', { offset: '100%' }); s2.style.cssText = 'stop-color: var(--good); stop-opacity: 0';
    grad.append(s1, s2); defs.appendChild(grad); svg.appendChild(defs);
    for (const y of [10, 48, 86]) svg.appendChild(svgEl('line', { class: 'grid', x1: 0, x2: 300, y1: y, y2: y }));
    const line = smoothPath(pts);
    svg.appendChild(svgEl('path', { class: 'area', d: `${line} L300,90 L0,90 Z`, fill: 'url(#live-grad)' }));
    svg.appendChild(svgEl('path', { class: 'line', d: line }));
    if (!sparkDrawn && !reduceMotion.matches) {
      svg.animate([{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }], { duration: 1100, easing: 'ease-out' });
    }
    sparkDrawn = true;
    const dot = $('live-dot');
    dot.style.left = '100%'; dot.style.top = (pts[29][1] / 90) * 100 + '%';
    const peak = Math.max(...minutes);
    $('live-peak').textContent = peak ? `Peak ${fmtNum(peak)} / min` : '';
  }
  // Hover: a guide line, a ring on the point and the minute's count.
  {
    const plot = $('live-spark').parentElement, tip = $('live-tip');
    const ring = el('span', 'lh-hover-dot hidden'); plot.appendChild(ring);
    plot.addEventListener('mousemove', e => {
      if (!lastLive) return;
      const r = plot.getBoundingClientRect();
      const i = Math.max(0, Math.min(29, Math.round(((e.clientX - r.left) / r.width) * 29)));
      const v = lastLive.minutes[i], max = Math.max(1, ...lastLive.minutes);
      const x = (i / 29) * 100, y = ((86 - (v / max) * 76) / 90) * 100;
      ring.style.left = x + '%'; ring.style.top = y + '%'; ring.classList.remove('hidden');
      const ago = 29 - i;
      tip.textContent = `${fmtNum(v)} visitor${v === 1 ? '' : 's'} · ${ago ? ago + ' min ago' : 'this minute'}`;
      tip.style.left = Math.min(88, Math.max(12, x)) + '%'; tip.classList.remove('hidden');
    });
    plot.addEventListener('mouseleave', () => { tip.classList.add('hidden'); ring.classList.add('hidden'); });
  }

  // Bubbles sit on a sunflower spiral, so any number of them packs evenly around the middle.
  let swarmKey = '', swarmFlags = [];
  function renderSwarm(countries, total) {
    const box = $('live-swarm');
    const MAX = 18;
    const flags = [];
    for (const c of countries) for (let i = 0; i < c.visitors && flags.length < MAX; i++) flags.push(c.label);
    const extra = total - flags.length;
    const key = flags.join() + '|' + extra + '|' + box.clientWidth;
    if (key === swarmKey) return;
    swarmKey = key;
    box.textContent = '';
    if (!total) {
      box.appendChild(el('div', 'empty-note', 'Quiet right now. New visitors pop up here.'));
      swarmFlags = []; return;
    }
    const W = box.clientWidth || 240, H = box.clientHeight || 140;
    const n = flags.length + (extra > 0 ? 1 : 0);
    const size = (n > 12 ? 28 : n > 6 ? 34 : 40) * (document.body.classList.contains('tv') ? 2 : 1);
    const items = extra > 0 ? [...flags, '+' + fmtNum(extra)] : flags;
    // Greedy packing: walk a fine spiral out from the centre (stretched to the box's shape)
    // and give each bubble the first spot that clears the ones already placed.
    const placed = [], gap = 6, ax = W / Math.max(W, H), ay = H / Math.max(W, H);
    for (let k = 0; placed.length < items.length && k < 4000; k++) {
      const a = k * 2.39996, r = 3 * Math.sqrt(k);
      const x = W / 2 + r * Math.cos(a) * ax * 1.6, y = H / 2 + r * Math.sin(a) * ay * 1.6;
      if (x < size / 2 || x > W - size / 2 || y < size / 2 || y > H - size / 2) continue;
      if (placed.every(([px, py]) => Math.hypot(px - x, py - y) >= size + gap)) placed.push([x, y]);
    }
    items.slice(0, placed.length).forEach((f, i) => {
      const [x, y] = placed[i];
      const more = f.startsWith('+');
      const known = /^[A-Z]{2}$/.test(f);
      const b = el('span', 'bub' + (more ? ' more' : known ? '' : ' dot'), more ? f : known ? flag(f) : '');
      if (!more) b.title = known ? countryName(f) : 'Unknown location';
      b.style.cssText = `left:${x}px;top:${y}px;--s:${size}px;--d:${(3 + (i * 7 % 5) * 0.7).toFixed(1)}s;` +
        `--delay:-${(i * 1.3 % 4).toFixed(1)}s;--fx:${(i % 2 ? 1 : -1) * (2 + i % 3)}px;--fy:${(i % 3 ? -1 : 1) * (2 + i % 3)}px`;
      if (swarmFlags[i] === f) b.style.animation = 'float var(--d) ease-in-out var(--delay) infinite alternate';  // no pop for ones already there
      box.appendChild(b);
    });
    swarmFlags = items;
  }

  function renderLivePages(pages) {
    const box = $('live-pages'); box.textContent = '';
    for (const p of pages) {
      const chip = el('span', 'lh-page');
      chip.title = `${p.visitors} reading ${p.label} now`;
      chip.append(el('i', 'eye', '●'), el('span', null, p.label), el('b', null, fmtNum(p.visitors)));
      box.appendChild(chip);
    }
  }

  // ---------- TV mode ----------
  // The live card fills the screen, for a TV in the office. ?tv=1 opens straight into it.
  let clockTimer;
  function setTv(on) {
    document.body.classList.toggle('tv', on);
    if (on) {
      $('tv-site').textContent = state.site;
      const tick = () => { $('tv-clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); };
      tick(); clockTimer = setInterval(tick, 10000);
      if (document.documentElement.requestFullscreen && !document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
    } else {
      clearInterval(clockTimer);
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    }
    state.tv = on; saveUrl();
    swarmKey = ''; sparkDrawn = false;
    if (lastLive) { renderSpark(lastLive.minutes); renderSwarm(lastLive.countries, lastLive.visitors); }
  }
  $('tv-btn').addEventListener('click', () => setTv(true));
  $('tv-exit').addEventListener('click', () => setTv(false));
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && state.tv) setTv(false); });
  document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && state.tv) setTv(false); });

  let liveSeq = 0;
  function pollLive() {
    if (!state.site || document.hidden) return;
    const my = ++liveSeq, site = state.site;
    api(endpoint('live', site)).then(l => {
      if (my !== liveSeq || site !== state.site) return;
      lastLive = l;
      setLive(l.visitors);
      renderSpark(l.minutes);
      renderSwarm(l.countries, l.visitors);
      renderLivePages(l.pages);
      $('bots-live').textContent = fmtNum(l.bots);
      $('bots-live-wrap').classList.toggle('hidden', !l.bots);
    }).catch(() => {});
  }
  setInterval(pollLive, 10000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pollLive(); });
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => {
    if (lastData) chart(lastData);
    if (lastLive) renderSwarm(lastLive.countries, lastLive.visitors);
  }, 120); });

  function renderBotsPill(b) {
    $('bots-total').textContent = fmtNum(b.total);
    $('bots-live').textContent = fmtNum(b.realtime);
    $('bots-live-wrap').classList.toggle('hidden', !b.realtime);
  }

  document.querySelectorAll('.panel').forEach(panel => {
    panel.querySelectorAll('.tabs button').forEach(t => t.addEventListener('click', () => {
      state.tabs[panel.dataset.panel] = t.dataset.key;
      if (lastData) renderPanel(panel, lastData);
    }));
  });

  // ---------- The site's own tracking code ----------
  // Each site has its own file, /js/<id>.js, with the site and its settings built in.
  const scripts = new Map();   // site -> promise of { id, src, options }
  function scriptFor(site) {
    if (!scripts.has(site)) scripts.set(site, api('/api/script?site=' + encodeURIComponent(site)).catch(e => { scripts.delete(site); throw e; }));
    return scripts.get(site);
  }
  const tagFor = info => `<script defer src="${info.src}"></script>`;
  function renderScript() {
    const site = state.site;
    $('snippet').textContent = 'Loading…';
    scriptFor(site).then(info => {
      if (state.site !== site) return;
      $('snippet').textContent = tagFor(info);
      document.querySelectorAll('#script-opts input[data-opt]').forEach(i => { i.checked = info.options[i.dataset.opt]; i.disabled = false; });
      $('script-opts-msg').textContent = '';
    }).catch(err => { if (state.site === site) $('snippet').textContent = err.message; });
  }
  if (!SHARE && $('script-opts')) {
    $('script-opts').addEventListener('change', e => {
      const box = e.target.closest('input[data-opt]');
      if (!box) return;
      const site = state.site, options = {};
      document.querySelectorAll('#script-opts input[data-opt]').forEach(i => { options[i.dataset.opt] = i.checked; i.disabled = true; });
      const msg = $('script-opts-msg'); msg.className = 'muted small'; msg.textContent = 'Saving…';
      api('/api/script', { method: 'PUT', body: JSON.stringify({ site, options }) }).then(info => {
        scripts.set(site, Promise.resolve(info));
        msg.textContent = 'Saved. Your site picks it up within 10 minutes, with no change to its code.';
      }).catch(err => { box.checked = !box.checked; msg.className = 'error small'; msg.textContent = err.message; })
        .finally(() => document.querySelectorAll('#script-opts input[data-opt]').forEach(i => { i.disabled = false; }));
    });
  }

  // ---------- Google Analytics import ----------
  // Back from Google's sign-in the URL carries ?ga=<key> (or ?ga_error=...); keep it, then tidy the URL.
  const gaBack = { key: qs.get('ga'), error: qs.get('ga_error') };
  if (gaBack.key || gaBack.error) {
    const u = new URL(location.href); u.searchParams.delete('ga'); u.searchParams.delete('ga_error');
    history.replaceState(null, '', u.pathname + u.search);
  }
  const GA_ERRORS = {
    denied: 'Google Analytics wasn\'t connected, because access wasn\'t allowed on Google\'s page. Try again and allow read-only access.',
    none: 'This Google account has no Google Analytics 4 properties. Sign in with the account that owns your Google Analytics.',
    failed: 'We couldn\'t finish signing in to Google. Try again.',
  };
  let gaPoll = null, gaSite = null;
  const dayText = d => fmtDay(d, true);
  function gaRender(info, site) {
    const card = $('ga-import'), body = $('ga-body');
    if (site !== state.site) return;
    card.classList.toggle('hidden', !info.available);
    if (!info.available) return;
    body.textContent = '';
    clearTimeout(gaPoll);
    const connect = (label, primary = true) => {
      const a = el('a', primary ? 'primary' : 'ghost', label); a.href = '/ga/connect?site=' + encodeURIComponent(site); return a;
    };
    const actions = (...kids) => { const d = el('div', 'ga-actions'); kids.forEach(k => d.appendChild(k)); return d; };
    const msg = (text, cls = 'muted') => el('p', 'ga-msg ' + cls, text);
    const job = info.job;
    if (gaBack.error && site === (qs.get('site') || state.site)) { body.appendChild(msg(GA_ERRORS[gaBack.error] || GA_ERRORS.failed, 'error')); gaBack.error = null; }

    if (info.properties && info.properties.length) {
      // Signed in: pick the property to copy.
      const pick = el('div', 'ga-pick');
      const lab = el('label', null, 'Google Analytics property'); lab.htmlFor = 'ga-prop';
      const sel = el('select'); sel.id = 'ga-prop';
      for (const p of info.properties) { const o = el('option', null, (p.account ? p.account + ' › ' : '') + p.name); o.value = p.id; sel.appendChild(o); }
      pick.append(lab, sel, msg(`We copy everything up to ${dayText(info.last_day)}. Days after that are already counted here.` +
        (info.imported ? ' This replaces the data you imported before.' : '')));
      const go = el('button', 'primary', 'Start import'); go.type = 'button';
      const err = msg('', 'error');
      go.addEventListener('click', () => {
        go.disabled = true; err.textContent = '';
        api('/api/ga', { method: 'POST', body: JSON.stringify({ site, key: gaBack.key, property: sel.value }) })
          .then(i => { gaBack.key = null; gaRender(i, site); })
          .catch(e => { go.disabled = false; err.textContent = e.message; });
      });
      const cancel = el('button', 'ghost', 'Cancel'); cancel.type = 'button';
      cancel.addEventListener('click', () => { gaBack.key = null; gaLoad(site); });
      body.append(pick, actions(go, cancel), err);
      return;
    }
    if (job && job.state === 'running') {
      const bar = el('div', 'ga-progress'), fill = el('i'); fill.style.width = Math.max(4, Math.round(job.step / (job.steps || 1) * 100)) + '%';
      bar.appendChild(fill);
      body.append(msg(`Importing from ${job.property}…`, ''), bar, msg(`Step ${job.step} of ${job.steps}. This usually takes a minute or two; you can leave this page.`));
      gaPoll = setTimeout(() => gaLoad(site), 3000);
      return;
    }
    if (info.imported) {
      const done = el('p', 'ga-done');
      done.append(el('b', null, '✓'), el('span', null, `Imported ${dayText(info.imported.from)} – ${dayText(info.imported.to)}` + (job ? ` from ${job.property}` : '') + '.'));
      const rm = el('button', 'ghost danger', 'Remove imported data'); rm.type = 'button';
      rm.addEventListener('click', () => {
        if (!confirm('Remove the imported Google Analytics data for ' + site + '? Visits recorded here are not touched.')) return;
        rm.disabled = true;
        api('/api/ga?site=' + encodeURIComponent(site), { method: 'DELETE' }).then(i => { gaRender(i, site); load(); })
          .catch(e => { rm.disabled = false; alert(e.message); });
      });
      body.append(done, msg('These days show up in your charts and lists. Filters leave them out, because Google only gave daily totals.'),
        actions(connect('Import again', false), rm));
      if (job && job.state === 'failed') body.appendChild(msg(job.error, 'error'));
      return;
    }
    if (job && job.state === 'failed') body.appendChild(msg(job.error, 'error'));
    if (job && job.state === 'done' && job.error) body.appendChild(msg(job.error, 'error'));
    const lists = el('div', 'ga-lists');
    const list = (cls, title, items) => {
      const d = el('div', cls); d.appendChild(el('h3', null, title));
      const ul = el('ul'); items.forEach(t => ul.appendChild(el('li', null, t))); d.appendChild(ul); return d;
    };
    lists.append(list('yes', 'What comes over', ['Visitors, pageviews, bounce rate and visit time, day by day', 'Top pages and entry pages',
      'Sources and channels', 'Countries, devices, browsers and operating systems']),
      list('no', 'What stays behind', ['Anything about individual people', 'Events and goals', 'Ad and conversion tracking']));
    body.append(lists, actions(connect('Connect Google Analytics'),
      el('span', 'muted small', 'Read-only access. We read the daily totals once, then hand the access back to Google.')));
  }
  function gaLoad(site) {
    if (SHARE || !site) return;
    const k = gaBack.key ? '&key=' + encodeURIComponent(gaBack.key) : '';
    api('/api/ga?site=' + encodeURIComponent(site) + k).then(i => {
      const wasRunning = $('ga-body').querySelector('.ga-progress');
      gaRender(i, site);
      if (wasRunning && !(i.job && i.job.state === 'running')) load();   // finished: redraw with the imported days
      if ((gaBack.key || location.hash === '#ga-import') && !$('ga-import').classList.contains('hidden')) {
        $('ga-import').scrollIntoView({ block: 'center' });
        if (location.hash === '#ga-import') history.replaceState(null, '', location.pathname + location.search);
      }
    }).catch(() => {});
  }
  function renderImportedNote(d) {
    const n = $('imported-note');
    const im = d.imported;
    n.classList.toggle('hidden', !im);
    if (im) n.textContent = im.included ? 'Includes numbers imported from Google Analytics for days before this site was tracked here.'
      : 'Imported Google Analytics numbers are left out while a filter is on.';
  }

  // ---------- Loading ----------
  let seq = 0;
  function load() {
    if (!state.site) return;
    const my = ++seq;
    if (!SHARE) { renderScript(); if (gaSite !== state.site) { gaSite = state.site; gaLoad(state.site); } }
    renderServerSnippet();
    $('stats').classList.add('loading');
    const p = new URLSearchParams({ site: state.site, from: state.from, to: state.to,
      tzo: String(-new Date().getTimezoneOffset()), filters: JSON.stringify(state.filters) });
    if (state.prop) p.set('prop', state.prop);
    if (state.funnel) p.set('funnel', String(state.funnel));
    p.delete('site');
    return api(endpoint('stats', state.site) + p).then(d => {
      if (my !== seq) return;
      renderImportedNote(d);
      $('stats').classList.remove('loading');
      setLive(d.realtime);
      renderBotsPill(d.bots);
      renderAi(d);
      renderSpeed(d);
      renderFrustration(d);
      renderSetupBanner(d);
      if (!SHARE && lastMe) renderPlanBanner(lastMe, d.site_paused);
      if (state.tv && !document.body.classList.contains('tv')) setTv(true);
      pollLive();
      $('site-status').textContent = d.pageviews || Object.keys(state.filters).length ? ''
        : 'No pageviews in this period yet. Add the tracking code, then open your site.';
      renderKpis(d);
      chart(d);
      document.querySelectorAll('.panel').forEach(panel => renderPanel(panel, d));
      showLocked(null);
    }).catch(err => {
      if (my !== seq) return;
      $('stats').classList.remove('loading');
      if (err.status === 402) showLocked(err.data && err.data.locked);
    });
  }
  // Trial over / plan ran out: the stats are hidden behind a "choose a plan" card.
  function showLocked(reason) {
    $('locked').classList.toggle('hidden', !reason);
    $('stats').classList.toggle('hidden', !!reason);
    $('toolbar').classList.toggle('locked-bar', !!reason);
    if (!reason) return;
    $('setup-banner').classList.add('hidden');
    const ended = reason === 'expired';
    $('locked-title').textContent = SHARE ? 'This dashboard is paused' : ended ? 'Your plan has run out' : 'Your free trial has ended';
    $('locked-text').textContent = SHARE ? 'Ask the owner of this website to turn it back on.'
      : 'Your dashboard is locked and new visits are no longer recorded. Everything collected so far is kept, and comes back as soon as you choose a plan.';
    $('locked-cta').classList.toggle('hidden', !!SHARE);
    if (!SHARE && window.Account) window.Account.me.then(me => {
      if (me.plans_open !== false) return;
      $('locked-text').textContent = 'Your dashboard is locked and new visits are no longer recorded. Everything collected so far is kept. Paid plans open soon: we\'ll e-mail you, and it all comes back as soon as you pick one.';
      $('locked-cta').textContent = 'See plans';
    }).catch(() => {});
  }
  // Pageviews used this plan month: amber from 80 %, red when tracking has stopped.
  let lastMe = null;
  function renderPlanBanner(me, paused) {
    lastMe = me;
    const u = me.usage, b = $('plan-banner');
    if (paused) {
      b.classList.add('full');
      $('plan-banner-text').textContent = `Tracking paused for ${state.site}: your ${paused.plan} covers ${paused.limit === 1 ? '1 website' : `${paused.limit} websites`}, and this one is extra. Its old stats stay here.`;
      b.classList.remove('hidden'); return;
    }
    if (!u || !me.active || u.pageviews < u.limit * 0.8) { b.classList.add('hidden'); return; }
    const full = u.pageviews >= u.limit;
    const day = new Date(u.resets_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
    b.classList.toggle('full', full);
    $('plan-banner-text').textContent = me.plan === 'trial' ? (full
      ? `Tracking paused: all ${u.limit.toLocaleString('en-US')} pageviews of your free trial are used. ${me.plans_open === false ? 'Paid plans open soon.' : 'Choose a plan to start recording visits again.'}`
      : `${Math.floor((u.pageviews / u.limit) * 100)}% of your free trial's ${u.limit.toLocaleString('en-US')} pageviews used. Tracking stops at 100%${me.plans_open === false ? '' : ' until you choose a plan'}.`) : full
      ? `Tracking paused: all ${u.limit.toLocaleString('en-US')} pageviews of your plan month are used. New visits aren't recorded until ${day}.`
      : `${Math.floor((u.pageviews / u.limit) * 100)}% of this plan month's ${u.limit.toLocaleString('en-US')} pageviews used. Tracking stops at 100% until ${day}.`;
    b.classList.remove('hidden');
  }
  function refresh() { renderRange(); renderChips(); saveUrl(); load(); }

  // ---------- Sites ----------
  // ---------- Setup wizard: website → code → test ----------
  const PLATFORMS = [
    ['wordpress', 'WordPress', ['Install the free plugin “WPCode” (Plugins → Add New → search “WPCode”).',
      'Open Code Snippets → Header & Footer.', 'Paste the code into the Header box and press Save.',
      'Using a cache plugin (LiteSpeed, WP Rocket…)? Clear its cache.']],
    ['shopify', 'Shopify', ['Online Store → Themes → “…” next to Customize → Edit code.',
      'Open layout/theme.liquid.', 'Paste the code just above </head> and press Save.']],
    ['wix', 'Wix', ['Site dashboard → Settings → Custom code (under Advanced).',
      'Press “+ Add Custom Code”, paste the code, choose “All pages” and “Head”.',
      'Press Apply. Wix needs a Premium plan and a connected domain for this.']],
    ['webflow', 'Webflow', ['Site settings → Custom code.', 'Paste the code into “Head code” and press Save.',
      'Publish the site: the code only goes live after publishing.']],
    ['blogger', 'Blogger', ['Theme → ▾ next to Customize → Edit HTML.',
      'Find <head> near the top and paste the code on the line just below it.', 'Press Save.']],
    ['squarespace', 'Squarespace', ['Settings → Advanced → Code injection.',
      'Paste the code into Header and press Save. (Needs a Business plan or higher.)']],
    ['html', 'Custom / HTML', ['Open the HTML file or layout template that every page uses.',
      'Paste the code just before </head>.', 'Upload or deploy the change.',
      'React, Next.js or Vue: put it in index.html or the <head> of your root layout.']],
  ];
  const wiz = { site: '', step: 1, platform: 'wordpress', poll: null, required: false, done: false };

  function wizStep(n) {
    wiz.step = n;
    document.querySelectorAll('.wiz-pane').forEach(p => { p.hidden = Number(p.dataset.pane) !== n; });
    document.querySelectorAll('#wiz-steps li').forEach(li => {
      const s = Number(li.dataset.s);
      li.classList.toggle('on', s === n); li.classList.toggle('done', s < n);
      if (s === n) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
    });
    stopPoll();
    if (n === 1) { $('add-site-error').textContent = ''; setTimeout(() => $('new-domain').focus(), 30); }
    if (n === 2) renderWizCode();
    if (n === 3) runTest();
  }
  function openWizard(step, site) {
    wiz.site = site || ''; wiz.done = false;
    wiz.required = step === 1 && !$('site').options.length;
    $('wiz-close').classList.toggle('hidden', wiz.required);
    $('wizard').classList.remove('hidden');
    document.body.classList.add('wiz-open');
    wizStep(step);
    if (step > 1) $('wizard').querySelector('.wiz-pane:not([hidden]) h2').focus?.();
  }
  function closeWizard() {
    if (wiz.required) return;
    stopPoll();
    $('wizard').classList.add('hidden');
    document.body.classList.remove('wiz-open');
    if (wiz.done) load();
  }
  function showAddSite(show, required) {
    if (!show) return closeWizard();
    openWizard(1);
    wiz.required = !!required;
    $('wiz-close').classList.toggle('hidden', !!required);
  }

  function renderPlatforms() {
    const box = $('wiz-platforms'); box.textContent = '';
    for (const [k, name] of PLATFORMS) {
      const b = el('button', 'wiz-plat' + (k === wiz.platform ? ' on' : ''), name);
      b.type = 'button'; b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(k === wiz.platform));
      b.addEventListener('click', () => { wiz.platform = k; renderPlatforms(); });
      box.appendChild(b);
    }
    const ol = $('wiz-howto'); ol.textContent = '';
    for (const line of PLATFORMS.find(p => p[0] === wiz.platform)[2]) ol.appendChild(el('li', null, line));
  }
  function renderWizCode() {
    document.querySelectorAll('.wiz-name').forEach(n => { n.textContent = wiz.site; });
    $('wiz-snippet').textContent = 'Loading…';
    renderPlatforms();
    const forSite = wiz.site;
    scriptFor(forSite).then(info => {
      if (forSite !== wiz.site) return;
      const code = tagFor(info);
      $('wiz-snippet').textContent = code;
      const msg = `Hi! Please add this analytics code to the <head> of every page of ${forSite}:\n\n${code}\n\nIt's one line and doesn't slow the site down. Thanks!`;
      $('wiz-wa').href = 'https://wa.me/?text=' + encodeURIComponent(msg);
      $('wiz-mail').href = `mailto:?subject=${encodeURIComponent('Analytics code for ' + forSite)}&body=${encodeURIComponent(msg)}`;
    }).catch(err => { if (forSite === wiz.site) $('wiz-snippet').textContent = err.message; });
    // Check the site opens and guess what it's built with, to open the right instructions.
    const reach = $('wiz-reach'); reach.className = 'wiz-reach'; reach.textContent = `Checking ${wiz.site}…`;
    const site = wiz.site;
    api('/api/install-check', { method: 'POST', body: JSON.stringify({ site }) }).then(r => {
      if (site !== wiz.site) return;
      if (!r.reach.ok) {
        reach.className = 'wiz-reach warn';
        reach.textContent = `We couldn't open ${site}: ${r.reach.title}. You can still add the code. Check the address is right.`;
        return;
      }
      const name = r.platform && PLATFORMS.find(p => p[0] === r.platform);
      reach.className = 'wiz-reach ok';
      reach.textContent = `✓ ${site} opens` + (name ? ` · looks like ${name[1]}` : '') + (r.code === 'found' ? ' · code already found' : '');
      if (name) { wiz.platform = r.platform; renderPlatforms(); }
    }).catch(() => { reach.textContent = ''; });
  }
  $('wiz-copy').addEventListener('click', () => {
    navigator.clipboard.writeText($('wiz-snippet').textContent).then(() => {
      $('wiz-copy').textContent = 'Copied'; setTimeout(() => { $('wiz-copy').textContent = 'Copy'; }, 1500);
    });
  });

  // Step 3: look for the tag on the home page, then keep watching for the first visit.
  function stopPoll() { clearTimeout(wiz.poll); wiz.poll = null; }
  function resultBox(kind, title, lines = [], actions = []) {
    const box = $('wiz-result'); box.textContent = '';
    box.className = 'wiz-result ' + kind;
    const icon = el('span', 'wr-icon', { ok: '✓', wait: '…', bad: '!', check: '' }[kind]); icon.setAttribute('aria-hidden', 'true');
    const body = el('div', 'wr-body');
    body.appendChild(el('b', null, title));
    for (const l of lines) body.appendChild(el('p', null, l));
    if (actions.length) { const a = el('div', 'wr-actions'); actions.forEach(x => a.appendChild(x)); body.appendChild(a); }
    box.append(icon, body);
  }
  const openSiteBtn = () => { const a = el('a', 'ghost-link', `Open ${wiz.site} ↗`); a.href = `https://${wiz.site}/`; a.target = '_blank'; a.rel = 'noopener'; return a; };
  function connected(r) {
    stopPoll(); wiz.done = true;
    const go = el('button', 'primary', 'Open dashboard'); go.type = 'button';
    go.addEventListener('click', () => { wiz.required = false; closeWizard(); });
    resultBox('ok', `Connected! ${r.visits === 1 ? 'The first visit is in.' : r.visits + ' visits so far.'}`,
      [`${wiz.site} is sending data. Visitors, pages and sources show up on your dashboard as they come in.`], [go]);
    document.querySelector('[data-pane="3"] .wiz-foot').classList.add('hidden');
    document.querySelectorAll('#wiz-steps li').forEach(li => { li.classList.remove('on'); li.classList.add('done'); });
    document.querySelectorAll('.wiz-later').forEach(b => b.classList.add('hidden'));
    $('setup-banner').classList.add('hidden');
    confetti();
  }
  function watch() {
    stopPoll();
    const site = wiz.site, started = Date.now();
    const tick = () => {
      if (wiz.step !== 3 || site !== wiz.site || $('wizard').classList.contains('hidden')) return;
      api('/api/install-check', { method: 'POST', body: JSON.stringify({ site, quick: true }) }).then(r => {
        if (r.connected) return connected(r);
        if (Date.now() - started < 10 * 60_000) wiz.poll = setTimeout(tick, 4000);
      }).catch(() => { wiz.poll = setTimeout(tick, 8000); });
    };
    wiz.poll = setTimeout(tick, 4000);
  }
  function runTest() {
    document.querySelector('[data-pane="3"] .wiz-foot').classList.remove('hidden'); $('wiz-test').disabled = true;
    document.querySelectorAll('.wiz-later').forEach(b => b.classList.remove('hidden'));
    resultBox('check', `Checking ${wiz.site}…`, ['Opening your home page and looking for the code.']);
    const site = wiz.site;
    api('/api/install-check', { method: 'POST', body: JSON.stringify({ site }) }).then(r => {
      if (site !== wiz.site) return;
      $('wiz-test').disabled = false;
      if (r.connected) return connected(r);
      const steps = el('button', 'ghost', 'See the steps again'); steps.type = 'button';
      steps.addEventListener('click', () => wizStep(2));
      const waiting = 'Watching for the first visit… this updates by itself.';
      if (!r.reach.ok) resultBox('bad', `We couldn't open ${site}`, [`${r.reach.title}. ${r.reach.detail || ''}`.trim(),
        'If the site is new or behind a login, open it in your browser once: as soon as a visit arrives this turns green.', waiting], [openSiteBtn()]);
      else if (r.code === 'found') resultBox('wait', `Code found on ${site}. Waiting for the first visit`,
        ['Open your site in a new tab: your own visit counts and turns this green in a few seconds.', waiting], [openSiteBtn()]);
      else if (r.code === 'mismatch') resultBox('bad', 'The code is there, but for another website',
        [r.found_domain ? `The code on your site is for ${r.found_domain}, not ${site}.` : `The code on your site isn't the one for ${site}.`,
          'Copy the code again from step 2 and replace the old one.'], [steps]);
      else if (r.code === 'escaped') resultBox('bad', 'The code shows up as text on your page',
        ['It was pasted into a normal text block, so visitors see it instead of the browser running it.',
          'Remove it there and paste it into your site\'s custom code / HTML head setting instead.'], [steps]);
      else resultBox('bad', `Code not found on ${site}`,
        [...(r.hints.length ? r.hints : ['Check that you saved (and published) the change, and that it went into the <head> of every page.']), waiting],
        [steps, openSiteBtn()]);
      watch();
    }).catch(err => { $('wiz-test').disabled = false; resultBox('bad', 'The test could not run', [err.message]); });
  }

  function confetti() {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const box = el('div', 'confetti'); box.setAttribute('aria-hidden', 'true');
    const colors = ['var(--accent)', 'var(--good)', '#E0A100', '#5B9BEA', '#B06AD9'];
    for (let i = 0; i < 70; i++) {
      const c = el('i');
      c.style.left = Math.random() * 100 + '%';
      c.style.background = colors[i % colors.length];
      c.style.animationDelay = Math.random() * .35 + 's';
      c.style.animationDuration = 1.4 + Math.random() * 1.2 + 's';
      c.style.setProperty('--x', (Math.random() * 160 - 80) + 'px');
      c.style.setProperty('--r', (Math.random() * 720 - 360) + 'deg');
      box.appendChild(c);
    }
    document.querySelector('.wiz').appendChild(box);
    setTimeout(() => box.remove(), 3200);
  }

  $('wiz-close').addEventListener('click', closeWizard);
  document.querySelectorAll('.wiz-later').forEach(b => b.addEventListener('click', () => { wiz.required = false; closeWizard(); }));
  $('wiz-next').addEventListener('click', () => wizStep(3));
  $('wiz-back').addEventListener('click', () => wizStep(2));
  $('wiz-test').addEventListener('click', runTest);
  $('wizard').addEventListener('keydown', e => {
    if (e.key === 'Escape') { closeWizard(); return; }
    if (e.key !== 'Tab') return;   // keep focus inside the dialog
    const f = [...$('wizard').querySelectorAll('button, a[href], input')].filter(x => x.offsetParent && !x.disabled);
    if (!f.length) return;
    if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
    else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
  });
  $('setup-test').addEventListener('click', () => openWizard(3, state.site));
  $('banner-test').addEventListener('click', () => openWizard(3, state.site));
  $('banner-code').addEventListener('click', () => openWizard(2, state.site));
  function renderSetupBanner(d) {
    const show = !SHARE && d.installed === false;
    $('setup-banner').classList.toggle('hidden', !show);
    if (show) $('setup-banner-site').textContent = `· ${state.site} hasn't sent a visit yet`;
  }

  function loadSites(select) {
    return api('/api/sites').then(sites => {
      const sel = $('site'); sel.textContent = '';
      const none = !sites.length;
      ['stats', 'toolbar', 'chips'].forEach(id => $(id).classList.toggle('hidden', none));
      if (none) { state.site = ''; showAddSite(true, true); return; }
      for (const s of sites) { const o = el('option', null, s); o.value = s; sel.appendChild(o); }
      const want = select || state.site;
      state.site = sites.includes(want) ? want : sites[0];
      sel.value = state.site;
      loadOwnerCards();
      loadFunnels().then(refresh);
    });
  }
  $('site').addEventListener('change', () => {
    state.site = $('site').value; state.filters = {}; state.prop = null; localStorage.setItem('site', state.site);
    loadOwnerCards();
    loadFunnels().then(refresh);
  });
  $('add-site-btn').addEventListener('click', () => showAddSite(true));
  $('add-site-form').addEventListener('submit', e => {
    e.preventDefault();
    $('add-site-submit').disabled = true;
    api('/api/sites', { method: 'POST', body: JSON.stringify({ domain: $('new-domain').value }) })
      .then(d => {
        $('new-domain').value = ''; localStorage.setItem('site', d.domain); state.filters = {};
        wiz.site = d.domain; wiz.required = false; $('wiz-close').classList.remove('hidden');
        wizStep(2);
        return loadSites(d.domain);
      })
      .catch(err => { $('add-site-error').textContent = err.message; })
      .finally(() => { $('add-site-submit').disabled = false; });
  });
  $('delete-site').addEventListener('click', () => {
    const site = state.site;
    if (!site || !confirm(`Remove ${site} and delete all its data? This cannot be undone.`)) return;
    api('/api/sites?domain=' + encodeURIComponent(site), { method: 'DELETE' }).then(() => { state.site = ''; loadSites(); });
  });
  // Server snippet: reports crawlers that never run the tracker's JavaScript (s: 1 = from the server).
  const BOT_RE = 'bot|crawl|spider|GPT|Claude|Perplexity|meta-external|Bytespider';
  const APP = document.title || 'Analytics';
  const SERVER_SNIPPETS = {
    wp: [(o, d) => `// ${APP} – count AI crawlers that don't run JavaScript
add_action('template_redirect', function () {
  $ua = $_SERVER['HTTP_USER_AGENT'] ?? '';
  if (!preg_match('/${BOT_RE}/i', $ua)) return;
  wp_remote_post('${o}/e', ['blocking' => false, 'timeout' => 1,
    'headers' => ['Content-Type' => 'text/plain'],
    'body' => wp_json_encode(['n' => 'pageview', 's' => 1, 'd' => '${d}', 'ua' => $ua,
      'u' => (is_ssl() ? 'https://' : 'http://') . $_SERVER['HTTP_HOST'] . $_SERVER['REQUEST_URI']])]);
});`, 'Paste at the end of your theme\'s functions.php, or into a code snippets plugin.'],
    cf: [(o, d) => `// ${APP} – count AI crawlers that don't run JavaScript
export default {
  async fetch(request, env, ctx) {
    const ua = request.headers.get('user-agent') || '';
    if (/${BOT_RE}/i.test(ua)) {
      ctx.waitUntil(fetch('${o}/e', { method: 'POST', headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ n: 'pageview', s: 1, d: '${d}', ua, u: request.url }) }).catch(() => {}));
    }
    return fetch(request);
  },
};`, 'Cloudflare dashboard → Workers → Create → paste this → add a route for your site (e.g. example.com/*).'],
    node: [(o, d) => `// ${APP} – count AI crawlers that don't run JavaScript (Express, before your routes)
app.use((req, res, next) => {
  const ua = req.get('user-agent') || '';
  if (req.method === 'GET' && /${BOT_RE}/i.test(ua)) {
    fetch('${o}/e', { method: 'POST', headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ n: 'pageview', s: 1, d: '${d}', ua, u: 'https://' + req.get('host') + req.originalUrl }) }).catch(() => {});
  }
  next();
});`, 'Node 18 or newer. Add it near the top of your Express app, before the routes.'],
  };
  let serverKind = 'wp';
  function renderServerSnippet() {
    const [code, where] = SERVER_SNIPPETS[serverKind];
    $('server-snippet').textContent = code(location.origin, state.site || 'example.com');
    $('server-where').textContent = where;
    document.querySelectorAll('#server-tabs button').forEach(b => b.classList.toggle('on', b.dataset.k === serverKind));
  }
  document.querySelectorAll('#server-tabs button').forEach(b => b.addEventListener('click', () => { serverKind = b.dataset.k; renderServerSnippet(); }));
  $('copy-server').addEventListener('click', () => {
    navigator.clipboard.writeText($('server-snippet').textContent).then(() => {
      $('copy-server').textContent = 'Copied'; setTimeout(() => { $('copy-server').textContent = 'Copy'; }, 1500);
    });
  });

  $('copy').addEventListener('click', () => {
    navigator.clipboard.writeText($('snippet').textContent).then(() => {
      $('copy').textContent = 'Copied'; setTimeout(() => { $('copy').textContent = 'Copy'; }, 1500);
    });
  });

  // ---------- Share link (owner) ----------
  function renderShare(info) {
    $('share-error').textContent = '';
    $('share-off').classList.toggle('hidden', !!info.url);
    $('share-on').classList.toggle('hidden', !info.url);
    if (info.url) { $('share-url').value = info.url; $('share-open').href = info.url; }
  }
  const shareCall = method => api(method === 'POST' ? '/api/share' : '/api/share?site=' + encodeURIComponent(state.site),
    method === 'POST' ? { method, body: JSON.stringify({ site: state.site }) } : { method })
    .then(renderShare).catch(err => { $('share-error').textContent = err.message; });
  $('share-on-btn').addEventListener('click', () => shareCall('POST'));
  $('share-new').addEventListener('click', () => { if (confirm('Make a new link? The old link will stop working.')) shareCall('POST'); });
  $('share-off-btn').addEventListener('click', () => { if (confirm('Turn off the share link? People who have it will lose access.')) shareCall('DELETE'); });
  $('share-copy').addEventListener('click', () => navigator.clipboard.writeText($('share-url').value).then(() => {
    $('share-copy').textContent = 'Copied'; setTimeout(() => { $('share-copy').textContent = 'Copy'; }, 1500);
  }));

  // ---------- Traffic alerts (owner) ----------
  function renderAlert(a) {
    $('alert-on').checked = a.on;
    $('alert-threshold').value = a.threshold;
    $('alert-email').checked = a.email;
    $('alert-tg').checked = a.telegram && a.telegram_linked;
    $('tg-row').classList.toggle('hidden', !a.telegram_ready);
    $('alert-tg').disabled = !a.telegram_linked;
    $('tg-connect').classList.toggle('hidden', a.telegram_linked || !a.telegram_link);
    if (a.telegram_link) $('tg-connect').href = a.telegram_link;
    $('tg-linked').classList.toggle('hidden', !a.telegram_linked);
    $('alert-how').classList.toggle('off', !a.on);
  }
  const loadAlert = () => api('/api/alerts?site=' + encodeURIComponent(state.site)).then(renderAlert).catch(() => {});
  $('alert-on').addEventListener('change', () => $('alert-how').classList.toggle('off', !$('alert-on').checked));
  $('alert-form').addEventListener('submit', e => {
    e.preventDefault();
    const msg = $('alert-msg');
    api('/api/alerts', { method: 'PUT', body: JSON.stringify({ site: state.site, on: $('alert-on').checked,
      threshold: Number($('alert-threshold').value), email: $('alert-email').checked, telegram: $('alert-tg').checked }) })
      .then(a => { renderAlert(a); msg.className = 'note'; msg.textContent = a.on ? 'Saved. Alerts are on.' : 'Saved. Alerts are off.'; })
      .catch(err => { msg.className = 'note bad'; msg.textContent = err.message; });
  });
  // Coming back from Telegram after connecting: refresh the status.
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !SHARE && state.site) loadAlert(); });
  $('tg-unlink').addEventListener('click', () => api('/api/telegram', { method: 'DELETE' }).then(loadAlert));

  // ---------- Site health (owner) ----------
  const ago = ms => {
    const m = Math.round((Date.now() - ms) / 60_000);
    return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
  };
  const fmtWhen = ms => { const d = new Date(ms); return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const fmtLen = ms => { const m = Math.max(1, Math.round(ms / 60_000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
  const ICON = { ok: '✓', bad: '✕', warn: '!', off: '–' };
  function renderHealth(h) {
    const r = h.result;
    const pill = $('health-pill');
    pill.classList.remove('hidden', 'up', 'warn', 'down');
    pill.classList.add(h.status === 'unknown' ? 'up' : h.status);
    $('health-pill-text').textContent = h.status === 'down' ? 'Website down' : h.status === 'warn'
      ? `Online · ${r.warnings.length} warning${r.warnings.length === 1 ? '' : 's'}` : h.status === 'up' ? 'Website online' : 'Checking website…';
    $('health-checked').textContent = h.checked_at ? 'Checked ' + ago(h.checked_at) + ' · every 5 min' : '';

    const st = $('health-status'); st.textContent = '';
    st.className = 'health-status ' + h.status;
    const big = el('div', 'health-big');
    if (!r) big.append(el('span', 'health-icon', '…'), el('div', null, 'Checking your site…'));
    else {
      const text = el('div');
      if (r.ok) {
        text.append(el('b', null, h.status === 'warn' ? 'Site is up, with something to fix' : 'All good. Your site is up.'),
          el('p', null, `Home page answered in ${fmtNum(r.ms)} ms` + (h.since ? `, up since ${fmtWhen(h.since)}.` : '.')));
      } else {
        text.append(el('b', null, (h.status === 'down' ? 'Site is down: ' : 'Problem: ') + r.title), el('p', null, r.detail));
        if (h.status !== 'down') text.appendChild(el('p', 'muted small', 'Seen once. If the next check fails too, we call it down and alert you.'));
        else if (h.since) text.appendChild(el('p', 'muted small', `Down since ${fmtWhen(h.since)} (${fmtLen(Date.now() - h.since)}).`));
      }
      big.append(el('span', 'health-icon', r.ok ? (h.status === 'warn' ? '!' : '✓') : '✕'), text);
    }
    st.appendChild(big);
    if (r && r.ok) for (const w of r.warnings) {
      const wb = el('div', 'health-warning'); wb.append(el('b', null, w.title), el('span', null, ' ' + w.detail)); st.appendChild(wb);
    }

    // What was checked, one tile each.
    const box = $('health-checks'); box.textContent = '';
    if (!r) return;
    const reach = ['dns', 'refused', 'timeout', 'error'].includes(r.reason);
    const days = r.sslExpires ? Math.floor((r.sslExpires - Date.now()) / 864e5) : null;
    const ssl = r.reason === 'ssl' ? ['bad', r.title] : days == null ? ['off', reach ? 'Not checked' : 'No HTTPS certificate seen']
      : days <= 14 ? ['warn', `Expires in ${Math.max(0, days)} days`] : ['ok', `Valid, ${days} days left`];
    const tracking = !r.ok ? ['off', 'Not checked'] : r.warnings.some(w => w.reason === 'no_tracking') ? ['warn', 'Not found on home page'] : ['ok', 'Found'];
    const speed = !r.ok || !r.ms ? ['off', 'Not checked'] : r.ms > 5000 ? ['warn', (r.ms / 1000).toFixed(1) + ' s, slow'] : r.ms > 2000 ? ['warn', fmtNum(r.ms) + ' ms'] : ['ok', fmtNum(r.ms) + ' ms'];
    const tiles = [
      ['Domain & server', reach ? ['bad', r.title] : ['ok', 'Reachable']],
      ['SSL certificate', ssl],
      ['Home page', ['http', 'redirect'].includes(r.reason) ? ['bad', r.title] : reach ? ['off', 'Not checked'] : ['ok', `Loads (${r.status || 200})`]],
      ['Response time', speed],
      ['Tracking code', tracking],
    ];
    for (const [label, [state_, text]] of tiles) {
      const t = el('div', 'health-tile ' + state_);
      t.append(el('span', 'health-mark', ICON[state_]), el('div', 'health-label', label), el('div', 'health-value', text));
      box.appendChild(t);
    }

    const inc = $('health-incidents'); inc.textContent = '';
    if (h.incidents.length) {
      inc.appendChild(el('h3', null, 'Recent problems'));
      for (const i of h.incidents) {
        const row = el('div', 'incident');
        row.append(el('span', 'when', fmtWhen(i.started) + (i.ended ? ` · ${fmtLen(i.ended - i.started)}` : ' · ongoing')), el('span', null, i.title));
        row.title = i.detail;
        inc.appendChild(row);
      }
    }
  }
  const loadHealth = () => { const site = state.site; return api('/api/health?site=' + encodeURIComponent(site))
    .then(h => { if (site === state.site) renderHealth(h); }).catch(() => {}); };
  $('health-check').addEventListener('click', () => {
    const b = $('health-check'); b.disabled = true; b.textContent = 'Checking…';
    api('/api/health', { method: 'POST', body: JSON.stringify({ site: state.site }) }).then(renderHealth).catch(() => {})
      .finally(() => { b.disabled = false; b.textContent = 'Check now'; });
  });
  setInterval(() => { if (!SHARE && state.site && !document.hidden) loadHealth(); }, 60_000);

  function loadOwnerCards() {
    if (SHARE || !state.site) return;
    $('alert-msg').textContent = '';
    api('/api/share?site=' + encodeURIComponent(state.site)).then(renderShare).catch(() => {});
    $('health-pill').classList.add('hidden');
    renderHealth({ status: 'unknown', result: null, incidents: [] });
    loadHealth();
    loadAlert();
    loadLinks();
  }

  if (SHARE) {
    // View-only: one site, no account.
    const sel = $('site'); const o = el('option', null, SHARED_SITE); o.value = SHARED_SITE; sel.appendChild(o);
    state.site = SHARED_SITE;
    ['stats', 'toolbar', 'chips'].forEach(id => $(id).classList.remove('hidden'));
    document.title = SHARED_SITE + ' · ' + document.title;
    loadFunnels().then(refresh);
  } else {
    // ?setup=1 (from the "one step left" email) opens the wizard on the code step.
    window.Account.me.then(me => { renderPlanBanner(me); return loadSites(); }).then(() => { if (qs.get('setup') === '1' && state.site) openWizard(2, state.site); });
  }
  // Keep live numbers fresh while the range includes today.
  setInterval(() => { if (!document.hidden && state.to >= today() && $('range-menu').classList.contains('hidden')) load(); }, 30000);
})();
