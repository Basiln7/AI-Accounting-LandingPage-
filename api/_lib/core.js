// Shared server code for the Vercel functions in /api.
// Files under api/_lib are not deployed as endpoints (leading underscore).
import crypto from 'node:crypto';
import { MongoClient, ObjectId } from 'mongodb';
import { attachDatabasePool } from '@vercel/functions';

export { ObjectId };

/* ---------------- Config ---------------- */
const env = (k, fallback = '') => (process.env[k] || fallback).trim();
export const config = () => ({
  uri: env('MONGODB_URI'),
  dbName: env('MONGODB_DB', 'aiaccounting'),
  secret: env('SESSION_SECRET')
});

/* ---------------- MongoDB (connection reused across warm invocations) ---------------- */
let clientPromise = null;
let indexesPromise = null;

export async function db() {
  const { uri, dbName } = config();
  if (!uri) throw new HttpError(500, 'Server is not configured (MONGODB_URI missing).');
  if (!clientPromise) {
    const client = new MongoClient(uri, { maxPoolSize: 5, serverSelectionTimeoutMS: 8000 });
    // Lets Vercel close idle connections before a function instance is suspended
    try { attachDatabasePool(client); } catch (e) { /* not running on Vercel */ }
    clientPromise = client
      .connect()
      .catch((e) => { clientPromise = null; throw e; });
  }
  const database = (await clientPromise).db(dbName);
  if (!indexesPromise) {
    indexesPromise = Promise.all([
      database.collection('leads').createIndex({ created_at: -1 }),
      // One lead per person: phone in international format. A unique index makes merging safe
      // even when two forms with the same number arrive at the same moment.
      database.collection('leads').createIndex({ phone_key: 1 }, { unique: true, partialFilterExpression: { phone_key: { $type: 'string' } } }),
      database.collection('leads').createIndex({ last_submitted_at: -1 }),
      // Enquiry rate limit: one entry per accepted form, removed after an hour
      database.collection('form_hits').createIndex({ at: 1 }, { expireAfterSeconds: 3600 }),
      database.collection('form_hits').createIndex({ key: 1, at: -1 }),
      // Login attempts delete themselves after 15 minutes
      database.collection('login_attempts').createIndex({ at: 1 }, { expireAfterSeconds: 900 }),
      database.collection('login_attempts').createIndex({ key: 1, at: -1 }),
      database.collection('admins').createIndex({ email: 1 }, { unique: true }),
      // Integrations: outbox events and delivery jobs, kept for 90 days
      database.collection('events').createIndex({ created_at: 1 }, { expireAfterSeconds: 90 * 86400 }),
      database.collection('deliveries').createIndex({ created_at: 1 }, { expireAfterSeconds: 90 * 86400 }),
      database.collection('deliveries').createIndex({ status: 1, next_at: 1 }),
      database.collection('deliveries').createIndex({ destination_id: 1, created_at: -1 }),
      database.collection('deliveries').createIndex({ event_id: 1 })
    ]).catch((e) => { indexesPromise = null; throw e; });
  }
  await indexesPromise;
  return database;
}

/* ---------------- HTTP helpers ---------------- */
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function send(res, status, body, headers = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(body === undefined ? '' : JSON.stringify(body));
}

const MAX_BODY = 16 * 1024;
export async function readJson(req) {
  // On Vercel req.body may already be parsed; locally we read the stream.
  if (req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  let raw = '';
  if (typeof req.body === 'string') raw = req.body;
  else if (Buffer.isBuffer(req.body)) raw = req.body.toString('utf8');
  else {
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > MAX_BODY) throw new HttpError(413, 'Request too large.');
    }
  }
  if (raw.length > MAX_BODY) throw new HttpError(413, 'Request too large.');
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return v;
  } catch (e) { throw new HttpError(400, 'Invalid JSON.'); }
}

const host = (req) => String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();

/** Blocks cross-site requests on anything that changes data (CSRF defence, with SameSite cookies). */
export function assertSameOrigin(req) {
  if (req.headers['x-requested-with'] !== 'fetch') throw new HttpError(403, 'Forbidden.');
  const origin = req.headers.origin;
  if (origin) {
    let o = '';
    try { o = new URL(origin).host; } catch (e) { /* bad origin */ }
    if (o !== host(req)) throw new HttpError(403, 'Forbidden.');
  }
}

