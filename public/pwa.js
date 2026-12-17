// The installable app. On every page: registers the small offline worker and keeps the browser bar in
// the page's colours. On the signed-in pages: offers "Install app" (a card and an account-menu item),
// celebrates the install, and shows a slim note while the connection is down.
(() => {
  'use strict';
  const root = document.documentElement;
  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (standalone()) root.classList.add('is-app');

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname))) {
    addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
  }

  // Browser bar colour: follows the device, or the theme the account chose.
  const BAR = { light: '#F7F3EC', dark: '#0E0F13' };
  const metas = [...document.querySelectorAll('meta[name="theme-color"]')];
  const paintBar = () => metas.forEach(m => { m.content = BAR[root.dataset.theme] || BAR[/dark/.test(m.media) ? 'dark' : 'light']; });
  paintBar();
  new MutationObserver(paintBar).observe(root, { attributes: true, attributeFilter: ['data-theme'] });

  const menu = document.getElementById('account-menu');
  if (!menu || location.pathname.startsWith('/share/')) return;

  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };

  // ---------- Connection note ----------
  const net = el('div', 'net-pill');
  net.setAttribute('role', 'status');
  net.hidden = true;
  let netTimer;
  const showNet = (on, text) => {
    clearTimeout(netTimer);
    net.replaceChildren(el('i'), document.createTextNode(text));
    net.classList.toggle('on', on);
    net.hidden = false;
    if (on) netTimer = setTimeout(() => { net.hidden = true; }, 2600);
  };
  addEventListener('offline', () => showNet(false, "You're offline · the numbers on screen are from before"));
  addEventListener('online', () => showNet(true, 'Back online'));
  document.body.append(net);

  // ---------- Install ----------
  const ua = navigator.userAgent;
  const iosSafari = (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1))
    && /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA|FBAN|Instagram/.test(ua);
  const iPhone = /iPhone|iPod/.test(ua);
  const LATER = 'vasera-install-later';
  const snoozed = () => { try { return Date.now() - Number(localStorage.getItem(LATER) || 0) < 30 * 864e5; } catch { return true; } };
  const snooze = () => { try { localStorage.setItem(LATER, String(Date.now())); } catch { /* private mode */ } };
  let deferred = null;

  const item = el('button', 'opt install-opt hidden', 'Install app');
  item.type = 'button';
  item.setAttribute('role', 'menuitem');
  const seps = menu.querySelectorAll('.menu-sep');
  menu.insertBefore(item, seps[seps.length - 1] || null);

  // The card: app icon, a line on what you get, and the buttons (or, on iPhone and iPad, the two taps).
  const card = el('aside', 'pwa-card');
  card.setAttribute('aria-label', 'Install the app');
  card.hidden = true;
  const art = el('div', 'pwa-art');
  const icon = el('img');
  icon.src = '/img/icon-192.png'; icon.alt = ''; icon.width = 64; icon.height = 64;
  art.append(icon, el('span', 'pwa-spark'), el('span', 'pwa-spark s2'), el('span', 'pwa-spark s3'));
  const body = el('div', 'pwa-body');
  const title = el('b', 'pwa-title', 'Your stats, one tap away');
  const text = el('p', 'pwa-text');
  const actions = el('div', 'pwa-actions');
  const yes = el('button', 'primary', 'Install app'); yes.type = 'button';
  const no = el('button', 'ghost', 'Not now'); no.type = 'button';
  actions.append(yes, no);
  body.append(title, text, actions);
  const x = el('button', 'pwa-x', '×'); x.type = 'button'; x.setAttribute('aria-label', 'Close');
  card.append(x, art, body);
  if (iosSafari && iPhone) card.append(el('span', 'pwa-arrow'));
  document.body.append(card);

  const fillText = () => {
    if (deferred) {
      text.textContent = 'Install Vasera: it opens in its own window, straight from your home screen or dock. No store, nothing to update.';
      yes.hidden = false; no.textContent = 'Not now';
    } else {
      // Safari has no install button of its own: two taps on Share.
      const share = el('span', 'pwa-share');
      share.setAttribute('aria-label', 'Share');
      text.replaceChildren('Tap ', share, ' Share, then ', el('b', '', 'Add to Home Screen'), '. Vasera opens like an app from then on.');
      yes.hidden = true; no.textContent = 'Got it';
    }
  };
  const showCard = () => {
    if (standalone()) return;
    fillText();
    card.hidden = false;
    requestAnimationFrame(() => card.classList.add('in'));
  };
  const hideCard = () => {
    card.classList.remove('in');
    setTimeout(() => { card.hidden = true; }, 300);
  };
  const offer = () => {
    item.classList.toggle('hidden', !(deferred || iosSafari) || standalone());
    if (!snoozed() && !standalone() && card.hidden) setTimeout(() => { if (deferred || iosSafari) showCard(); }, 6000);
  };

  const install = async () => {
    if (!deferred) return showCard();
    const prompt = deferred;
    deferred = null;
    hideCard();
    prompt.prompt();
    const { outcome } = await prompt.userChoice.catch(() => ({ outcome: 'dismissed' }));
    if (outcome !== 'accepted') snooze();
    item.classList.add('hidden');
  };
  yes.addEventListener('click', install);
  item.addEventListener('click', () => { menu.classList.add('hidden'); install(); });
  [no, x].forEach(b => b.addEventListener('click', () => { snooze(); hideCard(); }));

  addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e; offer(); });
  if (iosSafari) offer();

  // Installed: a little burst in the brand colours.
  addEventListener('appinstalled', () => {
    deferred = null;
    hideCard();
    item.classList.add('hidden');
    const toast = el('div', 'pwa-toast');
    toast.setAttribute('role', 'status');
    const burst = el('span', 'pwa-burst');
    for (let i = 0; i < 14; i++) {
      const d = el('i');
      d.style.setProperty('--a', `${(360 / 14) * i}deg`);
      d.style.setProperty('--d', `${34 + (i % 3) * 12}px`);
      burst.append(d);
    }
    toast.append(burst, el('b', '', 'Installed!'), document.createTextNode(' Find Vasera on your home screen.'));
    document.body.append(toast);
    requestAnimationFrame(() => toast.classList.add('in'));
    setTimeout(() => { toast.classList.remove('in'); setTimeout(() => toast.remove(), 400); }, 4200);
  });
})();
