// Shared server code for the Vercel functions in /api.
// Files under api/_lib are not deployed as endpoints (leading underscore).
import crypto from 'node:crypto';
import net from 'node:net';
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

/** Closes the connection pool (VPS server shutdown). */
export async function closeDb() {
  const p = clientPromise;
  clientPromise = null; indexesPromise = null;
  if (p) await (await p).close();
}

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
      database.collection('login_attempts').createIndex({ acct: 1, at: -1 }),
      database.collection('login_codes').createIndex({ purge_at: 1 }, { expireAfterSeconds: 0 }),
      database.collection('admins').createIndex({ email: 1 }, { unique: true }),
      // Server-side sessions: sign-out really ends them; they delete themselves when they expire
      database.collection('sessions').createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 }),
      database.collection('sessions').createIndex({ email: 1 }),
      // Integrations: outbox events and delivery jobs, kept for 90 days
      database.collection('events').createIndex({ created_at: 1 }, { expireAfterSeconds: 90 * 86400 }),
      database.collection('deliveries').createIndex({ created_at: 1 }, { expireAfterSeconds: 90 * 86400 }),
      database.collection('deliveries').createIndex({ status: 1, next_at: 1 }),
      database.collection('deliveries').createIndex({ destination_id: 1, created_at: -1 }),
      database.collection('deliveries').createIndex({ event_id: 1 }),
      // Inbound API (other software changing enquiries): keys, request log (90 days), rate-limit counters
      database.collection('api_keys').createIndex({ key_id: 1 }, { unique: true }),
      database.collection('inbound_log').createIndex({ at: 1 }, { expireAfterSeconds: 90 * 86400 }),
      database.collection('inbound_log').createIndex({ key_id: 1, idem: 1 }, { unique: true, partialFilterExpression: { idem: { $type: 'string' } } }),
      database.collection('api_hits').createIndex({ at: 1 }, { expireAfterSeconds: 3600 }),
      database.collection('api_hits').createIndex({ key: 1, at: -1 }),
      // Online payments: one document per Razorpay order (kept: accounting records); webhook ids for 90 days
      database.collection('payments').createIndex({ order_id: 1 }, { unique: true }),
      database.collection('payments').createIndex({ created_at: -1 }),
      database.collection('payments').createIndex({ lead_id: 1, status: 1 }),
      database.collection('payments').createIndex({ status: 1, next_check_at: 1 }),
      // Course access in the LMS (lms.js): one document per "open" or "close"; the key stops doubles
      database.collection('lms_access').createIndex({ key: 1 }, { unique: true }),
      database.collection('lms_access').createIndex({ status: 1, next_at: 1 }),
      database.collection('lms_access').createIndex({ 'customer.email': 1, created_at: -1 }),
      database.collection('lms_access').createIndex({ lead_id: 1 }),
      database.collection('payment_events').createIndex({ at: 1 }, { expireAfterSeconds: 90 * 86400 }),
      database.collection('link_events').createIndex({ at: 1 }, { expireAfterSeconds: 7 * 86400 }),
      database.collection('destinations').createIndex({ 'link.status': 1 }, { partialFilterExpression: { 'link.status': { $type: 'string' } } })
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
export async function readJson(req, maxBytes = MAX_BODY) {
  // On Vercel req.body may already be parsed; locally we read the stream.
  if (req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  let raw = '';
  if (typeof req.body === 'string') raw = req.body;
  else if (Buffer.isBuffer(req.body)) raw = req.body.toString('utf8');
  else {
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > maxBytes) throw new HttpError(413, 'Request too large.');
    }
  }
  if (raw.length > maxBytes) throw new HttpError(413, 'Request too large.');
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

/** Forwarded-IP headers are only trusted behind a proxy that overwrites them (Vercel does).
    Elsewhere anyone could send a fake X-Forwarded-For to dodge the rate limits. */
