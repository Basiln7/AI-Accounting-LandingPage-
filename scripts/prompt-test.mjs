// Tests for prompt pages and video pages (/<slug>) and ad videos, against a LOCAL dev server with a throwaway database.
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

// --- Small versions for slow phones (needs ffmpeg on the test server, and a real video in TEST_VIDEO)
r = await call('GET', '/api/prompts');
const small = {};
if (r.data?.can_convert && process.env.TEST_VIDEO) {
  let w;
  for (let i = 0; i < 90; i++) {
    w = (await call('GET', '/api/prompts')).data?.videos?.find((v) => v.id === video.id)?.web;
    if (w?.status === 'ready' || w?.status === 'failed') break;
    await sleep(1000);
  }
  check('small versions made after the upload', w?.status === 'ready' && w.low_size > 0 && w.high_size > w.low_size, JSON.stringify(w));
  Object.assign(small, w?.files);
  for (const [n, type] of [['low', 'video/mp4'], ['high', 'video/mp4'], ['poster', 'image/jpeg']]) {
    r = await call('GET', small[n] || '/media/x', undefined, { auth: false, headers: { Range: 'bytes=0-99' } });
    check(`"${n}" version plays publicly`, r.status === 206 && r.res.headers.get('content-type') === type && r.res.headers.get('content-length') === '100', r.status + ' ' + r.res.headers.get('content-type'));
  }
  const head = small.low ? Buffer.from(await (await fetch(BASE + small.low)).arrayBuffer()) : Buffer.alloc(0);
  check('its index comes first, so it plays while downloading', head.indexOf('moov') > 0 && head.indexOf('moov') < head.indexOf('mdat'));
  for (const bad of ['-low.webm', '-low.jpg', '-poster.mp4', '-huge.mp4']) {
    r = await call('GET', '/media/' + video.id + bad, undefined, { auth: false });
    check('no file served for ' + bad, r.status === 404, r.status);
  }
} else console.log('  (small versions not tested: needs ffmpeg and TEST_VIDEO)');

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
check('page data does NOT include the prompts yet', r.data && !('prompt' in r.data) && !('prompts' in r.data) && r.data.count === 1);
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
check('unlock after the skip time → the exact prompt', r.status === 200 && r.data?.prompts?.length === 1 && r.data.prompts[0].prompt === PROMPT, r.status + ' ' + r.text.slice(0, 100));
r = await call('POST', '/api/prompt?slug=' + slugA + '&action=copy', {}, { auth: false });
check('copy counted', r.status === 200, r.status);
r = await call('POST', '/api/prompt?slug=' + slugA + '&action=copy', {}, { auth: false, xhr: false });
check('public POST without the fetch header refused (CSRF)', r.status === 403, r.status);

r = await call('GET', '/api/prompt?slug=' + slugB, undefined, { auth: false });
check('page without video: prompt shown at once', r.status === 200 && r.data?.prompts?.[0]?.prompt === 'Free prompt' && r.data.video === null && r.data.skip_seconds === 0, r.text.slice(0, 120));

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
check('skip time 0 → prompt at once', r.data?.prompts?.[0]?.prompt === PROMPT, r.text.slice(0, 80));

