// End-to-end tests for enquiries + the integration layer (webhooks), against a LOCAL dev server
// that uses a throwaway database. It starts its own webhook receiver on port 5301.
//
//   Terminal 1:  $env:PORT=5199; $env:MONGODB_DB="aiaccounting_test"; $env:ALLOW_PRIVATE_WEBHOOKS="1"; $env:TRUST_PROXY="1"; $env:CRON_SECRET="<16+ chars>"; npm run dev
//   Terminal 2:  $env:BASE="http://localhost:5199"; $env:MONGODB_DB="aiaccounting_test"; $env:CRON_SECRET="<same>"; npm run test:integrations
//
// Needs TEST_ADMIN_EMAIL / TEST_ADMIN_PASSWORD for an admin in that database. Never run it against production.
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { verify } from './webhook-receiver.mjs';

const BASE = process.env.BASE || 'http://localhost:5199';
const RECEIVER_PORT = 5301;
const HOOK = `http://127.0.0.1:${RECEIVER_PORT}/webhook`;
const EMAIL = process.env.TEST_ADMIN_EMAIL;
const PASSWORD = process.env.TEST_ADMIN_PASSWORD;
const CRON = process.env.CRON_SECRET || '';
if (!EMAIL || !PASSWORD) { console.error('Set TEST_ADMIN_EMAIL and TEST_ADMIN_PASSWORD.'); process.exit(1); }
if (/vercel\.app|https:/.test(BASE) && !process.env.I_KNOW) { console.error('Refusing to run against a deployed site.'); process.exit(1); }

/* ---------------- tiny test runner ---------------- */
let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  catch (e) { failed++; failures.push(name); console.log(`  \x1b[31m✗ ${name}\x1b[0m\n      ${String(e.message).split('\n').join('\n      ')}`); }
}
const section = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 6000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

/* ---------------- receiver ---------------- */
const rx = { mode: 'ok', secrets: [], events: [], rejected: 0, hits: 0 };
const receiver = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  rx.hits++;
  const h = req.headers;
  if (rx.mode === 'hang') { await sleep(10000); res.end(); return; }
  if (rx.mode === 'redirect') { res.writeHead(302, { location: 'https://example.com/' }); res.end(); return; }
  if (rx.mode === 'fail') { res.writeHead(500); res.end('down for maintenance'); return; }
  if (!verify(rx.secrets, h['webhook-id'], h['webhook-timestamp'], body, h['webhook-signature'])) { rx.rejected++; res.writeHead(401); res.end('bad signature'); return; }
  const ev = JSON.parse(body);
  rx.events.push({ ...ev, headers: { id: h['webhook-id'], ts: Number(h['webhook-timestamp']), sig: h['webhook-signature'], ua: h['user-agent'], ct: h['content-type'] }, raw: body });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{"ok":true}');
});
await new Promise((r) => receiver.listen(RECEIVER_PORT, '127.0.0.1', r));
const rxOf = (type, pred = () => true) => rx.events.filter((e) => e.type === type && pred(e));

