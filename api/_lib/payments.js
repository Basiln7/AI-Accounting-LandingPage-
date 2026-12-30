// Payment rules: one document per Razorpay order in the "payments" collection.
//
// Three things can tell us that an order was paid, in any order and more than once:
//   1. the visitor's browser, right after paying        (api/payments.js, api/razorpay-callback.js)
//   2. Razorpay's webhook, even if the browser closed    (api/payment-webhook.js)
//   3. our own check of unfinished orders every few minutes (reconcilePayments, from scripts/server.mjs)
// All three end in recordPayment(). Only the first one changes the document to "paid"; the enrolment
// (fulfil) then runs once, and is finished later by 3. if the server stopped half-way.
//
// status: created  → order made, not paid (last_error = why the last try failed)
//         paid     → money captured           refunded → everything was paid back
//         review   → paid less than the price or in another currency: nobody is enrolled, the team is emailed
//         expired  → never paid; we stopped asking (a late payment still changes it to paid)
import crypto from 'node:crypto';
import { db, HttpError, ObjectId, phoneKey, normEmail, EMAIL_RE } from './core.js';
import { emit, leadPayload, encryptSecret, decryptSecret } from './events.js';
import { updateLead } from './lead-update.js';
import { notifyPayment } from './mail.js';
import { grantForPayment, revokeForPayment } from './lms.js';
import { PRODUCT, ORDER_RE, razorpayConfig, createOrder, orderPayments, capturePayment, fetchPayment, inr } from './razorpay.js';

const OPEN = ['created', 'expired', 'review'];
const CHECKOUT_MINUTES = 120;                                  // how long the form's "pay" ticket works
const CHECK_AFTER_MIN = [4, 10, 30, 120, 720, 1440, 4320, 7200]; // unfinished orders: UPI can confirm late, up to days
const FULFIL_LOCK_MS = 60e3;

const col = async () => (await db()).collection('payments');
const minutes = (n) => new Date(Date.now() + n * 60e3);
const text = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001F\u007F]+/g, ' ').trim().slice(0, max);

/* ---------------- Ticket from the enquiry form to the checkout ----------------
   Encrypted, so the answer looks the same for a new and a known phone number (a bare enquiry id would
   give away when that enquiry was first made). It also carries the details typed in this form: the course
   goes to the person who paid, even if someone sends the form again with the same number meanwhile. */
export function checkoutTicket(leadId, { name, email, phone }) {
  return Buffer.from(encryptSecret(JSON.stringify({ use: 'checkout', lead: String(leadId), name, email, phone, exp: Date.now() + CHECKOUT_MINUTES * 60e3 }))).toString('base64url');
}
function readTicket(raw) {
  let t = null;
  try { t = JSON.parse(decryptSecret(Buffer.from(String(raw || '').slice(0, 4000), 'base64url').toString())); } catch { /* not ours */ }
  if (!t || t.use !== 'checkout' || !(t.exp > Date.now())) throw new HttpError(400, 'This form has expired. Please send it again.');
  return t;
}

/* ---------------- Start paying ---------------- */
/** Makes a Razorpay order (or returns the one still open for this person). */
export async function startPayment(rawTicket) {
  const { enabled, keyId, mode } = razorpayConfig();
  if (!enabled) throw new HttpError(503, 'Online payment is not available right now. We have your details and will call you.');
  const t = readTicket(rawTicket);
  const email = normEmail(t.email);
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Please enter your email: we send your course login there.');
  const c = await col();
  const lead_id = new ObjectId(t.lead);
  const mine = { lead_id, 'customer.email': email, mode };

  // Paid already? Only said to someone who knows both the phone number and the email of that payment.
  const paid = await c.findOne({ ...mine, status: 'paid' }, { projection: { order_id: 1 }, sort: { created_at: -1 } });
  if (paid) return { status: 'paid', order_id: paid.order_id };

  // Same person, same price, still open: use that order again, so two tabs can't be charged twice
  const open = await c.findOne({ ...mine, status: 'created', amount: PRODUCT.amount, created_at: { $gt: minutes(-24 * 60) } }, { sort: { created_at: -1 } });
  let doc = open;
  if (open && (open.attempts || open.created_at < minutes(-1))) {
    doc = await syncOrder(open).catch((e) => { console.warn('[payments] could not check the open order:', e.message); return open; });
    if (doc.status !== 'created') return { status: doc.status };
  }
  if (!doc) {
    const _id = new ObjectId();
    const receipt = 'aia_' + _id;
    let order;
    try {
      order = await createOrder({ amount: PRODUCT.amount, currency: PRODUCT.currency, receipt, notes: { lead_id: t.lead, plan: PRODUCT.plan } });
    } catch (e) {
      console.error('[payments] could not create an order:', e.message);
      throw new HttpError(502, 'Online payment is not working right now. We have your details and will call you.');
    }
    if (!ORDER_RE.test(order.id || '') || order.amount !== PRODUCT.amount) throw new Error('Unexpected answer from Razorpay (order).');
    const now = new Date();
    doc = {
      _id, order_id: order.id, receipt, mode, lead_id, plan: PRODUCT.plan,
      customer: { name: text(t.name), email, phone: text(t.phone, 30) },
      amount: PRODUCT.amount, currency: PRODUCT.currency, amount_refunded: 0,
      status: 'created', attempts: 0, checks: 0, next_check_at: minutes(CHECK_AFTER_MIN[0]), created_at: now, updated_at: now
    };
    await c.insertOne(doc);
  }
  return { status: 'created', key: keyId, order_id: doc.order_id, amount: doc.amount, currency: doc.currency, description: PRODUCT.description };
}

