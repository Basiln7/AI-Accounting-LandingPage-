// Course access in the LMS: whoever buys the course gets an account there and the course opened, by itself.
// Guide: docs/LMS-CONNECTION.md
//
// The LMS already has an address for this, its "enrolment webhook": POST /api/v1/enrollments/sync, signed with a
// key both sides know. It creates the student (or finds them by email), opens the course, and emails a new
// student a link to choose their own password. We never see or send a password.
//
//   paid online                         → GRANT for the person who paid            (payments.js)
//   marked Enrolled by the team / a CRM → GRANT for the enquiry's email            (lead-update.js)
//                                         not when that CRM opens the accounts itself (its card in Integrations)
//   fully refunded                      → REVOKE, unless they still have another paid or hand-given access
//
// Each of these is one document in "lms_access", sent in the background and tried again for about two days, so
// nothing is lost while the LMS is down. The message is stored exactly as first built: the LMS applies an
// event_id once, and refuses the same event_id with different content.
//
// Settings (environment only):
//   LMS_URL          the students' site, e.g. https://lms.example.com
//   LMS_WEBHOOK_KEY  one "keyid:secret" entry, the same as in the LMS's ENROLLMENT_WEBHOOK_KEYS
//   LMS_COURSE_CODE  the product id added to the course in the LMS console
import crypto from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import { db, normEmail, EMAIL_RE, HttpError } from './core.js';
import { assertSafeUrl, postWebhook, phoneE164, USER_AGENT } from './events.js';
import { PRODUCT } from './razorpay.js';

const env = (k) => (process.env[k] || '').trim();
const isProd = () => process.env.NODE_ENV === 'production' || !!process.env.VERCEL;
const SYNC_PATH = '/api/v1/enrollments/sync', LINK_PATH = '/api/v1/enrollments/activation-link';
const ID_RE = /^[A-Za-z0-9_.:@/-]{1,191}$/;           // what the LMS accepts as an identifier
const PHONE_RE = /^\+?[0-9 ()-]{6,24}$/;
export const ACCESS_YEARS = 2;                        // the page, the terms and the emails say the same
const RETRY_MINUTES = [1, 5, 30, 120, 360, 720, 1440];
const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;
const LOCK_MS = 60e3;