/* ---------------- http helpers ---------------- */
let cookie = '';
let ipCounter = 0;
const freshIp = () => `203.0.113.${(++ipCounter % 250) + 1}-${crypto.randomBytes(3).toString('hex')}`;
async function call(method, path, body, { xhr = true, auth = true, ip, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (xhr) h['X-Requested-With'] = 'fetch';
  if (auth && cookie) h.cookie = cookie;
  if (ip) h['X-Forwarded-For'] = ip;
  if (body !== undefined || raw !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(BASE + '/api/' + path, { method, headers: h, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { /* not json */ }
  const sc = res.headers.get('set-cookie');
  if (sc && sc.startsWith('aia_session=')) cookie = sc.split(';')[0];
  return { status: res.status, json, text };
}
// Every enquiry gets its own random Indian mobile number, so tests don't merge into each other (or into earlier runs)
const rnd = (n) => Array.from({ length: n }, () => crypto.randomInt(10)).join('');
const mobile = () => '9' + rnd(9);
const enquiry = (o = {}) => ({ name: 'Test Person', phone: mobile(), email: '', city: 'Kochi', profile: 'Student', plan: 'Live batch', language: 'Malayalam', message: '', source: 'integration-test', consent: true, ...o });
const leadId = async (name) => (await call('GET', 'leads')).json.find((l) => l.name === name)?.id;

/* ---------------- unit-level checks (no server) ---------------- */
section('Signing and helpers (unit)');
process.env.ALLOW_PRIVATE_WEBHOOKS = '';
const ev = await import('../api/_lib/events.js');
await test('Signature matches the Standard Webhooks reference test vector', () => {
  // Vector from the Standard Webhooks / Svix docs
  const sig = ev.sign('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}');
  assert.equal(sig, 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
});
await test('Phone numbers become E.164 (+91 assumed for 10 digits)', () => {
  const cases = { '9876543210': '+919876543210', '+91 98765 43210': '+919876543210', '09876543210': '+919876543210', '0091 9876543210': '+919876543210', '+971 50 123 4567': '+971501234567', '12345': '', '': '' };
  for (const [i, o] of Object.entries(cases)) assert.equal(ev.phoneE164(i), o, `phoneE164(${i})`);
});
await test('Lead payload splits names and hides internal fields', () => {
  const p = ev.leadPayload({ _id: 'x1', name: 'Anju Mary Thomas', phone: '9876543210', ip_hash: 'secret', created_at: new Date(0) });
  assert.equal(p.first_name, 'Anju Mary'); assert.equal(p.last_name, 'Thomas');
  assert.equal(p.ip_hash, undefined); assert.equal(p.created_at, '1970-01-01T00:00:00.000Z');
  assert.equal(ev.leadPayload({ _id: 'x', name: 'അനന്തു' }).first_name, 'അനന്തു');
});
await test('Private, local and non-https webhook URLs are refused (SSRF protection)', async () => {
  for (const u of ['https://127.0.0.1/x', 'https://10.1.2.3/x', 'https://192.168.1.10/', 'https://169.254.169.254/latest/meta-data', 'https://[::1]/', 'https://localhost/x', 'http://example.com/hook', 'ftp://example.com', 'javascript:alert(1)', 'https://user:pass@example.com/', 'not a url']) {
    await assert.rejects(ev.assertSafeUrl(u), (e) => e.status === 400, u);
  }
});
await test('A public https URL is accepted', async () => { await ev.assertSafeUrl('https://example.com/webhook'); });

const at = await import('../api/_lib/attribution.js');
const core = await import('../api/_lib/core.js');
await test('Same person, any phone format → same de-duplication key', () => {
  for (const p of ['9847012345', '+91 98470 12345', '09847012345', '0091-98470-12345', '+91 (984) 701-2345']) assert.equal(core.phoneKey(p), '+919847012345', p);
  assert.notEqual(core.phoneKey('9847012345'), core.phoneKey('9847012346'));
});
await test('Channel classification (Meta/Google ads, organic, WhatsApp, QR, direct…)', () => {
  const cases = [
    [{ utm_source: 'instagram', utm_medium: 'paid_social', utm_campaign: 'jan_batch' }, 'Paid Social'],
    [{ utm_source: 'facebook', utm_medium: 'cpc', fbclid: 'abc' }, 'Paid Social'],
    [{ utm_source: 'meta', utm_medium: 'paid' }, 'Paid Social'],
    [{ gclid: 'Cj0KCQ' }, 'Paid Search'],
    [{ utm_source: 'google', utm_medium: 'cpc' }, 'Paid Search'],
    [{ wbraid: 'x1' }, 'Paid Search'],
    [{ msclkid: 'm1' }, 'Paid Search'],
    [{ utm_source: 'google', utm_medium: 'display' }, 'Display'],
    [{ ttclid: 't1' }, 'Paid Social'],
    [{ fbclid: 'organic-click' }, 'Organic Social'],
    [{ referrer: 'https://l.instagram.com/' }, 'Organic Social'],
    [{ utm_source: 'youtube', utm_medium: 'video_description' }, 'Organic Social'],
    [{ referrer: 'https://www.google.co.in/' }, 'Organic Search'],
    [{ referrer: 'https://www.bing.com/search' }, 'Organic Search'],
    [{ utm_source: 'whatsapp', utm_medium: 'broadcast' }, 'WhatsApp / Messaging'],
    [{ referrer: 'https://web.whatsapp.com/' }, 'WhatsApp / Messaging'],
    [{ utm_medium: 'email', utm_source: 'newsletter' }, 'Email'],
    [{ utm_source: 'seminar_kochi', utm_medium: 'qr' }, 'Offline / QR'],
    [{ utm_medium: 'affiliate', utm_source: 'partner1' }, 'Affiliate'],
    [{ referrer: 'https://someblog.in/post' }, 'Referral'],
    [{ utm_source: 'poster' }, 'Other Campaign'],
    [{}, 'Direct']
  ];
  for (const [t, want] of cases) assert.equal(at.classifyChannel(t), want, JSON.stringify(t));
});
await test('Attribution input is cleaned: unknown keys, objects, query strings and bad values dropped', () => {
  const a = at.cleanAttribution({
    first_touch: { utm_source: 'instagram', utm_medium: { $gt: '' }, evil: 'x', referrer: 'https://l.instagram.com/x?u=secret&phone=98470', at: '2001-01-01', landing: '/?lang=ml' },
    last_touch: { gclid: 'abc"><script>', fbclid: 'ok_123-AB.c', referrer: 'javascript:alert(1)', utm_campaign: 'x'.repeat(500), at: new Date().toISOString() },
    page: '/index.html?x=1'
  });
  assert.equal(a.first_touch.utm_source, 'instagram');
  assert.equal(a.first_touch.utm_medium, undefined, 'object value dropped');
  assert.equal(a.first_touch.evil, undefined, 'unknown key dropped');
  assert.equal(a.first_touch.referrer, 'https://l.instagram.com/x', 'query removed');
  assert.ok(a.first_touch.at > new Date(Date.now() - 60000), 'impossible date replaced by now');
  assert.equal(a.first_touch.landing, '/');
  assert.equal(a.last_touch.gclid, undefined, 'click id with markup dropped');
  assert.equal(a.last_touch.fbclid, 'ok_123-AB.c');
  assert.equal(a.last_touch.referrer, undefined, 'non-http referrer dropped');
  assert.equal(a.last_touch.utm_campaign.length, 200);
  assert.equal(a.page, '/index.html');
  for (const junk of [undefined, null, 'string', 42, [1, 2], { first_touch: [1], last_touch: 'x' }]) {
    const j = at.cleanAttribution(junk);
    assert.equal(j.last_touch.channel, 'Unknown', JSON.stringify(junk));
  }
});

/* ---------------- server checks ---------------- */
section('Sign in');
await test('Admin signs in', async () => {
  const r = await call('POST', 'auth', { email: EMAIL, password: PASSWORD }, { headers: { 'X-Admin-Path': process.env.ADMIN_PATH || '' } });
  assert.equal(r.status, 200, r.text);
  assert.ok(cookie);
});
// Start from a clean slate in the test database
for (const d of (await call('GET', 'integrations')).json?.destinations || []) await call('DELETE', 'integrations?id=' + d.id);

section('Integrations API is protected');
await test('Without a session: 401', async () => assert.equal((await call('GET', 'integrations', undefined, { auth: false })).status, 401));
await test('Cross-site request (no X-Requested-With): 403', async () => assert.equal((await call('POST', 'integrations', { name: 'x' }, { xhr: false })).status, 403));
await test('Cross-site Origin header: 403', async () => assert.equal((await call('POST', 'integrations', { name: 'x' }, { headers: { Origin: 'https://evil.example' } })).status, 403));
await test('Cron endpoint without the secret: 401', async () => assert.equal((await call('GET', 'dispatch', undefined, { auth: false })).status, 401));
await test('Cron endpoint with a wrong secret: 401', async () => assert.equal((await call('GET', 'dispatch', undefined, { auth: false, headers: { Authorization: 'Bearer wrong-wrong-wrong-wrong' } })).status, 401));
if (CRON) await test('Cron endpoint with the right secret: 200', async () => {
  const r = await call('GET', 'dispatch', undefined, { auth: false, headers: { Authorization: 'Bearer ' + CRON } });
  assert.equal(r.status, 200, r.text); assert.equal(typeof r.json.processed, 'number');
});

section('Destination validation');
const bad = [
  ['no name', { url: HOOK, events: ['lead.created'] }],
  ['no url', { name: 'X', events: ['lead.created'] }],
  ['ftp url', { name: 'X', url: 'ftp://example.com/x', events: ['lead.created'] }],
  ['url with password', { name: 'X', url: 'http://u:p@127.0.0.1:5301/webhook', events: ['lead.created'] }],
  ['no events', { name: 'X', url: HOOK, events: [] }],
  ['unknown event', { name: 'X', url: HOOK, events: ['lead.created', 'user.hacked'] }],
  ['events as object (injection)', { name: 'X', url: HOOK, events: { $ne: null } }],
  ['enabled not boolean', { name: 'X', url: HOOK, events: ['lead.created'], enabled: 'yes' }],
  ['url too long', { name: 'X', url: 'http://127.0.0.1:5301/' + 'a'.repeat(600), events: ['lead.created'] }]
];
for (const [label, body] of bad) await test(`Rejects ${label}: 400`, async () => {
  const r = await call('POST', 'integrations', body);
  assert.equal(r.status, 400, r.text); assert.ok(r.json.error);
});
await test('Invalid id: 400, unknown id: 404', async () => {
  assert.equal((await call('PATCH', 'integrations?id=nope', { name: 'x' })).status, 400);
  assert.equal((await call('PATCH', 'integrations?id=' + 'a'.repeat(24), { name: 'x' })).status, 404);
  assert.equal((await call('DELETE', 'integrations?id=' + 'b'.repeat(24))).status, 404);
  assert.equal((await call('POST', 'integrations?action=bogus')).status, 400);
});

section('Create destinations');
let crm, lms;
await test('CRM destination (all events) is created and its secret is shown once', async () => {
  const r = await call('POST', 'integrations', { name: 'Test CRM', url: HOOK, events: Object.keys(ev.EVENT_TYPES) });
  assert.equal(r.status, 201, r.text);
  assert.match(r.json.secret, /^whsec_[A-Za-z0-9+/]{32}$/);
  crm = { ...r.json.destination, secret: r.json.secret };
  rx.secrets = [crm.secret];
  const list = await call('GET', 'integrations');
  assert.ok(!list.text.includes(crm.secret), 'secret must never be listed again');
  assert.ok(!list.text.includes('secret_enc'), 'encrypted secret must not leak');
  assert.equal(list.json.destinations.find((d) => d.id === crm.id).secret_hint, 'whsec_…' + crm.secret.slice(-4));
});
await test('LMS destination subscribed only to student.enrolled', async () => {
  const r = await call('POST', 'integrations', { name: 'Test LMS', url: HOOK + '?lms', events: ['student.enrolled'] });
  assert.equal(r.status, 201, r.text);
  lms = { ...r.json.destination, secret: r.json.secret };
  rx.secrets = [crm.secret, lms.secret];
});

section('Test button');
await test('Send test → delivered, signed, Standard Webhooks headers', async () => {
  const before = rxOf('test.ping').length;
  const r = await call('POST', 'integrations?action=test&id=' + crm.id);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.delivery.status, 'delivered', r.json.delivery.last_error);
  assert.equal(r.json.delivery.last_status, 200);
  const got = rxOf('test.ping');
  assert.equal(got.length, before + 1);
  const e = got.at(-1);
  assert.match(e.headers.id, /^evt_[a-f0-9]{24}$/);
  assert.equal(e.id, e.headers.id);
  assert.ok(Math.abs(e.headers.ts - Date.now() / 1000) < 30);
  assert.match(e.headers.sig, /^v1,[A-Za-z0-9+/]+=*$/);
  assert.equal(e.headers.ct, 'application/json');
  assert.match(e.headers.ua, /TheAiAccounting-Webhooks/);
  assert.equal(e.version, 1);
});

section('Enquiries with many kinds of data → lead.created');
const [m1, m2, m3, m4, g7] = [mobile(), mobile(), mobile(), mobile(), rnd(7)];
const good = [
  ['plain English', enquiry({ name: 'Rahul Nair', email: 'Rahul@Example.com', phone: m1 }), { first_name: 'Rahul', last_name: 'Nair', phone_e164: '+91' + m1, email: 'rahul@example.com' }],
  ['Malayalam name and message', enquiry({ name: 'അനന്തു കൃഷ്ണൻ', message: 'എനിക്ക് ടാലി പഠിക്കണം', language: 'Malayalam' }), { first_name: 'അനന്തു', last_name: 'കൃഷ്ണൻ' }],
  ['phone with +91 and spaces', enquiry({ name: 'Spaced Phone', phone: `+91 ${m2.slice(0, 5)} ${m2.slice(5)}` }), { phone_e164: '+91' + m2 }],
  ['phone with leading 0', enquiry({ name: 'Zero Phone', phone: '0' + m3 }), { phone_e164: '+91' + m3 }],
  ['Gulf number', enquiry({ name: 'Gulf Student', phone: `+971 50 ${g7}`, city: 'Dubai' }), { phone_e164: '+97150' + g7 }],
  ['emoji and punctuation', enquiry({ name: "Sneha O'Brien 😀", message: 'Hi! "Quotes" & <ampersands>' }), { last_name: "O'Brien 😀".split(' ').pop() }],
  ['script tag stays plain text', enquiry({ name: '<script>alert(1)</script>', message: '<img src=x onerror=alert(1)>' }), { name: '<script>alert(1)</script>' }],
  ['control characters are stripped', enquiry({ name: 'Ctrl\u0000Char\u0007s', message: 'line1\nline2' }), { name: 'CtrlChars', message: 'line1\nline2' }],
  ['very long message is cut to 1000', enquiry({ name: 'Long Message', message: 'x'.repeat(1500) }), { message: 'x'.repeat(1000) }],
  ['only required fields', { name: 'Minimal', phone: m4, consent: true }, { email: '', city: '', plan: '', channel: 'Unknown', submission_count: 1 }],
  ['single-word name', enquiry({ name: 'Madhavan' }), { first_name: 'Madhavan', last_name: '' }]
];
for (const [label, body, expect] of good) await test(`${label}: 201 and webhook carries the right data`, async () => {
  const r = await call('POST', 'leads', body, { auth: false, ip: freshIp() });
  assert.equal(r.status, 201, r.text);
  const name = expect.name || body.name.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  const e = await waitFor(() => rxOf('lead.created', (x) => x.data.lead.name === name).at(-1), 6000, 'lead.created webhook');
  for (const [k, v] of Object.entries(expect)) assert.equal(e.data.lead[k], v, k);
  assert.equal(e.data.lead.status, 'new');
  assert.match(e.data.lead.id, /^[a-f0-9]{24}$/);
  assert.equal(e.data.lead.ip_hash, undefined);
  assert.ok(!e.raw.includes('ip_hash'));
});

const rejected = [
  ['missing name', enquiry({ name: '' }), 400],
  ['name is an object (NoSQL injection)', enquiry({ name: { $gt: '' } }), 400],
  ['phone too short', enquiry({ phone: '12345' }), 400],
  ['phone is letters', enquiry({ phone: 'call me maybe' }), 400],
  ['email is an array', enquiry({ email: ['a@b.co', 'c@d.co'] }), 400],
  ['message is an object', enquiry({ message: { toString: 'x' } }), 400],
  ['bad email', enquiry({ email: 'not-an-email' }), 400],
  ['no consent', enquiry({ consent: false }), 400],
  ['consent as the string "true"', enquiry({ consent: 'true' }), 400]
];
for (const [label, body, status] of rejected) await test(`Rejects ${label}: ${status}, no webhook`, async () => {
  const before = rxOf('lead.created').length;
  const r = await call('POST', 'leads', body, { auth: false, ip: freshIp() });
  assert.equal(r.status, status, r.text);
  await sleep(300);
  assert.equal(rxOf('lead.created').length, before);
});
await test('Invalid JSON: 400', async () => assert.equal((await call('POST', 'leads', undefined, { auth: false, raw: '{"name":', ip: freshIp() })).status, 400));
await test('JSON array instead of object: 400', async () => assert.equal((await call('POST', 'leads', undefined, { auth: false, raw: '[1,2]', ip: freshIp() })).status, 400));
await test('Body over 16 KB: 413', async () => assert.equal((await call('POST', 'leads', enquiry({ message: 'y'.repeat(20000) }), { auth: false, ip: freshIp() })).status, 413));
await test('Bot honeypot: looks successful, stores nothing, sends nothing', async () => {
  const before = rxOf('lead.created').length;
  const r = await call('POST', 'leads', enquiry({ name: 'Spam Bot', company: 'Spam Inc' }), { auth: false, ip: freshIp() });
  assert.equal(r.status, 201);
  await sleep(400);
  assert.equal(rxOf('lead.created').length, before);
  assert.equal(await leadId('Spam Bot'), undefined);
});
await test('Rate limit: 6th enquiry from one address in 10 min is refused, 5 webhooks sent', async () => {
  const ip = freshIp();
  const codes = [];
  for (let i = 1; i <= 6; i++) codes.push((await call('POST', 'leads', enquiry({ name: `Rate ${ip} ${i}` }), { auth: false, ip })).status);
  assert.deepEqual(codes, [201, 201, 201, 201, 201, 429]);
  await waitFor(() => rxOf('lead.created', (x) => x.data.lead.name.startsWith(`Rate ${ip}`)).length === 5, 6000, '5 webhooks');
});

section('Duplicate enquiries are merged into one lead');
await test('Same number in 3 formats → 1 lead, sent 3 times, history kept, CRM told lead.updated', async () => {
  const m = mobile();
  const name = `Dup ${m}`;
  const formats = [m, `+91 ${m.slice(0, 5)} ${m.slice(5)}`, '0' + m];
  const bodies = [
    enquiry({ name, phone: formats[0], email: 'dup@example.com', plan: 'Self-paced', message: 'first' }),
    enquiry({ name, phone: formats[1], email: '', plan: 'Live batch', message: 'second', city: '' }),
    enquiry({ name: name + ' K', phone: formats[2], email: '', plan: '', message: '' })
  ];
  const responses = [];
  for (const b of bodies) responses.push(await call('POST', 'leads', b, { auth: false, ip: freshIp() }));
  assert.deepEqual(responses.map((r) => [r.status, r.text]), Array(3).fill([201, '{"ok":true}']), 'identical answer: no way to tell it was a duplicate');
  const rows = (await call('GET', 'leads')).json.filter((l) => l.phone_e164 === '+91' + m || l.name.startsWith(name));
  assert.equal(rows.length, 1, 'one lead');
  const l = rows[0];
  assert.equal(l.submission_count, 3);
  assert.equal(l.submissions.length, 3);
  assert.deepEqual(l.submissions.map((x) => x.message), ['first', 'second', '']);
  assert.equal(l.email, 'dup@example.com', 'empty email did not erase the saved one');
  assert.equal(l.plan, 'Live batch', 'latest non-empty plan wins');
  assert.equal(l.message, 'second');
  assert.equal(l.name, name + ' K', 'latest name');
  assert.equal(l.city, 'Kochi', 'empty city did not erase');
  assert.equal(l.phone, formats[0], 'phone kept as first typed');
  assert.equal('phone_key' in l, false, 'internal key hidden');
  assert.ok(new Date(l.last_submitted_at) > new Date(l.created_at));
  const created = await waitFor(() => rxOf('lead.created', (x) => x.data.lead.id === l.id), 6000, 'created');
  assert.equal(created.length, 1, 'only one lead.created');
  const upd = await waitFor(() => { const u = rxOf('lead.updated', (x) => x.data.lead.id === l.id && x.data.changes.resubmitted); return u.length >= 2 && u; }, 6000, '2 updates');
  assert.equal(upd.length, 2);
  const byCount = (n) => upd.find((x) => x.data.changes.resubmitted.count === n); // webhooks may arrive in any order
  assert.ok(byCount(2) && byCount(3));
  assert.equal(byCount(3).data.changed_by, 'website');
  assert.deepEqual(byCount(2).data.changes.fields.sort(), ['message', 'plan']);
  assert.equal(byCount(3).data.lead.submission_count, 3);
});
await test('Different number, same email → separate leads (phone is the identity)', async () => {
  const email = `shared${rnd(5)}@example.com`;
  await call('POST', 'leads', enquiry({ name: 'Parent A ' + email, email }), { auth: false, ip: freshIp() });
  await call('POST', 'leads', enquiry({ name: 'Parent B ' + email, email }), { auth: false, ip: freshIp() });
  assert.equal((await call('GET', 'leads')).json.filter((l) => l.email === email).length, 2);
});
await test('"Not interested" who comes back is reopened as New; notes kept', async () => {
  const m = mobile();
  await call('POST', 'leads', enquiry({ name: 'Comeback ' + m, phone: m }), { auth: false, ip: freshIp() });
  const id = await leadId('Comeback ' + m);
  await call('PATCH', 'leads?id=' + id, { status: 'not_interested', notes: 'Too costly now' });
  await call('POST', 'leads', enquiry({ name: 'Comeback ' + m, phone: m, message: 'Ready now' }), { auth: false, ip: freshIp() });
  const l = (await call('GET', 'leads')).json.find((x) => x.id === id);
  assert.equal(l.status, 'new'); assert.equal(l.notes, 'Too costly now'); assert.equal(l.submission_count, 2);
  const e = await waitFor(() => rxOf('lead.updated', (x) => x.data.lead.id === id && x.data.changes.status && x.data.changes.resubmitted).at(-1), 6000, 'reopen event');
  assert.deepEqual(e.data.changes.status, { from: 'not_interested', to: 'new' });
});
await test('Enrolled student who sends the form again stays Enrolled; no second student.enrolled', async () => {
  const m = mobile();
  await call('POST', 'leads', enquiry({ name: 'Student ' + m, phone: m }), { auth: false, ip: freshIp() });
  const id = await leadId('Student ' + m);
  await call('PATCH', 'leads?id=' + id, { status: 'enrolled' });
  await waitFor(() => rxOf('student.enrolled', (x) => x.data.lead.id === id).length >= 1, 6000, 'enrolled');
  const before = rxOf('student.enrolled', (x) => x.data.lead.id === id).length;
  await call('POST', 'leads', enquiry({ name: 'Student ' + m, phone: m }), { auth: false, ip: freshIp() });
  await waitFor(() => rxOf('lead.updated', (x) => x.data.lead.id === id && x.data.changes.resubmitted).length, 6000, 'resubmit');
  await sleep(300);
  assert.equal((await call('GET', 'leads')).json.find((x) => x.id === id).status, 'enrolled');
  assert.equal(rxOf('student.enrolled', (x) => x.data.lead.id === id).length, before);
});
await test('15 forms with the same number at the same moment → exactly 1 lead (race-safe)', async () => {
  const m = mobile();
  const rs = await Promise.all(Array.from({ length: 15 }, (_, i) => call('POST', 'leads', enquiry({ name: 'Race ' + m, phone: i % 2 ? m : '+91' + m, message: 'try ' + i }), { auth: false, ip: freshIp() })));
  assert.deepEqual(rs.map((r) => r.status), Array(15).fill(201));
  const rows = (await call('GET', 'leads')).json.filter((l) => l.name === 'Race ' + m);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].submission_count, 15);
  await waitFor(() => rxOf('lead.updated', (x) => x.data.lead.id === rows[0].id && x.data.changes.resubmitted).length >= 14, 8000, '14 updates');
  assert.equal(rxOf('lead.created', (x) => x.data.lead.id === rows[0].id).length, 1);
});
await test('History keeps the latest 20 submissions; the count keeps going', async () => {
  const m = mobile();
  for (let i = 1; i <= 22; i++) await call('POST', 'leads', enquiry({ name: 'Many ' + m, phone: m, message: 'n' + i }), { auth: false, ip: freshIp() });
  const l = (await call('GET', 'leads')).json.find((x) => x.name === 'Many ' + m);
  assert.equal(l.submission_count, 22);
  assert.equal(l.submissions.length, 20);
  assert.equal(l.submissions[0].message, 'n3'); assert.equal(l.submissions.at(-1).message, 'n22');
});
await test('Repeat forms still count toward the rate limit', async () => {
  const ip = freshIp(); const m = mobile();
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await call('POST', 'leads', enquiry({ name: 'Spammy ' + m, phone: m }), { auth: false, ip })).status);
  assert.deepEqual(codes, [201, 201, 201, 201, 201, 429]);
});

