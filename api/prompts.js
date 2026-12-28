// /api/prompts — signed-in staff. Prompt pages (/<slug>) with their prompts (1, 2, 3 …), ad (video or image),
// skip time and statistics.
//   GET              all prompt pages + the video library
//   POST             create a page
//   PATCH  ?id=…     edit a page
//   DELETE ?id=…     delete a page
import { handler, send, readJson, requireAdmin, toObjectId, query, HttpError } from './_lib/core.js';
import { cleanPrompt, promptsDb, forgetPrompt, videoUrl, maxVideoBytes, maxImageBytes, promptItems, mediaKind } from './_lib/prompts.js';
import { canConvert, webUrls } from './_lib/video-web.js';

const iso = (d) => (d instanceof Date ? d.toISOString() : null);
const toClient = (p) => ({
  id: String(p._id), slug: p.slug, title: p.title, description: p.description || '', prompts: promptItems(p),
  video_id: p.video_id ? String(p.video_id) : '', skip_seconds: p.skip_seconds ?? 5, copy_position: p.copy_position || 'top',
  published: p.published !== false,
  stats: { views: p.stats?.views || 0, unlocks: p.stats?.unlocks || 0, copies: p.stats?.copies || 0 },
  created_at: iso(p.created_at), updated_at: iso(p.updated_at)
});
export const videoToClient = (v, usedBy = []) => ({
  // name: the admin's own name for the ad (e.g. "Ad 1"), or the file name when none was given
  id: String(v._id), kind: mediaKind(v.mime), name: v.label || v.original_name, label: v.label || '', file_name: v.original_name, type: v.mime, size: v.size, url: videoUrl(v), storage: v.storage === 'r2' ? 'r2' : 'local', created_at: iso(v.created_at), used_by: usedBy,
  // small versions for slow phones: waiting | working | ready | failed (api/_lib/video-web.js)
  web: mediaKind(v.mime) === 'video' ? { status: v.web?.status || 'waiting', files: webUrls(v), low_size: v.web?.low?.size, high_size: v.web?.high?.size, error: v.web?.error } : undefined
});

async function assertVideo(d, videoId) {
  if (videoId && !(await d.collection('videos').findOne({ _id: videoId }, { projection: { _id: 1 } }))) throw new HttpError(400, 'That ad no longer exists. Pick another one.');
}
// Up to 25 prompts of 20,000 characters (125,000 in all); Malayalam takes 3 bytes a character
const BODY_MAX = 1024 * 1024;
const duplicate = (e) => {
  if (e && e.code === 11000) throw new HttpError(409, 'Another prompt page already uses that address.');
  throw e;
};

export default handler({
  async GET(req, res) {
    await requireAdmin(req);
    const d = await promptsDb();
    const [prompts, videos] = await Promise.all([
      d.collection('prompts').find().sort({ created_at: -1 }).toArray(),
      d.collection('videos').find().sort({ created_at: -1 }).toArray()
    ]);
    const used = new Map();
    prompts.forEach((p) => { if (p.video_id) { const k = String(p.video_id); used.set(k, [...(used.get(k) || []), p.slug]); } });
    send(res, 200, { prompts: prompts.map(toClient), videos: videos.map((v) => videoToClient(v, used.get(String(v._id)) || [])), max_video_mb: Math.round(maxVideoBytes() / 1048576), max_image_mb: Math.round(maxImageBytes() / 1048576), can_convert: await canConvert() });
  },

  async POST(req, res) {
    await requireAdmin(req);
    const data = cleanPrompt(await readJson(req, BODY_MAX));
    const d = await promptsDb();
    await assertVideo(d, data.video_id);
    const now = new Date();
    const doc = { ...data, stats: { views: 0, unlocks: 0, copies: 0 }, created_at: now, updated_at: now };
    const r = await d.collection('prompts').insertOne(doc).catch(duplicate);
    forgetPrompt(data.slug);
    send(res, 201, { prompt: toClient({ ...doc, _id: r.insertedId }) });
  },

  async PATCH(req, res) {
    await requireAdmin(req);
    const _id = toObjectId(query(req).get('id'));
    const data = cleanPrompt(await readJson(req, BODY_MAX), { partial: true });
    if (!Object.keys(data).length) throw new HttpError(400, 'Nothing to change.');
    const d = await promptsDb();
    if ('video_id' in data) await assertVideo(d, data.video_id);
    const before = await d.collection('prompts').findOne({ _id });
    if (!before) throw new HttpError(404, 'Prompt page not found.');
    const update = { $set: { ...data, updated_at: new Date() } };
    if (data.items) update.$unset = { prompt: '' };   // the single prompt of older pages now lives in items
    const after = await d.collection('prompts').findOneAndUpdate({ _id }, update, { returnDocument: 'after' }).catch(duplicate);
    forgetPrompt(before.slug); forgetPrompt(after.slug);
    send(res, 200, { prompt: toClient(after) });
  },

  async DELETE(req, res) {
    await requireAdmin(req);
    const _id = toObjectId(query(req).get('id'));
    const d = await promptsDb();
    const doc = await d.collection('prompts').findOneAndDelete({ _id });
    if (!doc) throw new HttpError(404, 'Prompt page not found.');
    forgetPrompt(doc.slug);
    send(res, 200, { deleted: true });
  }
});
