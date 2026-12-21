// /api/prompts — admin only. Prompt pages (/<slug>) with their ad video, skip time and statistics.
//   GET              all prompt pages + the video library
//   POST             create a page
//   PATCH  ?id=…     edit a page
//   DELETE ?id=…     delete a page
import { handler, send, readJson, requireAdmin, toObjectId, query, HttpError } from './_lib/core.js';
import { cleanPrompt, promptsDb, forgetPrompt, videoUrl, maxVideoBytes } from './_lib/prompts.js';

const iso = (d) => (d instanceof Date ? d.toISOString() : null);
const toClient = (p) => ({
  id: String(p._id), slug: p.slug, title: p.title, description: p.description || '', prompt: p.prompt,
  video_id: p.video_id ? String(p.video_id) : '', skip_seconds: p.skip_seconds ?? 5, copy_position: p.copy_position || 'top',
  published: p.published !== false,
  stats: { views: p.stats?.views || 0, unlocks: p.stats?.unlocks || 0, copies: p.stats?.copies || 0 },
  created_at: iso(p.created_at), updated_at: iso(p.updated_at)
});
export const videoToClient = (v, usedBy = []) => ({
  // name: the admin's own name for the ad (e.g. "Ad 1"), or the file name when none was given
  id: String(v._id), name: v.label || v.original_name, label: v.label || '', file_name: v.original_name, type: v.mime, size: v.size, url: videoUrl(v), created_at: iso(v.created_at), used_by: usedBy
});

async function assertVideo(d, videoId) {
  if (videoId && !(await d.collection('videos').findOne({ _id: videoId }, { projection: { _id: 1 } }))) throw new HttpError(400, 'That video no longer exists. Pick another one.');
}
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
    send(res, 200, { prompts: prompts.map(toClient), videos: videos.map((v) => videoToClient(v, used.get(String(v._id)) || [])), max_video_mb: Math.round(maxVideoBytes() / 1048576) });
  },

  async POST(req, res) {
    await requireAdmin(req);
    const data = cleanPrompt(await readJson(req, 96 * 1024));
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
    const data = cleanPrompt(await readJson(req, 96 * 1024), { partial: true });
    if (!Object.keys(data).length) throw new HttpError(400, 'Nothing to change.');
    const d = await promptsDb();
    if ('video_id' in data) await assertVideo(d, data.video_id);
    const before = await d.collection('prompts').findOne({ _id });
    if (!before) throw new HttpError(404, 'Prompt page not found.');
    const after = await d.collection('prompts').findOneAndUpdate({ _id }, { $set: { ...data, updated_at: new Date() } }, { returnDocument: 'after' }).catch(duplicate);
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
