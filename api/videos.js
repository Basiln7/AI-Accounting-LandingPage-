// /api/videos — admin only. The ad video library used by prompt pages.
//   GET                          list videos (and which pages use them)
//   POST ?name=<file name>&label=<optional name, e.g. Ad 1>   upload: the raw file is the request body (Content-Type video/mp4 or video/webm)
//   PATCH ?id=…  { label }        rename: the admin's own name for the ad (e.g. "Ad 1"); "" = use the file name
//   DELETE ?id=…                 delete a video that no page uses
// Files are streamed to UPLOAD_DIR (never held in memory) under a random id; the type is checked from the
// file's first bytes, not its name.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { handler, send, readJson, requireAdmin, toObjectId, query, HttpError, ObjectId } from './_lib/core.js';
import { promptsDb, uploadDir, videoFile, maxVideoBytes, sniffVideo, VIDEO_TYPES, forgetPrompt } from './_lib/prompts.js';
import { videoToClient } from './prompts.js';

const cleanName = (n) => String(n || 'video').replace(/[^\p{L}\p{N} ._()-]+/gu, '_').trim().slice(0, 120) || 'video';
// The admin's own name for a video: plain text (letters in any language, digits, spaces, simple punctuation)
const LABEL_MAX = 60;
function cleanLabel(v) {
  if (v == null) return '';
  if (typeof v !== 'string') throw new HttpError(400, 'Invalid video name.');
  return v.normalize('NFC').replace(/[^\p{L}\p{M}\p{N} .,_()&#'+:\-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, LABEL_MAX);
}

function receive(req, tmp, max) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 });
    let size = 0, head = Buffer.alloc(0), failed = false;
    const fail = (e) => { if (failed) return; failed = true; req.unpipe?.(out); out.destroy(); req.resume(); reject(e); };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (head.length < 64) head = Buffer.concat([head, chunk.subarray(0, 64 - head.length)]);
      if (size > max) fail(new HttpError(413, `The video is larger than ${Math.round(max / 1048576)} MB. Compress it (e.g. 720p) and try again.`));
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
      d.collection('prompts').find({ video_id: { $ne: null } }, { projection: { slug: 1, video_id: 1 } }).toArray()
    ]);
    send(res, 200, { videos: videos.map((v) => videoToClient(v, prompts.filter((p) => String(p.video_id) === String(v._id)).map((p) => p.slug))) });
  },

  async POST(req, res) {
    await requireAdmin(req);
    const declared = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!VIDEO_TYPES[declared]) throw new HttpError(415, 'Only MP4 or WebM videos can be uploaded.');
    const max = maxVideoBytes();
    const length = Number(req.headers['content-length']);
    if (length > max) throw new HttpError(413, `The video is larger than ${Math.round(max / 1048576)} MB. Compress it (e.g. 720p) and try again.`);

    const dir = uploadDir();
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const _id = new ObjectId();
    const tmp = path.join(dir, `${_id}.part`);
    let got;
    try {
      got = await receive(req, tmp, max);
      if (got.size < 1024) throw new HttpError(400, 'That file is empty or too small to be a video.');
      const kind = sniffVideo(got.head);
      if (kind.error) throw new HttpError(415, kind.error);
      const doc = { _id, ext: kind.ext, mime: kind.type, size: got.size, original_name: cleanName(query(req).get('name')), label: cleanLabel(query(req).get('label')), created_at: new Date() };
      await fsp.rename(tmp, videoFile(doc));
      await (await promptsDb()).collection('videos').insertOne(doc);
      console.log(`[videos] uploaded ${doc.label || doc.original_name} (${(doc.size / 1048576).toFixed(1)} MB)`);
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
    if (!v) throw new HttpError(404, 'Video not found.');
    const users = await d.collection('prompts').find({ video_id: _id }, { projection: { slug: 1 } }).toArray();
    send(res, 200, { video: videoToClient(v, users.map((u) => u.slug)) });
  },

  async DELETE(req, res) {
    await requireAdmin(req);
    const _id = toObjectId(query(req).get('id'));
    const d = await promptsDb();
    const users = await d.collection('prompts').find({ video_id: _id }, { projection: { slug: 1 } }).toArray();
    if (users.length) throw new HttpError(409, 'This video is used by: /' + users.map((u) => u.slug).join(', /') + '. Choose another video (or "No video") on those pages first.');
    const v = await d.collection('videos').findOneAndDelete({ _id });
    if (!v) throw new HttpError(404, 'Video not found.');
    await fsp.rm(videoFile(v), { force: true });
    forgetPrompt();
    send(res, 200, { deleted: true });
  }
});
