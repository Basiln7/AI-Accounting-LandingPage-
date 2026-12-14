// /api/auth
//   GET     — who is signed in ({ email } or null)
//   POST    — sign in with { email, password }; sets an HttpOnly session cookie
//   DELETE  — sign out
import { handler, send, readJson, db, getSession, sessionCookie, clearCookie, checkCredentials, ipHash, HttpError } from './_lib/core.js';

const MAX_ATTEMPTS = 8; // failed logins per IP per 15 minutes (attempts expire via TTL index)

export default handler({
  async GET(req, res) {
    send(res, 200, { session: getSession(req) });
  },

  async POST(req, res) {
    const { email = '', password = '' } = await readJson(req);
    const attempts = (await db()).collection('login_attempts');
    const key = ipHash(req);
    if ((await attempts.countDocuments({ key })) >= MAX_ATTEMPTS) {
      throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.');
    }
    if (typeof email !== 'string' || typeof password !== 'string' || !checkCredentials(email, password)) {
      await attempts.insertOne({ key, at: new Date() });
      throw new HttpError(401, 'Wrong email or password.');
    }
    await attempts.deleteMany({ key });
    const e = email.trim().toLowerCase();
    send(res, 200, { session: { email: e } }, { 'Set-Cookie': sessionCookie(req, e) });
  },

  async DELETE(req, res) {
    send(res, 200, { session: null }, { 'Set-Cookie': clearCookie(req) });
  }
});
