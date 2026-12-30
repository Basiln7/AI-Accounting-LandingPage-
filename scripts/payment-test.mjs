// Tests for online payment (Razorpay). Nothing real is touched: the script starts its own website, a pretend
// Razorpay and a pretend mail server on this computer, with a throwaway database that it deletes at the end.
//
//   npm run test:payments      (needs a local MongoDB on 127.0.0.1:27017, or TEST_MONGODB_URI)
//
// Your real Razorpay keys are never used: the keys below are made up.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const URI = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017';
if (!/^mongodb:\/\/([^@/]*@)?(127\.0\.0\.1|localhost)([:/?]|$)/.test(URI)) { console.error('Refusing to run against anything but a local MongoDB.'); process.exit(1); }
const DB = 'aiaccounting_paytest_' + process.pid;
const KEY_ID = 'rzp_test_pretend000000', KEY_SECRET = 'pretend_key_secret', HOOK_SECRET = 'pretend_webhook_secret_0123456789ab';
const PANEL = 'pay-test-panel-0123';
const [WEB, WEB_OFF, RZP, SMTP, LMS] = [5297, 5298, 5313, 5314, 5315];
const BASE = `http://localhost:${WEB}`;
Object.assign(process.env, {
  NODE_ENV: '', VERCEL: '', MONGODB_URI: URI, MONGODB_DB: DB, SESSION_SECRET: crypto.randomBytes(32).toString('hex'), ADMIN_PATH: PANEL, EMAIL_2FA: 'off',
  TRUST_PROXY: '1', REQUIRE_2FA: '', SITE_URL: '', HOST: '', UPLOAD_DIR: '',
  RAZORPAY_KEY_ID: KEY_ID, RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: HOOK_SECRET, RAZORPAY_ALLOW_TEST: '', RAZORPAY_API_BASE: `http://127.0.0.1:${RZP}`,
  ALLOW_PRIVATE_WEBHOOKS: '1', DISPATCH_EVERY_MINUTES: '0', R2_ACCOUNT_ID: '', R2_ACCESS_KEY_ID: '', R2_SECRET_ACCESS_KEY: '', R2_BUCKET: '',
  LMS_URL: '', LMS_WEBHOOK_KEY: '', LMS_COURSE_CODE: ''   // course access has its own tests: scripts/lms-test.mjs
});
const { db, closeDb, hashPassword } = await import('../api/_lib/core.js');
const { encryptSecret } = await import('../api/_lib/events.js');
const { reconcilePayments, checkoutTicket } = await import('../api/_lib/payments.js');
const { welcomeMail } = await import('../api/_lib/student-mail.js');
const rz = await import('../api/_lib/razorpay.js');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  catch (e) { failed++; console.log(`  \x1b[31m✗ ${name}\x1b[0m\n      ${String(e.stack).split('\n').slice(0, 8).join('\n      ')}`); }
}
const section = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 6000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for ' + what); await sleep(60); }
}
const id = (p) => p + crypto.randomBytes(7).toString('hex');
const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');

/* ---------- Pretend Razorpay ---------- */
const orders = new Map(), payments = new Map();
let down = false;
const rzp = http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const out = (s, d) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
  if (down) return out(500, { error: { code: 'SERVER_ERROR', description: 'down' } });
  if (req.headers.authorization !== 'Basic ' + Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString('base64')) return out(401, { error: { description: 'Authentication failed' } });
  let m;
  if (req.method === 'POST' && req.url === '/v1/orders') {
    const b = JSON.parse(body);
    if (!Number.isInteger(b.amount) || b.amount < 100 || b.receipt.length > 40) return out(400, { error: { code: 'BAD_REQUEST_ERROR', description: 'bad order' } });
    const o = { id: id('order_'), entity: 'order', ...b, status: 'created', attempts: 0 };
    orders.set(o.id, o);
    return out(200, o);
  }
  if ((m = req.url.match(/^\/v1\/orders\/(\w+)\/payments$/))) return out(200, { entity: 'collection', items: [...payments.values()].filter((p) => p.order_id === m[1]) });
  if ((m = req.url.match(/^\/v1\/payments\/(\w+)\/capture$/))) {
    const p = payments.get(m[1]);
    if (p.status !== 'authorized') return out(400, { error: { code: 'BAD_REQUEST_ERROR', description: 'This payment has already been captured' } });
    Object.assign(p, { status: 'captured', captured: true });
    return out(200, p);
  }
  if ((m = req.url.match(/^\/v1\/payments\/(\w+)$/))) return payments.has(m[1]) ? out(200, payments.get(m[1])) : out(400, { error: {} });
  out(404, {});
});
/** The student pays (or fails to) in the pretend checkout. */
const pay = (order_id, o = {}) => {
  const p = { id: id('pay_'), entity: 'payment', order_id, amount: orders.get(order_id).amount, currency: 'INR', status: 'captured', captured: true, method: 'upi', amount_refunded: 0, fee: 3538, tax: 540, created_at: Math.floor(Date.now() / 1000), ...o };
  if (p.status !== 'captured') p.captured = false;
  payments.set(p.id, p);
  return p;
};
const sig = (order, payment, secret = KEY_SECRET) => hmac(secret, `${order}|${payment}`);

