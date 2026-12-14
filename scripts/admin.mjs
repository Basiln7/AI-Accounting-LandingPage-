// Manage admin logins stored in MongoDB (collection "admins"; passwords saved as scrypt hashes).
//
//   npm run admin -- add you@example.com      create an admin, or change their password
//   npm run admin -- list                     show admin emails
//   npm run admin -- remove you@example.com   delete an admin (signs them out)
//   npm run admin -- unlock                   clear the "Too many attempts" login lockout
//
// Uses MONGODB_URI / MONGODB_DB from .env.local. To manage the LIVE database, run with the
// Atlas connection string, e.g.  MONGODB_URI="mongodb+srv://..." npm run admin -- add you@example.com
// The password is typed at a hidden prompt (or read from NEW_ADMIN_PASSWORD for automation).
import { db, hashPassword, normEmail, EMAIL_RE } from '../api/_lib/core.js';

const [cmd, rawEmail] = process.argv.slice(2);
const email = normEmail(rawEmail);
const MIN_LENGTH = 10;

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
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set (add it to .env.local or the command line).');
  const admins = (await db()).collection('admins');
  const target = process.env.MONGODB_URI.replace(/\/\/[^@]*@/, '//***@');

  if (cmd === 'list') {
    const rows = await admins.find({}, { projection: { email: 1, created_at: 1, last_login_at: 1 } }).sort({ email: 1 }).toArray();
    console.log(`Admins in ${target} (${process.env.MONGODB_DB || 'aiaccounting'}):`);
    if (!rows.length) console.log('  (none — add one with: npm run admin -- add you@example.com)');
    rows.forEach((a) => console.log(`  ${a.email}   last login: ${a.last_login_at ? a.last_login_at.toISOString() : 'never'}`));
    return;
  }

  if (cmd === 'unlock') {
    const r = await (await db()).collection('login_attempts').deleteMany({});
    console.log(`Login lockout cleared (${r.deletedCount} failed attempt${r.deletedCount === 1 ? '' : 's'} removed).`);
    return;
  }

  if (!EMAIL_RE.test(email)) throw new Error('Give a valid email, e.g.  npm run admin -- ' + (cmd || 'add') + ' you@example.com');

  if (cmd === 'add') {
    const password = await readPassword();
    if (password.length < MIN_LENGTH) throw new Error(`Password must be at least ${MIN_LENGTH} characters.`);
    if (password.toLowerCase().includes(email.split('@')[0])) throw new Error('Password must not contain the email name.');
    const now = new Date();
    const r = await admins.updateOne(
      { email },
      { $set: { email, password_hash: await hashPassword(password), updated_at: now }, $setOnInsert: { created_at: now } },
      { upsert: true }
    );
    console.log(r.upsertedCount ? `Admin created: ${email}` : `Password changed for ${email} (their old sessions are signed out).`);
    return;
  }

  if (cmd === 'remove') {
    const r = await admins.deleteOne({ email });
    console.log(r.deletedCount ? `Removed admin ${email}.` : `No admin with email ${email}.`);
    return;
  }

  throw new Error('Usage: npm run admin -- add|list|remove [email]   or   npm run admin -- unlock');
}

main()
  .then(() => process.exit(0))
  .catch((e) => { console.error('Error: ' + e.message); process.exit(1); });
