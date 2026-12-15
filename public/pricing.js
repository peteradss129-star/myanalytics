// Landing page pricing: monthly/yearly and ₹/$ switches. India sees rupees first.
(() => {
  'use strict';
  const box = document.getElementById('pricing');
  if (!box) return;
  let cur = localStorage.getItem('cur');
  if (cur !== 'inr' && cur !== 'usd') {
    const tz = (Intl.DateTimeFormat().resolvedOptions().timeZone || '');
    cur = /^Asia\/(Kolkata|Calcutta)$/.test(tz) ? 'inr' : 'usd';
  }
  const set = (k, v) => {
    box.dataset[k] = v;
    box.querySelectorAll(`.price-toggles [data-${k}]`).forEach(b => b.setAttribute('aria-pressed', String(b.dataset[k] === v)));
  };
  set('cur', cur); set('per', 'm');
  box.querySelectorAll('.price-toggles button').forEach(b => b.addEventListener('click', () => {
    if (b.dataset.cur) { set('cur', b.dataset.cur); localStorage.setItem('cur', b.dataset.cur); } else set('per', b.dataset.per);
  }));
})();
