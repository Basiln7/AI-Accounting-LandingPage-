/* The Ai Accounting — course landing page */
(() => {
  const root = document.documentElement;
  root.classList.add('js');
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const DICT = window.I18N || { ml: {}, en: {} };
  const Store = window.Store;
  let settings = { ...((window.APP_CONFIG || {}).defaults || {}) };

  /* ---------- Site settings (phone, email, Instagram…) from admin ---------- */
  const digits = (v) => String(v || '').replace(/[^\d]/g, '');
  const safeUrl = (v) => (/^https?:\/\//i.test(v || '') ? v : '');
  const linkFor = (type, value) => {
    if (!value) return '';
    if (type === 'tel') return 'tel:' + String(value).replace(/[^\d+]/g, '');
    if (type === 'mail') return 'mailto:' + value;
    if (type === 'wa') return 'https://wa.me/' + digits(value);
    if (type === 'url') return safeUrl(value);
    return '';
  };
  const applySettings = () => {
    document.querySelectorAll('[data-set]').forEach((el) => {
      const v = settings[el.dataset.set];
      if (v) el.textContent = v;
    });
    document.querySelectorAll('[data-link]').forEach((el) => {
      const [type, key] = el.dataset.link.split(':');
      const href = linkFor(type, settings[key]);
      const item = el.closest('li') && el.closest('.contact-list, .footer__contact') ? el.closest('li') : el;
      item.hidden = !href;
      if (href) el.href = href;
    });
  };
  /* ---------- Introduction video (chosen in Site settings). It starts without sound when it scrolls into view
     (browsers block sound until the visitor taps), pauses when it leaves, and downloads nothing before that. ---------- */
  const introVideo = document.querySelector('[data-intro-video]');
  const introPlayer = document.querySelector('[data-intro-player]');
  const applyIntro = () => {
    const src = /^\/media\/[a-f0-9]{24}\.(mp4|webm)$/.test(settings.intro_video || '') ? settings.intro_video : '';
    if (src && introVideo.getAttribute('src') !== src) introVideo.src = src;
    document.querySelector('[data-intro]').hidden = !src;
    document.querySelector('.cover-play').hidden = !src;
  };
  let introAuto = !reduceMotion && !(navigator.connection && navigator.connection.saveData);   // may it still start by itself?
  let introLeft = false;   // paused by us because it left the screen (not by the visitor)
  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => {
      const ratio = entries[entries.length - 1].intersectionRatio;
      if (ratio < 0.15) {
        if (!introVideo.paused && !document.fullscreenElement && document.pictureInPictureElement !== introVideo) { introLeft = true; introVideo.pause(); }
      } else if (ratio >= 0.4 && introVideo.getAttribute('src')) {
        if (introLeft) { introLeft = false; introVideo.play().catch(() => {}); }
        else if (introAuto && introVideo.paused) {
          introAuto = false;
          introVideo.muted = true;
          introPlayer.classList.add('is-preview');
          introVideo.play().catch(() => { if (!introPlayer.classList.contains('is-playing')) introPlayer.classList.remove('is-preview'); });   // refused (e.g. battery saver): the Play button stays
        }
      }
    }, { threshold: [0, 0.15, 0.4] }).observe(introPlayer);
  }
  document.querySelectorAll('[data-intro-play]').forEach((b) => b.addEventListener('click', (e) => {
    if (b.tagName === 'A') { e.preventDefault(); introPlayer.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' }); }
    if (introPlayer.classList.contains('is-preview')) introVideo.currentTime = 0;   // with sound: from the beginning
    introPlayer.classList.remove('is-preview');
    introPlayer.classList.add('is-playing');
    introAuto = false;
    introVideo.muted = false;
    introVideo.controls = true;
    introVideo.focus({ preventScroll: true });
    introVideo.play().catch(() => { /* the browser's own controls are showing: the visitor can press play there */ });
  }));
  introVideo.addEventListener('ended', () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    introPlayer.classList.remove('is-playing', 'is-preview');
    introVideo.controls = false;
    introVideo.load();   // back to the cover picture
  });

  applySettings();
  if (Store) Store.getSettings().then((s) => { settings = s; applySettings(); applyIntro(); }).catch(() => { /* keep defaults */ });

  /* ---------- Language: English / Malayalam ---------- */
  const i18nEls = [...document.querySelectorAll('[data-i18n]')];
  const english = new Map(i18nEls.map((el) => [el, el.innerHTML]));
  let lang = root.lang === 'ml' ? 'ml' : 'en';
  const t = (key) => (DICT[lang] && DICT[lang][key]) || (DICT.en && DICT.en[key]) || '';

  const burger = document.querySelector('[data-burger]');
  const nav = document.getElementById('site-nav');

  const applyLang = (next, save) => {
    lang = next;
    root.lang = next;
    i18nEls.forEach((el) => {
      const ml = DICT.ml[el.dataset.i18n];
      el.innerHTML = next === 'ml' && ml ? ml : english.get(el);
    });
    applySettings(); // translated text may contain settings placeholders (batch date)
    document.title = t('meta.title');
    document.querySelectorAll('[data-lang]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === next)));
    burger.setAttribute('aria-label', t(nav.classList.contains('is-open') ? 'aria.close' : 'aria.open'));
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
  const enrollSection = document.getElementById('enroll');
  const onScroll = () => {
    const y = window.scrollY;
    header.classList.toggle('is-scrolled', y > 10);
    const r = enrollSection.getBoundingClientRect();
    const formInView = r.top < window.innerHeight && r.bottom > 0;
    stickyCta.classList.toggle('is-visible', y > 700 && !formInView);
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  /* ---------- Mobile nav ---------- */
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

  applyLang(lang, false);

  /* ---------- Enquiry form ---------- */
  const form = document.querySelector('[data-enroll]');
  const msg = document.querySelector('[data-form-msg]');
  const submitBtn = form.querySelector('[type="submit"]');

  // Pricing / hero buttons pre-select the plan
  document.querySelectorAll('[data-plan]').forEach((a) => a.addEventListener('click', () => {
    if (form.elements.plan) form.elements.plan.value = a.dataset.plan;
  }));

  const showMsg = (key, ok) => {
    msg.textContent = t(key);
    msg.classList.toggle('is-error', !ok);
    msg.classList.toggle('is-ok', ok);
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const el = form.elements;
    // Spam trap: bots fill hidden fields. Pretend success, store nothing.
    if (el.company.value) { form.reset(); showMsg('form.ok', true); return; }

    form.querySelectorAll('[aria-invalid]').forEach((x) => x.removeAttribute('aria-invalid'));
    const bad = [];
    if (!el.name.value.trim()) bad.push(el.name);
    if (digits(el.phone.value).length < 8) bad.push(el.phone);
    if (el.email.value && !el.email.checkValidity()) bad.push(el.email);
    if (!el.consent.checked) bad.push(el.consent);
    if (bad.length) {
      bad.forEach((x) => x.setAttribute('aria-invalid', 'true'));
      bad[0].focus();
      showMsg(bad[0] === el.consent ? 'form.consent' : 'form.invalid', false);
      return;
    }

    submitBtn.disabled = true;
    submitBtn.classList.add('is-loading');
    showMsg('form.sending', true);
    try {
      const params = new URLSearchParams(location.search);
      const attribution = window.Attribution ? window.Attribution.get() : undefined;
      await Store.addLead({
        name: el.name.value,
        phone: el.phone.value,
        email: el.email.value,
        city: el.city.value,
        profile: el.profile.value,
        plan: el.plan.value,
        language: el.language.value,
        message: el.message.value,
        consent: el.consent.checked,
        source: params.get('utm_source') || document.referrer.replace(/^https?:\/\//, '').split('/')[0] || 'website',
        attribution
      });
      form.reset();
      showMsg('form.ok', true);
    } catch (err) {
      console.error(err);
      showMsg('form.error', false);
    } finally {
      submitBtn.disabled = false;
      submitBtn.classList.remove('is-loading');
    }
  });

  /* ---------- Animated counters ---------- */
  const animateCount = (el) => {
    const target = Number(el.dataset.count);
    const suffix = el.dataset.suffix || '';
    if (reduceMotion) { el.textContent = target + suffix; return; }
    const dur = 1200; const t0 = performance.now();
    const tick = (now) => {
      const p = Math.min((now - t0) / dur, 1);
      el.textContent = Math.round(target * (1 - Math.pow(1 - p, 3))) + suffix;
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

  /* ---------- Footer year ---------- */
  const yearEl = document.querySelector('[data-year]');
  if (yearEl) yearEl.textContent = new Date().getFullYear();
})();
