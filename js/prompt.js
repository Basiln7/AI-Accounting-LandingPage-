/* Prompt page (/<slug>): shows the ad (a video, or an image) with a skip countdown, then the prompts, numbered
   1, 2, 3 … in the order they were added, each with its own Copy button.
   The server only releases the prompts after the skip time (see api/prompt.js), so this script can't be
   tricked into showing them early. All text is inserted with textContent.
   Video pages (api/_prompt/video.html) use this script too: their video takes the place of the prompts.
   So do file pages (api/_prompt/files.html): a list of files, each with a Download button. */
(() => {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];
  const slug = location.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
  const box = $('[data-box]'), intro = $('[data-intro]'), video = $('[data-video]'), image = $('[data-image]'), skipBtn = $('[data-skip]');
  const videoPage = document.body.hasAttribute('data-video-page');
  const filePage = document.body.hasAttribute('data-file-page');
  const thing = videoPage ? 'video' : filePage ? 'file' : 'prompt';
  let data = null, prompts = [], canSkip = false, unlocking = false, countdownStarted = false;
  // true when the video/image pop-up couldn't be shown (e.g. hidden by a browser's ad blocker, like Opera's):
  // the countdown then runs inside the prompt box and the prompts open by themselves when it ends.
  let inline = false;
  const isImage = () => !!(data && data.video && data.video.kind === 'image');
  const ml = /[\u0D00-\u0D7F]/;   // Malayalam letters: taller, need their own spacing (see .has-ml)

  $('[data-year]').textContent = new Date().getFullYear();

  /* Links to the course keep the ad's tracking tags, so an enquiry is credited to the right ad */
  const src = new URLSearchParams(location.search), keep = new URLSearchParams();
  for (const [k, v] of src) if (/^(utm_[a-z]+|gclid|fbclid|gbraid|wbraid|msclkid)$/i.test(k)) keep.set(k, v.slice(0, 200));
  if (!keep.has('utm_content')) keep.set('utm_content', thing + '-' + slug);
  $$('[data-course]').forEach((a) => { a.href = '/?' + keep.toString() + '#pricing'; });

  const api = async (method, action, body) => {
    const url = '/api/prompt?slug=' + encodeURIComponent(slug) + (action ? '&action=' + action : '');
    const res = await fetch(url, {
      method, credentials: 'same-origin', keepalive: action === 'copy' || action === 'play' || action === 'download',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: body ? JSON.stringify(body) : undefined
    });
    let d = {};
    try { d = await res.json(); } catch (e) { /* empty */ }
    if (!res.ok) { const err = new Error(d.error || 'Error ' + res.status); err.status = res.status; err.data = d; throw err; }
    return d;
  };
  const showError = (text) => { const e = $('[data-error]'); e.textContent = text; e.hidden = false; };

  /* ---------- Prompt box ---------- */
  const mk = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const label = (i) => (prompts.length > 1 ? 'Copy prompt ' + (i + 1) : 'Copy prompt');

  function reveal(list) {
    prompts = Array.isArray(list) ? list.filter((it) => it && typeof it.prompt === 'string') : [];
    if (!prompts.length) return;
    const many = prompts.length > 1;
    $('[data-locked]').hidden = true;
    const wrap = $('[data-items]');
    wrap.classList.toggle('is-many', many);
    wrap.replaceChildren(...prompts.map((it, i) => {
      const item = mk('article', 'p-item');
      if (many || it.description) {
        const head = mk('div', 'p-item__head');
        if (many) head.append(Object.assign(mk('span', 'p-item__num', String(i + 1)), { ariaHidden: 'true' }));
        if (it.description) { const d = mk('h3', 'p-item__desc', it.description); d.classList.toggle('has-ml', ml.test(it.description)); head.append(d); }
        else if (many) head.append(mk('h3', 'p-item__desc', 'Prompt ' + (i + 1)));
        if (many) { const b = mk('button', 'btn btn--ink btn--sm', label(i)); b.type = 'button'; b.dataset.copy = String(i); head.append(b); }
        item.append(head);
      }
      const pre = mk('pre', 'p-item__text', it.prompt);
      pre.tabIndex = 0; pre.dataset.text = String(i);
      item.append(pre);
      return item;
    }));
    wrap.hidden = false;
    // One prompt: the big Copy button in the box header. Several: one button each.
    // On phones a copy bar stays at the bottom of the screen; with several prompts it copies the one in view.
    $('[data-copy-main]').hidden = many;
    $('[data-sticky]').hidden = false;
    if (many) followVisiblePrompt();
    $('[data-box-title]').textContent = many ? 'Your ' + prompts.length + ' prompts' : 'Your prompt';
    $('[data-how]').textContent = many
      ? 'Use them one by one, in order: paste each into ChatGPT, Gemini or Claude and fill in the parts in [brackets].'
      : 'Paste it into ChatGPT, Gemini or Claude, then fill in the parts in [brackets].';
    $('[data-how]').hidden = false;
    $$('[data-copy]').forEach((b) => { b.disabled = false; b.onclick = () => copy(Number(b.dataset.copy) || 0); });
    box.classList.add('is-revealed');
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    const first = $$('[data-copy]').find((b) => !b.hidden && !b.closest('[hidden]'));
    if (first) setTimeout(() => first.focus({ preventScroll: true }), 400);
  }

  /* ---------- Video page: the video itself ---------- */
  function revealVideo(main, autoplay) {
    const player = $('[data-player]'), el = $('[data-main]'), play = $('[data-main-play]');
    const fail = (text) => { box.hidden = true; showError(text); };
    if (!main) { fail('This video is no longer available. See the course page for more.'); return; }
    // The frame takes the shape of the video: from its picture (arrives first), else from the video itself
    let shaped = false;
    const shape = (w, h) => { if (!shaped && w && h) { shaped = true; player.style.setProperty('--ratio', (w / h).toFixed(4)); } };
    if (main.files && main.files.poster) {
      const pic = new Image();
      pic.onload = () => shape(pic.naturalWidth, pic.naturalHeight);
      pic.src = el.poster = main.files.poster;
    }
    el.addEventListener('loadedmetadata', () => shape(el.videoWidth, el.videoHeight));
    let counted = false;
    el.addEventListener('playing', () => {
      play.hidden = true;
      if (!counted) { counted = true; api('POST', 'play').catch(() => {}); }
    });
    el.addEventListener('error', () => { if (el.getAttribute('src')) showError('The video could not be loaded. Check your internet connection and reload the page.'); });
    const start = () => { play.hidden = true; el.play().catch(() => { if (el.paused) play.hidden = false; }); };
    play.addEventListener('click', () => { start(); el.focus({ preventScroll: true }); });
    $('[data-locked]').hidden = true;
    player.hidden = false;
    VideoNet.use(el, main.files, main.url);
    // After an ad the video follows by itself, with sound; if the browser refuses that, the Play button stays
    if (autoplay) start();
  }
  /* ---------- File page: the files to download ---------- */
  const FAMILY = { xlsx: 'excel', xlsm: 'excel', xls: 'excel', csv: 'excel', pdf: 'pdf', docx: 'word', doc: 'word', pptx: 'slides', ppt: 'slides' };
  const size = (b) => (b < 1048576 ? Math.max(1, Math.round(b / 1024)) + ' KB' : (b / 1048576).toFixed(b < 10485760 ? 1 : 0) + ' MB');
  function revealFiles(files, afterAd) {
    if (!Array.isArray(files) || !files.length) { box.hidden = true; showError('These files are no longer available. See the course page for more.'); return; }
    $('[data-locked]').hidden = true;
    const list = $('[data-files]');
    list.replaceChildren(...files.map((f) => {
      const row = mk('li', 'f-item'), info = mk('div', 'f-item__info');
      const name = mk('h3', 'f-item__name', f.name); name.classList.toggle('has-ml', ml.test(f.name));
      info.append(name, mk('p', 'f-item__meta', f.ext.toUpperCase() + ' · ' + size(f.size)));
      const a = mk('a', 'btn btn--ink', 'Download');
      a.href = f.url; a.setAttribute('download', ''); a.setAttribute('aria-label', 'Download ' + f.name);
      a.addEventListener('click', () => {
        a.textContent = 'Downloading…';
        setTimeout(() => { a.textContent = 'Download again'; }, 2500);
        api('POST', 'download').catch(() => {});
      });
      row.append(Object.assign(mk('span', 'f-item__type f-item__type--' + (FAMILY[f.ext] || 'other'), f.ext.toUpperCase()), { ariaHidden: 'true' }), info, a);
      return row;
    }));
    list.hidden = false;
    $('[data-box-title]').textContent = files.length > 1 ? 'Your ' + files.length + ' files' : 'Your file';
    $('[data-how]').hidden = false;
    box.classList.add('is-revealed');
    if (afterAd) { box.scrollIntoView({ behavior: 'smooth', block: 'start' }); setTimeout(() => list.querySelector('a').focus({ preventScroll: true }), 400); }
  }
  const open = (r, afterAd) => (videoPage ? revealVideo(r.main, afterAd) : filePage ? revealFiles(r.files, afterAd) : reveal(r.prompts));

  function followVisiblePrompt() {
    const btn = $('[data-sticky] [data-copy]');
    const set = (i) => {
      if (btn.dataset.copy === String(i) || btn.classList.contains('is-done')) return;
      btn.dataset.copy = String(i); btn.textContent = label(i);
    };
    set(0);
    if (!('IntersectionObserver' in window)) return;
    const items = $$('.p-item');
    const seen = new Map();
    const io = new IntersectionObserver((entries) => {
      entries.forEach((e) => seen.set(e.target, e.isIntersecting ? e.intersectionRatio : 0));
      let best = -1, bestRatio = 0;
      items.forEach((it, i) => { const r = seen.get(it) || 0; if (r > bestRatio) { bestRatio = r; best = i; } });
      if (best >= 0) set(best);
    }, { rootMargin: '-15% 0px -35% 0px', threshold: [0, 0.25, 0.5, 0.75, 1] });
    items.forEach((it) => io.observe(it));
  }

  async function copy(i) {
    const text = prompts[i] && prompts[i].prompt;
    if (!text) return;
    const btns = $$('[data-copy="' + i + '"]');
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch (e) {
      // Older phones / in-app browsers: select a hidden textarea and copy
      const t = document.createElement('textarea');
      t.value = text; t.setAttribute('readonly', ''); t.style.position = 'fixed'; t.style.opacity = '0';
      document.body.append(t); t.select(); t.setSelectionRange(0, t.value.length);
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      t.remove();
    }
    if (!ok) {   // last resort: select the text so the visitor can copy it by hand
      const range = document.createRange(); range.selectNodeContents($('[data-text="' + i + '"]'));
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
      btns.forEach((b) => { b.textContent = 'Selected: press Copy'; });
      return;
    }
    btns.forEach((b) => { b.textContent = 'Copied ✓'; b.classList.add('is-done'); });
    setTimeout(() => btns.forEach((b) => { b.textContent = label(i); b.classList.remove('is-done'); }), 2500);
    api('POST', 'copy').catch(() => {});
  }

  /* ---------- Video with countdown ---------- */
  function startCountdown() {
    if (countdownStarted) return;
    countdownStarted = true;
    let left = data.skip_seconds;
    const count = $('[data-count]');
    const tick = () => {
      if (left <= 0) {
        clearInterval(timer);
        canSkip = true;
        skipBtn.disabled = false;
        skipBtn.textContent = isImage() ? 'Continue →' : 'Skip ✕';
        if (inline || (!isImage() && video.ended)) unlock();
        return;
      }
      count.textContent = left;
      if (inline) $('[data-locked-text]').textContent = 'Opening in ' + left + ' s…';
      if (isImage() && data.skip_seconds) $('[data-progress]').style.width = (100 * (data.skip_seconds - left + 1) / data.skip_seconds) + '%';
      left -= 1;
    };
    const timer = setInterval(tick, 1000);
    tick();
  }

  function closeAd() {
    intro.hidden = true;
    document.body.classList.remove('is-intro');
    if (isImage()) return;
    video.pause();
    video.removeAttribute('src'); video.load();   // stop downloading
  }

  async function unlock() {
    if (unlocking || !canSkip) return;
    unlocking = true;
    skipBtn.disabled = true;
    skipBtn.textContent = 'Opening…';
    try {
      const r = await api('POST', 'unlock', { ticket: data.ticket });
      closeAd();
      open(r, true);
    } catch (e) {
      unlocking = false;
      if (e.status === 425) { setTimeout(() => { canSkip = true; unlock(); }, Math.min((e.data.wait_ms || 1000) + 300, 6000)); return; }
      if (inline) { $('[data-locked-text]').textContent = 'Could not open the ' + thing + '. Check your connection.'; showRetry(); return; }
      if (e.status === 410) { location.reload(); return; }
      if (e.status === 404) {
        closeAd(); box.hidden = true;
        showError('This ' + thing + ' is no longer available. See the course page for more.');
        return;
      }
      skipBtn.disabled = false;
      skipBtn.textContent = 'Try again';
    }
  }

  /* Some browsers hide pop-ups that look like ads (Opera's built-in blocker, extensions). If ours isn't really
     on screen, never leave the visitor stuck: count down inside the prompt box instead. */
  const introHidden = () => {
    if (intro.hidden) return false;
    const cs = getComputedStyle(intro), r = intro.getBoundingClientRect();
    const frame = intro.firstElementChild && intro.firstElementChild.getBoundingClientRect();
    return cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.1 || r.width < 40 || r.height < 40 || (frame && frame.height < 40);
  };
  function goInline() {
    if (inline || intro.hidden) return;
    inline = true;
    closeAd();
    $('[data-locked-text]').textContent = 'Opening in ' + data.skip_seconds + ' s…';
    startCountdown();
    if (canSkip) unlock();
  }
  // Blockers can hide it at any moment (some apply their rules late), so keep checking while it should be open
  function watchIntro() {
    const check = () => { if (inline || intro.hidden) { clearInterval(t); return; } if (introHidden()) { clearInterval(t); goInline(); } };
    const t = setInterval(check, 700);
    setTimeout(check, 150);
  }
  function showRetry() {
    if ($('[data-retry]')) return;
    const b = document.createElement('button');
    b.className = 'btn btn--ink btn--sm'; b.type = 'button'; b.textContent = 'Try again'; b.dataset.retry = '';
    b.addEventListener('click', () => location.reload());
    $('[data-locked]').append(document.createElement('br'), b);
  }

  function showImageAd() {
    // An image: the countdown starts once it is on screen (or after 4 s, so a slow image never blocks the prompt)
    video.hidden = true;
    $('[data-sound]').hidden = true;
    image.hidden = false;
    image.addEventListener('load', startCountdown, { once: true });
    image.addEventListener('error', startCountdown, { once: true });
    image.src = data.video.url;
    if (image.complete && image.naturalWidth) startCountdown();
    setTimeout(startCountdown, 4000);
    skipBtn.addEventListener('click', unlock);
    if (data.skip_seconds === 0) startCountdown();
    skipBtn.focus({ preventScroll: true });
  }

  function showAd() {
    intro.hidden = false;
    document.body.classList.add('is-intro');
    $('[data-count]').textContent = data.skip_seconds;
    const many = data.count > 1;
    if (filePage) $('[data-intro-label]').textContent = (many ? 'Your ' + data.count + ' files are' : 'Your file is') + ' ready right after this ' + (isImage() ? 'ad' : 'video');
    else if (!videoPage) $('[data-intro-label]').textContent = (many ? 'Your ' + data.count + ' prompts are' : 'Your prompt is') + ' ready right after this ' + (isImage() ? 'ad' : 'video');
    watchIntro();
    if (isImage()) return showImageAd();
    // A picture at once, then the version that fits this phone's internet (js/video-net.js)
    if (data.video.files && data.video.files.poster) video.poster = data.video.files.poster;
    VideoNet.use(video, data.video.files, data.video.url);
    video.addEventListener('playing', startCountdown, { once: true });
    video.addEventListener('timeupdate', () => {
      if (video.duration) $('[data-progress]').style.width = (100 * video.currentTime / video.duration) + '%';
    });
    video.addEventListener('ended', () => {
      if (canSkip) unlock();
      else { video.currentTime = 0; video.play().catch(() => {}); }   // shorter than the skip time: replay
    });
    video.addEventListener('error', startCountdown);   // a broken video never blocks the prompt
    setTimeout(startCountdown, 4000);                   // nor does a slow connection
    video.play().catch(() => { if (video.paused) $('[data-play]').hidden = false; });   // not when only the version was changed
    skipBtn.addEventListener('click', unlock);
    if (data.skip_seconds === 0) startCountdown();     // skip time 0: the video plays, Skip is ready at once
    skipBtn.focus({ preventScroll: true });
  }
  $('[data-play]').addEventListener('click', () => { $('[data-play]').hidden = true; video.play().catch(() => {}); });
  $('[data-sound]').addEventListener('click', (e) => {
    video.muted = !video.muted;
    if (!video.muted) video.play().catch(() => {});
    e.currentTarget.textContent = video.muted ? '🔇 Tap for sound' : '🔊 Sound on';
  });
  // Keep keyboard focus inside the video pop-up while it is open
  intro.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const f = [...intro.querySelectorAll('button:not([hidden]):not(:disabled)')];
    if (!f.length) { e.preventDefault(); return; }
    const i = f.indexOf(document.activeElement);
    if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
    else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
  });

  /* ---------- Start ---------- */
  (async () => {
    // A slow network (or a data-saving browser such as Opera Mini) must not leave "Loading…" forever
    const slow = setTimeout(() => {
      showError('This is taking longer than usual. Check your internet connection, or open the link in Chrome.');
      const b = document.createElement('button');
      b.className = 'btn btn--yellow btn--sm'; b.type = 'button'; b.textContent = 'Reload'; b.style.marginLeft = '10px';
      b.addEventListener('click', () => location.reload());
      $('[data-error]').append(b);
    }, 12000);
    try { data = await api('GET'); clearTimeout(slow); $('[data-error]').hidden = true; } catch (e) {
      clearTimeout(slow);
      $('[data-title]').textContent = e.status === 404 ? (videoPage ? 'Video' : filePage ? 'File' : 'Prompt') + ' not found' : 'Could not load the ' + thing;
      $('[data-title]').hidden = false;
      showError(e.status === 404 ? 'This ' + thing + ' is no longer available. See the course page for more.' : 'Check your internet connection and reload the page.');
      box.hidden = true;
      return;
    }
    if (data.title) document.title = data.title + ' — The Ai Accounting';
    $('[data-title]').textContent = data.title;
    $('[data-title]').hidden = !data.title;   // a video page may have no title: only the video then
    if (videoPage) $('[data-locked-text]').textContent = 'The video starts after the short ad.';
    else if (filePage) $('[data-locked-text]').textContent = data.video ? (data.count > 1 ? 'Your ' + data.count + ' files appear' : 'Your file appears') + ' here after the short ad.' : 'Loading…';
    else if (data.count > 1) {
      $('[data-box-title]').textContent = 'Your ' + data.count + ' prompts';
      $('[data-locked-text]').textContent = 'Your ' + data.count + ' prompts appear here after the short ' + (data.video && data.video.kind === 'image' ? 'ad' : 'video') + '.';
    } else if (data.video && data.video.kind === 'image') $('[data-locked-text]').textContent = 'Your prompt appears here after the short ad.';
    $('[data-title]').classList.toggle('has-ml', ml.test(data.title));
    if (data.description && !videoPage) { $('[data-desc]').textContent = data.description; $('[data-desc]').hidden = false; $('[data-desc]').classList.toggle('has-ml', ml.test(data.description)); }
    if (!videoPage && !filePage) $('[data-slot="' + (data.copy_position === 'bottom' ? 'bottom' : 'top') + '"]').append(box);
    if (data.video) showAd();
    else if (videoPage || filePage || Array.isArray(data.prompts)) open(data, false);
  })();
})();