// --- Several prompts on one page (shown 1, 2, 3 … in the order they were added)
{
  const slugM = slugA + '-many';
  const items = [
    { description: 'Step 1: clean the data', prompt: 'First prompt\nline 2' },
    { description: 'ഘട്ടം 2', prompt: 'Second prompt' },
    { description: '', prompt: 'Third prompt' }
  ];
  r = await call('POST', '/api/prompts', { slug: slugM, title: 'Many', prompts: [...items, { description: 'x', prompt: '   ' }] });
  check('an empty prompt in the list is refused', r.status === 400 && /Prompt 4/.test(r.data?.error), r.status + ' ' + r.data?.error);
  r = await call('POST', '/api/prompts', { slug: slugM, title: 'Many', prompts: Array.from({ length: 26 }, (_, i) => ({ prompt: 'p' + i })) });
  check('more than 25 prompts refused', r.status === 400, r.status);
  r = await call('POST', '/api/prompts', { slug: slugM, title: 'Many', prompts: Array.from({ length: 25 }, (_, i) => ({ prompt: 'p' + i })) });
  check('exactly 25 prompts accepted', r.status === 201 && r.data?.prompt?.prompts?.length === 25, r.status + ' ' + r.text.slice(0, 120));
  if (r.data?.prompt) await call('DELETE', '/api/prompts?id=' + r.data.prompt.id);
  r = await call('POST', '/api/prompts', { slug: slugM, title: 'Many', prompts: 'not a list' });
  check('prompts must be a list', r.status === 400, r.status);
  r = await call('POST', '/api/prompts', { slug: slugM, title: 'Many', prompts: [{ prompt: { $ne: '' } }] });
  check('operator injection in a prompt refused', r.status === 400, r.status);
  r = await call('POST', '/api/prompts', { slug: slugM, title: 'Many', prompts: Array.from({ length: 7 }, () => ({ prompt: 'x'.repeat(19000) })) });
  check('all prompts together over 125,000 characters refused', r.status === 400, r.status);
  r = await call('POST', '/api/prompts', { slug: slugM, title: 'Many', prompts: items, video_id: '' });
  const pageM = r.data?.prompt;
  check('page with 3 prompts created, order kept', r.status === 201 && pageM?.prompts?.map((x) => x.prompt).join('|') === 'First prompt\nline 2|Second prompt|Third prompt', r.status + ' ' + r.text.slice(0, 160));
  r = await call('GET', '/api/prompt?slug=' + slugM, undefined, { auth: false });
  check('public page gets all 3 prompts in order with descriptions', r.data?.count === 3 && r.data.prompts?.map((x) => x.description).join('|') === 'Step 1: clean the data|ഘട്ടം 2|', r.text.slice(0, 200));
  r = await call('PATCH', '/api/prompts?id=' + pageM.id, { prompts: [items[2], items[0]] });
  check('editing replaces the list (removed and reordered)', r.status === 200 && r.data.prompt.prompts.map((x) => x.prompt).join('|') === 'Third prompt|First prompt\nline 2', r.status);
  // A page saved before multiple prompts existed (one "prompt" field) still works
  r = await call('PATCH', '/api/prompts?id=' + pageM.id, { prompt: 'Old style single prompt' });
  check('older single-prompt form still accepted', r.status === 200 && r.data.prompt.prompts.length === 1 && r.data.prompt.prompts[0].prompt === 'Old style single prompt', r.status);
  await call('DELETE', '/api/prompts?id=' + pageM.id);
}

