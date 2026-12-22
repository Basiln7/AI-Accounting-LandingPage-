// /api/integrations — admin only. Webhook destinations (LMS, CRM, n8n/Make/Zapier…) and their delivery log.
//   GET                               destinations, recent deliveries, event catalogue
//   GET    ?event=evt_…               one event's payload (for the "View payload" button)
//   POST                              add a destination → returns its signing secret ONCE
//   POST   ?action=test&id=…          send a test.ping to one destination and wait for the result
//   POST   ?action=retry&id=…         retry one delivery now (no id: every failed delivery)
//   POST   ?action=run                process the queue now
//   PATCH  ?id=…                      edit name / url / events / enabled; { rotate_secret: true } → new secret
//   DELETE ?id=…                      remove a destination (its pending deliveries are cancelled)
import { handler, send, readJson, db, requireFullAdmin, toObjectId, query, HttpError } from './_lib/core.js';
import {
  EVENT_TYPES, MAX_ATTEMPTS, MAX_DESTINATIONS, emit, deliverDue, kickDue, assertSafeUrl, cleanDestination,
  newSecret, encryptSecret, secretHint
} from './_lib/events.js';

const iso = (d) => (d instanceof Date ? d.toISOString() : d || null);

const destToClient = (x, counts = {}) => ({
  id: String(x._id), type: x.type || 'webhook', name: x.name, url: x.url, events: x.events, enabled: x.enabled,
  secret_hint: x.secret_hint, created_at: iso(x.created_at), updated_at: iso(x.updated_at),
  last_success_at: iso(x.last_success_at), last_failure_at: iso(x.last_failure_at),
  last_error: x.last_error || '', consecutive_failures: x.consecutive_failures || 0,
  pending: counts.pending || 0, failed: counts.failed || 0
});

const deliveryToClient = (x, names) => ({
  id: String(x._id), event_id: x.event_id, event_type: x.event_type,
  destination_id: String(x.destination_id), destination: names.get(String(x.destination_id)) || '(deleted)',
  status: x.status, attempts: x.attempts || 0, max_attempts: MAX_ATTEMPTS,
  last_status: x.last_status || 0, last_error: x.last_error || '', response_snippet: x.response_snippet || '',
  duration_ms: x.duration_ms ?? null, next_at: x.status === 'pending' ? iso(x.next_at) : null,
  created_at: iso(x.created_at), last_attempt_at: iso(x.last_attempt_at), delivered_at: iso(x.delivered_at)
});

async function overview(d) {
  const [dests, deliveries, counts] = await Promise.all([
    d.collection('destinations').find().sort({ created_at: 1 }).toArray(),
    d.collection('deliveries').find().sort({ created_at: -1, _id: -1 }).limit(100).toArray(),
    d.collection('deliveries').aggregate([
      { $match: { status: { $in: ['pending', 'sending', 'failed'] } } },
      { $group: { _id: { dest: '$destination_id', status: '$status' }, n: { $sum: 1 } } }
    ]).toArray()
  ]);
  const byDest = new Map();
  for (const c of counts) {
    const k = String(c._id.dest);
    const o = byDest.get(k) || {};
    const s = c._id.status === 'sending' ? 'pending' : c._id.status;
    o[s] = (o[s] || 0) + c.n;
    byDest.set(k, o);
  }
  const names = new Map(dests.map((x) => [String(x._id), x.name]));
  return {
    events: EVENT_TYPES,
    destinations: dests.map((x) => destToClient(x, byDest.get(String(x._id)))),
    deliveries: deliveries.map((x) => deliveryToClient(x, names))
  };
}

