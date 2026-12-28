// /media/<id>.<mp4|webm|jpg|png|webp|gif> — serves uploaded ads (videos and images), and the small versions of a
// video: <id>-low.mp4, <id>-high.mp4, <id>-poster.jpg (api/_lib/video-web.js). Supports HTTP Range requests, which browsers use to
// seek and which iPhones require before they play a video at all. Only files listed in the videos
// collection are served; the path is built from a database id, never from the request.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { ObjectId } from './_lib/core.js';
import { Readable } from 'node:stream';
import { promptsDb, videoFile, EXT_TYPES } from './_lib/prompts.js';
import { r2Get, mediaKey, publicMediaUrl } from './_lib/storage.js';
import { webFile } from './_lib/video-web.js';

function notFound(res) { res.statusCode = 404; res.setHeader('Content-Type', 'text/plain'); res.end('Not found'); }

export default async function media(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; res.setHeader('Allow', 'GET, HEAD'); return res.end(); }
  const m = new URL(req.url, 'http://x').pathname.match(/^\/media\/([a-f0-9]{24})(?:-(low|high|poster))?\.(mp4|webm|jpg|png|webp|gif)$/);
  if (!m) return notFound(res);
  const doc = await (await promptsDb()).collection('videos').findOne({ _id: new ObjectId(m[1]), ...(m[2] ? {} : { ext: m[3] }) });
  const v = doc && m[2] ? webFile(doc, m[2], m[3]) : doc;
  if (!v) return notFound(res);
  const id = v.tag || m[1];
  if (v.storage === 'r2') return fromR2(req, res, v, id);
  const file = v.path || videoFile(v);
  let stat;
  try { stat = await fsp.stat(file); } catch (e) { console.error('[media] missing file for video', id); return notFound(res); }

  const size = stat.size;
  const etag = `"${id}-${size.toString(36)}"`;
  res.setHeader('Content-Type', EXT_TYPES[v.ext]);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'public, max-age=604800, immutable');   // ids never change: a new upload = a new id
  res.setHeader('Content-Disposition', 'inline');
  if (req.headers['if-none-match'] === etag) { res.statusCode = 304; return res.end(); }

  let start = 0, end = size - 1;
  const range = String(req.headers.range || '');
  if (range) {
    const r = range.match(/^bytes=(\d*)-(\d*)$/);
    if (!r || (r[1] === '' && r[2] === '')) { res.statusCode = 416; res.setHeader('Content-Range', `bytes */${size}`); return res.end(); }
    if (r[1] === '') { start = Math.max(0, size - Number(r[2])); }            // last N bytes
    else { start = Number(r[1]); if (r[2] !== '') end = Math.min(Number(r[2]), size - 1); }
    if (start > end || start >= size) { res.statusCode = 416; res.setHeader('Content-Range', `bytes */${size}`); return res.end(); }
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  } else res.statusCode = 200;
  res.setHeader('Content-Length', end - start + 1);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/* Files kept in Cloudflare R2: redirect to the bucket's public address if there is one (R2_PUBLIC_URL),
   else stream from the private bucket, passing the browser's Range through so seeking and iPhones work. */
async function fromR2(req, res, v, id) {
  const pub = publicMediaUrl(v);
  if (pub) {
    res.statusCode = 302;
    res.setHeader('Location', pub);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.end();
  }
  const etag = `"${id}-${Number(v.size || 0).toString(36)}"`;
  if (req.headers['if-none-match'] === etag) { res.statusCode = 304; res.setHeader('ETag', etag); return res.end(); }
  const range = String(req.headers.range || '');
  if (range && !/^bytes=\d*-\d*$/.test(range)) { res.statusCode = 416; res.setHeader('Content-Range', `bytes */${v.size || '*'}`); return res.end(); }

  let up;
  try { up = await r2Get(v.key || mediaKey(v), { range: range || undefined, method: req.method === 'HEAD' ? 'HEAD' : 'GET' }); } catch (e) {
    console.error('[media] R2:', e.message);
    res.statusCode = 502; res.setHeader('Content-Type', 'text/plain'); return res.end('Storage unavailable');
  }
  if (up.status === 404) { console.error('[media] missing in R2:', id); await up.body?.cancel(); return notFound(res); }
  res.statusCode = up.status;                       // 200, 206 or 416
  res.setHeader('Content-Type', EXT_TYPES[v.ext]);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
  res.setHeader('Content-Disposition', 'inline');
  for (const h of ['content-length', 'content-range']) { const x = up.headers.get(h); if (x) res.setHeader(h, x); }
  if (req.method === 'HEAD' || !up.body) return res.end();
  const stream = Readable.fromWeb(up.body);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}