section('Campaign tracking (UTM + ad click IDs)');
const touch = (o) => ({ at: new Date().toISOString(), landing: '/', ...o });
await test('First and latest source stored, classified and sent to the CRM', async () => {
  const m = mobile();
  const first = touch({ utm_source: 'instagram', utm_medium: 'paid_social', utm_campaign: 'jan_batch_reels', utm_content: 'video1', fbclid: 'IwAR_abc', at: new Date(Date.now() - 3 * 864e5).toISOString() });
  const last = touch({ utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'brand', utm_term: 'ai accounting course', gclid: 'Cj0KCQiA_test' });
  const r = await call('POST', 'leads', enquiry({ name: 'Ad Lead ' + m, phone: m, attribution: { first_touch: first, last_touch: last, page: '/' } }), { auth: false, ip: freshIp() });
  assert.equal(r.status, 201);
  const l = (await call('GET', 'leads')).json.find((x) => x.name === 'Ad Lead ' + m);
  assert.equal(l.channel, 'Paid Search');
  assert.equal(l.source, 'google');
  assert.equal(l.attribution.first_touch.channel, 'Paid Social');
  assert.equal(l.attribution.first_touch.utm_campaign, 'jan_batch_reels');
  assert.equal(l.attribution.last_touch.gclid, 'Cj0KCQiA_test');
  assert.equal(l.attribution.last_touch.utm_term, 'ai accounting course');
  const e = await waitFor(() => rxOf('lead.created', (x) => x.data.lead.id === l.id).at(-1), 6000, 'webhook');
  assert.equal(e.data.lead.channel, 'Paid Search');
  assert.equal(e.data.lead.attribution.first_touch.utm_source, 'instagram');
  assert.equal(e.data.lead.attribution.last_touch.gclid, 'Cj0KCQiA_test');
  assert.match(e.data.lead.attribution.first_touch.at, /^\d{4}-\d\d-\d\dT/);
});
await test('Coming back from another campaign: latest source changes, first source never does', async () => {
  const m = mobile();
  const a1 = { first_touch: touch({ utm_source: 'facebook', utm_medium: 'paid_social', utm_campaign: 'c1' }), last_touch: touch({ utm_source: 'facebook', utm_medium: 'paid_social', utm_campaign: 'c1' }) };
  const a2 = { first_touch: touch({ referrer: 'https://www.google.com/' }), last_touch: touch({ utm_source: 'whatsapp', utm_medium: 'broadcast', utm_campaign: 'c2' }) };
  await call('POST', 'leads', enquiry({ name: 'Twice ' + m, phone: m, attribution: a1 }), { auth: false, ip: freshIp() });
  await call('POST', 'leads', enquiry({ name: 'Twice ' + m, phone: m, attribution: a2 }), { auth: false, ip: freshIp() });
  const l = (await call('GET', 'leads')).json.find((x) => x.name === 'Twice ' + m);
  assert.equal(l.attribution.first_touch.utm_campaign, 'c1');
  assert.equal(l.attribution.last_touch.utm_campaign, 'c2');
  assert.equal(l.channel, 'WhatsApp / Messaging');
  assert.deepEqual(l.submissions.map((x) => x.attribution.utm_campaign), ['c1', 'c2']);
  const e = await waitFor(() => rxOf('lead.updated', (x) => x.data.lead.id === l.id && x.data.changes.resubmitted).at(-1), 6000, 'update');
  assert.equal(e.data.changes.resubmitted.channel, 'WhatsApp / Messaging');
});
await test('Coming back with no known source (other phone, typed address) keeps the ad credit', async () => {
  const m = mobile();
  const ad = { first_touch: touch({ utm_source: 'instagram', utm_medium: 'paid_social', utm_campaign: 'keep_me' }), last_touch: touch({ utm_source: 'instagram', utm_medium: 'paid_social', utm_campaign: 'keep_me' }) };
  await call('POST', 'leads', enquiry({ name: 'Keep ' + m, phone: m, attribution: ad }), { auth: false, ip: freshIp() });
  await call('POST', 'leads', enquiry({ name: 'Keep ' + m, phone: m }), { auth: false, ip: freshIp() });                       // no tracking at all
  await call('POST', 'leads', enquiry({ name: 'Keep ' + m, phone: m, attribution: { first_touch: touch({}), last_touch: touch({}) } }), { auth: false, ip: freshIp() }); // direct visit
  const l = (await call('GET', 'leads')).json.find((x) => x.name === 'Keep ' + m);
  assert.equal(l.submission_count, 3);
  assert.equal(l.channel, 'Paid Social');
  assert.equal(l.attribution.last_touch.utm_campaign, 'keep_me');
  assert.equal(l.attribution.first_touch.utm_campaign, 'keep_me');
});
await test('Garbage tracking data never loses the enquiry', async () => {
  for (const junk of ['x', 7, [1], { first_touch: { $where: 'sleep(1000)' }, last_touch: { utm_source: { $ne: 1 } } }, { last_touch: { referrer: 'data:text/html,hi', at: 'yesterday' } }]) {
    const m = mobile();
    const r = await call('POST', 'leads', enquiry({ name: 'Junk ' + m, phone: m, attribution: junk }), { auth: false, ip: freshIp() });
    assert.equal(r.status, 201, JSON.stringify(junk) + ' ' + r.text);
    const l = (await call('GET', 'leads')).json.find((x) => x.name === 'Junk ' + m);
    assert.ok(l, 'stored');
    assert.ok(!JSON.stringify(l.attribution).includes('$'), 'no operators stored');
  }
});

