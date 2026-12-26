// Remembers, in the browser that paid, which order it paid for. Set only when Razorpay's signature for that order was
// right, because the order number alone proves nothing: it is also in addresses, emails and Razorpay's own pages.
// It lets this browser, and no other, open the new student's LMS account without the email (see entryForPayment).
import { siteOrigin } from './core.js';
import { encryptSecret, decryptSecret } from './events.js';

const NAME = 'aia_buyer', HOURS = 24;

export function buyerCookie(req, orderId) {
  const value = Buffer.from(encryptSecret(JSON.stringify({ use: 'buyer', order: orderId, exp: Date.now() + HOURS * 3600e3 }))).toString('base64url');
  return `${NAME}=${value}; Path=/api/payments; HttpOnly; SameSite=Strict; Max-Age=${HOURS * 3600}` + (siteOrigin(req).startsWith('https:') ? '; Secure' : '');
}
export function isBuyer(req, orderId) {
  const raw = String(req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(NAME + '='));
  if (!raw || raw.length > 2000) return false;
  try {
    const v = JSON.parse(decryptSecret(Buffer.from(raw.slice(NAME.length + 1), 'base64url').toString()));
    return v.use === 'buyer' && v.order === orderId && v.exp > Date.now();
  } catch { return false; }   // not ours
}