/* ---------------- Record what Razorpay says ---------------- */
export const findByOrder = async (orderId) => (typeof orderId === 'string' && ORDER_RE.test(orderId) ? (await col()).findOne({ order_id: orderId }) : null);

/** Did the money really arrive? The status decides: Razorpay's own sample of an "authorized" payment says captured: true.
    "refunded" counts only if it was captured before; Razorpay also returns payments that never were. */
const isCaptured = (p) => p.status === 'captured' || (p.status === 'refunded' && p.captured === true);

/**
 * Applies one payment as described by Razorpay (its API, or a webhook with a valid signature).
 * Safe to call again and out of order: a paid order never goes back. Returns the current document.
 */
export async function recordPayment(doc, p) {
  const c = await col();
  if (p.order_id !== doc.order_id) throw new Error(`Payment ${text(p.id, 40)} does not belong to ${doc.order_id}.`);
  const now = new Date();
  const captured = isCaptured(p);
  const refunded = Number(p.amount_refunded) || 0;

  if (captured) {
    const enough = Number(p.amount) >= doc.amount && p.currency === doc.currency;
    // Fully paid back before we ever saw it: nobody to enrol
    const status = !enough ? 'review' : refunded >= p.amount && refunded > 0 ? 'refunded' : 'paid';
    const from = status === 'review' ? ['created', 'expired'] : OPEN;
    const won = await c.findOneAndUpdate({ _id: doc._id, status: { $in: from } }, {
      $set: {
        status, payment_id: text(p.id, 40), method: text(p.method, 30), paid_amount: Number(p.amount), paid_currency: text(p.currency, 3),
        fee: Number(p.fee) || 0, tax: Number(p.tax) || 0,
        paid_at: p.created_at ? new Date(p.created_at * 1000) : now, updated_at: now
      },
      $unset: { last_error: '', next_check_at: '' }
    }, { returnDocument: 'after' });
    if (won) {
      console.log(`[payments] ${won.order_id} → ${status} (${won.payment_id}, ${won.mode})`);
      if (status === 'review') notifyPayment('review', paymentPayload(won), won.customer);
    }
  } else if (p.status === 'failed') {
    await c.updateOne({ _id: doc._id, status: { $in: ['created', 'expired'] } }, { $set: { last_error: text(p.error_description || 'The payment failed.', 300), method: text(p.method, 30), updated_at: now }, $max: { attempts: 1 } });
  } else if (p.status === 'authorized') {
    // Bank said yes, money not taken yet. Normally Razorpay captures by itself; if not, our next check does it.
    await c.updateOne({ _id: doc._id, status: { $in: ['created', 'expired'] } }, { $set: { status: 'created', next_check_at: now, checks: 0, updated_at: now } });
  }

  // Only for the payment we counted: Razorpay returns a second payment on the same order by itself
  if (captured && refunded > 0 && (await c.findOne({ _id: doc._id }, { projection: { payment_id: 1 } })).payment_id === p.id) await recordRefund(doc._id, refunded);
  const cur = await c.findOne({ _id: doc._id });
  if (cur.status === 'paid' && !cur.fulfilled_at) await fulfil(cur).catch((e) => console.error(`[payments] enrolling for ${cur.order_id} failed, will retry:`, e.message));
  return cur;
}

/** Refunds are made in Razorpay's dashboard; here we record them. A full refund also closes the course in the LMS, if it was opened from here. */
async function recordRefund(_id, total) {
  const c = await col();
  const before = await c.findOneAndUpdate({ _id, amount_refunded: { $lt: total } }, { $set: { amount_refunded: total, refunded_at: new Date(), updated_at: new Date() } }, { returnDocument: 'before' });
  await c.updateOne({ _id, status: 'paid', $expr: { $gte: ['$amount_refunded', { $ifNull: ['$paid_amount', '$amount'] }] } }, { $set: { status: 'refunded' } });
  const doc = await c.findOne({ _id });
  // Before "already known": Razorpay repeats its message if we stopped half-way, and doing it twice changes nothing
  const closed = doc.status === 'refunded' && await revokeForPayment(doc);
  if (!before) return;   // already known
  const lead = await (await db()).collection('leads').findOne({ _id: doc.lead_id });
  await emit('payment.refunded', { payment: paymentPayload(doc), lead: lead ? leadPayload(lead) : null });
  if (lead) await updateLead(lead._id, {}, { label: 'Razorpay', via: 'payment' }, { appendNote: `Refunded ${inr(total)} (${doc.payment_id})` }).catch((e) => console.error('[payments] refund note:', e.message));
  notifyPayment(closed ? 'refunded_closed' : 'refunded', paymentPayload(doc), doc.customer);
}