export default handler({
  async GET(req, res) {
    await requireFullAdmin(req);
    kickDue();
    const d = await db();
    const eventId = query(req).get('event');
    if (eventId) {
      if (!/^evt_[a-f0-9]{24}$/.test(eventId)) throw new HttpError(400, 'Invalid event id.');
      const ev = await d.collection('events').findOne({ _id: eventId });
      if (!ev) throw new HttpError(404, 'Event not found (events are kept for 90 days).');
      return send(res, 200, { id: ev._id, type: ev.type, version: ev.version, timestamp: iso(ev.created_at), data: ev.data });
    }
    send(res, 200, await overview(d));
  },

  async POST(req, res) {
    const admin = await requireFullAdmin(req);
    const d = await db();
    const q = query(req);
    const action = q.get('action');

    if (action === 'test') {
      const _id = toObjectId(q.get('id'));
      const dest = await d.collection('destinations').findOne({ _id });
      if (!dest) throw new HttpError(404, 'Destination not found.');
      const { deliveryIds } = await emit('test.ping', { message: 'Test from The Ai Accounting admin panel. If you can read this, the connection works.', sent_by: admin.email }, { destinationId: _id });
      await deliverDue({ only: deliveryIds, limit: 1, deadlineMs: 12000 });
      const delivery = await d.collection('deliveries').findOne({ _id: deliveryIds[0] });
      return send(res, 200, { delivery: deliveryToClient(delivery, new Map([[String(_id), dest.name]])) });
    }

    if (action === 'retry') {
      const id = q.get('id');
      const filter = id ? { _id: toObjectId(id), status: { $in: ['failed', 'pending'] } } : { status: 'failed', event_type: { $ne: 'test.ping' } };
      const ids = (await d.collection('deliveries').find(filter, { projection: { _id: 1 } }).limit(200).toArray()).map((x) => x._id);
      if (id && !ids.length) throw new HttpError(404, 'Nothing to retry (already delivered or not found).');
      // A manual retry gets one more attempt even if the automatic ones are used up.
      await d.collection('deliveries').updateMany({ _id: { $in: ids } }, [{ $set: { status: 'pending', next_at: '$$NOW', attempts: { $min: [{ $ifNull: ['$attempts', 0] }, MAX_ATTEMPTS - 1] } } }]);
      const result = await deliverDue({ only: ids, limit: ids.length, deadlineMs: 25000 });
      return send(res, 200, { queued: ids.length, ...result });
    }

    if (action === 'run') return send(res, 200, await deliverDue({ limit: 50, deadlineMs: 25000 }));
    if (action) throw new HttpError(400, 'Unknown action.');

    const dest = cleanDestination(await readJson(req));
    await assertSafeUrl(dest.url);
    if ((await d.collection('destinations').countDocuments()) >= MAX_DESTINATIONS) throw new HttpError(400, `You can add up to ${MAX_DESTINATIONS} destinations.`);
    const secret = newSecret();
    const doc = {
      type: 'webhook', enabled: true, ...dest,
      secret_enc: encryptSecret(secret), secret_hint: secretHint(secret),
      created_at: new Date(), created_by: admin.email, consecutive_failures: 0
    };
    const { insertedId } = await d.collection('destinations').insertOne(doc);
    send(res, 201, { destination: destToClient({ ...doc, _id: insertedId }), secret });
  },

  async PATCH(req, res) {
    await requireFullAdmin(req);
    const d = await db();
    const _id = toObjectId(query(req).get('id'));
    const body = await readJson(req);
    const set = cleanDestination(body, { partial: true });
    if (set.url) await assertSafeUrl(set.url);
    let secret;
    if (body.rotate_secret === true) {
      secret = newSecret();
      set.secret_enc = encryptSecret(secret);
      set.secret_hint = secretHint(secret);
    }
    if (!Object.keys(set).length) throw new HttpError(400, 'Nothing to update.');
    if (set.enabled === true) set.consecutive_failures = 0;
    const after = await d.collection('destinations').findOneAndUpdate({ _id }, { $set: { ...set, updated_at: new Date() } }, { returnDocument: 'after' });
    if (!after) throw new HttpError(404, 'Destination not found.');
    send(res, 200, { destination: destToClient(after), ...(secret ? { secret } : {}) });
  },

  async DELETE(req, res) {
    await requireFullAdmin(req);
    const d = await db();
    const _id = toObjectId(query(req).get('id'));
    const r = await d.collection('destinations').deleteOne({ _id });
    if (!r.deletedCount) throw new HttpError(404, 'Destination not found.');
    await d.collection('deliveries').updateMany({ destination_id: _id, status: { $in: ['pending', 'sending'] } }, { $set: { status: 'failed', last_error: 'Destination was deleted.' } });
    send(res, 200, { ok: true });
  }
});