/* ---------------- Settings ---------------- */
function readKey() {
  const first = env('LMS_WEBHOOK_KEY').replace(/^["']|["']$/g, '').split(',')[0].trim();   // several keys: the first
  const i = first.indexOf(':');
  return i > 0 ? { keyId: first.slice(0, i), secret: first.slice(i + 1) } : { keyId: '', secret: '' };
}
function readUrl() {
  try { return new URL(env('LMS_URL')); } catch { return null; }
}
/** Why the connection is off although something is filled in ('' = fine, or not set up at all). */
export function lmsProblem() {
  const names = ['LMS_URL', 'LMS_WEBHOOK_KEY', 'LMS_COURSE_CODE'];
  const missing = names.filter((k) => !env(k));
  if (missing.length === names.length) return '';
  if (missing.length) return `LMS is OFF: ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} missing.`;
  const u = readUrl();
  if (!u || !/^https?:$/.test(u.protocol) || (isProd() && u.protocol !== 'https:')) return 'LMS is OFF: LMS_URL must be a full address such as https://lms.example.com.';
  const { keyId, secret } = readKey();
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(keyId) || secret.length < 16) return 'LMS is OFF: LMS_WEBHOOK_KEY must be one keyid:secret entry, exactly as in the LMS settings.';
  if (!ID_RE.test(env('LMS_COURSE_CODE'))) return 'LMS is OFF: LMS_COURSE_CODE may only have letters, digits and _ . : @ / -';
  return '';
}
export function lmsConfig() {
  const set = !!(env('LMS_URL') && env('LMS_WEBHOOK_KEY') && env('LMS_COURSE_CODE')) && !lmsProblem();
  const u = set ? readUrl() : null;
  return { enabled: set, site: u ? u.origin : '', endpoint: u ? u.origin + SYNC_PATH : '', linkEndpoint: u ? u.origin + LINK_PATH : '', course: env('LMS_COURSE_CODE'), ...(set ? readKey() : { keyId: '', secret: '' }) };
}
/** Is this the course that the LMS opens? Old enquiries for other plans are left to the team. */
export const lmsPlan = (plan) => !plan || plan === PRODUCT.plan;

const col = async () => (await db()).collection('lms_access');
const hash = (s, n) => crypto.createHash('sha256').update(s).digest('hex').slice(0, n);
const emailOf = (v) => normEmail(v).toLowerCase();
const studentId = (email) => 'aia_' + hash(email, 32);   // our customer number in the LMS

/* ---------------- Queue ---------------- */
async function add(doc) {
  const now = new Date();
  const row = { ...doc, status: 'pending', attempts: 0, next_at: now, occurred_at: now, created_at: now };
  try { row._id = (await (await col()).insertOne(row)).insertedId; }
  catch (e) { if (e.code === 11000) return null; throw e; }   // asked for already
  kick([row._id]);
  return row;
}
const customer = ({ name, email, phone }) => ({ name: String(name || ''), email: emailOf(email), phone: String(phone || '') });

/** A paid order: open the course for the person who paid. Safe to call again. Throws if it could not be saved. */
export async function grantForPayment(pay, leadId) {
  if (!lmsConfig().enabled || !lmsPlan(pay.plan)) return;
  // A test card on the live site must never open the real course
  if (pay.mode === 'test' && isProd()) return;
  await add({ key: `pay:${pay._id}:GRANT`, action: 'GRANT', reason: 'PURCHASE', lead_id: leadId, payment: pay._id, order_id: pay.order_id, customer: customer(pay.customer), by: 'Online payment' });
}

/** What we know about one student's access: the newest request for this email. */
const latest = async (email) => (await col()).findOne({ 'customer.email': email, status: { $ne: 'cancelled' } }, { sort: { created_at: -1, _id: -1 } });

/**
 * The team marked someone Enrolled, or pressed "Give access". Nothing new is made when this email has access
 * already (it would move the end date) or a request that can be tried again.
 */
export async function grantForLead(lead, by) {
  if (!lmsConfig().enabled) return null;
  const email = emailOf(lead.email);
  const c = await col();
  const last = email ? await latest(email) : await c.findOne({ lead_id: lead._id, 'customer.email': '' });
  if (last && last.action === 'GRANT' && !(last.status === 'done' && last.expires_at <= new Date())) {
    // Same request again: at once, with one more try even if the automatic ones are used up. One that was never tried
    // is on its way already: touching its time here could make the sender skip it.
    const again = await c.updateOne({ _id: last._id, $or: [{ status: 'failed' }, { status: 'pending', attempts: { $gt: 0 } }] },
      [{ $set: { status: 'pending', next_at: new Date(), attempts: { $min: ['$attempts', MAX_ATTEMPTS - 1] } } }]);
    if (again.modifiedCount) kick([last._id]);
    return last;
  }
  // Named after the request before it: two clicks at the same moment see the same one, so the unique key lets one through
  const key = `lead:${email || lead._id}:${last ? last._id : 'first'}`;
  return (await add({ key, action: 'GRANT', reason: 'MANUAL', lead_id: lead._id, payment: null, order_id: null, customer: customer(lead), by })) || c.findOne({ key });
}

/** A full refund. Returns true when the course will be closed. Safe to call again. */
export async function revokeForPayment(pay) {
  const c = await col();
  const grant = await c.findOne({ key: `pay:${pay._id}:GRANT` });
  if (!grant) return false;                                   // never opened from here
  if (await c.findOne({ key: `pay:${pay._id}:REVOKE` }, { projection: { _id: 1 } })) return true;
  const email = grant.customer.email;
  // Paid twice and got one back, or the team gave access by hand as well: they keep the course
  const others = await c.find({ 'customer.email': email, action: 'GRANT', status: { $ne: 'cancelled' }, _id: { $ne: grant._id } }).toArray();
  const paidIds = others.map((g) => g.payment).filter(Boolean);
  const stillPaid = paidIds.length ? await (await db()).collection('payments').countDocuments({ _id: { $in: paidIds }, status: 'paid' }, { limit: 1 }) : 0;
  const lastRevoke = await c.findOne({ 'customer.email': email, action: 'REVOKE' }, { sort: { created_at: -1 } });
  if (stillPaid || others.some((g) => !g.payment && (!lastRevoke || g.created_at > lastRevoke.created_at))) return false;
  // Not sent yet: just don't send it. Once tried, the LMS may have it even if no answer reached us.
  const stopped = await c.updateOne({ _id: grant._id, status: { $in: ['pending', 'failed'] }, attempts: 0 }, { $set: { status: 'cancelled', last_error: 'Refunded before it was sent.' } });
  if (stopped.modifiedCount) return true;
  await c.updateOne({ _id: grant._id, status: { $in: ['pending', 'failed'] } }, { $set: { status: 'cancelled', last_error: 'Refunded.' } });
  await add({ key: `pay:${pay._id}:REVOKE`, action: 'REVOKE', reason: 'REFUND', lead_id: grant.lead_id, payment: pay._id, order_id: pay.order_id, customer: grant.customer, by: 'Refund' });
  return true;
}

function kick(ids) {
  const work = deliverLms({ only: ids, limit: ids.length }).catch((e) => console.error('[lms] sending failed:', e.message));
  try { waitUntil(work); } catch { /* outside Vercel the promise simply runs on */ }
}

/* ---------------- Send ---------------- */
/** The LMS refuses unknown or badly formed fields, so optional ones that don't fit are left out. */
function buildPayload(row, course) {
  const { name, email, phone } = row.customer;
  const from = row.occurred_at;
  const expires = new Date(from); expires.setUTCFullYear(expires.getUTCFullYear() + ACCESS_YEARS);
  const p = String(phoneE164(phone) || '').trim(), digits = p.replace(/\D/g, '').length;
  const fullName = name.replace(/[\p{C}]+/gu, ' ').trim().slice(0, 200);
  return {
    event_id: `aia_${row._id}_${hash(course, 8)}`,             // another course code is another message
    occurred_at: from.toISOString(),
    // The customer number comes from the email: two people sharing a phone number get an account each
    student: { external_id: studentId(email), email, ...(fullName ? { full_name: fullName } : {}), ...(PHONE_RE.test(p) && digits >= 7 && digits <= 15 ? { phone: p } : {}) },
    enrollments: [{
      action: row.action, course_id: course, reason: row.reason,
      ...(row.action === 'GRANT' ? { expires_at: expires.toISOString() } : {}), ...(row.order_id ? { order_id: row.order_id } : {})
    }]
  };
}
async function post(cfg, body, endpoint = cfg.endpoint) {
  await assertSafeUrl(endpoint);
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = crypto.createHmac('sha256', cfg.secret).update(`${ts}.${body}`).digest('hex');
  const r = await postWebhook(endpoint, {
    'content-type': 'application/json', 'user-agent': USER_AGENT, 'x-lms-key-id': cfg.keyId, 'x-lms-timestamp': ts, 'x-lms-signature': 'v1=' + signature
  }, body, { maxRead: 20000, timeoutMs: 12000 });
  let data = null; try { data = JSON.parse(r.text); } catch { /* not JSON */ }
  return { status: r.status, data };
}

/** What an answer means. ask: a setting is wrong, so tell the team at once. stop: trying again can't help. */
function judge(r, row) {
  const code = r.data && (r.data.code || r.data.error);
  if (r.status >= 200 && r.status < 300) {
    const e = r.data && Array.isArray(r.data.enrollments) ? r.data.enrollments[0] : null;
    if (!e) return { error: 'The LMS gave an unexpected answer. Check LMS_URL.', ask: true };
    if (row.action === 'GRANT' && e.status !== 'ACTIVE') return { error: `The LMS did not open the course (${String(e.status || e.outcome).slice(0, 40)}): it has a newer change for this student. Check them in the LMS.`, stop: true };
    return {};
  }
  if (r.status === 401) return { error: 'The LMS refused the key. LMS_WEBHOOK_KEY must be the same as in the LMS, and both clocks right.', ask: true };
  if (r.status === 404) return { error: 'The LMS address was not found. Check LMS_URL.', ask: true };
  if (code === 'UNKNOWN_COURSE') return { error: `No course in the LMS has the product id "${lmsConfig().course}". Add it to the course in the LMS console.`, ask: true };
  if (code === 'PRIVILEGED_ACCOUNT_LINK_REFUSED') return { error: 'This email belongs to a staff account in the LMS. Use another email for the student.', stop: true };
  if (code === 'EMAIL_LINKED_TO_ANOTHER_CUSTOMER' || code === 'IDENTITY_CONFLICT') return { error: 'The LMS could not match this student safely. Give them the course in the LMS console.', stop: true };
  if ([400, 409, 413, 415].includes(r.status)) return { error: `The LMS refused the message (HTTP ${r.status}).`, stop: true };
  return { error: `The LMS answered HTTP ${r.status}.` };
}

async function attempt(c, row, cfg) {
  const attempts = (row.attempts || 0) + 1;
  let out, data = null, status = 0, payload = row.payload;
  if (!EMAIL_RE.test(row.customer.email)) out = { error: 'No valid email address: the LMS needs one for the login.', stop: true };
  else {
    if (!payload || payload.enrollments[0].course_id !== cfg.course) {
      payload = buildPayload(row, cfg.course);
      await c.updateOne({ _id: row._id }, { $set: { payload, attempts } });   // saved before it leaves
    }
    try {
      const r = await post(cfg, JSON.stringify(payload));
      status = r.status; data = r.data; out = judge(r, row);
    } catch (e) {
      out = { error: e instanceof HttpError ? e.message : e.name === 'TimeoutError' ? 'The LMS did not answer in time.' : `Could not reach the LMS (${e.code || 'network error'}).` };
    }
  }
  const set = { attempts, last_attempt_at: new Date(), last_status: status, last_error: out.error || '' };
  let result = 'done';
  if (!out.error) {
    Object.assign(set, { status: 'done', done_at: new Date(), student_created: !!(data.student && data.student.created) });
    if (row.action === 'GRANT') set.expires_at = new Date(payload.enrollments[0].expires_at);
  } else if (out.stop || attempts >= MAX_ATTEMPTS) { set.status = 'failed'; result = 'failed'; }
  else {
    Object.assign(set, { status: 'pending', next_at: new Date(Date.now() + RETRY_MINUTES[attempts - 1] * 60e3) });
    result = 'retrying';
  }
  // Tell the team once: someone may have paid and is waiting. A short outage heals by itself, so not for the first tries.
  const alert = out.error && !row.alerted && (out.ask || set.status === 'failed' || attempts >= 3);
  if (alert) set.alerted = true;
  // Only if it is still ours: a refund may have cancelled it meanwhile
  await c.updateOne({ _id: row._id, status: 'sending' }, { $set: set, $unset: { locked_until: '' } });
  if (out.error) console.error(`[lms] ${row.action} ${row._id}: ${out.error}`);
  if (alert) {
    const { notifyLms } = await import('./mail.js');
    notifyLms({ action: row.action, customer: row.customer, error: out.error, again: set.status === 'pending' });
  }
  return result;
}

/** Sends what is due, oldest first. */
export async function deliverLms({ only, limit = 25, deadlineMs = 25000 } = {}) {
  const out = { processed: 0, done: 0, failed: 0, retrying: 0 };
  const cfg = lmsConfig();
  if (!cfg.enabled) return out;
  const c = await col();
  const stop = Date.now() + deadlineMs;
  await c.updateMany({ status: 'sending', locked_until: { $lt: new Date() } }, { $set: { status: 'pending' }, $unset: { locked_until: '' } });
  while (out.processed < limit && Date.now() < stop) {
    const now = new Date();
    const row = await c.findOneAndUpdate({ status: 'pending', next_at: { $lte: now }, ...(only ? { _id: { $in: only } } : {}) },
      { $set: { status: 'sending', locked_until: new Date(now.getTime() + LOCK_MS) } }, { sort: { occurred_at: 1 }, returnDocument: 'after' });
    if (!row) break;
    out.processed++;
    out[await attempt(c, row, cfg)]++;
  }
  return out;
}

/**
 * Is the address and the key right? Sends a signed but empty message: the LMS checks the signature first, then
 * refuses the empty message (400) without saving anything. The course code only shows with a real student.
 */
export async function testLms() {
  const cfg = lmsConfig();
  if (!cfg.enabled) throw new HttpError(400, lmsProblem() || 'The LMS is not connected yet: see docs/LMS-CONNECTION.md.');
  let r;
  try { r = await post(cfg, '{}'); }
  catch (e) { return { ok: false, message: e instanceof HttpError ? e.message : 'Could not reach the LMS. Is it running?' }; }
  if (r.status === 400) return { ok: true, message: 'The LMS answered and the key is right.' };
  return { ok: false, message: judge(r, { action: 'TEST' }).error || 'The LMS gave an unexpected answer. Check LMS_URL.' };
}

/* ---------------- Straight into the LMS, without waiting for its email ---------------- */
/**
 * Where this student gets in: { status: 'link', url } to choose a password (once, for an account that never had one),
 * or { status: 'active', url } with only the sign-in page. The LMS decides: an account in use is never opened from here.
 * Null when the LMS can't say now. Whoever holds the link opens the account: give it only to the person who paid
 * (payments.js) or to the team (api/lms.js).
 */
export async function entryLink(email, minutes) {
  const cfg = lmsConfig();
  if (!cfg.enabled) return null;
  let r;
  try { r = await post(cfg, JSON.stringify({ external_id: studentId(emailOf(email)), expires_in_minutes: minutes }), cfg.linkEndpoint); }
  catch (e) { console.error('[lms] entry link:', e.message); return null; }
  const d = r.data;
  if (r.status !== 200 || !d || !['link', 'active'].includes(d.status) || !/^https?:\/\//.test(String(d.url))) {
    console.error(`[lms] entry link: the LMS answered HTTP ${r.status}.`);   // 404 also means an LMS without this feature
    return null;
  }
  return { status: d.status, url: d.url };
}
/** For the person who paid this order: their course must be open now (not refunded since). */
export async function entryForPayment(pay) {
  const access = pay.status === 'paid' ? await accessForPayment(pay) : null;
  return access && access.state === 'ready' ? entryLink(pay.customer.email, 60) : null;
}
/** For the team to send on WhatsApp: works for 3 days. */
export async function entryForLead(lead) {
  const email = emailOf(lead.email);
  const last = email ? await latest(email) : null;
  if (!last || last.action !== 'GRANT' || last.status !== 'done') throw new HttpError(409, 'Give them access to the course first.');
  const link = await entryLink(email, 72 * 60);
  if (!link) throw new HttpError(502, 'The LMS did not give a link. Try again in a minute.');
  return link;
}

/* ---------------- For the "You're enrolled" screen ---------------- */
/**
 * What someone who has just paid needs to get into the LMS (null: nothing to say, the team sends the login).
 *   state    waiting (being opened now) | ready | help (not opened at the first try: it is tried again, or the team was told)
 *   account  new (the LMS has emailed a link to choose a password) | existing (signs in as before)
 * Only ever for a paid order. No email address and no reason: the order number is all the page has shown.
 */
export async function accessForPayment(pay) {
  const cfg = lmsConfig();
  if (!cfg.enabled || !lmsPlan(pay.plan) || (pay.mode === 'test' && isProd())) return null;
  const r = await (await col()).findOne({ key: `pay:${pay._id}:GRANT` }, { projection: { status: 1, attempts: 1, student_created: 1 } });
  if (!r) return pay.fulfilled_at ? null : { state: 'waiting', site: cfg.site };   // paid before the LMS was connected, or not saved yet
  if (r.status === 'done') return { state: 'ready', site: cfg.site, account: r.student_created ? 'new' : 'existing' };
  return { state: r.status === 'failed' || r.status === 'cancelled' || r.attempts > 0 && r.status === 'pending' ? 'help' : 'waiting', site: cfg.site };
}

/* ---------------- For the admin panel ---------------- */
const iso = (d) => (d instanceof Date ? d.toISOString() : null);
/** state: waiting | done | failed | closed (refunded). */
export const accessToClient = (r) => r && ({
  state: r.status === 'failed' ? 'failed' : r.status !== 'done' ? 'waiting' : r.action === 'REVOKE' ? 'closed' : 'done',
  action: r.action, email: r.customer.email, error: r.last_error || '', attempts: r.attempts || 0,
  at: iso(r.done_at) || iso(r.created_at), expires_at: iso(r.expires_at), new_account: r.student_created === true
});
/** Newest request of each enquiry. */
export async function accessByLead() {
  const rows = await (await col()).find({ status: { $ne: 'cancelled' } }, { projection: { payload: 0 } }).sort({ created_at: 1, _id: 1 }).toArray();
  return new Map(rows.map((r) => [String(r.lead_id), accessToClient(r)]));
}
export async function lmsOverview() {
  const c = await col();
  const cfg = lmsConfig();
  const [waiting, failed, done, last] = await Promise.all([
    c.countDocuments({ status: { $in: ['pending', 'sending'] } }), c.countDocuments({ status: 'failed' }),
    c.countDocuments({ status: 'done', action: 'GRANT' }), c.findOne({ status: 'done' }, { sort: { done_at: -1 }, projection: { done_at: 1 } })
  ]);
  return { enabled: cfg.enabled, problem: lmsProblem(), site: cfg.site, course: cfg.enabled ? cfg.course : '', waiting, failed, given: done, last_at: last ? iso(last.done_at) : null };
}
