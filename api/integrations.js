// /api/integrations — admin only. Webhook destinations (LMS, CRM, n8n/Make/Zapier…) and their delivery log.
//   GET                               destinations, recent deliveries, event catalogue
//   GET    ?event=evt_…               one event's payload (for the "View payload" button)
//   POST                              add a destination → returns its signing secret ONCE
//   POST   { …, code: "aial_…" }      connect with an AIA Link code (docs/AIA-LINK.md): the other app's admin
//                                     must approve first, so it is saved pending and off, and no secret is shown
//   POST   ?action=check&id=…         ask a pending connection's app for its decision now
//   POST   ?action=test&id=…          send a test.ping to one destination and wait for the result
//   POST   ?action=retry&id=…         retry one delivery now (no id: every failed delivery)
//   POST   ?action=run                process the queue now
//   PATCH  ?id=…                      edit name / url / events / enabled; { rotate_secret: true } → new secret
//   DELETE ?id=…                      remove a destination (its pending deliveries are cancelled)
import { handler, send, readJson, db, requireFullAdmin, toObjectId, query, HttpError, siteOrigin } from './_lib/core.js';
import { CODE_RE, requestLink, checkPendingLinks, cancelLink } from './_lib/link.js';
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
  link: x.link ? {
    status: x.link.status, receiver_name: x.link.receiver_name || '', message: x.link.message || '',
    requested_at: iso(x.link.requested_at), checked_at: iso(x.link.checked_at), approved_at: iso(x.link.approved_at)
  } : null,
  pending: counts.pending || 0, failed: counts.failed || 0, held: counts.held || 0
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
      { $match: { status: { $in: ['pending', 'sending', 'failed', 'held'] } } },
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
    // Waiting for another app's approval: ask it (at most every 15 s), so the page shows the decision
    await checkPendingLinks({ minAgeMs: 15e3, limit: 5 }).catch((e) => console.error('[link]', e.message));
    send(res, 200, await overview(d));
  },

  async POST(req, res) {
    const admin = await requireFullAdmin(req);
    const d = await db();
    const q = query(req);
    const action = q.get('action');

    if (action === 'check') {
      const _id = toObjectId(q.get('id'));
      await checkPendingLinks({ ids: [_id] });
      const dest = await d.collection('destinations').findOne({ _id });
      if (!dest) throw new HttpError(404, 'Destination not found.');
      return send(res, 200, { destination: destToClient(dest) });
    }

    if (action === 'test') {
      const _id = toObjectId(q.get('id'));
      const dest = await d.collection('destinations').findOne({ _id });
      if (!dest) throw new HttpError(404, 'Destination not found.');
      if (dest.link && dest.link.status !== 'active') throw new HttpError(409, 'Not approved yet: nothing can be sent until the other app’s admin approves.');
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

    const body = await readJson(req);
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    if (code && !CODE_RE.test(code)) throw new HttpError(400, 'That connection code doesn’t look right: it starts with aial_ and is 37 characters long. Copy it again.');
    // With a code the name may be left empty: the other app tells us its name
    const dest = cleanDestination(code && !String(body.name || '').trim() ? { ...body, name: 'Connected app' } : body);
    await assertSafeUrl(dest.url);
    if ((await d.collection('destinations').countDocuments()) >= MAX_DESTINATIONS) throw new HttpError(400, `You can add up to ${MAX_DESTINATIONS} destinations.`);

    if (code) {
      const r = await requestLink({ url: dest.url, code, events: dest.events, site: siteOrigin(req) });
      const now = new Date();
      const doc = {
        type: 'webhook', ...dest,
        name: String(body.name || '').trim() ? dest.name : r.receiver_name || new URL(dest.url).hostname,
        enabled: r.status === 'active',
        secret_enc: encryptSecret(r.secret), secret_hint: secretHint(r.secret),
        link: { status: r.status, receiver_name: r.receiver_name, message: r.message, requested_at: now, checked_at: now, ...(r.status === 'active' ? { approved_at: now } : {}) },
        created_at: now, created_by: admin.email, consecutive_failures: 0
      };
      const { insertedId } = await d.collection('destinations').insertOne(doc);
      return send(res, 201, { destination: destToClient({ ...doc, _id: insertedId }) });
    }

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
    const current = await d.collection('destinations').findOne({ _id }, { projection: { link: 1, url: 1 } });
    if (!current) throw new HttpError(404, 'Destination not found.');
    if (current.link) {
      // The other app approved this URL, these events and this secret: changing them means connecting again
      if (set.url && set.url !== current.url) throw new HttpError(400, 'A connected app’s URL can’t be changed. Remove it and connect again with a new code.');
      if (set.events) throw new HttpError(400, 'The other app approved these events. To send different ones, remove it and connect again with a new code.');
      if (body.rotate_secret === true) throw new HttpError(400, 'A connected app’s secret can’t be changed here. Remove it and connect again with a new code.');
      if (set.enabled === true && current.link.status !== 'active') throw new HttpError(409, 'It can be turned on only after the other app’s admin approves.');
    }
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
    const dest = await d.collection('destinations').findOne({ _id });
    if (!dest) throw new HttpError(404, 'Destination not found.');
    // Tell a connected app we're gone (best effort; it would learn on its own otherwise)
    if (dest.link && ['pending', 'active'].includes(dest.link.status)) await cancelLink(dest);
    const r = await d.collection('destinations').deleteOne({ _id });
    if (!r.deletedCount) throw new HttpError(404, 'Destination not found.');
    await d.collection('deliveries').updateMany({ destination_id: _id, status: { $in: ['pending', 'sending', 'held'] } }, { $set: { status: 'failed', last_error: 'Destination was deleted.' } });
    send(res, 200, { ok: true });
  }
});
