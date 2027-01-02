// AIA Link v1: connecting two apps with a webhook URL, a one-time code and an approval.
// The full protocol is in docs/AIA-LINK.md. This website plays both roles:
//
//   receiver  Admin → Integrations → "Receive data from an app" makes a link: a webhook URL
//             (/api/connect?id=lnk_…) and a one-time code. The other app sends connection.request
//             with the code; the admin approves or rejects it; after that its signed events arrive.
//             Stored in the "links" collection.
//   sender    Admin → Integrations → "Send data to an app" with a connection code: the destination
//             is stored with link.status = pending and stays off until the other app's admin
//             approves (we ask with connection.status). Stored on the "destinations" document.
import crypto from 'node:crypto';
import net from 'node:net';
import { db, HttpError, logSafe } from './core.js';
import { postWebhook, releaseHeld, cancelHeld, sign, encryptSecret, decryptSecret, newSecret, secretHint, USER_AGENT } from './events.js';

export const LINK_VERSION = 1;
export const CODE_RE = /^aial_[A-Za-z0-9_-]{32}$/;
export const LINK_ID_RE = /^lnk_[a-f0-9]{16}$/;
export const CODE_TTL_MS = 24 * 3600e3;        // an unused code works for 24 hours
export const PENDING_TTL_MS = 7 * 86400e3;     // a request nobody decides on expires after 7 days
export const MAX_BAD_CODES = 10;               // wrong codes before the link stops taking codes
export const MAX_LINKS = 20;
export const SITE_NAME = () => (process.env.SITE_NAME || '').trim().slice(0, 80) || 'The Ai Accounting';

/** What this website accepts from a connected app (as a receiver). test.ping is always allowed. */
export const ACCEPTS = {
  'lead.update': 'Change an enquiry’s status or add a note (e.g. "paid" from the sales CRM)'
};

const iso = (d) => (d instanceof Date ? d.toISOString() : d || null);
export const hashCode = (code) => crypto.createHash('sha256').update(String(code)).digest('hex');
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/* ================= Receiver ================= */

/** A new link: public id (part of the URL) and a one-time code (shown once, stored hashed). */
export function newInvite() {
  const code = 'aial_' + crypto.randomBytes(24).toString('base64url');
  return { id: 'lnk_' + crypto.randomBytes(8).toString('hex'), code, code_hash: hashCode(code), code_expires_at: new Date(Date.now() + CODE_TTL_MS) };
}
export const linkUrl = (origin, id) => `${origin}/api/connect?id=${id}`;

/** A pending request nobody decided on for 7 days becomes expired (checked whenever it is read). */
export function effectiveStatus(link) {
  if (link.status === 'pending' && link.requested_at && Date.now() - link.requested_at.getTime() > PENDING_TTL_MS) return 'expired';
  return link.status;
}

export const linkToClient = (x, origin, destNames = new Map()) => {
  const status = effectiveStatus(x);
  return {
    id: x._id, name: x.name, status, url: linkUrl(origin, x._id),
    code_expires_at: status === 'invited' ? iso(x.code_expires_at) : null,
    code_expired: status === 'invited' && x.code_expires_at < new Date(),
    locked: status === 'invited' && (x.bad_codes || 0) >= MAX_BAD_CODES,
    sender: x.sender || null, events: x.events || [], secret_hint: x.secret_hint || '',
    reply_destination_id: x.reply_destination_id ? String(x.reply_destination_id) : '',
    reply_destination: x.reply_destination_id ? destNames.get(String(x.reply_destination_id)) || '(deleted)' : '',
    opens_lms: x.opens_lms === true,
    created_at: iso(x.created_at), created_by: x.created_by || '',
    requested_at: iso(x.requested_at), decided_at: iso(x.decided_at), decided_by: x.decided_by || '',
    last_event_at: iso(x.last_event_at), event_count: x.event_count || 0
  };
};