const trustProxy = () => !!process.env.VERCEL || process.env.TRUST_PROXY === '1';
export function clientIp(req) {
  if (trustProxy()) {
    // On Vercel use its own header; elsewhere only X-Forwarded-For, which Nginx must SET (not append) to the real address.
    const fwd = String((process.env.VERCEL && req.headers['x-vercel-forwarded-for']) || req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket?.remoteAddress || 'unknown';
}

/** Text from a request, made safe for one log line (no newlines or control characters → no forged log lines). */
export const logSafe = (v, max = 100) => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, '?').slice(0, max);

/** Hashed IP: lets us rate-limit without storing the raw address. */
/** IPv6 users usually get a whole /64 block, so limits count the block, not each address in it. */
function limitKey(ip) {
  ip = String(ip).replace(/^::ffff:(?=\d+\.)/i, '');
  if (!net.isIPv6(ip)) return ip;
  const [h, t = ''] = ip.toLowerCase().replace(/%.*$/, '').split('::');
  const head = h ? h.split(':') : [], tail = ip.includes('::') && t ? t.split(':') : [];
  const groups = ip.includes('::') ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  return groups.slice(0, 4).map((g) => parseInt(g || '0', 16).toString(16)).join(':') + '::/64';
}
export const ipHash = (req) =>
  crypto.createHmac('sha256', config().secret || 'no-secret').update(limitKey(clientIp(req))).digest('hex').slice(0, 32);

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
    console.warn(`[auth] login failed: no admin with email "${logSafe(e)}" — create one with: npm run admin -- add <email>`);
    return null;
  }
  if (await verifyPassword(password, admin.password_hash)) return admin;
  console.warn(`[auth] login failed: wrong password for ${admin.email}`);
  return null;
}

/* ---------------- Admin session (random id in a signed HttpOnly cookie, stored server-side) ---------------- */
const COOKIE = 'aia_session';
const SESSION_HOURS = 12;           // "Keep me signed in" not ticked (a shared computer)
const REMEMBER_HOURS = 90 * 24;     // ticked: until sign-out, or 90 days without opening the panel
const RENEW_MS = 3600e3;            // a remembered session is extended at most once an hour

function signingKey() {
  const { secret } = config();
  if (secret.length < 32) throw new HttpError(500, 'Server is not configured (SESSION_SECRET must be 32+ characters).');
  return crypto.createHmac('sha256', secret).update('session-v3').digest();
}
const sign = (payload) => crypto.createHmac('sha256', signingKey()).update(payload).digest('base64url');
// Only a hash of the session id is stored, so a database leak can't be turned into logged-in cookies.
const sidHash = (sid) => crypto.createHash('sha256').update(sid).digest('hex');
// Ties a session to the current password: changing it (or removing the admin) signs them out.
const pwTag = (hash) => crypto.createHmac('sha256', signingKey()).update(String(hash)).digest('base64url').slice(0, 16);

/** This site's own address, e.g. https://theaiaccounting.in (SITE_URL overrides what the request says). */
export const siteOrigin = (req) => (process.env.SITE_URL || '').trim().replace(/\/+$/, '') || `${isSecure(req) ? 'https' : 'http'}://${host(req)}`;
const isSecure = (req) => String(req.headers['x-forwarded-proto'] || '').startsWith('https') || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host(req));
const cookieAttrs = (req, maxAge) =>
  `Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}` + (isSecure(req) ? '; Secure' : '');

/** "Chrome on Android": enough to recognise a device in the list. The full browser text is not stored. */
export function deviceName(req) {
  const ua = String(req.headers['user-agent'] || '').slice(0, 600);
  const pick = (list) => (list.find(([re]) => re.test(ua)) || [])[1];
  const browser = pick([[/Edg/, 'Edge'], [/OPR\/|Opera/, 'Opera'], [/SamsungBrowser/, 'Samsung Internet'], [/Firefox|FxiOS/, 'Firefox'], [/Chrome|CriOS/, 'Chrome'], [/Safari/, 'Safari']]);
  const system = pick([[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Windows/, 'Windows'], [/Mac OS X|Macintosh/, 'Mac'], [/CrOS/, 'Chromebook'], [/Linux/, 'Linux']]);
  return browser || system ? `${browser || 'Browser'}${system ? ' on ' + system : ''}` : 'Unknown device';
}

/** Creates a session in the database and returns the Set-Cookie value. */
export async function createSession(req, admin, remember = false) {
  const hours = remember ? REMEMBER_HOURS : SESSION_HOURS;
  const sid = crypto.randomBytes(32).toString('base64url');
  const now = new Date();
  await (await db()).collection('sessions').insertOne({
    _id: sidHash(sid), email: admin.email, pw: pwTag(admin.password_hash),
    created_at: now, last_seen: now, remember: !!remember, device: deviceName(req),
    expires_at: new Date(now.getTime() + hours * 3600e3), ip_hash: ipHash(req)
  });
  return `${COOKIE}=${sid}.${sign(sid)}; ${cookieAttrs(req, hours * 3600)}`;
}
export const clearCookie = (req) => `${COOKIE}=; ${cookieAttrs(req, 0)}`;

