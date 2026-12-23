// AIA Link v1: a drop-in kit for connecting your apps (protocol: docs/AIA-LINK.md).
// No dependencies, Node 18+. Copy this file into any project. It works as a receiver, a sender, or both.
//
// RECEIVER: you hand out a webhook URL + a one-time code, and you approve who may send.
//   const { url, code } = await createInvite(store, { name: 'Landing page', baseUrl: 'https://crm.example.com/aia-link' });
//   // in your HTTP server, for POST /aia-link?id=…  (you need the RAW body for the signature)
//   const { status, body } = await handleIncoming(store, { id, headers: req.headers, rawBody, receiverName: 'Sales CRM',
//     accept: ['lead.created', 'student.enrolled'], onEvent: async (link, event) => { … } });
//   await approve(store, id);   // or reject(store, id) / disconnect(store, id)
//
// SENDER: you paste someone's URL + code, then wait for their approval.
//   const link = await requestConnection({ url, code, sender: { name: 'Sales CRM', site: 'https://crm.example.com' }, events: ['lead.update'] });
//   save(link)                                   // { url, secret, status: 'pending', receiver_name, requested_at }
//   await checkStatus(link); save(link)          // every minute until link.status is no longer 'pending'
//   if (link.status === 'active') await sendEvent(link, 'lead.update', { lead_id, status: 'enrolled' });
//
// `store` is yours: three async functions over a table/collection keyed by link id:
//   { get(id) → link | null, put(link), list() → links }
// Keep the secret encrypted at rest in a real database. In a database with conditional updates, make
// "use the code" (pending only if still invited) a single atomic update, so the code is used exactly once.
import crypto from 'node:crypto';

export const VERSION = 1;
const CODE_TTL_MS = 24 * 3600e3;
const PENDING_TTL_MS = 7 * 86400e3;
const MAX_BAD_CODES = 10;
const TOLERANCE_S = 300;
const TIMEOUT_MS = 8000;

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const sameText = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const now = () => new Date().toISOString();
const reply = (status, body) => ({ status, body });
const fail = (status, code, error, extra = {}) => reply(status, { error, code, ...extra });

