// /api/auth
//   GET     — who is signed in ({ id, email, name, role, two_factor } or null); ?devices=1 — where this login is signed in
//   POST    — sign in with { email, password, code?, remember? }; sets an HttpOnly session cookie.
//             remember: true keeps this device signed in until it signs out or isn't used for 90 days (else 12 hours)
//             Right password but no code yet → 202 { need: 'email_code', to }: a code was emailed, send it all again with the code
//   PUT     — change your own password { current_password, password }; other devices are signed out
//   DELETE  — sign out (ends the session on the server); ?device=<id> or ?device=others signs out other devices of this login
//
// Defences, in order: only the panel at the secret ADMIN_PATH may try to sign in (everyone else gets a 404,
// as if this endpoint didn't exist) → per-IP and per-account limits (the attempt is recorded BEFORE it is
// checked, so parallel guesses are counted too) → scrypt password → TOTP code if the admin has an authenticator app,
// else a code by email (_lib/login-code.js).
import crypto from 'node:crypto';
import {
  handler, send, readJson, db, query, getSession, createSession, endSession, renewedCookie, isRemembered, listDevices, endDevice, clearCookie, checkCredentials, verifyTotp,
  ipHash, normEmail, fromAdminPanel, logSafe, HttpError, requireAdmin, sessionInfo, verifyPassword, hashPassword, passwordProblem
} from './_lib/core.js';
import { emailCodeOn, sendLoginCode, checkLoginCode, maskEmail } from './_lib/login-code.js';

const WINDOW_MS = 15 * 60 * 1000;   // attempts expire after 15 minutes (TTL index)
const PER_IP_ACCOUNT = 8;           // failed logins per IP for one email address
const PER_IP = 40;                  // …and for all addresses together (an office shares one IP: one person's mistakes must not block another)
const PER_ACCOUNT = 20;             // failed logins per admin email, from all IPs together (botnets)
const accountKey = (email) => 'acct:' + crypto.createHash('sha256').update(normEmail(email)).digest('hex').slice(0, 32);
const FAIL = 'Wrong email, password or code.';

