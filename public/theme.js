// Light/dark toggle for the public pages. The choice is kept in the same non-secret "theme" cookie the
// server reads, so the next page arrives already in that theme (no flash).
(() => {
  'use strict';
  const root = document.documentElement;
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const current = () => root.dataset.theme || (dark.matches ? 'dark' : 'light');
  const label = () => document.querySelectorAll('[data-theme-toggle]').forEach(b => {
    b.setAttribute('aria-label', current() === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
  });
  document.addEventListener('click', e => {
    if (!e.target.closest('[data-theme-toggle]')) return;
    const next = current() === 'dark' ? 'light' : 'dark';
    root.dataset.theme = next;
    document.cookie = `theme=${next}; Path=/; Max-Age=31536000; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`;
    label();
    window.dispatchEvent(new Event('themechange'));
  });
  dark.addEventListener('change', label);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', label); else label();
})();