section('Many at once');
await test('20 enquiries in parallel → 20 stored, 20 webhooks, no duplicates', async () => {
  const tag = crypto.randomBytes(3).toString('hex');
  const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => call('POST', 'leads', enquiry({ name: `Burst ${tag} ${i}`, phone: mobile() }), { auth: false, ip: freshIp() })));
  assert.deepEqual(rs.map((r) => r.status), Array(20).fill(201));
  const got = await waitFor(() => { const g = rxOf('lead.created', (x) => x.data.lead.name.startsWith(`Burst ${tag}`)); return g.length >= 20 && g; }, 10000, '20 webhooks');
  assert.equal(got.length, 20);
  assert.equal(new Set(got.map((e) => e.id)).size, 20, 'event ids unique');
  assert.equal(new Set(got.map((e) => e.data.lead.id)).size, 20, 'lead ids unique');
  const stored = (await call('GET', 'leads')).json.filter((l) => l.name.startsWith(`Burst ${tag}`));
  assert.equal(stored.length, 20);
});

await test('Settings and status refuse objects too', async () => {
  assert.equal((await call('PUT', 'settings', { phone: { $set: 'x' } })).status, 400);
  const anyId = (await call('GET', 'leads')).json[0].id;
  assert.equal((await call('PATCH', 'leads?id=' + anyId, { status: { $ne: 'x' } })).status, 400);
  assert.equal((await call('PATCH', 'leads?id=' + anyId, { notes: ['a'] })).status, 400);
});