export default handler({
  async GET(req, res) {
    if (query(req).get('devices')) return send(res, 200, { devices: await listDevices(req, (await requireAdmin(req)).email) });
    const s = await getSession(req);
    const cookie = s && await renewedCookie(req);
    send(res, 200, { session: s && { ...s, two_factor: s.two_factor || await emailCodeOn() } }, cookie ? { 'Set-Cookie': cookie } : {});
  },

  async POST(req, res) {
    if (!fromAdminPanel(req)) throw new HttpError(404, 'Not found.');
    const { email = '', password = '', code = '', remember = false } = await readJson(req);
    const ok = typeof email === 'string' && typeof password === 'string' && typeof code === 'string' && typeof remember === 'boolean' &&
      email.length <= 200 && password.length <= 200 && code.length <= 12;
    if (!ok) throw new HttpError(400, 'Invalid form data.');

    const attempts = (await db()).collection('login_attempts');
    const ip = ipHash(req), acct = accountKey(email), now = new Date();
    // Record first, then count: 30 simultaneous guesses are all counted, so at most PER_IP_ACCOUNT get checked.
    const { insertedId } = await attempts.insertOne({ key: ip, acct, at: now });
    const since = new Date(now.getTime() - WINDOW_MS);
    const mine = { key: ip, acct, at: { $gt: since } };
    const [byPair, byIp, byAcct] = await Promise.all([
      attempts.countDocuments(mine),
      attempts.countDocuments({ key: ip, at: { $gt: since } }),
      attempts.countDocuments({ acct, at: { $gt: since } })
    ]);
    const blocked = async (why, filter, limit) => {
      // A refused request doesn't count as another attempt, so an attack can't extend the lockout on its own.
      await attempts.deleteOne({ _id: insertedId });
      console.warn(`[auth] login blocked: too many attempts (${why}). Unlock with: npm run admin -- unlock`);
      // Free again when so many of the counted attempts are older than 15 minutes that the next one fits
      const nth = await attempts.find({ ...filter, at: { $gt: since } }).sort({ at: -1 }).skip(limit - 1).limit(1).next();
      const min = Math.max(1, Math.ceil(((nth ? nth.at.getTime() : now.getTime()) + WINDOW_MS - Date.now()) / 60e3));
      return new HttpError(429, `Too many attempts with this email. Check that the email is right, or try again in ${min} minute${min === 1 ? '' : 's'}.`);
    };
    if (byPair > PER_IP_ACCOUNT) throw await blocked('this IP and email', { key: ip, acct }, PER_IP_ACCOUNT);
    if (byIp > PER_IP) throw await blocked('this IP', { key: ip }, PER_IP);

    const admin = await checkCredentials(email, password);
    const byEmail = !!admin && !admin.totp_enabled && await emailCodeOn();
    // Account under attack from many IPs: only an admin with two-step login can still get in (right password
    // AND a fresh code). Without 2FA the account stays locked; with it, attackers can't lock the real admin out.
    if (byAcct > PER_ACCOUNT && !(admin && (admin.totp_enabled || byEmail))) throw await blocked('account ' + logSafe(email), { acct }, PER_ACCOUNT);
    let good = !!admin;
    if (admin && admin.totp_enabled) {
      good = await verifyTotp(admin, code);
      if (!good) console.warn(`[auth] login failed: wrong or reused 2FA code for ${logSafe(admin.email)}`);
    } else if (byEmail) {
      if (!code.trim()) {
        const { again } = await sendLoginCode(admin);
        await attempts.deleteMany({ key: ip, acct });   // the password was right: earlier typing mistakes don't count any more
        return send(res, 202, { need: 'email_code', to: maskEmail(admin.email), again });
      }
      good = await checkLoginCode(admin, code);
      if (!good) {
        console.warn(`[auth] login failed: wrong or old email code for ${logSafe(admin.email)}`);
        throw new HttpError(401, 'That code is wrong or too old. Check the newest email, or ask for a new code.');
      }
    } else if (admin && process.env.REQUIRE_2FA === '1') {
      good = false;
      console.warn(`[auth] login refused: REQUIRE_2FA is on and ${logSafe(admin.email)} has no 2FA — run: npm run admin -- 2fa ${logSafe(admin.email)}`);
    }
    // One message for every failure: it never reveals which part (email, password or code) was wrong.
    // The number of tries left is the same for addresses that don't exist, so it gives nothing away either.
    const left = PER_IP_ACCOUNT - byPair;
    if (!good) throw new HttpError(401, FAIL + (left <= 4 ? left > 0 ? ` ${left} ${left === 1 ? 'try' : 'tries'} left. Check the email address too.` : ' That was the last try for now.' : ''));

    // Success: this attempt and earlier failures for this account no longer count.
    await attempts.deleteMany({ $or: [{ _id: insertedId }, { acct }] });
    await (await db()).collection('admins').updateOne({ _id: admin._id }, { $set: { last_login_at: now } });
    await endSession(req);   // signing in again in the same browser replaces its old session
    send(res, 200, { session: { ...sessionInfo(admin), two_factor: !!admin.totp_enabled || byEmail } }, { 'Set-Cookie': await createSession(req, admin, remember) });
  },

  async PUT(req, res) {
    const me = await requireAdmin(req);
    const { current_password = '', password = '' } = await readJson(req);
    if (typeof current_password !== 'string' || current_password.length > 200) throw new HttpError(400, 'Invalid form data.');
    const admins = (await db()).collection('admins');
    const admin = await admins.findOne({ email: me.email });
    if (!admin || !(await verifyPassword(current_password, admin.password_hash))) {
      console.warn(`[auth] password change refused: wrong current password for ${logSafe(me.email)}`);
      throw new HttpError(400, 'Your current password is wrong.');
    }
    const problem = passwordProblem(password, admin.email);
    if (problem) throw new HttpError(400, problem);
    if (password === current_password) throw new HttpError(400, 'Choose a password different from the current one.');
    const password_hash = await hashPassword(password), remember = await isRemembered(req);
    await admins.updateOne({ _id: admin._id }, { $set: { password_hash, updated_at: new Date() } });
    // Every session (other devices too) is tied to the old password; give this browser a fresh one.
    await (await db()).collection('sessions').deleteMany({ email: admin.email });
    console.log(`[auth] ${logSafe(admin.email)} changed their password`);
    send(res, 200, { session: sessionInfo({ ...admin, password_hash }) }, { 'Set-Cookie': await createSession(req, { ...admin, password_hash }, remember) });
  },

  async DELETE(req, res) {
    const device = query(req).get('device');
    if (device !== null) {
      const me = await requireAdmin(req);
      const n = await endDevice(req, me.email, device);
      if (!n && device !== 'others') throw new HttpError(404, 'That device is already signed out.');
      console.log(`[auth] ${logSafe(me.email)} signed out ${n} other device${n === 1 ? '' : 's'}`);
      return send(res, 200, { signed_out: n });
    }
    await endSession(req);
    send(res, 200, { session: null }, { 'Set-Cookie': clearCookie(req) });
  }
});
