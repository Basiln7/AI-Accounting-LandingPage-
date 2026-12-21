// Shared code for prompt pages (/<slug>) and their ad videos. See plan.md → "Feature: Prompt pages".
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
export const MAX_PROMPT = 20000;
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
  if (!partial || has('prompt')) {
    out.prompt = text(body.prompt, MAX_PROMPT + 1).replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '');
    if (!out.prompt) throw new HttpError(400, 'Paste the prompt text.');
    if (out.prompt.length > MAX_PROMPT) throw new HttpError(400, `The prompt is too long (max ${MAX_PROMPT.toLocaleString('en')} characters).`);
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

/* ---------------- Videos ---------------- */
export const VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/webm': 'webm' };
export const EXT_TYPES = { mp4: 'video/mp4', webm: 'video/webm' };
export const maxVideoBytes = () => Math.max(1, Number(process.env.MAX_VIDEO_MB) || 200) * 1024 * 1024;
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

/* ---------------- Collections ---------------- */
let indexes = null;
export async function promptsDb() {
  const d = await db();
  if (!indexes) {
    indexes = Promise.all([
      d.collection('prompts').createIndex({ slug: 1 }, { unique: true }),
      d.collection('prompts').createIndex({ video_id: 1 })
    ]).catch((e) => { indexes = null; throw e; });
  }
  await indexes;
  return d;
}

/** Published prompt page by address, cached for 20 s so 404 probes don't hit the database every time. */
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
