// /api/prompt — public, used by the prompt pages and video pages /<slug>.
//   GET  ?slug=…                    title, ad (video or image), skip time, how many prompts, and an unlock ticket
//                                    (the prompts themselves only when there is no ad to watch)
//   POST ?slug=…&action=unlock      { ticket } → the prompts, once the skip time has passed (checked here,
//                                    so it can't be skipped in the browser)
//   POST ?slug=…&action=copy        counts a copy (statistics)
// File pages: "files" (name, size, address) instead of the prompts, and action=download.
// Video pages work the same way: "main" (the page's video) instead of the prompts, and action=play instead of copy.
import { handler, send, readJson, query, HttpError } from './_lib/core.js';
import { SLUG_RE, isVideoPage, isFilePage, publishedPrompt, promptsDb, issueTicket, ticketWait, videoUrl, promptItems, mediaKind } from './_lib/prompts.js';
import { webUrls } from './_lib/video-web.js';

async function load(req) {
  const slug = String(query(req).get('slug') || '').toLowerCase();
  if (!SLUG_RE.test(slug)) throw new HttpError(404, 'Not found.');
  const p = await publishedPrompt(slug, { fresh: true });
  if (!p) throw new HttpError(404, 'Not found.');
  return p;
}
/** What the visitor came for: the prompts, or the video of a video page (null when its file is gone). */
async function content(p) {
  if (isFilePage(p)) {
    const rows = await (await promptsDb()).collection('videos').find({ _id: { $in: p.file_ids } }).toArray();
    const byId = new Map(rows.map((v) => [String(v._id), v]));
    return { files: p.file_ids.map((id) => byId.get(String(id))).filter(Boolean).map((v) => ({ name: v.label || v.original_name, ext: v.ext, size: v.size, url: videoUrl(v) })) };
  }
  if (!isVideoPage(p)) return { prompts: promptItems(p) };
  const v = await (await promptsDb()).collection('videos').findOne({ _id: p.main_video_id });
  return { main: v ? { url: videoUrl(v), files: webUrls(v) } : null };
}
const bump = (p, field) => promptsDb()
  .then((d) => d.collection('prompts').updateOne({ _id: p._id }, { $inc: { ['stats.' + field]: 1 } }))
  .catch((e) => console.error('[prompt] stats', e.message));

export default handler({
  async GET(req, res) {
    const p = await load(req);
    const d = await promptsDb();
    const video = p.video_id ? await d.collection('videos').findOne({ _id: p.video_id }) : null;
    const skip = video ? (p.skip_seconds ?? 5) : 0;
    await bump(p, 'views');
    send(res, 200, {
      slug: p.slug, title: p.title || '', description: p.description || '', copy_position: p.copy_position || 'top',
      video: video ? { url: videoUrl(video), type: video.mime, kind: mediaKind(video.mime), files: webUrls(video) } : null,
      skip_seconds: skip,
      count: isVideoPage(p) ? undefined : isFilePage(p) ? p.file_ids.length : promptItems(p).length,
      ticket: issueTicket(p.slug),
      // Nothing to watch → no reason to wait
      ...(skip === 0 ? await content(p) : {})
    });
  },

  async POST(req, res) {
    const p = await load(req);
    const action = query(req).get('action');
    const count = isFilePage(p) ? { download: 'downloads' } : isVideoPage(p) ? { play: 'plays' } : { copy: 'copies' };
    if (Object.hasOwn(count, action)) { await bump(p, count[action]); return send(res, 200, { ok: true }); }
    if (action !== 'unlock') throw new HttpError(400, 'Unknown action.');
    const { ticket } = await readJson(req);
    if (typeof ticket !== 'string') throw new HttpError(400, 'Invalid ticket. Reload the page.');
    const video = p.video_id ? await (await promptsDb()).collection('videos').findOne({ _id: p.video_id }, { projection: { _id: 1 } }) : null;
    const wait = ticketWait(ticket, p.slug, video ? (p.skip_seconds ?? 5) : 0);
    if (wait > 0) return send(res, 425, { error: 'Please watch a little longer.', wait_ms: wait });
    await bump(p, 'unlocks');
    send(res, 200, await content(p));
  }
});
