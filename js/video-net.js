/* Picks the video version that fits the visitor's internet (home page and prompt pages; docs/VIDEO-SPEED.md).
     low  = 480p, about 0.3 Mbps: every phone (looks nearly the same on a small screen), and slow computers
     high = 720p, up to 1 Mbps: tablets and computers on fast internet
   VideoNet.use(video, files, original): sets the source. If the bigger version still stops to load, it changes to
   the small one at the same second and stays with it. */
(() => {
  const FAST = 2.5;      // Mbps the browser must report before the bigger version is used
  const PATIENCE = 2500; // ms of waiting before changing to the small version
  const state = new WeakMap();
  let slow = false;      // this visitor's line turned out to be slow: small versions from now on

  // Phones never wait for the browser's own speed estimate: it is often far too high on the first page of a visit
  const wantsLow = () => {
    const c = navigator.connection;   // not in Safari and Firefox
    return slow || matchMedia('(max-width: 760px), (max-height: 500px)').matches
      || !!c && (!!c.saveData || /2g|3g/.test(c.effectiveType || '') || c.downlink < FAST);
  };

  function watch(video) {
    const s = { low: '', timer: 0 };
    state.set(video, s);
    const stop = () => { clearTimeout(s.timer); s.timer = 0; };
    const wait = () => {
      if (s.timer || !s.low || video.paused || video.getAttribute('src') === s.low) return;
      s.timer = setTimeout(() => {
        s.timer = 0;
        if (!s.low || video.paused || !video.getAttribute('src') || video.readyState >= 3) return;
        const at = video.currentTime;
        slow = true;
        video.src = s.low;
        if (at) video.currentTime = at;
        video.play().catch(() => {});
      }, PATIENCE);
    };
    ['loadstart', 'waiting', 'play'].forEach((e) => video.addEventListener(e, wait));
    ['playing', 'pause', 'emptied', 'ended'].forEach((e) => video.addEventListener(e, stop));
    return s;
  }

  window.VideoNet = {
    use(video, files, original) {
      const f = files && files.low && files.high ? files : null;
      const s = state.get(video) || watch(video);
      s.low = f ? f.low : '';
      const src = !f ? original : wantsLow() ? f.low : f.high;
      if (video.getAttribute('src') !== src) video.src = src;
    }
  };
})();
