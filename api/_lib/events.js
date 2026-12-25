// Integration layer: domain events → outbox → signed webhooks.
//
// Something happens (an enquiry arrives, a student is marked enrolled) → emit() stores
// an event in the "events" collection and one "deliveries" job per destination that
// subscribed to it. Delivery happens right after the response (waitUntil), and failed
// jobs are retried with backoff by the cron endpoint (/api/dispatch), the admin panel,
// or the next event. Because the job lives in MongoDB, nothing is lost if a function
// times out or a destination is down.
//
// Requests follow the Standard Webhooks spec (https://www.standardwebhooks.com):
// headers webhook-id / webhook-timestamp / webhook-signature ("v1,<base64 HMAC-SHA256>"
// over "id.timestamp.body"), so receivers can use any Standard Webhooks library.
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { waitUntil } from '@vercel/functions';
import { db, config, HttpError, ObjectId, phoneE164 } from './core.js';
import { touchPayload } from './attribution.js';

export { phoneE164 };

/* ---------------- Event catalogue ---------------- */
export const EVENT_TYPES = {
  'lead.created': 'Someone sent the enquiry form',
  'lead.updated': 'An enquiry’s status or notes changed in the admin panel',
  'student.enrolled': 'An enquiry was marked Enrolled (create the LMS account)',
  'lead.deleted': 'An enquiry was deleted (remove it from the CRM)',
  'payment.succeeded': 'Someone paid online for the course',
  'payment.refunded': 'An online payment was refunded, fully or partly'
};
// "test.ping" is only sent by the admin panel's "Send test" button.

export const EVENT_VERSION = 1;
export const USER_AGENT = 'TheAiAccounting-Webhooks/1.0';
const RETRY_MINUTES = [1, 5, 30, 120, 360, 720, 1440]; // then give up: 8 attempts over ~1.9 days
export const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;
const TIMEOUT_MS = 8000;
const MAX_DESTINATIONS = 20;

/* ---------------- Payload helpers ---------------- */
const iso = (d) => (d instanceof Date ? d.toISOString() : d || null);

/** The lead as other systems see it: no internal fields, plus helpers an LMS/CRM usually needs. */
export function leadPayload(doc) {
  const name = String(doc.name || '').trim();
  const sp = name.lastIndexOf(' ');
  return {
    id: String(doc._id),
    name,
    first_name: sp > 0 ? name.slice(0, sp) : name,
    last_name: sp > 0 ? name.slice(sp + 1) : '',
    phone: doc.phone || '',
    phone_e164: phoneE164(doc.phone),
    email: doc.email || '',
    city: doc.city || '',
    profile: doc.profile || '',
    plan: doc.plan || '',
    language: doc.language || '',
    message: doc.message || '',
    source: doc.source || '',
    status: doc.status || 'new',
    notes: doc.notes || '',
    // De-duplication: how many times this person sent the form, and when last
    submission_count: doc.submission_count || 1,
    last_submitted_at: iso(doc.last_submitted_at || doc.created_at),
    // Marketing attribution (see api/_lib/attribution.js and docs/INTEGRATIONS.md)
    channel: doc.channel || 'Unknown',
    attribution: {
      first_touch: touchPayload(doc.attribution && doc.attribution.first_touch),
      last_touch: touchPayload(doc.attribution && doc.attribution.last_touch)
    },
    created_at: iso(doc.created_at),
    updated_at: iso(doc.updated_at)
  };
}