function sessionId(req) {
  const raw = String(req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(COOKIE + '='));
  if (!raw) return null;
  const [sid, mac] = raw.slice(COOKIE.length + 1).split('.');
  if (!sid || !mac || sid.length > 100) return null;
  const expected = Buffer.from(sign(sid));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  return sid;
}

async function readSession(req) {
  const sid = sessionId(req);
  if (!sid) return null;
  const d = await db();
  const s = await d.collection('sessions').findOne({ _id: sidHash(sid), expires_at: { $gt: new Date() } });
  if (!s) return null;
  const admin = await d.collection('admins').findOne({ email: s.email });
  if (!admin || pwTag(admin.password_hash) !== s.pw) return null;
  // Used again: the 90 days start over. Only an update, so a session that was just signed out can't come back.
  const now = Date.now();
  if (s.remember && now - new Date(s.last_seen || 0).getTime() > RENEW_MS) {
    await d.collection('sessions').updateOne({ _id: s._id }, { $set: { last_seen: new Date(now), expires_at: new Date(now + REMEMBER_HOURS * 3600e3) } });
  }
  return { s, sid, admin };
}

export async function getSession(req) {
  const r = await readSession(req);
  return r && sessionInfo(r.admin);
}

/** For a remembered device: the cookie again with a fresh 90 days (the browser counts its own time). Otherwise null. */
export async function renewedCookie(req) {
  const r = await readSession(req);
  return r && r.s.remember ? `${COOKIE}=${r.sid}.${sign(r.sid)}; ${cookieAttrs(req, REMEMBER_HOURS * 3600)}` : null;
}
export const isRemembered = async (req) => !!(await readSession(req))?.s.remember;

/** Where this login is signed in, this device first. Ids are hashes, useless as a cookie. */
export async function listDevices(req, email) {
  const sid = sessionId(req), mine = sid && sidHash(sid);
  const rows = await (await db()).collection('sessions').find({ email, expires_at: { $gt: new Date() } }).sort({ last_seen: -1, created_at: -1 }).limit(50).toArray();
  return rows.map((s) => ({ id: s._id, device: s.device || 'Unknown device', current: s._id === mine, remember: !!s.remember, created_at: s.created_at, last_seen: s.last_seen || s.created_at }))
    .sort((a, b) => b.current - a.current);
}

/** Signs out one device of this login (id), or all the others ('others'). Returns how many. */
export async function endDevice(req, email, id) {
  const sid = sessionId(req);
  const filter = id === 'others' ? { email, _id: { $ne: sidHash(sid || '') } } : { email, _id: String(id) };
  return (await (await db()).collection('sessions').deleteMany(filter)).deletedCount;
}

/* ---------------- Roles ----------------
   admin — everything, including site settings, integrations and managing logins
   user  — only the Prompts and Enquiries sections
   Logins created before roles existed have no role field: they are admins. */
export const ROLES = ['admin', 'user'];
export const roleOf = (a) => (a && a.role === 'user' ? 'user' : 'admin');
export const sessionInfo = (a) => ({ id: String(a._id), email: a.email, name: a.name || '', role: roleOf(a), two_factor: !!a.totp_enabled });

/** Rules for every new password (panel and CLI). Returns the problem, or '' when it is fine. */
export const PASSWORD_MIN = 12;
export function passwordProblem(password, email) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN) return `Password must be at least ${PASSWORD_MIN} characters.`;
  if (password.length > 200) return 'Password is too long (200 characters at most).';
  const local = normEmail(email).split('@')[0];
  if (local.length >= 3 && password.toLowerCase().includes(local)) return 'Password must not contain the email name.';
  return '';
}

/** Sign-out: deletes the session on the server, so a copied cookie stops working too. */
export async function endSession(req) {
  const sid = sessionId(req);
  if (sid) await (await db()).collection('sessions').deleteOne({ _id: sidHash(sid) });
}

/** Any signed-in login (admin or user). Pass 'admin' to allow full admins only. */
export async function requireAdmin(req, role) {
  const s = await getSession(req);
  if (!s) throw new HttpError(401, 'Please sign in again.');
  if (role === 'admin' && s.role !== 'admin') throw new HttpError(403, 'Only admins can do this.');
  return s;
}
export const requireFullAdmin = (req) => requireAdmin(req, 'admin');

