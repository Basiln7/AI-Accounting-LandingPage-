/* Microsoft Clarity: heatmaps and recordings of how visitors use the landing page.
   - Off until config.js has a project ID, and only on the live address, so testing doesn't fill the reports.
   - No cookies: consent is set to "denied" before Clarity starts. It then counts each page view on its own.
     Its "sync" picture (c.clarity.ms → c.bing.com) sets advertising cookies all the same, so vercel.json leaves it out
     of img-src. The browser console says it was blocked: that is meant to happen.
   - The form and the "You're enrolled" box carry data-clarity-mask in index.html, so names, phone numbers,
     emails and payment IDs are not recorded.
   Loaded after main.js, which removes ?order=... from the address first. Guide: docs/CLARITY.md */
(function () {
  var c = (window.APP_CONFIG || {}).clarity || {};
  if (!/^[a-z0-9]{6,20}$/i.test(c.id || '') || (c.hosts || []).indexOf(location.hostname) < 0) return;
  window.clarity = window.clarity || function () { (window.clarity.q = window.clarity.q || []).push(arguments); };
  window.clarity('consentv2', { ad_Storage: 'denied', analytics_Storage: 'denied' });
  window.clarity('set', 'language', document.documentElement.lang === 'ml' ? 'Malayalam' : 'English');
  var s = document.createElement('script');
  s.async = true;
  s.crossOrigin = 'anonymous';   // or Microsoft's CLID cookie is set, even with consent denied
  s.src = 'https://www.clarity.ms/tag/' + c.id;
  document.head.appendChild(s);
})();
