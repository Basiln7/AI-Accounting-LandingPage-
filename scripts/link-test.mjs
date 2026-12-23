// Tests for AIA Link v1 (docs/AIA-LINK.md) in both roles, against a LOCAL dev server, with the kit
// (docs/examples/aia-link.mjs) as the other app. Cleans up everything it creates.
//
//   Terminal 1:  $env:PORT=5199; $env:ALLOW_PRIVATE_WEBHOOKS="1"; npm run dev
//   Terminal 2:  $env:BASE="http://localhost:5199"; npm run test:link
//
// Needs TEST_ADMIN_EMAIL / TEST_ADMIN_PASSWORD for a full admin. Never run it against production.
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const BASE = process.env.BASE || 'http://localhost:5199';
const EMAIL = process.env.TEST_ADMIN_EMAIL;
const PASSWORD = process.env.TEST_ADMIN_PASSWORD;
if (!EMAIL || !PASSWORD) { console.error('Set TEST_ADMIN_EMAIL and TEST_ADMIN_PASSWORD.'); process.exit(1); }
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) { console.error('Refusing to run against anything but a local server.'); process.exit(1); }
const { db } = await import(pathToFileURL(path.resolve('api/_lib/core.js')).href);
const kit = await import(pathToFileURL(path.resolve('docs/examples/aia-link.mjs')).href);
const d = await db();

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  catch (e) { failed++; console.log(`  \x1b[31m✗ ${name}\x1b[0m\n      ${String(e.stack || e.message).split('\n').slice(0, 4).join('\n      ')}`); }
}
const section = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 6000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for ' + what); await sleep(100); }
}

/* The other app: a receiver built with the kit, on port 5304 */
const KIT_PORT = 5304, KIT = `http://127.0.0.1:${KIT_PORT}`;
const kitLinks = new Map();
const kitStore = { get: async (id) => kitLinks.get(id) || null, put: async (l) => { kitLinks.set(l.id, l); }, list: async () => [...kitLinks.values()] };
const kitGot = [];          // events the kit accepted
const kitSeen = new Set();
const kitServer = http.createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const id = new URL(req.url, 'http://x').searchParams.get('id');
  const out = await kit.handleIncoming(kitStore, {
    id, headers: req.headers, rawBody: raw, receiverName: 'Kit CRM', accept: ['lead.created', 'lead.updated', 'student.enrolled'],
    onEvent: async (link, ev) => { kitGot.push(ev); return 'ok'; },
    isDuplicate: async (link, eid) => { if (kitSeen.has(eid)) return true; kitSeen.add(eid); return false; }
  });
  res.writeHead(out.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(out.body));
});
await new Promise((r) => kitServer.listen(KIT_PORT, '127.0.0.1', r));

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
/* Raw POST to a webhook URL, signed when a secret is given */
async function post(url, body, { secret, id = 'msg_' + crypto.randomBytes(6).toString('hex'), headers = {}, ts } = {}) {
  const raw = JSON.stringify(body);
  const h = { 'Content-Type': 'application/json', ...headers };
  if (secret) {
    const t = ts || Math.floor(Date.now() / 1000);
    Object.assign(h, { 'webhook-id': id, 'webhook-timestamp': String(t), 'webhook-signature': kit.sign(secret, id, t, raw) });
  }
  const r = await fetch(url, { method: 'POST', headers: h, body: raw });
  const text = await r.text(); let data = null; try { data = JSON.parse(text); } catch (e) { /* not json */ }
  return { status: r.status, data };
}
const request = (url, code, extra = {}) => post(url, { type: 'connection.request', version: 1, code, sender: { name: 'Test CRM', site: KIT }, events: ['lead.update'], secret: SECRET, ...extra });
const SECRET = kit.newSecret();

