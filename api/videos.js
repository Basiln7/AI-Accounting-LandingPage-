// /api/videos — signed-in staff. The library used by prompt, video and file pages: videos, images and documents.
//   GET                          list ads (and which pages use them)
//   POST ?name=<file name>&label=<optional name, e.g. Ad 1>   upload: the raw file is the request body
//                                (Content-Type video/mp4, video/webm, image/jpeg, image/png, image/webp or image/gif;
//                                a document: the type that belongs to its file ending, see DOC_TYPES in _lib/prompts.js)
//   PATCH ?id=…  { label }        rename: the admin's own name for the ad (e.g. "Ad 1"); "" = use the file name
//   DELETE ?id=…                 delete an ad that no page uses (nor the home page, as its introduction video)
// Files are streamed to UPLOAD_DIR (never held in memory) under a random id; the type is checked from the
// file's first bytes, not its name. Ads are stored ONLY in Cloudflare R2 (api/_lib/storage.js): the upload is
// briefly buffered in UPLOAD_DIR while it is checked, sent to the bucket, then removed from this server's disk.
// Without working R2 settings an upload is refused rather than kept on the server.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { handler, send, readJson, requireAdmin, toObjectId, query, HttpError, ObjectId } from './_lib/core.js';
import { promptsDb, uploadDir, videoFile, maxVideoBytes, maxImageBytes, maxFileBytes, sniffVideo, sniffImage, sniffDoc, usesFile, DOC_TYPES, VIDEO_TYPES, IMAGE_TYPES, forgetPrompt } from './_lib/prompts.js';
import { videoToClient } from './prompts.js';
import { r2Config, r2Problem, r2Put, r2Delete, mediaKey } from './_lib/storage.js';
import { convertVideos, deleteWebFiles } from './_lib/video-web.js';

const cleanName = (n) => String(n || 'video').replace(/[^\p{L}\p{M}\p{N} ._()-]+/gu, '_').trim().slice(0, 120) || 'video';
// The admin's own name for a video: plain text (letters in any language, digits, spaces, simple punctuation)
const LABEL_MAX = 60;
function cleanLabel(v) {
  if (v == null) return '';
  if (typeof v !== 'string') throw new HttpError(400, 'Invalid video name.');
  return v.normalize('NFC').replace(/[^\p{L}\p{M}\p{N} .,_()&#'+:\-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, LABEL_MAX);
}

/** The last part of a file, up to 1 MB. */
async function readTail(file, size) {
  const f = await fsp.open(file, 'r');
  try { const b = Buffer.alloc(Math.min(size, 1048576)); await f.read(b, 0, b.length, size - b.length); return b; } finally { await f.close(); }
}

function receive(req, tmp, max, tooBig) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 });
    let size = 0, head = Buffer.alloc(0), failed = false;
    const fail = (e) => { if (failed) return; failed = true; req.unpipe?.(out); out.destroy(); req.resume(); reject(e); };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (head.length < 64) head = Buffer.concat([head, chunk.subarray(0, 64 - head.length)]);
      if (size > max) fail(new HttpError(413, tooBig));
    });
    req.on('aborted', () => fail(new HttpError(400, 'Upload interrupted.')));
    req.on('error', fail);
    out.on('error', fail);
    out.on('finish', () => { if (!failed) resolve({ size, head }); });
    req.pipe(out);
  });
}