/** Checks a connection.request body. Returns the cleaned request or throws a message for the other app's admin. */
export function cleanRequest(body) {
  const fail = (message, code = 'invalid_request', extra = {}) => Object.assign(new HttpError(400, message), { code, extra });
  if (body.version !== LINK_VERSION) throw fail(`"version" must be ${LINK_VERSION}.`);
  if (typeof body.code !== 'string' || !body.code) throw fail('"code" is missing: paste the connection code.');
  const s = body.sender;
  if (!s || typeof s !== 'object') throw fail('"sender" must be { name, site }.');
  const name = clean(s.name, 80);
  if (!name) throw fail('"sender.name" is missing.');
  let site = '';
  if (s.site != null && s.site !== '') {
    try {
      const u = new URL(String(s.site));
      if (!/^https?:$/.test(u.protocol)) throw new Error();
      site = u.origin;
    } catch (e) { throw fail('"sender.site" must be a web address, e.g. https://example.com.'); }
  }
  const events = Array.isArray(body.events) ? [...new Set(body.events)] : [];
  if (!events.length || events.length > 20 || events.some((e) => typeof e !== 'string' || !/^[a-z0-9_.-]{1,60}$/.test(e))) {
    throw fail('"events" must list the event types you will send, e.g. ["lead.update"].');
  }
  const unsupported = events.filter((e) => e !== 'test.ping' && !ACCEPTS[e]);
  if (unsupported.length) {
    throw fail(`This website can't receive: ${unsupported.join(', ')}. It can receive: ${Object.keys(ACCEPTS).join(', ')}.`, 'unsupported_events', { supported: Object.keys(ACCEPTS) });
  }
  const secret = typeof body.secret === 'string' ? body.secret : '';
  if (!/^whsec_[A-Za-z0-9+/]{22,88}={0,2}$/.test(secret) || Buffer.from(secret.slice(6), 'base64').length < 16) {
    throw fail('"secret" must be a whsec_… signing secret of at least 16 random bytes.');
  }
  return { code: body.code, sender: { name, site }, events, secret };
}