/* ---------- Pretend mail server and LMS ---------- */
const mails = [];
const smtp = net.createServer((s) => {
  let data = false, buf = '', to = [];
  s.on('error', () => {});
  s.write('220 test\r\n');
  s.on('data', (c) => {
    buf += c;
    for (;;) {
      const i = buf.indexOf(data ? '\r\n.\r\n' : '\r\n');
      if (i < 0) break;
      const line = buf.slice(0, i);
      buf = buf.slice(i + (data ? 5 : 2));
      if (data) { mails.push({ to, raw: line }); to = []; data = false; s.write('250 ok\r\n'); }
      else if (/^DATA/i.test(line)) { data = true; s.write('354 go\r\n'); }
      else if (/^QUIT/i.test(line)) s.end('221 bye\r\n');
      else { const r = line.match(/^RCPT TO:<(.+?)>/i); if (r) to.push(r[1]); s.write('250 ok\r\n'); }
    }
  });
});
const decodeWord = (_, e, x) => Buffer.from(e.toUpperCase() === 'B' ? Buffer.from(x, 'base64')
  : Buffer.from(x.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (__, h) => String.fromCharCode(parseInt(h, 16))), 'latin1')).toString('utf8');
const subject = (m) => {
  const head = m.raw.split('\r\n\r\n')[0].replace(/\r\n[ \t]/g, ' ');
  const v = (head.match(/^Subject: (.*)$/m) || [])[1] || '';
  return v.replace(/\?=\s+=\?/g, '?==?').replace(/=\?UTF-8\?([QB])\?(.*?)\?=/gi, decodeWord).trim();
};
const mailsTo = (a) => mails.filter((m) => m.to.includes(a)).map(subject);
const TEAM = 'team@example.com';
const hooks = [];
const lms = http.createServer(async (req, res) => { let b = ''; for await (const c of req) b += c; hooks.push(JSON.parse(b)); res.end('ok'); });

/* ---------- Requests ---------- */
let ipNo = 1;
const web = async (method, p, body, { ip = '203.0.113.' + (ipNo++ % 250), headers = {} } = {}) => {
  const r = await fetch(BASE + p, {
    method, redirect: 'manual', headers: { 'X-Requested-With': 'fetch', 'X-Forwarded-For': ip, 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
  });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, data, headers: r.headers, text };
};
let personNo = 0;
const person = () => { const n = ++personNo; return { name: 'Pay Tester ' + n, phone: '98470' + (10000 + n), email: `payer${n}@example.com`, plan: 'Recorded course', consent: true }; };
const enquire = (p, o = {}) => web('POST', '/api/leads', { ...p, pay: true, ...o });
const startOrder = (checkout) => web('POST', '/api/payments?action=order', { checkout });
const order = async (p, o) => {
  const e = await enquire(p, o);
  assert.equal(e.status, 201, e.text); assert.ok(e.data.checkout, 'ticket');
  const r = await startOrder(e.data.checkout);
  assert.equal(r.status, 200, r.text);
  return { ...r.data, checkout: e.data.checkout };
};
const verify = (o, p, s = sig(o.order_id, p.id)) => web('POST', '/api/payments?action=verify', { order_id: o.order_id, payment_id: p.id, signature: s });
const hook = (event, payment, { secret = HOOK_SECRET, eid = id('ev') } = {}) => {
  const body = JSON.stringify({ entity: 'event', event, payload: { payment: { entity: payment } }, created_at: 1 }, null, 1);   // odd spacing on purpose: the raw bytes are signed
  return web('POST', '/api/payment-webhook', body, { headers: { 'X-Requested-With': '', 'X-Razorpay-Event-Id': eid, 'X-Razorpay-Signature': hmac(secret, body) } });
};

