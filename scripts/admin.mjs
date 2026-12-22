// Manage admin logins stored in MongoDB (collection "admins"; passwords saved as scrypt hashes).
//
//   npm run admin -- add you@example.com      create an admin, or change their password
//   npm run admin -- add you@example.com user create a "user" login (Prompts and Enquiries only)
//                                             (more logins and roles can be managed in the panel → Team)
//   npm run admin -- list                     show admin emails
//   npm run admin -- remove you@example.com   delete an admin (signs them out)
//   npm run admin -- unlock                   clear the "Too many attempts" login lockout
//   npm run admin -- 2fa you@example.com      turn on two-step login (authenticator app); run again to replace
//   npm run admin -- 2fa-off you@example.com  turn it off (e.g. lost phone)
//   npm run admin -- signout-all              end every admin session on every device
//   npm run admin -- path [word]              generate a secret address for the admin panel (ADMIN_PATH),
//                                             optionally starting with your own word: path basil → basil-k3x9…
//
// Uses MONGODB_URI / MONGODB_DB from .env.local. To manage the LIVE database, run with the
// Atlas connection string, e.g.  MONGODB_URI="mongodb+srv://..." npm run admin -- add you@example.com
// The password is typed at a hidden prompt (or read from NEW_ADMIN_PASSWORD for automation).
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { db, hashPassword, normEmail, EMAIL_RE, base32, totpCode, encryptTotp, passwordProblem, roleOf, ROLES } from '../api/_lib/core.js';

const [cmd, rawEmail, rawRole] = process.argv.slice(2);
const email = normEmail(rawEmail);

