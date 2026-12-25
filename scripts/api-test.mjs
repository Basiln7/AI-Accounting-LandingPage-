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
r = await call('GET', 'admins', undefined, { auth: false });
check('team list needs login', r.status === 401, r.status);

// --- Admin panel only at its secret address
const page = async (p) => (await fetch(BASE + p, { redirect: 'manual' })).status;
check('/admin/ is a plain 404 (panel moved)', (await page('/admin/')) === 404);
check('/admin is a plain 404', (await page('/admin')) === 404);
if (process.env.ADMIN_PATH) check('panel loads at the secret ADMIN_PATH', (await page('/' + process.env.ADMIN_PATH + '/')) === 200);
check('/package.json not readable', (await page('/package.json')) !== 200);
for (const p of ['/privacy.html', '/terms.html', '/refund.html']) check(p + ' opens', (await page(p)) === 200);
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

// --- Team logins and roles (admin = everything; user = Prompts and Enquiries only)
{
  const adminCookie = cookie;
  const stamp = Date.now();
  const userEmail = `roletest-${stamp}@example.test`;
  let userPw = 'Role-test-pass-' + stamp;
  r = await call('GET', 'admins');
  const meRow = r.data?.admins?.find((a) => a.is_you);
  check('admin lists team logins', r.status === 200 && meRow?.email === EMAIL.toLowerCase() && meRow?.role === 'admin', r.status);
  check('team list never includes password hashes', !JSON.stringify(r.data).includes('password_hash') && !JSON.stringify(r.data).includes('scrypt$'));
  r = await call('POST', 'admins', { email: userEmail, role: 'user', password: 'short' });
  check('short password rejected', r.status === 400, r.status);
  r = await call('POST', 'admins', { email: userEmail, role: 'boss', password: userPw });
  check('unknown role rejected', r.status === 400, r.status);
  r = await call('POST', 'admins', { email: { $ne: null }, role: 'user', password: userPw });
  check('operator injection in email rejected', r.status === 400, r.status);
  r = await call('POST', 'admins', { email: userEmail.toUpperCase(), name: 'Role <b>Test</b>', role: 'user', password: userPw });
  const userId = r.data?.admin?.id;
  check('user login created', r.status === 201 && r.data.admin.role === 'user' && r.data.admin.email === userEmail && !/[<>]/.test(r.data.admin.name), r.status + ' ' + JSON.stringify(r.data));
  r = await call('POST', 'admins', { email: userEmail, role: 'user', password: userPw });
  check('duplicate email rejected', r.status === 409, r.status);

  r = await call('POST', 'auth', { email: userEmail, password: userPw }, { auth: false });
  check('user can sign in', r.status === 200 && r.data?.session?.role === 'user', r.status);
  cookie = (r.res.headers.get('set-cookie') || '').split(';')[0];
  check('user sees enquiries', (await call('GET', 'leads')).status === 200);
  check('user sees prompts', (await call('GET', 'prompts')).status === 200);
  check('user cannot list team (403)', (await call('GET', 'admins')).status === 403);
  check('user cannot create logins (403)', (await call('POST', 'admins', { email: 'x' + userEmail, role: 'admin', password: userPw })).status === 403);
  check('user cannot save settings (403)', (await call('PUT', 'settings', s)).status === 403);
  check('user cannot see integrations (403)', (await call('GET', 'integrations')).status === 403);
  check('user cannot see email settings (403)', (await call('GET', 'email')).status === 403);
  check('user cannot see mail logs (403)', (await call('GET', 'email?logs=1')).status === 403);
  check('user cannot send test emails (403)', (await call('POST', 'email?action=test', { host: 'mail.example.test', port: 465, from_email: 'a@example.test' })).status === 403);

  r = await call('PUT', 'auth', { current_password: 'wrong-' + stamp, password: 'New-role-pass-' + stamp });
  check('own password change needs the current password', r.status === 400, r.status);
  const oldUserCookie = cookie;
  r = await call('PUT', 'auth', { current_password: userPw, password: 'New-role-pass-' + stamp });
  check('user changes own password', r.status === 200 && r.data?.session?.role === 'user', r.status);
  userPw = 'New-role-pass-' + stamp;
  cookie = (r.res.headers.get('set-cookie') || '').split(';')[0];
  check('new cookie works after password change', (await call('GET', 'leads')).status === 200);
  check('old cookie dies after password change', (await call('GET', 'leads', undefined, { headers: { Cookie: oldUserCookie }, auth: false })).status === 401);
  const userCookie = cookie;

  cookie = adminCookie;
  r = await call('PATCH', 'admins?id=' + userId, { role: 'admin' });
  check('admin promotes user to admin', r.status === 200 && r.data?.admin?.role === 'admin', r.status);
  check('promotion applies at once', (await call('GET', 'integrations', undefined, { headers: { Cookie: userCookie }, auth: false })).status === 200);
  r = await call('PATCH', 'admins?id=' + userId, { role: 'user', name: 'Role Test' });
  check('admin demotes back to user and renames', r.status === 200 && r.data?.admin?.role === 'user' && r.data.admin.name === 'Role Test', r.status);
  check('demotion applies at once', (await call('GET', 'integrations', undefined, { headers: { Cookie: userCookie }, auth: false })).status === 403);
  r = await call('PATCH', 'admins?id=' + meRow?.id, { role: 'user' });
  check('admin cannot change own role', r.status === 400, r.status);
  r = await call('DELETE', 'admins?id=' + meRow?.id);
  check('admin cannot remove themselves', r.status === 400, r.status);
  r = await call('PATCH', 'admins?id=' + userId, { password: 'Reset-by-admin-' + stamp });
  check('admin resets the user password', r.status === 200, r.status);
  check('reset signs the user out', (await call('GET', 'leads', undefined, { headers: { Cookie: userCookie }, auth: false })).status === 401);
  r = await call('DELETE', 'admins?id=' + userId);
  check('admin removes the login', r.status === 200, r.status);
  r = await call('DELETE', 'admins?id=' + userId);
  check('removed login is gone (404)', r.status === 404, r.status);
  r = await call('POST', 'auth', { email: userEmail, password: 'Reset-by-admin-' + stamp }, { auth: false });
  check('removed login cannot sign in', r.status === 401, r.status);
}

