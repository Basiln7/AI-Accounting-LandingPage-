// Small versions of every uploaded video, so it starts quickly on slow phones (docs/VIDEO-SPEED.md).
//
// An uploaded video can be 300 MB; a 1 Mbps phone cannot play that. After each upload the server makes, with ffmpeg:
//   low     480p,  about 0.3 Mbps   plays without stopping on a 1 Mbps line
//   high    720p,  at most 1 Mbps   for Wi-Fi, 4G and 5G
//   poster  one picture, about 25 KB, shown while the video starts
// They are stored next to the original (R2 or UPLOAD_DIR) and served at /media/<id>-low.mp4, -high.mp4, -poster.jpg.
// Which one a visitor gets is decided in the browser (js/video-net.js). The original is kept, never changed.
//
// One video at a time, at low CPU priority. The work is recorded in the video's own document ("web"), so it is picked
// up again after a restart, and videos uploaded before this existed are converted too. Without ffmpeg on the server
// nothing breaks: visitors simply get the original.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promptsDb, uploadDir, videoFile } from './prompts.js';
import { R2_PREFIX, mediaKey, r2Delete, r2Get, r2Put } from './storage.js';

export const WEB_FILES = { low: { ext: 'mp4', type: 'video/mp4' }, high: { ext: 'mp4', type: 'video/mp4' }, poster: { ext: 'jpg', type: 'image/jpeg' } };
const NAMES = Object.keys(WEB_FILES);
const MAX_ATTEMPTS = 3;
const BEAT_MS = 20_000, STALE_MS = 90_000, RETRY_MS = 10 * 60_000, LIMIT_MS = 45 * 60_000;

const fileName = (v, name) => `${String(v._id)}-${name}.${WEB_FILES[name].ext}`;
const webKey = (v, name) => R2_PREFIX + fileName(v, name);
const webPath = (v, name) => path.join(uploadDir(), fileName(v, name));

/** Public addresses of the small versions, or undefined while there are none. */
export const webUrls = (v) => (v && v.web && v.web.status === 'ready'
  ? Object.fromEntries(NAMES.filter((n) => v.web[n]).map((n) => [n, '/media/' + fileName(v, n)])) : undefined);

/** What /media/… must serve for one of the small versions (null = there is none). */
export function webFile(v, name, ext) {
  const f = v.web && v.web.status === 'ready' && v.web[name];
  if (!f || WEB_FILES[name].ext !== ext) return null;
  return { _id: v._id, ext, size: f.size, storage: v.storage, key: webKey(v, name), path: webPath(v, name), tag: `${String(v._id)}-${name}` };
}

export async function deleteWebFiles(v) {
  for (const n of NAMES) {
    if (v.storage === 'r2') await r2Delete(webKey(v, n));
    else await fsp.rm(webPath(v, n), { force: true });
  }
}

/* ---------------- ffmpeg ---------------- */
const ffmpeg = () => process.env.FFMPEG_PATH || 'ffmpeg';
let child = null;
process.on('exit', () => { if (child) child.kill('SIGKILL'); });