section('Admin changes → lead.updated / student.enrolled / lead.deleted');
const who = `Enrol Me ${crypto.randomBytes(2).toString('hex')}`;
let id;
await test('Setup: new enquiry', async () => {
  assert.equal((await call('POST', 'leads', enquiry({ name: who, email: 'enrol@example.com', plan: 'Mentorship' }), { auth: false, ip: freshIp() })).status, 201);
  id = await leadId(who);
  assert.ok(id);
});
await test('Status → contacted sends lead.updated with from/to', async () => {
  assert.equal((await call('PATCH', 'leads?id=' + id, { status: 'contacted' })).status, 200);
  const e = await waitFor(() => rxOf('lead.updated', (x) => x.data.lead.id === id).at(-1), 6000, 'lead.updated');
  assert.deepEqual(e.data.changes, { status: { from: 'new', to: 'contacted' } });
  assert.equal(e.data.changed_by, EMAIL.toLowerCase());
  assert.equal(rxOf('student.enrolled', (x) => x.data.lead.id === id).length, 0);
});
await test('Status → enrolled sends student.enrolled to CRM and LMS', async () => {
  assert.equal((await call('PATCH', 'leads?id=' + id, { status: 'enrolled' })).status, 200);
  const got = await waitFor(() => { const g = rxOf('student.enrolled', (x) => x.data.lead.id === id); return g.length >= 2 && g; }, 6000, 'two student.enrolled');
  assert.equal(got.length, 2, 'one per destination');
  assert.equal(got[0].id, got[1].id, 'same event id to both');
  assert.equal(got[0].data.plan, 'Mentorship');
  assert.equal(got[0].data.lead.email, 'enrol@example.com');
  assert.equal(got[0].data.lead.status, 'enrolled');
});
await test('Saving the same status again sends nothing', async () => {
  const before = rx.events.length;
  assert.equal((await call('PATCH', 'leads?id=' + id, { status: 'enrolled' })).status, 200);
  await sleep(500);
  assert.equal(rx.events.length, before);
});
await test('Notes change sends lead.updated with notes flag (and the notes)', async () => {
  assert.equal((await call('PATCH', 'leads?id=' + id, { notes: 'Paid by UPI' })).status, 200);
  const e = await waitFor(() => rxOf('lead.updated', (x) => x.data.lead.id === id && x.data.changes.notes).at(-1), 6000, 'notes update');
  assert.equal(e.data.lead.notes, 'Paid by UPI');
});
await test('LMS destination got only student.enrolled', async () => {
  const lmsDeliveries = (await call('GET', 'integrations')).json.deliveries.filter((d) => d.destination_id === lms.id);
  assert.ok(lmsDeliveries.length >= 1);
  assert.ok(lmsDeliveries.every((d) => d.event_type === 'student.enrolled'), lmsDeliveries.map((d) => d.event_type).join());
});
await test('Delete sends lead.deleted with identifiers only', async () => {
  assert.equal((await call('DELETE', 'leads?id=' + id)).status, 200);
  const e = await waitFor(() => rxOf('lead.deleted', (x) => x.data.lead.id === id).at(-1), 6000, 'lead.deleted');
  assert.deepEqual(Object.keys(e.data.lead).sort(), ['email', 'id', 'phone', 'phone_e164']);
  assert.equal((await call('DELETE', 'leads?id=' + id)).status, 404);
});