const mailLogRun = { from: null, leadIds: [] };   // mail log entries made by this run (removed at the end)
// --- Email notifications (SMTP settings). Sending is tested only with TEST_SMTP_PORT set: a local fake
// SMTP server on 127.0.0.1 that accepts the password "right-pass". Skipped if real settings are saved.
{
  r = await call('GET', 'email', undefined, { auth: false });
  check('email settings need login', r.status === 401, r.status);
  r = await call('GET', 'email');
  const saved = r.data?.smtp;
  check('admin reads email settings', r.status === 200 && saved && 'has_password' in saved && !('pass_enc' in saved) && r.data.notify_keys?.new_lead, r.status);
  if (saved && (saved.host || saved.has_password)) {
    console.log('  SKIP email write tests: SMTP settings are already saved here');
  } else {
    const base = { host: 'mail.example.test', port: 465, security: 'ssl', user: 'notify@example.test', from_name: 'Test', from_email: 'notify@example.test', notify_to: 'a@example.test, b@example.test', notify: { new_lead: true, repeat_lead: false, enrolled: true } };
    r = await call('PUT', 'email', { ...base, host: 'bad host\r\nRCPT TO:<x@evil.test>' });
    check('SMTP host with spaces or line breaks rejected', r.status === 400, r.status);
    r = await call('PUT', 'email', { ...base, port: 70000 });
    check('SMTP port out of range rejected', r.status === 400, r.status);
    r = await call('PUT', 'email', { ...base, from_email: 'not-an-email' });
    check('bad From email rejected', r.status === 400, r.status);
    r = await call('PUT', 'email', { ...base, notify_to: Array.from({ length: 11 }, (_, i) => `p${i}@example.test`).join(',') });
    check('more than 10 recipients rejected', r.status === 400, r.status);
    r = await call('PUT', 'email', { ...base, notify_to: 'ok@example.test, nope' });
    check('bad recipient rejected', r.status === 400, r.status);
    r = await call('PUT', 'email', { ...base, notify_to: { $ne: null } });
    check('operator injection in recipients rejected', r.status === 400, r.status);
    r = await call('PUT', 'email', { ...base, enabled: true, notify_to: '' });
    check('turning on without recipients rejected', r.status === 400, r.status);
    r = await call('PUT', 'email', { ...base, password: 'line1\nline2' });
    check('password with a line break rejected', r.status === 400, r.status);
    r = await call('PUT', 'email', { ...base, password: 'secret-pass-123' });
    check('SMTP settings saved', r.status === 200 && r.data.smtp.has_password && r.data.smtp.notify_to.length === 2, r.status + ' ' + JSON.stringify(r.data));
    check('password never returned', !JSON.stringify(r.data).includes('secret-pass-123') && !JSON.stringify(r.data).includes('v1:'));
    r = await call('PUT', 'email', { ...base, from_name: 'Changed' });
    check('blank password keeps the saved one', r.status === 200 && r.data.smtp.has_password && r.data.smtp.from_name === 'Changed', JSON.stringify(r.data));

    const port = Number(process.env.TEST_SMTP_PORT || 0);
    let mailLeadsFrom = null;
    if (port && LOCAL) {
      const fake = { ...base, host: '127.0.0.1', port, security: 'none', user: 'notify@example.test' };
      mailLogRun.from = new Date();
      r = await call('POST', 'email?action=test', { ...fake, password: 'wrong-pass', to: 'me@example.test' });
      check('test email with a wrong password explains the login error', r.status === 502 && /Login refused/.test(r.data?.error), r.status + ' ' + JSON.stringify(r.data));
      r = await call('POST', 'email?action=test', { ...fake, password: 'right-pass', to: 'me@example.test' });
      check('test email sent', r.status === 200 && r.data.to === 'me@example.test', r.status + ' ' + JSON.stringify(r.data));
      r = await call('POST', 'email?action=test', { ...fake, port: 1, password: 'right-pass' });
      check('closed port explains the connection error', r.status === 502 && /refused|reach/i.test(r.data?.error), r.status + ' ' + JSON.stringify(r.data));
      mailLeadsFrom = new Date();
      r = await call('PUT', 'email', { ...fake, password: 'right-pass', enabled: true });
      check('notifications turned on', r.status === 200 && r.data.smtp.enabled, r.status);
      r = await call('POST', 'leads', lead({ name: 'API Test mail', phone: '+91 90000 11' + String(Date.now()).slice(-3), email: 'mailtest@example.test' }));
      check('enquiry still accepted with email on', r.status === 201, r.status);
      let last = null;
      for (let i = 0; i < 20 && !(last && last.last_sent_at); i++) { await new Promise((res) => setTimeout(res, 250)); last = (await call('GET', 'email')).data?.smtp; }
      check('new enquiry email sent', !!last?.last_sent_at && !last.last_error, JSON.stringify(last));

      // Emails to the student
      const findLead = async (name) => ((await call('GET', 'leads')).data || []).find((l) => l.name === name);
      let st = null;
      for (let i = 0; i < 20 && !(st && st.thanks_sent_at); i++) { await new Promise((res) => setTimeout(res, 250)); st = await findLead('API Test mail'); }
      check('student gets a thank-you email', !!st?.thanks_sent_at, JSON.stringify(st && { thanks_sent_at: st.thanks_sent_at }));
      const firstThanks = st?.thanks_sent_at;
      r = await call('POST', 'leads', lead({ name: 'API Test mail second', phone: '+91 90000 33' + String(Date.now()).slice(-3), email: 'mailtest@example.test' }));
      await new Promise((res) => setTimeout(res, 1500));
      const second = await findLead('API Test mail second');
      check('same address is not thanked twice in a day (even under another phone number)', r.status === 201 && second && !second.thanks_sent_at, JSON.stringify(second));
      check('first thank-you time unchanged', (await findLead('API Test mail'))?.thanks_sent_at === firstThanks);
      r = await call('PATCH', 'leads?id=' + st?.id, { status: 'enrolled' });
      for (let i = 0; i < 20 && !(st && st.welcome_sent_at); i++) { await new Promise((res) => setTimeout(res, 250)); st = await findLead('API Test mail'); }
      check('student gets a welcome email when enrolled', r.status === 200 && !!st?.welcome_sent_at, JSON.stringify(st && { welcome_sent_at: st.welcome_sent_at }));
      const firstWelcome = st?.welcome_sent_at;
      await call('PATCH', 'leads?id=' + st?.id, { status: 'contacted' });
      await call('PATCH', 'leads?id=' + st?.id, { status: 'enrolled' });
      await new Promise((res) => setTimeout(res, 1200));
      check('welcome email is sent only once', (await findLead('API Test mail'))?.welcome_sent_at === firstWelcome);
      r = await call('POST', 'email?action=test', { ...fake, password: 'right-pass', to: 'me@example.test', kind: 'thanks' });
      check('sample thank-you email sent', r.status === 200, r.status + ' ' + JSON.stringify(r.data));
      check('sample uses the latest real enquiry, not a made-up name', r.data?.sample_from === 'latest' && /^API Test mail/.test(r.data?.sample_name), JSON.stringify(r.data));
      r = await call('POST', 'email?action=test', { ...fake, password: 'right-pass', to: 'me@example.test', kind: 'welcome' });
      check('sample welcome email sent', r.status === 200, r.status + ' ' + JSON.stringify(r.data));
      r = await call('PUT', 'email', { ...fake, password: 'right-pass', enabled: true, student: { student_thanks: false, student_welcome: false }, reply_time: 'within 2 hours' });
      check('student emails can be turned off', r.status === 200 && r.data.smtp.student.student_thanks === false && r.data.smtp.reply_time === 'within 2 hours', JSON.stringify(r.data?.smtp));
      r = await call('POST', 'leads', lead({ name: 'API Test mail off', phone: '+91 90000 44' + String(Date.now()).slice(-3), email: 'mailoff@example.test' }));
      await new Promise((res) => setTimeout(res, 1500));
      check('no thank-you when turned off', !(await findLead('API Test mail off'))?.thanks_sent_at);
      r = await call('PUT', 'email', { ...fake, password: 'wrong-pass', enabled: true });
      r = await call('POST', 'leads', lead({ name: 'API Test mail fail', phone: '+91 90000 22' + String(Date.now()).slice(-3), email: '' }));
      check('enquiry accepted even when the mail server refuses', r.status === 201, r.status);
      for (let i = 0; i < 20 && !(last && last.last_error); i++) { await new Promise((res) => setTimeout(res, 250)); last = (await call('GET', 'email')).data?.smtp; }
      check('failed notification shown in settings', /Login refused/.test(last?.last_error || ''), JSON.stringify(last));

      // Emails switched off: the enquiry is still accepted, and the mail log says why nobody was emailed
      { // the form allows 5 enquiries per 10 minutes from one address: forget the ones this test sent
        const { db: fdb } = await import('../api/_lib/core.js');
        await (await fdb()).collection('form_hits').deleteMany({ at: { $gte: mailLeadsFrom } });
      }
      r = await call('PUT', 'email', { ...fake, password: 'right-pass', enabled: false });
      check('emails can be switched off', r.status === 200 && r.data.smtp.enabled === false);
      r = await call('POST', 'leads', lead({ name: 'API Test mail switched off', phone: '+91 90000 55' + String(Date.now()).slice(-3), email: 'mailsw@example.test' }));
      check('enquiry accepted with emails off', r.status === 201, r.status);
      await new Promise((res) => setTimeout(res, 800));

      // Mail log: every email above is listed, newest first
      await new Promise((res) => setTimeout(res, 500));
      r = await call('GET', 'email?logs=1');
      const logs = (r.data?.logs || []).filter((l) => new Date(l.at) >= mailLogRun.from);
      const has = (fn) => logs.some(fn);
      check('mail logs load', r.status === 200 && Array.isArray(r.data.logs) && typeof r.data.week?.sent === 'number', r.status);
      check('log: test email sent, with who sent it', has((l) => l.kind === 'test' && l.status === 'sent' && l.to.includes('me@example.test') && l.by === EMAIL.toLowerCase() && l.ms >= 0));
      check('log: failed test explains why', has((l) => l.kind === 'test' && l.status === 'failed' && /Login refused/.test(l.error)));
      check('log: team new-enquiry email sent', has((l) => l.kind === 'team_new_lead' && l.status === 'sent' && /API Test mail/.test(l.subject)));
      check('log: student thank-you sent', has((l) => l.kind === 'student_thanks' && l.status === 'sent' && l.to[0] === 'mailtest@example.test' && l.lead_id));
      check('log: second thank-you skipped with the reason', has((l) => l.kind === 'student_thanks' && l.status === 'skipped' && /24 hours/.test(l.reason)));
      check('log: welcome sent once, then skipped', has((l) => l.kind === 'student_welcome' && l.status === 'sent') && has((l) => l.kind === 'student_welcome' && l.status === 'skipped' && /already/.test(l.reason)));
      check('log: samples listed', has((l) => l.kind === 'sample_thanks') && has((l) => l.kind === 'sample_welcome'));
      check('log: team email failure listed', has((l) => l.kind === 'team_new_lead' && l.status === 'failed' && /Login refused/.test(l.error)));
      check('log: newest first', logs.every((l, i) => !i || logs[i - 1].at >= l.at));
      check('log: enquiry with emails switched off says so', has((l) => l.kind === 'team_new_lead' && l.status === 'skipped' && /switched off/.test(l.reason) && /switched off/.test(l.subject)));
      check('log: enquiry without an email address is listed for the student', has((l) => l.kind === 'student_thanks' && l.status === 'skipped' && /no email address/.test(l.reason)), JSON.stringify(logs.filter((l) => l.kind.startsWith('student')).map((l) => [l.status, l.to[0], l.reason])));
      check('log: student emails turned off is listed', has((l) => l.kind === 'student_thanks' && l.status === 'skipped' && /Switched off/.test(l.reason)));
      r = await call('GET', 'email?logs=1&status=failed');
      check('log filter: only failed', r.status === 200 && r.data.logs.length > 0 && r.data.logs.every((l) => l.status === 'failed'), JSON.stringify(r.data?.logs?.map((l) => l.status)));
      check('log filter: unknown status refused', (await call('GET', 'email?logs=1&status=nope')).status === 400);
      check('log paging: before a time', (await call('GET', 'email?logs=1&before=' + encodeURIComponent(mailLogRun.from.toISOString()))).data?.logs?.every((l) => new Date(l.at) < mailLogRun.from));
      check('log paging: bad date refused', (await call('GET', 'email?logs=1&before=yesterday-ish')).status === 400);
      mailLogRun.leadIds = [...new Set(logs.map((l) => l.lead_id).filter(Boolean))];
    } else console.log('  SKIP sending tests (set TEST_SMTP_PORT to a local fake SMTP server)');
    // Leave it as it was: nothing saved, and the two enquiries above don't count toward the rate-limit check below
    const d = await import('../api/_lib/core.js').then((m) => m.db()).catch(() => null);
    if (d && LOCAL) {
      await d.collection('settings').deleteOne({ _id: 'smtp' });
      if (mailLeadsFrom) await d.collection('form_hits').deleteMany({ at: { $gte: mailLeadsFrom } });
    }
  }
}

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
if (mailLogRun.from && LOCAL) {
  const { db: mdb } = await import('../api/_lib/core.js');
  const { ObjectId: OID } = await import('mongodb');
  const ml = (await mdb()).collection('mail_log');
  const left = await ml.countDocuments({ lead_id: { $in: mailLogRun.leadIds.map((x) => new OID(x)) } });
  check('deleting an enquiry removes its mail log entries', mailLogRun.leadIds.length > 0 && left === 0, mailLogRun.leadIds.length + ' leads, ' + left + ' left');
  await ml.deleteMany({ at: { $gte: mailLogRun.from } });   // the test and sample emails
}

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
