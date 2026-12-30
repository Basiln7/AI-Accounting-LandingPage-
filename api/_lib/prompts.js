// Shared code for prompt pages and video pages (/<slug>) and their ad videos. See plan.md → "Feature: Prompt pages".
import crypto from 'node:crypto';
import path from 'node:path';
import { db, config, adminPath, HttpError, ObjectId } from './core.js';

/* ---------------- Page addresses ---------------- */
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])$/;
// Addresses the site already uses, or that look like system pages: never allowed as a prompt page.
const RESERVED = new Set([
  'api', 'assets', 'css', 'js', 'media', 'uploads', 'docs', 'scripts', 'deploy', 'node-modules',
  'admin', 'administrator', 'wp-admin', 'wp-login', 'login', 'logout', 'signin', 'dashboard', 'panel', 'console',
  'healthz', 'health', 'status', 'robots', 'sitemap', 'favicon', 'index', 'home', 'privacy', 'terms', 'refund', 'not-found', '404'
]);
export function slugProblem(slug) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) return 'Page address: 2–60 lowercase letters, digits or "-" (not at the start or end), e.g. prompt1 or gst-prompt.';
  if (RESERVED.has(slug)) return `"${slug}" is reserved by the website. Choose another address.`;
  const ap = adminPath();
  if (ap && slug === ap.toLowerCase()) return 'That address is used by the admin panel.';
  return '';
}

/* ---------------- Validation ---------------- */
export const MAX_PROMPT = 20000;          // characters in one prompt
export const MAX_ITEMS = 25;              // prompts on one page
export const MAX_TOTAL = 125000;          // characters in all prompts of a page together
export const MAX_SKIP = 60;
const text = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').slice(0, max);

/** Whitelists and checks a prompt page from the admin form. partial = PATCH (only fields that were sent). */
export function cleanPrompt(body, { partial = false } = {}) {
  const out = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  for (const k of ['slug', 'title', 'description', 'prompt', 'video_id', 'copy_position']) {
    if (has(k) && body[k] !== null && typeof body[k] === 'object') throw new HttpError(400, 'Invalid form data.');
  }
  if (!partial || has('slug')) {
    const slug = String(body.slug || '').trim().toLowerCase();
    const p = slugProblem(slug);
    if (p) throw new HttpError(400, p);
    out.slug = slug;
  }
  if (!partial || has('title')) {
    out.title = text(body.title, 140).trim();
    if (!out.title) throw new HttpError(400, 'Give the page a title.');
  }
  if (!partial || has('description')) out.description = text(body.description, 400).trim();
  // Prompts, shown on the page in this order (1, 2, 3 …). Older forms sent a single "prompt".
  if (!partial || has('prompts') || has('prompt')) {
    const raw = has('prompts') ? body.prompts : [{ description: '', prompt: body.prompt }];
    if (!Array.isArray(raw)) throw new HttpError(400, 'Invalid form data.');
    if (raw.length > MAX_ITEMS) throw new HttpError(400, `A page can have at most ${MAX_ITEMS} prompts.`);
    out.items = raw.map((it, i) => {
      if (!it || typeof it !== 'object' || Array.isArray(it) || (it.prompt != null && typeof it.prompt !== 'string') || (it.description != null && typeof it.description !== 'string')) throw new HttpError(400, 'Invalid form data.');
      const prompt = text(it.prompt, MAX_PROMPT + 1).replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '');
      if (!prompt) throw new HttpError(400, raw.length > 1 ? `Prompt ${i + 1} is empty. Paste its text or remove it.` : 'Paste the prompt text.');
      if (prompt.length > MAX_PROMPT) throw new HttpError(400, `Prompt ${i + 1} is too long (max ${MAX_PROMPT.toLocaleString('en')} characters).`);
      return { description: text(it.description, 300).replace(/\s+/g, ' ').trim(), prompt };
    });
    if (!out.items.length) throw new HttpError(400, 'Paste the prompt text.');
    if (out.items.reduce((n, it) => n + it.prompt.length, 0) > MAX_TOTAL) throw new HttpError(400, `All prompts together are too long (max ${MAX_TOTAL.toLocaleString('en')} characters).`);
  }
  if (!partial || has('video_id')) {
    const v = body.video_id;
    if (v === '' || v == null) out.video_id = null;
    else if (typeof v === 'string' && ObjectId.isValid(v) && String(new ObjectId(v)) === v) out.video_id = new ObjectId(v);
    else throw new HttpError(400, 'Invalid video.');
  }
  if (!partial || has('skip_seconds')) {
    const n = body.skip_seconds === '' || body.skip_seconds == null ? 5 : Number(body.skip_seconds);
    if (!Number.isInteger(n) || n < 0 || n > MAX_SKIP) throw new HttpError(400, `Skip time must be a whole number of seconds from 0 to ${MAX_SKIP}.`);
    out.skip_seconds = n;
  }
  if (!partial || has('copy_position')) {
    const c = body.copy_position || 'top';
    if (c !== 'top' && c !== 'bottom') throw new HttpError(400, 'Copy box position must be top or bottom.');
    out.copy_position = c;
  }
  if (!partial || has('published')) {
    if (has('published') && typeof body.published !== 'boolean') throw new HttpError(400, 'Invalid form data.');
    out.published = has('published') ? body.published : true;
  }
  return out;
}