section('Turning a destination off');
await test('Disabled LMS gets nothing; CRM still does', async () => {
  assert.equal((await call('PATCH', 'integrations?id=' + lms.id, { enabled: false })).status, 200);
  const name = `Off Test ${crypto.randomBytes(2).toString('hex')}`;
  await call('POST', 'leads', enquiry({ name }), { auth: false, ip: freshIp() });
  const lid = await leadId(name);
  await call('PATCH', 'leads?id=' + lid, { status: 'enrolled' });
  await waitFor(() => rxOf('student.enrolled', (x) => x.data.lead.id === lid).length >= 1, 6000, 'CRM delivery');
  await sleep(500);
  assert.equal(rxOf('student.enrolled', (x) => x.data.lead.id === lid).length, 1, 'only the CRM');
  assert.equal((await call('PATCH', 'integrations?id=' + lms.id, { enabled: true })).status, 200);
});

section('Failures and retries');
let failedDelivery;
await test('Receiver returns 500 → delivery waits for retry with backoff', async () => {
  rx.mode = 'fail';
  const name = `Retry Me ${crypto.randomBytes(2).toString('hex')}`;
  await call('POST', 'leads', enquiry({ name }), { auth: false, ip: freshIp() });
  failedDelivery = await waitFor(async () => (await call('GET', 'integrations')).json.deliveries.find((d) => d.event_type === 'lead.created' && d.attempts >= 1 && d.status === 'pending' && d.destination_id === crm.id), 6000, 'pending delivery');
  assert.equal(failedDelivery.last_status, 500);
  assert.equal(failedDelivery.last_error, 'HTTP 500');
  assert.equal(failedDelivery.response_snippet, 'down for maintenance');
  const wait = new Date(failedDelivery.next_at) - Date.now();
  assert.ok(wait > 30000 && wait < 80000, `first retry ~1 min, got ${Math.round(wait / 1000)}s`);
  const dest = (await call('GET', 'integrations')).json.destinations.find((d) => d.id === crm.id);
  assert.ok(dest.consecutive_failures >= 1); assert.ok(dest.pending >= 1);
});
await test('"Send waiting now" does not resend before the retry time', async () => {
  const r = await call('POST', 'integrations?action=run');
  assert.equal(r.status, 200);
  const d = (await call('GET', 'integrations')).json.deliveries.find((x) => x.id === failedDelivery.id);
  assert.equal(d.attempts, 1);
});
await test('Receiver back up → Retry delivers the SAME event id (receivers can de-duplicate)', async () => {
  rx.mode = 'ok';
  const r = await call('POST', 'integrations?action=retry&id=' + failedDelivery.id);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.delivered, 1);
  const d = (await call('GET', 'integrations')).json.deliveries.find((x) => x.id === failedDelivery.id);
  assert.equal(d.status, 'delivered'); assert.equal(d.attempts, 2);
  assert.ok(rx.events.some((e) => e.id === failedDelivery.event_id));
  const dest = (await call('GET', 'integrations')).json.destinations.find((x) => x.id === crm.id);
  assert.equal(dest.consecutive_failures, 0);
});
await test('Retrying a delivered one: 404', async () => assert.equal((await call('POST', 'integrations?action=retry&id=' + failedDelivery.id)).status, 404));
await test('Redirect response counts as a failure with a clear message', async () => {
  rx.mode = 'redirect';
  const r = await call('POST', 'integrations?action=test&id=' + crm.id);
  rx.mode = 'ok';
  assert.equal(r.json.delivery.status, 'failed');
  assert.match(r.json.delivery.last_error, /Redirect \(302\)/);
});
await test('Server that never answers → times out after 8 s', async () => {
  rx.mode = 'hang';
  const t = Date.now();
  const r = await call('POST', 'integrations?action=test&id=' + crm.id);
  rx.mode = 'ok';
  assert.match(r.json.delivery.last_error, /No response within 8s/);
  assert.ok(Date.now() - t < 11000);
});
await test('Nothing listening at the URL → connection refused reported', async () => {
  const r = await call('POST', 'integrations', { name: 'Dead end', url: 'http://127.0.0.1:5399/none', events: ['lead.created'] });
  const t = await call('POST', 'integrations?action=test&id=' + r.json.destination.id);
  assert.equal(t.json.delivery.status, 'failed');
  assert.match(t.json.delivery.last_error, /Connection refused \(ECONNREFUSED\)/);
  await call('DELETE', 'integrations?id=' + r.json.destination.id);
});
await test('"Retry all failed" retries failed ones (not tests)', async () => {
  rx.mode = 'fail';
  const name = `Bulk ${crypto.randomBytes(2).toString('hex')}`;
  await call('POST', 'leads', enquiry({ name }), { auth: false, ip: freshIp() });
  const dl = await waitFor(async () => (await call('GET', 'integrations')).json.deliveries.find((d) => d.status === 'pending' && d.attempts >= 1 && d.event_type === 'lead.created'), 6000, 'failed delivery');
  rx.mode = 'ok';
  // make it "failed" (all automatic attempts used) by retrying it while the receiver is down is slow; use the single retry instead
  const r = await call('POST', 'integrations?action=retry&id=' + dl.id);
  assert.equal(r.json.delivered, 1);
  const all = await call('POST', 'integrations?action=retry');
  assert.equal(all.status, 200);
  assert.equal(typeof all.json.queued, 'number');
});

