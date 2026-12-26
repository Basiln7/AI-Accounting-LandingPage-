/* Site configuration: contact details shown until the admin saves real ones in Site settings.
   All data goes through the Vercel functions in /api (MongoDB). */
window.APP_CONFIG = {
  // Microsoft Clarity (docs/CLARITY.md). The project ID is not a secret. Empty = off.
  clarity: { id: 'zyxc7abb0w', hosts: ['ai-accounting.anyitems.in'] },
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