const created = { links: [], dests: [], leads: [] };
const lead = async (name) => {
  const phone = '9' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0');
  const r = await fetch(BASE + '/api/leads', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' }, body: JSON.stringify({ name, phone, email: '', consent: true, plan: 'Recorded course' }) });
  assert.equal(r.status, 201, 'enquiry form');
  const doc = await d.collection('leads').findOne({ name });
  created.leads.push(doc._id);
  return doc;
};
const leadNow = (id) => d.collection('leads').findOne({ _id: id });
const linkOf = async (id) => (await admin('GET', 'links')).data.links.find((l) => l.id === id);
const destOf = async (id) => (await admin('GET', 'integrations')).data.destinations.find((x) => x.id === id);

try {
  for (const c of ['api_hits', 'form_hits', 'login_attempts']) await d.collection(c).deleteMany({});
  const login = await admin('POST', 'auth', { email: EMAIL, password: PASSWORD });
  assert.equal(login.status, 200, 'admin sign-in');
  const stamp = String(Date.now()).slice(-5);

  /* ======================= This site as RECEIVER ======================= */
  section('Receiver: URL + code');
  let L, URL1, CODE1;
  await test('admin makes a connection → webhook URL and a one-time code', async () => {
    const r = await admin('POST', 'links', { name: 'Sales CRM ' + stamp });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    L = r.data.link.id; URL1 = r.data.url; CODE1 = r.data.code; created.links.push(L);
    assert.match(L, /^lnk_[a-f0-9]{16}$/);
    assert.match(CODE1, /^aial_[A-Za-z0-9_-]{32}$/);
    assert.equal(URL1, `${BASE}/api/connect?id=${L}`);
    assert.equal(r.data.link.status, 'invited');
    const doc = await d.collection('links').findOne({ _id: L });
    assert.ok(doc.code_hash && !JSON.stringify(doc).includes(CODE1), 'only the hash is stored');
  });
  await test('GET on the URL explains what it is', async () => {
    const r = await fetch(URL1); const j = await r.json();
    assert.equal(r.status, 200); assert.equal(j.protocol, 'aia-link');
  });
  await test('a web browser (Origin header) is refused', async () => {
    const r = await post(URL1, { type: 'connection.request' }, { headers: { Origin: 'https://evil.example' } });
    assert.equal(r.status, 403); assert.equal(r.data.code, 'browser_not_allowed');
  });
  await test('unknown link id → 404 not_found', async () => {
    const r = await request(`${BASE}/api/connect?id=lnk_0000000000000000`, CODE1);
    assert.equal(r.status, 404); assert.equal(r.data.code, 'not_found');
  });
  await test('wrong code → 401 invalid_code (and counted)', async () => {
    const r = await request(URL1, 'aial_' + 'x'.repeat(32));
    assert.equal(r.status, 401); assert.equal(r.data.code, 'invalid_code');
    assert.equal((await d.collection('links').findOne({ _id: L })).bad_codes, 1);
  });
  await test('events this site can\'t take → 400 unsupported_events with the supported list', async () => {
    const r = await request(URL1, CODE1, { events: ['lead.created'] });
    assert.equal(r.status, 400); assert.equal(r.data.code, 'unsupported_events'); assert.deepEqual(r.data.supported, ['lead.update']);
  });
  await test('a weak or missing secret → 400', async () => {
    const r = await request(URL1, CODE1, { secret: 'whsec_short' });
    assert.equal(r.status, 400); assert.equal(r.data.code, 'invalid_request');
  });

  section('Receiver: request → pending → approve');
  await test('the right code → 202 pending, with this site\'s name', async () => {
    const r = await request(URL1, CODE1);
    assert.equal(r.status, 202, JSON.stringify(r.data)); assert.equal(r.data.status, 'pending'); assert.ok(r.data.receiver.name);
    const l = await linkOf(L);
    assert.equal(l.status, 'pending'); assert.equal(l.sender.name, 'Test CRM'); assert.equal(l.sender.site, KIT); assert.deepEqual(l.events, ['lead.update']);
    assert.ok(l.secret_hint.startsWith('whsec_…'));
  });
  await test('the same code again → 401 code_used', async () => {
    const r = await request(URL1, CODE1);
    assert.equal(r.status, 401); assert.equal(r.data.code, 'code_used');
  });
  await test('connection.status unsigned or with a wrong secret → 401', async () => {
    assert.equal((await post(URL1, { type: 'connection.status', version: 1 })).status, 401);
    assert.equal((await post(URL1, { type: 'connection.status', version: 1 }, { secret: kit.newSecret() })).status, 401);
    assert.equal((await post(URL1, { type: 'connection.status', version: 1 }, { secret: SECRET, ts: Math.floor(Date.now() / 1000) - 600 })).status, 401, 'old timestamp');
  });
  await test('signed connection.status → pending', async () => {
    const r = await post(URL1, { type: 'connection.status', version: 1 }, { secret: SECRET });
    assert.equal(r.status, 200); assert.equal(r.data.status, 'pending');
  });
  let A;
  await test('an event before approval → 409 not_approved, nothing changes', async () => {
    A = await lead('Link Test A ' + stamp);
    const r = await post(URL1, { id: 'evt_x', type: 'lead.update', version: 1, data: { lead_id: String(A._id), status: 'enrolled' } }, { secret: SECRET, id: 'evt_pre_' + stamp });
    assert.equal(r.status, 409); assert.equal(r.data.code, 'not_approved');
    assert.equal((await leadNow(A._id)).status, 'new');
  });
  // An outgoing destination on the same site as the sender: approving links it, so changes aren't echoed back
  let echoDest;
  await test('approve → active; status check says active', async () => {
    const add = await admin('POST', 'integrations', { name: 'Echo check ' + stamp, url: KIT + '/plain-hook', events: ['lead.updated'] });
    assert.equal(add.status, 201); echoDest = add.data.destination.id; created.dests.push(echoDest);
    const r = await admin('POST', `links?action=approve&id=${L}`);
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.link.status, 'active');
    assert.equal(r.data.link.reply_destination_id, echoDest, 'linked to the destination on the same site');
    const s = await post(URL1, { type: 'connection.status', version: 1 }, { secret: SECRET });
    assert.equal(s.data.status, 'active');
  });
  await test('approving twice → 409', async () => {
    assert.equal((await admin('POST', `links?action=approve&id=${L}`)).status, 409);
  });

  section('Receiver: events');
  await test('lead.update → the enquiry is Enrolled, with a note, logged under the app\'s name', async () => {
    const r = await post(URL1, { id: 'evt_a', type: 'lead.update', version: 1, data: { lead_id: String(A._id), status: 'won', note: 'Paid ₹1,499' } }, { secret: SECRET, id: 'evt_a_' + stamp });
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.applied, true); assert.equal(r.data.lead.status, 'enrolled');
    const after = await leadNow(A._id);
    assert.equal(after.status, 'enrolled'); assert.match(after.notes, /Test CRM\] Paid ₹1,499/);
    const log = await d.collection('inbound_log').findOne({ key_id: L, result: 'applied' });
    assert.ok(log, 'in the Received from apps log'); assert.equal(log.key_name, 'Test CRM');
  });
  await test('the change is not echoed back to the destination on the sender\'s site, but is still recorded', async () => {
    const ev = await waitFor(() => d.collection('events').findOne({ type: 'lead.updated', 'data.lead.id': String(A._id) }), 4000, 'lead.updated');
    assert.equal(ev.data.changed_by, 'App: Test CRM');
    await sleep(300);
    const echo = await d.collection('destinations').findOne({ name: 'Echo check ' + stamp });
    assert.equal(await d.collection('deliveries').countDocuments({ event_id: ev._id, destination_id: echo._id }), 0);
    assert.ok(await d.collection('events').findOne({ type: 'student.enrolled', 'data.lead.id': String(A._id) }), 'student.enrolled for the LMS');
  });
  await test('a retry with the same webhook-id is answered from the first result, not applied twice', async () => {
    const before = (await leadNow(A._id)).notes;
    const r = await post(URL1, { id: 'evt_a', type: 'lead.update', version: 1, data: { lead_id: String(A._id), status: 'won', note: 'Paid ₹1,499' } }, { secret: SECRET, id: 'evt_a_' + stamp });
    assert.equal(r.status, 200); assert.equal(r.data.duplicate, true);
    assert.equal((await leadNow(A._id)).notes, before);
  });
  await test('an unknown enquiry → 422 lead_not_found', async () => {
    const r = await post(URL1, { id: 'evt_b', type: 'lead.update', version: 1, data: { phone: '+919000000001', status: 'contacted' } }, { secret: SECRET, id: 'evt_b_' + stamp });
    assert.equal(r.status, 422); assert.equal(r.data.code, 'lead_not_found');
  });
  await test('bad data (a typo in a field name) → 422 invalid_request', async () => {
    const r = await post(URL1, { id: 'evt_c', type: 'lead.update', version: 1, data: { lead_id: String(A._id), stauts: 'x' } }, { secret: SECRET, id: 'evt_c_' + stamp });
    assert.equal(r.status, 422); assert.equal(r.data.code, 'invalid_request');
  });
  await test('an event type that wasn\'t approved → 200 ignored', async () => {
    const r = await post(URL1, { id: 'evt_d', type: 'lead.deleted', version: 1, data: {} }, { secret: SECRET, id: 'evt_d_' + stamp });
    assert.equal(r.status, 200); assert.equal(r.data.ignored, true);
  });
  await test('an active connection can\'t be deleted, only disconnected', async () => {
    assert.equal((await admin('DELETE', `links?id=${L}`)).status, 409);
  });
  await test('disconnect → events get 410 Gone, status says revoked', async () => {
    assert.equal((await admin('POST', `links?action=disconnect&id=${L}`)).status, 200);
    const r = await post(URL1, { id: 'evt_e', type: 'lead.update', version: 1, data: { lead_id: String(A._id), note: 'x' } }, { secret: SECRET, id: 'evt_e_' + stamp });
    assert.equal(r.status, 410);
    assert.equal((await post(URL1, { type: 'connection.status', version: 1 }, { secret: SECRET })).data.status, 'revoked');
    assert.equal((await admin('DELETE', `links?id=${L}`)).status, 200);
    created.links = created.links.filter((x) => x !== L);
  });

  section('Receiver: reject, expiry, locking, new code');
  await test('reject → status rejected, events 410', async () => {
    const m = await admin('POST', 'links', { name: 'Reject me ' + stamp });
    const id = m.data.link.id; created.links.push(id);
    assert.equal((await request(m.data.url, m.data.code)).status, 202);
    assert.equal((await admin('POST', `links?action=reject&id=${id}`)).data.link.status, 'rejected');
    assert.equal((await post(m.data.url, { type: 'connection.status', version: 1 }, { secret: SECRET })).data.status, 'rejected');
    assert.equal((await post(m.data.url, { id: 'e', type: 'lead.update', version: 1, data: {} }, { secret: SECRET })).status, 410);
  });
  await test('a code older than 24 hours → 401 code_expired; "New code" makes a working one', async () => {
    const m = await admin('POST', 'links', { name: 'Expire me ' + stamp });
    const id = m.data.link.id; created.links.push(id);
    await d.collection('links').updateOne({ _id: id }, { $set: { code_expires_at: new Date(Date.now() - 1000) } });
    const r = await request(m.data.url, m.data.code);
    assert.equal(r.status, 401); assert.equal(r.data.code, 'code_expired');
    assert.equal((await linkOf(id)).code_expired, true);
    const n = await admin('POST', `links?action=new-code&id=${id}`);
    assert.equal(n.status, 200); assert.notEqual(n.data.code, m.data.code); assert.equal(n.data.url, m.data.url, 'same URL');
    assert.equal((await request(m.data.url, m.data.code)).data.code, 'invalid_code', 'old code no longer works');
    assert.equal((await request(m.data.url, n.data.code)).status, 202);
  });
  await test('after 10 wrong codes the URL takes no more codes', async () => {
    const m = await admin('POST', 'links', { name: 'Lock me ' + stamp });
    const id = m.data.link.id; created.links.push(id);
    await d.collection('links').updateOne({ _id: id }, { $set: { bad_codes: 10 } });
    const r = await request(m.data.url, m.data.code);
    assert.equal(r.status, 429); assert.equal((await linkOf(id)).locked, true);
  });
  await test('a pending request nobody decides on for 7 days expires', async () => {
    const m = await admin('POST', 'links', { name: 'Old ' + stamp });
    const id = m.data.link.id; created.links.push(id);
    await request(m.data.url, m.data.code);
    await d.collection('links').updateOne({ _id: id }, { $set: { requested_at: new Date(Date.now() - 8 * 86400e3) } });
    assert.equal((await linkOf(id)).status, 'expired');
    assert.equal((await post(m.data.url, { type: 'connection.status', version: 1 }, { secret: SECRET })).data.status, 'expired');
    assert.equal((await admin('POST', `links?action=approve&id=${id}`)).status, 409, 'too late to approve');
  });
  await d.collection('api_hits').deleteMany({});

  section('Kit as sender → this site (CRM sends "paid" back)');
  await test('kit requestConnection → pending → admin approves → checkStatus active → sendEvent applies', async () => {
    const m = await admin('POST', 'links', { name: 'Kit sender ' + stamp });
    const id = m.data.link.id; created.links.push(id);
    const B = await lead('Link Test B ' + stamp);
    const link = await kit.requestConnection({ url: m.data.url, code: m.data.code, sender: { name: 'Kit CRM', site: 'https://crm.example.com' }, events: ['lead.update'] });
    assert.equal(link.status, 'pending'); assert.ok(link.receiver_name);
    assert.equal(await kit.checkStatus(link), 'pending');
    await assert.rejects(() => kit.sendEvent(link, 'lead.update', {}), /Not approved/);
    await admin('POST', `links?action=approve&id=${id}`);
    assert.equal(await kit.checkStatus(link), 'active');
    const r = await kit.sendEvent(link, 'lead.update', { lead_id: String(B._id), status: 'contacted', note: 'Called' });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.applied, true);
    assert.equal((await leadNow(B._id)).status, 'contacted');
    await admin('POST', `links?action=disconnect&id=${id}`);
    const g = await kit.sendEvent(link, 'lead.update', { lead_id: String(B._id), note: 'x' });
    assert.equal(g.status, 410); assert.equal(link.status, 'revoked');
  });

  /* ======================= This site as SENDER ======================= */
  section('Sender: URL + code → pending → approved by the kit');
  let D, kitLink, kitUrl, kitCode;
  await test('a wrong code: the receiver\'s reason is shown, nothing is saved', async () => {
    const inv = await kit.createInvite(kitStore, { name: 'Landing', baseUrl: KIT + '/aia-link' });
    const n = (await admin('GET', 'integrations')).data.destinations.length;
    const r = await admin('POST', 'integrations', { url: inv.url, code: 'aial_' + 'y'.repeat(32), events: ['lead.created'] });
    assert.equal(r.status, 400); assert.match(r.data.error, /refused the connection: Wrong connection code/);
    assert.equal((await admin('GET', 'integrations')).data.destinations.length, n);
    kitLinks.delete(inv.link.id);
  });
  await test('a malformed code → 400 before anything is sent', async () => {
    const r = await admin('POST', 'integrations', { url: KIT + '/aia-link?id=lnk_1234567890abcdef', code: 'hello', events: ['lead.created'] });
    assert.equal(r.status, 400); assert.match(r.data.error, /aial_/);
  });
  await test('URL + code + events → saved pending and OFF; name comes from the receiver; no secret shown', async () => {
    const inv = await kit.createInvite(kitStore, { name: 'Landing', baseUrl: KIT + '/aia-link' });
    kitLink = inv.link.id; kitUrl = inv.url; kitCode = inv.code;
    const r = await admin('POST', 'integrations', { url: kitUrl, code: kitCode, events: ['lead.created', 'student.enrolled'] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    D = r.data.destination.id; created.dests.push(D);
    assert.equal(r.data.destination.name, 'Kit CRM'); assert.equal(r.data.destination.enabled, false);
    assert.equal(r.data.destination.link.status, 'pending'); assert.equal(r.data.secret, undefined);
    const k = kitLinks.get(kitLink);
    assert.equal(k.status, 'pending'); assert.equal(k.sender.site, BASE); assert.deepEqual(k.events, ['lead.created', 'student.enrolled']);
  });
  await test('while pending: no test, can\'t be turned on, URL/events/secret locked', async () => {
    assert.equal((await admin('POST', `integrations?action=test&id=${D}`)).status, 409);
    assert.equal((await admin('PATCH', `integrations?id=${D}`, { enabled: true })).status, 409);
    assert.equal((await admin('PATCH', `integrations?id=${D}`, { url: KIT + '/other' })).status, 400);
    assert.equal((await admin('PATCH', `integrations?id=${D}`, { events: ['lead.created'] })).status, 400);
    assert.equal((await admin('PATCH', `integrations?id=${D}`, { rotate_secret: true })).status, 400);
    assert.equal((await admin('PATCH', `integrations?id=${D}`, { name: 'Kit CRM (renamed)' })).status, 200, 'the name can change');
  });
  let C;
  await test('an enquiry while pending is held, not sent', async () => {
    const before = kitGot.length;
    C = await lead('Link Test C ' + stamp);
    await sleep(800);
    assert.equal(kitGot.length, before);
    const rows = await d.collection('deliveries').find({ destination_id: new (await import('mongodb')).ObjectId(D) }).toArray();
    assert.deepEqual(rows.map((x) => [x.event_type, x.status, x.attempts]), [['lead.created', 'held', 0]]);
    const o = await admin('GET', 'integrations');
    assert.equal(o.data.destinations.find((x) => x.id === D).held, 1);
  });
  await test('Check now → still pending', async () => {
    const r = await admin('POST', `integrations?action=check&id=${D}`);
    assert.equal(r.status, 200); assert.equal(r.data.destination.link.status, 'pending');
  });
  await test('the kit\'s admin approves → Check now → active and ON', async () => {
    await kit.approve(kitStore, kitLink);
    const r = await admin('POST', `integrations?action=check&id=${D}`);
    assert.equal(r.data.destination.link.status, 'active'); assert.equal(r.data.destination.enabled, true);
    assert.ok(r.data.destination.link.approved_at);
  });
  await test('the held enquiry is sent after approval, once', async () => {
    const mine = () => kitGot.filter((e) => e.type === 'lead.created' && e.data.lead.id === String(C._id));
    await waitFor(() => mine().length, 6000, 'the held lead.created at the kit');
    await sleep(500);
    assert.equal(mine().length, 1);
    assert.equal(await d.collection('deliveries').countDocuments({ status: 'held' }), 0);
  });
  await test('Send test reaches the kit (signed, verified there)', async () => {
    const r = await admin('POST', `integrations?action=test&id=${D}`);
    assert.equal(r.data.delivery.status, 'delivered', JSON.stringify(r.data.delivery));
  });
  await test('a new enquiry arrives at the kit as lead.created', async () => {
    const E = await lead('Link Test E ' + stamp);
    const got = await waitFor(() => kitGot.find((e) => e.type === 'lead.created' && e.data.lead.id === String(E._id)), 6000, 'lead.created at the kit');
    assert.equal(got.data.lead.name, 'Link Test E ' + stamp);
  });
  await test('the kit disconnects → next event gets 410 → sending turns off, card says disconnected', async () => {
    await kit.disconnect(kitStore, kitLink);
    const F = await lead('Link Test F ' + stamp);
    await waitFor(async () => { const x = await destOf(D); return x && x.link.status === 'revoked'; }, 8000, 'revoked');
    const x = await destOf(D);
    assert.equal(x.enabled, false); assert.match(x.link.message, /disconnected/i);
    void F;
  });

  section('Sender: rejected, cancelled');
  await test('the kit rejects → Check now → rejected and stays off', async () => {
    const inv = await kit.createInvite(kitStore, { name: 'Landing 2', baseUrl: KIT + '/aia-link' });
    const r = await admin('POST', 'integrations', { name: 'Kit reject ' + stamp, url: inv.url, code: inv.code, events: ['lead.created'] });
    const id = r.data.destination.id; created.dests.push(id);
    assert.equal(r.data.destination.name, 'Kit reject ' + stamp, 'a typed name is kept');
    await d.collection('form_hits').deleteMany({});   // one more enquiry than the form's limit allows
    const G = await lead('Link Test G ' + stamp);
    await kit.reject(kitStore, inv.link.id);
    const c = await admin('POST', `integrations?action=check&id=${id}`);
    assert.equal(c.data.destination.link.status, 'rejected'); assert.equal(c.data.destination.enabled, false);
    assert.match(c.data.destination.link.message, /rejected/);
    const held = await d.collection('deliveries').findOne({ destination_id: new (await import('mongodb')).ObjectId(id) });
    assert.equal(held.status, 'failed'); assert.match(held.last_error, /rejected/);
    await sleep(500);
    assert.ok(!kitGot.some((e) => e.data.lead && e.data.lead.id === String(G._id)), 'never sent');
  });
  await test('removing a pending connection tells the receiver (connection.cancel)', async () => {
    const inv = await kit.createInvite(kitStore, { name: 'Landing 3', baseUrl: KIT + '/aia-link' });
    const r = await admin('POST', 'integrations', { url: inv.url, code: inv.code, events: ['lead.created'] });
    assert.equal((await admin('DELETE', `integrations?id=${r.data.destination.id}`)).status, 200);
    assert.equal(kitLinks.get(inv.link.id).status, 'cancelled');
  });
  await test('a plain webhook URL without a code still works as before (secret shown once, ON)', async () => {
    const r = await admin('POST', 'integrations', { name: 'Plain ' + stamp, url: KIT + '/plain', events: ['lead.created'] });
    assert.equal(r.status, 201); assert.match(r.data.secret, /^whsec_/); assert.equal(r.data.destination.enabled, true); assert.equal(r.data.destination.link, null);
    created.dests.push(r.data.destination.id);
  });
} catch (e) {
  failed++;
  console.error('\nSetup failed:', e);
} finally {
  // Clean up everything this run made
  const { ObjectId } = await import('mongodb');
  const destIds = created.dests.map((x) => new ObjectId(x));
  await d.collection('destinations').deleteMany({ _id: { $in: destIds } });
  await d.collection('deliveries').deleteMany({ destination_id: { $in: destIds } });
  const testLinks = (await d.collection('links').find({ name: /( \d{5}$)|^Kit sender/ }).toArray()).map((x) => x._id);
  await d.collection('links').deleteMany({ _id: { $in: [...created.links, ...testLinks] } });
  await d.collection('inbound_log').deleteMany({ via: 'link' });
  await d.collection('link_events').deleteMany({ _id: /^lnk_/ });
  const leadIds = created.leads;
  const evIds = (await d.collection('events').find({ 'data.lead.id': { $in: leadIds.map(String) } }).toArray()).map((x) => x._id);
  await d.collection('deliveries').deleteMany({ event_id: { $in: evIds } });
  await d.collection('events').deleteMany({ _id: { $in: evIds } });
  await d.collection('leads').deleteMany({ _id: { $in: leadIds } });
  await d.collection('mail_log').deleteMany({ 'lead_id': { $in: leadIds } }).catch(() => {});
  for (const c of ['api_hits', 'form_hits']) await d.collection(c).deleteMany({});
  kitServer.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
