// Production web server for a VPS (also used by `npm run dev`).
//
//   npm start            → production: HOST=127.0.0.1 PORT=3000, behind Nginx (see docs/VPS-DEPLOY.md)
//   npm run dev          → same server with local defaults (port 5188)
//
// What it does, in place of Vercel:
//   • serves ONLY the public files (index.html, the privacy/terms/refund pages, robots.txt, sitemap.xml, assets/, css/, js/) — never source,
//     config, docs, dotfiles or node_modules (allow-list, not block-list)
//   • runs /api/<name> from api/<name>.js
//   • everything else → api/panel.js: the admin panel at /<ADMIN_PATH>/, the 404 page for the rest
//   • applies the security headers from vercel.json (one source of truth)
//   • retries due webhook deliveries every few minutes by itself (no cron needed)
//   • shuts down cleanly on SIGTERM (systemd restart / deploy) and resists slow-connection attacks
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { adminPathProblem, db, config } from '../api/_lib/core.js';
import { r2Config, r2Problem, r2SelfTest } from '../api/_lib/storage.js';
import { razorpayConfig, razorpayProblem } from '../api/_lib/razorpay.js';
import { lmsConfig, lmsProblem } from '../api/_lib/lms.js';
import { canConvert, convertVideos } from '../api/_lib/video-web.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROD = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT) || (PROD ? 3000 : 5188);
const HOST = process.env.HOST || '127.0.0.1';          // keep 127.0.0.1 on a VPS: only Nginx may talk to it
const DISPATCH_MINUTES = Number(process.env.DISPATCH_EVERY_MINUTES ?? 5);
const BODY_TIMEOUT = 30_000;

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2'
};
// Public files only. Anything not listed here is never read from disk by the static handler.
const PUBLIC_FILES = new Set(['index.html', 'privacy.html', 'terms.html', 'refund.html', 'robots.txt', 'sitemap.xml', 'favicon.ico']);
const PUBLIC_DIRS = ['assets', 'css', 'js'];

/* ---------- Start-up checks: refuse to run production with a broken or unsafe config ---------- */
function checkConfig() {
  const errors = [], warnings = [];
  if (!process.env.MONGODB_URI) errors.push('MONGODB_URI is not set');
  if ((process.env.SESSION_SECRET || '').length < 32) errors.push('SESSION_SECRET must be 32+ random characters');
  const ap = adminPathProblem(process.env.ADMIN_PATH);
  if (ap) warnings.push('Admin panel is OFF: ' + ap);
  // A Linux server started without NODE_ENV=production runs in development mode: wrong port for Nginx (5188, not 3000)
  // and the secret admin address is printed to the screen.
  if (!PROD && process.platform === 'linux' && !process.env.ALLOW_DEV_ON_LINUX) {
    warnings.push('NODE_ENV is not "production". On the VPS add NODE_ENV=production and PORT=3000 to the settings file (see docs/VPS-DEPLOY.md). Running `npm run dev` on a laptop with Linux? Set ALLOW_DEV_ON_LINUX=1 to hide this.');
  }
  if (typeof process.getuid === 'function' && process.getuid() === 0) warnings.push('Running as root. Use the aiaccounting user and systemd (docs/VPS-DEPLOY.md, step 6) so a bug in the app cannot take over the server.');
  if (PROD) {
    if (process.env.ALLOW_PRIVATE_WEBHOOKS) warnings.push('ALLOW_PRIVATE_WEBHOOKS is ignored in production');
    if (process.env.TRUST_PROXY !== '1') warnings.push('TRUST_PROXY is not 1: behind Nginx every visitor will look like 127.0.0.1 (shared rate limits)');
    if (HOST !== '127.0.0.1' && HOST !== '::1') warnings.push(`HOST=${HOST}: the app is reachable without Nginx — use 127.0.0.1`);
    if (process.env.TEST_ADMIN_PASSWORD) warnings.push('TEST_ADMIN_* should not be set on the server');
    if (process.env.REQUIRE_2FA !== '1') warnings.push('REQUIRE_2FA is off — turn it on once every admin has run: npm run admin -- 2fa <email>');
  }
  return { errors, warnings };
}

