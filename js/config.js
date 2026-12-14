/* =========================================================
   Site configuration
   ---------------------------------------------------------
   backend: 'api'  → LIVE. Enquiries and settings go to MongoDB through the
                     Vercel functions in /api. Use this in production
                     (and locally with `npm run dev`).
            'demo' → Saves to *this browser only*. Only for a quick look at
                     the design without a database. Never deploy with 'demo'.
   ========================================================= */
window.APP_CONFIG = {
  backend: 'api',

  // Demo mode only: password for /admin. Ignored in 'api' mode, where the
  // admin login comes from ADMIN_EMAIL / ADMIN_PASSWORD on the server.
  demoAdminPassword: 'admin123',

  // Shown until the admin saves real values in Admin → Site settings.
  defaults: {
    phone: '+91 90000 00000',
    whatsapp: '919000000000',
    email: 'hello@example.com',
    instagram: 'https://www.instagram.com/',
    youtube: '',
    address: 'Kochi, Kerala',
    batch: '5 January'
  }
};