export function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket?.remoteAddress || 'unknown';
}

/** Hashed IP: lets us rate-limit without storing the raw address. */
export const ipHash = (req) =>
  crypto.createHmac('sha256', config().secret || 'no-secret').update(clientIp(req)).digest('hex').slice(0, 32);

/** Wraps a handler: method routing + consistent JSON errors. */
export function handler(routes) {
  return async (req, res) => {
    try {
      const fn = routes[req.method];
      if (!fn) return send(res, 405, { error: 'Method not allowed.' }, { Allow: Object.keys(routes).join(', ') });
      if (req.method !== 'GET' && req.method !== 'HEAD') assertSameOrigin(req);
      await fn(req, res);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      send(res, status, { error: status === 500 ? 'Server error. Please try again.' : e.message });
    }
  };
}

export const query = (req) => new URL(req.url, 'http://x').searchParams;

/* ---------------- Admin passwords (scrypt, stored in the "admins" collection) ---------------- */
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const scrypt = (password, salt, o) => new Promise((resolve, reject) =>
  crypto.scrypt(String(password).normalize('NFKC'), salt, o.keylen, { N: o.N, r: o.r, p: o.p, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? reject(e) : resolve(k))));

/** Returns "scrypt$N$r$p$salt$hash" — the plain password is never stored. */
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

export async function verifyPassword(password, stored) {
  const [alg, N, r, p, salt, hash] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scrypt(password, Buffer.from(salt, 'base64'), { N: +N, r: +r, p: +p, keylen: expected.length });
  return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}

export const normEmail = (e) => String(e || '').trim().toLowerCase();

/** Best-effort E.164 phone (+91 assumed for 10-digit Indian numbers). "" if it can't be one. */
export function phoneE164(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) d = '91' + d;
  return d.length >= 8 && d.length <= 15 ? '+' + d : '';
}
/** Identity of a person for de-duplication: "+919847012345" whether typed as 98470 12345, 0984… or +91 …. */
export const phoneKey = (phone) => phoneE164(phone) || 'raw:' + String(phone || '').replace(/\D/g, '');
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Used when the email is unknown, so a wrong email takes as long as a wrong password
// (attackers can't discover which emails are admins by timing the response).
let dummyHash = null;

/** Returns the admin document if email + password match, else null.
    The reason for a failure goes to the server log only (Vercel → Logs), never to the browser. */
export async function checkCredentials(email, password) {
  const e = normEmail(email);
  const admin = await (await db()).collection('admins').findOne({ email: e });
  if (!admin) {
    dummyHash = dummyHash || (await hashPassword(crypto.randomBytes(16).toString('hex')));
    await verifyPassword(password, dummyHash);
    console.warn(`[auth] login failed: no admin with email "${e.slice(0, 100)}" — create one with: npm run admin -- add ${e.slice(0, 100) || 'you@example.com'}`);
    return null;
  }
  if (await verifyPassword(password, admin.password_hash)) return admin;
  console.warn(`[auth] login failed: wrong password for ${admin.email}`);
  return null;
}

/* ---------------- Admin session (signed, HttpOnly cookie) ---------------- */
const COOKIE = 'aia_session';
const SESSION_HOURS = 12;
const b64 = (s) => Buffer.from(s).toString('base64url');

function signingKey() {
  const { secret } = config();
  if (secret.length < 32) throw new HttpError(500, 'Server is not configured (SESSION_SECRET must be 32+ characters).');
  return crypto.createHmac('sha256', secret).update('session-v2').digest();
}
const sign = (payload) => crypto.createHmac('sha256', signingKey()).update(payload).digest('base64url');
// Ties a session to the current password: changing it (or removing the admin) signs them out.
const pwTag = (hash) => crypto.createHmac('sha256', signingKey()).update(String(hash)).digest('base64url').slice(0, 16);

const isSecure = (req) => String(req.headers['x-forwarded-proto'] || '').startsWith('https') || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host(req));
const cookieAttrs = (req, maxAge) =>
  `Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}` + (isSecure(req) ? '; Secure' : '');