/* ---------------- Two-step login: TOTP (RFC 6238), as used by Google/Microsoft Authenticator ---------------- */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function unbase32(str) {
  let bits = 0, value = 0; const out = [];
  for (const ch of String(str).toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
export function totpCode(secretB32, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', unbase32(secretB32)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0');
}
const twoFaKey = () => crypto.createHmac('sha256', signingKey()).update('totp-v1').digest();
export function encryptTotp(secretB32) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', twoFaKey(), iv);
  const ct = Buffer.concat([c.update(secretB32, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}
function decryptTotp(stored) {
  const [v, iv, tag, ct] = String(stored || '').split(':');
  if (v !== 'v1') throw new Error('unknown 2FA secret format');
  const d = crypto.createDecipheriv('aes-256-gcm', twoFaKey(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}
/** Checks a 6-digit code (±30 s for clock drift) and refuses a code that was already used. */
export async function verifyTotp(admin, code) {
  if (!/^\d{6}$/.test(String(code || '').replace(/\s/g, ''))) return false;
  code = String(code).replace(/\s/g, '');
  let secret;
  try { secret = decryptTotp(admin.totp_secret_enc); } catch (e) { console.error('[auth] 2FA secret unreadable (SESSION_SECRET changed?) — run: npm run admin -- 2fa', logSafe(admin.email)); return false; }
  const now = Math.floor(Date.now() / 30000);
  for (const step of [now, now - 1, now + 1]) {
    const expected = Buffer.from(totpCode(secret, step));
    if (crypto.timingSafeEqual(expected, Buffer.from(code))) {
      // Replay protection: each code (time step) works once
      const r = await (await db()).collection('admins').updateOne(
        { _id: admin._id, $or: [{ totp_last_step: { $exists: false } }, { totp_last_step: { $lt: step } }] },
        { $set: { totp_last_step: step } });
      return r.modifiedCount === 1;
    }
  }
  return false;
}

/* ---------------- Secret admin address ---------------- */
/** The admin panel lives at /<ADMIN_PATH>/ only. One URL-safe segment, 16+ characters. */
/** Why an ADMIN_PATH value can't be used ('' if it's fine). Short or common names are easy to guess. */
export function adminPathProblem(raw) {
  const p = String(raw || '').trim().replace(/^\/+|\/+$/g, '');
  if (!p) return 'ADMIN_PATH is not set';
  if (!/^[A-Za-z0-9_-]+$/.test(p)) return `ADMIN_PATH "${logSafe(p, 70)}" may only use letters, digits, - and _ (no spaces or /)`;
  if (p.length < 16) return `ADMIN_PATH "${logSafe(p, 70)}" is too short (${p.length} characters, needs 16+) — e.g. ${p.slice(0, 20)}-${crypto.randomBytes(5).toString('hex')}  or run: npm run admin -- path ${p.slice(0, 20)}`;
  if (p.length > 64) return 'ADMIN_PATH is too long (max 64 characters)';
  if (/^(admin|administrator|dashboard|login|panel|console|backend|manage|wp-admin)[-_]?\d*$/i.test(p)) return `ADMIN_PATH "${p}" is too easy to guess`;
  return '';
}
let warnedPath = false;
export function adminPath() {
  const raw = env('ADMIN_PATH');
  const problem = adminPathProblem(raw);
  if (problem) {
    if (raw && !warnedPath) { warnedPath = true; console.warn('[panel] admin panel is OFF: ' + problem); }
    return '';
  }
  return raw.trim().replace(/^\/+|\/+$/g, '');
}
/** True if the request came from the panel at the secret address (the panel sends it in a header). */
export function fromAdminPanel(req) {
  const p = adminPath();
  if (!p) return false;
  const given = Buffer.from(String(req.headers['x-admin-path'] || ''));
  const expected = Buffer.from(p);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/* ---------------- Validation ---------------- */
export const STATUSES = ['new', 'contacted', 'enrolled', 'not_interested'];
export const SETTING_KEYS = ['phone', 'whatsapp', 'email', 'instagram', 'youtube', 'address', 'batch', 'intro_video'];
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
  // The introduction video on the home page: a video from the ad library, or '' for none
  if (s.intro_video && !/^\/media\/[a-f0-9]{24}\.(mp4|webm)$/.test(s.intro_video)) throw new HttpError(400, 'Choose the introduction video from the list.');
  return s;
}

export function toObjectId(id) {
  if (typeof id !== 'string' || !ObjectId.isValid(id) || String(new ObjectId(id)) !== id) throw new HttpError(400, 'Invalid id.');
  return new ObjectId(id);
}
