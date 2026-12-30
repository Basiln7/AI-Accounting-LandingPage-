// Tests for two protections: the emailed sign-in code, and one phone number used with different email addresses.
//   npm run test:security      own throwaway database, own server, a pretend mail server and a pretend LMS; nothing real is touched
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const [WEB, SMTP, LMS] = [5371, 5372, 5373], B = `http://localhost:${WEB}`, PANEL = 'security-test-panel-01';
const PASSWORD = 'Sec-' + crypto.randomBytes(9).toString('hex'), BOSS = 'boss@example.com', APP = 'app@example.com';
Object.assign(process.env, {
  NODE_ENV: '', VERCEL: '', MONGODB_URI: 'mongodb://127.0.0.1:27017', MONGODB_DB: 'aiaccounting_security_' + process.pid, SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
  ADMIN_PATH: PANEL, HOST: '127.0.0.1', PORT: String(WEB), TRUST_PROXY: '1', REQUIRE_2FA: '', EMAIL_2FA: '', SITE_URL: '', ALLOW_PRIVATE_WEBHOOKS: '1', DISPATCH_EVERY_MINUTES: '0',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', R2_ACCOUNT_ID: '', R2_ACCESS_KEY_ID: '', R2_SECRET_ACCESS_KEY: '', R2_BUCKET: '',
  LMS_URL: `http://localhost:${LMS}`, LMS_WEBHOOK_KEY: 'test:' + crypto.randomBytes(16).toString('hex'), LMS_COURSE_CODE: 'c1'
});

/* ---------- Pretend mail server and LMS ---------- */
const mails = [], given = []; let refuse = false;
const smtp = net.createServer((s) => {
  let buf = '', data = null, to = '';
  s.on('error', () => {}); s.write('220 test\r\n');
  s.on('data', (c) => {
    buf += c;
    for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
      const l = buf.slice(0, i); buf = buf.slice(i + 2);
      if (data !== null) { if (l === '.') { mails.push({ to, raw: data.replace(/=\r?\n/g, '') }); data = null; s.write('250 ok\r\n'); } else data += l + '\n'; continue; }
      if (/^RCPT/i.test(l)) { to = (l.match(/<(.+?)>/) || [])[1]; s.write(refuse ? '550 no\r\n' : '250 ok\r\n'); }
      else if (/^DATA/i.test(l)) { data = ''; s.write('354 go\r\n'); }
      else if (/^QUIT/i.test(l)) { s.write('221 bye\r\n'); s.end(); }
      else s.write('250 ok\r\n');
    }
  });
}).listen(SMTP, '127.0.0.1');
const lms = http.createServer(async (q, s) => {
  let b = ''; for await (const c of q) b += c; b = JSON.parse(b || '{}');
  if (b.student) given.push(b.student.email);
  s.setHeader('content-type', 'application/json');
  s.end(JSON.stringify(b.student ? { student: { created: true }, enrollments: [{ status: 'ACTIVE' }] } : { status: 'link', url: 'http://localhost/x' }));
}).listen(LMS);

