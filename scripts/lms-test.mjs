// Tests for course access in the LMS (api/_lib/lms.js). Nothing real is touched: the script starts its own website,
// a pretend LMS and a pretend mail server on this computer, with a throwaway database that it deletes at the end.
//
//   npm run test:lms      (needs a local MongoDB on 127.0.0.1:27017, or TEST_MONGODB_URI)
//
// The pretend LMS follows the real one's rules: signature first, strict fields, one event id = one content.
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const URI = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017';
if (!/^mongodb:\/\/([^@/]*@)?(127\.0\.0\.1|localhost)([:/?]|$)/.test(URI)) { console.error('Refusing to run against anything but a local MongoDB.'); process.exit(1); }
const DB = 'aiaccounting_lmstest_' + process.pid;
const [WEB, LMS, SMTP] = [5321, 5322, 5323];
const KEY_ID = 'key_test', SECRET = 'pretend_lms_secret_0123456789', COURSE = 'ai-accounting-course', PANEL = 'lms-test-panel-0123';
const RZP_SECRET = 'pretend_key_secret';
const SETTINGS = { LMS_URL: `http://localhost:${LMS}`, LMS_WEBHOOK_KEY: `${KEY_ID}:${SECRET}`, LMS_COURSE_CODE: COURSE };
Object.assign(process.env, {
  NODE_ENV: '', VERCEL: '', MONGODB_URI: URI, MONGODB_DB: DB, SESSION_SECRET: crypto.randomBytes(32).toString('hex'), ADMIN_PATH: PANEL, TRUST_PROXY: '1', REQUIRE_2FA: '', EMAIL_2FA: 'off', SITE_URL: '', HOST: '', UPLOAD_DIR: '',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', RAZORPAY_WEBHOOK_SECRET: '', ALLOW_PRIVATE_WEBHOOKS: '1', DISPATCH_EVERY_MINUTES: '0',
  R2_ACCOUNT_ID: '', R2_ACCESS_KEY_ID: '', R2_SECRET_ACCESS_KEY: '', R2_BUCKET: '', ...SETTINGS
});
const { db, closeDb, hashPassword, phoneKey } = await import('../api/_lib/core.js');
const { recordPayment } = await import('../api/_lib/payments.js');
const { updateLead } = await import('../api/_lib/lead-update.js');
const lib = await import('../api/_lib/lms.js');
const { sign, newSecret } = await import('../api/_lib/events.js');
const { studentMailFor, SAMPLE_LEAD } = await import('../api/_lib/mail.js');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  catch (e) { failed++; console.log(`  \x1b[31m✗ ${name}\x1b[0m\n      ${String(e.stack).split('\n').slice(0, 8).join('\n      ')}`); }
}
const section = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 6000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for ' + what); await sleep(40); }
}
const id = (p) => p + crypto.randomBytes(7).toString('hex');

/* ---------- Pretend LMS ---------- */
const linksFor = [];                                        // entry links asked for
const seen = [], events = new Map(), students = new Map();   // students: email → { external_id, status, expires_at, changed }
let mode = 'ok';                                            // ok | down | lost (applies, but the answer never arrives) | slow
let courseCode = COURSE;
const lms = http.createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const out = (s, d) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
  const linkAsked = req.url === '/api/v1/enrollments/activation-link' && mode !== 'old';   // old: an LMS without this
  if (req.method !== 'POST' || !(linkAsked || req.url === '/api/v1/enrollments/sync')) return out(404, {});
  if (mode === 'down') return out(503, {});
  const ts = req.headers['x-lms-timestamp'];
  const good = 'v1=' + crypto.createHmac('sha256', SECRET).update(`${ts}.${raw}`).digest('hex');
  if (req.headers['x-lms-key-id'] !== KEY_ID || Math.abs(Date.now() / 1000 - ts) > 300 || req.headers['x-lms-signature'] !== good) return out(401, { error: 'UNAUTHORIZED' });
  const b = JSON.parse(raw);
  if (linkAsked) {
    const s = [...students.values()].find((x) => x.external_id === b.external_id);
    if (!s || Object.keys(b).some((k) => !['external_id', 'expires_in_minutes'].includes(k))) return out(s ? 400 : 404, {});
    linksFor.push(b);
    return out(200, s.password ? { status: 'active', url: 'https://lms.example.com/login', expires_at: null } : { status: 'link', url: 'https://lms.example.com/activate?token=' + linksFor.length, expires_at: 'x' });
  }
  const only = (o, keys) => o && Object.keys(o).every((k) => keys.includes(k));
  const e = b.enrollments && b.enrollments[0];
  if (!only(b, ['event_id', 'occurred_at', 'student', 'enrollments']) || !b.event_id || !e || !only(b.student, ['external_id', 'email', 'full_name', 'phone'])
    || !only(e, ['action', 'course_id', 'reason', 'expires_at', 'order_id', 'note']) || (e.action === 'GRANT') !== ('expires_at' in e)
    || (b.student.phone !== undefined && !/^\+?[0-9 ()-]{6,24}$/.test(b.student.phone)) || b.student.full_name === '') return out(400, { error: 'BAD_REQUEST' });
  seen.push(b);
  const before = events.get(b.event_id);
  if (before && before.raw !== raw) return out(409, { error: 'EVENT_ID_REUSED' });
  if (before) return out(200, { ...before.answer, status: 'duplicate' });
  if (e.course_id !== courseCode) return out(422, { error: 'UNKNOWN_COURSE', course_ids: [e.course_id] });
  if (b.student.email.startsWith('teacher')) return out(422, { error: 'IDENTITY_CONFLICT', code: 'PRIVILEGED_ACCOUNT_LINK_REFUSED' });
  const s = students.get(b.student.email), created = !s;
  if (s && s.external_id !== b.student.external_id) return out(422, { error: 'IDENTITY_CONFLICT', code: 'EMAIL_LINKED_TO_ANOTHER_CUSTOMER' });
  const now = s && s.changed > b.occurred_at ? s : { external_id: b.student.external_id, status: e.action === 'GRANT' ? 'ACTIVE' : 'REVOKED', expires_at: e.expires_at || (s && s.expires_at), changed: b.occurred_at };
  students.set(b.student.email, now);
  const answer = { event_id: b.event_id, status: 'processed', student: { id: 'x', created }, enrollments: [{ course_id: e.course_id, outcome: 'CREATED', status: now.status }] };
  events.set(b.event_id, { raw, answer });
  if (mode === 'slow') await sleep(400);
  if (mode === 'lost') return req.socket.destroy();
  out(200, answer);
});