/* ---------------- Signing (Standard Webhooks) ---------------- */
export const newSecret = () => 'whsec_' + crypto.randomBytes(24).toString('base64');
export function sign(secret, id, timestamp, body) {
  const key = Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64');
  return 'v1,' + crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
}
export function verify(secret, headers, rawBody) {
  const h = (k) => headers[k] || headers[k.toLowerCase()];
  const id = h('webhook-id'), ts = Number(h('webhook-timestamp'));
  if (!id || !ts || Math.abs(Date.now() / 1000 - ts) > TOLERANCE_S) return false;
  const expected = Buffer.from(sign(secret, id, ts, rawBody).slice(3), 'base64');
  return String(h('webhook-signature') || '').split(' ').some((p) => {
    if (!p.startsWith('v1,')) return false;
    const given = Buffer.from(p.slice(3), 'base64');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}

/* ================= Receiver ================= */

/** A new link and its one-time code. Show the code once; only its hash is stored. */
export async function createInvite(store, { name, baseUrl }) {
  const id = 'lnk_' + crypto.randomBytes(8).toString('hex');
  const code = 'aial_' + crypto.randomBytes(24).toString('base64url');
  const link = { id, name: clean(name, 60) || 'App', status: 'invited', code_hash: sha256(code), code_expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(), bad_codes: 0, created_at: now() };
  await store.put(link);
  const url = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}id=${id}`;
  return { link, url, code };
}

const statusOf = (link) => (link.status === 'pending' && Date.now() - Date.parse(link.requested_at) > PENDING_TTL_MS ? 'expired' : link.status);

async function decide(store, id, from, to) {
  const link = await store.get(id);
  if (!link || !from.includes(statusOf(link))) return null;
  link.status = to;
  link.decided_at = now();
  await store.put(link);
  return link;
}
export const approve = (store, id) => decide(store, id, ['pending'], 'active');
export const reject = (store, id) => decide(store, id, ['pending'], 'rejected');
export const disconnect = (store, id) => decide(store, id, ['pending', 'active'], 'revoked');
/** A fresh code for a link nobody used yet. */
export async function newCode(store, id) {
  const link = await store.get(id);
  if (!link || link.status !== 'invited') return null;
  const code = 'aial_' + crypto.randomBytes(24).toString('base64url');
  Object.assign(link, { code_hash: sha256(code), code_expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(), bad_codes: 0 });
  await store.put(link);
  return code;
}

/**
 * Handles one POST to your webhook URL. Returns { status, body } to send back as JSON.
 *   accept        event types you can take (test.ping is always fine)
 *   onEvent       async (link, event) → anything JSON; throw to answer 500 (the sender retries)
 *   isDuplicate   optional async (link, eventId) → true if already processed (retries reuse the id). Only look; don't record here
 *   markProcessed optional async (link, eventId), called after onEvent succeeded: record the id here, so
 *                 an event whose processing failed is processed again when it is retried
 */
export async function handleIncoming(store, { id, headers, rawBody, accept = [], receiverName = 'App', onEvent, isDuplicate, markProcessed }) {
  const link = id && /^lnk_[a-f0-9]{16}$/.test(id) ? await store.get(id) : null;
  if (!link) return fail(404, 'not_found', 'Nothing is waiting at this URL.');
  let body;
  try { body = JSON.parse(rawBody); if (!body || typeof body !== 'object') throw new Error(); } catch (e) { return fail(400, 'invalid_json', 'The body is not valid JSON.'); }
  const type = typeof body.type === 'string' ? body.type : '';

  if (type === 'connection.request') {
    if ((link.bad_codes || 0) >= MAX_BAD_CODES) return fail(429, 'rate_limited', 'Too many wrong codes for this URL. Ask its admin for a new code.');
    if (typeof body.code !== 'string' || !sameText(sha256(body.code), link.code_hash)) {
      link.bad_codes = (link.bad_codes || 0) + 1;
      await store.put(link);
      return fail(401, 'invalid_code', 'Wrong connection code.');
    }
    if (link.status !== 'invited') return fail(401, 'code_used', 'This code was already used. Ask for a new one.');
    if (Date.parse(link.code_expires_at) < Date.now()) return fail(401, 'code_expired', 'This code is more than 24 hours old. Ask for a new one.');
    const events = Array.isArray(body.events) ? [...new Set(body.events)].filter((e) => typeof e === 'string').slice(0, 20) : [];
    const unsupported = events.filter((e) => e !== 'test.ping' && !accept.includes(e));
    if (!events.length) return fail(400, 'invalid_request', '"events" must list what you will send.');
    if (unsupported.length) return fail(400, 'unsupported_events', `Can't receive: ${unsupported.join(', ')}.`, { supported: accept });
    const secret = typeof body.secret === 'string' && /^whsec_[A-Za-z0-9+/=]{24,}$/.test(body.secret) ? body.secret : '';
    if (!secret) return fail(400, 'invalid_request', '"secret" must be a whsec_… secret.');
    let site = '';
    try { site = body.sender && body.sender.site ? new URL(body.sender.site).origin : ''; } catch (e) { /* leave empty */ }
    Object.assign(link, {
      status: 'pending', sender: { name: clean(body.sender && body.sender.name, 80) || 'Unnamed app', site },
      events, secret, requested_at: now()
    });
    await store.put(link);
    return reply(202, { status: 'pending', receiver: { name: receiverName }, message: `Waiting for the admin of ${receiverName} to approve.` });
  }

  if (!link.secret || !verify(link.secret, headers, rawBody)) return fail(401, 'bad_signature', 'Missing, wrong or old signature.');
  const status = statusOf(link);
  if (type === 'connection.status') return reply(200, { status, receiver: { name: receiverName } });
  if (type === 'connection.cancel') {
    if (['pending', 'active'].includes(status)) { link.status = 'cancelled'; link.decided_at = now(); await store.put(link); }
    return reply(200, { status: 'cancelled' });
  }
  if (status === 'pending') return fail(409, 'not_approved', 'Not approved yet.');
  if (status !== 'active') return fail(410, 'gone', 'This connection is closed. Stop sending.');
  if (!link.events.includes(type)) return reply(200, { ok: true, ignored: true });
  if (type === 'test.ping') return reply(200, { ok: true, result: 'pong' });
  const eventId = headers['webhook-id'];
  if (isDuplicate && await isDuplicate(link, eventId)) return reply(200, { ok: true, duplicate: true });
  try {
    const result = onEvent ? await onEvent(link, body) : null;
    if (markProcessed) await markProcessed(link, eventId);
    return reply(200, { ok: true, result: result ?? null });
  } catch (e) {
    console.error('[aia-link] event failed:', e);
    return fail(500, 'temporary_failure', 'Try again later.');
  }
}