const core = await import('../api/_lib/core.js');
const d = await core.db(), hash = await core.hashPassword(PASSWORD), secret = core.base32(crypto.randomBytes(20));
await d.collection('admins').insertMany([
  { email: BOSS, role: 'admin', password_hash: hash, created_at: new Date() },
  { email: APP, role: 'admin', password_hash: hash, totp_enabled: true, totp_secret_enc: core.encryptTotp(secret), created_at: new Date() }
]);
const srv = spawn(process.execPath, ['scripts/server.mjs'], { stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; srv.stdout.on('data', (c) => { log += c; }); srv.stderr.on('data', (c) => { log += c; });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 150; i++) { if (await fetch(B + '/healthz').then((r) => r.ok, () => false)) break; await wait(100); }

let n = 1; const ip = () => `198.51.${100 + Math.floor(n / 250)}.${n++ % 250}`;
const call = async (method, path, body, { cookie, from = ip(), headers = {} } = {}) => {
  const r = await fetch(B + '/api/' + path, { method, headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch', 'x-forwarded-for': from, ...(cookie ? { cookie } : {}), ...headers }, body: body && JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => null), cookie: (r.headers.get('set-cookie') || '').split(';')[0], age: Number((r.headers.get('set-cookie') || '').match(/Max-Age=(\d+)/)?.[1] ?? -1) };
};
const login = (code, { email = BOSS, password = PASSWORD, from } = {}) => call('POST', 'auth', { email, password, code }, { from, headers: { 'x-admin-path': PANEL } });
const codeIn = (m) => m.raw.match(/Code: (\d{3}) (\d{3})/).slice(1).join('');
const codes = () => mails.filter((m) => m.to === BOSS && /sign-in code/i.test(m.raw));
const later = (ms = 61e3) => d.collection('login_codes').updateMany({}, [{ $set: { sent_at: { $subtract: ['$sent_at', ms] } } }]);
const reset = () => Promise.all([d.collection('login_codes').deleteMany({}), d.collection('login_attempts').deleteMany({})]);
let ok = 0, bad = 0;
const test = async (name, fn) => { try { await fn(); ok++; console.log('  ✓ ' + name); } catch (e) { bad++; console.log('  ✗ ' + name + '\n      ' + e.message); } };

try {
  console.log('Sign-in code by email');
  await test('no email set up yet: the password alone still works (nobody is locked out)', async () => { const r = await login(''); assert.equal(r.status, 200); assert.equal(r.data.session.two_factor, false); });
  await d.collection('settings').insertOne({ _id: 'smtp', enabled: true, host: '127.0.0.1', port: SMTP, security: 'none', from_email: 'site@example.com', notify_to: ['team@example.com'] });
  let first;
  await test('right password: no session, a code is emailed, the address is masked', async () => {
    const r = await login(''); assert.equal(r.status, 202); assert.equal(r.cookie, ''); assert.deepEqual(r.data, { need: 'email_code', to: 'b•••@example.com', again: false });
    assert.equal(codes().length, 1); first = codeIn(codes()[0]);
  });
  await test('wrong password: no code is sent, and the answer gives nothing away', async () => { const r = await login('', { password: 'wrong-password-1' }); assert.equal(r.status, 401); assert.equal(codes().length, 1); });
  await test('the code with a wrong password does not work', async () => assert.equal((await login(first, { password: 'wrong-password-1' })).status, 401));
  await test('the right code signs in, also typed with a space', async () => {
    const r = await login(first.slice(0, 3) + ' ' + first.slice(3)); assert.equal(r.status, 200); assert.equal(r.data.session.two_factor, true);
    assert.equal((await call('GET', 'leads', null, { cookie: r.cookie })).status, 200);
    assert.equal((await call('GET', 'admins', null, { cookie: r.cookie })).data.email_code, true);
  });
  await test('the same code does not work twice', async () => assert.equal((await login(first)).status, 401));
  await test('asked again within a minute: no second email, the first code still works', async () => {
    await reset(); await login(''); const count = codes().length, r = await login(''); assert.equal(r.data.again, true); assert.equal(codes().length, count);
    assert.equal((await login(codeIn(codes().at(-1)))).status, 200);
  });
  await test('a new code replaces the old one', async () => {
    await reset(); await login(''); const old = codeIn(codes().at(-1)); await later(); await login(''); const now = codeIn(codes().at(-1));
    if (old !== now) assert.equal((await login(old)).status, 401); assert.equal((await login(now)).status, 200);
  });
  await test('40 guesses at once from many addresses: 5 are checked, then even the right code is refused', async () => {
    await reset(); await login(''); const right = codeIn(codes().at(-1));
    const guesses = Array.from({ length: 40 }, (_, i) => String((Number(right) + i + 1) % 1e6).padStart(6, '0'));
    const r = await Promise.all(guesses.map((g) => login(g))); assert.ok(r.every((x) => x.status === 401));
    assert.equal((await d.collection('login_codes').findOne({})).tries, 5); assert.equal((await login(right)).status, 401);
  });
  await test('a code older than 10 minutes is refused', async () => {
    await reset(); await login(''); await d.collection('login_codes').updateMany({}, { $set: { expires_at: new Date(Date.now() - 1000) } });
    assert.equal((await login(codeIn(codes().at(-1)))).status, 401);
  });
  await test('at most 5 codes an hour', async () => { await reset(); const s = []; for (let i = 0; i < 6; i++) { s.push((await login('')).status); await later(); } assert.deepEqual(s, [202, 202, 202, 202, 202, 429]); });
  await test('two clicks at the same moment send one email', async () => { await reset(); const c = codes().length; const r = await Promise.all([login(''), login(''), login('')]); assert.ok(r.every((x) => x.status === 202)); assert.equal(codes().length, c + 1); });
  await test('mail server refuses: nobody gets in without the code, and it can be tried again at once', async () => {
    await reset(); refuse = true; assert.equal((await login('')).status, 502); refuse = false; assert.equal((await login('')).status, 202);
  });
  await test('strangers without the password cannot lock an admin out', async () => {
    await reset(); await Promise.all(Array.from({ length: 30 }, () => login('', { password: 'wrong-password-1' })));
    assert.equal((await login('')).status, 202); assert.equal((await login(codeIn(codes().at(-1)))).status, 200);
  });
  await test('a login with an authenticator app uses the app, not email', async () => {
    const c = mails.length; assert.equal((await login('', { email: APP })).status, 401);
    assert.equal((await login(core.totpCode(secret, Math.floor(Date.now() / 30000)), { email: APP })).status, 200); assert.equal(mails.length, c);
  });
  await test('the code is stored nowhere readable: not in the mail log, the database or the server log', async () => {
    await reset(); await login(''); const code = codeIn(codes().at(-1)), all = JSON.stringify([await d.collection('mail_log').find().toArray(), await d.collection('login_codes').find().toArray()]) + log;
    assert.ok(!all.includes(`"${code}"`) && !all.includes(code.slice(0, 3) + ' ' + code.slice(3)) && !log.includes(code));
  });

  await test('mistakes with a wrong email address do not block the right one from the same connection', async () => {
    await reset(); const from = ip(), s = [];
    for (let i = 0; i < 9; i++) s.push(await login('', { email: 'typo@example.com', from }));
    assert.deepEqual(s.map((x) => x.status), [...Array(8).fill(401), 429]); assert.match(s[4].data.error, /3 tries left/); assert.match(s[8].data.error, /Check that the email is right, or try again in 1[45] minutes/);
    assert.equal((await login('', { from })).status, 202); assert.equal((await login(codeIn(codes().at(-1)), { from })).status, 200);
  });
  await test('tries left and the block look the same for an address that exists', async () => {
    await reset(); const from = ip(), s = []; for (let i = 0; i < 9; i++) s.push(await login('', { password: 'wrong-password-1', from }));
    assert.deepEqual(s.map((x) => x.status), [...Array(8).fill(401), 429]); assert.match(s[4].data.error, /3 tries left/);
  });
  await test('the right password forgives earlier mistakes', async () => {
    await reset(); const from = ip(); for (let i = 0; i < 7; i++) await login('', { password: 'wrong-password-1', from });
    assert.equal((await login('', { from })).status, 202); const right = codeIn(codes().at(-1));
    assert.equal((await login(right === '000000' ? '111111' : '000000', { from })).status, 401);
    assert.equal((await login(right, { from })).status, 200);
  });
  await test('one connection still cannot try many addresses: 40 in all, also at the same moment', async () => {
    await reset(); const from = ip(), r = await Promise.all(Array.from({ length: 70 }, (_, i) => login('', { email: 'a' + i + '@example.com', from })));
    assert.ok(r.filter((x) => x.status === 401).length <= 40); assert.ok(r.filter((x) => x.status === 429).length >= 30);
  });

  console.log('One phone number, different email addresses');
  await reset(); await login('');
  const cookie = (await login(codeIn(codes().at(-1)))).cookie, admin = (m, p, b) => call(m, p, b, { cookie });
  const L = d.collection('leads');
  const send = async (phone, email, name = 'Rahul Nair', more = {}) => { const r = await call('POST', 'leads', { name, phone, email, consent: true, plan: 'Recorded course', ...more }); assert.equal(r.status, 201); assert.deepEqual(r.data, { ok: true }); return L.findOne({ phone_key: core.phoneKey(phone) }); };
  const settle = async () => { await wait(700); return given.splice(0); };
  await test('another email: name and email stay, the other one waits, the team email warns', async () => {
    await send('9847000001', 'rahul@example.com'); const l = await send('9847000001', 'thief@example.com', 'Thief', { message: 'hello' });
    assert.equal(l.email, 'rahul@example.com'); assert.equal(l.name, 'Rahul Nair'); assert.deepEqual(l.email_check, ['thief@example.com']); assert.equal(l.message, 'hello'); assert.equal(l.submission_count, 2);
    await wait(500); assert.ok(mails.some((m) => m.to === 'team@example.com' && /CHECK THE EMAIL/.test(m.raw)));
  });
  const one = await L.findOne({ email: 'rahul@example.com' });
  await test('Enrolled is refused until the team has checked, and the LMS gets nothing', async () => {
    const r = await admin('PATCH', 'leads?id=' + one._id, { status: 'enrolled' }); assert.equal(r.status, 409); assert.match(r.data.error, /different email/);
    assert.deepEqual(await settle(), []); assert.equal((await L.findOne({ _id: one._id })).status, 'new');
    assert.equal((await admin('PATCH', 'leads?id=' + one._id, { status: 'contacted', notes: 'called' })).status, 200);
  });
  await test('only a signed-in person can confirm, and only an address that was given', async () => {
    assert.equal((await call('PATCH', 'leads?id=' + one._id, { confirm_email: 'thief@example.com' })).status, 401);
    assert.equal((await admin('PATCH', 'leads?id=' + one._id, { confirm_email: 'other@example.com' })).status, 409);
    assert.equal((await admin('PATCH', 'leads?id=' + one._id, { confirm_email: { $ne: '' } })).status, 400);
  });
  await test('confirmed: then Enrolled opens the course for that address only', async () => {
    assert.equal((await admin('PATCH', 'leads?id=' + one._id, { confirm_email: 'rahul@example.com' })).status, 200);
    assert.equal((await admin('PATCH', 'leads?id=' + one._id, { status: 'enrolled' })).status, 200); assert.deepEqual(await settle(), ['rahul@example.com']);
  });
  await test('enrolled student, stranger sends the form: nothing changes, "Give access" and the login link are blocked', async () => {
    const l = await send('9847000001', 'thief@example.com', 'Thief'); assert.equal(l.email, 'rahul@example.com'); assert.equal(l.name, 'Rahul Nair'); assert.equal(l.status, 'enrolled');
    for (const a of ['give', 'link']) assert.equal((await admin('POST', `lms?action=${a}&lead=${one._id}`, {})).status, 409);
    assert.deepEqual(await settle(), []);
    await admin('PATCH', 'leads?id=' + one._id, { confirm_email: 'rahul@example.com' }); assert.equal((await admin('POST', `lms?action=link&lead=${one._id}`, {})).status, 200);
  });
  await test('the student corrected a typing mistake: the team picks the new address', async () => {
    await send('9847000002', 'anjali@gmial.example'); const l = await send('9847000002', 'anjali@gmail.example', 'Anjali');
    assert.equal((await admin('PATCH', 'leads?id=' + l._id, { confirm_email: 'anjali@gmail.example' })).status, 200);
    await admin('PATCH', 'leads?id=' + l._id, { status: 'enrolled' }); assert.deepEqual(await settle(), ['anjali@gmail.example']);
  });
  await test('no email the first time: a later one is saved, but must be confirmed', async () => {
    await send('9847000003', ''); const l = await send('9847000003', 'new@example.com'); assert.equal(l.email, 'new@example.com'); assert.deepEqual(l.email_check, ['new@example.com']);
    assert.equal((await admin('PATCH', 'leads?id=' + l._id, { status: 'enrolled' })).status, 409);
  });
  await test('same email again (capitals too), or none: works as before, no question asked', async () => {
    await send('9847000004', 'same@example.com'); await send('9847000004', 'SAME@example.com', 'Rahul N'); const l = await send('9847000004', '', 'Rahul K');
    assert.equal(l.email_check, undefined); assert.equal(l.name, 'Rahul K'); assert.equal((await admin('PATCH', 'leads?id=' + l._id, { status: 'enrolled' })).status, 200); assert.deepEqual(await settle(), ['same@example.com']);
  });
  await test('10 forms at once with one number and different emails: one enquiry, all addresses kept for the check', async () => {
    const r = await Promise.all(Array.from({ length: 10 }, (_, i) => call('POST', 'leads', { name: 'P', phone: '9847000005', email: `p${i}@example.com`, consent: true }))); const done = r.filter((x) => x.status === 201).length;
    assert.equal(done, 10); const l = await L.findOne({ phone_key: '+919847000005' }); assert.equal(await L.countDocuments({ phone_key: '+919847000005' }), 1); assert.equal(l.submission_count, 10); assert.equal(l.email_check.length, 9);
  });

  console.log('Keep me signed in');
  await d.collection('settings').deleteOne({ _id: 'smtp' }); await reset(); await d.collection('sessions').deleteMany({});
  const S = d.collection('sessions'), DAY = 86400, PHONE = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/143.0 Mobile Safari/537.36', PC = 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/143.0 Safari/537.36 Edg/143.0';
  const enter = (remember, ua, opt = {}) => call('POST', 'auth', { email: opt.email || BOSS, password: PASSWORD, code: opt.code || '', ...(remember === undefined ? {} : { remember }) }, { cookie: opt.cookie, headers: { 'x-admin-path': PANEL, 'user-agent': ua } });
  const who = async (cookie) => { const r = await call('GET', 'auth', null, { cookie }); return { ...r, in: !!r.data.session }; };
  const idOf = (cookie) => crypto.createHash('sha256').update(cookie.split('=')[1].split('.')[0]).digest('hex');
  const days = async (cookie) => ((await S.findOne({ _id: idOf(cookie) })).expires_at - Date.now()) / 864e5;
  let phone, pc;
  await test('ticked: 90 days; not ticked or an old page: 12 hours; anything but yes/no refused', async () => {
    phone = await enter(true, PHONE); pc = await enter(false, PC); const old = await enter(undefined, PC);
    assert.equal(phone.age, 90 * DAY); assert.equal(pc.age, DAY / 2); assert.equal(old.age, DAY / 2); assert.ok(await days(phone.cookie) > 89.9); assert.ok(await days(pc.cookie) < 0.51);
    assert.equal((await enter('yes', PC)).status, 400); await call('DELETE', 'auth', null, { cookie: old.cookie });
  });
  await test('using it starts the 90 days again, in the database and in the browser; the 12-hour one is never extended', async () => {
    const back = { $set: { last_seen: new Date(Date.now() - 80 * 864e5), expires_at: new Date(Date.now() + 10 * 864e5) } };
    await S.updateOne({ _id: idOf(phone.cookie) }, back);
    const r = await who(phone.cookie); assert.ok(r.in); assert.equal(r.age, 90 * DAY); assert.equal(r.cookie, phone.cookie); assert.ok(await days(phone.cookie) > 89.9);
    const p = await who(pc.cookie); assert.ok(p.in); assert.equal(p.age, -1); assert.ok(await days(pc.cookie) < 0.51);
  });
  await test('not used for 90 days: password needed again', async () => { const o = await enter(true, PHONE); await S.updateOne({ _id: idOf(o.cookie) }, { $set: { expires_at: new Date(Date.now() - 1000) } }); assert.equal((await who(o.cookie)).in, false); await S.deleteOne({ _id: idOf(o.cookie) }); });
  await test('device list: names, this device first, no secrets', async () => {
    const r = await call('GET', 'auth?devices=1', null, { cookie: pc.cookie }); assert.equal(r.status, 200);
    assert.deepEqual(r.data.devices.map((x) => [x.device, x.current, x.remember]), [['Edge on Windows', true, false], ['Chrome on Android', false, true]]);
    assert.ok(!JSON.stringify(r.data).match(/ip_hash|"pw"|email/)); assert.equal((await call('GET', 'auth?devices=1')).status, 401);
  });
  await test('a device id from the list does not work as a login', async () => { const [name] = pc.cookie.split('='); assert.equal((await who(name + '=' + idOf(phone.cookie) + '.' + 'x'.repeat(43))).in, false); });
  await test('nobody can sign out devices of another login, or without a session', async () => {
    const o = await enter(false, PC, { email: APP, code: core.totpCode(secret, Math.floor(Date.now() / 30000) + 1) }); assert.equal(o.status, 200, 'app login');
    assert.equal((await call('DELETE', 'auth?device=' + idOf(phone.cookie), null, { cookie: o.cookie })).status, 404); assert.equal((await call('DELETE', 'auth?device=others', null, { cookie: o.cookie })).data.signed_out, 0);
    assert.equal((await call('DELETE', 'auth?device=' + idOf(phone.cookie))).status, 401); assert.ok((await who(phone.cookie)).in);
  });
  await test('lost phone: signed out from the computer at once, the computer stays signed in', async () => { assert.equal((await call('DELETE', 'auth?device=' + idOf(phone.cookie), null, { cookie: pc.cookie })).status, 200); assert.equal((await who(phone.cookie)).in, false); assert.ok((await who(pc.cookie)).in); });
  await test('all other devices at once', async () => { const a = await enter(true, PHONE), b = await enter(true, PHONE); assert.equal((await call('DELETE', 'auth?device=others', null, { cookie: pc.cookie })).data.signed_out, 2); assert.ok(!(await who(a.cookie)).in && !(await who(b.cookie)).in && (await who(pc.cookie)).in); });
  await test('signing in again in the same browser replaces its session', async () => { const again = await enter(true, PC, { cookie: pc.cookie }); assert.equal((await who(pc.cookie)).in, false); assert.equal(await S.countDocuments({ email: BOSS }), 1); pc = again; });
  await test('Sign out ends it although it is remembered', async () => { const a = await enter(true, PHONE); const r = await call('DELETE', 'auth', null, { cookie: a.cookie }); assert.equal(r.age, 0); assert.equal((await who(a.cookie)).in, false); });
  await test('new password: other devices out, this one stays remembered', async () => {
    const a = await enter(true, PHONE), r = await call('PUT', 'auth', { current_password: PASSWORD, password: 'New-' + PASSWORD }, { cookie: pc.cookie });
    assert.equal(r.status, 200); assert.equal(r.age, 90 * DAY); assert.equal((await who(a.cookie)).in, false); assert.ok((await who(r.cookie)).in);
  });
} finally {
  srv.kill(); smtp.close(); lms.close(); await d.dropDatabase(); await core.closeDb();
  console.log(`\n${ok} passed, ${bad} failed`);
  if (bad) console.log(log.split('\n').filter((l) => /Error|at /.test(l)).slice(0, 12).join('\n'));
  process.exit(bad ? 1 : 0);
}
