/* Privacy, Terms and Refund pages: show the phone and email saved in Admin → Site settings.
   The ones written in the page stay if the settings can't be loaded. */
fetch('/api/settings').then((r) => (r.ok ? r.json() : {})).then((s) => {
  document.querySelectorAll('[data-contact]').forEach((a) => {
    const key = a.dataset.contact, v = String(s[key] || '').trim();
    if (!v) return;
    a.textContent = v;
    a.href = key === 'email' ? 'mailto:' + v : 'tel:' + v.replace(/[^\d+]/g, '');
  });
}).catch(() => { /* keep what the page says */ });