// --- Image ads (JPG, PNG, WebP, GIF), shown for the skip time like a video
{
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), crypto.randomBytes(200)]);
  r = await upload(png, 'image/svg+xml', 'x.svg');
  check('SVG refused (can carry scripts)', r.status === 415, r.status);
  r = await upload(Buffer.concat([Buffer.from('<svg onload=alert(1)>'), crypto.randomBytes(200)]), 'image/png', 'fake.png');
  check('non-image bytes called PNG refused', r.status === 415, r.status);
  r = await upload(Buffer.concat([png, crypto.randomBytes(3000)]), 'video/mp4', 'pic.mp4');
  check('image bytes sent as a video refused', r.status === 415, r.status);
  r = await upload(png, 'image/png', 'Banner 1.png', { auth: false });
  check('image upload needs login', r.status === 401, r.status);
  r = await call('POST', '/api/videos?name=banner.png&label=' + encodeURIComponent('Image ad'), undefined, { raw: png, headers: { 'Content-Type': 'image/png' } });
  const img = r.data?.video;
  check('PNG image uploaded', r.status === 201 && img?.kind === 'image' && /\.png$/.test(img.url) && img.name === 'Image ad', r.status + ' ' + r.text.slice(0, 160));
  const jpg = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), crypto.randomBytes(200)]);
  r = await upload(jpg, 'image/jpeg', 'photo.jpg');
  check('JPG image uploaded', r.status === 201 && r.data?.video?.kind === 'image' && /\.jpg$/.test(r.data.video.url), r.status);
  if (r.data?.video) await call('DELETE', '/api/videos?id=' + r.data.video.id);
  r = await call('GET', img.url, undefined, { auth: false });
  check('image served publicly as image/png', r.status === 200 && r.res.headers.get('content-type') === 'image/png', r.status + ' ' + r.res.headers.get('content-type'));
  const slugI = slugA + '-img';
  r = await call('POST', '/api/prompts', { slug: slugI, title: 'Image ad page', prompts: [{ prompt: 'One' }, { prompt: 'Two' }], video_id: img.id, skip_seconds: 2 });
  const pageI = r.data?.prompt;
  check('page with an image ad created', r.status === 201, r.status + ' ' + r.text.slice(0, 120));
  r = await call('GET', '/api/prompt?slug=' + slugI, undefined, { auth: false });
  const ti = r.data?.ticket;
  check('page data: image ad, 2 prompts, nothing revealed yet', r.data?.video?.kind === 'image' && r.data.video.url === img.url && r.data.count === 2 && !r.data.prompts, r.text.slice(0, 200));
  r = await call('POST', '/api/prompt?slug=' + slugI + '&action=unlock', { ticket: ti }, { auth: false });
  check('image ad: unlock before the skip time → 425', r.status === 425, r.status);
  await sleep(1800);
  r = await call('POST', '/api/prompt?slug=' + slugI + '&action=unlock', { ticket: ti }, { auth: false });
  check('image ad: both prompts after the skip time', r.status === 200 && r.data?.prompts?.map((x) => x.prompt).join('|') === 'One|Two', r.status + ' ' + r.text.slice(0, 120));
  r = await call('DELETE', '/api/videos?id=' + img.id);
  check('an image in use cannot be deleted', r.status === 409, r.status);
  await call('DELETE', '/api/prompts?id=' + pageI.id);
  r = await call('DELETE', '/api/videos?id=' + img.id);
  check('unused image deleted', r.status === 200, r.status);
}

