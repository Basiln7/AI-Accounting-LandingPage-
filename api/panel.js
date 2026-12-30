// /api/panel — serves the admin panel at its secret address, and the 404 page for everything else.
//
// vercel.json sends every request that matches no real file here (?p=<path>). The panel's files live in
// api/_admin/, which is never served as static files, so there is no /admin page for scanners to find:
//   /<ADMIN_PATH>/            → admin panel (index.html, admin.js, admin.css)
//   /admin, /wp-admin, …       → the same 404 as any other missing page
// ADMIN_PATH is an environment variable (Vercel → Settings), never in the code: the repository is public.
// This hides the panel from bots; the real protection is still the password, two-step login and rate limits.
import fs from 'node:fs/promises';
import path from 'node:path';
import { adminPath } from './_lib/core.js';
import { SLUG_RE, isVideoPage, isFilePage, publishedPrompt } from './_lib/prompts.js';

const DIR = path.join(process.cwd(), 'api', '_admin');
const PROMPT_PAGE = path.join(process.cwd(), 'api', '_prompt', 'index.html');
const VIDEO_PAGE = path.join(process.cwd(), 'api', '_prompt', 'video.html');
const FILE_PAGE = path.join(process.cwd(), 'api', '_prompt', 'files.html');
const FILES = { '': 'index.html', 'index.html': 'index.html', 'admin.js': 'admin.js', 'admin.css': 'admin.css' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

const NOT_FOUND = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" /><title>Page not found — The Ai Accounting</title></head>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0B2BD6;color:#fff;font-family:system-ui,sans-serif;text-align:center;padding:24px">
<main><p style="font-size:64px;font-weight:900;margin:0;color:#FFD21F">404</p><h1 style="margin:8px 0 16px">This page doesn't exist.</h1>
<a href="/" style="display:inline-block;background:#FFD21F;color:#0B0B0B;padding:12px 22px;border-radius:999px;font-weight:800;text-decoration:none">Go to the course page</a></main></body></html>`;

function notFound(res) {
  res.statusCode = 404;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(NOT_FOUND);
}

/** /<slug> → a published prompt page or video page (see api/prompt.js); anything else → 404. */
async function promptPage(req, res, p, url) {
  const asked = p.replace(/\/$/, '');
  const slug = asked.toLowerCase();            // /Prompt1 (typed from an ad) → /prompt1
  if (!SLUG_RE.test(slug)) return notFound(res);
  let page = null;
  try { page = await publishedPrompt(slug); } catch (e) { console.error('[panel] prompt lookup failed:', e.message); }
  if (!page) return notFound(res);
  if (p.endsWith('/') || asked !== slug) {
    // Keep the ad's UTM tags when tidying the address
    const q = new URLSearchParams(url.search); q.delete('p');
    const qs = q.toString();
    res.statusCode = 308; res.setHeader('Location', '/' + slug + (qs ? '?' + qs : '')); return res.end();
  }
  let body;
  try { body = await fs.readFile(isVideoPage(page) ? VIDEO_PAGE : isFilePage(page) ? FILE_PAGE : PROMPT_PAGE); } catch (e) { console.error('[panel] prompt page template missing'); return notFound(res); }
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.end(req.method === 'HEAD' ? undefined : body);
}

export default async function panel(req, res) {
  const url = new URL(req.url, 'http://x');
  // Vercel passes the original path as ?p=…; the local dev server calls this with the path itself.
  const p = (url.searchParams.get('p') ?? url.pathname).replace(/^\/+/, '');
  const secret = adminPath();
  if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res);
  if (!secret || (p !== secret && !p.startsWith(secret + '/'))) return promptPage(req, res, p, url);
  if (p === secret) { res.statusCode = 308; res.setHeader('Location', '/' + secret + '/'); return res.end(); }
  if (!p.startsWith(secret + '/')) return notFound(res);

  const key = p.slice(secret.length + 1);
  const file = Object.hasOwn(FILES, key) ? FILES[key] : null;
  if (!file) return notFound(res);
  let body;
  try { body = await fs.readFile(path.join(DIR, file)); } catch (e) { console.error('[panel] missing file', file, e.code); return notFound(res); }
  res.statusCode = 200;
  res.setHeader('Content-Type', TYPES[path.extname(file)]);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  // Don't leak the secret address to other sites in the Referer header
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.end(req.method === 'HEAD' ? undefined : body);
}
