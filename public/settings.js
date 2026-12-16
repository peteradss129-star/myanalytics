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
      $('usage-reset').textContent = me.plan === 'trial' ? (u.pageviews >= u.limit ? 'Tracking paused until you choose a plan' : 'For your whole trial')
        : u.pageviews >= u.limit ? `Tracking paused until ${fmtDate(u.resets_at)}` : `Back to 0 on ${fmtDate(u.resets_at)}`;
      $('usage-fill').style.width = pct + '%';
      $('usage-bar').setAttribute('aria-valuenow', String(Math.round(pct)));
      $('usage').classList.toggle('warn', pct >= 80 && pct < 100);
      $('usage').classList.toggle('full', pct >= 100);
      $('usage').classList.remove('hidden');
    }
    $('plan-note').textContent = me.plan === 'owner' ? '' : `Every plan has every feature. Pageviews are counted across all your sites, per month from the day your plan started.${me.sites && me.sites.limit ? ` You use ${me.sites.used} of ${me.sites.limit} website${me.sites.limit === 1 ? '' : 's'}.` : ''}`;
    if (me.plan !== 'owner') { $('plan-pick').classList.remove('hidden'); renderPick(me); }
    if (me.is_admin) loadAdmin();
  }

  function renderPick(me) {
    document.querySelectorAll('#plan-pick [data-per]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.per === pick.per)));
    document.querySelectorAll('#plan-pick [data-cur]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.cur === pick.cur)));
    $('pick-title').textContent = ['trial', 'trial_ended', 'expired'].includes(me.plan) ? 'Choose a plan' : 'Change or renew your plan';
    const box = $('plan-opts'); box.textContent = '';
    const used = me.usage ? me.usage.pageviews : 0;
    const support = me.links.support;
    for (const p of me.plans) {
      const current = p.key === me.plan;
      const card = el('div', 'plan-opt' + (current ? ' current' : '') + (p.key === 'growth' ? ' hot' : ''));
      if (current) card.appendChild(el('span', 'opt-tag', 'Your plan'));
      else if (p.key === 'growth') card.appendChild(el('span', 'opt-tag hot', 'Most popular'));
      card.appendChild(el('b', 'opt-name', p.name));
      card.appendChild(el('span', 'opt-pv', `${fmtInt(p.pageviews)} pageviews / month`));
      card.appendChild(el('span', 'opt-pv', p.sites === 1 ? '1 website' : `Up to ${p.sites} websites`));
      const price = pick.per === 'm' ? p[pick.cur][0] : p[pick.cur][1];
      const pr = el('div', 'opt-price'); pr.appendChild(el('span', null, money(pick.cur, price))); pr.appendChild(el('small', null, pick.per === 'm' ? '/month' : '/year'));
      card.appendChild(pr);
      if (pick.per === 'y') card.appendChild(el('span', 'opt-eq', `${money(pick.cur, Math.round(p[pick.cur][1] / 12))} a month`));
      if (used > p.pageviews) card.appendChild(el('span', 'opt-small', 'Smaller than your traffic this month'));
      else if (me.sites && me.sites.used > p.sites) card.appendChild(el('span', 'opt-small', `You have ${me.sites.used} websites`));
      const period = pick.per === 'y' ? 'yearly' : 'monthly';
      const a = el('a', 'btn-like' + (p.key === 'growth' || current ? ' primary' : ''), current ? `Renew ${p.name}` : `Choose ${p.name}`);
      if (support) {
        const subject = `Plan request: ${p.name} (${period}, ${money(pick.cur, price)})`;
        const body = `Hi,\n\nI'd like the ${p.name} plan (${period}, ${money(pick.cur, price)}) for my account ${me.email}.\nPlease send me the payment details.\n\nThanks!`;
        a.href = `mailto:${support}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
      } else a.setAttribute('aria-disabled', 'true');
      card.appendChild(a);
      box.appendChild(card);
    }
    $('pay-note').textContent = support
      ? 'Online payment by UPI and card is coming soon. For now, choosing a plan e-mails us; we reply with payment details and switch your plan on the same day.'
      : 'Online payment by UPI and card is coming soon.';
  }
  document.querySelectorAll('#plan-pick [data-per], #plan-pick [data-cur]').forEach(b => b.addEventListener('click', () => {
    if (b.dataset.per) pick.per = b.dataset.per; else { pick.cur = b.dataset.cur; localStorage.setItem('cur', pick.cur); }
    window.Account.me.then(renderPick);
  }));

  // ---------- Admin: customers and their plans ----------
  let admin = null;
  function loadAdmin() {
    $('admin').classList.remove('hidden');
    api('/api/admin/users').then(d => { admin = d; renderAdmin(); }).catch(err => say('admin-msg', err.message, true));
  }
  function renderAdmin() {
    const q = $('admin-search').value.trim().toLowerCase();
    const list = $('admin-list'); list.textContent = '';
    const rows = admin.users.filter(u => !q || u.email.toLowerCase().includes(q));
    const n = k => admin.users.filter(u => u.plan === k).length;
    const paid = admin.users.filter(u => admin.plans.some(p => p.key === u.plan)).length;
    $('admin-sum').textContent = `${admin.users.length - n('owner')} customers · ${paid} paying · ${n('trial')} on trial · ${n('trial_ended') + n('expired')} ended`;
    if (!rows.length) { list.appendChild(el('p', 'muted', 'No customers match.')); return; }
    for (const u of rows.slice(0, 100)) {
      const row = el('div', 'admin-row');
      const who = el('div', 'admin-who');
      who.appendChild(el('b', null, u.email));
      const status = u.plan === 'owner' ? 'Owner' : `${u.plan_name}${u.until && u.plan !== 'trial_ended' ? (u.active ? ' · until ' : ' · ended ') + fmtDate(u.until) : ''}`;
      const use = u.pageviews == null ? '' : ` · ${fmtInt(u.pageviews)}${u.limit ? ' / ' + fmtInt(u.limit) : ''} pageviews${u.resets_at ? ', back to 0 on ' + fmtDate(u.resets_at) : ''}`;
      who.appendChild(el('span', 'muted', `${status} · ${u.sites} site${u.sites === 1 ? '' : 's'}${use}`));
      who.appendChild(el('span', 'muted', `Joined ${fmtDate(u.created_at)}${u.name ? ' · ' + u.name : ''}`));
      row.appendChild(who);
      if (u.plan !== 'owner') {
        const form = el('form', 'admin-set');
        const plan = el('select'); plan.setAttribute('aria-label', 'Plan for ' + u.email);
        for (const p of admin.plans) { const o = el('option', null, p.name); o.value = p.key; plan.appendChild(o); }
        const none = el('option', null, 'No plan'); none.value = 'none'; plan.appendChild(none);
        plan.value = admin.plans.some(p => p.key === u.plan) ? u.plan : 'growth';
        const per = el('select'); per.setAttribute('aria-label', 'Period');
        for (const [v, n] of [['monthly', '+1 month'], ['yearly', '+1 year']]) { const o = el('option', null, n); o.value = v; per.appendChild(o); }
        if (u.period) per.value = u.period;
        const go = el('button', 'ghost', 'Apply'); go.type = 'submit';
        form.append(plan, per, go);
        form.addEventListener('submit', e => {
          e.preventDefault();
          if (plan.value === 'none' && !confirm(`Remove the plan from ${u.email}? Their dashboard locks and tracking stops.`)) return;
          go.disabled = true;
          api('/api/admin/plan', { method: 'POST', body: JSON.stringify({ id: u.id, plan: plan.value, period: per.value }) })
            .then(d => { admin = d; renderAdmin(); say('admin-msg', `Saved for ${u.email}`); })
            .catch(err => { go.disabled = false; say('admin-msg', err.message, true); });
        });
        row.appendChild(form);
      }
      list.appendChild(row);
    }
  }
  $('admin-search').addEventListener('input', () => { if (admin) renderAdmin(); });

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
