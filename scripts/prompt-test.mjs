// Tests for prompt pages (/<slug>) and ad videos, against a LOCAL dev server with a throwaway database.
//   Terminal 1:  $env:PORT=5199; $env:MONGODB_DB="aiaccounting_test"; $env:TRUST_PROXY="1"; npm run dev
//   Terminal 2:  $env:BASE="http://localhost:5199"; npm run test:prompts
// Needs TEST_ADMIN_EMAIL / TEST_ADMIN_PASSWORD and ADMIN_PATH. Optional TEST_VIDEO=<path to an .mp4> (else a
// minimal MP4 header is used, which is enough for the API). Never run it against production.
import fs from 'node:fs/promises';
import crypto from 'node:crypto';

const BASE = (process.env.BASE || 'http://localhost:5199').replace(/\/$/, '');
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) { console.error('Refusing to run against ' + BASE + ' (local test servers only).'); process.exit(1); }
const IP = '198.51.100.' + (1 + crypto.randomInt(250));
let cookie = '', failed = 0, passed = 0;
const check = (name, ok, detail = '') => { if (ok) passed++; else failed++; console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '  ' + detail}`); };

async function call(method, path, body, { headers = {}, raw, auth = true, xhr = true } = {}) {
  const h = { 'X-Forwarded-For': IP, ...headers };
  if (xhr) h['X-Requested-With'] = 'fetch';
  if (auth && cookie) h.Cookie = cookie;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(BASE + path, { method, headers: h, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await res.text();
  let data = null; try { data = JSON.parse(text); } catch (e) { /* not JSON */ }
  return { status: res.status, data, text, res };
}
const upload = (buf, type, name = 'ad.mp4', opts = {}) => call('POST', '/api/videos?name=' + encodeURIComponent(name), undefined, { raw: buf, headers: { 'Content-Type': type }, ...opts });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const slugA = 'test-' + crypto.randomBytes(3).toString('hex');
const slugB = slugA + '-free';
let r;
console.log('Testing prompt pages at ' + BASE);

// --- Admin only
r = await call('GET', '/api/prompts', undefined, { auth: false });
check('prompt list needs login', r.status === 401, r.status);
r = await upload(Buffer.alloc(2000), 'video/mp4', 'x.mp4', { auth: false });
check('upload needs login', r.status === 401, r.status);

r = await call('POST', '/api/auth', { email: process.env.TEST_ADMIN_EMAIL, password: process.env.TEST_ADMIN_PASSWORD }, { headers: { 'X-Admin-Path': process.env.ADMIN_PATH || '' } });
cookie = (r.res.headers.get('set-cookie') || '').split(';')[0];
check('admin signs in', r.status === 200, r.status + ' ' + r.text.slice(0, 80));

r = await call('POST', '/api/prompts', { slug: slugA }, { xhr: false });
check('CSRF: create without the fetch header is refused', r.status === 403, r.status);

// --- Uploads: type is checked from the bytes, not the name
r = await upload(Buffer.from('hello'), 'text/html', 'x.html');
check('non-video content type refused', r.status === 415, r.status);
r = await upload(Buffer.concat([Buffer.from('<script>alert(1)</script>'), crypto.randomBytes(3000)]), 'video/mp4', 'evil.mp4');
check('HTML disguised as .mp4 refused', r.status === 415, r.status);
r = await upload(Buffer.concat([Buffer.from('\0\0\0\x14ftypqt  '), crypto.randomBytes(3000)]), 'video/mp4', 'phone.mov');
check('QuickTime .mov refused with a helpful message', r.status === 415 && /MP4/.test(r.data?.error), r.status + ' ' + r.data?.error);
r = await upload(Buffer.from('\0\0\0\x14ftypisom'), 'video/mp4', 'tiny.mp4');
check('tiny file refused', r.status === 400, r.status);

const videoBuf = process.env.TEST_VIDEO ? await fs.readFile(process.env.TEST_VIDEO)
  : Buffer.concat([Buffer.from('\0\0\0\x18ftypisom\0\0\x02\0isomiso2'), crypto.randomBytes(50000)]);
r = await upload(videoBuf, 'video/mp4', '../../Company intro <b>.mp4');
const video = r.data?.video;
check('valid MP4 uploaded', r.status === 201 && !!video, r.status + ' ' + r.text.slice(0, 120));
check('file name cleaned (no path or HTML)', video && !/[\/<>]/.test(video.name), video?.name);

// --- Video names ("Ad 1")
r = await call('PATCH', '/api/videos?id=' + video.id, { label: 'Ad 1' });
check('video renamed to "Ad 1"', r.status === 200 && r.data.video.name === 'Ad 1' && r.data.video.file_name === video.name, r.status + ' ' + r.text.slice(0, 120));
r = await call('PATCH', '/api/videos?id=' + video.id, { label: '<b>Ad</b> "2" ' + 'x'.repeat(100) });
check('video name: no HTML, max 60 characters', r.status === 200 && !/[<>"]/.test(r.data.video.name) && r.data.video.name.length <= 60, r.data?.video?.name);
r = await call('PATCH', '/api/videos?id=' + video.id, { label: { $set: 'x' } });
check('video name must be text', r.status === 400, r.status);
r = await call('PATCH', '/api/videos?id=' + video.id, { label: 'പരസ്യം 1' });
check('Malayalam video name kept', r.data?.video?.name === 'പരസ്യം 1', r.data?.video?.name);
r = await call('PATCH', '/api/videos?id=' + video.id, { label: '' });
check('empty name → file name shown again', r.status === 200 && r.data.video.name === video.name && r.data.video.label === '', r.data?.video?.name);
r = await call('PATCH', '/api/videos?id=000000000000000000000000', { label: 'x' });
check('rename missing video → 404', r.status === 404, r.status);
r = await call('PATCH', '/api/videos?id=' + video.id, { label: 'x' }, { auth: false });
check('rename needs login', r.status === 401, r.status);
r = await upload(videoBuf, 'video/mp4', 'second.mp4', {}).then(async (x) => x);
const second = r.data?.video;
r = await call('POST', '/api/videos?name=third.mp4&label=' + encodeURIComponent('Ad 2'), undefined, { raw: videoBuf, headers: { 'Content-Type': 'video/mp4' } });
check('upload with a name', r.status === 201 && r.data.video.name === 'Ad 2' && r.data.video.file_name === 'third.mp4', r.status + ' ' + r.data?.video?.name);
for (const v of [second, r.data?.video]) if (v) await call('DELETE', '/api/videos?id=' + v.id);
await call('PATCH', '/api/videos?id=' + video.id, { label: 'Ad 1' });

// --- Video playback with Range
r = await call('GET', video.url, undefined, { auth: false });
check('video plays publicly with the right type', r.status === 200 && r.res.headers.get('content-type') === 'video/mp4' && Number(r.res.headers.get('content-length')) === videoBuf.length, r.status + ' ' + r.res.headers.get('content-type'));
check('video sent with nosniff', r.res.headers.get('x-content-type-options') === 'nosniff');
r = await call('GET', video.url, undefined, { auth: false, headers: { Range: 'bytes=0-99' } });
check('Range request → 206 partial content', r.status === 206 && r.res.headers.get('content-range') === `bytes 0-99/${videoBuf.length}` && r.res.headers.get('content-length') === '100', r.status + ' ' + r.res.headers.get('content-range'));
r = await call('GET', video.url, undefined, { auth: false, headers: { Range: 'bytes=999999999-' } });
check('impossible range → 416', r.status === 416, r.status);
for (const bad of ['/media/../.env.local', '/media/' + video.id + '.webm', '/media/000000000000000000000000.mp4', '/media/x.mp4']) {
  r = await call('GET', bad, undefined, { auth: false });
  check('no file served for ' + bad, r.status === 404, r.status);
}

// --- Page addresses
for (const [slug, why] of [['api', 'reserved'], ['admin', 'reserved'], ['a', 'too short'], ['-x', 'leading dash'], ['x/y', 'slash'], ['x.html', 'dot'], [process.env.ADMIN_PATH || 'console-xxxxxxxxxxxxx', 'admin path']]) {
  r = await call('POST', '/api/prompts', { slug, title: 'T', prompt: 'P' });
  check(`address "${why}" refused`, r.status === 400, r.status + ' ' + r.data?.error);
}
r = await call('POST', '/api/prompts', { slug: slugA.toUpperCase() + 'X', title: 'T', prompt: 'P' });
check('uppercase address is stored in lowercase', r.status === 201 && r.data.prompt.slug === slugA + 'x', r.status + ' ' + r.data?.prompt?.slug);
if (r.data?.prompt) await call('DELETE', '/api/prompts?id=' + r.data.prompt.id);
r = await call('POST', '/api/prompts', { slug: { $ne: 'x' }, title: 'T', prompt: 'P' });
check('NoSQL operator in address refused', r.status === 400, r.status);
r = await call('POST', '/api/prompts', { slug: slugA, title: 'T', prompt: 'P', skip_seconds: 61 });
check('skip time over 60 s refused', r.status === 400, r.status);
r = await call('POST', '/api/prompts', { slug: slugA, title: 'T', prompt: 'x'.repeat(20001) });
check('prompt over 20,000 characters refused', r.status === 400, r.status);

const PROMPT = 'You are an expert accountant.\nReconcile [bank statement] with [ledger].\n<b>keep tags as text</b> & മലയാളം';
r = await call('POST', '/api/prompts', { slug: slugA, title: 'Bank recon <script>x</script>', description: 'Test page', prompt: PROMPT, video_id: video.id, skip_seconds: 3, copy_position: 'bottom' });
const page = r.data?.prompt;
check('prompt page created', r.status === 201 && page?.slug === slugA, r.status + ' ' + r.text.slice(0, 120));
r = await call('POST', '/api/prompts', { slug: slugA, title: 'Again', prompt: 'P' });
check('duplicate address refused', r.status === 409, r.status);
r = await call('POST', '/api/prompts', { slug: slugB, title: 'No video', prompt: 'Free prompt', video_id: '' });
const pageB = r.data?.prompt;
check('page without video created', r.status === 201, r.status);

// --- Public page
r = await call('GET', '/' + slugA, undefined, { auth: false });
check('/' + slugA + ' serves the prompt page', r.status === 200 && /data-box/.test(r.text) && !r.text.includes('reconcile'), r.status);
check('prompt text is NOT in the page HTML', !r.text.includes('Reconcile [bank'));
r = await call('GET', '/' + slugA + '/?utm_source=ig&utm_campaign=jan', undefined, { auth: false });
check('trailing slash redirects and keeps the UTM tags', r.status === 308 && r.res.headers.get('location') === `/${slugA}?utm_source=ig&utm_campaign=jan`, r.status + ' ' + r.res.headers.get('location'));
r = await call('GET', '/' + slugA.toUpperCase(), undefined, { auth: false });
check('address typed in capitals redirects to lowercase', r.status === 308 && r.res.headers.get('location') === '/' + slugA, r.status + ' ' + r.res.headers.get('location'));
r = await call('GET', '/' + slugA + 'zz', undefined, { auth: false });
check('unknown address → 404', r.status === 404, r.status);

r = await call('GET', '/api/prompt?slug=' + slugA, undefined, { auth: false });
const t = r.data?.ticket;
check('page data: title, video, skip time, ticket', r.status === 200 && r.data.video?.url === video.url && r.data.skip_seconds === 3 && !!t && r.data.copy_position === 'bottom', r.status + ' ' + r.text.slice(0, 160));
check('page data does NOT include the prompt yet', r.data && !('prompt' in r.data));
r = await call('POST', '/api/prompt?slug=' + slugA + '&action=unlock', { ticket: t }, { auth: false });
check('unlock before the skip time → 425 (enforced by the server)', r.status === 425 && r.data?.wait_ms > 1000, r.status + ' ' + r.text);
const parts = t.split('.');
r = await call('POST', '/api/prompt?slug=' + slugA + '&action=unlock', { ticket: `${parts[0]}.${Number(parts[1]) - 60000}.${parts[2]}` }, { auth: false });
check('back-dated (forged) ticket refused', r.status === 400, r.status);
r = await call('POST', '/api/prompt?slug=' + slugB + '&action=unlock', { ticket: t }, { auth: false });
check("another page's ticket refused", r.status === 400, r.status);
r = await call('POST', '/api/prompt?slug=' + slugA + '&action=unlock', { ticket: { $gt: '' } }, { auth: false });
check('object as ticket refused', r.status === 400, r.status);
await sleep(2600);
r = await call('POST', '/api/prompt?slug=' + slugA + '&action=unlock', { ticket: t }, { auth: false });
check('unlock after the skip time → the exact prompt', r.status === 200 && r.data?.prompt === PROMPT, r.status + ' ' + r.text.slice(0, 100));
r = await call('POST', '/api/prompt?slug=' + slugA + '&action=copy', {}, { auth: false });
check('copy counted', r.status === 200, r.status);
r = await call('POST', '/api/prompt?slug=' + slugA + '&action=copy', {}, { auth: false, xhr: false });
check('public POST without the fetch header refused (CSRF)', r.status === 403, r.status);

r = await call('GET', '/api/prompt?slug=' + slugB, undefined, { auth: false });
check('page without video: prompt shown at once', r.status === 200 && r.data?.prompt === 'Free prompt' && r.data.video === null && r.data.skip_seconds === 0, r.text.slice(0, 120));

// --- Statistics and publishing
r = await call('GET', '/api/prompts');
const statsA = r.data?.prompts?.find((p) => p.slug === slugA)?.stats;
check('statistics: 1 view, 1 unlock, 1 copy', statsA && statsA.views === 1 && statsA.unlocks === 1 && statsA.copies === 1, JSON.stringify(statsA));
check('library shows where the video is used', r.data?.videos?.find((v) => v.id === video.id)?.used_by.includes(slugA));
check('library shows the video name', r.data?.videos?.find((v) => v.id === video.id)?.name === 'Ad 1');
r = await call('PATCH', '/api/prompts?id=' + page.id, { published: false });
check('page can be hidden', r.status === 200 && r.data.prompt.published === false, r.status);
r = await call('GET', '/' + slugA, undefined, { auth: false });
const r2 = await call('GET', '/api/prompt?slug=' + slugA, undefined, { auth: false });
check('hidden page → 404 (page and API)', r.status === 404 && r2.status === 404, r.status + '/' + r2.status);
r = await call('PATCH', '/api/prompts?id=' + page.id, { published: true, skip_seconds: 0 });
check('page edited (published, skip 0)', r.status === 200 && r.data.prompt.skip_seconds === 0, r.status);
r = await call('GET', '/api/prompt?slug=' + slugA, undefined, { auth: false });
check('skip time 0 → prompt at once', r.data?.prompt === PROMPT, r.text.slice(0, 80));

// --- Clean up (and the "in use" rule)
r = await call('DELETE', '/api/videos?id=' + video.id);
check('a video in use cannot be deleted', r.status === 409 && r.data.error.includes(slugA), r.status);
r = await call('DELETE', '/api/prompts?id=' + page.id);
check('page deleted', r.status === 200, r.status);
await call('DELETE', '/api/prompts?id=' + pageB.id);
r = await call('GET', '/' + slugA, undefined, { auth: false });
check('deleted page → 404', r.status === 404, r.status);
r = await call('DELETE', '/api/videos?id=' + video.id);
check('unused video deleted', r.status === 200, r.status);
r = await call('GET', video.url, undefined, { auth: false });
check('deleted video no longer served', r.status === 404, r.status);
await call('DELETE', '/api/auth');

console.log(failed ? `\n${failed} FAILED, ${passed} passed` : `\nAll ${passed} checks passed`);
process.exit(failed ? 1 : 0);
