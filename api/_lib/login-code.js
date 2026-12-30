// The second step of signing in to the admin panel, for logins without an authenticator app: a 6-digit code by email.
// It is on by itself as soon as email sending works (Admin → Site settings → Email notifications).
//
//   • the code is made and sent only after the right password, and works once, for 10 minutes
//   • 5 wrong tries end a code; a new one can be asked for after a minute, at most 5 an hour
//   • only a keyed hash is stored, and the code is never in the subject, the mail log or the server log
//   • if the email can't be sent nobody gets in without it. Way back in when the mail service itself is broken:
//     EMAIL_2FA=off in the server's .env, restart, repair the email settings, take the line out again
import crypto from 'node:crypto';
import { db, config, HttpError } from './core.js';
import { smtpDoc, sendMail } from './mail.js';
import { renderEmail } from './mail-template.js';

const MINUTES = 10, MAX_TRIES = 5, GAP_MS = 60e3, PER_HOUR = 5;
const col = async () => (await db()).collection('login_codes');   // one document per login; removed by itself after 2 hours

const hash = (admin, code) => {
  const { secret } = config();
  if (secret.length < 32) throw new HttpError(500, 'Server is not configured (SESSION_SECRET must be 32+ characters).');
  return crypto.createHmac('sha256', secret).update(`login-code-v1:${admin._id}:${code}`).digest('hex');
};
const usable = (s) => !!(s && s.enabled && s.host && s.from_email);

/** Do logins without an authenticator app need an emailed code? */
export async function emailCodeOn() {
  return (process.env.EMAIL_2FA || '').trim().toLowerCase() !== 'off' && usable(await smtpDoc());
}

/** "anjali@gmail.com" → "a•••@gmail.com" */
export const maskEmail = (e) => String(e).replace(/^(.).*(?=@)/, '$1•••');

/** Emails a new code. Within a minute of the last one nothing is sent: that code still works. */
export async function sendLoginCode(admin) {
  const c = await col(), now = new Date();
  const before = await c.findOne({ _id: admin._id });
  const sends = ((before && before.sends) || []).filter((d) => now - d < 3600e3);
  if (before && before.hash && now - before.sent_at < GAP_MS && before.tries < MAX_TRIES) return { again: true };
  if (sends.length >= PER_HOUR) throw new HttpError(429, 'Too many codes were asked for. Try again in an hour.');

  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  const mine = hash(admin, code);
  try {
    // Only if nobody else made one since we looked (two clicks at once): otherwise theirs is on its way
    const r = await c.updateOne({ _id: admin._id, sent_at: before ? before.sent_at : null }, {
      $set: { hash: mine, tries: 0, sent_at: now, expires_at: new Date(now.getTime() + MINUTES * 60e3), purge_at: new Date(now.getTime() + 2 * 3600e3), sends: [...sends, now] }
    }, { upsert: !before });
    if (!r.matchedCount && !r.upsertedCount) return { again: true };
  } catch (e) { if (e.code === 11000) return { again: true }; throw e; }

  const mail = renderEmail({
    preheader: 'Use this code to finish signing in.', badge: 'Admin sign-in', title: 'Your sign-in code',
    intro: `Type this code on the sign-in page. It works once, for ${MINUTES} minutes.`,
    rows: [['Code', code.slice(0, 3) + ' ' + code.slice(3)]],
    note: 'Not you? Then someone knows your password: change it now with "My password" in the admin panel. Never give this code to anyone.',
    footer: 'Sent because someone typed the right password for your admin login.'
  });
  try { await sendMail(await smtpDoc(), { to: admin.email, subject: 'Your sign-in code – The Ai Accounting', ...mail }, { kind: 'login_code' }); }
  catch (e) {
    await c.updateOne({ _id: admin._id, hash: mine }, { $unset: { hash: '' } });   // never arrived: may be asked for again at once
    console.error('[auth] sign-in code could not be sent:', e.message);
    throw new HttpError(502, 'We could not email your sign-in code. Try again in a minute.');
  }
  return { again: false };
}

/** Every try is counted before it is compared, so many guesses at once don't get more than 5. */
export async function checkLoginCode(admin, code) {
  code = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) return false;
  const c = await col();
  const row = await c.findOneAndUpdate({ _id: admin._id, hash: { $type: 'string' }, expires_at: { $gt: new Date() }, tries: { $lt: MAX_TRIES } }, { $inc: { tries: 1 } }, { returnDocument: 'after' });
  if (!row || !crypto.timingSafeEqual(Buffer.from(row.hash), Buffer.from(hash(admin, code)))) return false;
  return (await c.updateOne({ _id: admin._id, hash: row.hash }, { $unset: { hash: '' } })).modifiedCount === 1;   // works once
}