/* ---------------- Secrets (encrypted at rest with a key derived from SESSION_SECRET) ---------------- */
const encKey = () => {
  const { secret } = config();
  if (secret.length < 32) throw new HttpError(500, 'Server is not configured (SESSION_SECRET must be 32+ characters).');
  return crypto.createHmac('sha256', secret).update('webhook-secrets-v1').digest();
};
export function newSecret() { return 'whsec_' + crypto.randomBytes(24).toString('base64'); }
export function encryptSecret(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}
export function decryptSecret(stored) {
  const [v, iv, tag, ct] = String(stored || '').split(':');
  if (v !== 'v1') throw new Error('unknown secret format');
  const d = crypto.createDecipheriv('aes-256-gcm', encKey(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}
export const secretHint = (plain) => 'whsec_…' + plain.slice(-4);

/** Standard Webhooks signature. */
export function sign(secret, id, timestamp, body) {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return 'v1,' + crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
}

/* ---------------- Destination URL safety (no requests into private networks) ---------------- */
// Local testing only: never honoured on Vercel or when NODE_ENV=production (VPS).
const allowPrivate = () => process.env.ALLOW_PRIVATE_WEBHOOKS === '1' && !process.env.VERCEL && process.env.NODE_ENV !== 'production';

/** Expands any IPv6 text form ("::ffff:7f00:1", "2002:7f00:1::") to 8 numbers. */
function v6groups(ip) {
  let [head, tail = ''] = ip.split('::');
  const part = (x) => (x ? x.split(':') : []);
  let h = part(head), t = part(ip.includes('::') ? tail : '');
  const last = (ip.includes('::') ? t : h);
  // A trailing dotted IPv4 ("::ffff:127.0.0.1") counts as two groups
  if (last.length && last[last.length - 1].includes('.')) {
    const [a, b, c, d] = last.pop().split('.').map(Number);
    last.push(((a << 8) | b).toString(16), ((c << 8) | d).toString(16));
  }
  const fill = ip.includes('::') ? Array(8 - h.length - t.length).fill('0') : [];
  return [...h, ...fill, ...t].map((g) => parseInt(g || '0', 16));
}
const v4of = (hi, lo) => [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99) ||
      (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
  }
  if (!net.isIPv6(ip)) return true;                       // not an IP at all: refuse
  const g = v6groups(ip.toLowerCase().replace(/%.*$/, ''));
  if (g.length !== 8 || g.some((x) => Number.isNaN(x))) return true;
  const zero = (n) => g.slice(0, n).every((x) => x === 0);
  if (zero(8) || (zero(7) && g[7] === 1)) return true;                       // :: and ::1
  if (zero(5) && g[5] === 0xffff) return isPrivateIp(v4of(g[6], g[7]));     // ::ffff:a.b.c.d (mapped)
  if (zero(4) && g[4] === 0xffff && g[5] === 0) return true;                // ::ffff:0:a.b.c.d (IPv4-translated)
  if (zero(6)) return true;                                                   // ::a.b.c.d (IPv4-compatible, deprecated)
  if (g[0] === 0x64 && g[1] === 0xff9b) return true;                          // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
  if (g[0] === 0x2002) return true;                                           // 6to4 (embeds an IPv4 address)
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) return true;        // Teredo, documentation
  if (g[0] === 0x100 && zero(4)) return true;                                 // discard-only 100::/64
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0 || (g[0] & 0xff00) === 0xff00;
}

/**
 * DNS lookup used for the actual connection: refuses private addresses at the moment of connecting.
 * Checking the URL earlier isn't enough on its own — a hostile DNS server can answer with a public
 * address for the check and 169.254.169.254 for the connection (DNS rebinding).
 */
function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { all: true, verbatim: true }).then((addrs) => {
    if (!addrs.length) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
    if (!allowPrivate() && addrs.some((a) => isPrivateIp(a.address))) {
      throw Object.assign(new Error('Webhook URL points to a private or local address.'), { code: 'EPRIVATE' });
    }
    if (options && options.all) callback(null, addrs);
    else callback(null, addrs[0].address, addrs[0].family);
  }).catch((e) => callback(e));
}

/** POSTs to a webhook URL through safeLookup. Never follows redirects. Reads at most `maxRead` characters back. */
export function postWebhook(url, headers, body, { maxRead = 300, timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (net.isIP(u.hostname.replace(/^\[|\]$/g, '')) && !allowPrivate() && isPrivateIp(u.hostname.replace(/^\[|\]$/g, ''))) {
      return reject(Object.assign(new Error('Webhook URL points to a private or local address.'), { code: 'EPRIVATE' }));
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) }, lookup: safeLookup, timeout: timeoutMs });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), timeoutMs);
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })));
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.on('response', (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (text.length < maxRead) text += c; else res.destroy(); });
      const done = () => { clearTimeout(timer); resolve({ status: res.statusCode, text: text.slice(0, maxRead) }); };
      res.on('end', done); res.on('close', done);
    });
    req.end(body);
  });
}