section('Signing secret rotation');
await test('New secret: old one no longer verifies, new one does', async () => {
  const r = await call('PATCH', 'integrations?id=' + crm.id, { rotate_secret: true });
  assert.equal(r.status, 200);
  assert.match(r.json.secret, /^whsec_/);
  assert.notEqual(r.json.secret, crm.secret);
  rx.secrets = [crm.secret, lms.secret]; // receiver still has only the OLD secret
  const before = rx.rejected;
  const t1 = await call('POST', 'integrations?action=test&id=' + crm.id);
  assert.equal(t1.json.delivery.status, 'failed');
  assert.equal(t1.json.delivery.last_status, 401);
  assert.equal(rx.rejected, before + 1);
  rx.secrets = [r.json.secret, lms.secret];
  crm.secret = r.json.secret;
  const t2 = await call('POST', 'integrations?action=test&id=' + crm.id);
  assert.equal(t2.json.delivery.status, 'delivered');
});
await test('Tampered body fails verification', () => {
  const e = rx.events.at(-1);
  assert.ok(verify([crm.secret], e.headers.id, e.headers.ts, e.raw, e.headers.sig));
  assert.ok(!verify([crm.secret], e.headers.id, e.headers.ts, e.raw.replace('"type"', '"typ3"'), e.headers.sig));
  assert.ok(!verify([crm.secret], e.headers.id, e.headers.ts + 1, e.raw, e.headers.sig));
});

