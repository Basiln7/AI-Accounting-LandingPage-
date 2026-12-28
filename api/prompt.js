// /api/prompt — public, used by the prompt page /<slug>.
//   GET  ?slug=…                    title, ad (video or image), skip time, how many prompts, and an unlock ticket
//                                    (the prompts themselves only when there is no ad to watch)
//   POST ?slug=…&action=unlock      { ticket } → the prompts, once the skip time has passed (checked here,
//                                    so it can't be skipped in the browser)
//   POST ?slug=…&action=copy        counts a copy (statistics)
import { handler, send, readJson, query, HttpError } from './_lib/core.js';
import { SLUG_RE, publishedPrompt, promptsDb, issueTicket, ticketWait, videoUrl, promptItems, mediaKind } from './_lib/prompts.js';
import { webUrls } from './_lib/video-web.js';

async function load(req) {
  const slug = String(query(req).get('slug') || '').toLowerCase();
  if (!SLUG_RE.test(slug)) throw new HttpError(404, 'Not found.');
  const p = await publishedPrompt(slug, { fresh: true });
  if (!p) throw new HttpError(404, 'Not found.');
  return p;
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
    const items = promptItems(p);
    await bump(p, 'views');
    send(res, 200, {
      slug: p.slug, title: p.title, description: p.description || '', copy_position: p.copy_position || 'top',
      video: video ? { url: videoUrl(video), type: video.mime, kind: mediaKind(video.mime), files: webUrls(video) } : null,
      skip_seconds: skip,
      count: items.length,
      ticket: issueTicket(p.slug),
      // Nothing to watch → no reason to wait
      prompts: skip === 0 ? items : undefined
    });
  },

  async POST(req, res) {
    const p = await load(req);
    const action = query(req).get('action');
    if (action === 'copy') { await bump(p, 'copies'); return send(res, 200, { ok: true }); }
    if (action !== 'unlock') throw new HttpError(400, 'Unknown action.');
    const { ticket } = await readJson(req);
    if (typeof ticket !== 'string') throw new HttpError(400, 'Invalid ticket. Reload the page.');
    const video = p.video_id ? await (await promptsDb()).collection('videos').findOne({ _id: p.video_id }, { projection: { _id: 1 } }) : null;
    const wait = ticketWait(ticket, p.slug, video ? (p.skip_seconds ?? 5) : 0);
    if (wait > 0) return send(res, 425, { error: 'Please watch a little longer.', wait_ms: wait });
    await bump(p, 'unlocks');
    send(res, 200, { prompts: promptItems(p) });
  }
});