/** Throws HttpError(400) unless the URL is a public https:// address. */
export async function assertSafeUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (e) { throw new HttpError(400, 'Enter a full URL, e.g. https://example.com/webhook'); }
  const dev = allowPrivate();
  if (u.protocol !== 'https:' && !(dev && u.protocol === 'http:')) throw new HttpError(400, 'Webhook URL must start with https://');
  if (u.username || u.password) throw new HttpError(400, 'Don’t put a username or password in the URL. Verify the webhook signature instead.');
  if (dev) return u;
  let addrs;
  try { addrs = await dns.lookup(u.hostname, { all: true }); } catch (e) { throw new HttpError(400, `Can’t find the server "${u.hostname}". Check the URL.`); }
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new HttpError(400, 'Webhook URL must point to a public server, not a private or local address.');
  return u;
}

/* ---------------- Emit ---------------- */
/**
 * Records an event and queues a delivery for every enabled destination subscribed to it.
 * A connection still waiting for the other app's approval gets a 'held' delivery: nothing leaves
 * this site until it is approved (releaseHeld), and a rejection cancels it (cancelHeld).
 * Never throws: the business action (saving the enquiry) has already succeeded.
 */
/** skipDestinationId: don't send this change back to the tool that made it (no ping-pong). */
export async function emit(type, data, { destinationId, skipDestinationId } = {}) {
  try {
    const d = await db();
    const event = { _id: 'evt_' + crypto.randomBytes(12).toString('hex'), type, version: EVENT_VERSION, data, created_at: new Date() };
    await d.collection('events').insertOne(event);
    const filter = destinationId ? { _id: destinationId }
      : { $or: [{ enabled: true }, { 'link.status': 'pending' }], events: type, ...(skipDestinationId ? { _id: { $ne: skipDestinationId } } : {}) };
    const dests = await d.collection('destinations').find(filter, { projection: { _id: 1, enabled: 1, 'link.status': 1 } }).toArray();
    if (!dests.length) return { event, deliveryIds: [] };
    const now = new Date();
    const held = destinationId ? [] : dests.filter((x) => !x.enabled);
    const r = await d.collection('deliveries').insertMany(dests.map((x) => ({
      event_id: event._id, event_type: type, destination_id: x._id,
      status: held.includes(x) ? 'held' : 'pending', attempts: 0, next_at: now, created_at: now
    })));
    const deliveryIds = Object.values(r.insertedIds);
    if (!destinationId) kick(deliveryIds);
    // The decision may have come in between the lookup and the insert: settle those now
    for (const x of held) {
      const cur = await d.collection('destinations').findOne({ _id: x._id }, { projection: { 'link.status': 1 } });
      const st = cur && cur.link && cur.link.status;
      if (st === 'active') await releaseHeld(d, x._id);
      else if (st !== 'pending') await cancelHeld(d, x._id, 'The connection was closed before it was approved.');
    }
    return { event, deliveryIds };
  } catch (e) {
    console.error(`[events] could not record ${type}:`, e);
    return { event: null, deliveryIds: [] };
  }
}

/** Approved: send what was held, oldest first (next_at is still the time each event happened). */
export async function releaseHeld(d, destinationId) {
  const r = await d.collection('deliveries').updateMany({ destination_id: destinationId, status: 'held' }, { $set: { status: 'pending' } });
  if (!r.modifiedCount) return;
  const work = deliverDue({ limit: 50 }).catch((e) => console.error('[events] sending held events failed:', e));
  try { waitUntil(work); } catch (e) { /* outside Vercel the promise simply runs on */ }
}
/** Rejected, expired, closed or deleted: what was held is never sent. */
export async function cancelHeld(d, destinationId, why) {
  await d.collection('deliveries').updateMany({ destination_id: destinationId, status: 'held' }, { $set: { status: 'failed', last_error: why } });
}