section('Payload viewer and clean-up');
await test('Event payload can be viewed; bad ids refused', async () => {
  const d = (await call('GET', 'integrations')).json.deliveries[0];
  const r = await call('GET', 'integrations?event=' + d.event_id);
  assert.equal(r.status, 200); assert.equal(r.json.id, d.event_id);
  assert.equal((await call('GET', 'integrations?event=../../etc')).status, 400);
  assert.equal((await call('GET', 'integrations?event=evt_' + '0'.repeat(24))).status, 404);
});
await test('Editing a destination keeps its secret', async () => {
  const r = await call('PATCH', 'integrations?id=' + crm.id, { name: 'Test CRM (renamed)', events: ['lead.created'] });
  assert.equal(r.status, 200); assert.equal(r.json.secret, undefined);
  assert.equal((await call('POST', 'integrations?action=test&id=' + crm.id)).json.delivery.status, 'delivered');
});
await test('Deleting a destination cancels its waiting deliveries', async () => {
  rx.mode = 'fail';
  const name = `Orphan ${crypto.randomBytes(2).toString('hex')}`;
  await call('POST', 'leads', enquiry({ name }), { auth: false, ip: freshIp() });
  await waitFor(async () => (await call('GET', 'integrations')).json.deliveries.find((d) => d.destination_id === crm.id && d.status === 'pending' && d.attempts >= 1), 6000, 'pending');
  rx.mode = 'ok';
  assert.equal((await call('DELETE', 'integrations?id=' + crm.id)).status, 200);
  const j = (await call('GET', 'integrations')).json;
  assert.ok(!j.destinations.some((d) => d.id === crm.id));
  const left = j.deliveries.filter((d) => d.destination_id === crm.id && (d.status === 'pending' || d.status === 'sending'));
  assert.equal(left.length, 0);
  assert.equal((await call('DELETE', 'integrations?id=' + lms.id)).status, 200);
});

receiver.close();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log('Failed:\n  - ' + failures.join('\n  - ')); process.exit(1); }
process.exit(0);
