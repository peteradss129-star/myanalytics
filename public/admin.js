// Admin portal: every customer, their plan, usage and websites; give plans, record payments, keep notes.
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const { api } = window.Account;
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const fmtDate = ms => { const d = new Date(ms); return d.getDate() + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear(); };
  const fmtShort = ms => { const d = new Date(ms); return d.getDate() + ' ' + MONTHS[d.getMonth()]; };
  const fmtInt = n => Number(n).toLocaleString('en-US');
  const money = (cur, n) => (cur === 'usd' ? '$' : '₹') + Number(n).toLocaleString(cur === 'usd' ? 'en-US' : 'en-IN');
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const say = (id, text, bad) => { const e = $(id); e.textContent = text; e.classList.toggle('bad', !!bad); };
  const DAY = 864e5;
  function ago(ms) {
    if (!ms) return null;
    const s = (Date.now() - ms) / 1000;
    if (s < 90) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    if (s < 86400 * 45) return Math.round(s / 86400) + ' days ago';
    return fmtDate(ms);
  }

  let data = null, filter = 'all', openId = null;
  const isPaying = c => data.plans.some(p => p.key === c.plan) && c.active;
  const endingSoon = c => c.active && c.until && c.until - Date.now() <= 7 * DAY;
  const nearLimit = c => c.limit && c.pageviews >= c.limit * 0.8;
  const noData = c => !c.last_seen;
  const FILTERS = [
    ['all', 'All', () => true],
    ['paying', 'Paying', isPaying],
    ['trial', 'On trial', c => c.plan === 'trial'],
    ['ending', 'Ending in 7 days', endingSoon],
    ['near', 'Near the limit', nearLimit],
    ['ended', 'Ended', c => !c.active],
    ['nodata', 'No visits yet', noData],
  ];

  // State of a customer's plan, in words and as a colour class.
  function status(c) {
    if (!c.active) return [c.plan_name, 'st-bad'];
    if (c.plan === 'trial') return ['Free trial', 'st-trial'];
    if (endingSoon(c)) return [c.plan_name, 'st-warn'];
    return [c.plan_name, 'st-good'];
  }

  // ---------- Totals ----------
  function tiles() {
    const s = data.summary, box = $('tiles'); box.textContent = '';
    const byPlan = data.plans.filter(p => s.by_plan[p.key]).map(p => `${p.name} ${s.by_plan[p.key]}`).join(' · ') || 'No paid plans yet';
    const collected = [s.collected_month.inr ? money('inr', s.collected_month.inr) : null, s.collected_month.usd ? money('usd', s.collected_month.usd) : null]
      .filter(Boolean).join(' + ') || money('inr', 0);
    const list = [
      ['Customers', fmtInt(s.customers), `${s.signups_30d} new in 30 days`, 'all'],
      ['Paying', fmtInt(s.paying), byPlan, 'paying'],
      ['On trial', fmtInt(s.trial), 'Not paying yet', 'trial'],
      ['Ending in 7 days', fmtInt(s.ending_soon), 'Trials and plans to renew', 'ending'],
      ['Near the limit', fmtInt(s.near_limit), '80% or more of their pageviews', 'near'],
      ['Collected this month', collected, 'Payments you recorded here', null],
    ];
    for (const [label, value, sub, f] of list) {
      const t = el(f ? 'button' : 'div', 'admin-tile' + (f && f === filter ? ' on' : ''));
      if (f) { t.type = 'button'; t.addEventListener('click', () => setFilter(f)); t.setAttribute('aria-pressed', String(f === filter)); }
      t.append(el('span', 'muted', label), el('b', null, value), el('small', 'muted', sub));
      box.appendChild(t);
    }
  }

  // ---------- Signups, last 30 days ----------
  function signups() {
    const box = $('signups'); box.textContent = '';
    const max = Math.max(1, ...data.signups.map(d => d.n));
    for (const d of data.signups) {
      const bar = el('span', 'bar');
      const label = `${fmtShort(d.day)}: ${d.n} signup${d.n === 1 ? '' : 's'}`;
      bar.title = label; bar.dataset.tip = label;
      const fill = el('i'); fill.style.height = (d.n ? Math.max(6, (d.n / max) * 100) : 0) + '%';
      bar.appendChild(fill); box.appendChild(bar);
    }
    const total = data.summary.signups_30d;
    $('signups-total').textContent = `${total} in the last 30 days`;
    box.setAttribute('aria-label', `New signups per day for the last 30 days, ${total} in total, most in one day ${max === 1 && !total ? 0 : max}.`);
    $('signups-from').textContent = fmtShort(data.signups[0].day);
  }

  // ---------- The list ----------
  function setFilter(f) { filter = f; tiles(); renderFilters(); renderRows(); }
  function renderFilters() {
    const box = $('filters'); box.textContent = '';
    for (const [key, name, test] of FILTERS) {
      const b = el('button', null, `${name} `); b.type = 'button';
      b.appendChild(el('span', 'count', String(data.customers.filter(test).length)));
      b.setAttribute('aria-pressed', String(key === filter));
      b.addEventListener('click', () => setFilter(key));
      box.appendChild(b);
    }
  }
  function sorted(list) {
    const by = $('sort').value;
    const key = {
      new: c => -c.created_at,
      active: c => -(c.last_seen || 0),
      usage: c => -(c.limit ? c.pageviews / c.limit : 0),
      ending: c => (c.active && c.until ? c.until : Infinity),
    }[by];
    return list.slice().sort((a, b) => key(a) - key(b));
  }
  function renderRows() {
    const q = $('q').value.trim().toLowerCase();
    const test = FILTERS.find(f => f[0] === filter)[2];
    const list = sorted(data.customers.filter(c => test(c) && (!q || c.email.toLowerCase().includes(q)
      || (c.name || '').toLowerCase().includes(q) || c.sites.some(s => s.domain.includes(q)))));
    const body = $('rows'); body.textContent = '';
    $('empty').classList.toggle('hidden', list.length > 0);
    for (const c of list) {
      const tr = el('tr'); tr.tabIndex = 0;
      tr.setAttribute('aria-label', `Open ${c.email}`);
      const who = el('td', 'c-who'); who.dataset.label = 'Customer';
      who.append(el('b', null, c.email));
      if (c.name) who.append(el('span', 'muted', c.name));
      const [stText, stCls] = status(c);
      const plan = el('td', 'c-plan'); plan.dataset.label = 'Plan';
      plan.append(el('span', 'badge ' + stCls, stText));
      if (c.until) plan.append(el('span', 'muted', (c.active ? 'until ' : 'ended ') + fmtDate(c.until)));
      const use = el('td', 'c-use'); use.dataset.label = 'Pageviews';
      if (c.limit) {
        const pct = Math.min(100, (c.pageviews / c.limit) * 100);
        const m = el('span', 'meter' + (pct >= 100 ? ' full' : pct >= 80 ? ' warn' : ''));
        const f = el('i'); f.style.width = pct + '%'; m.appendChild(f);
        use.append(el('span', null, `${fmtInt(c.pageviews)} / ${fmtInt(c.limit)}`), m);
        if (c.resets_at) use.append(el('span', 'muted', 'back to 0 on ' + fmtShort(c.resets_at)));
      } else use.append(el('span', 'muted', c.active ? 'No limit' : '—'));
      const sites = el('td', 'c-sites'); sites.dataset.label = 'Websites';
      sites.textContent = c.sites.length ? c.sites.map(s => s.domain).join(', ') : '—';
      const last = el('td', 'c-last'); last.dataset.label = 'Last visit';
      if (c.last_seen) last.textContent = ago(c.last_seen);
      else last.append(el('span', 'badge st-warn', c.sites.length ? 'Code not installed' : 'No website yet'));
      const joined = el('td', 'c-joined'); joined.dataset.label = 'Joined'; joined.textContent = fmtDate(c.created_at);
      tr.append(who, plan, use, sites, last, joined);
      const open = () => openCustomer(c.id);
      tr.addEventListener('click', open);
      tr.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
      body.appendChild(tr);
    }
  }

  // ---------- One customer ----------
  let lastFocus = null;
  function showDrawer(on) {
    $('drawer').classList.toggle('hidden', !on); $('scrim').classList.toggle('hidden', !on);
    document.body.classList.toggle('drawer-open', on);
    if (on) { lastFocus = document.activeElement; $('d-close').focus(); }
    else { openId = null; if (lastFocus) lastFocus.focus(); }
  }
  function openCustomer(id) {
    openId = id;
    api('/api/admin/customers/' + id).then(d => { if (openId === id) { fillDrawer(d); showDrawer(true); } })
      .catch(err => alert(err.message));
  }
  function fillDrawer({ customer: c, history }) {
    $('d-email').textContent = c.email;
    $('d-name').textContent = c.name || '';
    const facts = $('d-facts'); facts.textContent = '';
    const [stText] = status(c);
    const add = (k, v) => { if (v == null || v === '') return; facts.append(el('dt', null, k), el('dd', null, v)); };
    add('Plan', stText + (c.period ? ` (${c.period})` : ''));
    if (c.until) add(c.active ? 'Paid until' : 'Ended', fmtDate(c.until));
    if (c.limit) add('Pageviews', `${fmtInt(c.pageviews)} of ${fmtInt(c.limit)}` + (c.resets_at ? `, back to 0 on ${fmtDate(c.resets_at)}` : ''));
    add('Last visit recorded', ago(c.last_seen) || 'None yet');
    add('Joined', fmtDate(c.created_at));
    add('Telegram alerts', c.telegram ? 'Connected' : 'Not connected');

    const sites = $('d-sites'); sites.textContent = '';
    if (!c.sites.length) sites.append(el('li', 'muted', 'No website added yet.'));
    for (const s of c.sites) {
      const li = el('li');
      const a = el('a', null, s.domain); a.href = 'https://' + s.domain; a.target = '_blank'; a.rel = 'noopener noreferrer';
      li.append(a, el('span', 'muted', `added ${fmtDate(s.created_at)} · ${s.last_seen ? 'last visit ' + ago(s.last_seen) : 'no visits yet'}`));
      sites.append(li);
    }

    const key = $('d-plan-key'); key.textContent = '';
    for (const p of data.plans) { const o = el('option', null, `${p.name} · ${money('inr', p.inr[0])} / ${money('usd', p.usd[0])} a month`); o.value = p.key; key.appendChild(o); }
    const none = el('option', null, 'Remove plan'); none.value = 'none'; key.appendChild(none);
    key.value = data.plans.some(p => p.key === c.plan) ? c.plan : data.plans[0].key;
    $('d-period').value = c.period || 'monthly';
    $('d-amount').value = ''; $('d-note').value = ''; say('d-plan-msg', '');
    $('d-note-text').value = c.note || ''; say('d-notes-msg', '');

    const hist = $('d-history'); hist.textContent = '';
    if (!history.length) hist.append(el('li', 'muted', 'Nothing yet. Plans you give here are listed with the payment you record.'));
    for (const h of history) {
      const li = el('li');
      const name = h.plan === 'none' ? 'Plan removed' : `${h.name || h.plan}, ${h.period === 'yearly' ? '1 year' : '1 month'}`;
      li.append(el('b', null, name));
      if (h.amount) li.append(el('span', 'paid', money(h.currency, h.amount)));
      li.append(el('span', 'muted', fmtDate(h.at) + (h.until ? ` · until ${fmtDate(h.until)}` : '')));
      if (h.note) li.append(el('span', 'h-note', h.note));
      hist.append(li);
    }
  }
  $('d-plan').addEventListener('submit', e => {
    e.preventDefault();
    const id = openId, plan = $('d-plan-key').value;
    const email = $('d-email').textContent;
    if (plan === 'none' && !confirm(`Remove the plan from ${email}? Their dashboard locks and tracking stops.`)) return;
    const amount = $('d-amount').value.trim().replace(/,/g, '');
    if (amount && !(Number(amount) >= 0)) { say('d-plan-msg', 'Amount must be a number', true); return; }
    const btn = e.submitter || $('d-plan').querySelector('button[type=submit]'); btn.disabled = true;
    api('/api/admin/plan', { method: 'POST', body: JSON.stringify({ id, plan, period: $('d-period').value, amount: amount || null, currency: $('d-cur').value, note: $('d-note').value }) })
      .then(d => { if (d.customer) fillDrawer(d); say('d-plan-msg', 'Saved'); return load(); })
      .catch(err => say('d-plan-msg', err.message, true))
      .finally(() => { btn.disabled = false; });
  });
  $('d-notes').addEventListener('submit', e => {
    e.preventDefault();
    const id = openId, note = $('d-note-text').value;
    api('/api/admin/note', { method: 'POST', body: JSON.stringify({ id, note }) })
      .then(() => { say('d-notes-msg', 'Saved'); const c = data.customers.find(x => x.id === id); if (c) c.note = note; })
      .catch(err => say('d-notes-msg', err.message, true));
  });
  $('d-close').addEventListener('click', () => showDrawer(false));
  $('scrim').addEventListener('click', () => showDrawer(false));
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('drawer').classList.contains('hidden')) showDrawer(false); });

  // ---------- Messages from the contact form ----------
  const TOPICS = { bug: '🐞 Bug', idea: '💡 Idea', question: '💬 Question', billing: '💳 Billing' };
  function renderMessages(list) {
    const box = $('messages'); box.textContent = '';
    const open = list.filter(m => !m.done).length;
    $('messages-count').textContent = list.length ? `${open} open · ${list.length} in all` : '';
    $('messages-empty').classList.toggle('hidden', list.length > 0);
    for (const m of list) {
      const li = el('li', 'msg' + (m.done ? ' is-done' : ''));
      const head = el('div', 'msg-head');
      head.append(el('span', 'msg-topic t-' + m.topic, TOPICS[m.topic] || m.topic));
      const who = el('a', 'msg-who', m.name ? `${m.name} · ${m.email}` : m.email);
      who.href = 'mailto:' + m.email + '?subject=' + encodeURIComponent('Re: your message to ' + document.title.split('·').pop().trim());
      head.append(who);
      if (m.user_id) head.append(el('span', 'msg-tag', 'Customer'));
      head.append(el('span', 'muted msg-when', ago(m.at)));
      li.append(head);
      if (m.page) li.append(el('div', 'muted msg-page', 'Page: ' + m.page));
      li.append(el('p', 'msg-body', m.body));
      const acts = el('div', 'msg-acts');
      const done = el('button', 'ghost', m.done ? 'Mark as open' : 'Mark as done');
      done.type = 'button';
      done.addEventListener('click', () => api('/api/admin/messages/' + m.id, { method: 'PATCH', body: JSON.stringify({ done: !m.done }) }).then(loadMessages));
      const del = el('button', 'ghost danger', 'Delete');
      del.type = 'button';
      del.addEventListener('click', () => { if (confirm('Delete this message?')) api('/api/admin/messages/' + m.id, { method: 'DELETE' }).then(loadMessages); });
      acts.append(done, del);
      li.append(acts);
      box.append(li);
    }
  }
  function loadMessages() {
    return api('/api/admin/messages').then(d => renderMessages(d.messages)).catch(err => { $('messages-count').textContent = err.message; });
  }
  loadMessages();

  // ---------- Load ----------
  function load() {
    return api('/api/admin/overview').then(d => { data = d; tiles(); signups(); renderFilters(); renderRows(); });
  }
  $('q').addEventListener('input', () => { if (data) renderRows(); });
  $('sort').addEventListener('change', () => { if (data) renderRows(); });
  load().catch(err => { $('tiles').textContent = err.message; });
})();
