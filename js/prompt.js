/* Prompt page (/<slug>): shows the ad (a video, or an image) with a skip countdown, then the prompts, numbered
   1, 2, 3 … in the order they were added, each with its own Copy button.
   The server only releases the prompts after the skip time (see api/prompt.js), so this script can't be
   tricked into showing them early. All text is inserted with textContent. */
(() => {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];
  const slug = location.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
  const box = $('[data-box]'), ad = $('[data-ad]'), video = $('[data-video]'), image = $('[data-image]'), skipBtn = $('[data-skip]');
  let data = null, prompts = [], canSkip = false, unlocking = false, countdownStarted = false;
  const isImage = () => !!(data && data.video && data.video.kind === 'image');
  const ml = /[\u0D00-\u0D7F]/;   // Malayalam letters: taller, need their own spacing (see .has-ml)

  $('[data-year]').textContent = new Date().getFullYear();

  /* Links to the course keep the ad's tracking tags, so an enquiry is credited to the right ad */
  const src = new URLSearchParams(location.search), keep = new URLSearchParams();
  for (const [k, v] of src) if (/^(utm_[a-z]+|gclid|fbclid|gbraid|wbraid|msclkid)$/i.test(k)) keep.set(k, v.slice(0, 200));
  if (!keep.has('utm_content')) keep.set('utm_content', 'prompt-' + slug);
  $$('[data-course]').forEach((a) => { a.href = '/?' + keep.toString() + '#pricing'; });

  const api = async (method, action, body) => {
    const url = '/api/prompt?slug=' + encodeURIComponent(slug) + (action ? '&action=' + action : '');
    const res = await fetch(url, {
      method, credentials: 'same-origin', keepalive: action === 'copy',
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
    // One prompt: the big Copy button in the box header and the sticky bar on phones. Several: one button each.
    $('[data-copy-main]').hidden = many;
    $('[data-sticky]').hidden = many;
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
        if (!isImage() && video.ended) unlock();
        return;
      }
      count.textContent = left;
      if (isImage() && data.skip_seconds) $('[data-progress]').style.width = (100 * (data.skip_seconds - left + 1) / data.skip_seconds) + '%';
      left -= 1;
    };
    const timer = setInterval(tick, 1000);
    tick();
  }

  function closeAd() {
    ad.hidden = true;
    document.body.classList.remove('is-ad');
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
      reveal(r.prompts);
    } catch (e) {
      unlocking = false;
      if (e.status === 425) { setTimeout(() => { canSkip = true; unlock(); }, Math.min((e.data.wait_ms || 1000) + 300, 6000)); return; }
      if (e.status === 410) { location.reload(); return; }
      if (e.status === 404) {
        closeAd(); box.hidden = true;
        showError('This prompt is no longer available. See the course page for more.');
        return;
      }
      skipBtn.disabled = false;
      skipBtn.textContent = 'Try again';
    }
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
    ad.hidden = false;
    document.body.classList.add('is-ad');
    $('[data-count]').textContent = data.skip_seconds;
    const many = data.count > 1;
    $('[data-ad-label]').textContent = (many ? 'Your ' + data.count + ' prompts are' : 'Your prompt is') + ' ready right after this ' + (isImage() ? 'ad' : 'video');
    if (isImage()) return showImageAd();
    video.src = data.video.url;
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
    video.play().catch(() => { $('[data-play]').hidden = false; });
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
  ad.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const f = [...ad.querySelectorAll('button:not([hidden]):not(:disabled)')];
    if (!f.length) { e.preventDefault(); return; }
    const i = f.indexOf(document.activeElement);
    if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
    else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
  });

  /* ---------- Start ---------- */
  (async () => {
    try { data = await api('GET'); } catch (e) {
      $('[data-title]').textContent = e.status === 404 ? 'Prompt not found' : 'Could not load the prompt';
      showError(e.status === 404 ? 'This prompt is no longer available. See the course page for more.' : 'Check your internet connection and reload the page.');
      box.hidden = true;
      return;
    }
    document.title = data.title + ' — The Ai Accounting';
    $('[data-title]').textContent = data.title;
    if (data.count > 1) {
      $('[data-box-title]').textContent = 'Your ' + data.count + ' prompts';
      $('[data-locked-text]').textContent = 'Your ' + data.count + ' prompts appear here after the short ' + (data.video && data.video.kind === 'image' ? 'ad' : 'video') + '.';
    } else if (data.video && data.video.kind === 'image') $('[data-locked-text]').textContent = 'Your prompt appears here after the short ad.';
    $('[data-title]').classList.toggle('has-ml', ml.test(data.title));
    if (data.description) { $('[data-desc]').textContent = data.description; $('[data-desc]').hidden = false; $('[data-desc]').classList.toggle('has-ml', ml.test(data.description)); }
    $('[data-slot="' + (data.copy_position === 'bottom' ? 'bottom' : 'top') + '"]').append(box);
    if (data.video) showAd();
    else if (Array.isArray(data.prompts)) reveal(data.prompts);
  })();
})();
