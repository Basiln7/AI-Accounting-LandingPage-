// /api/connect?id=lnk_… — the webhook URL this website hands out as a RECEIVER (AIA Link v1,
// docs/AIA-LINK.md). Another app posts here:
//
//   connection.request   { code, sender, events, secret }  not signed: the one-time code is the proof
//                        → 202 pending; the admin approves or rejects it in Admin → Integrations
//   connection.status    signed → { status: pending | active | rejected | revoked | cancelled | expired }
//   connection.cancel    signed → the other app removed the connection
//   lead.update          signed event, only once approved: { lead_id | phone | email, status?, note?, occurred_at? }
//   test.ping            signed event → 200
//
// Server-to-server only (requests from a web browser are refused). Same effect as the API-key route
// (api/inbound.js): the change runs through updateLead, so the LMS webhook and the emails still happen.
import crypto from 'node:crypto';
import { send, db, HttpError, ipHash, logSafe, query } from './_lib/core.js';
import { ApiError, limit } from './_lib/api-keys.js';
import { cleanInbound, findLead, noteLine } from './inbound.js';
import { updateLead } from './_lib/lead-update.js';
import { decryptSecret } from './_lib/events.js';
import {
  LINK_ID_RE, LINK_VERSION, MAX_BAD_CODES, SITE_NAME, hashCode, cleanRequest, effectiveStatus, verifySigned,
  encryptSecret, secretHint
} from './_lib/link.js';

const MAX_BODY = 16 * 1024;
const BAD_CODES_PER_IP = 20;          // wrong codes per IP per 15 minutes, across all links
const EVENTS_PER_MIN = 120;
const IN_PROGRESS_MS = 60e3;

async function readRaw(req) {
  if (typeof req.body === 'string') return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY) throw new ApiError(413, 'too_large', 'Request too large.');
  }
  return raw;
}

const same = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

async function onRequest(d, req, link, body, res) {
  const links = d.collection('links');
  const ipKey = 'linkbad:' + ipHash(req);
  const recent = await d.collection('api_hits').countDocuments({ key: ipKey, at: { $gt: new Date(Date.now() - 15 * 60e3) } });
  if (recent >= BAD_CODES_PER_IP) throw new ApiError(429, 'rate_limited', 'Too many wrong codes. Wait 15 minutes.', { 'Retry-After': '900' });

  let input;
  try { input = cleanRequest(body); }
  catch (e) { throw Object.assign(new ApiError(400, e.code || 'invalid_request', e.message), { extra: e.extra }); }

  if (!link.code_hash || (link.bad_codes || 0) >= MAX_BAD_CODES) {
    throw new ApiError(429, 'rate_limited', 'Too many wrong codes for this URL. Ask its admin for a new code.');
  }
  if (!same(hashCode(input.code), link.code_hash)) {
    await Promise.all([
      d.collection('api_hits').insertOne({ key: ipKey, at: new Date() }),
      links.updateOne({ _id: link._id }, { $inc: { bad_codes: 1 } })
    ]);
    throw new ApiError(401, 'invalid_code', 'Wrong connection code. Copy it again, or ask for a new one.');
  }
  if (link.status !== 'invited') throw new ApiError(401, 'code_used', 'This connection code was already used. Ask the admin of this website for a new one.');
  if (link.code_expires_at < new Date()) throw new ApiError(401, 'code_expired', 'This connection code is more than 24 hours old. Ask the admin of this website for a new one.');

  const now = new Date();
  const r = await links.updateOne({ _id: link._id, status: 'invited', code_hash: link.code_hash }, { $set: {
    status: 'pending', sender: input.sender, events: input.events,
    secret_enc: encryptSecret(input.secret), secret_hint: secretHint(input.secret),
    requested_at: now, ip_hash: ipHash(req)
  } });
  if (!r.modifiedCount) throw new ApiError(401, 'code_used', 'This connection code was already used. Ask the admin of this website for a new one.');
  console.log(`[connect] ${link._id}: request from ${logSafe(input.sender.name, 80)} (${logSafe(input.sender.site, 80)}) for ${input.events.join(',')}`);
  return send(res, 202, {
    status: 'pending', receiver: { name: SITE_NAME() },
    message: `Waiting for the admin of ${SITE_NAME()} to approve.`
  });
}

