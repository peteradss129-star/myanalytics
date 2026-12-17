(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const { api, render } = window.Account;
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const fmtDate = ms => { const d = new Date(ms); return d.getDate() + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear(); };
  const say = (id, text, bad) => { const e = $(id); e.textContent = text; e.classList.toggle('bad', !!bad); };

  const fmtInt = n => Number(n).toLocaleString('en-US');
  const money = (cur, n) => (cur === 'inr' ? '₹' : '$') + Number(n).toLocaleString(cur === 'inr' ? 'en-IN' : 'en-US');
  const pick = { per: 'm', cur: /^Asia\/(Kolkata|Calcutta)$/.test(Intl.DateTimeFormat().resolvedOptions().timeZone || '') ? 'inr' : 'usd' };
  if (['inr', 'usd'].includes(localStorage.getItem('cur'))) pick.cur = localStorage.getItem('cur');
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  function showPlan(me) {
    const left = me.trial_days_left;
    const detail = {
      owner: 'This is the account that runs this server. No limits.',
      trial: `${left} ${left === 1 ? 'day' : 'days'} left · ends ${me.trial_ends && fmtDate(me.trial_ends)}`,
      trial_ended: `Ended ${me.trial_ends && fmtDate(me.trial_ends)}. Your dashboard is locked and new visits aren't recorded. Your data is kept.`,
      expired: `Ran out ${me.plan_until && fmtDate(me.plan_until)}. Your dashboard is locked and new visits aren't recorded. Your data is kept.`,
    }[me.plan] || `${me.period === 'yearly' ? 'Yearly' : 'Monthly'} · paid until ${fmtDate(me.plan_until)}`;
    $('plan-name').textContent = me.plan_name;
    $('plan-detail').textContent = detail;
    if (me.plan === 'trial') {
      const total = (me.trial_ends - me.created_at) || 1;
      $('trial-fill').style.width = Math.max(0, Math.min(100, ((me.trial_ends - Date.now()) / total) * 100)) + '%';
      $('trial-meter').classList.remove('hidden');
    }
    if (me.usage) {
      const u = me.usage, pct = Math.min(100, (u.pageviews / u.limit) * 100);
      $('usage-text').textContent = `${fmtInt(u.pageviews)} of ${fmtInt(u.limit)} pageviews since ${fmtDate(u.since)}`;
      $('usage-reset').textContent = me.plan === 'trial' ? (u.pageviews >= u.limit ? (me.plans_open === false ? 'Tracking paused' : 'Tracking paused until you choose a plan') : 'For your whole trial')
        : u.pageviews >= u.limit ? `Tracking paused until ${fmtDate(u.resets_at)}` : `Back to 0 on ${fmtDate(u.resets_at)}`;
      $('usage-fill').style.width = pct + '%';
      $('usage-bar').setAttribute('aria-valuenow', String(Math.round(pct)));
      $('usage').classList.toggle('warn', pct >= 80 && pct < 100);
      $('usage').classList.toggle('full', pct >= 100);
      $('usage').classList.remove('hidden');
    }
    $('plan-note').textContent = me.plan === 'owner' ? '' : `${['trial', 'trial_ended'].includes(me.plan) ? '' : 'Pro has every feature and unlimited websites. '}Pageviews are counted across all your sites, per month from the day your plan started.${me.sites && me.sites.limit ? ` You use ${me.sites.used} of ${me.sites.limit} website${me.sites.limit === 1 ? '' : 's'}.` : ''}`;
    if (me.plan !== 'owner') { $('plan-pick').classList.remove('hidden'); renderPick(me); }
    if (me.is_admin) $('admin').classList.remove('hidden');
  }

  // One plan, Pro: a slider over its steps. Starts on the current step, or the smallest that fits this month's traffic.
  function renderPick(me) {
    document.querySelectorAll('#plan-pick [data-per]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.per === pick.per)));
    document.querySelectorAll('#plan-pick [data-cur]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.cur === pick.cur)));
    const fresh = ['trial', 'trial_ended', 'expired'].includes(me.plan);
    const open = me.plans_open !== false;
    $('pick-title').textContent = !open ? 'Pro: coming soon' : fresh ? 'Choose your Pro step' : 'Change or renew your plan';
    const box = $('plan-opts'); box.textContent = '';
    const used = me.usage ? me.usage.pageviews : 0;
    const support = me.links.support;
    const steps = me.plans;
    if (pick.step == null) {
      const cur = steps.findIndex(p => p.key === me.plan);
      pick.step = cur >= 0 ? cur : Math.max(0, steps.findIndex(p => p.pageviews >= used));
    }
    const card = el('div', 'plan-opt pro-opt');
    const top = el('div', 'opt-top');
    const left = el('div');
    left.appendChild(el('b', 'opt-name', 'Pro'));
    const pv = el('span', 'opt-pv'); left.appendChild(pv);
    const pr = el('div', 'opt-price'); const prV = el('span'); pr.append(prV, el('small', null, pick.per === 'm' ? '/month' : '/year'));
    top.append(left, pr);
    const range = el('input'); range.type = 'range'; range.min = '0'; range.max = String(steps.length - 1); range.step = '1'; range.value = String(pick.step);
    range.className = 'opt-range'; range.setAttribute('aria-label', 'Pageviews a month');
    const scale = el('div', 'opt-scale');
    steps.forEach(p => scale.appendChild(el('span', null, p.name.replace('Pro ', ''))));
    const eq = el('span', 'opt-eq'), small = el('span', 'opt-small'), tag = el('span', 'opt-tag', 'Your plan');
    const a = el('a', 'btn-like primary');
    card.append(tag, top, range, scale, eq, small, a);
    box.appendChild(card);
    const show = () => {
      const p = steps[pick.step = Number(range.value)], current = p.key === me.plan;
      const price = pick.per === 'm' ? p[pick.cur][0] : p[pick.cur][1];
      pv.textContent = `${fmtInt(p.pageviews)} pageviews / month · unlimited websites`;
      prV.textContent = money(pick.cur, price);
      range.setAttribute('aria-valuetext', `${fmtInt(p.pageviews)} pageviews a month`);
      range.style.setProperty('--fill', `${pick.step / (steps.length - 1) * 100}%`);
      scale.querySelectorAll('span').forEach((x, k) => x.classList.toggle('on', k === pick.step));
      eq.textContent = pick.per === 'y' ? `${money(pick.cur, Math.round(p[pick.cur][1] / 12))} a month, billed yearly` : 'Billed monthly';
      small.textContent = used > p.pageviews ? 'Smaller than your traffic this month' : '';
      tag.hidden = !current; card.classList.toggle('current', current);
      const period = pick.per === 'y' ? 'yearly' : 'monthly';
      a.textContent = current ? `Renew ${p.name}` : `Choose ${p.name}`;
      if (!open) {   // paid plans not on sale yet: prices to look at, no button to buy
        a.textContent = 'Coming soon'; a.removeAttribute('href'); a.setAttribute('aria-disabled', 'true');
      } else if (support) {
        const subject = `Plan request: ${p.name} (${period}, ${money(pick.cur, price)})`;
        const body = `Hi,\n\nI'd like the ${p.name} plan (${fmtInt(p.pageviews)} pageviews a month, ${period}, ${money(pick.cur, price)}) for my account ${me.email}.\nPlease send me the payment details.\n\nThanks!`;
        a.href = `mailto:${support}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
      } else a.setAttribute('aria-disabled', 'true');
    };
    range.addEventListener('input', show);
    show();
    const more = el('p', 'muted small opt-more');
    const last = steps[steps.length - 1];
    more.append(`More than ${fmtInt(last.pageviews)} pageviews a month? `);
    if (support) { const m = el('a', null, 'Contact us'); m.href = `mailto:${support}?subject=${encodeURIComponent(`Pro plan for more than ${fmtInt(last.pageviews)} pageviews`)}`; more.append(m, '.'); }
    else more.append('Contact us.');
    box.appendChild(more);
    $('pay-note').textContent = !open
      ? 'Paid plans open soon. Until then your free trial has every feature, and we\'ll e-mail you as soon as you can pick a plan.'
      : support
      ? 'Online payment by UPI and card is coming soon. For now, choosing a plan e-mails us; we reply with payment details and switch your plan on the same day.'
      : 'Online payment by UPI and card is coming soon.';
  }
  document.querySelectorAll('#plan-pick [data-per], #plan-pick [data-cur]').forEach(b => b.addEventListener('click', () => {
    if (b.dataset.per) pick.per = b.dataset.per; else { pick.cur = b.dataset.cur; localStorage.setItem('cur', pick.cur); }
    window.Account.me.then(renderPick);
  }));


  window.Account.me.then(me => {
    $('name').value = me.name || '';
    $('email-ro').value = me.email;
    showPlan(me);
    if (location.hash) { const t = document.querySelector(location.hash); if (t) t.scrollIntoView(); }
  });

  $('profile-form').addEventListener('submit', e => {
    e.preventDefault();
    api('/api/me', { method: 'PATCH', body: JSON.stringify({ name: $('name').value }) })
      .then(me => { render(me); say('profile-msg', 'Saved'); })
      .catch(err => say('profile-msg', err.message, true));
  });

  $('password-form').addEventListener('submit', e => {
    e.preventDefault();
    if ($('new-password').value !== $('confirm').value) return say('password-msg', 'The new passwords do not match.', true);
    api('/api/password', { method: 'POST', body: JSON.stringify({ current: $('current').value, password: $('new-password').value }) })
      .then(() => { e.target.reset(); say('password-msg', 'Password changed'); })
      .catch(err => say('password-msg', err.message, true));
  });

  $('delete-form').addEventListener('submit', e => {
    e.preventDefault();
    if (!confirm('Delete your account and all data for good?')) return;
    api('/api/me', { method: 'DELETE', body: JSON.stringify({ password: $('delete-password').value }) })
      .then(() => { location.href = '/signup'; })
      .catch(err => say('delete-msg', err.message, true));
  });
})();
