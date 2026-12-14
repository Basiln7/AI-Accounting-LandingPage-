// /api/leads
//   POST            public  — enquiry form submission
//   GET             admin   — list enquiries (newest first)
//   PATCH  ?id=...  admin   — update status / notes
//   DELETE ?id=...  admin   — delete an enquiry
import { handler, send, readJson, db, requireAdmin, cleanLead, cleanPatch, toObjectId, query, ipHash, HttpError } from './_lib/core.js';

const PER_IP_LIMIT = 5;          // enquiries…
const WINDOW_MS = 10 * 60 * 1000; // …per 10 minutes from one IP

const toClient = ({ _id, ip_hash, ...rest }) => ({ id: String(_id), ...rest, created_at: rest.created_at?.toISOString?.() || rest.created_at });

export default handler({
  async POST(req, res) {
    const body = await readJson(req);
    // Honeypot: bots fill the hidden "company" field. Pretend success, store nothing.
    if (String(body.company || '').trim()) return send(res, 201, { ok: true });

    const lead = cleanLead(body);
    const leads = (await db()).collection('leads');
    const ip_hash = ipHash(req);
    const recent = await leads.countDocuments({ ip_hash, created_at: { $gt: new Date(Date.now() - WINDOW_MS) } });
    if (recent >= PER_IP_LIMIT) throw new HttpError(429, 'Too many enquiries. Please call or WhatsApp us instead.');

    await leads.insertOne({ ...lead, status: 'new', notes: '', ip_hash, created_at: new Date() });
    send(res, 201, { ok: true });
  },

  async GET(req, res) {
    await requireAdmin(req);
    const rows = await (await db()).collection('leads')
      .find({}, { projection: { ip_hash: 0 } })
      .sort({ created_at: -1 })
      .limit(5000)
      .toArray();
    send(res, 200, rows.map(toClient));
  },

  async PATCH(req, res) {
    await requireAdmin(req);
    const _id = toObjectId(query(req).get('id'));
    const patch = cleanPatch(await readJson(req));
    const r = await (await db()).collection('leads').updateOne({ _id }, { $set: { ...patch, updated_at: new Date() } });
    if (!r.matchedCount) throw new HttpError(404, 'Enquiry not found.');
    send(res, 200, { ok: true });
  },

  async DELETE(req, res) {
    await requireAdmin(req);
    const _id = toObjectId(query(req).get('id'));
    const r = await (await db()).collection('leads').deleteOne({ _id });
    if (!r.deletedCount) throw new HttpError(404, 'Enquiry not found.');
    send(res, 200, { ok: true });
  }
});
