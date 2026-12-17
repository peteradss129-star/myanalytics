// The offline page: follows the chosen theme, says whether the device or the server is unreachable,
// and reloads by itself once the server answers again.
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const theme = (document.cookie.match(/(?:^|;\s*)theme=(light|dark)/) || [])[1];
  if (theme) document.documentElement.dataset.theme = theme;

  const describe = () => {
    if (navigator.onLine) {
      $('title').textContent = "Can't reach us right now";
      $('text').textContent = "Your connection works, but our server didn't answer. Your stats are safe, and we'll keep trying.";
      $('tip').textContent = 'This usually sorts itself out in a minute.';
    } else {
      $('title').textContent = "You're offline";
      $('tip').textContent = 'Check your Wi-Fi or mobile data.';
    }
  };
  let done = false;
  const back = () => {
    if (done) return;
    done = true;
    const s = $('status');
    s.classList.add('ok');
    s.querySelector('span').textContent = 'Connected · loading';
    setTimeout(() => location.reload(), 500);
  };
  // A small file the worker never keeps, so a reply really comes from the server.
  const ping = () => fetch('/robots.txt', { cache: 'no-store' }).then(r => { if (r.ok) back(); }).catch(() => {});

  describe();
  addEventListener('online', () => { describe(); ping(); });
  addEventListener('offline', describe);
  $('retry').addEventListener('click', () => location.reload());
  setInterval(() => { if (navigator.onLine) ping(); }, 10000);
})();
