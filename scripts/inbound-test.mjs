// Tests for the inbound API (POST /api/inbound): other software updating enquiries with an API key.
// Runs against a LOCAL dev server and cleans up everything it creates. Starts a webhook receiver on
// port 5302 to check the side effects (lead.updated / student.enrolled, and no echo to the linked tool).
//
//   Terminal 1:  $env:PORT=5199; $env:ALLOW_PRIVATE_WEBHOOKS="1"; npm run dev
//   Terminal 2:  $env:BASE="http://localhost:5199"; npm run test:inbound
//
// Needs TEST_ADMIN_EMAIL / TEST_ADMIN_PASSWORD for a full admin. Never run it against production.
import http from 'node:http';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const BASE = process.env.BASE || 'http://localhost:5199';
const EMAIL = process.env.TEST_ADMIN_EMAIL;
const PASSWORD = process.env.TEST_ADMIN_PASSWORD;
if (!EMAIL || !PASSWORD) { console.error('Set TEST_ADMIN_EMAIL and TEST_ADMIN_PASSWORD.'); process.exit(1); }
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) { console.error('Refusing to run against anything but a local server.'); process.exit(1); }
const { db } = await import(pathToFileURL(path.resolve('api/_lib/core.js')).href);
const d = await db();

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  catch (e) { failed++; console.log(`  \x1b[31m✗ ${name}\x1b[0m\n      ${String(e.message).split('\n').join('\n      ')}`); }
}
const section = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 6000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for ' + what); await sleep(100); }
}

/* Webhook receiver: records everything (signatures are covered by test:integrations) */
const events = [];
const receiver = http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  try { events.push(JSON.parse(body)); } catch (e) { /* ignore */ }
  res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
});
await new Promise((r) => receiver.listen(5302, '127.0.0.1', r));