/* Video pages (/<slug>): one video, with or without an ad before it. They live in the "prompts" collection with
   kind "video", so an address can never belong to both a prompt page and a video page. */
export const isVideoPage = (p) => p.kind === 'video';
/** Same as cleanPrompt, for a video page. main_video_id = the video of the page, video_id = the ad before it ('' = no ad). */
export function cleanVideoPage(body, { partial = false } = {}) {
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  const shared = {};
  for (const k of ['slug', 'video_id', 'skip_seconds', 'published']) if (has(k)) shared[k] = body[k];
  if (!partial) for (const [k, v] of [['slug', ''], ['video_id', ''], ['skip_seconds', 5], ['published', true]]) if (!has(k)) shared[k] = v;
  const out = cleanPrompt(shared, { partial: true });
  if (!partial || has('title')) {
    if (body.title != null && typeof body.title !== 'string') throw new HttpError(400, 'Invalid form data.');
    out.title = text(body.title, 140).trim();   // optional: without it the page shows only the video
  }
  if (!partial || has('main_video_id')) {
    const v = body.main_video_id;
    if (v === '' || v == null) throw new HttpError(400, 'Choose or upload the video for this page.');
    if (typeof v !== 'string' || !ObjectId.isValid(v) || String(new ObjectId(v)) !== v) throw new HttpError(400, 'Invalid video.');
    out.main_video_id = new ObjectId(v);
  }
  return out;
}

/* File pages (/<slug>): Excel sheets, PDFs … to download, with or without an ad before them. kind "files". */
export const isFilePage = (p) => p.kind === 'files';
export const MAX_FILES = 10;
export function cleanFilePage(body, { partial = false } = {}) {
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  const shared = {};
  for (const k of ['slug', 'title', 'description', 'video_id', 'skip_seconds', 'published']) if (has(k)) shared[k] = body[k];
  if (!partial) for (const [k, v] of [['slug', ''], ['title', ''], ['description', ''], ['video_id', ''], ['skip_seconds', 5], ['published', true]]) if (!has(k)) shared[k] = v;
  const out = cleanPrompt(shared, { partial: true });
  if (!partial || has('file_ids')) {
    const ids = body.file_ids;
    if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, 'Upload or choose at least one file for this page.');
    if (ids.length > MAX_FILES) throw new HttpError(400, `A page can have at most ${MAX_FILES} files.`);
    if (ids.some((v) => typeof v !== 'string' || !/^[a-f0-9]{24}$/.test(v)) || new Set(ids).size !== ids.length) throw new HttpError(400, 'Invalid file.');
    out.file_ids = ids.map((v) => new ObjectId(v));
  }
  return out;
}

/** The prompts of a page, in order. Pages saved before multiple prompts existed have one "prompt". */
export const promptItems = (p) => (Array.isArray(p.items) && p.items.length ? p.items : [{ description: '', prompt: p.prompt || '' }])
  .map((it) => ({ description: it.description || '', prompt: it.prompt }));

/* ---------------- Unlock tickets: the server decides when the skip time is over ---------------- */
const ticketKey = () => {
  const { secret } = config();
  if (secret.length < 32) throw new HttpError(500, 'Server is not configured (SESSION_SECRET).');
  return crypto.createHmac('sha256', secret).update('prompt-ticket-v1').digest();
};
const TICKET_MAX_AGE = 2 * 3600e3;
export function issueTicket(slug, now = Date.now()) {
  const body = `${slug}.${now}`;
  return body + '.' + crypto.createHmac('sha256', ticketKey()).update(body).digest('base64url');
}
/** Returns how many ms the visitor must still wait (0 = may unlock). Throws on a forged or expired ticket. */
export function ticketWait(ticket, slug, skipSeconds, now = Date.now()) {
  const parts = String(ticket || '').split('.');
  if (parts.length !== 3 || parts[0] !== slug || !/^\d{13}$/.test(parts[1])) throw new HttpError(400, 'Invalid ticket. Reload the page.');
  const expected = Buffer.from(crypto.createHmac('sha256', ticketKey()).update(parts[0] + '.' + parts[1]).digest('base64url'));
  const given = Buffer.from(parts[2]);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) throw new HttpError(400, 'Invalid ticket. Reload the page.');
  const age = now - Number(parts[1]);
  if (age < -5000 || age > TICKET_MAX_AGE) throw new HttpError(410, 'This page has been open too long. Reload it.');
  return Math.max(0, skipSeconds * 1000 - 750 - age);   // 0.75 s grace for network delay
}