/* ---------- Pretend mail server ---------- */
const subjects = [], letters = [];   // letters: the whole emails
const smtp = net.createServer((s) => {
  let data = false, buf = '';
  s.on('error', () => {}); s.write('220 test\r\n');
  s.on('data', (c) => {
    buf += c;
    for (;;) {
      const end = data ? '\r\n.\r\n' : '\r\n', i = buf.indexOf(end);
      if (i < 0) break;
      const line = buf.slice(0, i); buf = buf.slice(i + end.length);
      if (data) { subjects.push((line.match(/^Subject: (.*)$/m) || [])[1]); letters.push(line); data = false; s.write('250 ok\r\n'); }
      else if (/^DATA/i.test(line)) { data = true; s.write('354 go\r\n'); } else if (/^QUIT/i.test(line)) s.end('221 bye\r\n'); else s.write('250 ok\r\n');
    }
  });
});

let d, site;
try {
  await Promise.all([[lms, LMS], [smtp, SMTP]].map(([s, p]) => new Promise((r, j) => { s.once('error', j); s.listen(p, '127.0.0.1', r); })));
  d = await db();
  const A = d.collection('lms_access'), P = d.collection('payments'), L = d.collection('leads');
  await d.collection('admins').insertMany([
    { email: 'boss@example.com', password_hash: await hashPassword('lms test password 1'), role: 'admin' },
    { email: 'staff@example.com', password_hash: await hashPassword('lms test password 2'), role: 'user' }
  ]);
  await d.collection('settings').insertOne({ _id: 'smtp', enabled: true, host: '127.0.0.1', port: SMTP, security: 'none', from_email: 'site@example.com', notify_to: ['team@example.com'], notify: { new_lead: false, repeat_lead: false, enrolled: false }, student: { student_thanks: false, student_welcome: false } });

  let n = 0;
  const newLead = async (o = {}) => {
    n++;
    const lead = { name: 'Learner ' + n, email: `learner${n}@example.com`, phone: '98471' + (10000 + n), plan: 'Recorded course', status: 'new', notes: '', created_at: new Date(), last_submitted_at: new Date(), ...o };
    lead.phone_key = phoneKey(lead.phone);
    lead._id = (await L.insertOne(lead)).insertedId;
    return lead;
  };
  const newOrder = async (lead, o = {}) => {
    const doc = { order_id: id('order_'), receipt: 'r', mode: 'test', lead_id: lead._id, plan: 'Recorded course', customer: { name: lead.name, email: lead.email, phone: lead.phone }, amount: 149900, currency: 'INR', amount_refunded: 0, status: 'created', attempts: 0, checks: 0, created_at: new Date(), updated_at: new Date(), ...o };
    doc._id = (await P.insertOne(doc)).insertedId;
    return doc;
  };
  const paid = (o, x = {}) => ({ id: 'pay_' + o.order_id.slice(6), order_id: o.order_id, amount: 149900, currency: 'INR', status: 'captured', captured: true, method: 'upi', amount_refunded: 0, created_at: Math.floor(Date.now() / 1000), ...x });
  const refunded = (o, amount = 149900) => paid(o, { status: amount === 149900 ? 'refunded' : 'captured', amount_refunded: amount });
  const buy = async (lead, o) => { const doc = await newOrder(lead, o); await recordPayment(doc, paid(doc)); return doc; };
  const enrol = (lead, via = 'admin') => updateLead(lead._id, { status: 'enrolled' }, { label: 'team', via });
  const rows = (email) => A.find({ 'customer.email': email }).sort({ created_at: 1 }).toArray();
  const settled = (email, count = 1) => until(async () => { const r = await rows(email); return r.length >= count && r.every((x) => ['done', 'failed', 'cancelled'].includes(x.status)) && r; }, `${count} finished request(s) for ${email}`);
  const tried = (email) => until(async () => { const r = (await rows(email)).at(-1); return r && r.attempts > 0 && r.status !== 'sending' && r; }, 'a first try for ' + email);
  const sentFor = (email) => seen.filter((b) => b.student.email === email);
  const dueNow = (email) => A.updateMany({ 'customer.email': email, status: 'pending' }, { $set: { next_at: new Date(0) } });

  section('Settings');
  await test('nothing filled in: off without a warning; half filled in or wrong: off with a reason', () => {
    const with_ = (o, f) => { Object.assign(process.env, o); try { f(); } finally { Object.assign(process.env, SETTINGS, { NODE_ENV: '' }); } };
    assert.equal(lib.lmsConfig().enabled, true);
    with_({ LMS_URL: '', LMS_WEBHOOK_KEY: '', LMS_COURSE_CODE: '' }, () => { assert.equal(lib.lmsProblem(), ''); assert.equal(lib.lmsConfig().enabled, false); });
    with_({ LMS_COURSE_CODE: '' }, () => { assert.match(lib.lmsProblem(), /LMS_COURSE_CODE is missing/); assert.equal(lib.lmsConfig().enabled, false); });
    with_({ LMS_WEBHOOK_KEY: SECRET }, () => { assert.match(lib.lmsProblem(), /keyid:secret/); assert.ok(!lib.lmsProblem().includes(SECRET)); });
    with_({ LMS_URL: 'lms.example.com' }, () => assert.match(lib.lmsProblem(), /full address/));
    with_({ NODE_ENV: 'production' }, () => assert.match(lib.lmsProblem(), /https/, 'http is refused on the live site'));
    with_({ LMS_WEBHOOK_KEY: `"${KEY_ID}:${SECRET},key_old:other_secret_0123456789"` }, () => assert.deepEqual([lib.lmsConfig().keyId, lib.lmsConfig().secret], [KEY_ID, SECRET]));
  });
  await test('the connection test: right key, wrong key, LMS down; it changes nothing there', async () => {
    assert.equal((await lib.testLms()).ok, true);
    process.env.LMS_WEBHOOK_KEY = `${KEY_ID}:wrong_secret_0123456789`;
    try { const r = await lib.testLms(); assert.equal(r.ok, false); assert.match(r.message, /refused the key/); } finally { Object.assign(process.env, SETTINGS); }
    mode = 'down'; try { assert.equal((await lib.testLms()).ok, false); } finally { mode = 'ok'; }
    assert.equal(seen.length, 0); assert.equal(await A.countDocuments(), 0);
  });

  section('Paying opens the course');
  const a = await newLead(); let oa;
  await test('an account and the course for 2 years, for the person who paid', async () => {
    oa = await buy(a);
    const [r] = await settled(a.email);
    assert.equal(r.status, 'done'); assert.equal(r.student_created, true);
    const [b] = sentFor(a.email), e = b.enrollments[0];
    assert.deepEqual([e.action, e.course_id, e.reason, e.order_id], ['GRANT', COURSE, 'PURCHASE', oa.order_id]);
    assert.equal(new Date(e.expires_at).getUTCFullYear(), new Date(b.occurred_at).getUTCFullYear() + 2);
    assert.equal(b.student.full_name, a.name); assert.equal(b.student.phone, '+91' + a.phone);
    assert.equal(students.get(a.email).status, 'ACTIVE');
  });
  await test('hearing about the payment again sends nothing more', async () => {
    const doc = await P.findOne({ _id: oa._id });
    await Promise.all([1, 2, 3, 4].map(() => recordPayment(doc, paid(doc))));
    await sleep(150);
    assert.equal(sentFor(a.email).length, 1); assert.equal((await rows(a.email)).length, 1);
  });
  await test('two people with one phone number each get their own account', async () => {
    const lead = await L.findOne({ _id: a._id });
    await buy(lead, { customer: { name: 'Sister', email: 'sister@example.com', phone: a.phone } });   // the enquiry is Enrolled already
    await settled('sister@example.com');
    assert.equal(students.get('sister@example.com').status, 'ACTIVE');
    assert.notEqual(students.get('sister@example.com').external_id, students.get(a.email).external_id);
  });
  await test('same email, another phone number: the same account', async () => {
    const l = await newLead({ email: a.email.toUpperCase() });
    await enrol(l); await buy(l);
    await settled(a.email, 2);
    assert.equal(new Set(sentFor(a.email).map((b) => b.student.external_id)).size, 1);
    assert.ok((await rows(a.email)).every((r) => r.status === 'done'));
  });
  await test('odd names and phone numbers are left out, not refused', async () => {
    const l = await newLead({ name: '\u200b ', phone: '12' });
    await buy(l);
    assert.equal((await settled(l.email))[0].status, 'done');
    assert.deepEqual(Object.keys(sentFor(l.email)[0].student), ['external_id', 'email']);
  });
  await test('a test payment never opens the real course on the live site', async () => {
    const l = await newLead(), before = await A.countDocuments();
    Object.assign(process.env, { NODE_ENV: 'production', LMS_URL: 'https://lms.example.com' });
    try { await lib.grantForPayment({ _id: 'x', mode: 'test', plan: 'Recorded course', customer: l }, l._id); } finally { Object.assign(process.env, SETTINGS, { NODE_ENV: '' }); }
    assert.equal(await A.countDocuments(), before);
  });

  section('Marked Enrolled by the team or a CRM');
  await test('opens the course; marking it again doesn\'t move the end date', async () => {
    for (const via of ['admin', 'api']) {
      const l = await newLead();
      await enrol(l, via);
      const [r] = await settled(l.email);
      assert.equal(r.status, 'done'); assert.equal(sentFor(l.email)[0].enrollments[0].reason, 'MANUAL');
      await updateLead(l._id, { status: 'contacted' }, { label: 'team', via }); await enrol(l, via);
      await sleep(120);
      assert.equal(sentFor(l.email).length, 1);
    }
  });
  await test('an old plan (Live batch) is left to the team', async () => { const l = await newLead({ plan: 'Live batch' }); await enrol(l); await sleep(80); assert.equal((await rows(l.email)).length, 0); });
  await test('no email: failed with a clear reason, nothing sent', async () => {
    const l = await newLead({ email: '' }), k = seen.length;
    await enrol(l);
    const r = await until(() => A.findOne({ lead_id: l._id, status: 'failed' }), 'failed');
    assert.match(r.last_error, /No valid email/); assert.equal(seen.length, k);
  });

  section('When something is wrong');
  await test('LMS down: kept, tried again, no email for a short outage, then done', async () => {
    const l = await newLead();
    mode = 'down';
    try { await buy(l); const r = await tried(l.email); assert.equal(r.status, 'pending'); assert.match(r.last_error, /503/); assert.ok(r.next_at > new Date()); assert.ok(!r.alerted); }
    finally { mode = 'ok'; }
    await dueNow(l.email); await lib.deliverLms();
    assert.equal((await rows(l.email))[0].status, 'done'); assert.equal(students.get(l.email).status, 'ACTIVE');
  });
  await test('the LMS did it but its answer got lost: the same message again, done once', async () => {
    const l = await newLead();
    mode = 'lost'; try { await buy(l); await tried(l.email); } finally { mode = 'ok'; }
    await dueNow(l.email); await lib.deliverLms();
    assert.equal((await rows(l.email))[0].status, 'done');
    const [x, y] = sentFor(l.email); assert.deepEqual(x, y);
  });
  await test('down for days: stops after 8 tries, the team is told once', async () => {
    const l = await newLead();
    mode = 'down';
    try { await buy(l); await tried(l.email); for (let i = 0; i < 10; i++) { await dueNow(l.email); await lib.deliverLms(); } } finally { mode = 'ok'; }
    const [r] = await rows(l.email);
    assert.deepEqual([r.status, r.attempts], ['failed', 8]);
    await until(() => subjects.filter((s) => s.includes(l.name)).length, 'the team email'); await sleep(100);
    assert.equal(subjects.filter((s) => s === 'No course access: ' + l.name).length, 1);
  });
  await test('course code missing in the LMS: told at once; works by itself after the code is corrected here', async () => {
    const l = await newLead();
    courseCode = 'the-new-code';
    try {
      await buy(l);
      const r = await tried(l.email); assert.match(r.last_error, /No course in the LMS has the product id/); assert.equal(r.status, 'pending');
      await until(() => subjects.includes('No course access: ' + l.name), 'the team email');
      process.env.LMS_COURSE_CODE = 'the-new-code';
      await dueNow(l.email); await lib.deliverLms();
      assert.equal((await rows(l.email))[0].status, 'done');
      assert.notEqual(sentFor(l.email)[0].event_id, sentFor(l.email)[1].event_id);
    } finally { courseCode = COURSE; Object.assign(process.env, SETTINGS); }
  });
  await test('a staff email is refused for good, with the reason', async () => {
    const l = await newLead({ email: 'teacher1@example.com' }); await buy(l);
    const [r] = await settled(l.email); assert.equal(r.status, 'failed'); assert.match(r.last_error, /staff account/);
  });
  await test('two senders at once send it once; one that died half-way is taken over', async () => {
    const l = await newLead();
    mode = 'down'; try { await buy(l); await tried(l.email); } finally { mode = 'ok'; }
    await dueNow(l.email);
    await Promise.all([1, 2, 3, 4, 5].map(() => lib.deliverLms()));
    assert.equal(sentFor(l.email).length, 1);
    await A.updateOne({ 'customer.email': l.email }, { $set: { status: 'sending', locked_until: new Date(0), next_at: new Date(0) } });
    await lib.deliverLms(); assert.equal((await rows(l.email))[0].status, 'done');
  });

  section('Refunds');
  await test('partly: keeps the course. Fully: closed, once', async () => {
    const l = await newLead(), o = await buy(l); await settled(l.email);
    const now = () => P.findOne({ _id: o._id });
    await recordPayment(await now(), refunded(o, 50000)); await sleep(100);
    assert.equal(students.get(l.email).status, 'ACTIVE');
    for (let i = 0; i < 3; i++) await recordPayment(await now(), refunded(o));
    const r = await settled(l.email, 2);
    assert.deepEqual(r.map((x) => [x.action, x.status]), [['GRANT', 'done'], ['REVOKE', 'done']]);
    assert.equal(students.get(l.email).status, 'REVOKED');
    // Buys again: open again, although the enquiry never stopped being Enrolled
    await buy(l); await settled(l.email, 3);
    assert.equal(students.get(l.email).status, 'ACTIVE');
  });
  await test('the server stopped half-way through a refund: finished when Razorpay repeats it', async () => {
    const l = await newLead(), o = await buy(l); await settled(l.email);
    await P.updateOne({ _id: o._id }, { $set: { amount_refunded: 149900 } });
    await recordPayment(await P.findOne({ _id: o._id }), refunded(o)); await settled(l.email, 2);
    assert.equal(students.get(l.email).status, 'REVOKED');
  });
  await test('paid twice, one given back (either one): keeps the course', async () => {
    for (const which of [0, 1]) {
      const l = await newLead(), os = [await buy(l), await buy(l)]; await settled(l.email, 2);
      await recordPayment(await P.findOne({ _id: os[which]._id }), refunded(os[which])); await sleep(100);
      assert.equal(students.get(l.email).status, 'ACTIVE');
      await recordPayment(await P.findOne({ _id: os[1 - which]._id }), refunded(os[1 - which])); await settled(l.email, 3);
      assert.equal(students.get(l.email).status, 'REVOKED', 'both given back');
    }
  });
  await test('access given by hand too: a refund doesn\'t take it away', async () => {
    const l = await newLead(); await enrol(l); await settled(l.email);
    const o = await buy(l); await settled(l.email, 2);
    await recordPayment(await P.findOne({ _id: o._id }), refunded(o)); await sleep(100);
    assert.equal(students.get(l.email).status, 'ACTIVE');
  });
  await test('refunded while the LMS was down and may have it: closed afterwards, never opened late', async () => {
    const l = await newLead(); let o;
    mode = 'down'; try { o = await buy(l); await tried(l.email); await recordPayment(await P.findOne({ _id: o._id }), refunded(o)); await until(async () => (await rows(l.email)).at(-1).attempts, 'a try'); } finally { mode = 'ok'; }
    await dueNow(l.email); await lib.deliverLms(); await settled(l.email, 2);
    assert.notEqual((students.get(l.email) || {}).status, 'ACTIVE');
    assert.deepEqual(sentFor(l.email).map((b) => b.enrollments[0].action), ['REVOKE']);
  });

  section('Admin panel');
  site = spawn(process.execPath, ['scripts/server.mjs'], { env: { ...process.env, PORT: String(WEB), RAZORPAY_KEY_ID: 'rzp_test_pretend000000', RAZORPAY_KEY_SECRET: RZP_SECRET, RAZORPAY_API_BASE: 'http://127.0.0.1:9' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; site.stdout.on('data', (c) => { log += c; }); site.stderr.on('data', (c) => { log += c; });
  await until(() => fetch(`http://localhost:${WEB}/healthz`).then((r) => r.ok, () => false), 'the website', 15000);
  const web = async (method, p, { cookie = '', body } = {}) => {
    const r = await fetch(`http://localhost:${WEB}${p}`, { method, headers: { 'X-Requested-With': 'fetch', 'Content-Type': 'application/json', 'X-Admin-Path': PANEL, Cookie: cookie }, body: body && JSON.stringify(body) });
    const text = await r.text(); return { status: r.status, text, data: JSON.parse(text), setCookie: r.headers.get('set-cookie') || '', cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
  };
  const login = async (email, password) => (await web('POST', '/api/auth', { body: { email, password } })).cookie;
  const boss = await login('boss@example.com', 'lms test password 1'), staff = await login('staff@example.com', 'lms test password 2');
  await test('who may do what', async () => {
    const l = await newLead();
    assert.deepEqual([(await web('GET', '/api/lms')).status, (await web('POST', '/api/lms?action=test')).status, (await web('POST', '/api/lms?action=give&lead=' + l._id)).status], [401, 401, 401]);
    assert.deepEqual([(await web('GET', '/api/lms', { cookie: staff })).status, (await web('POST', '/api/lms?action=test', { cookie: staff })).status], [403, 403]);
    assert.equal((await web('POST', '/api/lms?action=give&lead=' + l._id, { cookie: staff })).status, 409, 'not Enrolled');
  });
  await test('status and connection test, never the key', async () => {
    const r = await web('GET', '/api/lms', { cookie: boss });
    assert.equal(r.data.enabled, true); assert.equal(r.data.course, COURSE); assert.ok(r.data.given > 5 && r.data.failed >= 3);
    assert.equal((await web('POST', '/api/lms?action=test', { cookie: boss })).data.ok, true);
    assert.ok(!r.text.includes(SECRET) && !log.includes(SECRET)); assert.match(log, /LMS: on, students get course/);
  });
  await test('Enquiries show the access; "Give access" works for someone enrolled before this existed', async () => {
    const l = await newLead({ status: 'enrolled' }), fresh = await newLead();
    const of = async (x) => (await web('GET', '/api/leads', { cookie: staff })).data.find((y) => y.id === String(x._id)).lms;
    assert.deepEqual(await of(l), { state: 'none' }); assert.equal(await of(fresh), null);
    const g = await web('POST', '/api/lms?action=give&lead=' + l._id, { cookie: staff });
    assert.equal(g.data.lms.state, 'done'); assert.equal(g.data.lms.new_account, true);
    const r = await of(l); assert.equal(r.state, 'done'); assert.equal(r.email, l.email);
  });
  await test('the page after paying: opening → ready (new or existing account) → help when the LMS is down; nothing private', async () => {
    const look = async (o) => lib.accessForPayment(await P.findOne({ _id: o._id }));
    const url = SETTINGS.LMS_URL;
    const web = async (o) => (await fetch(`http://127.0.0.1:${WEB}/api/payments?order=${o.order_id}`)).json();
    const l = await newLead(); mode = 'slow';
    let o;
    try { o = await buy(l); assert.deepEqual(await look(o), { state: 'waiting', site: url }); await settled(l.email); } finally { mode = 'ok'; }
    assert.deepEqual(await look(o), { state: 'ready', site: url, account: 'new' });
    assert.deepEqual(await web(o), { status: 'paid', access: { state: 'ready', site: url, account: 'new' } });
    const o2 = await buy(l); await settled(l.email, 2);
    assert.equal((await look(o2)).account, 'existing');
    const l3 = await newLead(); mode = 'down';
    let o3;
    try { o3 = await buy(l3); await tried(l3.email); assert.deepEqual(await look(o3), { state: 'help', site: url }); } finally { mode = 'ok'; }
    // Not paid, refunded, LMS off, or a test payment on the live site: nothing about the LMS
    assert.equal('access' in await web(await newOrder(await newLead(), { status: 'refunded' })), false);
    process.env.LMS_URL = '';
    try { assert.equal(await look(o), null); } finally { process.env.LMS_URL = url; }
    process.env.LMS_URL = 'https://lms.example.com'; process.env.NODE_ENV = 'production';
    try { assert.equal(await look(o), null); assert.equal((await lib.accessForPayment({ ...o, mode: 'live' })).state, 'ready'); } finally { process.env.LMS_URL = url; process.env.NODE_ENV = ''; }
  });
  await test('straight into the LMS: only the browser that paid, only while paid', async () => {
    const pay = (action, body, cookie = '') => web('POST', '/api/payments?action=' + action, { cookie, body });
    const l = await newLead(), o = await buy(l); await settled(l.email);
    const pid = (await P.findOne({ _id: o._id })).payment_id;
    const signature = crypto.createHmac('sha256', RZP_SECRET).update(o.order_id + '|' + pid).digest('hex');
    // Knowing the order number, or a wrong signature, is not enough
    assert.equal((await pay('enter', { order_id: o.order_id })).status, 403);
    const wrong = await pay('verify', { order_id: o.order_id, payment_id: pid, signature: signature.replace(/^./, (c) => (c === '0' ? '1' : '0')) });
    assert.equal(wrong.status, 400); assert.equal(wrong.cookie, '');
    assert.equal((await web('GET', '/api/payments?order=' + o.order_id)).data.access.direct, undefined);
    // The browser that paid
    const ok = await pay('verify', { order_id: o.order_id, payment_id: pid, signature });
    assert.equal(ok.data.access.direct, true);
    assert.match(ok.setCookie, /^aia_buyer=[\w-]+; Path=\/api\/payments; HttpOnly; SameSite=Strict; Max-Age=86400$/);
    assert.equal((await web('GET', '/api/payments?order=' + o.order_id, { cookie: ok.cookie })).data.access.direct, true, 'after a reload');
    const n = linksFor.length, go = await pay('enter', { order_id: o.order_id }, ok.cookie);
    assert.match(go.data.url, /^https:\/\/lms\.example\.com\/activate\?token=/); assert.deepEqual(Object.keys(go.data), ['url']);
    assert.deepEqual(linksFor.slice(n), [{ external_id: students.get(l.email).external_id, expires_in_minutes: 60 }]);
    // Its cookie doesn't open someone else's order, nor a changed one
    const l2 = await newLead(), o2 = await buy(l2); await settled(l2.email);
    assert.equal((await pay('enter', { order_id: o2.order_id }, ok.cookie)).status, 403);
    assert.equal((await pay('enter', { order_id: o.order_id }, ok.cookie.slice(0, -3) + 'AAA')).status, 403);
    // They have a password by now: only the sign-in page
    students.get(l.email).password = true;
    assert.equal((await pay('enter', { order_id: o.order_id }, ok.cookie)).data.url, 'https://lms.example.com/login');
    students.get(l.email).password = false;
    for (const m of ['down', 'old']) { mode = m; try { assert.equal((await pay('enter', { order_id: o.order_id }, ok.cookie)).status, 503, m); } finally { mode = 'ok'; } }
    // Refunded: closed
    await recordPayment(await P.findOne({ _id: o._id }), refunded(o)); await settled(l.email, 2);
    assert.equal((await pay('enter', { order_id: o.order_id }, ok.cookie)).status, 503);
  });
  await test('Razorpay\'s own page (Instagram): the way back remembers the browser too; a forged return doesn\'t', async () => {
    const l = await newLead(), o = await buy(l); await settled(l.email);
    const pid = (await P.findOne({ _id: o._id })).payment_id;
    const back = (sig) => fetch(`http://localhost:${WEB}/api/razorpay-callback`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ razorpay_order_id: o.order_id, razorpay_payment_id: pid, razorpay_signature: sig }) });
    const good = await back(crypto.createHmac('sha256', RZP_SECRET).update(o.order_id + '|' + pid).digest('hex'));
    assert.equal(good.headers.get('location'), `/?order=${o.order_id}#enroll`); assert.match(good.headers.get('set-cookie'), /^aia_buyer=/);
    const forged = await back('0'.repeat(64)); assert.equal(forged.headers.get('set-cookie'), null);
  });
  await test('the team gets a link to send: Enrolled with access only, works for 3 days', async () => {
    const l = await newLead(), ask = (cookie) => web('POST', '/api/lms?action=link&lead=' + l._id, { cookie });
    assert.equal((await ask('')).status, 401); assert.equal((await ask(staff)).status, 409, 'not Enrolled');
    await enrol(l); await settled(l.email);
    const r = await ask(staff);
    assert.equal(r.status, 200); assert.equal(r.data.status, 'link'); assert.equal(linksFor.at(-1).expires_in_minutes, 4320);
  });
  await test('asked for by many at the same moment, 60 times over: always one request', async () => {
    for (let i = 0; i < 60; i++) {
      const l = await newLead({ status: 'enrolled' });
      await Promise.all(Array.from({ length: 6 }, () => lib.grantForLead(l, 'team')));
      await settled(l.email); assert.equal((await rows(l.email)).length, 1);
    }
  });
  await test('double click: one request', async () => {
    const l = await newLead({ status: 'enrolled' });
    mode = 'slow'; let rs;
    try { rs = await Promise.all([1, 2, 3].map(() => web('POST', '/api/lms?action=give&lead=' + l._id, { cookie: staff }))); } finally { mode = 'ok'; }
    assert.ok(rs.every((r) => r.data.lms && r.data.lms.state === 'done'), rs.map((r) => r.text).join()); assert.equal(sentFor(l.email).length, 1);
  });
  await test('"Try again" on a failed one; deleting the enquiry removes its finished requests', async () => {
    const l = await newLead({ status: 'enrolled' });
    mode = 'down'; try { const r = await web('POST', '/api/lms?action=give&lead=' + l._id, { cookie: staff }); assert.equal(r.data.lms.state, 'waiting'); } finally { mode = 'ok'; }
    assert.equal((await web('POST', '/api/lms?action=give&lead=' + l._id, { cookie: staff })).data.lms.state, 'done');
    assert.equal((await rows(l.email)).length, 1);
    await web('DELETE', '/api/leads?id=' + l._id, { cookie: staff }); assert.equal((await rows(l.email)).length, 0);
  });

  section('The welcome email');
  await test('connected: "choose your password" and a button; not connected: as before', () => {
    const mail = () => studentMailFor('enrolled', SAMPLE_LEAD, {}, {}).mail;
    process.env.LMS_URL = 'https://lms.example.com';
    assert.match(mail().text, /an email from Any Items with a button to choose your password/); assert.ok(!/Activate your account/.test(mail().text + mail().html)); assert.ok(mail().html.includes('href="https://lms.example.com/login"')); assert.match(mail().text, /2 full years/);
    process.env.LMS_URL = process.env.LMS_WEBHOOK_KEY = process.env.LMS_COURSE_CODE = '';
    try { assert.match(mail().text, /We will send the link and login/); assert.ok(!mail().html.includes('Sign in to your course')); } finally { Object.assign(process.env, SETTINGS); }
  });
  // The yellow (main) button is WhatsApp; signing in is a white one, or only a small link when another app opens the account
  const CONTACT = { whatsapp: '+91 98470 00000', phone: '+91 98470 00000' };
  const colour = (html, label) => { const m = [...html.matchAll(/<td style="background:(#\w+);border:3px[^>]*>\s*<a [^>]*>([^<]*)<\/a>/g)].find((x) => x[2] === label); return m ? m[1].toUpperCase() : null; };
  await test('the main button is WhatsApp, never Sign in: by the team, after paying and from an app', () => {
    for (const ctx of [{}, { payment: { amount: 149900, paid_at: new Date(), payment_id: 'pay_x' } }]) {
      const { html } = studentMailFor('enrolled', SAMPLE_LEAD, CONTACT, {}, ctx).mail;
      assert.notEqual(colour(html, 'Message us on WhatsApp'), null); assert.notEqual(colour(html, 'Message us on WhatsApp'), '#FFFFFF'); assert.equal(colour(html, 'Sign in to your course'), '#FFFFFF');
    }
    const { html, text } = studentMailFor('enrolled', SAMPLE_LEAD, CONTACT, {}, { lmsByApp: true }).mail;
    assert.notEqual(colour(html, 'Message us on WhatsApp'), null); assert.notEqual(colour(html, 'Message us on WhatsApp'), '#FFFFFF'); assert.equal(colour(html, 'Sign in to your course'), null);
    assert.ok(text.includes("1. Choose your password You'll get an email from Any Items with a button to choose your password. Open it and press the button. Already have a password there? Sign in with this email address."));
    assert.match(text, /Any Items-ൽ നിന്ന് ഒരു ഇമെയിൽ/); assert.ok(!/lessons are ready/.test(text)); assert.match(text, /Already have a password\? Sign in: http/);
    // Another app opens it although this website has no LMS connection, or the plan is not ours to open
    assert.match(studentMailFor('enrolled', { ...SAMPLE_LEAD, plan: 'Live batch' }, CONTACT, {}, { lmsByApp: true }).mail.text, /email from Any Items/);
    process.env.LMS_URL = process.env.LMS_WEBHOOK_KEY = process.env.LMS_COURSE_CODE = '';
    try { const m = studentMailFor('enrolled', SAMPLE_LEAD, CONTACT, {}, { lmsByApp: true }).mail; assert.match(m.text, /email from Any Items/); assert.ok(!m.html.includes('/login')); } finally { Object.assign(process.env, SETTINGS); }
  });

  section('An app that opens the LMS accounts itself (the Sales CRM)');
  await d.collection('settings').updateOne({ _id: 'smtp' }, { $set: { notify: { new_lead: false, repeat_lead: false, enrolled: true }, student: { student_thanks: false, student_welcome: true } } });
  await d.collection('settings').updateOne({ _id: 'site' }, { $set: CONTACT }, { upsert: true });
  const E = d.collection('events'), post = (p, headers, body) => fetch(`http://localhost:${WEB}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  // Connected exactly as the CRM does it: URL and code, request, approval, then signed events
  const secret = newSecret();
  const signed = async (url, type, data, eventId = id('evt_')) => {
    const raw = JSON.stringify({ id: eventId, type, version: 1, data }), ts = Math.floor(Date.now() / 1000);
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'webhook-id': eventId, 'webhook-timestamp': String(ts), 'webhook-signature': sign(secret, eventId, ts, raw) }, body: raw });
    return { status: r.status, data: await r.json() };
  };
  const link = (await web('POST', '/api/links', { cookie: boss, body: { name: 'Sales CRM' } })).data, linkId = link.link.id;
  await post('/api/connect?id=' + linkId, {}, JSON.stringify({ type: 'connection.request', version: 1, code: link.code, sender: { name: 'Sales CRM', site: 'https://crm.example.com' }, events: ['lead.update'], secret }));
  const approved = await web('POST', '/api/links?action=approve&id=' + linkId, { cookie: boss });
  const key = (await web('POST', '/api/api-keys', { cookie: boss, body: { name: 'Old CRM' } })).data, keyId = key.api_key.id;
  const url = `http://localhost:${WEB}/api/connect?id=${linkId}`;
  const viaLink = (l, data = {}, ev) => signed(url, 'lead.update', { lead_id: String(l._id), status: 'enrolled', ...data }, ev);
  const viaKey = async (l) => { const r = await post('/api/inbound', { authorization: 'Bearer ' + key.key }, JSON.stringify({ lead_id: String(l._id), status: 'enrolled' })); return { status: r.status, data: await r.json() }; };
  const decode = (raw) => raw.split(/\r\n--/).map((p) => { const i = p.indexOf('\r\n\r\n'), body = p.slice(i + 4); return /base64/i.test(p.slice(0, i)) && /text\/html/i.test(p.slice(0, i)) ? Buffer.from(body, 'base64').toString() : body.replace(/=\r\n/g, '').replace(/(?:=[0-9A-F]{2})+/g, (h) => Buffer.from(h.replace(/=/g, ''), 'hex').toString()); }).join('\n');
  const welcome = (l) => until(() => { const m = letters.find((x) => new RegExp('^To: .*' + l.email, 'mi').test(x)); return m && decode(m); }, 'the welcome email to ' + l.email);
  const teamMail = (l) => until(() => subjects.find((s) => s && s.startsWith('Enrolled: ' + l.name + ' ')), 'the team email about ' + l.name);
  const access = async (l) => (await web('GET', '/api/leads', { cookie: staff })).data.find((y) => y.id === String(l._id)).lms;
  const set = (what, opens_lms, cookie = boss) => web('PATCH', `/api/${what === 'link' ? 'links?id=' + linkId : 'api-keys?id=' + keyId}`, { cookie, body: { opens_lms } });
  const setting = async (what) => (what === 'link' ? (await web('GET', '/api/links', { cookie: boss })).data.links.find((x) => x.id === linkId) : (await web('GET', '/api/api-keys', { cookie: boss })).data.keys.find((x) => x.id === keyId)).opens_lms;

  await test('the setting: off by default, full admins only, yes or no only', async () => {
    assert.equal(approved.data.link.status, 'active');
    for (const w of ['link', 'key']) {
      assert.equal(await setting(w), false); assert.equal((await set(w, true, staff)).status, 403); assert.equal((await set(w, true, '')).status, 401); assert.equal((await set(w, 'yes')).status, 400);
      assert.equal(await setting(w), false); assert.equal((await set(w, true)).status, 200); assert.equal(await setting(w), true); assert.equal((await set(w, false)).status, 200); assert.equal(await setting(w), false);
    }
  });
  const answers = {};
  for (const [w, send] of [['link', viaLink], ['key', viaKey]]) {
    await test(`${w}, setting off: the course opens at once, welcome email with the sign-in button`, async () => {
      const l = await newLead(), r = await send(l); assert.equal(r.status, 200); answers[w] = r.data;
      assert.equal((await settled(l.email))[0].status, 'done'); assert.equal(sentFor(l.email).length, 1); assert.equal((await access(l)).state, 'done');
      assert.equal(colour(await welcome(l), 'Sign in to your course'), '#FFFFFF'); await teamMail(l);
      assert.equal('lms_opened_by' in await L.findOne({ _id: l._id }), false);
    });
    await test(`${w}, setting on: nothing asked of the LMS; Enrolled, both events, team email, welcome without the button`, async () => {
      await set(w, true);
      const l = await newLead({ language: 'Malayalam' }), r = await send(l), before = seen.length, asked = linksFor.length; assert.equal(r.status, 200);
      // The same answer as with the setting off, apart from which enquiry it is
      const shape = (x) => { const { request_id, ...y } = structuredClone(x); delete y.lead.id; return y; }; assert.deepEqual(shape(r.data), shape(answers[w]));
      const html = await welcome(l); await teamMail(l); await lib.deliverLms(); await sleep(150);
      assert.deepEqual([(await rows(l.email)).length, sentFor(l.email).length, seen.length - before, linksFor.length - asked, students.has(l.email)], [0, 0, 0, 0, false]);
      assert.equal((await L.findOne({ _id: l._id })).status, 'enrolled');
      const ev = await E.find({ 'data.lead.id': String(l._id) }).toArray(); assert.deepEqual(ev.map((e) => e.type).sort(), ['lead.updated', 'student.enrolled']); assert.ok(!JSON.stringify(ev).includes('opened_by') && !JSON.stringify(ev).includes('opens_lms'));
      assert.equal(colour(html, 'Sign in to your course'), null); assert.ok(html.includes('Already have a password? Sign in</a>')); assert.ok(html.includes('with a button to choose your password'));
      assert.deepEqual(await access(l), { state: 'app', by: w === 'link' ? 'Sales CRM' : 'Old CRM' });
      if (w === 'link') { const again = await viaLink(l); assert.equal(again.data.applied, false); assert.equal((await rows(l.email)).length, 0); }
    });
  }
  await test('on for one app only changes that app: the admin still opens the course', async () => {
    const l = await newLead(); assert.equal((await web('PATCH', '/api/leads?id=' + l._id, { cookie: staff, body: { status: 'enrolled' } })).status, 200);
    assert.equal((await settled(l.email))[0].status, 'done'); assert.equal((await access(l)).state, 'done');
  });
  await test('a payment still opens the course, before or after the app marks them Enrolled', async () => {
    const a1 = await newLead(); await viaLink(a1); assert.equal((await rows(a1.email)).length, 0); await buy(a1); assert.equal((await settled(a1.email))[0].status, 'done'); assert.equal(sentFor(a1.email)[0].enrollments[0].reason, 'PURCHASE');
    const b1 = await newLead(); await buy(b1); await settled(b1.email); const r = await viaLink(b1); assert.equal(r.data.applied, false); assert.equal(sentFor(b1.email).length, 1);
    assert.equal((await access(b1)).state, 'done');
  });
  await test('"Give access" and "Get login link" work for them as before', async () => {
    const l = await newLead(); await viaLink(l); assert.equal((await access(l)).state, 'app');
    const ask = () => web('POST', '/api/lms?action=link&lead=' + l._id, { cookie: staff }); assert.equal((await ask()).status, 409);
    assert.equal((await web('POST', '/api/lms?action=give&lead=' + l._id, { cookie: staff })).data.lms.state, 'done'); assert.equal((await ask()).data.status, 'link'); assert.equal((await access(l)).state, 'done');
  });
  await test('set back and Enrolled again by the team: no longer shown as the app\'s', async () => {
    const l = await newLead({ plan: 'Live batch' }); await viaLink(l); assert.equal((await access(l)).state, 'app');
    await updateLead(l._id, { status: 'contacted' }, { label: 'team', via: 'admin' }); await enrol(l); assert.deepEqual(await access(l), { state: 'none' });
  });
  await test('no email address, or two to choose from: as before', async () => {
    const none = await newLead({ email: '' }); assert.equal((await viaLink(none)).status, 200); await sleep(80); assert.equal(await A.countDocuments({ lead_id: none._id }), 0);
    const two = await newLead({ email_check: ['other@example.com'] }); assert.equal((await viaLink(two)).status, 422); assert.equal((await L.findOne({ _id: two._id })).status, 'new');
  });
  await test('no server errors in the log', () => assert.deepEqual(log.split('\n').filter((l) => /TypeError|ReferenceError|MongoServerError|unhandled/.test(l)), []));
} catch (e) { failed++; console.error(e); }
finally {
  if (site) site.kill();
  [lms, smtp].forEach((s) => { s.close(); s.closeAllConnections?.(); });
  if (d && d.databaseName === DB) await d.dropDatabase();
  await closeDb();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