/* Admin session */
let cookie = '';
async function admin(method, p, body) {
  const r = await fetch(BASE + '/api/' + p, {
    method, headers: { 'X-Requested-With': 'fetch', 'X-Admin-Path': process.env.ADMIN_PATH || '', ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const t = await r.text(); let data = null; try { data = JSON.parse(t); } catch (e) { /* not json */ }
  return { status: r.status, data };
}
/* What the other software sends */
async function inbound(key, body, { method = 'POST', headers = {}, raw } = {}) {
  const r = await fetch(BASE + '/api/inbound', {
    method,
    headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: method === 'POST' ? raw ?? JSON.stringify(body) : undefined
  });
  const t = await r.text(); let data = null; try { data = JSON.parse(t); } catch (e) { /* not json */ }
  return { status: r.status, data, headers: r.headers };
}

const created = { keys: [], dests: [], leads: [] };
const lead = async (name, phone, email) => {
  const r = await fetch(BASE + '/api/leads', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' }, body: JSON.stringify({ name, phone, email, consent: true, plan: 'Recorded course' }) });
  assert.equal(r.status, 201, 'enquiry form');
  const doc = await d.collection('leads').findOne({ name });
  created.leads.push(doc._id);
  return doc;
};
const leadNow = (id) => d.collection('leads').findOne({ _id: id });
const eventsFor = (id) => d.collection('events').find({ 'data.lead.id': String(id) }).sort({ created_at: 1 }).toArray();

try {
  await d.collection('api_hits').deleteMany({});
  await d.collection('form_hits').deleteMany({});
  await d.collection('login_attempts').deleteMany({});
  const login = await admin('POST', 'auth', { email: EMAIL, password: PASSWORD });
  assert.equal(login.status, 200, 'admin sign-in');

  let KEY, KEY2, keyId, key2Id, destId, A, B;
  const stamp = String(Date.now()).slice(-5);

  section('Managing keys (admin)');
  await test('add a destination for the CRM (the receiver)', async () => {
    const r = await admin('POST', 'integrations', { name: 'Inbound test CRM', url: 'http://127.0.0.1:5302/hook', events: ['lead.created', 'lead.updated', 'student.enrolled', 'lead.deleted'] });
    assert.equal(r.status, 201, JSON.stringify(r.data)); destId = r.data.destination.id; created.dests.push(destId);
  });
  await test('create a key linked to that destination: shown once, stored only as a hash', async () => {
    const r = await admin('POST', 'api-keys', { name: 'Sales CRM test', destination_id: destId });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    KEY = r.data.key; keyId = r.data.api_key.id; created.keys.push(keyId);
    assert.match(KEY, /^aia_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
    assert.equal(r.data.api_key.destination, 'Inbound test CRM');
    const doc = await d.collection('api_keys').findOne({ key_id: KEY.slice(4, 16) });
    assert.ok(doc.hash && !JSON.stringify(doc).includes(KEY.slice(17)), 'secret part not stored');
    const list = await admin('GET', 'api-keys');
    assert.ok(!JSON.stringify(list.data).includes(KEY.slice(17)), 'the list never shows the key');
  });
  await test('a second key with no linked destination', async () => {
    const r = await admin('POST', 'api-keys', { name: 'Payments test' });
    assert.equal(r.status, 201); KEY2 = r.data.key; key2Id = r.data.api_key.id; created.keys.push(key2Id);
  });
  await test('names are required; unknown destination refused', async () => {
    assert.equal((await admin('POST', 'api-keys', { name: '  ' })).status, 400);
    assert.equal((await admin('POST', 'api-keys', { name: 'x', destination_id: '0123456789abcdef01234567' })).status, 400);
  });
  await test('the key list needs a signed-in admin', async () => {
    const r = await fetch(BASE + '/api/api-keys'); assert.equal(r.status, 401);
  });

  section('Checking the key');
  await test('GET with the key → ok and the key name', async () => {
    const r = await inbound(KEY, null, { method: 'GET' });
    assert.equal(r.status, 200); assert.equal(r.data.key.name, 'Sales CRM test');
  });
  await test('no key, wrong key, malformed key → 401 with WWW-Authenticate', async () => {
    for (const k of [null, KEY.slice(0, -1) + (KEY.endsWith('A') ? 'B' : 'A'), 'aia_123', 'Basic abc']) {
      const r = await inbound(k, { lead_id: '0123456789abcdef01234567', status: 'contacted' });
      assert.equal(r.status, 401, String(k)); assert.equal(r.data.code, 'unauthorized');
      assert.match(r.headers.get('www-authenticate') || '', /Bearer/);
    }
  });
  await test('called from a browser (Origin header) → 403, the key would be public', async () => {
    const r = await inbound(KEY, { lead_id: '0123456789abcdef01234567', status: 'contacted' }, { headers: { Origin: 'https://evil.example' } });
    assert.equal(r.status, 403); assert.equal(r.data.code, 'browser_not_allowed');
  });
  await test('admin-panel endpoints refuse the API key', async () => {
    const r = await fetch(BASE + '/api/leads', { headers: { Authorization: 'Bearer ' + KEY } });
    assert.equal(r.status, 401);
  });

  section('Validation');
  const bad = [
    ['not JSON', null, 'invalid_json', '{"status":'],
    ['unknown field (typo)', { lead_id: '0123456789abcdef01234567', stauts: 'enrolled' }, 'invalid_request'],
    ['no lead_id, phone or email', { status: 'enrolled' }, 'invalid_request'],
    ['bad status', { lead_id: '0123456789abcdef01234567', status: 'maybe' }, 'invalid_request'],
    ['nothing to update', { lead_id: '0123456789abcdef01234567' }, 'nothing_to_update'],
    ['bad lead_id', { lead_id: 'abc', status: 'contacted' }, 'invalid_request'],
    ['bad phone', { phone: '12', status: 'contacted' }, 'invalid_request'],
    ['object instead of text', { lead_id: { $ne: null }, status: 'contacted' }, 'invalid_request'],
    ['time in the future', { lead_id: '0123456789abcdef01234567', status: 'contacted', occurred_at: '2999-01-01T00:00:00Z' }, 'invalid_request'],
    ['wrong type', { type: 'lead.delete', lead_id: '0123456789abcdef01234567', status: 'contacted' }, 'invalid_request']
  ];
  for (const [name, body, code, raw] of bad) {
    await test(`${name} → 400 ${code}`, async () => {
      const r = await inbound(KEY, body, { raw });
      assert.equal(r.status, 400, JSON.stringify(r.data)); assert.equal(r.data.code, code); assert.ok(r.data.error);
    });
  }
  await test('not JSON content type → 415', async () => {
    const r = await inbound(KEY, null, { raw: 'status=enrolled', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    assert.equal(r.status, 415);
  });
  await test('body over 8 KB → 413', async () => {
    const r = await inbound(KEY, { lead_id: '0123456789abcdef01234567', note: 'x'.repeat(9000) });
    assert.equal(r.status, 413);
  });
  await test('unknown enquiry → 404 lead_not_found', async () => {
    const r = await inbound(KEY, { lead_id: '0123456789abcdef01234567', status: 'contacted' });
    assert.equal(r.status, 404); assert.equal(r.data.code, 'lead_not_found'); assert.ok(r.data.request_id);
  });

  section('Updating enquiries');
  A = await lead('Inbound Test A' + stamp, '+91 90000 5' + stamp.slice(0, 4), `inbound.a${stamp}@example.test`);
  B = await lead('Inbound Test B' + stamp, '+91 90000 6' + stamp.slice(0, 4), `inbound.b${stamp}@example.test`);
  await test('the CRM got lead.created for the new enquiry (normal webhook)', async () => {
    await waitFor(() => events.some((e) => e.type === 'lead.created' && e.data.lead.id === String(A._id)), 6000, 'lead.created');
  });

  await test('Contacted by lead_id with a note → applied, note added with time and key name', async () => {
    const r = await inbound(KEY, { lead_id: String(A._id), status: 'contacted', note: 'Called, will pay tonight' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.applied, true); assert.equal(r.data.matched_by, 'lead_id');
    assert.deepEqual(r.data.changes.status, { from: 'new', to: 'contacted' });
    const now = await leadNow(A._id);
    assert.equal(now.status, 'contacted');
    assert.match(now.notes, /^\[.+ · Sales CRM test\] Called, will pay tonight$/);
    assert.ok(now.status_changed_at instanceof Date);
  });
  await test('lead.updated is recorded with changed_via, but NOT sent back to the CRM that made it', async () => {
    const ev = (await eventsFor(A._id)).filter((e) => e.type === 'lead.updated');
    assert.equal(ev.length, 1); assert.equal(ev[0].data.changed_by, 'API: Sales CRM test');
    assert.equal(ev[0].data.changed_via.key_name, 'Sales CRM test');
    const deliveries = await d.collection('deliveries').countDocuments({ event_id: ev[0]._id });
    assert.equal(deliveries, 0, 'no delivery to the linked destination');
  });
  await test('same status again → 200, applied false, reason no_change, no new event', async () => {
    const r = await inbound(KEY, { lead_id: String(A._id), status: 'contacted' });
    assert.equal(r.data.applied, false); assert.equal(r.data.reason, 'no_change');
    assert.equal((await eventsFor(A._id)).filter((e) => e.type === 'lead.updated').length, 1);
  });

  const IDEM = 'pay-' + stamp + '-a';
  let firstId;
  await test('Enrolled by phone typed differently, with an Idempotency-Key → applied, student.enrolled event', async () => {
    const phone = '0' + A.phone.replace(/\D/g, '').slice(-10);   // "090000…" instead of "+91 90000 …"
    const r = await inbound(KEY, { phone, status: 'won', note: 'Paid ₹1,499 by UPI' }, { headers: { 'Idempotency-Key': IDEM } });
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.matched_by, 'phone');
    assert.equal(r.data.lead.status, 'enrolled'); firstId = r.data.request_id;
    const en = (await eventsFor(A._id)).filter((e) => e.type === 'student.enrolled');
    assert.equal(en.length, 1); assert.equal(en[0].data.enrolled_via, 'api');
    assert.equal(await d.collection('deliveries').countDocuments({ event_id: en[0]._id }), 0, 'not echoed to the CRM');
  });
  await test('the same request again (a retry) → same answer, marked replayed, nothing applied twice', async () => {
    const phone = '0' + A.phone.replace(/\D/g, '').slice(-10);
    const r = await inbound(KEY, { phone, status: 'won', note: 'Paid ₹1,499 by UPI' }, { headers: { 'Idempotency-Key': IDEM } });
    assert.equal(r.status, 200); assert.equal(r.headers.get('idempotent-replayed'), 'true');
    assert.equal(r.data.request_id, firstId); assert.equal(r.data.applied, true);
    assert.equal((await eventsFor(A._id)).filter((e) => e.type === 'student.enrolled').length, 1);
    assert.equal(((await leadNow(A._id)).notes.match(/Paid ₹1,499/g) || []).length, 1, 'note added once');
  });
  await test('same Idempotency-Key with a different body → 422', async () => {
    const r = await inbound(KEY, { lead_id: String(A._id), status: 'not_interested' }, { headers: { 'Idempotency-Key': IDEM } });
    assert.equal(r.status, 422); assert.equal(r.data.code, 'idempotency_key_reused');
  });
  await test('an older change arriving late (occurred_at before the last change) → not applied, stale', async () => {
    const r = await inbound(KEY, { lead_id: String(A._id), status: 'contacted', note: 'old', occurred_at: new Date(Date.now() - 3600e3).toISOString() });
    assert.equal(r.status, 200); assert.equal(r.data.applied, false); assert.equal(r.data.reason, 'stale');
    const now = await leadNow(A._id);
    assert.equal(now.status, 'enrolled'); assert.ok(!/\] old$/m.test(now.notes));
  });
  await test('a newer occurred_at is applied', async () => {
    const r = await inbound(KEY, { lead_id: String(A._id), status: 'contacted', occurred_at: new Date().toISOString() });
    assert.equal(r.data.applied, true);
    await inbound(KEY, { lead_id: String(A._id), status: 'enrolled' });   // back to enrolled
  });
  await test('"lost" by email → Not interested, matched by email', async () => {
    const r = await inbound(KEY, { email: B.email.toUpperCase(), status: 'lost' });
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.matched_by, 'email');
    assert.equal((await leadNow(B._id)).status, 'not_interested');
  });
  await test('a key with no linked destination: the change IS sent to the CRM destination', async () => {
    const r = await inbound(KEY2, { lead_id: String(B._id), status: 'contacted' });
    assert.equal(r.data.applied, true);
    await waitFor(() => events.some((e) => e.type === 'lead.updated' && e.data.lead.id === String(B._id) && e.data.changed_via && e.data.changed_via.key_name === 'Payments test'), 6000, 'lead.updated to receiver');
  });
  await test('5 notes at the same moment → all 5 kept (no lost update)', async () => {
    await Promise.all([1, 2, 3, 4, 5].map((i) => inbound(KEY, { lead_id: String(B._id), note: 'parallel note ' + i })));
    const notes = (await leadNow(B._id)).notes;
    for (const i of [1, 2, 3, 4, 5]) assert.match(notes, new RegExp('parallel note ' + i));
  });
  await test('the admin panel still changes status the same way (and it IS sent to the CRM)', async () => {
    const before = events.length;
    const r = await admin('PATCH', 'leads?id=' + B._id, { status: 'enrolled' });
    assert.equal(r.status, 200);
    await waitFor(() => events.slice(before).some((e) => e.type === 'student.enrolled' && e.data.lead.id === String(B._id) && e.data.enrolled_via === 'admin'), 6000, 'student.enrolled from admin');
    assert.equal((await leadNow(B._id)).status, 'enrolled');
  });

  section('Log, switching off, deleting');
  await test('the inbound log lists applied, unchanged and failed requests', async () => {
    const r = await admin('GET', 'api-keys');
    const results = new Set(r.data.log.map((x) => x.result));
    for (const want of ['applied', 'no_change', 'stale', 'lead_not_found', 'unauthorized', 'invalid_request']) assert.ok(results.has(want), 'log has ' + want);
    const row = r.data.log.find((x) => x.result === 'applied' && x.lead_name.startsWith('Inbound Test A'));
    assert.ok(row && row.key === 'Sales CRM test' && row.status);
    assert.equal(r.data.keys.find((k) => k.id === keyId).use_count > 5, true, 'use count');
  });
  await test('a key turned off → 401 that says so; on again → works', async () => {
    await admin('PATCH', 'api-keys?id=' + keyId, { enabled: false });
    let r = await inbound(KEY, null, { method: 'GET' });
    assert.equal(r.status, 401); assert.match(r.data.error, /turned off/);
    await admin('PATCH', 'api-keys?id=' + keyId, { enabled: true });
    r = await inbound(KEY, null, { method: 'GET' }); assert.equal(r.status, 200);
  });
  await test('a deleted key stops working immediately', async () => {
    assert.equal((await admin('DELETE', 'api-keys?id=' + key2Id)).status, 200);
    created.keys = created.keys.filter((k) => k !== key2Id);
    assert.equal((await inbound(KEY2, null, { method: 'GET' })).status, 401);
  });
  await test('too many wrong keys from one address → 429 with Retry-After', async () => {
    await d.collection('api_hits').deleteMany({});
    let last;
    for (let i = 0; i < 22; i++) last = await inbound('aia_000000000000_' + 'A'.repeat(43), null, { method: 'GET' });
    assert.equal(last.status, 429); assert.ok(Number(last.headers.get('retry-after')) > 0);
    await d.collection('api_hits').deleteMany({});
  });
} finally {
  // Clean up everything this test made
  for (const id of created.keys) await admin('DELETE', 'api-keys?id=' + id).catch(() => {});
  for (const id of created.dests) await admin('DELETE', 'integrations?id=' + id).catch(() => {});
  for (const _id of created.leads) {
    const evs = await eventsFor(_id);
    await d.collection('deliveries').deleteMany({ event_id: { $in: evs.map((e) => e._id) } });
    await d.collection('events').deleteMany({ _id: { $in: evs.map((e) => e._id) } });
    await d.collection('mail_log').deleteMany({ lead_id: _id });
    await d.collection('leads').deleteOne({ _id });
  }
  await d.collection('inbound_log').deleteMany({ $or: [{ key_name: /test$/ }, { key_id: null }] });
  await d.collection('api_hits').deleteMany({});
  await d.collection('form_hits').deleteMany({});
  receiver.close();
  console.log(`\n${failed ? '\x1b[31m' : '\x1b[32m'}${passed} passed, ${failed} failed\x1b[0m`);
  process.exit(failed ? 1 : 0);
}