export function sessionCookie(req, admin) {
  const payload = b64(JSON.stringify({ e: admin.email, x: Date.now() + SESSION_HOURS * 3600e3, v: pwTag(admin.password_hash) }));
  return `${COOKIE}=${payload}.${sign(payload)}; ${cookieAttrs(req, SESSION_HOURS * 3600)}`;
}
export const clearCookie = (req) => `${COOKIE}=; ${cookieAttrs(req, 0)}`;

export async function getSession(req) {
  const raw = String(req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(COOKIE + '='));
  if (!raw) return null;
  const [payload, mac] = raw.slice(COOKIE.length + 1).split('.');
  if (!payload || !mac) return null;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString()); } catch (err) { return null; }
  if (typeof data.x !== 'number' || data.x < Date.now() || typeof data.e !== 'string') return null;
  const admin = await (await db()).collection('admins').findOne({ email: data.e });
  if (!admin || pwTag(admin.password_hash) !== data.v) return null;
  return { email: admin.email };
}

export async function requireAdmin(req) {
  const s = await getSession(req);
  if (!s) throw new HttpError(401, 'Please sign in again.');
  return s;
}

/* ---------------- Validation ---------------- */
export const STATUSES = ['new', 'contacted', 'enrolled', 'not_interested'];
export const SETTING_KEYS = ['phone', 'whatsapp', 'email', 'instagram', 'youtube', 'address', 'batch'];
const LEAD_FIELDS = { name: 200, phone: 40, email: 200, city: 200, profile: 200, plan: 100, language: 50, message: 1000, source: 200 };

const str = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);

/** Only plain text (or a number, e.g. a phone) is accepted in a field — never an object or array. */
const assertScalars = (body, keys) => {
  for (const k of keys) {
    const v = body[k];
    if (v != null && typeof v !== 'string' && typeof v !== 'number') throw new HttpError(400, 'Invalid form data.');
  }
};

export function cleanLead(body) {
  assertScalars(body, Object.keys(LEAD_FIELDS));
  const lead = {};
  for (const [k, max] of Object.entries(LEAD_FIELDS)) lead[k] = str(body[k], max);
  if (!lead.name) throw new HttpError(400, 'Please enter your name.');
  if (lead.phone.replace(/\D/g, '').length < 8) throw new HttpError(400, 'Please enter a valid phone number.');
  if (lead.email && !EMAIL_RE.test(lead.email)) throw new HttpError(400, 'Please enter a valid email.');
  lead.email = lead.email.toLowerCase();
  if (body.consent !== true) throw new HttpError(400, 'Please agree to be contacted.');
  return lead;
}

export function cleanPatch(body) {
  assertScalars(body, ['status', 'notes']);
  const patch = {};
  if (body.status != null) {
    if (!STATUSES.includes(body.status)) throw new HttpError(400, 'Invalid status.');
    patch.status = body.status;
  }
  if (body.notes != null) patch.notes = str(body.notes, 2000);
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update.');
  return patch;
}

export function cleanSettings(body) {
  assertScalars(body, SETTING_KEYS);
  const s = {};
  for (const k of SETTING_KEYS) s[k] = str(body[k], 300);
  s.whatsapp = s.whatsapp.replace(/\D/g, '');
  if (s.whatsapp && (s.whatsapp.length < 8 || s.whatsapp.length > 15)) throw new HttpError(400, 'WhatsApp number must be 8–15 digits with country code.');
  if (s.email && !EMAIL_RE.test(s.email)) throw new HttpError(400, 'Please enter a valid email.');
  for (const k of ['instagram', 'youtube']) {
    if (s[k] && !/^https:\/\/[^\s]+$/i.test(s[k])) throw new HttpError(400, `${k[0].toUpperCase() + k.slice(1)} link must start with https://`);
  }
  return s;
}

export function toObjectId(id) {
  if (typeof id !== 'string' || !ObjectId.isValid(id) || String(new ObjectId(id)) !== id) throw new HttpError(400, 'Invalid id.');
  return new ObjectId(id);
}
