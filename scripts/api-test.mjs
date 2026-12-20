// End-to-end API checks against a running server (npm run dev, or a Vercel preview URL).
// Usage: npm run test:api            (uses TEST_ADMIN_EMAIL / TEST_ADMIN_PASSWORD from .env.local)
//        BASE=https://your-preview.vercel.app npm run test:api
// Leaves a clean database: every enquiry it creates is deleted at the end.
// Against a Vercel preview, wait 15 minutes between runs (enquiry limit + login lockout use your real IP).
const BASE = (process.env.BASE || 'http://localhost:5188').replace(/\/$/, '');
const EMAIL = process.env.TEST_ADMIN_EMAIL;
const PASSWORD = process.env.TEST_ADMIN_PASSWORD;
let cookie = '';
let failed = 0;
// Locally, each run acts as a different visitor (its own IP), so the 10-minute enquiry limit and the
// login lockout from one run don't affect the next. On Vercel the real IP is used (this header is overwritten there).
const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE);
const RUN_IP = `198.51.100.${1 + Math.floor(Math.random() * 254)}-run${Date.now()}`;

// The login API only answers the admin panel at its secret address (ADMIN_PATH), which sends it in this header.
const PANEL = { 'X-Admin-Path': process.env.ADMIN_PATH || '' };
const call = async (method, path, body, { headers = {}, auth = true } = {}) => {
  if (path === 'auth' && method === 'POST') headers = { ...PANEL, ...headers };
  const res = await fetch(BASE + '/api/' + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch', ...(LOCAL ? { 'X-Forwarded-For': RUN_IP } : {}), ...(auth && cookie ? { Cookie: cookie } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* none */ }
  return { status: res.status, data, res };
};
const check = (name, ok, extra = '') => {
  console.log((ok ? '  PASS ' : '  FAIL ') + name + (ok ? '' : '  ' + extra));
  if (!ok) failed++;
};
const lead = (o = {}) => ({ name: 'API Test', phone: '+91 98765 43210', email: 'apitest@example.com', city: 'Kochi', plan: 'Live batch', consent: true, ...o });

console.log('Testing ' + BASE);

// --- Public endpoints
let r = await call('GET', 'settings');
check('GET settings is public', r.status === 200 && typeof r.data === 'object');

r = await call('POST', 'leads', lead({ consent: false }));
check('lead without consent rejected', r.status === 400, r.status);
r = await call('POST', 'leads', lead({ phone: '123' }));
check('lead with short phone rejected', r.status === 400, r.status);
r = await call('POST', 'leads', lead(), { headers: { 'X-Requested-With': '' } });
check('lead without X-Requested-With rejected (CSRF)', r.status === 403, r.status);
r = await call('POST', 'leads', lead(), { headers: { Origin: 'https://evil.example' } });
check('lead from another origin rejected (CSRF)', r.status === 403, r.status);
r = await call('POST', 'leads', '{not json');
check('malformed JSON rejected', r.status === 400, r.status);
r = await call('POST', 'leads', JSON.stringify(lead({ message: 'x'.repeat(20000) })));
check('oversized body rejected', r.status === 413, r.status);

r = await call('POST', 'leads', lead({ name: 'API Test <img src=x onerror=alert(1)>' }));
check('valid lead accepted', r.status === 201, JSON.stringify(r.data));
r = await call('POST', 'leads', lead({ name: 'Honeypot Bot', company: 'spam inc' }));
check('honeypot lead "accepted" (silently)', r.status === 201);

// --- Admin endpoints without login
r = await call('GET', 'leads', undefined, { auth: false });
check('listing leads needs login', r.status === 401, r.status);
r = await call('PUT', 'settings', { phone: '1' }, { auth: false });
check('saving settings needs login', r.status === 401, r.status);

// --- Admin panel only at its secret address
const page = async (p) => (await fetch(BASE + p, { redirect: 'manual' })).status;
check('/admin/ is a plain 404 (panel moved)', (await page('/admin/')) === 404);
check('/admin is a plain 404', (await page('/admin')) === 404);
if (process.env.ADMIN_PATH) check('panel loads at the secret ADMIN_PATH', (await page('/' + process.env.ADMIN_PATH + '/')) === 200);
check('/package.json not readable', (await page('/package.json')) !== 200);
check('/vercel.json not readable', (await page('/vercel.json')) !== 200);
r = await call('POST', 'auth', { email: EMAIL, password: PASSWORD }, { headers: { 'X-Admin-Path': '' } });
check('login API is a 404 without the panel address', r.status === 404, r.status);
r = await call('POST', 'auth', { email: EMAIL, password: PASSWORD }, { headers: { 'X-Admin-Path': 'admin' } });
check('login API is a 404 with a wrong panel address', r.status === 404, r.status);

// --- Login
r = await call('POST', 'auth', { email: EMAIL, password: 'wrong-password' });
check('wrong password rejected', r.status === 401, r.status);
r = await call('POST', 'auth', { email: 'nobody@example.test', password: PASSWORD });
check('unknown admin email rejected', r.status === 401, r.status);
r = await call('POST', 'auth', { email: { $ne: null }, password: { $ne: null } });
check('NoSQL-injection login rejected', r.status === 400 || r.status === 401, r.status);
r = await call('POST', 'auth', { email: EMAIL.toUpperCase(), password: PASSWORD });
const setCookie = r.res.headers.get('set-cookie') || '';
check('correct login accepted', r.status === 200 && r.data?.session?.email === EMAIL.toLowerCase(), r.status);
check('session cookie is HttpOnly + SameSite=Strict', /HttpOnly/i.test(setCookie) && /SameSite=Strict/i.test(setCookie), setCookie);
cookie = setCookie.split(';')[0];
r = await call('GET', 'auth');
check('session is recognised', r.data?.session?.email === EMAIL.toLowerCase());

// --- Leads as admin
r = await call('GET', 'leads');
const mine = (r.data || []).find((l) => l.name.startsWith('API Test'));
check('admin sees the new lead', r.status === 200 && !!mine);
check('honeypot lead was not stored', !(r.data || []).some((l) => l.name === 'Honeypot Bot'));
check('lead text stored as plain text', mine?.name === 'API Test <img src=x onerror=alert(1)>');
check('internal fields hidden (_id, ip_hash)', mine && !('ip_hash' in mine) && !('_id' in mine) && typeof mine.id === 'string');
check('new lead has status "new"', mine?.status === 'new');

r = await call('PATCH', 'leads?id=' + mine?.id, { status: 'hacked' });
check('invalid status rejected', r.status === 400, r.status);
r = await call('PATCH', 'leads?id=' + mine?.id, { status: { $set: { name: 'x' } } });
check('operator injection in status rejected', r.status === 400, r.status);
r = await call('PATCH', 'leads?id=not-an-id', { status: 'contacted' });
check('bad id rejected', r.status === 400, r.status);
r = await call('PATCH', 'leads?id=' + mine?.id, { status: 'contacted', notes: 'Called, wants EMI' });
check('status + notes updated', r.status === 200, r.status);
r = await call('GET', 'leads');
const updated = (r.data || []).find((l) => l.id === mine?.id);
check('update persisted', updated?.status === 'contacted' && updated?.notes === 'Called, wants EMI');

// --- Settings as admin
r = await call('PUT', 'settings', { instagram: 'javascript:alert(1)' });
check('non-https Instagram link rejected', r.status === 400, r.status);
r = await call('PUT', 'settings', { whatsapp: '12' });
check('short WhatsApp number rejected', r.status === 400, r.status);
const s = { phone: '+91 98470 12345', whatsapp: '+91 98470 12345', email: 'hello@aiaccounting.test', instagram: 'https://www.instagram.com/aiaccounting', youtube: '', address: 'Kochi, Kerala', batch: '12 January' };
r = await call('PUT', 'settings', s);
check('settings saved', r.status === 200 && r.data?.whatsapp === '919847012345', JSON.stringify(r.data));
r = await call('GET', 'settings?t=' + Date.now());
check('public settings show saved values', r.data?.phone === s.phone && r.data?.batch === '12 January');

// --- Tampered / foreign cookie
const good = cookie;
cookie = good.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
r = await call('GET', 'leads');
check('tampered cookie rejected', r.status === 401, r.status);
cookie = good;

// --- Rate limit on enquiries (5 per 10 minutes per IP; one valid lead already sent)
const statuses = [];
for (let i = 0; i < 5; i++) statuses.push((await call('POST', 'leads', lead({ name: 'API Test flood ' + i }))).status);
check('6th enquiry from same IP is rate-limited', statuses.slice(0, 4).every((x) => x === 201) && statuses[4] === 429, statuses.join(','));

// --- Clean up test leads
r = await call('GET', 'leads');
const ours = (r.data || []).filter((l) => l.name.startsWith('API Test'));
for (const l of ours) await call('DELETE', 'leads?id=' + l.id);
r = await call('DELETE', 'leads?id=' + mine?.id);
check('deleted lead is gone (404 on second delete)', r.status === 404, r.status);

// --- Session tied to the admin record in MongoDB (only when the test can reach the DB)
if (process.env.MONGODB_URI && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) {
  const { db, hashPassword } = await import('../api/_lib/core.js');
  const admins = (await db()).collection('admins');
  const original = await admins.findOne({ email: EMAIL.toLowerCase() });
  await admins.updateOne({ _id: original._id }, { $set: { password_hash: await hashPassword('temporary-' + Date.now()) } });
  r = await call('GET', 'leads');
  check('changing the password signs out old sessions', r.status === 401, r.status);
  await admins.updateOne({ _id: original._id }, { $set: { password_hash: original.password_hash } });
  r = await call('GET', 'leads');
  check('session valid again once password restored', r.status === 200, r.status);
  await admins.deleteOne({ _id: original._id });
  r = await call('GET', 'auth');
  check('removing the admin signs them out', r.data?.session === null);
  await admins.insertOne(original);
}

// --- Logout ends the session on the server: a copied cookie stops working too
const copied = cookie;
r = await call('DELETE', 'auth');
check('logout clears cookie', /Max-Age=0/.test(r.res.headers.get('set-cookie') || ''));
r = await call('GET', 'leads', undefined, { headers: { Cookie: copied }, auth: false });
check('old session cookie is dead after logout', r.status === 401, r.status);

// --- Two-step login (only when the test can reach the DB)
if (process.env.MONGODB_URI && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) {
  const crypto = await import('node:crypto');
  const { db, base32, totpCode, encryptTotp } = await import('../api/_lib/core.js');
  const admins = (await db()).collection('admins');
  const secret = base32(crypto.randomBytes(20));
  await admins.updateOne({ email: EMAIL.toLowerCase() }, { $set: { totp_enabled: true, totp_secret_enc: encryptTotp(secret) }, $unset: { totp_last_step: '' } });
  r = await call('POST', 'auth', { email: EMAIL, password: PASSWORD }, { auth: false });
  check('2FA: right password without code is rejected', r.status === 401, r.status);
  r = await call('POST', 'auth', { email: EMAIL, password: PASSWORD, code: '000000' }, { auth: false });
  check('2FA: wrong code is rejected (same message as wrong password)', r.status === 401 && /email, password or code/.test(r.data?.error), r.status + ' ' + r.data?.error);
  const code = totpCode(secret, Math.floor(Date.now() / 30000));
  r = await call('POST', 'auth', { email: EMAIL, password: PASSWORD, code }, { auth: false });
  check('2FA: right code signs in', r.status === 200 && r.data?.session?.two_factor === true, r.status);
  const c2 = (r.res.headers.get('set-cookie') || '').split(';')[0];
  r = await call('POST', 'auth', { email: EMAIL, password: PASSWORD, code }, { auth: false });
  check('2FA: the same code cannot be used twice', r.status === 401, r.status);
  await call('DELETE', 'auth', undefined, { headers: { Cookie: c2 }, auth: false });
  await admins.updateOne({ email: EMAIL.toLowerCase() }, { $set: { totp_enabled: false }, $unset: { totp_secret_enc: '', totp_last_step: '' } });
  await (await db()).collection('login_attempts').deleteMany({});
}

// --- Login brute-force limit (8 failures per 15 minutes per IP), also for simultaneous guesses
const codes = await Promise.all(Array.from({ length: 20 }, (_, i) => call('POST', 'auth', { email: EMAIL, password: 'nope' + i }, { auth: false }).then((x) => x.status)));
const checked = codes.filter((x) => x === 401).length;
check('20 simultaneous guesses: at most 8 are checked, the rest get 429', checked <= 8 && codes.filter((x) => x === 429).length >= 12, codes.join(','));

console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed');
process.exit(failed ? 1 : 0); // exit also closes the DB connection