/** Standard Webhooks check of a signed message. True when the signature matches and is recent. */
export function verifySigned(secret, headers, rawBody, toleranceS = 300) {
  const id = headers['webhook-id'], ts = Number(headers['webhook-timestamp']);
  if (!id || !ts || Math.abs(Date.now() / 1000 - ts) > toleranceS) return false;
  const expected = Buffer.from(sign(secret, id, ts, rawBody).slice(3), 'base64');
  return String(headers['webhook-signature'] || '').split(' ').some((p) => {
    if (!p.startsWith('v1,')) return false;
    const given = Buffer.from(p.slice(3), 'base64');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}

/** Whether two web addresses belong to the same site (crm.example.com ~ api.crm.example.com ~ example.com). */
export function sameSite(a, b) {
  const base = (h) => {
    if (net.isIP(h.replace(/^\[|\]$/g, ''))) return h;
    const p = String(h).toLowerCase().replace(/^www\./, '').split('.');
    const n = p.length >= 3 && p[p.length - 1].length === 2 && p[p.length - 2].length <= 3 ? 3 : 2;   // co.in, co.uk
    return p.slice(-n).join('.');
  };
  try { return base(new URL(a).hostname) === base(new URL(b).hostname); } catch (e) { return false; }
}

/** The destination we send to on the same site as the sender, so its own changes aren't echoed back. */
export async function findReplyDestination(d, site) {
  if (!site) return null;
  const dests = await d.collection('destinations').find({}, { projection: { _id: 1, url: 1 } }).toArray();
  const m = dests.find((x) => sameSite(x.url, site));
  return m ? m._id : null;
}

/* ================= Sender ================= */

const NET = { ECONNREFUSED: 'connection refused', ENOTFOUND: 'server not found', EAI_AGAIN: 'temporary DNS problem', ECONNRESET: 'connection dropped', ETIMEDOUT: 'connection timed out', EPRIVATE: 'the URL points to a private or local address' };
const netMsg = (e) => (e && e.name === 'TimeoutError' ? 'no answer in time' : NET[(e && e.cause && e.cause.code) || (e && e.code)] || logSafe(e && e.message, 120) || 'network error');

/** One control message. Signed when a secret is given. Returns { status, json }. */
async function control(url, secret, body, timeoutMs = 6000) {
  const raw = JSON.stringify(body);
  const headers = { 'content-type': 'application/json', accept: 'application/json', 'user-agent': USER_AGENT };
  if (secret) {
    const id = 'msg_' + crypto.randomBytes(12).toString('hex');
    const ts = Math.floor(Date.now() / 1000);
    Object.assign(headers, { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': sign(secret, id, ts, raw) });
  }
  const r = await postWebhook(url, headers, raw, { maxRead: 4000, timeoutMs });
  let json = null;
  try { json = JSON.parse(r.text); } catch (e) { /* not JSON */ }
  return { status: r.status, json: json && typeof json === 'object' ? json : {} };
}

/**
 * Sends connection.request with the code. Returns { secret, status, receiver_name, message }
 * or throws HttpError(400) with the other app's explanation, ready to show to the admin.
 */
export async function requestLink({ url, code, events, site }) {
  const secret = newSecret();
  let r;
  try {
    r = await control(url, null, { type: 'connection.request', version: LINK_VERSION, code, sender: { name: SITE_NAME(), site }, events, secret }, 10000);
  } catch (e) { throw new HttpError(400, `Could not reach the app (${netMsg(e)}). Check the webhook URL.`); }
  const j = r.json;
  if (r.status === 200 || r.status === 202) {
    const status = j.status === 'active' ? 'active' : 'pending';
    return { secret, status, receiver_name: clean(j.receiver && j.receiver.name, 80), message: clean(j.message, 200) };
  }
  if (j.error) throw new HttpError(400, 'The app refused the connection: ' + clean(j.error, 300));
  throw new HttpError(400, r.status === 404
    ? 'Nothing is waiting at this URL. Copy the whole webhook URL again from the other app.'
    : `The app answered HTTP ${r.status}. If it gave you only a URL (Zapier, Make, n8n…), leave the connection code empty.`);
}

const linkSet = (fields) => Object.fromEntries(Object.entries(fields).map(([k, v]) => ['link.' + k, v]));

/** Asks the receiver for its decision and updates the destination. Only for link.status = pending. */
export async function checkLink(d, dest) {
  const now = new Date();
  const who = dest.link.receiver_name || 'the other app';
  let set = { checked_at: now };
  let enabled;
  if (now - dest.link.requested_at > PENDING_TTL_MS) {
    set = { ...set, status: 'expired', message: `No decision from ${who} in 7 days. Ask them for a new code and connect again.` };
  } else {
    try {
      const r = await control(dest.url, decryptSecret(dest.secret_enc), { type: 'connection.status', version: LINK_VERSION });
      const s = r.json.status;
      if (r.json.receiver && r.json.receiver.name) set.receiver_name = clean(r.json.receiver.name, 80);
      const name = set.receiver_name || who;
      if (r.status === 200 && s === 'active') { set = { ...set, status: 'active', approved_at: now, message: '' }; enabled = true; }
      else if (r.status === 200 && s === 'pending') set.message = '';
      else if (r.status === 200 && s === 'rejected') { set = { ...set, status: 'rejected', message: `The admin of ${name} rejected this connection.` }; enabled = false; }
      else if (r.status === 410 || (r.status === 200 && ['revoked', 'cancelled', 'expired'].includes(s))) { set = { ...set, status: s === 'expired' ? 'expired' : 'revoked', message: `${name} closed this connection.` }; enabled = false; }
      else if (r.status === 404) { set = { ...set, status: 'failed', message: `${name} no longer has this connection. Ask for a new code.` }; enabled = false; }
      else set.message = `Could not check (${r.json.error ? clean(r.json.error, 120) : 'HTTP ' + r.status}). Trying again in a minute.`;
    } catch (e) {
      set.message = /secret/i.test(String(e.message)) ? 'The signing secret can’t be read (was SESSION_SECRET changed?). Remove this and connect again.'
        : `Could not reach ${who} (${netMsg(e)}). Trying again in a minute.`;
    }
  }
  const $set = linkSet(set);
  if (enabled !== undefined) { $set.enabled = enabled; if (enabled) $set.consecutive_failures = 0; }
  await d.collection('destinations').updateOne({ _id: dest._id, 'link.status': 'pending' }, { $set });
  // Events that happened while waiting: send them now, or drop them if the answer was no
  if (set.status === 'active') await releaseHeld(d, dest._id);
  else if (set.status) await cancelHeld(d, dest._id, 'Not sent: ' + set.message);
  return set.status || 'pending';
}

/** Checks pending connections: those not checked for `minAgeMs`, or exactly `ids`. */
export async function checkPendingLinks({ minAgeMs = 60e3, limit = 5, ids } = {}) {
  const d = await db();
  const filter = { 'link.status': 'pending', ...(ids ? { _id: { $in: ids } } : { 'link.checked_at': { $lt: new Date(Date.now() - minAgeMs) } }) };
  const dests = await d.collection('destinations').find(filter).limit(limit).toArray();
  await Promise.all(dests.map((x) => checkLink(d, x).catch((e) => console.error('[link] check failed:', logSafe(e.message)))));
  return dests.length;
}

/** Tells the receiver we removed the connection. Best effort: the receiver answers 410 later anyway. */
export async function cancelLink(dest) {
  try { await control(dest.url, decryptSecret(dest.secret_enc), { type: 'connection.cancel', version: LINK_VERSION }, 4000); }
  catch (e) { /* the other side may be down; it is told by 410 handling or never needs it */ }
}

export { encryptSecret, secretHint };
