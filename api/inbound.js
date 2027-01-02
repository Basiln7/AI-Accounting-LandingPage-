// /api/inbound — other software (your sales CRM, a payment system, n8n/Make/Zapier) updates an
// enquiry here, e.g. marks the student Enrolled after they pay. The opposite direction of webhooks.
// Guide for the developers of the other side: docs/CRM-RECEIVER.md → "Updating enquiries from the CRM".
//
//   GET   check the API key (changes nothing)        → { ok, key: { name, scopes } }
//   POST  update one enquiry                         → { ok, applied, lead: { id, status }, changes, matched_by }
//
//   Authorization: Bearer aia_…            API key from Admin → Integrations → API keys (shown once)
//   Idempotency-Key: <unique per change>   recommended: a retry with the same key is answered from the
//                                          first result and never applied twice
//   body: { lead_id | phone | email, status?, note?, occurred_at? }
//
// Same effect as a click in the admin panel (api/_lib/lead-update.js): the lead.updated webhook, and on
// Enrolled the student.enrolled webhook (LMS), the team email and the student's welcome email.
// The change is not sent back to the destination linked to the key, so the two systems never loop.
import crypto from 'node:crypto';
import { send, readJson, db, HttpError, ObjectId, STATUSES, phoneE164, phoneKey, normEmail, EMAIL_RE, ipHash, logSafe } from './_lib/core.js';
import { authenticate, ApiError } from './_lib/api-keys.js';
import { updateLead } from './_lib/lead-update.js';

const SCOPE = 'leads:update';
const MAX_BODY = 8 * 1024;
const NOTE_MAX = 1000;
const FIELDS = ['type', 'lead_id', 'phone', 'email', 'status', 'note', 'occurred_at'];
// Words CRMs commonly use for the same stages
const ALIASES = { won: 'enrolled', closed_won: 'enrolled', paid: 'enrolled', lost: 'not_interested', closed_lost: 'not_interested', open: 'new' };
const IN_PROGRESS_MS = 60e3;   // a request still "processing" after this long crashed: let a retry take over

const bad = (message, code = 'invalid_request') => new ApiError(400, code, message);
const clean = (v, max) => String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);

/** Validates the body. Unknown fields are refused, so a typo ("stauts") isn't silently ignored. */
export function cleanInbound(body) {
  const unknown = Object.keys(body).filter((k) => !FIELDS.includes(k));
  if (unknown.length) throw bad(`Unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.slice(0, 5).map((k) => logSafe(k, 30)).join(', ')}. Allowed: ${FIELDS.join(', ')}.`);
  for (const k of FIELDS) {
    if (body[k] != null && typeof body[k] !== 'string') throw bad(`"${k}" must be text.`);
  }
  if (body.type != null && body.type !== 'lead.update') throw bad('"type" can only be "lead.update".');

  const out = {};
  if (body.lead_id) {
    if (!ObjectId.isValid(body.lead_id) || String(new ObjectId(body.lead_id)) !== body.lead_id) throw bad('"lead_id" is not a valid id. Use data.lead.id from the webhook.');
    out.lead_id = body.lead_id;
  }
  if (body.phone) {
    if (!phoneE164(body.phone)) throw bad('"phone" is not a valid phone number.');
    out.phone = phoneE164(body.phone);
  }
  if (body.email) {
    const e = normEmail(body.email);
    if (!EMAIL_RE.test(e) || e.length > 200) throw bad('"email" is not a valid email address.');
    out.email = e;
  }
  if (!out.lead_id && !out.phone && !out.email) throw bad('Say which enquiry to update: "lead_id" (best), "phone" or "email".');

  if (body.status != null && body.status !== '') {
    const s = String(body.status).trim().toLowerCase().replace(/[\s-]+/g, '_');
    const status = ALIASES[s] || s;
    if (!STATUSES.includes(status)) throw bad(`"status" must be one of: ${STATUSES.join(', ')} (or won / lost).`);
    out.status = status;
  }
  if (body.note != null) {
    const note = clean(body.note, NOTE_MAX).replace(/\s*[\r\n]+\s*/g, ' ');
    if (note) out.note = note;
  }
  if (body.occurred_at != null && body.occurred_at !== '') {
    const t = new Date(body.occurred_at);
    if (isNaN(t) || !/^\d{4}-\d{2}-\d{2}T/.test(body.occurred_at)) throw bad('"occurred_at" must be an ISO 8601 time, e.g. 2026-12-22T10:30:00Z.');
    if (t > new Date(Date.now() + 5 * 60e3)) throw bad('"occurred_at" is in the future. Check the clock of the calling system.');
    out.occurred_at = t.toISOString();
  }
  if (!out.status && !out.note) throw bad('Nothing to update: send "status", "note" or both.', 'nothing_to_update');
  return out;
}

