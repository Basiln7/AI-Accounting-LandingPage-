/* Prompt page (/<slug>): plays the ad video with a skip countdown, then shows the prompt with a Copy button.
   The server only releases the prompt after the skip time (see api/prompt.js), so this script can't be
   tricked into showing it early. All text is inserted with textContent. */
(() => {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];
  const slug = location.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
  const box = $('[data-box]'), ad = $('[data-ad]'), video = $('[data-video]'), skipBtn = $('[data-skip]');
  const copyBtns = $$('[data-copy]');
  let data = null, promptText = '', canSkip = false, unlocking = false, countdownStarted = false;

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
  function reveal(text) {
    promptText = text;
    $('[data-locked]').hidden = true;
    const pre = $('[data-text]');
    pre.textContent = text;
    pre.hidden = false;
    $('[data-how]').hidden = false;
    copyBtns.forEach((b) => { b.disabled = false; });
    $('[data-sticky]').hidden = false;
    box.classList.add('is-revealed');
    box.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => copyBtns[0].focus({ preventScroll: true }), 400);
  }

  async function copy() {
    if (!promptText) return;
    let ok = false;
    try { await navigator.clipboard.writeText(promptText); ok = true; } catch (e) {
      // Older phones / in-app browsers: select a hidden textarea and copy
      const t = document.createElement('textarea');
      t.value = promptText; t.setAttribute('readonly', ''); t.style.position = 'fixed'; t.style.opacity = '0';
      document.body.append(t); t.select(); t.setSelectionRange(0, t.value.length);
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      t.remove();
    }
    if (!ok) {   // last resort: select the text so the visitor can copy it by hand
      const range = document.createRange(); range.selectNodeContents($('[data-text]'));
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
      copyBtns.forEach((b) => { b.textContent = 'Selected: press Copy'; });
      return;
    }
    copyBtns.forEach((b) => { b.textContent = 'Copied ✓'; b.classList.add('is-done'); });
    setTimeout(() => copyBtns.forEach((b) => { b.textContent = 'Copy prompt'; b.classList.remove('is-done'); }), 2500);
    api('POST', 'copy').catch(() => {});
  }
  copyBtns.forEach((b) => b.addEventListener('click', copy));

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
        skipBtn.textContent = 'Skip ✕';
        if (video.ended) unlock();
        return;
      }
      count.textContent = left;
      left -= 1;
    };
    const timer = setInterval(tick, 1000);
    tick();
  }

  function closeAd() {
    video.pause();
    ad.hidden = true;
    document.body.classList.remove('is-ad');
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
      reveal(r.prompt);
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

  function showAd() {
    ad.hidden = false;
    document.body.classList.add('is-ad');
    $('[data-count]').textContent = data.skip_seconds;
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
    const ml = /[\u0D00-\u0D7F]/;   // Malayalam letters: taller, need their own spacing (see .has-ml)
    $('[data-title]').textContent = data.title;
    $('[data-title]').classList.toggle('has-ml', ml.test(data.title));
    if (data.description) { $('[data-desc]').textContent = data.description; $('[data-desc]').hidden = false; $('[data-desc]').classList.toggle('has-ml', ml.test(data.description)); }
    $('[data-slot="' + (data.copy_position === 'bottom' ? 'bottom' : 'top') + '"]').append(box);
    if (data.video) showAd();
    else if (typeof data.prompt === 'string') reveal(data.prompt);
  })();
})();
