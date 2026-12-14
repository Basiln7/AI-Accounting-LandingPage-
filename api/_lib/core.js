// Shared server code for the Vercel functions in /api.
// Files under api/_lib are not deployed as endpoints (leading underscore).
import crypto from 'node:crypto';
import { MongoClient, ObjectId } from 'mongodb';

export { ObjectId };

/* ---------------- Config ---------------- */
const env = (k, fallback = '') => (process.env[k] || fallback).trim();
export const config = () => ({
  uri: env('MONGODB_URI'),
  dbName: env('MONGODB_DB', 'aiaccounting'),
  adminEmail: env('ADMIN_EMAIL').toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD || '',
  secret: env('SESSION_SECRET')
});

/* ---------------- MongoDB (connection reused across warm invocations) ---------------- */
let clientPromise = null;
let indexesPromise = null;

export async function db() {
  const { uri, dbName } = config();
  if (!uri) throw new HttpError(500, 'Server is not configured (MONGODB_URI missing).');
  if (!clientPromise) {
    clientPromise = new MongoClient(uri, { maxPoolSize: 5, serverSelectionTimeoutMS: 8000 })
      .connect()
      .catch((e) => { clientPromise = null; throw e; });
  }
  const database = (await clientPromise).db(dbName);
  if (!indexesPromise) {
    indexesPromise = Promise.all([
      database.collection('leads').createIndex({ created_at: -1 }),
      database.collection('leads').createIndex({ ip_hash: 1, created_at: -1 }),
      // Login attempts delete themselves after 15 minutes
      database.collection('login_attempts').createIndex({ at: 1 }, { expireAfterSeconds: 900 }),
      database.collection('login_attempts').createIndex({ key: 1, at: -1 })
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

/* ---------------- Admin session (signed, HttpOnly cookie) ---------------- */
const COOKIE = 'aia_session';
const SESSION_HOURS = 12;
const b64 = (s) => Buffer.from(s).toString('base64url');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

function signingKey() {
  const { secret, adminPassword } = config();
  if (secret.length < 32) throw new HttpError(500, 'Server is not configured (SESSION_SECRET must be 32+ characters).');
  // Password is part of the key: changing ADMIN_PASSWORD signs everyone out.
  return crypto.createHmac('sha256', secret).update('v1|' + sha(adminPassword).toString('hex')).digest();
}
const sign = (payload) => crypto.createHmac('sha256', signingKey()).update(payload).digest('base64url');

const isSecure = (req) => String(req.headers['x-forwarded-proto'] || '').startsWith('https') || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host(req));
const cookieAttrs = (req, maxAge) =>
  `Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}` + (isSecure(req) ? '; Secure' : '');

export function sessionCookie(req, email) {
  const payload = b64(JSON.stringify({ e: email, x: Date.now() + SESSION_HOURS * 3600e3 }));
  return `${COOKIE}=${payload}.${sign(payload)}; ${cookieAttrs(req, SESSION_HOURS * 3600)}`;
}
export const clearCookie = (req) => `${COOKIE}=; ${cookieAttrs(req, 0)}`;

export function getSession(req) {
  const raw = String(req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(COOKIE + '='));
  if (!raw) return null;
  const [payload, mac] = raw.slice(COOKIE.length + 1).split('.');
  if (!payload || !mac) return null;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  try {
    const { e, x } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (typeof x !== 'number' || x < Date.now()) return null;
    if (e !== config().adminEmail) return null;
    return { email: e };
  } catch (err) { return null; }
}

export function requireAdmin(req) {
  const s = getSession(req);
  if (!s) throw new HttpError(401, 'Please sign in again.');
  return s;
}

/** Constant-time check of the admin email + password from the environment. */
export function checkCredentials(email, password) {
  const { adminEmail, adminPassword } = config();
  if (!adminEmail || adminPassword.length < 10) throw new HttpError(500, 'Server is not configured (ADMIN_EMAIL / ADMIN_PASSWORD).');
  const okEmail = crypto.timingSafeEqual(sha(String(email).trim().toLowerCase()), sha(adminEmail));
  const okPass = crypto.timingSafeEqual(sha(password), sha(adminPassword));
  return okEmail && okPass;
}

/* ---------------- Validation ---------------- */
export const STATUSES = ['new', 'contacted', 'enrolled', 'not_interested'];
export const SETTING_KEYS = ['phone', 'whatsapp', 'email', 'instagram', 'youtube', 'address', 'batch'];
const LEAD_FIELDS = { name: 200, phone: 40, email: 200, city: 200, profile: 200, plan: 100, language: 50, message: 1000, source: 200 };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const str = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);

export function cleanLead(body) {
  const lead = {};
  for (const [k, max] of Object.entries(LEAD_FIELDS)) lead[k] = str(body[k], max);
  if (!lead.name) throw new HttpError(400, 'Please enter your name.');
  if (lead.phone.replace(/\D/g, '').length < 8) throw new HttpError(400, 'Please enter a valid phone number.');
  if (lead.email && !EMAIL_RE.test(lead.email)) throw new HttpError(400, 'Please enter a valid email.');
  if (body.consent !== true) throw new HttpError(400, 'Please agree to be contacted.');
  return lead;
}

export function cleanPatch(body) {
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