/* ---------- Headers from vercel.json ---------- */
const vercel = JSON.parse(await fs.readFile(path.join(ROOT, 'vercel.json'), 'utf8'));
const headerRules = (vercel.headers || []).map((r) => ({ re: new RegExp('^' + r.source + '$'), headers: r.headers }));
const applyHeaders = (res, p) => headerRules.forEach((r) => { if (r.re.test(p)) r.headers.forEach((h) => res.setHeader(h.key, h.value)); });

/* ---------- Static files (cached in memory in production) ---------- */
const cache = new Map();
async function readPublic(rel) {
  if (PROD && cache.has(rel)) return cache.get(rel);
  const file = path.join(ROOT, rel);
  const stat = await fs.stat(file);
  if (!stat.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
  const entry = { body: await fs.readFile(file), mtime: stat.mtime.toUTCString(), etag: `"${stat.size.toString(36)}-${stat.mtimeMs.toString(36)}"` };
  if (PROD) cache.set(rel, entry);
  return entry;
}
function publicPath(pathname) {
  let rel = pathname.replace(/^\/+/, '');
  if (rel === '') rel = 'index.html';
  if (rel.includes('\0') || rel.split('/').some((s) => s === '..' || s.startsWith('.'))) return null;
  const norm = path.posix.normalize(rel);
  if (PUBLIC_FILES.has(norm)) return norm;
  const top = norm.split('/')[0];
  return PUBLIC_DIRS.includes(top) && norm.includes('/') ? norm : null;
}

const apiModule = (name) => import(pathToFileURL(path.join(ROOT, 'api', name + '.js')).href);
const panel = async (req, res) => (await apiModule('panel')).default(req, res);

/* ---------- Request handler ---------- */
const server = http.createServer(async (req, res) => {
  const started = Date.now();
  let url, pathname;
  try {
    url = new URL(req.url, 'http://localhost');
    pathname = decodeURIComponent(url.pathname);
  } catch (e) {
    res.statusCode = 400; return res.end('Bad request');
  }
  // Everything except an upload to the library must arrive within 30 seconds (slow-connection protection)
  if (!(req.method === 'POST' && /^\/api\/videos\/?$/.test(pathname))) {
    const slow = setTimeout(() => { if (!req.complete) req.destroy(); }, BODY_TIMEOUT);
    slow.unref();
    res.on('close', () => clearTimeout(slow));
  }
  applyHeaders(res, pathname);
  res.on('finish', () => {
    if (!pathname.startsWith('/api/') && res.statusCode < 400) return;
    const ms = String(Date.now() - started).padStart(4);
    if (PROD) console.log(`${res.statusCode} ${ms}ms ${req.method} ${pathname}`);   // journald adds the time; no query strings (may hold personal data)
    else {
      const color = res.statusCode >= 500 ? 31 : res.statusCode >= 400 ? 33 : 32;
      console.log(`${new Date().toLocaleTimeString()}  \x1b[${color}m${res.statusCode}\x1b[0m ${ms}ms  ${req.method.padEnd(6)} ${pathname}${url.search}`);
    }
  });

  try {
    // Health check for monitoring / deploy script (no database, no details)
    if (pathname === '/healthz') { res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Type', 'text/plain'); return res.end('ok'); }

    // API functions
    const api = pathname.match(/^\/api\/([a-z0-9-]+)\/?$/i);
    if (api) {
      let mod;
      try { mod = await apiModule(api[1]); }
      catch (e) { if (e.code === 'ERR_MODULE_NOT_FOUND') { res.statusCode = 404; return res.end('Not found'); } throw e; }
      return await mod.default(req, res);
    }

    // Uploaded ad videos
    if (pathname.startsWith('/media/')) return await (await apiModule('media')).default(req, res);

    // Public files
    const rel = publicPath(pathname);
    if (!rel || (req.method !== 'GET' && req.method !== 'HEAD')) return await panel(req, res);
    let f;
    try { f = await readPublic(rel); } catch (e) { return await panel(req, res); }
    res.setHeader('Content-Type', TYPES[path.extname(rel).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Last-Modified', f.mtime);
    res.setHeader('ETag', f.etag);
    if (!res.hasHeader('Cache-Control')) res.setHeader('Cache-Control', rel.endsWith('.html') ? 'no-cache' : 'public, max-age=86400');
    if (req.headers['if-none-match'] === f.etag) { res.statusCode = 304; return res.end(); }
    res.setHeader('Content-Length', f.body.length);
    res.end(req.method === 'HEAD' ? undefined : f.body);
  } catch (e) {
    console.error('[server]', e);
    if (!res.headersSent) { res.statusCode = 500; res.setHeader('Content-Type', 'text/plain'); }
    res.end('Server error');
  }
});

// Slow-connection (slowloris) protection and sane limits
server.headersTimeout = 15_000;
server.requestTimeout = 60 * 60_000;   // a 300 MB video needs many minutes on a slow line; every other request gets BODY_TIMEOUT (below)
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 100;

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use — another server is probably running. Stop it or set PORT.`);
  else console.error(e);
  process.exit(1);
});

/* ---------- Webhook retries (replaces Vercel Cron) ---------- */
let dispatchTimer = null, dispatching = false;
async function dispatchDue() {
  if (dispatching) return;
  dispatching = true;
  convertVideos();   // not awaited: takes minutes
  try {
    const { deliverDue } = await import('../api/_lib/events.js');
    const r = await deliverDue({ limit: 100, deadlineMs: 50_000 });
    if (r && r.processed) console.log('[dispatch]', JSON.stringify(r));
    const { checkPendingLinks } = await import('../api/_lib/link.js');
    await checkPendingLinks({ minAgeMs: 60_000, limit: 20 });
    // Orders whose payment we haven't heard about yet
    const { reconcilePayments } = await import('../api/_lib/payments.js');
    const p = await reconcilePayments();
    if (p.checked) console.log('[payments] checked', JSON.stringify(p));
    // Course access the LMS hasn't confirmed yet
    const { deliverLms } = await import('../api/_lib/lms.js');
    const l = await deliverLms();
    if (l.processed) console.log('[lms]', JSON.stringify(l));
  } catch (e) {
    console.error('[dispatch] failed:', e.message);
  } finally { dispatching = false; }
}

/** Plain-language next steps for the usual MongoDB start-up errors (never prints the password). */
function dbHint(e) {
  const msg = String(e && e.message || '');
  let uri; try { uri = new URL(process.env.MONGODB_URI.replace(/^mongodb(\+srv)?:/, 'http:')); } catch { return ''; }
  const user = decodeURIComponent(uri.username || '');
  const dbInPath = uri.pathname.replace(/^\//, '');
  const authSource = uri.searchParams.get('authSource') || dbInPath || 'admin';
  if (/auth/i.test(msg)) {
    return `
  MongoDB checked the user "${user || '(none)'}" in the "${authSource}" database and refused the password. Check:
   1. authSource is the database where that user was created. docs/VPS-DEPLOY.md creates aiaccounting_app
      inside "aiaccounting", so the address must end in /aiaccounting?authSource=aiaccounting${authSource !== 'aiaccounting' && user === 'aiaccounting_app' ? '   ← yours says "' + authSource + '"' : ''}
   2. The password is exactly the one given to db.createUser. Letters and digits only is safest; otherwise
      @ : / ? # [ ] % must be written URL-encoded (e.g. @ → %40).
   3. Test the address on its own:  mongosh "<MONGODB_URI>" --quiet --eval 'db.runCommand({ping:1}).ok'   (prints 1)`;
  }
  if (/ECONNREFUSED|Server selection timed out/i.test(msg)) {
    return '\n  MongoDB is not reachable. On the VPS: sudo systemctl status mongod   (start it with: sudo systemctl enable --now mongod)';
  }
  return '';
}

/* ---------- Start / stop ---------- */
const { errors, warnings } = checkConfig();
if (errors.length) {
  console.error('Cannot start:\n  - ' + errors.join('\n  - ') + `\nFix ${PROD ? 'the environment file (/etc/aiaccounting/aiaccounting.env)' : '.env'} and start again.`);
  process.exit(1);
}

server.listen(PORT, HOST, () => {
  const ap = (process.env.ADMIN_PATH || '').trim().replace(/^\/+|\/+$/g, '');
  console.log(`${PROD ? 'Production' : 'Dev'} server listening on http://${HOST}:${PORT}`);
  if (!PROD && !adminPathProblem(ap)) console.log(`Admin panel: http://localhost:${PORT}/${ap}/`);
  else if (PROD && !adminPathProblem(ap)) console.log('Admin panel: on (at /<ADMIN_PATH>/)');   // never print the secret path into server logs
  warnings.forEach((w) => console.warn('Warning: ' + w));
  console.log(`Database: ${process.env.MONGODB_URI.replace(/\/\/[^@]*@/, '//***@')} / ${config().dbName || process.env.MONGODB_DB || 'aiaccounting'}`);
  // Connect early so a wrong MONGODB_URI shows up at start, not on the first visitor
  db().then(() => console.log('Database connected.')).catch((e) => console.error('Database connection FAILED: ' + e.message + dbHint(e)));
  // Ad media storage: check R2 once at start (writes, reads back and deletes a tiny test file)
  if (r2Problem()) console.warn('Warning: ' + r2Problem());
  else if (r2Config().enabled) {
    r2SelfTest().then(() => console.log(`Ad media storage: Cloudflare R2 (bucket "${r2Config().bucket}") — connected.`))
      .catch((e) => console.error('Ad media storage: Cloudflare R2 check FAILED — ' + e.message));
  } else console.warn('Warning: Cloudflare R2 is not set up (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET): ad uploads are refused until it is.');
  // Small versions of the videos for slow phones (docs/VIDEO-SPEED.md)
  canConvert().then((ok) => {
    if (ok) { console.log('Video versions for slow phones: on (ffmpeg).'); setTimeout(convertVideos, 5000).unref(); }
    else console.warn('Warning: ffmpeg is not installed, so visitors get the original (big) videos. On the server: sudo apt install ffmpeg');
  });
  // Online payment (docs/RAZORPAY.md)
  const pay = razorpayConfig();
  if (razorpayProblem()) console.warn('Warning: ' + razorpayProblem());
  else if (pay.enabled) {
    console.log(`Online payment: Razorpay on, ${pay.mode.toUpperCase()} mode${pay.mode === 'test' ? ' (no real money)' : ''}.`);
    if (!pay.webhookSecret) console.warn('Warning: RAZORPAY_WEBHOOK_SECRET is not set: payments are still found by our own check, but minutes later, and refunds are not noticed.');
  } else console.log('Online payment: off (no Razorpay keys). The form works as "we will call you".');
  // Course access in the LMS (docs/LMS-CONNECTION.md)
  if (lmsProblem()) console.warn('Warning: ' + lmsProblem());
  else console.log(lmsConfig().enabled ? `LMS: on, students get course "${lmsConfig().course}" at ${lmsConfig().site}` : 'LMS: not connected. Give students their course login yourself.');
  if (DISPATCH_MINUTES > 0) {
    dispatchTimer = setInterval(dispatchDue, DISPATCH_MINUTES * 60_000);
    dispatchTimer.unref();
    setTimeout(dispatchDue, 15_000).unref();
  }
  if (!PROD) console.log('Requests are logged below. Stop with Ctrl+C.\n');
});

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: finishing open requests…`);
  clearInterval(dispatchTimer);
  server.close(async () => {
    try { const { closeDb } = await import('../api/_lib/core.js'); if (closeDb) await closeDb(); } catch (e) { /* ignore */ }
    process.exit(0);
  });
  server.closeIdleConnections?.();
  setTimeout(() => process.exit(0), 10_000).unref();   // don't hang a deploy forever
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => console.error('[server] unhandled rejection:', e));
