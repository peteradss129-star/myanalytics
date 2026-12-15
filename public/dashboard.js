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
    prop: null, funnels: [], funnel: null, editingFunnel: false };
  try { const f = JSON.parse(qs.get('filters') || '{}'); if (f && typeof f === 'object') state.filters = f; } catch {}
  {
    const p = PRESETS.find(x => x.key === (qs.get('period') || '7d'));
    const r = p ? p.range(today()) : PRESETS[2].range(today());
    const valid = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
    state.from = valid(qs.get('from')) ? qs.get('from') : r[0];
    state.to = valid(qs.get('to')) ? qs.get('to') : r[1];
  }

  function saveUrl() {
    const p = new URLSearchParams();
    if (state.site) p.set('site', state.site);
    const preset = currentPreset();
    if (preset) { if (preset.key !== '7d') p.set('period', preset.key); }
    else { p.set('from', state.from); p.set('to', state.to); }
    if (Object.keys(state.filters).length) p.set('filters', JSON.stringify(state.filters));
    if (state.metric !== 'visitors') p.set('metric', state.metric);
    history.replaceState(null, '', p.toString() ? '?' + p : location.pathname);
  }

  const currentPreset = () => PRESETS.find(p => { const r = p.range(today()); return r[0] === state.from && r[1] === state.to; });

  // ---------- API ----------
  function api(path, opts = {}) {
    if (opts.body) opts.headers = { 'Content-Type': 'application/json' };
    return fetch(path, opts).then(r => {
      if (r.status === 401) { location.href = '/login'; throw new Error('Not logged in'); }
      return r.json().then(d => { if (!r.ok) throw new Error(d.error || 'Something went wrong'); return d; });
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
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => lastData && chart(lastData), 120); });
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
    return api('/api/funnels?site=' + encodeURIComponent(state.site)).then(list => {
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
    const add = el('button', 'ghost', '+ New funnel'); add.type = 'button';
    add.addEventListener('click', () => { state.editingFunnel = true; renderPanel(goalsPanel(), d); });
    tools.appendChild(add);
    if (state.funnel) {
      const del = el('button', 'ghost danger', 'Delete'); del.type = 'button';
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
  // ---------- Live counter ----------
  // Polls a small endpoint every 10 s; the number counts up or down to its new value.
  let liveShown = 0, liveAnim;
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  function setLive(n) {
    const box = $('live-box'), num = $('realtime');
    box.classList.toggle('quiet', !n);
    if (n === liveShown) { num.textContent = fmtNum(n); return; }
    const from = liveShown; liveShown = n;
    cancelAnimationFrame(liveAnim);
    if (reduceMotion.matches) { num.textContent = fmtNum(n); return; }
    box.classList.remove('bump'); void box.offsetWidth; box.classList.add('bump');
    const t0 = performance.now(), dur = 600;
    const step = t => {
      const k = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - k, 3);
      num.textContent = fmtNum(Math.round(from + (n - from) * e));
      if (k < 1) liveAnim = requestAnimationFrame(step);
    };
    liveAnim = requestAnimationFrame(step);
  }
  function renderSpark(minutes) {
    const svg = $('live-spark'); svg.textContent = '';
    const ns = 'http://www.w3.org/2000/svg', H = 28, max = Math.max(1, ...minutes);
    minutes.forEach((v, i) => {
      const h = v ? Math.max(3, (v / max) * H) : 1.5;
      const r = document.createElementNS(ns, 'rect');
      r.setAttribute('x', i * 3); r.setAttribute('y', H - h); r.setAttribute('width', 2); r.setAttribute('height', h);
      r.setAttribute('rx', v ? 1 : 0);
      r.setAttribute('class', v ? 'on' : 'off');
      const tip = document.createElementNS(ns, 'title');
      const ago = 29 - i;
      tip.textContent = `${v} visitor${v === 1 ? '' : 's'} · ${ago ? ago + ' min ago' : 'this minute'}`;
      r.appendChild(tip);
      svg.appendChild(r);
    });
  }
  let liveSeq = 0;
  function pollLive() {
    if (!state.site || document.hidden) return;
    const my = ++liveSeq, site = state.site;
    api('/api/live?site=' + encodeURIComponent(site)).then(l => {
      if (my !== liveSeq || site !== state.site) return;
      setLive(l.visitors);
      renderSpark(l.minutes);
      $('bots-live').textContent = fmtNum(l.bots);
      $('bots-live-wrap').classList.toggle('hidden', !l.bots);
    }).catch(() => {});
  }
  setInterval(pollLive, 10000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pollLive(); });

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

  // ---------- Loading ----------
  let seq = 0;
  function load() {
    if (!state.site) return;
    const my = ++seq;
    $('snippet').textContent = `<script defer data-domain="${state.site}" src="${location.origin}/js/s.js"></script>`;
    $('stats').classList.add('loading');
    const p = new URLSearchParams({ site: state.site, from: state.from, to: state.to,
      tzo: String(-new Date().getTimezoneOffset()), filters: JSON.stringify(state.filters) });
    if (state.prop) p.set('prop', state.prop);
    if (state.funnel) p.set('funnel', String(state.funnel));
    return api('/api/stats?' + p).then(d => {
      if (my !== seq) return;
      $('stats').classList.remove('loading');
      setLive(d.realtime);
      renderBotsPill(d.bots);
      pollLive();
      $('site-status').textContent = d.pageviews || Object.keys(state.filters).length ? ''
        : 'No pageviews in this period yet. Add the tracking code, then open your site.';
      renderKpis(d);
      chart(d);
      document.querySelectorAll('.panel').forEach(panel => renderPanel(panel, d));
    }).catch(() => { if (my === seq) $('stats').classList.remove('loading'); });
  }
  function refresh() { renderRange(); renderChips(); saveUrl(); load(); }

  // ---------- Sites ----------
  function showAddSite(show, required) {
    $('add-site').classList.toggle('hidden', !show);
    $('add-site-cancel').classList.toggle('hidden', !!required);
    $('add-site-error').textContent = '';
    if (show) $('new-domain').focus();
  }
  function loadSites(select) {
    return api('/api/sites').then(sites => {
      const sel = $('site'); sel.textContent = '';
      const none = !sites.length;
      ['stats', 'toolbar', 'chips'].forEach(id => $(id).classList.toggle('hidden', none));
      if (none) { state.site = ''; showAddSite(true, true); return; }
      showAddSite(false);
      for (const s of sites) { const o = el('option', null, s); o.value = s; sel.appendChild(o); }
      const want = select || state.site;
      state.site = sites.includes(want) ? want : sites[0];
      sel.value = state.site;
      loadFunnels().then(refresh);
    });
  }
  $('site').addEventListener('change', () => {
    state.site = $('site').value; state.filters = {}; state.prop = null; localStorage.setItem('site', state.site);
    loadFunnels().then(refresh);
  });
  $('add-site-btn').addEventListener('click', () => showAddSite(true));
  $('add-site-cancel').addEventListener('click', () => showAddSite(false));
  $('add-site-form').addEventListener('submit', e => {
    e.preventDefault();
    api('/api/sites', { method: 'POST', body: JSON.stringify({ domain: $('new-domain').value }) })
      .then(d => { $('new-domain').value = ''; localStorage.setItem('site', d.domain); state.filters = {}; return loadSites(d.domain); })
      .catch(err => { $('add-site-error').textContent = err.message; });
  });
  $('delete-site').addEventListener('click', () => {
    const site = state.site;
    if (!site || !confirm(`Remove ${site} and delete all its data? This cannot be undone.`)) return;
    api('/api/sites?domain=' + encodeURIComponent(site), { method: 'DELETE' }).then(() => { state.site = ''; loadSites(); });
  });
  $('copy').addEventListener('click', () => {
    navigator.clipboard.writeText($('snippet').textContent).then(() => {
      $('copy').textContent = 'Copied'; setTimeout(() => { $('copy').textContent = 'Copy'; }, 1500);
    });
  });

  window.Account.me.then(() => loadSites());
  // Keep live numbers fresh while the range includes today.
  setInterval(() => { if (!document.hidden && state.to >= today() && $('range-menu').classList.contains('hidden')) load(); }, 30000);
})();