/** Asks Razorpay about an order and records the answer. Takes the money if the bank approved it but it was never captured. */
export async function syncOrder(doc) {
  const items = await orderPayments(doc.order_id);
  let p = items.find(isCaptured) || items.find((x) => x.status === 'authorized');
  if (p && p.status === 'authorized') {
    // Never take a second payment from someone who has paid already: Razorpay returns an uncaptured one by itself
    if (await (await col()).findOne({ lead_id: doc.lead_id, status: 'paid', mode: doc.mode, _id: { $ne: doc._id } }, { projection: { _id: 1 } })) return doc;
    try { p = await capturePayment(p.id, p.amount, p.currency); }
    catch (e) { p = await fetchPayment(p.id); }   // most likely captured by Razorpay a moment ago
  }
  if (!p) p = items.filter((x) => x.status === 'failed').sort((a, b) => b.created_at - a.created_at)[0];
  if (items.length) await (await col()).updateOne({ _id: doc._id }, { $max: { attempts: items.length } });
  return p ? recordPayment(doc, p) : (await (await col()).findOne({ _id: doc._id }));
}

/* ---------------- Paid: enrol the student (once) ---------------- */
async function leadFor(doc) {
  const leads = (await db()).collection('leads');
  const { name, email, phone } = doc.customer;
  const key = phoneKey(phone);
  let lead = await leads.findOne({ _id: doc.lead_id }) || await leads.findOne({ phone_key: key });
  if (!lead) {
    // The enquiry was deleted before they paid: they paid, so they are a student
    const now = new Date();
    lead = { name, email, phone, phone_key: key, plan: doc.plan, status: 'new', notes: '', source: 'Online payment', channel: 'Unknown', submission_count: 1, created_at: now, last_submitted_at: now };
    lead._id = (await leads.insertOne(lead)).insertedId;
  } else if (lead.name !== name || lead.email !== email || lead.plan !== doc.plan || lead.email_check) {
    // The login goes to whoever paid, so there is no doubt about the address any more
    await leads.updateOne({ _id: lead._id }, { $set: { name, email, plan: doc.plan }, $unset: { email_check: '' } });
  }
  return leads.findOne({ _id: lead._id });
}

async function fulfil(doc) {
  const c = await col();
  // One worker at a time; if it crashed, another may take over after a minute
  const claimed = await c.findOneAndUpdate(
    { _id: doc._id, status: 'paid', fulfilled_at: { $exists: false }, $or: [{ fulfil_lock: { $exists: false } }, { fulfil_lock: { $lt: new Date() } }] },
    { $set: { fulfil_lock: new Date(Date.now() + FULFIL_LOCK_MS) } }, { returnDocument: 'after' });
  if (!claimed) return;
  const step = (name) => c.updateOne({ _id: doc._id }, { $set: { ['done.' + name]: true } });
  const done = claimed.done || {};
  const payment = paymentPayload(claimed);
  const lead = await leadFor(claimed);
  if (!lead._id.equals(claimed.lead_id)) await c.updateOne({ _id: doc._id }, { $set: { lead_id: lead._id } });

  if (!done.event) {
    const { event } = await emit('payment.succeeded', { payment, lead: leadPayload(lead) });
    if (!event) throw new Error('the payment event could not be saved');
    await step('event');
  }
  // Their account and course in the LMS (sent in the background, see lms.js). For each payment, not for each change to
  // "Enrolled": someone refunded who buys again, or a second person with the same phone, was Enrolled already.
  if (!done.lms) { await grantForPayment(claimed, lead._id); await step('lms'); }
  if (!done.enrolled) {
    const again = await c.countDocuments({ lead_id: lead._id, mode: claimed.mode, status: 'paid', _id: { $ne: claimed._id } }, { limit: 1 });
    const note = `${claimed.mode === 'test' ? 'TEST payment: ' : ''}Paid ${inr(claimed.paid_amount)} online (${claimed.payment_id})`;
    // Same path as the admin's "Enrolled": student.enrolled webhook (LMS), team email, welcome email
    const r = await updateLead(lead._id, { status: 'enrolled' }, { label: 'Online payment', via: 'payment', payment }, { appendNote: (lead.notes || '').includes(claimed.payment_id) ? '' : note });
    if (again) notifyPayment('twice', payment, claimed.customer);
    else if (!r.changes.status) notifyPayment('paid', payment, claimed.customer);   // was Enrolled already: no "enrolled" email went out
    await step('enrolled');
  }
  await c.updateOne({ _id: doc._id }, { $set: { fulfilled_at: new Date() }, $unset: { fulfil_lock: '' } });
}

