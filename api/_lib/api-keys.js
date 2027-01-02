// API keys: how other software (a CRM, payment system, automation tool) proves who it is when it
// calls this website's inbound API (api/inbound.js). Managed in Admin → Integrations → API keys.
//
//   format     aia_<key id: 12 hex>_<secret: 32 random bytes, base64url>
//              The "aia_" prefix makes a leaked key easy to spot (code reviews, secret scanners).
//              The key id is public and used to find the key; the secret part is never stored.
//   storage    SHA-256 of the whole key. The key has 256 bits of randomness, so a fast hash is
//              enough (no password-style stretching needed), and it survives a SESSION_SECRET change.
//   shown      once, when it is created. A lost key can't be recovered: make a new one.
//   scope      a key can only update an enquiry's status and add notes. It can't list, read or
//              delete enquiries, so a leaked key can't be used to download your leads.
import crypto from 'node:crypto';
import { db, HttpError, ipHash, logSafe } from './core.js';

export const KEY_RE = /^aia_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;
export const MAX_KEYS = 10;
export const SCOPES = { 'leads:update': 'Change an enquiry’s status and add notes' };
const PER_KEY_PER_MIN = 120;      // requests per key per minute
const BAD_AUTH_PER_15_MIN = 20;   // wrong or missing keys per IP per 15 minutes

export class ApiError extends HttpError {
  constructor(status, code, message, headers = {}) { super(status, message); this.code = code; this.headers = headers; }
}

export function newApiKey() {
  const key_id = crypto.randomBytes(6).toString('hex');
  const key = `aia_${key_id}_${crypto.randomBytes(32).toString('base64url')}`;
  return { key_id, key, hash: hashKey(key) };
}
export const hashKey = (key) => crypto.createHash('sha256').update(key).digest('hex');
export const keyHint = (key_id) => `aia_${key_id}_…`;

const iso = (d) => (d instanceof Date ? d.toISOString() : d || null);
export const keyToClient = (k, destNames = new Map()) => ({
  id: String(k._id), name: k.name, hint: keyHint(k.key_id), scopes: k.scopes, enabled: k.enabled,
  destination_id: k.destination_id ? String(k.destination_id) : '',
  destination: k.destination_id ? destNames.get(String(k.destination_id)) || '(deleted)' : '',
  opens_lms: k.opens_lms === true,
  created_at: iso(k.created_at), created_by: k.created_by || '',
  last_used_at: iso(k.last_used_at), use_count: k.use_count || 0
});

/** Counts one hit and throws 429 when the window is full. */
export async function limit(d, key, max, windowMs, message) {
  const since = new Date(Date.now() - windowMs);
  const used = await d.collection('api_hits').countDocuments({ key, at: { $gt: since } });
  if (used >= max) {
    const oldest = await d.collection('api_hits').find({ key, at: { $gt: since } }).sort({ at: 1 }).limit(1).next();
    const wait = Math.max(1, Math.ceil(((oldest ? oldest.at.getTime() : Date.now()) + windowMs - Date.now()) / 1000));
    throw new ApiError(429, 'rate_limited', message, { 'Retry-After': String(wait) });
  }
  await d.collection('api_hits').insertOne({ key, at: new Date() });
}

/**
 * Checks "Authorization: Bearer aia_…" and returns the key document.
 * Every failure looks the same to the caller (no hint whether a key id exists).
 */
export async function authenticate(req, scope) {
  const d = await db();
  const ipKey = 'bad:' + ipHash(req);
  // An IP that keeps sending wrong keys is slowed down before we even look at the key.
  const recentBad = await d.collection('api_hits').countDocuments({ key: ipKey, at: { $gt: new Date(Date.now() - 15 * 60e3) } });
  if (recentBad >= BAD_AUTH_PER_15_MIN) throw new ApiError(429, 'rate_limited', 'Too many requests with a wrong API key. Wait 15 minutes.', { 'Retry-After': '900' });

  const fail = async (message = 'Missing or wrong API key. Send it as: Authorization: Bearer aia_…') => {
    await d.collection('api_hits').insertOne({ key: ipKey, at: new Date() });
    throw new ApiError(401, 'unauthorized', message, { 'WWW-Authenticate': 'Bearer realm="api"' });
  };
  const m = String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/i);
  const parts = m && m[1].match(KEY_RE);
  if (!parts) return fail();
  const k = await d.collection('api_keys').findOne({ key_id: parts[1] });
  const given = Buffer.from(hashKey(m[1]), 'hex');
  // Compare even when the key id is unknown, so the time taken doesn't reveal which ids exist
  const expected = Buffer.from(k ? k.hash : hashKey('aia_000000000000_' + 'x'.repeat(43)), 'hex');
  if (!k || !crypto.timingSafeEqual(given, expected)) return fail();
  if (!k.enabled) return fail('This API key is turned off. Turn it on in Admin → Integrations → API keys.');
  if (!(k.scopes || []).includes(scope)) throw new ApiError(403, 'forbidden', `This API key is not allowed to do this (needs "${scope}").`);

  await limit(d, 'key:' + k.key_id, PER_KEY_PER_MIN, 60e3, `Too many requests for this API key (${PER_KEY_PER_MIN} a minute). Slow down.`);
  d.collection('api_keys').updateOne({ _id: k._id }, { $set: { last_used_at: new Date() }, $inc: { use_count: 1 } })
    .catch((e) => console.error('[api] could not record key use:', logSafe(e.message)));
  return k;
}