/** Sends the new deliveries in the background, then any older ones that are due. */
function kick(ids) {
  const work = deliverDue({ only: ids, limit: ids.length })
    .then(() => deliverDue({ limit: 5, deadlineMs: 10000 }))
    .catch((e) => console.error('[events] background delivery failed:', e));
  try { waitUntil(work); } catch (e) { /* outside Vercel the promise simply runs on */ }
}

/**
 * Sends retries that are due, in the background, piggy-backing on ordinary traffic (a page view, the
 * admin panel). Without it, on Vercel Hobby a failed send would wait for the once-a-day cron.
 * At most once a minute per server instance, and only a cheap indexed lookup when nothing is due.
 */
let lastKick = 0;
export function kickDue() {
  const now = Date.now();
  if (now - lastKick < 60000) return;
  lastKick = now;
  const work = (async () => {
    const d = await db();
    const due = await d.collection('deliveries').findOne(
      { status: { $in: ['pending', 'sending'] }, next_at: { $lte: new Date() } }, { projection: { _id: 1 } });
    if (due) await deliverDue({ limit: 10, deadlineMs: 8000 });
    // Connections waiting for the other app's approval (AIA Link): ask for its decision
    const { checkPendingLinks } = await import('./link.js');
    await checkPendingLinks({ minAgeMs: 60000, limit: 5 });
  })().catch((e) => console.error('[events] background retry failed:', e));
  try { waitUntil(work); } catch (e) { /* outside Vercel the promise simply runs on */ }
}

/* ---------------- Deliver ---------------- */
/** Processes due deliveries until `limit` or the time budget is used. Returns counts. */
export async function deliverDue({ only, limit = 25, deadlineMs = 25000 } = {}) {
  const d = await db();
  const col = d.collection('deliveries');
  const stop = Date.now() + deadlineMs;
  // Jobs whose worker died mid-send go back in the queue
  await col.updateMany({ status: 'sending', locked_until: { $lt: new Date() } }, { $set: { status: 'pending' }, $unset: { locked_until: '' } });
  const out = { processed: 0, delivered: 0, failed: 0, retrying: 0 };
  while (out.processed < limit && Date.now() < stop) {
    const now = new Date();
    const job = await col.findOneAndUpdate(
      { status: 'pending', next_at: { $lte: now }, ...(only ? { _id: { $in: only } } : {}) },
      { $set: { status: 'sending', locked_until: new Date(now.getTime() + 60000) } },
      { sort: { next_at: 1 }, returnDocument: 'after' }
    );
    if (!job) break;
    const result = await attempt(d, job);
    out.processed++;
    out[result]++;
  }
  return out;
}

const NET_ERRORS = {
  ECONNREFUSED: 'Connection refused (ECONNREFUSED) — the receiving server is down or the URL is wrong.',
  ENOTFOUND: 'Server not found (ENOTFOUND) — check the URL.',
  EAI_AGAIN: 'Could not look up the server (EAI_AGAIN) — temporary DNS problem.',
  ECONNRESET: 'Connection dropped (ECONNRESET) by the receiving server.',
  ETIMEDOUT: 'Connection timed out (ETIMEDOUT).',
  CERT_HAS_EXPIRED: 'The receiving server’s HTTPS certificate has expired.',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'The receiving server uses a self-signed HTTPS certificate.',
  ERR_TLS_CERT_ALTNAME_INVALID: 'The HTTPS certificate does not match the URL’s domain.'
};
const netError = (code) => (code ? NET_ERRORS[code] || code : '');

