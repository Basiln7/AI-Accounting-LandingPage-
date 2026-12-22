// /api/settings
//   GET  public — phone, WhatsApp, email, Instagram, YouTube, address, batch date
//   PUT  admin  — save them
import { handler, send, readJson, db, requireFullAdmin, cleanSettings, SETTING_KEYS } from './_lib/core.js';
import { kickDue } from './_lib/events.js';

const DOC_ID = 'site';

export default handler({
  async GET(req, res) {
    kickDue();   // every page view also sends any webhook retries that are due
    const doc = (await (await db()).collection('settings').findOne({ _id: DOC_ID })) || {};
    const out = {};
    for (const k of SETTING_KEYS) if (typeof doc[k] === 'string') out[k] = doc[k];
    // Browsers never cache (so admin changes show on the next visit); Vercel's CDN
    // caches for 30s so traffic spikes don't hit MongoDB. Admin adds ?t= to bypass it.
    send(res, 200, out, {
      'Cache-Control': 'no-store',
      'Vercel-CDN-Cache-Control': 'max-age=30, stale-while-revalidate=60'
    });
  },

  async PUT(req, res) {
    await requireFullAdmin(req);
    const s = cleanSettings(await readJson(req));
    await (await db()).collection('settings').updateOne(
      { _id: DOC_ID },
      { $set: { ...s, updated_at: new Date() } },
      { upsert: true }
    );
    send(res, 200, s);
  }
});
