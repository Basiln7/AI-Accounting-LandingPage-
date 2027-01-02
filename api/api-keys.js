// /api/api-keys — admin only. Keys that let other software update enquiries (api/inbound.js),
// and the log of what that software sent.
//   GET                     keys, the inbound log (latest 100), destinations (to link a key to)
//   POST                    { name, destination_id? } → creates a key; the key itself is returned ONCE
//   PATCH  ?id=…            { name?, enabled?, destination_id?, opens_lms? }   opens_lms: that software opens the LMS accounts itself
//   DELETE ?id=…            the key stops working immediately
import { handler, send, readJson, db, requireFullAdmin, toObjectId, query, HttpError, ObjectId } from './_lib/core.js';
import { newApiKey, keyToClient, MAX_KEYS, SCOPES } from './_lib/api-keys.js';

const iso = (d) => (d instanceof Date ? d.toISOString() : d || null);
const cleanName = (v) => {
  const name = String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 60);
  if (!name) throw new HttpError(400, 'Give the key a name, e.g. "Sales CRM".');
  return name;
};
async function cleanDestination(d, v) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || !ObjectId.isValid(v)) throw new HttpError(400, 'Invalid destination.');
  const dest = await d.collection('destinations').findOne({ _id: new ObjectId(v) }, { projection: { _id: 1 } });
  if (!dest) throw new HttpError(400, 'That destination no longer exists.');
  return dest._id;
}

const logToClient = (x) => ({
  id: String(x._id), at: iso(x.at), key: x.key_name || '', http_status: x.http_status || 0,
  result: x.state === 'processing' ? 'processing' : x.result || '', state: x.state,
  lead_id: x.lead_id ? String(x.lead_id) : '', lead_name: x.lead_name || '', matched_by: x.matched_by || '',
  status: x.request && x.request.status || '', note: x.request && x.request.note || '',
  changes: x.changes || {}, error: x.http_status >= 400 && x.response ? x.response.error : '',
  idempotency_key: !!x.idem, ms: x.ms ?? null
});

export default handler({
  async GET(req, res) {
    await requireFullAdmin(req);
    const d = await db();
    const [keys, log, dests] = await Promise.all([
      d.collection('api_keys').find().sort({ created_at: 1 }).toArray(),
      d.collection('inbound_log').find().sort({ at: -1, _id: -1 }).limit(100).toArray(),
      d.collection('destinations').find({}, { projection: { name: 1 } }).sort({ created_at: 1 }).toArray()
    ]);
    const names = new Map(dests.map((x) => [String(x._id), x.name]));
    send(res, 200, {
      keys: keys.map((k) => keyToClient(k, names)),
      log: log.map(logToClient),
      destinations: dests.map((x) => ({ id: String(x._id), name: x.name })),
      scopes: SCOPES
    });
  },

  async POST(req, res) {
    const admin = await requireFullAdmin(req);
    const d = await db();
    const body = await readJson(req);
    const name = cleanName(body.name);
    const destination_id = await cleanDestination(d, body.destination_id);
    if ((await d.collection('api_keys').countDocuments()) >= MAX_KEYS) throw new HttpError(400, `You can have up to ${MAX_KEYS} API keys. Delete one you no longer use.`);
    const { key_id, key, hash } = newApiKey();
    const doc = { key_id, hash, name, scopes: ['leads:update'], enabled: true, destination_id, created_at: new Date(), created_by: admin.email, use_count: 0 };
    const { insertedId } = await d.collection('api_keys').insertOne(doc);
    const names = new Map(destination_id ? [[String(destination_id), (await d.collection('destinations').findOne({ _id: destination_id })).name]] : []);
    send(res, 201, { api_key: keyToClient({ ...doc, _id: insertedId }, names), key });
  },

  async PATCH(req, res) {
    await requireFullAdmin(req);
    const d = await db();
    const _id = toObjectId(query(req).get('id'));
    const body = await readJson(req);
    const set = {};
    if (body.name !== undefined) set.name = cleanName(body.name);
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'Invalid value for "enabled".');
      set.enabled = body.enabled;
    }
    if (body.destination_id !== undefined) set.destination_id = await cleanDestination(d, body.destination_id);
    if (body.opens_lms !== undefined) {
      if (typeof body.opens_lms !== 'boolean') throw new HttpError(400, 'Invalid value for "opens_lms".');
      set.opens_lms = body.opens_lms;
    }
    if (!Object.keys(set).length) throw new HttpError(400, 'Nothing to update.');
    const r = await d.collection('api_keys').updateOne({ _id }, { $set: { ...set, updated_at: new Date() } });
    if (!r.matchedCount) throw new HttpError(404, 'API key not found.');
    send(res, 200, { ok: true });
  },

  async DELETE(req, res) {
    await requireFullAdmin(req);
    const _id = toObjectId(query(req).get('id'));
    const r = await (await db()).collection('api_keys').deleteOne({ _id });
    if (!r.deletedCount) throw new HttpError(404, 'API key not found.');
    send(res, 200, { ok: true });
  }
});