/* ---------------- Ads: videos and images (stored in the "videos" collection, kind = video | image) ---------------- */
export const VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/webm': 'webm' };
// No SVG: it can carry scripts. These four are plain pictures every phone shows.
export const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
// Files to download (file pages). They are always sent as a download, never opened inside this website.
export const DOC_TYPES = {
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsm: 'application/vnd.ms-excel.sheet.macroenabled.12', xls: 'application/vnd.ms-excel', csv: 'text/csv',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', doc: 'application/msword',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ppt: 'application/vnd.ms-powerpoint',
  txt: 'text/plain', zip: 'application/zip'
};
export const EXT_TYPES = { ...DOC_TYPES, mp4: 'video/mp4', webm: 'video/webm', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
export const mediaKind = (mime) => (String(mime).startsWith('image/') ? 'image' : String(mime).startsWith('video/') ? 'video' : 'file');
export const maxVideoBytes = () => Math.max(1, Number(process.env.MAX_VIDEO_MB) || 300) * 1024 * 1024;
export const maxImageBytes = () => Math.max(1, Number(process.env.MAX_IMAGE_MB) || 15) * 1024 * 1024;
export const maxFileBytes = () => Math.max(1, Number(process.env.MAX_FILE_MB) || 50) * 1024 * 1024;
export const uploadDir = () => path.resolve(process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'));
export const videoFile = (v) => path.join(uploadDir(), `${String(v._id)}.${v.ext}`);
export const videoUrl = (v) => `/media/${String(v._id)}.${v.ext}`;

/** Checks the file really is MP4 or WebM from its first bytes (never trust the name or the browser's type). */
export function sniffVideo(head) {
  if (head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp') {
    const brand = head.toString('latin1', 8, 12);
    if (brand === 'qt  ') return { error: 'This is a QuickTime (.mov) file. Export or convert it to MP4 (H.264) first, so it plays on every phone.' };
    return { type: 'video/mp4', ext: 'mp4' };
  }
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return { type: 'video/webm', ext: 'webm' };
  return { error: 'Only MP4 or WebM videos can be uploaded.' };
}

/** Same for pictures: JPEG, PNG, WebP or GIF, recognised from their first bytes. */
export function sniffImage(head) {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { type: 'image/jpeg', ext: 'jpg' };
  if (head.length >= 8 && head.toString('hex', 0, 8) === '89504e470d0a1a0a') return { type: 'image/png', ext: 'png' };
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return { type: 'image/webp', ext: 'webp' };
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.toString('latin1', 0, 6))) return { type: 'image/gif', ext: 'gif' };
  return { error: 'Only JPG, PNG, WebP or GIF images can be uploaded.' };
}

/** Same for documents. ext = from the file's name; tail = its last bytes (a zip lists its contents there). */
export function sniffDoc(head, tail, ext) {
  const zip = head.toString('latin1', 0, 4) === 'PK\x03\x04';
  const old = head.toString('hex', 0, 8) === 'd0cf11e0a1b11ae1';   // Office 97-2003, and any Office file with a password
  const inside = (dir) => tail.includes(Buffer.from(dir));
  const utf16 = head.length > 1 && ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff));
  const ok = {
    pdf: () => head.includes(Buffer.from('%PDF-')),
    xlsx: () => old || (zip && inside('xl/')), xlsm: () => old || (zip && inside('xl/')), docx: () => old || (zip && inside('word/')), pptx: () => old || (zip && inside('ppt/')),
    xls: () => old, doc: () => old, ppt: () => old,
    zip: () => zip,
    csv: () => utf16 || !head.includes(0), txt: () => utf16 || !head.includes(0)
  }[ext];
  if (ok && ok()) return { type: DOC_TYPES[ext], ext };
  return { error: `This is not a real .${ext} file: its name and its content don't match. Open it on your computer, use "Save as" to save it again, and upload that.` };
}

/* ---------------- Collections ---------------- */
let indexes = null;
export async function promptsDb() {
  const d = await db();
  if (!indexes) {
    indexes = Promise.all([
      d.collection('prompts').createIndex({ slug: 1 }, { unique: true }),
      d.collection('prompts').createIndex({ video_id: 1 }),
      d.collection('prompts').createIndex({ main_video_id: 1 }),
      d.collection('prompts').createIndex({ file_ids: 1 })
    ]).catch((e) => { indexes = null; throw e; });
  }
  await indexes;
  return d;
}

/** Pages that use a library file, as their ad or as their video. */
export const usesFile = (id) => ({ $or: [{ video_id: id }, { main_video_id: id }, { file_ids: id }] });

/** Published prompt or video page by address, cached for 20 s so 404 probes don't hit the database every time. */
const pageCache = new Map();
export async function publishedPrompt(slug, { fresh = false } = {}) {
  const hit = pageCache.get(slug);
  if (!fresh && hit && Date.now() - hit.at < 20000) return hit.doc;
  const doc = await (await promptsDb()).collection('prompts').findOne({ slug, published: true });
  if (pageCache.size > 500) pageCache.clear();
  pageCache.set(slug, { doc, at: Date.now() });
  return doc;
}
export const forgetPrompt = (slug) => { if (slug) pageCache.delete(slug); else pageCache.clear(); };
