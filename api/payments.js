// /api/payments — online payment for the course (Razorpay Standard Checkout). Guide: docs/RAZORPAY.md
//   POST ?action=order   public  { checkout }                        → order for the checkout window
//   POST ?action=verify  public  { order_id, payment_id, signature } → { status } after paying
//   GET  ?order=order_…  public  → { status } only (the page asks this while a payment is being confirmed)
//   GET                  admin   → every payment, and how Razorpay is set up
//   POST ?action=check&id=…  admin → ask Razorpay about this order now
import { handler, send, readJson, db, query, ipHash, requireFullAdmin, toObjectId, siteOrigin, HttpError } from './_lib/core.js';
import { razorpayConfig, razorpayProblem, validCheckoutSignature, PAYMENT_RE, PRODUCT, inr } from './_lib/razorpay.js';
import { startPayment, findByOrder, syncOrder, paymentToClient } from './_lib/payments.js';

const LIMIT = 40, WINDOW_MS = 10 * 60e3;   // requests per IP; generous, because a page asks again while waiting
async function rateLimit(req) {
  const hits = (await db()).collection('form_hits');
  const key = 'pay:' + ipHash(req);
  if (await hits.countDocuments({ key, at: { $gt: new Date(Date.now() - WINDOW_MS) } }) >= LIMIT) throw new HttpError(429, 'Too many tries. Please wait a few minutes, or message us on WhatsApp.');
  await hits.insertOne({ key, at: new Date() });
}

/** What the visitor may know: paid, still being confirmed, or not paid. */
const publicStatus = (d) => (d.status === 'review' ? 'processing' : d.status === 'expired' ? 'created' : d.status);

/** Asks Razorpay, but at most every 4 seconds per order. If Razorpay can't be reached, what we know so far. */
async function freshStatus(doc) {
  if (doc.status !== 'created' && doc.status !== 'expired') return doc;
  const c = (await db()).collection('payments');
  const turn = await c.updateOne({ _id: doc._id, $or: [{ asked_at: { $exists: false } }, { asked_at: { $lt: new Date(Date.now() - 4000) } }] }, { $set: { asked_at: new Date() } });
  if (!turn.modifiedCount) return (await c.findOne({ _id: doc._id })) || doc;
  try { return await syncOrder(doc); }
  catch (e) { console.warn(`[payments] could not check ${doc.order_id}:`, e.message); return doc; }
}

export default handler({
  async POST(req, res) {
    const q = query(req);
    const action = q.get('action');
    if (action === 'order') {
      await rateLimit(req);
      return send(res, 200, await startPayment((await readJson(req)).checkout));
    }
    if (action === 'verify') {
      await rateLimit(req);
      const b = await readJson(req);
      const doc = await findByOrder(b.order_id);
      // The order id comes from our own database, and the signature proves Razorpay approved this payment for it
      if (!doc || !PAYMENT_RE.test(String(b.payment_id)) || !validCheckoutSignature(doc.order_id, b.payment_id, b.signature)) throw new HttpError(400, 'This payment could not be verified. If money left your account, contact us with the payment ID.');
      const now = await freshStatus(doc);
      // Approved but not confirmed yet (or Razorpay unreachable): the webhook or our next check completes it
      return send(res, 200, { status: now.status === 'created' ? 'processing' : publicStatus(now) });
    }
    if (action === 'check') {
      await requireFullAdmin(req);
      const c = (await db()).collection('payments');
      const doc = await c.findOne({ _id: toObjectId(q.get('id')) });
      if (!doc) throw new HttpError(404, 'Payment not found.');
      if (doc.mode !== razorpayConfig().mode) throw new HttpError(400, `This is a ${doc.mode} order, but the server uses ${razorpayConfig().mode} keys.`);
      try { return send(res, 200, { payment: paymentToClient(await syncOrder(doc)) }); }
      catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(502, e.message); }
    }
    throw new HttpError(400, 'Unknown action.');
  },

  async GET(req, res) {
    const q = query(req);
    if (q.has('order')) {
      await rateLimit(req);
      const doc = await findByOrder(q.get('order'));
      if (!doc) throw new HttpError(404, 'Payment not found.');
      return send(res, 200, { status: publicStatus(await freshStatus(doc)) });
    }
    await requireFullAdmin(req);
    const d = await db();
    const cfg = razorpayConfig();
    const [rows, lastHook] = await Promise.all([
      d.collection('payments').find({}).sort({ created_at: -1 }).limit(2000).toArray(),
      d.collection('payment_events').find({}).sort({ at: -1 }).limit(1).next()
    ]);
    send(res, 200, {
      payments: rows.map(paymentToClient),
      setup: {
        enabled: cfg.enabled, problem: razorpayProblem(), mode: cfg.keyId ? cfg.mode : '', price: inr(PRODUCT.amount),
        webhook_secret: !!cfg.webhookSecret, webhook_url: siteOrigin(req) + '/api/payment-webhook', last_webhook_at: lastHook ? lastHook.at.toISOString() : null
      }
    });
  }
});