function run(args, limit) {
  return new Promise((resolve, reject) => {
    const p = child = spawn(ffmpeg(), args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    // The website comes first. (Not on Windows: it all but stops low-priority background programs.)
    if (process.platform !== 'win32') try { os.setPriority(p.pid, 15); } catch { /* not started, or not allowed */ }
    p.stderr.on('data', (c) => { err = (err + c).slice(-2000); });
    const timer = setTimeout(() => p.kill('SIGKILL'), limit);
    const done = (e) => { clearTimeout(timer); if (child === p) child = null; e ? reject(e) : resolve(); };
    p.on('error', done);
    p.on('close', (code) => done(code === 0 ? null : new Error(err.trim().split('\n').pop() || 'ffmpeg stopped (' + code + ')')));
  });
}

let available = false;
/** Is ffmpeg installed? A "yes" is remembered; a "no" is checked again (it may be installed while we run). */
export async function canConvert() {
  if (!available) {
    available = await new Promise((resolve) => {
      const p = spawn(ffmpeg(), ['-version'], { stdio: 'ignore', windowsHide: true });
      p.on('error', () => resolve(false));   // no such program
      p.on('spawn', () => resolve(true));    // it starts: enough to know (a busy computer may take long to finish)
    });
  }
  return available;
}

// The shorter side becomes n pixels (upright and wide videos alike); a smaller video is not enlarged
const scale = (n) => `scale='if(gt(iw,ih),-2,trunc(min(${n},iw)/2)*2)':'if(gt(iw,ih),trunc(min(${n},ih)/2)*2,-2)',setsar=1,format=yuv420p`;
const version = (n, crf, rate, audio) => [
  '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-sn', '-dn', '-vf', scale(n), '-fpsmax', '30',
  '-c:v', 'libx264', '-profile:v', 'main', '-preset', 'medium', '-threads', '2', '-crf', String(crf),
  '-maxrate', rate + 'k', '-bufsize', rate * 2 + 'k',        // never faster than the line it is meant for
  '-force_key_frames', 'expr:gte(t,n_forced*4)',             // seeking lands within 4 seconds
  '-c:a', 'aac', '-ac', '1', '-b:a', audio + 'k',
  '-movflags', '+faststart'                                  // the index goes first, so it plays while downloading
];

export async function convert(input, ext, out) {
  // The demuxer is fixed and only files may be opened: a crafted upload cannot make ffmpeg fetch anything
  const src = ['-v', 'error', '-nostdin', '-y', '-protocol_whitelist', 'file', '-f', ext === 'webm' ? 'matroska' : 'mov'];
  await run([...src, '-i', input, ...version(480, 28, 280, 48), out.low, ...version(720, 25, 1000, 80), out.high], LIMIT_MS);
  const poster = (at) => run([...src, '-ss', at, '-i', input, '-map', '0:v:0', '-frames:v', '1', '-vf', scale(480), '-q:v', '6', out.poster], 60_000);
  await poster('0.5').catch(() => {});
  if (!fs.existsSync(out.poster)) await poster('0');         // shorter than half a second
}

/* ---------------- Queue ---------------- */
async function claim(d) {
  const now = Date.now(), ago = (ms) => new Date(now - ms);
  return d.collection('videos').findOneAndUpdate({
    mime: { $in: ['video/mp4', 'video/webm'] },
    $or: [
      { web: null },
      { 'web.status': 'working', 'web.beat': { $lt: ago(STALE_MS) }, 'web.attempts': { $lt: MAX_ATTEMPTS } },   // the server stopped half-way
      { 'web.status': 'failed', 'web.beat': { $lt: ago(RETRY_MS) }, 'web.attempts': { $lt: MAX_ATTEMPTS } }
    ]
  }, { $set: { 'web.status': 'working', 'web.beat': new Date(now) }, $inc: { 'web.attempts': 1 } }, { sort: { created_at: -1 }, returnDocument: 'after' });
}

async function work(d, v) {
  const videos = d.collection('videos');
  const name = v.label || v.original_name || String(v._id), started = Date.now();
  const dir = path.join(uploadDir(), `${String(v._id)}.work`);
  const beat = setInterval(() => { videos.updateOne({ _id: v._id }, { $set: { 'web.beat': new Date() } }).catch(() => {}); }, BEAT_MS);
  try {
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    let input = videoFile(v);
    if (v.storage === 'r2') {
      input = path.join(dir, 'original');
      const res = await r2Get(v.key || mediaKey(v));
      if (!res.ok || !res.body) throw new Error('the original is missing in R2');
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(input, { mode: 0o600 }));
    }
    const out = Object.fromEntries(NAMES.map((n) => [n, path.join(dir, fileName(v, n))]));
    await convert(input, v.ext, out);
    const web = { status: 'ready', done_at: new Date() };
    for (const n of NAMES) {
      const size = (await fsp.stat(out[n])).size;
      if (v.storage === 'r2') await r2Put(webKey(v, n), out[n], WEB_FILES[n].type, size);
      else await fsp.rename(out[n], webPath(v, n));
      web[n] = { size };
    }
    const r = await videos.updateOne({ _id: v._id }, { $set: { web } });
    if (!r.matchedCount) await deleteWebFiles(v);            // deleted in the meantime
    else console.log(`[video] ${name}: small versions ready in ${Math.round((Date.now() - started) / 1000)} s (${NAMES.map((n) => n + ' ' + (web[n].size / 1048576).toFixed(1) + ' MB').join(', ')})`);
  } catch (e) {
    console.error(`[video] ${name}: could not make the small versions:`, e.message);
    await videos.updateOne({ _id: v._id }, { $set: { 'web.status': 'failed', 'web.beat': new Date(), 'web.error': String(e.message).slice(0, 300) } }).catch(() => {});
  } finally {
    clearInterval(beat);
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

let working = false, again = false;
/** Converts every video that still needs it, in the background. Safe to call at any time. */
export async function convertVideos() {
  if (working) { again = true; return; }
  working = true;
  try {
    if (!(await canConvert())) return;
    const d = await promptsDb();
    do {
      again = false;
      for (let v; (v = await claim(d));) await work(d, v);
    } while (again);
  } catch (e) { console.error('[video]', e.message); } finally { working = false; }
}