/** Finds the enquiry: our id first, then the phone number (one enquiry per number), then email. */
export async function findLead(col, input) {
  if (input.lead_id) {
    const l = await col.findOne({ _id: new ObjectId(input.lead_id) }, { projection: { _id: 1, name: 1 } });
    if (l) return { lead: l, by: 'lead_id' };
  }
  if (input.phone) {
    const l = await col.findOne({ phone_key: phoneKey(input.phone) }, { projection: { _id: 1, name: 1 } });
    if (l) return { lead: l, by: 'phone' };
  }
  if (input.email) {
    const ls = await col.find({ email: input.email }, { projection: { _id: 1, name: 1 } }).limit(2).toArray();
    if (ls.length > 1) throw new ApiError(409, 'ambiguous', 'More than one enquiry has this email. Send "lead_id" or "phone" instead.');
    if (ls.length) return { lead: ls[0], by: 'email' };
  }
  throw new ApiError(404, 'lead_not_found', 'No enquiry matches this lead_id, phone or email.');
}

export const noteLine = (keyName, note) => {
  const when = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  return `[${when} · ${keyName}] ${note}`;
};

function reply(res, status, body, headers = {}) {
  send(res, status, body, headers);
}

export default async function inbound(req, res) {
  const started = Date.now();
  const d = await db().catch(() => null);
  if (!d) return reply(res, 503, { error: 'Service unavailable. Try again shortly.', code: 'unavailable' }, { 'Retry-After': '30' });
  const log = d.collection('inbound_log');
  let logId = null, key = null;

  try {
    if (req.method !== 'GET' && req.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Use POST to update an enquiry, or GET to check your API key.', { Allow: 'GET, POST' });
    // Server-to-server only: a key inside a web page would be public
    if (req.headers.origin) throw new ApiError(403, 'browser_not_allowed', 'Call this API from your server, never from a web browser: the API key would be visible to anyone.');

    key = await authenticate(req, SCOPE);
    if (req.method === 'GET') return reply(res, 200, { ok: true, key: { name: key.name, scopes: key.scopes } });

    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) throw new ApiError(415, 'unsupported_media_type', 'Send the body as JSON with "Content-Type: application/json".');
    let body;
    try { body = await readJson(req, MAX_BODY); }
    catch (e) { throw new ApiError(e.status === 413 ? 413 : 400, e.status === 413 ? 'too_large' : 'invalid_json', e.message); }
    const input = cleanInbound(body);

    const idem = req.headers['idempotency-key'];
    if (idem != null && !/^[\x21-\x7E]{1,255}$/.test(idem)) throw bad('"Idempotency-Key" must be 1–255 visible characters (a UUID is ideal).');
    const fp = crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');

    // Record the request first. With an Idempotency-Key, the unique index makes a retry find this record.
    const entry = {
      at: new Date(), key_id: key.key_id, key_name: key.name, ip_hash: ipHash(req), state: 'processing',
      request: { status: input.status || '', note: input.note ? input.note.slice(0, 200) : '', occurred_at: input.occurred_at || '', lookup: ['lead_id', 'phone', 'email'].filter((k) => input[k]) },
      ...(idem ? { idem, fp } : {})
    };
    try {
      logId = (await log.insertOne(entry)).insertedId;
    } catch (e) {
      if (e.code !== 11000) throw e;
      const prev = await log.findOne({ key_id: key.key_id, idem });
      if (prev.fp !== fp) throw new ApiError(422, 'idempotency_key_reused', 'This Idempotency-Key was already used for a different change. Use a new key for every change.');
      if (prev.state === 'done') {
        return reply(res, prev.http_status, { ...prev.response, request_id: String(prev._id) }, { 'Idempotent-Replayed': 'true', 'X-Request-Id': String(prev._id) });
      }
      if (prev.state === 'processing' && Date.now() - prev.at.getTime() < IN_PROGRESS_MS) {
        throw new ApiError(409, 'request_in_progress', 'The first request with this Idempotency-Key is still being processed. Retry in a few seconds.', { 'Retry-After': '2' });
      }
      // The earlier attempt crashed or failed on our side: take it over and try again
      const taken = await log.findOneAndUpdate({ _id: prev._id, state: prev.state, at: prev.at }, { $set: { ...entry, state: 'processing' } });
      if (!taken) throw new ApiError(409, 'request_in_progress', 'This request is being retried right now. Retry in a few seconds.', { 'Retry-After': '2' });
      logId = prev._id;
    }

    const col = d.collection('leads');
    const { lead: found, by } = await findLead(col, input);
    const actor = { label: 'API: ' + key.name, via: 'api', key_id: key.key_id, key_name: key.name, skipDestinationId: key.destination_id || null, opensLms: key.opens_lms === true };
    const { lead, changes, stale } = await updateLead(found._id, input.status ? { status: input.status } : {}, actor, {
      appendNote: input.note ? noteLine(key.name, input.note) : '',
      occurredAt: input.occurred_at ? new Date(input.occurred_at) : null
    });

    const applied = Object.keys(changes).length > 0;
    const response = {
      ok: true, applied,
      ...(applied ? {} : { reason: stale ? 'stale' : 'no_change' }),
      ...(stale ? { message: 'Not applied: the status was changed here after "occurred_at". The newer change wins.' } : {}),
      lead: { id: lead.id, status: lead.status },
      changes, matched_by: by
    };
    await log.updateOne({ _id: logId }, { $set: {
      state: 'done', http_status: 200, response, ms: Date.now() - started,
      lead_id: found._id, lead_name: found.name || '', matched_by: by, changes, result: applied ? 'applied' : stale ? 'stale' : 'no_change'
    } });
    return reply(res, 200, { ...response, request_id: String(logId) }, { 'X-Request-Id': String(logId) });
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    const code = e.code && typeof e.code === 'string' ? e.code : status === 404 ? 'lead_not_found' : status === 409 ? 'conflict' : status === 500 ? 'server_error' : 'error';
    const message = status === 500 ? 'Server error. Retry later.' : e.message;
    if (status === 500) console.error('[inbound]', e);
    const response = { error: message, code };
    const headers = { ...(e.headers || {}) };
    if (status === 500) headers['Retry-After'] = '30';
    try {
      if (logId) {
        // Errors the caller must fix are remembered (a retry gets the same answer); our own failures are not
        await log.updateOne({ _id: logId }, { $set: { state: status >= 500 ? 'failed' : 'done', http_status: status, response, result: code, ms: Date.now() - started } });
      } else if (status !== 405 && code !== 'rate_limited') {
        const r = await log.insertOne({ at: new Date(), key_id: key ? key.key_id : null, key_name: key ? key.name : '', ip_hash: ipHash(req), state: 'done', http_status: status, response, result: code, ms: Date.now() - started });
        logId = r.insertedId;
      }
    } catch (le) { console.error('[inbound] log:', logSafe(le.message)); }
    if (logId) headers['X-Request-Id'] = String(logId);
    return reply(res, status, { ...response, ...(logId ? { request_id: String(logId) } : {}) }, headers);
  }
}