// --- Video pages: one video, with or without an ad before it
{
  const slugV = slugA + '-video';
  r = await upload(videoBuf, 'video/mp4', 'main.mp4');
  const main = r.data?.video;
  r = await upload(Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), crypto.randomBytes(200)]), 'image/png', 'pic.png');
  const pic = r.data?.video;
  const make = (extra, opts) => call('POST', '/api/prompts', { kind: 'video', slug: slugV, main_video_id: main.id, ...extra }, opts);
  r = await make({}, { auth: false });
  check('video page: creating needs login', r.status === 401, r.status);
  for (const [why, extra] of [['no video', { main_video_id: '' }], ['missing video', { main_video_id: '0'.repeat(24) }], ['an image as the video', { main_video_id: pic.id }],
    ['operator as the video', { main_video_id: { $ne: null } }], ['operator as the title', { title: { $ne: 1 } }], ['missing ad', { video_id: '0'.repeat(24) }], ['the same file as ad and video', { video_id: main.id }],
    ['skip time over 60 s', { video_id: video.id, skip_seconds: 61 }], ['reserved address', { slug: 'admin' }]]) {
    r = await make(extra);
    check('video page refused: ' + why, r.status === 400 && !!r.data?.error, r.status + ' ' + r.text.slice(0, 100));
  }
  r = await make({ slug: slugA });
  check('video page cannot take the address of a prompt page', r.status === 409, r.status);
  r = await make({});
  let vp = r.data?.video_page;
  check('video page without ad created (no title needed)', r.status === 201 && vp?.slug === slugV && vp.title === '' && vp.video_id === '' && vp.published === true, r.status + ' ' + r.text.slice(0, 160));
  r = await call('POST', '/api/prompts', { slug: slugV, title: 'T', prompt: 'P' });
  check('prompt page cannot take the address of a video page', r.status === 409, r.status);
  r = await call('GET', '/' + slugV, undefined, { auth: false });
  check('its address serves the video page', r.status === 200 && /data-video-page/.test(r.text) && !/data-items/.test(r.text), r.status);
  r = await call('GET', '/' + slugA, undefined, { auth: false });
  check('prompt pages still get the prompt page', r.status === 200 && /data-items/.test(r.text) && !/data-video-page/.test(r.text), r.status);
  r = await call('GET', '/api/prompt?slug=' + slugV, undefined, { auth: false });
  check('without ad: the video at once', r.status === 200 && r.data.video === null && r.data.main?.url === main.url && r.data.skip_seconds === 0 && !('prompts' in r.data), r.text.slice(0, 200));
  r = await call('POST', '/api/prompt?slug=' + slugV + '&action=play', {}, { auth: false });
  check('play counted', r.status === 200, r.status);
  r = await call('POST', '/api/prompt?slug=' + slugV + '&action=copy', {}, { auth: false });
  check('"copy" is not an action of video pages', r.status === 400, r.status);
  r = await call('POST', '/api/prompt?slug=' + slugA + '&action=play', {}, { auth: false });
  check('"play" is not an action of prompt pages', r.status === 400, r.status);
  r = await call('PATCH', '/api/prompts?id=' + vp.id, { video_id: main.id });
  check('edit: the page\'s own video refused as its ad', r.status === 400, r.status);
  r = await call('PATCH', '/api/prompts?id=' + vp.id, { video_id: pic.id, skip_seconds: 2, title: 'വീഡിയോ 1' });
  vp = r.data?.video_page;
  check('edit: ad added, title in Malayalam', r.status === 200 && vp?.video_id === pic.id && vp.skip_seconds === 2 && vp.title === 'വീഡിയോ 1', r.status + ' ' + r.text.slice(0, 160));
  r = await call('GET', '/api/prompt?slug=' + slugV, undefined, { auth: false });
  const tv = r.data?.ticket;
  check('with ad: only the ad, the video is not given yet', r.data?.video?.url === pic.url && r.data.skip_seconds === 2 && !('main' in r.data) && !r.text.includes(main.id), r.text.slice(0, 200));
  r = await call('POST', '/api/prompt?slug=' + slugV + '&action=unlock', { ticket: tv }, { auth: false });
  check('with ad: too early → 425', r.status === 425, r.status);
  await sleep(1600);
  r = await call('POST', '/api/prompt?slug=' + slugV + '&action=unlock', { ticket: tv }, { auth: false });
  check('with ad: the video after the skip time', r.status === 200 && r.data?.main?.url === main.url, r.status + ' ' + r.text.slice(0, 120));
  r = await call('GET', '/api/prompts');
  const row = r.data?.video_pages?.find((p) => p.slug === slugV);
  check('admin list: video pages apart from prompt pages, with statistics', row?.stats.views === 2 && row.stats.plays === 1 && !r.data.prompts.some((p) => p.slug === slugV), JSON.stringify(row));
  check('library shows both files are used', [main.id, pic.id].every((id) => r.data?.videos?.find((v) => v.id === id)?.used_by.includes(slugV)));
  r = await call('DELETE', '/api/videos?id=' + main.id);
  check('the video of a page cannot be deleted', r.status === 409 && r.data.error.includes(slugV), r.status);
  r = await call('PATCH', '/api/prompts?id=' + vp.id, { published: false });
  const hid = await call('GET', '/' + slugV, undefined, { auth: false });
  check('hidden video page → 404', r.status === 200 && hid.status === 404, r.status + '/' + hid.status);
  r = await call('DELETE', '/api/prompts?id=' + vp.id);
  check('video page deleted', r.status === 200, r.status);
  for (const v of [main, pic]) { r = await call('DELETE', '/api/videos?id=' + v.id); check('its file can be deleted now', r.status === 200, r.status); }
}