/** lead.update: the same checks and effects as POST /api/inbound. Answers like a webhook receiver. */
async function onLeadUpdate(d, link, eventId, event, started) {
  const log = d.collection('inbound_log');
  const seen = d.collection('link_events');
  const label = link.sender ? link.sender.name : link.name;
  const dupId = `${link._id}:${eventId}`;
  // Retries carry the same webhook-id: answer them from the first result, never apply twice
  try {
    await seen.insertOne({ _id: dupId, at: new Date(), state: 'processing' });
  } catch (e) {
    if (e.code !== 11000) throw e;
    const prev = await seen.findOne({ _id: dupId });
    if (prev && prev.state === 'done') return { status: prev.http_status, body: { ...prev.response, duplicate: true } };
    if (prev && Date.now() - prev.at.getTime() < IN_PROGRESS_MS) throw new ApiError(409, 'request_in_progress', 'This event is still being processed.', { 'Retry-After': '5' });
    await seen.updateOne({ _id: dupId }, { $set: { at: new Date(), state: 'processing' } });
  }

  const entry = { at: new Date(), key_id: link._id, key_name: label, via: 'link', state: 'processing', event_id: eventId };
  let status = 200, response;
  try {
    const data = event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : {};
    const input = cleanInbound(data);
    entry.request = { status: input.status || '', note: input.note ? input.note.slice(0, 200) : '', occurred_at: input.occurred_at || '', lookup: ['lead_id', 'phone', 'email'].filter((k) => input[k]) };
    const { lead: found, by } = await findLead(d.collection('leads'), input);
    const actor = { label: 'App: ' + label, via: 'api', key_id: link._id, key_name: label, skipDestinationId: link.reply_destination_id || null, opensLms: link.opens_lms === true };
    const { lead, changes, stale } = await updateLead(found._id, input.status ? { status: input.status } : {}, actor, {
      appendNote: input.note ? noteLine(label, input.note) : '',
      occurredAt: input.occurred_at ? new Date(input.occurred_at) : null
    });
    const applied = Object.keys(changes).length > 0;
    response = { ok: true, applied, ...(applied ? {} : { reason: stale ? 'stale' : 'no_change' }), lead: { id: lead.id, status: lead.status }, changes, matched_by: by };
    Object.assign(entry, { lead_id: found._id, lead_name: found.name || '', matched_by: by, changes, result: applied ? 'applied' : stale ? 'stale' : 'no_change' });
  } catch (e) {
    if (!(e instanceof HttpError)) { await seen.deleteOne({ _id: dupId }); throw e; }   // our failure: let a retry try again
    // Problems with the data itself: 422, so it shows as failed on the sender's side
    status = 422;
    response = { error: e.message, code: e.code || 'invalid_request' };
    entry.result = e.code || 'invalid_request';
  }
  await Promise.all([
    seen.updateOne({ _id: dupId }, { $set: { state: 'done', http_status: status, response } }),
    log.insertOne({ ...entry, state: 'done', http_status: status, response, ms: Date.now() - started }),
    d.collection('links').updateOne({ _id: link._id }, { $set: { last_event_at: new Date() }, $inc: { event_count: 1 } })
  ]);
  return { status, body: response };
}

export default async function connect(req, res) {
  const started = Date.now();
  try {
    if (req.method === 'GET' || req.method === 'HEAD') {
      return send(res, 200, { protocol: 'aia-link', version: LINK_VERSION, message: 'This is a connection URL. Paste it, with its connection code, into the other app’s “Send data to an app” box.' });
    }
    if (req.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Use POST.', { Allow: 'GET, POST' });
    if (req.headers.origin) throw new ApiError(403, 'browser_not_allowed', 'Connect from your server, never from a web browser.');
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) throw new ApiError(415, 'unsupported_media_type', 'Send JSON with "Content-Type: application/json".');

    const id = query(req).get('id') || '';
    if (!LINK_ID_RE.test(id)) throw new ApiError(404, 'not_found', 'Nothing is waiting at this URL. Copy the whole webhook URL again.');
    const raw = await readRaw(req);
    let body;
    try { body = JSON.parse(raw); if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error(); }
    catch (e) { throw new ApiError(400, 'invalid_json', 'The body is not valid JSON.'); }

    const d = await db();
    const link = await d.collection('links').findOne({ _id: id });
    if (!link) throw new ApiError(404, 'not_found', 'Nothing is waiting at this URL. It may have been deleted: ask for a new URL and code.');
    const type = typeof body.type === 'string' ? body.type : '';

    if (type === 'connection.request') return await onRequest(d, req, link, body, res);

    // Everything else must be signed with the secret the other app sent in its request
    let ok = false;
    if (link.secret_enc) {
      try { ok = verifySigned(decryptSecret(link.secret_enc), req.headers, raw); } catch (e) { console.error('[connect] secret unreadable:', logSafe(e.message)); }
    }
    if (!ok) throw new ApiError(401, 'bad_signature', 'Missing, wrong or old signature (webhook-id / webhook-timestamp / webhook-signature).');
    await limit(d, 'link:' + link._id, EVENTS_PER_MIN, 60e3, `Too many requests (${EVENTS_PER_MIN} a minute). Slow down.`);

    const status = effectiveStatus(link);
    if (status !== link.status) await d.collection('links').updateOne({ _id: link._id, status: link.status }, { $set: { status } });

    if (type === 'connection.status') return send(res, 200, { status, receiver: { name: SITE_NAME() } });
    if (type === 'connection.cancel') {
      if (['pending', 'active'].includes(status)) {
        await d.collection('links').updateOne({ _id: link._id }, { $set: { status: 'cancelled', decided_at: new Date(), decided_by: 'the other app' } });
      }
      return send(res, 200, { status: 'cancelled' });
    }
    if (type.startsWith('connection.')) throw new ApiError(400, 'invalid_request', `Unknown message "${logSafe(type, 40)}".`);

    if (status === 'pending') throw new ApiError(409, 'not_approved', 'Not approved yet. Wait for connection.status to say "active".');
    if (status !== 'active') throw new ApiError(410, 'gone', 'This connection is closed. Stop sending.');
    if (!(link.events || []).includes(type)) return send(res, 200, { ok: true, ignored: true, reason: 'event type not approved' });
    if (type === 'test.ping') {
      await d.collection('links').updateOne({ _id: link._id }, { $set: { last_event_at: new Date() }, $inc: { event_count: 1 } });
      return send(res, 200, { ok: true, result: 'pong' });
    }
    if (type === 'lead.update') {
      const out = await onLeadUpdate(d, link, String(req.headers['webhook-id']).slice(0, 100), body, started);
      return send(res, out.status, out.body);
    }
    return send(res, 200, { ok: true, ignored: true });
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error('[connect]', e);
    const body = status === 500 ? { error: 'Server error. Retry later.', code: 'server_error' } : { error: e.message, code: e.code || 'error', ...(e.extra || {}) };
    return send(res, status, body, { ...(e.headers || {}), ...(status === 500 ? { 'Retry-After': '30' } : {}) });
  }
}