/* ---------------- Our own check of unfinished orders ---------------- */
export async function reconcilePayments({ limit = 20, deadlineMs = 40e3 } = {}) {
  if (!razorpayConfig().enabled) return { checked: 0, paid: 0 };
  const c = await col();
  const { mode } = razorpayConfig();
  const stop = Date.now() + deadlineMs;
  const out = { checked: 0, paid: 0 };

  // Paid, but the server stopped before the student was enrolled
  const half = await c.find({ status: 'paid', fulfilled_at: { $exists: false }, updated_at: { $lt: minutes(-1) } }).limit(limit).toArray();
  for (const d of half) await fulfil(d).catch((e) => console.error(`[payments] enrolling for ${d.order_id} failed:`, e.message));

  while (out.checked < limit && Date.now() < stop) {
    // Claim it by moving the next check, so nothing is checked twice at once
    const doc = await c.findOneAndUpdate({ status: 'created', mode, next_check_at: { $lte: new Date() } }, { $inc: { checks: 1 }, $set: { next_check_at: minutes(5) } }, { sort: { next_check_at: 1 }, returnDocument: 'after' });
    if (!doc) break;
    out.checked++;
    let now;
    try { now = await syncOrder(doc); }
    catch (e) {
      console.warn(`[payments] could not check ${doc.order_id}:`, e.message);
      // Razorpay unreachable or refusing everything: doesn't count, try again later. A problem with this one order counts.
      const outage = !e.status || e.status === 401 || e.status === 429 || e.status >= 500;
      if (outage) { await c.updateOne({ _id: doc._id }, { $inc: { checks: -1 } }); break; }
      now = doc;
    }
    if (now.status === 'paid') out.paid++;
    if (now.status !== 'created') continue;
    const next = CHECK_AFTER_MIN[doc.checks];
    await c.updateOne({ _id: doc._id, status: 'created' }, next
      ? { $set: { next_check_at: new Date(Math.max(doc.created_at.getTime() + next * 60e3, Date.now() + 60e3)) } }
      : { $set: { status: 'expired', updated_at: new Date() }, $unset: { next_check_at: '' } });
  }
  return out;
}

/* ---------------- Shapes ---------------- */
const iso = (d) => (d instanceof Date ? d.toISOString() : null);
/** What webhooks (LMS, CRM) and emails get. Amounts are in paise, as in Razorpay. */
export const paymentPayload = (d) => ({
  id: String(d._id), provider: 'razorpay', mode: d.mode, status: d.status, plan: d.plan,
  order_id: d.order_id, payment_id: d.payment_id || null, method: d.method || '',
  amount: d.paid_amount ?? d.amount, currency: d.paid_currency || d.currency, amount_refunded: d.amount_refunded || 0, paid_at: iso(d.paid_at)
});
export const paymentToClient = (d) => ({
  ...paymentPayload(d), price: d.amount, fee: d.fee || 0, tax: d.tax || 0, lead_id: String(d.lead_id), customer: d.customer, attempts: d.attempts || 0,
  last_error: d.last_error || '', enrolled: !!d.fulfilled_at, created_at: iso(d.created_at), refunded_at: iso(d.refunded_at)
});

/** For the Enquiries list: each enquiry's payments, newest first. No fees or order details: logins with the "user" role see this too. */
export async function paymentsByLead() {
  const rows = await (await col()).find({}, { projection: { fulfil_lock: 0, done: 0, customer: 0 } }).sort({ created_at: -1 }).toArray();
  const map = new Map();
  for (const d of rows) {
    const { status, mode, payment_id, method, amount, currency, amount_refunded, paid_at } = paymentPayload(d);
    const key = String(d.lead_id);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push({ status, mode, payment_id, method, amount, currency, amount_refunded, paid_at, created_at: iso(d.created_at), last_error: d.last_error || '' });
  }
  return map;
}

/** Remembers a webhook delivery. True if this one was already handled. */
export async function webhookSeen(id) {
  return !!(id && await (await db()).collection('payment_events').findOne({ _id: id }, { projection: { _id: 1 } }));
}
export async function rememberWebhook(id, type, orderId) {
  await (await db()).collection('payment_events').updateOne({ _id: id || crypto.randomUUID() }, { $set: { type: text(type, 60), order_id: orderId || null, at: new Date() } }, { upsert: true });
}
