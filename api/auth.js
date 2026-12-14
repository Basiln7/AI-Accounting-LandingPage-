// /api/auth
//   GET     — who is signed in ({ email } or null)
//   POST    — sign in with { email, password }; sets an HttpOnly session cookie
//   DELETE  — sign out
import { handler, send, readJson, db, getSession, sessionCookie, clearCookie, checkCredentials, ipHash, HttpError } from './_lib/core.js';

const MAX_ATTEMPTS = 8; // failed logins per IP per 15 minutes (attempts expire via TTL index)

export default handler({
  async GET(req, res) {
    send(res, 200, { session: await getSession(req) });
  },

  async POST(req, res) {
    const { email = '', password = '' } = await readJson(req);
    const attempts = (await db()).collection('login_attempts');
    const key = ipHash(req);
    if ((await attempts.countDocuments({ key })) >= MAX_ATTEMPTS) {
      console.warn('[auth] login blocked: too many failed attempts from this IP (unlock with: npm run admin -- unlock)');
      throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.');
    }
    const admin = typeof email === 'string' && typeof password === 'string' && password.length <= 200
      ? await checkCredentials(email, password)
      : null;
    if (!admin) {
      await attempts.insertOne({ key, at: new Date() });
      throw new HttpError(401, 'Wrong email or password.');
    }
    await attempts.deleteMany({ key });
    await (await db()).collection('admins').updateOne({ _id: admin._id }, { $set: { last_login_at: new Date() } });
    send(res, 200, { session: { email: admin.email } }, { 'Set-Cookie': sessionCookie(req, admin) });
  },

  async DELETE(req, res) {
    send(res, 200, { session: null }, { 'Set-Cookie': clearCookie(req) });
  }
});
