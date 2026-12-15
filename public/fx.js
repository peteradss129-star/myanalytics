// Effects for the public pages: reveal on scroll, tilt and glow, the live hero demo, the activity
// ticker, the scroll story, the privacy compare slider and the pricing switches and plan finder.
// No libraries. With "reduce motion" on, nothing moves, but every control still works.
(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const finePointer = matchMedia('(hover: hover) and (pointer: fine)').matches;
  const root = document.documentElement;
  if (!calm) root.classList.add('fx');

  // ---------- Reveal on scroll ----------
  const revealed = new IntersectionObserver(entries => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const el = e.target; el.classList.add('in'); revealed.unobserve(el);
      setTimeout(() => { el.style.transitionDelay = ''; }, 1300);   // so hover effects start at once
    }
  }, { rootMargin: '0px 0px -8% 0px' });
  if (!calm) {
    for (const el of $$('[data-reveal]')) {
      // Neighbours come in one after another.
      const sibs = [...el.parentElement.children].filter(x => x.hasAttribute('data-reveal'));
      el.style.transitionDelay = `${Math.min(sibs.indexOf(el), 5) * 70}ms`;
      revealed.observe(el);
    }
  }

  // ---------- Tilt and glow on cards, spotlight behind the page ----------
  if (finePointer && !calm) {
    for (const card of $$('.tile, .plan-card, .steps li, .minis li, .frow-img, .ring-card, .checks article, .reasons li')) {
      card.classList.add('fx-glow');
      card.addEventListener('pointermove', e => {
        const r = card.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
        card.style.setProperty('--mx', `${x * 100}%`); card.style.setProperty('--my', `${y * 100}%`);
        if (!card.matches('.minis li, .frow-img')) card.style.transform = `perspective(900px) rotateX(${(0.5 - y) * 4}deg) rotateY(${(x - 0.5) * 5}deg) translateY(-3px)`;
      });
      card.addEventListener('pointerleave', () => { card.style.transform = ''; });
    }
    const spot = $('.spot');
    if (spot) {
      let raf = 0, px = 0, py = 0;
      addEventListener('pointermove', e => {
        px = e.clientX; py = e.clientY;
        if (!raf) raf = requestAnimationFrame(() => { raf = 0; spot.style.setProperty('--sx', `${px}px`); spot.style.setProperty('--sy', `${py}px`); spot.classList.add('on'); });
      }, { passive: true });
    }
  }

  // ---------- Hero demo: numbers count up, the chart draws, live visitors come and go ----------
  const demo = $('#demo');
  if (demo) {
    const fmt = (n, el) => el.dataset.format === 'dur' ? `${Math.floor(n / 60)}m ${String(Math.round(n % 60)).padStart(2, '0')}s`
      : Math.round(n).toLocaleString('en-US') + (el.dataset.suffix || '');
    const countUp = () => {
      for (const el of $$('[data-count]', demo)) {
        const end = Number(el.dataset.count), t0 = performance.now(), dur = 1400;
        const step = now => {
          const k = Math.min(1, (now - t0) / dur), ease = 1 - Math.pow(1 - k, 3);
          el.textContent = fmt(end * ease, el);
          if (k < 1) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }
    };
    const pings = $$('.ping', demo), toast = $('#demo-toast'), live = $('#demo-live');
    const pages = ['/pricing', '/blog/seo-guide', '/', '/checkout', '/about', '/blog', '/contact'];
    let n = 23, timer = 0;
    const tick = () => {
      n = Math.max(14, Math.min(34, n + Math.round((Math.random() - 0.45) * 4)));
      live.textContent = n;
      const p = pings[Math.floor(Math.random() * pings.length)];
      p.classList.remove('hit'); void p.offsetWidth; p.classList.add('hit');
      toast.textContent = `${p.dataset.city} · ${pages[Math.floor(Math.random() * pages.length)]}`;
      toast.style.setProperty('--x', p.style.getPropertyValue('--x')); toast.style.setProperty('--y', p.style.getPropertyValue('--y'));
      toast.classList.remove('show'); void toast.offsetWidth; toast.classList.add('show');
    };
    const start = () => {
      demo.classList.add('play');
      if (!calm) { countUp(); tick(); timer = setInterval(tick, 2600); }
    };
    if (calm) start();
    else new IntersectionObserver((es, o) => { if (es[0].isIntersecting) { start(); o.disconnect(); } }, { threshold: 0.25 }).observe(demo);
    document.addEventListener('visibilitychange', () => {
      if (calm || !demo.classList.contains('play')) return;
      if (document.hidden) { clearInterval(timer); timer = 0; } else if (!timer) timer = setInterval(tick, 2600);
    });
  }

  // ---------- Scroll story: the screenshot on the right follows the step you're reading ----------
  const story = $('.story');
  if (story) {
    const figs = $$('.story-stack figure', story), dots = $$('.story-dots i', story);
    const show = i => {
      figs.forEach(f => f.classList.toggle('on', f.dataset.step === String(i)));
      dots.forEach(d => d.classList.toggle('on', d.dataset.step === String(i)));
      $$('.story-step', story).forEach(s => s.classList.toggle('on', s.dataset.step === String(i)));
    };
    show(0);
    const io = new IntersectionObserver(entries => {
      for (const e of entries) if (e.isIntersecting) show(e.target.dataset.step);
    }, { rootMargin: '-45% 0px -45% 0px' });
    $$('.story-step', story).forEach(s => io.observe(s));
    dots.forEach(d => d.addEventListener('click', () => $(`.story-step[data-step="${d.dataset.step}"]`, story).scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'center' })));
  }

  // ---------- Privacy compare: drag to reveal ----------
  for (const box of $$('.cmp-box')) {
    const range = $('.cmp-range', box);
    const set = () => box.style.setProperty('--pos', `${range.value}%`);
    range.addEventListener('input', set); set();
  }

  // ---------- Pricing: monthly/yearly, ₹/$, and "which plan fits me?" ----------
  const pricing = $('#pricing');
  if (pricing) {
    let cur = localStorage.getItem('cur');
    if (cur !== 'inr' && cur !== 'usd') {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      cur = /^Asia\/(Kolkata|Calcutta)$/.test(tz) ? 'inr' : 'usd';
    }
    const fit = $('#fit');
    const set = (k, v) => {
      pricing.dataset[k] = v;
      $$(`.price-toggles [data-${k}]`, pricing).forEach(b => b.setAttribute('aria-pressed', String(b.dataset[k] === v)));
      if (fit) answer();
    };
    $$('.price-toggles button', pricing).forEach(b => b.addEventListener('click', () => {
      if (b.dataset.cur) { set('cur', b.dataset.cur); localStorage.setItem('cur', b.dataset.cur); } else set('per', b.dataset.per);
    }));

    const PV = [1000, 5000, 10000, 25000, 50000, 100000, 250000, 500000, 1000000, 2000000];
    const cards = $$('.plan-card[data-pv]', pricing), big = $('.plan-card[data-plan=enterprise]', pricing);
    const pvIn = $('#fit-pv'), sitesIn = $('#fit-sites');
    function answer() {
      const pv = PV[Number(pvIn.value)], sites = Number(sitesIn.value);
      $('#fit-pv-out').textContent = pv >= 2000000 ? '2,000,000+' : pv.toLocaleString('en-US');
      $('#fit-sites-out').textContent = sites >= 15 ? '15+' : String(sites);
      const pick = cards.find(c => Number(c.dataset.pv) >= pv && Number(c.dataset.sites) >= sites) || big;
      [...cards, big].forEach(c => c.classList.toggle('pick', c === pick));
      const out = $('#fit-answer'); out.textContent = '';
      const b = document.createElement('b'); b.textContent = pick.dataset.name;
      if (pick === big) out.append(b, ' fits you best. Tell us what you need and we\'ll send you a price.');
      else {
        const c = pricing.dataset.cur, yearly = pricing.dataset.per === 'y', m = Number(pick.dataset[c]);
        const price = c === 'inr' ? `₹${(yearly ? m * 10 : m).toLocaleString('en-IN')}` : `$${yearly ? m * 10 : m}`;
        out.append(b, ` fits you best: ${price} ${yearly ? 'a year' : 'a month'}, with room to grow.`);
      }
    }
    set('cur', cur); set('per', 'm');
    if (fit) {
      fit.hidden = false;
      pvIn.addEventListener('input', answer); sitesIn.addEventListener('input', answer);
      answer();
    }
  }

  // ---------- "Made for people like you" tabs ----------
  const who = $('.who');
  if (who) {
    const tabs = $$('[role=tab]', who);
    const show = (t, focus) => {
      for (const x of tabs) {
        const on = x === t;
        x.setAttribute('aria-selected', String(on)); x.tabIndex = on ? 0 : -1;
        document.getElementById(x.getAttribute('aria-controls')).hidden = !on;
      }
      if (focus) t.focus();
    };
    who.classList.add('tabbed');
    tabs.forEach((t, i) => {
      t.addEventListener('click', () => show(t));
      t.addEventListener('keydown', e => {
        const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
        if (d) { e.preventDefault(); show(tabs[(i + d + tabs.length) % tabs.length], true); }
        else if (e.key === 'Home') { e.preventDefault(); show(tabs[0], true); }
        else if (e.key === 'End') { e.preventDefault(); show(tabs[tabs.length - 1], true); }
      });
    });
    show(tabs[0]);
  }

  // ---------- Close the phone menu after picking a link ----------
  const menu = $('.nav-menu');
  if (menu) {
    menu.addEventListener('click', e => { if (e.target.closest('a')) menu.open = false; });
    document.addEventListener('click', e => { if (menu.open && !menu.contains(e.target)) menu.open = false; });
  }
})();