const servers = [];
const startSite = async (port, o = {}) => {
  const child = spawn(process.execPath, ['scripts/server.mjs'], { env: { ...process.env, PORT: String(port), ...o }, stdio: ['ignore', 'pipe', 'pipe'] });
  servers.push(child);
  child.log = '';
  child.stdout.on('data', (c) => { child.log += c; });
  child.stderr.on('data', (c) => { child.log += c; });
  await until(() => fetch(`http://localhost:${port}/healthz`).then((r) => r.ok, () => false), 'the website to start', 15000).catch((e) => { throw new Error(e.message + '\n' + child.log); });
  return child;
};

let d;
try {
  await Promise.all([[rzp, RZP], [smtp, SMTP], [lms, LMS]].map(([s, p]) => new Promise((r, j) => { s.once('error', j); s.listen(p, '127.0.0.1', r); })));
  d = await db();
  const P = d.collection('payments'), L = d.collection('leads');
  await d.collection('admins').insertMany([
    { email: 'boss@example.com', password_hash: await hashPassword('pay test password 1'), role: 'admin' },
    { email: 'staff@example.com', password_hash: await hashPassword('pay test password 2'), role: 'user' }
  ]);
  await d.collection('settings').insertOne({ _id: 'smtp', enabled: true, host: '127.0.0.1', port: SMTP, security: 'none', from_email: 'site@example.com', notify_to: [TEAM] });
  await d.collection('destinations').insertOne({
    name: 'LMS', type: 'webhook', url: `http://127.0.0.1:${LMS}/`, enabled: true, events: ['student.enrolled', 'payment.succeeded', 'payment.refunded'],
    secret_enc: encryptSecret('whsec_' + Buffer.from('x'.repeat(24)).toString('base64')), created_at: new Date()
  });
  const site = await startSite(WEB);
  const leadOf = (p) => L.findOne({ email: p.email });
  const payOf = (o) => P.findOne({ order_id: o.order_id });
  const eventsOf = (p, type) => d.collection('events').countDocuments({ type, 'data.lead.email': p.email });
  const due = (o) => P.updateOne({ order_id: o.order_id }, { $set: { next_check_at: new Date(0) } });

  section('Set-up and price');
  await test('the price on the page and in the code are the same', () => {
    const price = rz.inr(rz.PRODUCT.amount);
    for (const f of ['index.html', 'js/i18n.js']) assert.ok(fs.readFileSync(f, 'utf8').includes(price), f);
    assert.ok(fs.readFileSync('index.html', 'utf8').includes(`plan__price">${price} `), 'price card');
  });
  await test('settings say payment is on, and give away no secret', async () => {
    const r = await web('GET', '/api/settings');
    assert.equal(r.data.online_payment, true); assert.equal(r.data.price, '₹1,499');
    assert.ok(!r.text.includes(KEY_SECRET) && !r.text.includes(HOOK_SECRET));
  });
  await test('the start-up log says TEST mode and shows no secret', () => { assert.match(site.log, /Razorpay on, TEST mode/); assert.ok(!site.log.includes(KEY_SECRET)); });
  await test('only the course page may load Razorpay; the admin panel stays closed', async () => {
    const h = (await web('GET', '/')).headers, a = (await web('GET', `/${PANEL}/`)).headers;
    assert.match(h.get('content-security-policy'), /script-src [^;]*checkout\.razorpay\.com/);
    assert.equal(h.get('cross-origin-opener-policy'), 'same-origin-allow-popups');
    assert.doesNotMatch(a.get('content-security-policy'), /razorpay/);
    assert.equal(a.get('cross-origin-opener-policy'), 'same-origin');
    assert.match(a.get('permissions-policy'), /payment=\(\)/);
  });
  await test('test keys are refused on a live site, unless allowed on purpose', () => {
    process.env.NODE_ENV = 'production';
    try {
      assert.match(rz.razorpayProblem(), /TEST keys/); assert.equal(rz.razorpayConfig().enabled, false);
      process.env.RAZORPAY_ALLOW_TEST = '1'; assert.equal(rz.razorpayConfig().enabled, true);
    } finally { process.env.NODE_ENV = ''; process.env.RAZORPAY_ALLOW_TEST = ''; }
  });
  await test('half-filled or wrong keys switch payment off with a reason', () => {
    try {
      process.env.RAZORPAY_KEY_SECRET = ''; assert.match(rz.razorpayProblem(), /SECRET is missing/);
      process.env.RAZORPAY_KEY_SECRET = KEY_SECRET; process.env.RAZORPAY_KEY_ID = 'my-key'; assert.match(rz.razorpayProblem(), /must look like/);
    } finally { process.env.RAZORPAY_KEY_SECRET = KEY_SECRET; process.env.RAZORPAY_KEY_ID = KEY_ID; }
  });

  section('The normal way: form → pay → enrolled');
  const A = person(); let oA, pA;
  await test('the form gives a ticket, the ticket gives an order, always at the server\'s price', async () => {
    oA = await order(A, { amount: 100, price: 1 });
    assert.equal(oA.amount, 149900); assert.equal(oA.currency, 'INR'); assert.equal(oA.key, KEY_ID);
    assert.equal(orders.get(oA.order_id).amount, 149900);
    assert.ok(!JSON.stringify(orders.get(oA.order_id).notes).includes(A.email), 'no personal data in notes');
    assert.equal((await leadOf(A)).status, 'new');
  });
  await test('paying enrols the student', async () => {
    pA = pay(oA.order_id);
    const r = await verify(oA, pA);
    assert.deepEqual([r.status, r.data.status], [200, 'paid']);
    const l = await leadOf(A), p = await payOf(oA);
    assert.equal(l.status, 'enrolled'); assert.ok(l.notes.includes(`TEST payment: Paid ₹1,499 online (${pA.id})`), l.notes);
    assert.equal(p.status, 'paid'); assert.equal(p.payment_id, pA.id); assert.ok(p.fulfilled_at); assert.ok(p.lead_id.equals(l._id));
  });
  await test('the LMS hears it once, with the payment', async () => {
    await until(() => hooks.length >= 2, 'webhooks');
    const e = hooks.find((h) => h.type === 'student.enrolled');
    assert.equal(e.data.enrolled_via, 'payment'); assert.equal(e.data.payment.payment_id, pA.id); assert.equal(e.data.lead.email, A.email);
    assert.equal(hooks.filter((h) => h.type === 'payment.succeeded').length, 1);
  });
  await test('emails: team (enquiry, paid), student (welcome with the payment, no "we will call")', async () => {
    await until(() => mailsTo(A.email).length && mailsTo(TEAM).length >= 2, 'emails');
    assert.deepEqual(mailsTo(A.email), ["Welcome to The Ai Accounting – you're enrolled"]);
    assert.ok(mailsTo(TEAM).some((s) => s.startsWith('Paid and enrolled: ' + A.name)), mailsTo(TEAM).join(' | '));
    const m = welcomeMail(A, {}, { payment: { amount: 149900, paid_at: '2026-12-31T20:00:00Z', payment_id: 'pay_x' } });
    assert.match(m.text, /₹1,499/); assert.match(m.text, /1 January 2027/); assert.match(m.text, /pay_x/);
  });
  await test('the webhook, the browser and a status question repeating it change nothing', async () => {
    const before = await leadOf(A), n = hooks.length, m = mails.length;
    const rs = await Promise.all([verify(oA, pA), hook('payment.captured', pA), hook('order.paid', pA), web('GET', '/api/payments?order=' + oA.order_id)]);
    assert.ok(rs.every((r) => r.status === 200));
    await sleep(400);
    assert.equal((await leadOf(A)).notes, before.notes); assert.equal(hooks.length, n); assert.equal(mails.length, m);
    assert.equal(await eventsOf(A, 'student.enrolled'), 1);
  });
  await test('the same person can\'t be charged twice', async () => {
    const n = orders.size, r = await startOrder((await enquire(A)).data.checkout);
    assert.equal(r.data.status, 'paid'); assert.match(r.data.order_id, /^order_/); assert.deepEqual(Object.keys(r.data).sort(), ['order_id', 'status']); assert.equal(orders.size, n);
  });
  await test('someone who only knows the phone number isn\'t told that it paid', async () => {
    const r = await startOrder((await enquire({ ...A, email: 'stranger@example.com' })).data.checkout);
    assert.equal(r.data.status, 'created');
  });

  section('Webhook only: the visitor closed the page');
  const B = person(); let oB, pB;
  await test('eight webhooks at the same moment enrol once', async () => {
    oB = await order(B); pB = pay(oB.order_id);
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => hook(i % 2 ? 'order.paid' : 'payment.captured', pB)));
    assert.ok(rs.every((r) => r.status === 200), rs.map((r) => r.status).join());
    await until(async () => (await payOf(oB)).fulfilled_at, 'enrolment');
    const l = await leadOf(B);
    assert.equal(l.status, 'enrolled'); assert.equal(l.notes.split(pB.id).length - 1, 1);
    assert.equal(await eventsOf(B, 'student.enrolled'), 1); assert.equal(await eventsOf(B, 'payment.succeeded'), 1);
  });
  await test('wrong secret, changed body, no signature: refused', async () => {
    const C = person(), o = await order(C), p = pay(o.order_id);
    assert.equal((await hook('payment.captured', p, { secret: 'wrong' })).status, 401);
    assert.equal((await hook('payment.captured', p, { secret: KEY_SECRET })).status, 401);
    const body = JSON.stringify({ event: 'payment.captured' });
    assert.equal((await web('POST', '/api/payment-webhook', body + ' ', { headers: { 'X-Razorpay-Signature': hmac(HOOK_SECRET, body) } })).status, 401);
    assert.equal((await web('POST', '/api/payment-webhook', body)).status, 401);
    assert.equal((await web('GET', '/api/payment-webhook')).status, 405);
    assert.equal((await leadOf(C)).status, 'new');
  });
  await test('the same delivery again is recognised; other products and unknown events are ignored', async () => {
    const eid = id('ev');
    await hook('payment.captured', pB, { eid });
    assert.equal((await hook('payment.captured', pB, { eid })).data.duplicate, true);
    assert.equal((await hook('payment.captured', { ...pB, order_id: 'order_someoneelse1' })).data.ignored, true);
    assert.equal((await hook('payment.captured', { ...pB, order_id: null })).data.ignored, true);
    assert.equal((await hook('settlement.processed', undefined)).data.ignored, true);
  });
  await test('failed first, paid after; and a late "failed" never undoes "paid"', async () => {
    const C = person(), o = await order(C), bad = pay(o.order_id, { status: 'failed', error_description: 'Payment was declined by the bank' });
    await hook('payment.failed', bad);
    let x = await payOf(o);
    assert.equal(x.status, 'created'); assert.match(x.last_error, /declined/); assert.equal((await leadOf(C)).status, 'new');
    await hook('payment.captured', pay(o.order_id)); await hook('payment.failed', bad);
    x = await payOf(o);
    assert.equal(x.status, 'paid'); assert.equal(x.last_error, undefined); assert.equal((await leadOf(C)).status, 'enrolled');
  });

  await test('approved but not collected is not "paid", even with captured: true (as in Razorpay\'s own sample)', async () => {
    const C = person(), o = await order(C), p = pay(o.order_id, { status: 'authorized' });
    assert.equal((await hook('payment.authorized', { ...p, captured: true })).status, 200);
    assert.equal((await payOf(o)).status, 'created'); assert.equal((await leadOf(C)).status, 'new');
  });
  await test('a second payment on the same order that Razorpay gives back leaves the first one paid', async () => {
    const C = person(), o = await order(C), first = pay(o.order_id);
    await hook('payment.captured', first);
    for (const captured of [true, false]) await hook('refund.processed', { ...first, id: id('pay_'), status: 'refunded', captured, amount_refunded: 149900 });
    const x = await payOf(o);
    assert.deepEqual([x.status, x.payment_id, x.amount_refunded], ['paid', first.id, 0]);
  });
  await test('never collected and given back by Razorpay: not paid, nobody enrolled', async () => {
    const C = person(), o = await order(C), p = pay(o.order_id, { status: 'refunded', amount_refunded: 149900 });
    await hook('refund.processed', p);
    assert.equal((await payOf(o)).status, 'created'); assert.equal((await leadOf(C)).status, 'new');
  });

  section('Cheating and mistakes');
  const X = person(); let oX;
  await test('made-up signature, another order\'s payment, database tricks: refused', async () => {
    oX = await order(X);
    const fake = { id: id('pay_') };
    for (const s of ['', 'x', '0'.repeat(64), sig(oX.order_id, 'pay_other00000'), sig(oX.order_id, fake.id, 'wrong')]) assert.equal((await verify(oX, fake, s)).status, 400);
    assert.equal((await verify(oX, pA, sig(oA.order_id, pA.id))).status, 400);
    assert.equal((await web('POST', '/api/payments?action=verify', { order_id: { $ne: null }, payment_id: { $ne: null }, signature: { $ne: null } })).status, 400);
    assert.equal((await leadOf(X)).status, 'new');
  });
  await test('a right signature is still checked with Razorpay: no money there, not enrolled', async () => {
    assert.equal((await verify(oX, { id: id('pay_') })).data.status, 'processing'); assert.equal((await leadOf(X)).status, 'new');
  });
  await test('too little money or another currency: nobody is enrolled, the team is told', async () => {
    for (const o of [{ amount: 100 }, { currency: 'USD' }]) {
      const C = person(), ord = await order(C), p = pay(ord.order_id, o);
      assert.equal((await verify(ord, p)).data.status, 'processing');
      assert.equal((await payOf(ord)).status, 'review'); assert.equal((await leadOf(C)).status, 'new');
      await until(() => mailsTo(TEAM).includes('Check a payment: ' + C.name), 'the team email');
    }
  });
  await test('tickets: made up, changed, expired or for another use are refused', async () => {
    const lead = String((await leadOf(X))._id), good = checkoutTicket(lead, X);
    const make = (o) => Buffer.from(encryptSecret(JSON.stringify({ lead, email: X.email, ...o }))).toString('base64url');
    const bad = [undefined, 'x', { $ne: 1 }, good.slice(0, -6) + 'AAAAAA', make({ use: 'checkout', exp: Date.now() - 1 }), make({ exp: Date.now() + 1e6 })];
    for (const b of bad) assert.equal((await startOrder(b)).status, 400);
    assert.ok(!Buffer.from(good, 'base64url').toString().includes(X.email), 'encrypted');
  });
  await test('no email, or "Call me back": an ordinary enquiry, no ticket', async () => {
    for (const o of [{ email: '' }, { pay: false }, { pay: 'true' }]) { const r = await enquire(person(), o); assert.deepEqual([r.status, r.data], [201, { ok: true }]); }
  });
  await test('other websites can\'t call it, and tries are limited', async () => {
    assert.equal((await web('POST', '/api/payments?action=order', {}, { headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await web('POST', '/api/payments?action=order', {}, { headers: { 'X-Requested-With': '' } })).status, 403);
    const seen = [];
    for (let i = 0; i < 41; i++) seen.push((await web('GET', '/api/payments?order=order_unknown000', undefined, { ip: '198.51.100.9' })).status);
    assert.equal(seen[0], 404); assert.equal(seen.at(-1), 429);
  });

  section('Unfinished orders');
  await test('trying again uses the same order', async () => { const C = person(), a = await order(C), b = await order(C); assert.equal(a.order_id, b.order_id); });
  await test('paid in one tab, no webhook, tries again: found, not charged twice', async () => {
    const C = person(), o = await order(C);
    pay(o.order_id); await P.updateOne({ order_id: o.order_id }, { $set: { created_at: new Date(Date.now() - 120e3) } });
    assert.equal((await startOrder(o.checkout)).data.status, 'paid'); assert.equal((await leadOf(C)).status, 'enrolled');
  });
  await test('no browser and no webhook: our own check finds the payment', async () => {
    const C = person(), o = await order(C);
    pay(o.order_id); await due(o); await reconcilePayments();
    assert.equal((await payOf(o)).status, 'paid'); assert.equal((await leadOf(C)).status, 'enrolled');
  });
  await test('approved by the bank but not taken yet: we take it', async () => {
    const C = person(), o = await order(C), p = pay(o.order_id, { status: 'authorized' });
    await hook('payment.authorized', p); assert.equal((await leadOf(C)).status, 'new');
    await reconcilePayments();
    assert.equal(payments.get(p.id).status, 'captured'); assert.equal((await leadOf(C)).status, 'enrolled');
  });
  // One person with two open orders: the first was made with a typing mistake in the email
  const twoOrders = async (C) => {
    const o1 = await order(C); await P.updateOne({ order_id: o1.order_id }, { $set: { 'customer.email': 'typo@example.com' } });
    const o2 = await order(C); assert.notEqual(o1.order_id, o2.order_id);
    return [o1, o2];
  };
  await test('a second approval from someone who has paid is not taken', async () => {
    const [o1, o2] = await twoOrders(person());
    await verify(o2, pay(o2.order_id));
    const late = pay(o1.order_id, { status: 'authorized' }); await due(o1); await reconcilePayments();
    assert.equal(payments.get(late.id).status, 'authorized'); assert.equal((await payOf(o1)).status, 'created');
  });
  await test('really paid twice: the team is told, enrolled once', async () => {
    const C = person(), [o1, o2] = await twoOrders(C);
    await verify(o2, pay(o2.order_id)); await hook('payment.captured', pay(o1.order_id));
    await until(() => mailsTo(TEAM).includes('Paid twice: ' + C.name), 'the team email');
    assert.equal(await d.collection('events').countDocuments({ type: 'student.enrolled', 'data.lead.name': C.name }), 1);
  });
  await test('never paid: we ask 8 times, then stop; a late payment still counts', async () => {
    const C = person(), o = await order(C);
    let n = 0;
    while ((await payOf(o)).status === 'created' && n < 20) { await due(o); await reconcilePayments(); n++; }
    assert.equal(n, 8); assert.equal((await payOf(o)).status, 'expired');
    await hook('payment.captured', pay(o.order_id));
    assert.equal((await payOf(o)).status, 'paid'); assert.equal((await leadOf(C)).status, 'enrolled');
  });
  await test('Razorpay down: the enquiry is kept, no payment is lost', async () => {
    const C = person(), o = await order(C), D = person();
    down = true;
    try {
      const r = await startOrder((await enquire(D)).data.checkout);
      assert.equal(r.status, 502); assert.match(r.data.error, /We have your details/); assert.ok(await leadOf(D));
      assert.equal((await verify(o, pay(o.order_id))).data.status, 'processing');
      await due(o); await reconcilePayments();
      const x = await payOf(o); assert.equal(x.status, 'created'); assert.equal(x.checks, 0);
    } finally { down = false; }
    await due(o); await reconcilePayments();
    assert.equal((await payOf(o)).status, 'paid');
  });
  await test('the server stopped between "paid" and "enrolled": finished later, once', async () => {
    const C = person(), o = await order(C), p = pay(o.order_id);
    await P.updateOne({ order_id: o.order_id }, {
      $set: { status: 'paid', payment_id: p.id, paid_amount: p.amount, paid_at: new Date(), updated_at: new Date(Date.now() - 300e3), fulfil_lock: new Date(Date.now() - 1000), done: { event: true } },
      $unset: { next_check_at: '' }
    });
    await Promise.all([reconcilePayments(), reconcilePayments()]);
    assert.equal((await leadOf(C)).status, 'enrolled'); assert.ok((await payOf(o)).fulfilled_at);
    assert.equal(await eventsOf(C, 'payment.succeeded'), 0); assert.equal(await eventsOf(C, 'student.enrolled'), 1);
  });
  await test('enquiry deleted, or its email changed by someone else, before paying: the payer gets the course', async () => {
    const C = person(), o = await order(C);
    await L.deleteOne({ email: C.email }); await verify(o, pay(o.order_id));
    assert.equal((await leadOf(C)).status, 'enrolled');
    const E = person(), o2 = await order(E);
    await enquire({ ...E, email: 'thief@example.com' }, { pay: false }); await verify(o2, pay(o2.order_id));
    assert.equal((await leadOf(E)).status, 'enrolled');
    assert.equal(await d.collection('events').countDocuments({ type: 'student.enrolled', 'data.lead.email': 'thief@example.com' }), 0);
  });

  section('Refunds');
  await test('partly, then fully: recorded once each, access stays, the team is told', async () => {
    const part = { ...pB, amount_refunded: 50000, refund_status: 'partial' };
    await hook('refund.processed', part); await hook('refund.processed', part);
    let x = await payOf(oB);
    assert.deepEqual([x.status, x.amount_refunded], ['paid', 50000]);
    await hook('refund.processed', { ...pB, status: 'refunded', amount_refunded: 149900, refund_status: 'full' }); await hook('refund.processed', part);
    x = await payOf(oB);
    assert.deepEqual([x.status, x.amount_refunded], ['refunded', 149900]);
    assert.equal(await eventsOf(B, 'payment.refunded'), 2); assert.equal((await leadOf(B)).status, 'enrolled');
    await until(() => mailsTo(TEAM).filter((s) => s === 'Refunded: ' + B.name).length === 2, 'the team emails');
  });
  await test('a refund that is only planned (refund.created) is not recorded', async () => {
    await hook('refund.created', { ...pA, amount_refunded: 149900 }); assert.equal((await payOf(oA)).amount_refunded, 0);
  });

  section('Coming back from Razorpay\'s own page (inside Instagram or Facebook)');
  const back = (f) => web('POST', '/api/razorpay-callback', new URLSearchParams(f).toString(), { headers: { 'X-Requested-With': '', Origin: 'https://api.razorpay.com', 'Content-Type': 'application/x-www-form-urlencoded' } });
  await test('paid: enrolled, and sent back to the page, which asks the server', async () => {
    const C = person(), o = await order(C), p = pay(o.order_id);
    const r = await back({ razorpay_order_id: o.order_id, razorpay_payment_id: p.id, razorpay_signature: sig(o.order_id, p.id) });
    assert.equal(r.status, 303); assert.equal(r.headers.get('location'), `/?order=${o.order_id}#enroll`);
    assert.equal((await leadOf(C)).status, 'enrolled'); assert.equal((await web('GET', '/api/payments?order=' + o.order_id)).data.status, 'paid');
  });
  await test('faked, failed or empty: nobody enrolled, never sent to another site', async () => {
    const o = await order(person());
    const tries = [{}, { razorpay_order_id: o.order_id, razorpay_payment_id: 'pay_fake000000', razorpay_signature: 'a'.repeat(64) }, { razorpay_order_id: '//evil.example' }, { 'error[code]': 'BAD_REQUEST_ERROR' }];
    for (const f of tries) assert.equal((await back(f)).headers.get('location'), '/?order=failed#enroll');
    assert.equal((await payOf(o)).status, 'created'); assert.equal((await web('GET', '/api/razorpay-callback')).status, 303);
  });

  section('Admin');
  const login = async (email, password) => {
    const r = await web('POST', '/api/auth', { email, password }, { headers: { 'X-Admin-Path': PANEL } });
    assert.equal(r.status, 200, r.text);
    return { headers: { Cookie: r.headers.get('set-cookie').split(';')[0] } };
  };
  await test('the payments list needs a full admin', async () => {
    assert.equal((await web('GET', '/api/payments')).status, 401);
    const c = await login('staff@example.com', 'pay test password 2');
    assert.equal((await web('GET', '/api/payments', undefined, c)).status, 403);
    assert.equal((await web('POST', '/api/payments?action=check&id=' + (await payOf(oA))._id, {}, c)).status, 403);
  });
  await test('it shows payments and set-up, never a secret; "Check now" works', async () => {
    const c = await login('boss@example.com', 'pay test password 1');
    const r = await web('GET', '/api/payments', undefined, c);
    assert.equal(r.status, 200); assert.ok(r.data.payments.length > 10);
    assert.equal(r.data.setup.webhook_url, BASE + '/api/payment-webhook'); assert.ok(r.data.setup.last_webhook_at);
    assert.ok(!r.text.includes(KEY_SECRET) && !r.text.includes(HOOK_SECRET));
    const C = person(), o = await order(C); pay(o.order_id);
    const k = await web('POST', '/api/payments?action=check&id=' + (await payOf(o))._id, {}, c);
    assert.equal(k.data.payment.status, 'paid'); assert.equal((await leadOf(C)).status, 'enrolled');
  });

  await test('Enquiries show each person\'s payments, also to a login with the "user" role', async () => {
    const c = await login('staff@example.com', 'pay test password 2');
    const r = await web('GET', '/api/leads', undefined, c);
    assert.equal(r.status, 200);
    const of = (p) => r.data.find((l) => l.email === p.email).payments;
    assert.deepEqual(of(B).map((p) => [p.status, p.payment_id, p.amount, p.amount_refunded]), [['refunded', pB.id, 149900, 149900]]);
    assert.equal(of(X)[0].status, 'created'); assert.equal(of(X)[0].payment_id, null);
    assert.ok(r.data.some((l) => l.payments.length === 0), 'an enquiry without a payment');
    assert.ok(r.data.some((l) => l.payments.length === 2), 'someone with two');
    assert.ok(!/"fee"|"order_id"|"fulfil/.test(r.text), 'no internal details');
  });

  section('Without keys');
  await test('the site works as before: no ticket, no order, webhook closed', async () => {
    await startSite(WEB_OFF, { RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', RAZORPAY_WEBHOOK_SECRET: '' });
    const at = async (method, p, b) => {
      const r = await fetch(`http://localhost:${WEB_OFF}${p}`, { method, headers: { 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' }, body: b && JSON.stringify(b) });
      return [r.status, await r.json()];
    };
    assert.equal((await at('GET', '/api/settings'))[1].online_payment, undefined);
    assert.deepEqual(await at('POST', '/api/leads', { ...person(), pay: true }), [201, { ok: true }]);
    assert.equal((await at('POST', '/api/payments?action=order', { checkout: oA.checkout }))[0], 503);
    assert.equal((await at('POST', '/api/payment-webhook', {}))[0], 503);
  });
  await test('no server errors in the log', () => {
    assert.deepEqual(site.log.split('\n').filter((l) => /TypeError|ReferenceError|MongoServerError|unhandled|webhook failed/.test(l)), []);
  });
} catch (e) { failed++; console.error(e); }
finally {
  servers.forEach((s) => s.kill());
  [rzp, smtp, lms].forEach((s) => { s.close(); s.closeAllConnections?.(); });
  if (d && d.databaseName === DB) await d.dropDatabase();
  await closeDb();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