export default handler({
  async GET(req, res) {
    await requireAdmin(req);
    const d = await promptsDb();
    const [videos, prompts] = await Promise.all([
      d.collection('videos').find().sort({ created_at: -1 }).toArray(),
      d.collection('prompts').find({}, { projection: { slug: 1, video_id: 1, main_video_id: 1, file_ids: 1 } }).toArray()
    ]);
    send(res, 200, { videos: videos.map((v) => videoToClient(v, prompts.filter((p) => [p.video_id, p.main_video_id, ...(p.file_ids || [])].some((id) => String(id) === String(v._id))).map((p) => p.slug))) });
  },

  async POST(req, res) {
    await requireAdmin(req);
    const declared = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const isImage = !!IMAGE_TYPES[declared];
    const ext = (String(query(req).get('name') || '').match(/\.([a-z0-9]{1,5})$/i) || [])[1]?.toLowerCase() || '';
    const isDoc = !isImage && !VIDEO_TYPES[declared] && Object.hasOwn(DOC_TYPES, ext) && DOC_TYPES[ext] === declared;
    if (!VIDEO_TYPES[declared] && !isImage && !isDoc) throw new HttpError(415, 'Upload a video (MP4, WebM), an image (JPG, PNG, WebP, GIF) or a file (PDF, Excel, CSV, Word, PowerPoint, text or ZIP).');
    const max = isImage ? maxImageBytes() : isDoc ? maxFileBytes() : maxVideoBytes();
    const tooBig = isDoc ? `The file is larger than ${Math.round(max / 1048576)} MB. Make it smaller or split it, and try again.` : isImage
      ? `The image is larger than ${Math.round(max / 1048576)} MB. Save it smaller (e.g. 1080 px wide JPG) and try again.`
      : `The video is larger than ${Math.round(max / 1048576)} MB. Compress it (e.g. 720p) and try again.`;
    const length = Number(req.headers['content-length']);
    if (length > max) throw new HttpError(413, tooBig);
    // Checked before the file is received: no point making the admin wait for a 300 MB upload that can't be stored
    if (!r2Config().enabled) {
      req.resume();
      throw new HttpError(503, 'Cloud storage (Cloudflare R2) is not set up, so ads cannot be uploaded. ' +
        (r2Problem() || 'Add R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET to the server\'s .env file and restart it.'));
    }

    const dir = uploadDir();
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const _id = new ObjectId();
    const tmp = path.join(dir, `${_id}.part`);
    let got;
    try {
      got = await receive(req, tmp, max, tooBig);
      if (got.size < (isDoc ? 1 : isImage ? 64 : 1024)) throw new HttpError(400, isDoc ? 'That file is empty.' : `That file is empty or too small to be ${isImage ? 'an image' : 'a video'}.`);
      // The real type comes from the file's first bytes; it must also match what was declared (image vs video)
      const kind = isDoc ? sniffDoc(got.head, await readTail(tmp, got.size), ext) : isImage ? sniffImage(got.head) : sniffVideo(got.head);
      if (kind.error) throw new HttpError(415, kind.error);
      const doc = { _id, ext: kind.ext, mime: kind.type, size: got.size, original_name: isDoc ? cleanName(query(req).get('name').slice(0, -ext.length - 1)).slice(0, 110) + '.' + ext : cleanName(query(req).get('name')), label: cleanLabel(query(req).get('label')), created_at: new Date() };
      doc.storage = 'r2';
      doc.key = mediaKey(doc);
      try { await r2Put(doc.key, tmp, doc.mime, doc.size); } catch (e) {
        console.error('[videos] R2 upload failed:', e.message);
        throw new HttpError(502, 'Could not save the file to cloud storage (R2), so it was not added. ' + e.message);
      }
      await fsp.rm(tmp, { force: true });
      await (await promptsDb()).collection('videos').insertOne(doc);
      console.log(`[videos] uploaded ${isDoc ? 'file' : isImage ? 'image' : 'video'} ${doc.label || doc.original_name} (${(doc.size / 1048576).toFixed(1)} MB) to R2`);
      if (!isImage && !isDoc) convertVideos();   // in the background: small versions for slow phones
      send(res, 201, { video: videoToClient(doc) });
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  },

  async PATCH(req, res) {
    await requireAdmin(req);
    const _id = toObjectId(query(req).get('id'));
    const body = await readJson(req);
    const label = cleanLabel(body.label);
    const d = await promptsDb();
    const v = await d.collection('videos').findOneAndUpdate({ _id }, { $set: { label } }, { returnDocument: 'after' });
    if (!v) throw new HttpError(404, 'File not found.');
    const users = await d.collection('prompts').find(usesFile(_id), { projection: { slug: 1 } }).toArray();
    send(res, 200, { video: videoToClient(v, users.map((u) => u.slug)) });
  },

  async DELETE(req, res) {
    await requireAdmin(req);
    const _id = toObjectId(query(req).get('id'));
    const d = await promptsDb();
    const users = await d.collection('prompts').find(usesFile(_id), { projection: { slug: 1 } }).toArray();
    if (users.length) throw new HttpError(409, 'This file is used by: /' + users.map((u) => u.slug).join(', /') + '. Choose another one on those pages first, or delete the pages.');
    if (await d.collection('settings').findOne({ _id: 'site', intro_video: { $regex: '^/media/' + String(_id) + '\\.' } }, { projection: { _id: 1 } })) {
      throw new HttpError(409, 'This is the introduction video on the home page. Choose another one (or "No video") in Site settings first.');
    }
    const v = await d.collection('videos').findOne({ _id });
    if (!v) throw new HttpError(404, 'Video not found.');
    if (v.storage === 'r2') {
      // Delete the file first: if R2 is unreachable the ad stays listed, so it can be deleted again later
      try { await deleteWebFiles(v); await r2Delete(v.key || mediaKey(v)); } catch (e) {
        console.error('[videos] R2 delete failed:', e.message);
        throw new HttpError(502, 'Could not delete the file from cloud storage (R2). Try again in a minute. ' + e.message);
      }
    } else { await deleteWebFiles(v); await fsp.rm(videoFile(v), { force: true }); }
    await d.collection('videos').deleteOne({ _id });
    forgetPrompt();
    send(res, 200, { deleted: true });
  }
});