async function attempt(d, job) {
  const col = d.collection('deliveries');
  const finish = async (set, result) => {
    await col.updateOne({ _id: job._id }, { $set: set, $unset: { locked_until: '' } });
    return result;
  };
  const [dest, event] = await Promise.all([
    d.collection('destinations').findOne({ _id: job.destination_id }),
    d.collection('events').findOne({ _id: job.event_id })
  ]);
  if (!dest || !event) return finish({ status: 'failed', last_error: dest ? 'Event no longer exists.' : 'Destination was deleted.' }, 'failed');
  if (!dest.enabled && job.event_type !== 'test.ping') return finish({ status: 'failed', last_error: 'Destination is turned off.' }, 'failed');

  const attempts = (job.attempts || 0) + 1;
  const started = Date.now();
  let status = 0, error = '', snippet = '';
  try {
    await assertSafeUrl(dest.url);
    const secret = decryptSecret(dest.secret_enc);
    const ts = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ id: event._id, type: event.type, version: event.version || EVENT_VERSION, timestamp: event.created_at.toISOString(), data: event.data });
    const res = await postWebhook(dest.url, {
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
      'webhook-id': event._id,
      'webhook-timestamp': String(ts),
      'webhook-signature': sign(secret, event._id, ts, body)
    }, body);
    status = res.status;
    snippet = res.text;
    if (status < 200 || status >= 300) error = status >= 300 && status < 400 ? `Redirect (${status}) — use the final URL.` : `HTTP ${status}`;
  } catch (e) {
    error = e instanceof HttpError ? e.message
      : e.name === 'TimeoutError' ? `No response within ${TIMEOUT_MS / 1000}s`
      : e.code === 'EPRIVATE' ? 'Blocked: the URL now points to a private or local address.'
      : /unknown secret|unsupported state|auth/i.test(e.message) ? 'Signing secret can’t be read (was SESSION_SECRET changed?). Rotate the secret.'
      : netError((e.cause && e.cause.code) || e.code) || e.message || 'Network error';
  }

  const base = { attempts, last_attempt_at: new Date(), last_status: status, last_error: error, response_snippet: snippet, duration_ms: Date.now() - started };
  if (!error) {
    await d.collection('destinations').updateOne({ _id: dest._id }, { $set: { last_success_at: new Date(), consecutive_failures: 0 } });
    return finish({ ...base, status: 'delivered', delivered_at: new Date() }, 'delivered');
  }
  // 410 Gone = "stop sending here" (REST Hooks convention): turn the destination off instead of retrying
  if (status === 410 && job.event_type !== 'test.ping') {
    const why = dest.link ? 'The receiving app disconnected (410 Gone), so sending was turned off.' : 'The receiver answered 410 Gone (it removed this webhook), so sending was turned off.';
    const linkSet = dest.link ? { 'link.status': 'revoked', 'link.message': why, 'link.checked_at': new Date() } : {};
    await d.collection('destinations').updateOne({ _id: dest._id }, { $set: { enabled: false, last_failure_at: new Date(), last_error: why, ...linkSet }, $inc: { consecutive_failures: 1 } });
    return finish({ ...base, last_error: why, status: 'failed' }, 'failed');
  }
  await d.collection('destinations').updateOne({ _id: dest._id }, { $set: { last_failure_at: new Date(), last_error: error }, $inc: { consecutive_failures: 1 } });
  if (attempts >= MAX_ATTEMPTS || job.event_type === 'test.ping') return finish({ ...base, status: 'failed' }, 'failed');
  const jitter = 0.8 + Math.random() * 0.4; // spread retries so they don't all fire at once
  const next = new Date(Date.now() + RETRY_MINUTES[attempts - 1] * 60000 * jitter);
  return finish({ ...base, status: 'pending', next_at: next }, 'retrying');
}

/* ---------------- Admin helpers ---------------- */
export function cleanDestination(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name || '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 80);
    if (!name) throw new HttpError(400, 'Give the destination a name, e.g. "Zoho CRM" or "LMS".');
    out.name = name;
  }
  if (!partial || body.url !== undefined) {
    const url = String(body.url || '').trim();
    if (!url || url.length > 500) throw new HttpError(400, 'Enter the webhook URL (up to 500 characters).');
    out.url = url;
  }
  if (!partial || body.events !== undefined) {
    if (!Array.isArray(body.events) || !body.events.length) throw new HttpError(400, 'Choose at least one event to send.');
    const events = [...new Set(body.events)];
    const bad = events.find((e) => typeof e !== 'string' || !EVENT_TYPES[e]);
    if (bad !== undefined) throw new HttpError(400, `Unknown event: ${String(bad).slice(0, 40)}`);
    out.events = events;
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false.');
    out.enabled = body.enabled;
  }
  return out;
}

export async function countDestinations(d) { return d.collection('destinations').countDocuments(); }
export { MAX_DESTINATIONS, ObjectId };
