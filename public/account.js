// Header shared by the dashboard and settings: trial pill and account menu.
(() => {
  'use strict';
  const $ = id => document.getElementById(id);

  function api(path, opts = {}) {
    if (opts.body) opts.headers = { 'Content-Type': 'application/json' };
    return fetch(path, opts).then(r => {
      if (r.status === 401) { location.href = '/login'; throw new Error('Not logged in'); }
      return r.json().then(d => { if (!r.ok) throw new Error(d.error || 'Something went wrong'); return d; });
    });
  }

  const initials = me => {
    const src = (me.name || me.email.split('@')[0]).replace(/[^\p{L}\p{N} ._-]/gu, ' ').trim();
    const parts = src.split(/[ ._-]+/).filter(Boolean);
    return ((parts[0] || '?')[0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
  };

  function render(me) {
    $('account-name').textContent = me.name || me.email.split('@')[0];
    $('account-email').textContent = me.email;
    $('avatar').textContent = initials(me);
    const trial = $('trial');
    const full = me.usage && me.usage.pageviews >= me.usage.limit;
    const text = me.plan === 'trial' ? `${me.trial_days_left} trial ${me.trial_days_left === 1 ? 'day' : 'days'} left`
      : me.plan === 'trial_ended' ? 'Trial ended' : me.plan === 'expired' ? 'Plan ended' : full ? 'Pageview limit reached' : null;
    if (text) {
      $('trial-text').textContent = text;
      trial.querySelector('b').textContent = me.plans_open === false ? 'Plans coming soon' : full && me.active ? 'Upgrade' : 'Choose a plan';
      trial.classList.toggle('ended', !me.active || full);
      trial.classList.remove('hidden');
    } else trial.classList.add('hidden');
    const link = (id, href) => { const a = $(id); if (href) { a.href = href; a.classList.remove('hidden'); } else a.classList.add('hidden'); };
    link('link-help', me.links.help);
    link('link-feedback', me.links.feedback);
    link('link-support', me.links.support ? 'mailto:' + me.links.support : null);
    link('link-admin', me.is_admin ? '/admin' : null);
  }

  const menu = $('account-menu'), btn = $('account-btn');
  const close = () => { menu.classList.add('hidden'); btn.setAttribute('aria-expanded', 'false'); };
  btn.addEventListener('click', e => {
    e.stopPropagation();
    const open = menu.classList.contains('hidden');
    menu.classList.toggle('hidden', !open); btn.setAttribute('aria-expanded', String(open));
  });
  menu.addEventListener('click', e => e.stopPropagation());
  document.addEventListener('click', close);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
  $('logout').addEventListener('click', () => api('/api/logout', { method: 'POST' }).then(() => { location.href = '/login'; }));

  // Theme: apply at once, then save to the account. Pages redraw charts on 'themechange'.
  const root = document.documentElement;
  const mark = theme => document.querySelectorAll('[data-set-theme]').forEach(b =>
    b.setAttribute('aria-pressed', String(b.dataset.setTheme === theme)));
  function applyTheme(theme) {
    if (theme === 'light' || theme === 'dark') root.dataset.theme = theme; else delete root.dataset.theme;
    mark(theme);
    window.dispatchEvent(new Event('themechange'));
  }
  mark(root.dataset.theme || 'system');
  document.addEventListener('click', e => {
    const b = e.target.closest('[data-set-theme]');
    if (!b) return;
    const theme = b.dataset.setTheme, before = root.dataset.theme || 'system';
    if (theme === before) return;
    applyTheme(theme);
    const msg = document.getElementById('theme-msg');
    api('/api/me', { method: 'PATCH', body: JSON.stringify({ theme }) })
      .then(() => { if (msg) { msg.className = 'note'; msg.textContent = 'Saved'; } })
      .catch(err => { applyTheme(before); if (msg) { msg.className = 'note bad'; msg.textContent = err.message; } });
  }, true); // capture: the account menu stops click propagation
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => window.dispatchEvent(new Event('themechange')));

  const me = api('/api/me').then(d => { render(d); return d; });
  window.Account = { me, api, render };
})();
