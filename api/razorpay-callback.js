// /api/razorpay-callback — where Razorpay sends the visitor back after paying on its own page.
// Used only inside apps like Instagram and Facebook, whose browsers can't show the checkout window
// (js/main.js decides). The visitor's browser arrives with a normal form POST from razorpay.com, so there is
// no X-Requested-With header; the signature is the proof. Always ends on the course page.
import { razorpayConfig, validCheckoutSignature, ORDER_RE, PAYMENT_RE } from './_lib/razorpay.js';
import { findByOrder, syncOrder } from './_lib/payments.js';
import { buyerCookie } from './_lib/buyer-cookie.js';

const MAX_BODY = 16 * 1024;

export default async function razorpayCallback(req, res) {
  let order = '';
  try {
    if (req.method === 'POST' && razorpayConfig().enabled) {
      let raw = '';
      for await (const c of req) { raw += c; if (raw.length > MAX_BODY) break; }
      const f = new URLSearchParams(raw);
      const doc = await findByOrder(f.get('razorpay_order_id') || '');
      if (doc && PAYMENT_RE.test(f.get('razorpay_payment_id') || '') && validCheckoutSignature(doc.order_id, f.get('razorpay_payment_id'), f.get('razorpay_signature'))) {
        order = doc.order_id;
        res.setHeader('Set-Cookie', buyerCookie(req, order));
        await syncOrder(doc).catch((e) => console.warn('[razorpay] callback:', e.message));   // the page asks again
      }
    }
  } catch (e) { console.error('[razorpay] callback failed:', e); }
  // The page shows the result only after asking the server about this order: the address proves nothing by itself
  res.statusCode = 303;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Location', ORDER_RE.test(order) ? `/?order=${order}#enroll` : '/?order=failed#enroll');
  res.end();
}
