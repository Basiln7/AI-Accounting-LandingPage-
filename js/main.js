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
     (browsers block sound until the visitor taps) and pauses when it leaves. Slow internet gets a small version
     (js/video-net.js). Only its first few KB are fetched beforehand, so it starts at once. ---------- */
  const introVideo = document.querySelector('[data-intro-video]');
  const introPlayer = document.querySelector('[data-intro-player]');
  const applyIntro = () => {
    const src = /^\/media\/[a-f0-9]{24}\.(mp4|webm)$/.test(settings.intro_video || '') ? settings.intro_video : '';
    if (src) VideoNet.use(introVideo, settings.intro_files, src);
    document.querySelector('[data-intro]').hidden = !src;
    document.querySelector('.cover-play').hidden = !src;
  };
  let introAuto = !reduceMotion && !(navigator.connection && navigator.connection.saveData);   // may it still start by itself?
  let introLeft = false;   // paused by us because it left the screen (not by the visitor)
  if ('IntersectionObserver' in window) {
    // Almost there, and the page itself has finished loading: fetch the start of the video (not in data-saver mode)
    if (introAuto) addEventListener('load', () => {
      const near = new IntersectionObserver((entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        near.disconnect();
        introVideo.preload = 'metadata';
      }, { rootMargin: '800px 0px' });
      near.observe(introPlayer);
    });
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
          introVideo.play().catch(() => { if (introVideo.paused && !introPlayer.classList.contains('is-playing')) introPlayer.classList.remove('is-preview'); });   // refused (e.g. battery saver): the Play button stays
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
  if (Store) Store.getSettings().then((s) => { settings = s; applyPayment(); applySettings(); applyIntro(); }).catch(() => { /* keep defaults */ });

  /* ---------- Language: English / Malayalam ---------- */
  const i18nEls = [...document.querySelectorAll('[data-i18n]')];
  const english = new Map(i18nEls.map((el) => [el, el.innerHTML]));
  let lang = root.lang === 'ml' ? 'ml' : 'en';
  const t = (key) => (DICT[lang] && DICT[lang][key]) || (DICT.en && DICT.en[key]) || '';

  const burger = document.querySelector('[data-burger]');
  const nav = document.getElementById('site-nav');

  let paidNow = null;   // after paying: { order, email, access } (see showPaid)
  let paying = false;   // online payment on? Then some texts change (data-i18n-pay)
  const applyTexts = () => i18nEls.forEach((el) => {
    const pay = paying && el.dataset.i18nPay;
    const ml = DICT.ml[pay || el.dataset.i18n];
    el.innerHTML = lang === 'ml' && ml ? ml : pay ? DICT.en[pay] : english.get(el);
  });
  const applyLang = (next, save) => {
    lang = next;
    root.lang = next;
    applyTexts();
    if (lastMsg) showMsg(...lastMsg);
    applySettings(); // translated text may contain settings placeholders (batch date)
    if (paidNow) renderPaid();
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

  /* ---------- Enquiry form ---------- */
  const form = document.querySelector('[data-enroll]');
  const msg = document.querySelector('[data-form-msg]');
  const submitBtn = form.querySelector('[type="submit"]');

  // Pricing / hero buttons pre-select the plan
  document.querySelectorAll('[data-plan]').forEach((a) => a.addEventListener('click', () => {
    if (form.elements.plan) form.elements.plan.value = a.dataset.plan;
  }));

  let lastMsg = null;
  const showMsg = (key, ok) => {
    lastMsg = [key, ok];
    msg.textContent = t(key);
    msg.classList.toggle('is-error', !ok);
    msg.classList.toggle('is-ok', ok);
  };

  /* ---------- Online payment (Razorpay). Off until the server has keys: then the form only sends an enquiry. ---------- */
  const askBtn = form.querySelector('[data-ask]');
  const paidBox = document.querySelector('[data-paid]');
  function applyPayment() {
    paying = settings.online_payment === true;
    form.querySelectorAll('[data-ask-only]').forEach((x) => { x.hidden = !paying; });
    form.querySelector('[data-secure]').hidden = !paying;
    applyTexts();
  }
  // Razorpay's script is only loaded for people who start filling in the form
  let rzpScript = null;
  const loadRazorpay = () => (rzpScript = rzpScript || new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.onload = () => (window.Razorpay ? resolve() : reject(new Error('Razorpay did not load')));
    s.onerror = () => { rzpScript = null; s.remove(); reject(new Error('Razorpay did not load')); };
    document.head.append(s);
  }));
  form.addEventListener('focusin', () => { if (paying) loadRazorpay().catch(() => { /* tried again when they pay */ }); });

  // Browsers inside these apps can't show the payment window: Razorpay opens as a full page and comes back (api/razorpay-callback.js)
  const KEEP = 'aia-form';
  const noWindow = /Instagram|FBAN|FBAV|FB_IAB|Messenger|UCBrowser|Opera Mini/i.test(navigator.userAgent);

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // The screen after paying. The browser that paid gets one button straight into the LMS, where a new student chooses
  // a password (no email needed). Otherwise the steps with the LMS's email; students the LMS knows sign in.
  function renderPaid() {
    const { access, email } = paidNow;
    const view = !access ? 'team' : access.state !== 'ready' ? access.state : access.account === 'new' && access.direct ? 'direct' : access.account;
    paidBox.querySelectorAll('[data-paid-view]').forEach((x) => { x.hidden = x.dataset.paidView !== view; });
    if (email) paidBox.querySelectorAll('[data-paid-email]').forEach((x) => { x.textContent = email; });
    paidBox.querySelector('[data-paid-gmail]').hidden = !/@(gmail|googlemail)\.com$/i.test(email);
    if (access && /^https?:\/\//.test(access.site)) paidBox.querySelectorAll('[data-paid-lms]').forEach((x) => { x.href = access.site + x.dataset.paidLms; });
    paidBox.querySelector('[data-paid-wa]').classList.toggle('btn--yellow', view === 'team' || view === 'help');
  }
  const enter = async (b) => {
    const me = paidNow;
    if (b.classList.contains('is-loading')) return;
    b.classList.add('is-loading'); b.disabled = true;
    track('start_learning');
    try {
      const { url } = await Store.payments.enter(me.order);
      if (!/^https?:\/\//.test(url)) throw new Error('no address');
      location.assign(url);
      await wait(4000);                 // still here? then let them press again
    } catch (err) {
      console.error(err);
      me.access.direct = false;         // the steps with the email instead
      renderPaid();
    }
    b.classList.remove('is-loading'); b.disabled = false;
  };
  paidBox.querySelectorAll('[data-paid-enter]').forEach((b) => b.addEventListener('click', (e) => {
    if (!paidNow || !paidNow.access || !paidNow.access.direct) return;   // a plain link to the sign-in page
    e.preventDefault();
    enter(b);
  }));
  // Right after paying, a new student is taken into the course without pressing anything. Only once: not after a
  // reload or the Back button, and not when they press something here first (WhatsApp, "Stay on this page").
  const autoLine = paidBox.querySelector('[data-paid-auto]');
  let autoTimer = 0;
  const stopAuto = () => { clearTimeout(autoTimer); autoTimer = 0; autoLine.hidden = true; };
  const autoOpen = () => {
    const { access } = paidNow;
    if (!access || access.state !== 'ready' || access.account !== 'new' || !access.direct) return;
    autoLine.hidden = false;
    autoTimer = setTimeout(async () => { await enter(paidBox.querySelector('.paid__go')); stopAuto(); }, 3000);
  };
  paidBox.addEventListener('click', stopAuto);
  // A named moment in Microsoft Clarity, never personal details. Does nothing when Clarity is off.
  const track = (name) => { try { if (window.clarity) window.clarity('event', name); } catch { /* never in the way */ } };
  const PAID = 'aia-paid';   // this tab remembers it, so reloading shows the steps again and not the payment form
  const showPaid = async ({ order, id = '', email = '', access, quiet }) => {
    const me = paidNow = { order, email, access };
    try { if (order) sessionStorage.setItem(PAID, JSON.stringify({ order, id, email, at: Date.now() })); } catch { /* private mode */ }
    paidBox.querySelector('[data-paid-id]').hidden = !id;
    paidBox.querySelector('[data-paid-ref]').textContent = id;
    renderPaid();
    form.hidden = true;
    paidBox.hidden = false;
    if (!quiet) {
      track('payment_done');
      paidBox.focus({ preventScroll: true });
      paidBox.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' });
    }
    // The course is opened in the background, usually within a second or two
    for (let i = 0; order && me.access && me.access.state === 'waiting' && i < 8; i++) {
      await wait(i < 3 ? 1500 : 4000);
      try { const r = await Store.payments.status(order); if (r.status === 'paid') me.access = r.access; } catch { /* asked again */ }
      renderPaid();
    }
    if (me.access && me.access.state === 'waiting') { me.access.state = 'help'; renderPaid(); }
    if (!quiet) autoOpen();
  };
  /** Asks our server until the payment is confirmed. The last answer: { status: 'paid' | 'processing' | 'created'…, access } */
  const pollStatus = async (orderId, tries) => {
    let r = { status: '' };
    for (let i = 0; i < tries; i++) {
      if (i) await wait(4500);
      try { r = await Store.payments.status(orderId); } catch (e) { if (e.status === 404) return { status: 'created' }; }
      if (r.status === 'paid') break;
    }
    return r;
  };
  /** Opens the payment window. Settles when it is closed: { payment } or { closed: true } */
  const openCheckout = (order, person) => new Promise((resolve) => {
    const options = {
      key: order.key, order_id: order.order_id, amount: order.amount, currency: order.currency,
      name: 'The Ai Accounting', description: order.description,
      prefill: person, theme: { color: '#0B2BD6' },
      modal: { confirm_close: true, ondismiss: () => resolve({ closed: true }) },
      handler: (r) => resolve({ payment: r })
    };
    if (noWindow) {
      Object.assign(options, { callback_url: location.origin + '/api/razorpay-callback', redirect: true });
      // The page is left and loaded again: keep what they typed (this tab only), in case the payment fails
      try { sessionStorage.setItem(KEEP, JSON.stringify({ fields: [...new FormData(form)].filter(([k]) => k !== 'company'), ticket })); } catch { /* private mode */ }
    }
    track('payment_opened');
    new window.Razorpay(options).open();
  });

  let ticket = null;   // the last form sent for payment: trying again must not send the same enquiry again
  const payNow = async (checkout, person) => {
    showMsg('pay.opening', true);
    let order;
    try {
      [order] = await Promise.all([Store.payments.order(checkout), loadRazorpay()]);
    } catch (err) {
      console.error(err);
      if (err.status === 400) ticket = null;   // the ticket ran out: the next try sends the form again
      return showMsg('pay.unavailable', false);
    }
    const paid = (r, id) => { showPaid({ order: order.order_id, id, email: person.email, access: r.access }); };
    if (order.status === 'paid') return paid(order.order_id ? await pollStatus(order.order_id, 1) : {});
    if (order.status !== 'created') return showMsg('pay.slow', true);
    const result = await openCheckout(order, person);
    if (result.closed) {
      // A UPI app may have paid although the window was closed: ask before saying it failed
      showMsg('pay.confirming', true);
      const r = await pollStatus(order.order_id, 1);
      if (r.status === 'paid') return paid(r);
      return showMsg('pay.closed', false);
    }
    showMsg('pay.confirming', true);
    const p = result.payment;
    try {
      const r = await Store.payments.verify({ order_id: p.razorpay_order_id, payment_id: p.razorpay_payment_id, signature: p.razorpay_signature });
      if (r.status === 'paid') return paid(r, p.razorpay_payment_id);
    } catch (err) {
      if (err.status === 400) return showMsg('pay.unverified', false);
      // no connection: keep asking below
    }
    const late = await pollStatus(order.order_id, 7);
    if (late.status === 'paid') return paid(late, p.razorpay_payment_id);
    ticket = null;
    form.reset();
    form.querySelector('[data-actions]').hidden = true;   // nothing left to press: paying twice must not be easy
    showMsg('pay.slow', true);
  };

  // Back from Razorpay's own page. The address proves nothing: the server is asked.
  const backFrom = new URLSearchParams(location.search).get('order');
  let kept = null;
  try { kept = JSON.parse(sessionStorage.getItem(KEEP)); sessionStorage.removeItem(KEEP); } catch { /* nothing kept */ }
  const notPaid = (key, ok) => {
    for (const [k, v] of (kept && kept.fields) || []) {
      const f = form.elements[k];
      if (f && f.type === 'checkbox') f.checked = true; else if (f) f.value = v;
    }
    if (kept) ticket = kept.ticket;   // trying again uses the enquiry already sent
    showMsg(key, ok);
    // After the page's own jump to #enroll, or the message stays out of sight
    const show = () => setTimeout(() => submitBtn.scrollIntoView({ block: 'center', behavior: 'instant' }), 100);
    if (document.readyState === 'complete') show(); else window.addEventListener('load', show, { once: true });
  };
  if (backFrom) {
    const url = new URL(location.href);
    url.searchParams.delete('order');
    history.replaceState(null, '', url);
    (async () => {
      if (!/^order_\w+$/.test(backFrom)) return notPaid('pay.closed', false);
      showMsg('pay.confirming', true);
      const r = await pollStatus(backFrom, 6);
      const email = ((kept && kept.fields) || []).find(([k]) => k === 'email');
      if (r.status === 'paid') showPaid({ order: backFrom, email: email ? email[1].trim() : '', access: r.access });
      else notPaid(r.status === 'created' ? 'pay.closed' : 'pay.slow', r.status !== 'created');
    })();
  } else {
    // Reloaded after paying (within 2 hours, same tab)
    let was = null;
    try { was = JSON.parse(sessionStorage.getItem(PAID)); } catch { /* nothing kept */ }
    if (was && /^order_\w+$/.test(was.order) && Date.now() - was.at < 2 * 3600e3) {
      pollStatus(was.order, 1).then((r) => { if (r.status === 'paid') showPaid({ ...was, access: r.access, quiet: true }); });
    }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const el = form.elements;
    const pay = paying && e.submitter !== askBtn;
    // Spam trap: bots fill hidden fields. Pretend success, store nothing.
    if (el.company.value) { form.reset(); showMsg('form.ok', true); return; }

    form.querySelectorAll('[aria-invalid]').forEach((x) => x.removeAttribute('aria-invalid'));
    const bad = [];
    if (!el.name.value.trim()) bad.push(el.name);
    if (digits(el.phone.value).length < 8) bad.push(el.phone);
    if (el.email.value ? !el.email.checkValidity() : pay) bad.push(el.email);
    if (!el.consent.checked) bad.push(el.consent);
    if (bad.length) {
      bad.forEach((x) => x.setAttribute('aria-invalid', 'true'));
      bad[0].focus();
      showMsg(bad[0] === el.consent ? 'form.consent' : 'form.invalid', false);
      return;
    }

    submitBtn.disabled = askBtn.disabled = true;
    const pressed = pay || !paying ? submitBtn : askBtn;
    pressed.classList.add('is-loading');
    showMsg('form.sending', true);
    try {
      const params = new URLSearchParams(location.search);
      const attribution = window.Attribution ? window.Attribution.get() : undefined;
      const enquiry = {
        name: el.name.value,
        phone: el.phone.value,
        email: el.email.value,
        city: el.city.value,
        profile: el.profile.value,
        plan: el.plan.value,
        language: el.language.value,
        message: el.message.value,
        consent: el.consent.checked,
        pay,
        source: params.get('utm_source') || document.referrer.replace(/^https?:\/\//, '').split('/')[0].replace(/^(.+\.)?razorpay\.com$/, '') || 'website',
        attribution
      };
      const same = JSON.stringify({ ...enquiry, attribution: 0, source: 0 });
      if (!pay || !ticket || ticket.same !== same) {
        const r = await Store.addLead(enquiry);
        track('form_sent');
        ticket = pay && r && r.checkout ? { same, checkout: r.checkout } : null;
      }
      if (ticket) {
        const phone = digits(enquiry.phone);
        await payNow(ticket.checkout, { name: enquiry.name.trim(), email: enquiry.email.trim(), contact: phone.length === 10 ? '+91' + phone : '+' + phone.replace(/^0+/, '') });
        return;
      }
      form.reset();
      showMsg('form.ok', true);
    } catch (err) {
      console.error(err);
      showMsg('form.error', false);
    } finally {
      submitBtn.disabled = askBtn.disabled = false;
      pressed.classList.remove('is-loading');
    }
  });

  applyLang(lang, false);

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