/* ================= Sender ================= */

function checkUrl(url) {
  const u = new URL(url);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) throw new Error('The webhook URL must start with https://');
  return u;
}

async function post(url, body, secret, id) {
  const raw = JSON.stringify(body);
  const headers = { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'AIA-Link/1' };
  if (secret) {
    const msgId = id || 'msg_' + crypto.randomBytes(12).toString('hex');
    const ts = Math.floor(Date.now() / 1000);
    Object.assign(headers, { 'webhook-id': msgId, 'webhook-timestamp': String(ts), 'webhook-signature': sign(secret, msgId, ts, raw) });
  }
  const res = await fetch(checkUrl(url), { method: 'POST', headers, body: raw, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  let json = {};
  try { json = JSON.parse((await res.text()).slice(0, 8000)) || {}; } catch (e) { /* not JSON */ }
  return { status: res.status, body: json };
}

/** Sends connection.request. Returns the link to save, or throws an Error whose message is for your admin. */
export async function requestConnection({ url, code, sender, events }) {
  const secret = newSecret();
  const r = await post(url, { type: 'connection.request', version: VERSION, code: String(code).trim(), sender, events, secret });
  if (r.status !== 200 && r.status !== 202) throw new Error(r.body.error || `The other app answered HTTP ${r.status}.`);
  return { url, secret, events, status: r.body.status === 'active' ? 'active' : 'pending', receiver_name: clean(r.body.receiver && r.body.receiver.name, 80), requested_at: now() };
}

/** Asks for the decision; updates and returns link.status ('pending', 'active', 'rejected', 'revoked', 'expired', 'failed'). */
export async function checkStatus(link) {
  if (link.status !== 'pending') return link.status;
  if (Date.now() - Date.parse(link.requested_at) > PENDING_TTL_MS) return (link.status = 'expired');
  try {
    const r = await post(link.url, { type: 'connection.status', version: VERSION }, link.secret);
    const s = r.body.status;
    if (r.status === 200 && ['active', 'pending', 'rejected', 'expired'].includes(s)) link.status = s;
    else if (r.status === 410 || (r.status === 200 && ['revoked', 'cancelled'].includes(s))) link.status = 'revoked';
    else if (r.status === 404) link.status = 'failed';
    link.checked_at = now();
  } catch (e) { link.last_error = e.message; }   // network trouble: still pending, ask again later
  return link.status;
}

/**
 * Sends one event. Returns { status, body }. Retry 5xx and network errors with backoff, using the SAME
 * eventId, so the receiver can drop duplicates. A 410 means the connection was closed: set link.status
 * to 'revoked' and stop.
 */
export async function sendEvent(link, type, data, eventId = 'evt_' + crypto.randomBytes(12).toString('hex')) {
  if (link.status !== 'active') throw new Error('Not approved yet: call checkStatus() until it is active.');
  const r = await post(link.url, { id: eventId, type, version: VERSION, timestamp: now(), data }, link.secret, eventId);
  if (r.status === 410) link.status = 'revoked';
  return r;
}

/** Tells the receiver you removed the connection (best effort). */
export async function cancel(link) {
  try { await post(link.url, { type: 'connection.cancel', version: VERSION }, link.secret); } catch (e) { /* ignore */ }
  link.status = 'cancelled';
}
