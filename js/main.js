/* The Ai Accounting — landing page interactions */
(() => {
  const root = document.documentElement;
  root.classList.add('js');
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const DICT = window.I18N || { ml: {}, en: {} };

  /* ---------- Language: English / Malayalam ---------- */
  // English copy is the HTML itself; remember it so we can switch back.
  const i18nEls = [...document.querySelectorAll('[data-i18n]')];
  const english = new Map(i18nEls.map((el) => [el, el.innerHTML]));
  let lang = root.lang === 'ml' ? 'ml' : 'en';
  const t = (key) => (DICT[lang] && DICT[lang][key]) || (DICT.en && DICT.en[key]) || '';

  const applyLang = (next, save) => {
    lang = next;
    root.lang = next;
    i18nEls.forEach((el) => {
      const ml = DICT.ml[el.dataset.i18n];
      el.innerHTML = next === 'ml' && ml ? ml : english.get(el);
    });
    document.title = t('meta.title');
    document.querySelectorAll('[data-lang]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === next)));
    burger && burger.setAttribute('aria-label', t(nav.classList.contains('is-open') ? 'aria.close' : 'aria.open'));
    if (save) {
      try { localStorage.setItem('lang', next); } catch (e) { /* private mode */ }
      const url = new URL(location.href);
      url.searchParams.set('lang', next);
      history.replaceState(null, '', url);
    }
  };
  document.querySelectorAll('[data-lang]').forEach((b) => b.addEventListener('click', () => applyLang(b.dataset.lang, true)));

  /* ---------- Header shadow + sticky mobile CTA ---------- */
  const header = document.querySelector('[data-header]');
  const stickyCta = document.querySelector('.sticky-cta');
  const onScroll = () => {
    const y = window.scrollY;
    header.classList.toggle('is-scrolled', y > 10);
    stickyCta.classList.toggle('is-visible', y > 700);
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  /* ---------- Mobile nav ---------- */
  const burger = document.querySelector('[data-burger]');
  const nav = document.getElementById('site-nav');
  const setNav = (open) => {
    burger.setAttribute('aria-expanded', String(open));
    burger.setAttribute('aria-label', t(open ? 'aria.close' : 'aria.open'));
    nav.classList.toggle('is-open', open);
    document.body.style.overflow = open ? 'hidden' : '';
    document.body.classList.toggle('menu-open', open);
  };
  burger.addEventListener('click', () => setNav(burger.getAttribute('aria-expanded') !== 'true'));
  nav.addEventListener('click', (e) => { if (e.target.closest('a')) setNav(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && nav.classList.contains('is-open')) { setNav(false); burger.focus(); } });
  window.matchMedia('(min-width: 901px)').addEventListener('change', (e) => { if (e.matches) setNav(false); });

  // Apply saved/URL language now that nav refs exist
  applyLang(lang, false);

  /* ---------- Feed filters ---------- */
  const tabs = document.querySelectorAll('[data-filter]');
  const cards = document.querySelectorAll('.feed .card');
  const countEl = document.querySelector('[data-feed-count]');
  tabs.forEach((tab) => tab.addEventListener('click', () => {
    const f = tab.dataset.filter;
    tabs.forEach((x) => x.setAttribute('aria-selected', String(x === tab)));
    let shown = 0;
    cards.forEach((card) => {
      const match = f === 'all' || card.dataset.type === f;
      card.classList.toggle('is-hidden', !match);
      card.classList.remove('is-entering');
      if (match) { shown++; void card.offsetWidth; card.classList.add('is-entering'); }
      if (card.classList.contains('card--lead')) {
        card.style.gridColumn = f === 'all' ? '' : 'auto';
        card.style.gridRow = f === 'all' ? '' : 'auto';
      }
    });
    countEl.textContent = shown;
  }));

  /* ---------- Animated counters ---------- */
  const animateCount = (el) => {
    const target = Number(el.dataset.count);
    const suffix = el.dataset.suffix || '';
    if (reduceMotion) { el.textContent = target.toLocaleString('en-IN') + suffix; return; }
    const dur = 1400; const t0 = performance.now();
    const tick = (now) => {
      const p = Math.min((now - t0) / dur, 1);
      el.textContent = Math.round(target * (1 - Math.pow(1 - p, 3))).toLocaleString('en-IN') + suffix;
      if (p < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };

  /* ---------- Reveal on scroll + trigger counters ---------- */
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const el = entry.target;
        if (el.hasAttribute('data-count')) animateCount(el); else el.classList.add('is-in');
        io.unobserve(el);
      });
    }, { threshold: 0.15, rootMargin: '0px 0px -40px 0px' });
    document.querySelectorAll('[data-reveal], [data-count]').forEach((el) => io.observe(el));
  } else {
    document.querySelectorAll('[data-reveal]').forEach((el) => el.classList.add('is-in'));
    document.querySelectorAll('[data-count]').forEach(animateCount);
  }

  /* ---------- Newsletter (front-end only — connect your email provider) ---------- */
  const form = document.querySelector('[data-news]');
  const msg = document.querySelector('[data-news-msg]');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!form.checkValidity()) { msg.textContent = t('news.invalid'); return; }
    msg.textContent = t('news.ok');
    form.reset();
  });

  /* ---------- Footer year ---------- */
  const yearEl = document.querySelector('[data-year]');
  if (yearEl) yearEl.textContent = new Date().getFullYear();
})();