// --- File pages: documents to download
{
  const X = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', W = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const zip = (inside) => Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), crypto.randomBytes(3000), Buffer.from('PK\x01\x02' + inside, 'latin1')]);
  const program = Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0]), crypto.randomBytes(500)]);
  const slugF = slugA + '-files', sheetBuf = zip('xl/workbook.xml'), pdfBuf = Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(3000)]);
  r = await upload(pdfBuf, 'application/pdf', 'x.pdf', { auth: false });
  check('file upload needs login', r.status === 401, r.status);
  for (const [why, buf, type, name] of [['a program named .pdf', program, 'application/pdf', 'a.pdf'], ['a web page named .xls', Buffer.from('<html><table></table></html>'), 'application/vnd.ms-excel', 'bank.xls'],
    ['a Word file named .xlsx', zip('word/document.xml'), X, 'a.xlsx'], ['a program named .csv', program, 'text/csv', 'a.csv'], ['.exe', program, 'application/octet-stream', 'a.exe'],
    ['.html as text', Buffer.from('<script>1</script>'), 'text/plain', 'a.html'], ['.svg', Buffer.from('<svg/>'), 'image/svg+xml', 'a.svg'], ['type and name that differ', pdfBuf, 'application/pdf', 'a.xlsx'], ['"constructor" as file ending', pdfBuf, 'application/pdf', 'a.constructor']]) {
    r = await upload(buf, type, name);
    check('file refused: ' + why, r.status === 415 && !!r.data?.error, r.status + ' ' + r.text.slice(0, 120));
  }
  r = await upload(Buffer.alloc(0), 'text/plain', 'a.txt');
  check('empty file refused', r.status === 400, r.status);
  r = await upload(sheetBuf, X, '../GST "sheet" കണക്ക്.xlsx');
  const sheet = r.data?.video;
  check('Excel file uploaded', r.status === 201 && sheet?.kind === 'file' && sheet.ext === 'xlsx' && /കണക്ക്\.xlsx$/.test(sheet.name), r.status + ' ' + r.text.slice(0, 160));
  r = await upload(pdfBuf, 'application/pdf', 'Notes.pdf');
  const pdf = r.data?.video;
  check('PDF uploaded', r.status === 201 && pdf?.kind === 'file', r.status);
  for (const [name, type, buf] of [['old.xls', 'application/vnd.ms-excel', Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), crypto.randomBytes(600)])], ['list.csv', 'text/csv', Buffer.from('a,b\n1,2')], ['w.docx', W, zip('word/document.xml')], ['z.zip', 'application/zip', zip('a.txt')]]) {
    r = await upload(buf, type, name);
    check(name + ' uploaded', r.status === 201, r.status + ' ' + r.text.slice(0, 120));
    if (r.data?.video) { r = await call('DELETE', '/api/videos?id=' + r.data.video.id); check(name + ' deleted', r.status === 200, r.status); }
  }
  r = await call('GET', sheet.url, undefined, { auth: false });
  check('a file no live page offers: strangers get 404', r.status === 404, r.status);
  r = await call('GET', sheet.url);
  check('...staff can download it', r.status === 200, r.status);
  const make = (extra, opts) => call('POST', '/api/prompts', { kind: 'files', slug: slugF, title: 'GST files', file_ids: [sheet.id, pdf.id], ...extra }, opts);
  r = await make({}, { auth: false });
  check('file page: creating needs login', r.status === 401, r.status);
  for (const [why, extra] of [['no files', { file_ids: [] }], ['not a list', { file_ids: 'x' }], ['operator', { file_ids: [{ $ne: 1 }] }], ['the same file twice', { file_ids: [pdf.id, pdf.id] }], ['a video', { file_ids: [video.id] }], ['a missing file', { file_ids: ['0'.repeat(24)] }],
    ['11 files', { file_ids: Array.from({ length: 11 }, (_, i) => String(i).padStart(24, '0')) }], ['a document as the ad', { video_id: pdf.id }], ['no title', { title: '' }]]) {
    r = await make(extra);
    check('file page refused: ' + why, r.status === 400 && !!r.data?.error, r.status + ' ' + r.text.slice(0, 100));
  }
  r = await call('POST', '/api/prompts', { kind: 'video', slug: slugF, main_video_id: pdf.id });
  check('a document cannot be the video of a video page', r.status === 400, r.status);
  r = await call('POST', '/api/prompts', { slug: slugF, title: 'T', prompt: 'P', video_id: pdf.id });
  check('a document cannot be the ad of a prompt page', r.status === 400, r.status);
  r = await make({ slug: slugA });
  check('file page cannot take a used address', r.status === 409, r.status);
  r = await make({});
  const fp = r.data?.file_page;
  check('file page without ad created', r.status === 201 && fp?.file_ids.join() === [sheet.id, pdf.id].join() && fp.published === true, r.status + ' ' + r.text.slice(0, 160));
  r = await call('GET', '/' + slugF, undefined, { auth: false });
  check('its address serves the file page', r.status === 200 && /data-file-page/.test(r.text), r.status);
  r = await call('GET', '/api/prompt?slug=' + slugF, undefined, { auth: false });
  check('without ad: the files at once, in order', r.data?.files?.map((f) => f.url).join() === [sheet.url, pdf.url].join() && !('prompts' in r.data) && r.data.count === 2, r.text.slice(0, 200));
  const dl = await fetch(BASE + sheet.url), got = Buffer.from(await dl.arrayBuffer()), cd = dl.headers.get('content-disposition') || '';
  check('download: same bytes, as a download, under its own name', dl.status === 200 && got.equals(sheetBuf) && /^attachment;/.test(cd) && cd.includes(encodeURIComponent('കണക്ക്.xlsx')) && dl.headers.get('x-content-type-options') === 'nosniff' && /no-cache/.test(dl.headers.get('cache-control')), dl.status + ' ' + cd);
  const part = await fetch(BASE + pdf.url, { headers: { Range: 'bytes=0-7' } });
  check('download can be continued (Range)', part.status === 206 && (await part.text()) === '%PDF-1.7', part.status);
  await call('PATCH', '/api/videos?id=' + pdf.id, { label: 'Class notes 1' });
  r = await call('GET', pdf.url, undefined, { auth: false });
  check('renamed file downloads under the new name', /filename="Class notes 1\.pdf"/.test(r.res.headers.get('content-disposition')), r.res.headers.get('content-disposition'));
  r = await call('POST', '/api/prompt?slug=' + slugF + '&action=download', {}, { auth: false });
  check('download counted', r.status === 200, r.status);
  r = await call('POST', '/api/prompt?slug=' + slugF + '&action=copy', {}, { auth: false });
  check('"copy" is not an action of file pages', r.status === 400, r.status);
  r = await call('PATCH', '/api/prompts?id=' + fp.id, { video_id: video.id, skip_seconds: 2, file_ids: [pdf.id, sheet.id] });
  check('edit: ad added, order changed', r.status === 200 && r.data?.file_page?.file_ids[0] === pdf.id, r.status + ' ' + r.text.slice(0, 120));
  r = await call('GET', '/api/prompt?slug=' + slugF, undefined, { auth: false });
  const tf = r.data?.ticket;
  check('with ad: the files are not given yet', !('files' in r.data) && !r.text.includes(pdf.id) && r.data.count === 2, r.text.slice(0, 200));
  r = await call('POST', '/api/prompt?slug=' + slugF + '&action=unlock', { ticket: tf }, { auth: false });
  check('with ad: too early → 425', r.status === 425, r.status);
  await sleep(1600);
  r = await call('POST', '/api/prompt?slug=' + slugF + '&action=unlock', { ticket: tf }, { auth: false });
  check('with ad: the files after the skip time', r.data?.files?.[0]?.name === 'Class notes 1', r.text.slice(0, 160));
  r = await call('GET', '/api/prompts');
  const row = r.data?.file_pages?.find((p) => p.slug === slugF);
  check('admin list: file pages apart, with statistics', row?.stats.views === 2 && row.stats.downloads === 1 && !r.data.prompts.some((p) => p.slug === slugF) && !r.data.video_pages.some((p) => p.slug === slugF), JSON.stringify(row));
  r = await call('DELETE', '/api/videos?id=' + pdf.id);
  check('a file of a page cannot be deleted', r.status === 409 && r.data.error.includes(slugF), r.status);
  await call('PATCH', '/api/prompts?id=' + fp.id, { published: false });
  r = await call('GET', pdf.url, undefined, { auth: false });
  check('page hidden: its files cannot be downloaded either', r.status === 404, r.status);
  await call('DELETE', '/api/prompts?id=' + fp.id);
  for (const v of [sheet, pdf]) { r = await call('DELETE', '/api/videos?id=' + v.id); check('its file can be deleted now', r.status === 200, r.status); }
}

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
if (small.low) {
  r = await call('GET', small.low, undefined, { auth: false });
  check('its small versions are gone too', r.status === 404, r.status);
}
await call('DELETE', '/api/auth');

console.log(failed ? `\n${failed} FAILED, ${passed} passed` : `\nAll ${passed} checks passed`);
process.exit(failed ? 1 : 0);
