// /api/payment-webhook — Razorpay tells us about payments here, even when the visitor closed the page.
// Add it in Razorpay: Account & Settings → Webhooks (docs/RAZORPAY.md, step 8).
// The address leaves out the word "razorpay" on purpose: their dashboard refuses some addresses that contain it.
//
// Razorpay is a server, so the site's browser checks (X-Requested-With, Origin) don't apply. The proof is the
// signature over the exact bytes received. Razorpay repeats and reorders events, and expects an answer within
// 5 seconds: any 2xx means "got it", anything else is sent again for 24 hours.
import { send } from './_lib/core.js';
import { razorpayConfig, validWebhookSignature } from './_lib/razorpay.js';
import { findByOrder, recordPayment, webhookSeen, rememberWebhook } from './_lib/payments.js';

const MAX_BODY = 256 * 1024;
// Other events (refund.created, which may still fail, settlements, …) are only acknowledged
const EVENTS = new Set(['payment.authorized', 'payment.captured', 'payment.failed', 'order.paid', 'refund.processed']);

export default async function razorpayWebhook(req, res) {
  try {
    if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' });
    if (!razorpayConfig().webhookSecret) return send(res, 503, { error: 'RAZORPAY_WEBHOOK_SECRET is not set.' });

    const chunks = []; let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) return send(res, 413, { error: 'Request too large.' });
      chunks.push(c);
    }
    const raw = Buffer.concat(chunks);
    if (!validWebhookSignature(raw, req.headers['x-razorpay-signature'])) {
      console.warn('[razorpay] webhook with a wrong signature refused (is RAZORPAY_WEBHOOK_SECRET the same as in the dashboard?)');
      return send(res, 401, { error: 'Wrong signature.' });
    }
    let event;
    try { event = JSON.parse(raw.toString('utf8')); } catch { return send(res, 400, { error: 'Invalid JSON.' }); }

    const id = String(req.headers['x-razorpay-event-id'] || '').slice(0, 100);
    if (await webhookSeen(id)) return send(res, 200, { ok: true, duplicate: true });

    const payment = EVENTS.has(event?.event) ? event.payload?.payment?.entity : null;
    const doc = payment && await findByOrder(payment.order_id);
    // Not ours: another product may use the same Razorpay account. Say "got it", or Razorpay repeats it for a day.
    if (doc) await recordPayment(doc, payment);
    await rememberWebhook(id, event.event, doc && doc.order_id);   // only after it worked, so a failure is sent again
    send(res, 200, { ok: true, ...(doc ? {} : { ignored: true }) });
  } catch (e) {
    console.error('[razorpay] webhook failed:', e);
    if (!res.headersSent) send(res, 500, { error: 'Server error.' });
  }
}
