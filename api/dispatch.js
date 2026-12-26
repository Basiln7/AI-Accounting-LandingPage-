// /api/dispatch — retries webhook deliveries that are due. Called by Vercel Cron (see vercel.json).
// Vercel sends "Authorization: Bearer <CRON_SECRET>"; any other caller is refused.
import crypto from 'node:crypto';
import { handler, send, HttpError } from './_lib/core.js';
import { deliverDue } from './_lib/events.js';
import { checkPendingLinks } from './_lib/link.js';
import { reconcilePayments } from './_lib/payments.js';
import { deliverLms } from './_lib/lms.js';

const authorized = (req) => {
  const secret = (process.env.CRON_SECRET || '').trim();
  if (secret.length < 16) return false;
  const given = Buffer.from(String(req.headers.authorization || ''));
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
};

export default handler({
  async GET(req, res) {
    if (!authorized(req)) throw new HttpError(401, 'Unauthorized.');
    const result = await deliverDue({ limit: 200, deadlineMs: 50000 });
    if (result.processed) console.log('[dispatch]', JSON.stringify(result));
    await checkPendingLinks({ minAgeMs: 60e3, limit: 20 }).catch((e) => console.error('[link]', e.message));
    await reconcilePayments({ limit: 20, deadlineMs: 15e3 }).catch((e) => console.error('[payments]', e.message));
    await deliverLms({ limit: 20, deadlineMs: 15e3 }).catch((e) => console.error('[lms]', e.message));
    send(res, 200, result);
  }
});
