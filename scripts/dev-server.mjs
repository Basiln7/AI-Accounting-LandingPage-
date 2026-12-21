// Local stand-in for Vercel: serves the static site and runs /api/*.js
// with the same headers as vercel.json. Usage: npm run dev
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { adminPathProblem } from '../api/_lib/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 5188;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.webmanifest': 'application/manifest+json'
};

const vercel = JSON.parse(await fs.readFile(path.join(ROOT, 'vercel.json'), 'utf8'));
const headerRules = (vercel.headers || []).map((r) => ({ re: new RegExp('^' + r.source + '$'), headers: r.headers }));
const applyHeaders = (res, url) => headerRules.forEach((r) => { if (r.re.test(url)) r.headers.forEach((h) => res.setHeader(h.key, h.value)); });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);
  applyHeaders(res, pathname);

  // One line per request: API calls always, static files only when they fail
  const started = Date.now();
  res.on('finish', () => {
    if (!pathname.startsWith('/api/') && res.statusCode < 400) return;
    const ms = String(Date.now() - started).padStart(4);
    const color = res.statusCode >= 500 ? 31 : res.statusCode >= 400 ? 33 : 32;
    console.log(`${new Date().toLocaleTimeString()}  \x1b[${color}m${res.statusCode}\x1b[0m ${ms}ms  ${req.method.padEnd(6)} ${pathname}${url.search}`);
  });

  // API functions
  const api = pathname.match(/^\/api\/([a-z0-9-]+)\/?$/i);
  if (api) {
    try {
      const mod = await import(pathToFileURL(path.join(ROOT, 'api', api[1] + '.js')).href);
      return await mod.default(req, res);
    } catch (e) {
      if (e.code === 'ERR_MODULE_NOT_FOUND') { res.statusCode = 404; return res.end('Not found'); }
      console.error(e); res.statusCode = 500; return res.end('Server error');
    }
  }

  // Anything that isn't a public file goes to api/panel.js, like the rewrite in vercel.json:
  // the admin panel at /<ADMIN_PATH>/, and the 404 page for everything else (including /admin).
  const panel = async () => (await import(pathToFileURL(path.join(ROOT, 'api', 'panel.js')).href)).default(req, res);

  // Static files (never serve dotfiles, api source, scripts, node_modules or project files)
  let file = path.normalize(path.join(ROOT, pathname));
  const rel = path.relative(ROOT, file);
  if (rel.startsWith('..') || /(^|[\\/])(\.|node_modules|api|scripts|docs)/.test(rel) ||
      /^(package(-lock)?\.json|vercel\.json|README\.md|plan\.md)$/i.test(rel)) return panel();
  try {
    let stat = await fs.stat(file);
    if (stat.isDirectory()) {
      if (!pathname.endsWith('/')) { res.statusCode = 308; res.setHeader('Location', pathname + '/' + url.search); return res.end(); }
      file = path.join(file, 'index.html');
      stat = await fs.stat(file);
    }
    res.setHeader('Content-Type', TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream');
    res.end(await fs.readFile(file));
  } catch (e) {
    return panel();
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use — another dev server is probably running. Stop it (Ctrl+C in its terminal) or run with PORT=5189.`);
  else console.error(e);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  const ap = (process.env.ADMIN_PATH || '').trim().replace(/^\/+|\/+$/g, '');
  const problem = adminPathProblem(ap);
  console.log(`Dev server: http://localhost:${PORT}`);
  console.log(problem ? `Admin panel is OFF: ${problem}.\n  Fix it in .env.local, then restart npm run dev.` : `Admin panel: http://localhost:${PORT}/${ap}/`);
  if (!process.env.MONGODB_URI) console.warn('MONGODB_URI is not set — copy .env.example to .env.local first.');
  else console.log(`Database: ${process.env.MONGODB_URI.replace(/\/\/[^@]*@/, '//***@')} / ${process.env.MONGODB_DB || 'aiaccounting'}`);
  console.log('Requests are logged below. Stop with Ctrl+C.\n');
});