function askHidden(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) return reject(new Error('No terminal for the password prompt. Set NEW_ADMIN_PASSWORD instead.'));
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); stdout.write('\n'); resolve(value);
      } else if (ch === '\u0003') {
        stdout.write('\n'); process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function readPassword() {
  if (process.env.NEW_ADMIN_PASSWORD) return process.env.NEW_ADMIN_PASSWORD;
  const a = await askHidden('New password: ');
  const b = await askHidden('Repeat password: ');
  if (a !== b) throw new Error('Passwords do not match.');
  return a;
}

async function main() {
  if (cmd === 'path') {
    // Your own word (letters, digits, - _) plus a random part, so it is easy to recognise but not to guess.
    const word = String(rawEmail || 'console').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'console';
    const p = word + '-' + crypto.randomBytes(8).toString('hex').slice(0, Math.max(10, 16 - word.length - 1));
    console.log(`ADMIN_PATH=${p}\n\nAdd this line to .env and to Vercel → Settings → Environment Variables (live).`);
    console.log(`The admin panel will then be at  https://<your-site>/${p}/  — bookmark it and keep it private.`);
    return;
  }
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set (add it to .env or the command line).');
  const admins = (await db()).collection('admins');
  const target = process.env.MONGODB_URI.replace(/\/\/[^@]*@/, '//***@');

  if (cmd === 'list') {
    const rows = await admins.find({}, { projection: { email: 1, role: 1, created_at: 1, last_login_at: 1, totp_enabled: 1 } }).sort({ email: 1 }).toArray();
    console.log(`Admins in ${target} (${process.env.MONGODB_DB || 'aiaccounting'}):`);
    if (!rows.length) console.log('  (none — add one with: npm run admin -- add you@example.com)');
    rows.forEach((a) => console.log(`  ${a.email}   role: ${roleOf(a)}   two-step login: ${a.totp_enabled ? 'ON' : 'OFF ⚠'}   last login: ${a.last_login_at ? a.last_login_at.toISOString() : 'never'}`));
    return;
  }

  if (cmd === 'unlock') {
    const r = await (await db()).collection('login_attempts').deleteMany({});
    console.log(`Login lockout cleared (${r.deletedCount} failed attempt${r.deletedCount === 1 ? '' : 's'} removed).`);
    return;
  }

  if (cmd === 'signout-all') {
    const r = await (await db()).collection('sessions').deleteMany({});
    console.log(`Signed out everywhere (${r.deletedCount} session${r.deletedCount === 1 ? '' : 's'} ended).`);
    return;
  }

  if (!EMAIL_RE.test(email)) throw new Error('Give a valid email, e.g.  npm run admin -- ' + (cmd || 'add') + ' you@example.com');

  if (cmd === 'add') {
    if (rawRole && !ROLES.includes(rawRole)) throw new Error('Role must be "admin" or "user".');
    const password = await readPassword();
    const problem = passwordProblem(password, email);
    if (problem) throw new Error(problem);
    const now = new Date();
    // A role given on the command line is applied; otherwise an existing login keeps its role and a new one is an admin.
    const set = { email, password_hash: await hashPassword(password), updated_at: now };
    if (rawRole) set.role = rawRole;
    const r = await admins.updateOne(
      { email },
      { $set: set, $setOnInsert: rawRole ? { created_at: now, created_by: 'cli' } : { created_at: now, created_by: 'cli', role: 'admin' } },
      { upsert: true }
    );
    await (await db()).collection('sessions').deleteMany({ email });
    console.log(r.upsertedCount ? `${rawRole === 'user' ? 'User' : 'Admin'} created: ${email}. Next, turn on two-step login: npm run admin -- 2fa ${email}` : `Password changed for ${email} (their old sessions are signed out).`);
    return;
  }

  if (cmd === '2fa') {
    const admin = await admins.findOne({ email });
    if (!admin) throw new Error(`No admin with email ${email}. Create one first: npm run admin -- add ${email}`);
    const secret = base32(crypto.randomBytes(20));
    const label = encodeURIComponent('The Ai Accounting:' + email);
    console.log('\nTwo-step login for ' + email);
    console.log('1. Open Google Authenticator / Microsoft Authenticator / Authy → Add → "Enter a setup key".');
    console.log('   Account: ' + email);
    console.log('   Key:     ' + secret.match(/.{1,4}/g).join(' '));
    console.log('   (or open this link on the phone: otpauth://totp/' + label + '?secret=' + secret + '&issuer=' + encodeURIComponent('The Ai Accounting') + ')');
    if (process.stdin.isTTY) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const code = (await rl.question('2. Type the 6-digit code the app shows now: ')).replace(/\s/g, '');
      rl.close();
      const step = Math.floor(Date.now() / 30000);
      if (![step - 1, step, step + 1].some((s) => totpCode(secret, s) === code)) throw new Error('That code doesn\'t match. Nothing changed — run the command again.');
    } else {
      console.log('2. (No terminal to confirm a code: turned on directly.)');
    }
    await admins.updateOne({ email }, { $set: { totp_enabled: true, totp_secret_enc: encryptTotp(secret), updated_at: new Date() }, $unset: { totp_last_step: '' } });
    await (await db()).collection('sessions').deleteMany({ email });
    console.log(`\nTwo-step login is ON for ${email}. Sign in again with the code from the app.`);
    console.log('Keep the setup key somewhere safe (e.g. a password manager): it is the only way to add the account to a new phone.');
    return;
  }

  if (cmd === '2fa-off') {
    const r = await admins.updateOne({ email }, { $set: { totp_enabled: false, updated_at: new Date() }, $unset: { totp_secret_enc: '', totp_last_step: '' } });
    console.log(r.matchedCount ? `Two-step login is OFF for ${email}. Turn it back on soon: npm run admin -- 2fa ${email}` : `No admin with email ${email}.`);
    return;
  }

  if (cmd === 'remove') {
    await (await db()).collection('sessions').deleteMany({ email });
    const r = await admins.deleteOne({ email });
    console.log(r.deletedCount ? `Removed admin ${email}.` : `No admin with email ${email}.`);
    return;
  }

  throw new Error('Usage: npm run admin -- add <email> [admin|user]   npm run admin -- list|remove|2fa|2fa-off <email>   or   npm run admin -- unlock|signout-all|path');
}

main()
  .then(() => process.exit(0))
  .catch((e) => { console.error('Error: ' + e.message); process.exit(1); });
