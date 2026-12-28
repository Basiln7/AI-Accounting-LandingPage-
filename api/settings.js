// /api/settings
//   GET  public — phone, WhatsApp, email, Instagram, YouTube, address, batch date, introduction video, and whether online payment is on
//   PUT  admin  — save them
import { handler, send, readJson, db, requireFullAdmin, cleanSettings, SETTING_KEYS, HttpError, ObjectId } from './_lib/core.js';
import { kickDue } from './_lib/events.js';
import { razorpayConfig, PRODUCT, inr } from './_lib/razorpay.js';
import { webUrls } from './_lib/video-web.js';

const DOC_ID = 'site';

export default handler({
  async GET(req, res) {
    kickDue();   // every page view also sends any webhook retries that are due
    const doc = (await (await db()).collection('settings').findOne({ _id: DOC_ID })) || {};
    const out = {};
    for (const k of SETTING_KEYS) if (typeof doc[k] === 'string') out[k] = doc[k];
    if (/^\/media\/[a-f0-9]{24}\./.test(out.intro_video || '')) {
      // Its small versions for slow phones, once they are made
      const files = webUrls(await (await db()).collection('videos').findOne({ _id: new ObjectId(out.intro_video.slice(7, 31)) }, { projection: { web: 1 } }));
      if (files) out.intro_files = files;
    }
    if (razorpayConfig().enabled) Object.assign(out, { online_payment: true, price: inr(PRODUCT.amount) });
    // Browsers never cache (so admin changes show on the next visit); Vercel's CDN
    // caches for 30s so traffic spikes don't hit MongoDB. Admin adds ?t= to bypass it.
    send(res, 200, out, {
      'Cache-Control': 'no-store',
      'Vercel-CDN-Cache-Control': 'max-age=30, stale-while-revalidate=60'
    });
  },

  async PUT(req, res) {
    await requireFullAdmin(req);
    const body = await readJson(req);
    const s = cleanSettings(body);
    if (body.intro_video === undefined) delete s.intro_video;   // an older admin page doesn't send it: keep the saved one
    else if (s.intro_video) {
      const _id = new ObjectId(s.intro_video.slice(7, 31));
      if (!(await (await db()).collection('videos').findOne({ _id, ext: s.intro_video.slice(32) }, { projection: { _id: 1 } }))) throw new HttpError(400, 'That video no longer exists. Pick another one.');
    }
    await (await db()).collection('settings').updateOne(
      { _id: DOC_ID },
      { $set: { ...s, updated_at: new Date() } },
      { upsert: true }
    );
    send(res, 200, s);
  }
});
