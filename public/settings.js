(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const { api, render } = window.Account;
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const fmtDate = ms => { const d = new Date(ms); return d.getDate() + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear(); };
  const say = (id, text, bad) => { const e = $(id); e.textContent = text; e.classList.toggle('bad', !!bad); };

  function showPlan(me) {
    if (me.plan === 'owner') {
      $('plan-name').textContent = 'Owner';
      $('plan-detail').textContent = 'This is the account that runs this server. No limits.';
      $('plan-note').textContent = '';
      return;
    }
    const left = me.trial_days_left;
    $('plan-name').textContent = left > 0 ? 'Free trial' : 'Trial ended';
    $('plan-detail').textContent = left > 0
      ? `${left} ${left === 1 ? 'day' : 'days'} left · ends ${fmtDate(me.trial_ends)}`
      : `Ended ${fmtDate(me.trial_ends)}`;
    const total = (me.trial_ends - me.created_at) || 1;
    $('trial-fill').style.width = Math.max(0, Math.min(100, ((me.trial_ends - Date.now()) / total) * 100)) + '%';
    $('trial-meter').classList.remove('hidden');
    $('plan-note').textContent = 'Paid plans are coming soon. Your sites keep tracking visitors in the meantime.';
  }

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
