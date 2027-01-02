// /api/links — admin only. This website as a RECEIVER of AIA Link connections (docs/AIA-LINK.md).
//   GET                          links (invited, pending, active, closed), what this site accepts, destinations
//   POST   { name }              new link → { link, url, code }; the code is returned ONCE
//   POST   ?action=approve&id=   a pending request → active: its events are accepted from now on
//   POST   ?action=reject&id=    a pending request → rejected: the other app is told on its next check
//   POST   ?action=disconnect&id=  active → revoked: later events get 410 Gone, so the other app stops
//   POST   ?action=new-code&id=  a fresh code for a link nobody has used yet
//   PATCH  ?id=  { name?, reply_destination_id?, opens_lms? }   opens_lms: that app opens the LMS accounts itself
//   DELETE ?id=                  remove a link that is not active
import { handler, send, readJson, db, requireFullAdmin, query, HttpError, ObjectId, siteOrigin } from './_lib/core.js';
import { ACCEPTS, LINK_ID_RE, MAX_LINKS, newInvite, linkUrl, linkToClient, effectiveStatus, findReplyDestination } from './_lib/link.js';

const cleanName = (v) => {
  const name = String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 60);
  if (!name) throw new HttpError(400, 'Name the app you will connect, e.g. "Sales CRM".');
  return name;
};
const linkId = (req) => {
  const id = query(req).get('id') || '';
  if (!LINK_ID_RE.test(id)) throw new HttpError(400, 'Invalid connection id.');
  return id;
};

async function overview(d, req) {
  const [links, dests] = await Promise.all([
    d.collection('links').find().sort({ created_at: 1 }).toArray(),
    d.collection('destinations').find({}, { projection: { name: 1 } }).sort({ created_at: 1 }).toArray()
  ]);
  const names = new Map(dests.map((x) => [String(x._id), x.name]));
  const origin = siteOrigin(req);
  return {
    links: links.map((x) => linkToClient(x, origin, names)),
    accepts: ACCEPTS,
    destinations: dests.map((x) => ({ id: String(x._id), name: x.name }))
  };
}

export default handler({
  async GET(req, res) {
    await requireFullAdmin(req);
    send(res, 200, await overview(await db(), req));
  },

  async POST(req, res) {
    const admin = await requireFullAdmin(req);
    const d = await db();
    const col = d.collection('links');
    const action = query(req).get('action');
    const origin = siteOrigin(req);

    if (!action) {
      const name = cleanName((await readJson(req)).name);
      if ((await col.countDocuments({ status: { $in: ['invited', 'pending', 'active'] } })) >= MAX_LINKS) {
        throw new HttpError(400, `You can have up to ${MAX_LINKS} connections. Delete one you no longer use.`);
      }
      const inv = newInvite();
      const doc = { _id: inv.id, name, status: 'invited', code_hash: inv.code_hash, code_expires_at: inv.code_expires_at, bad_codes: 0, created_at: new Date(), created_by: admin.email };
      await col.insertOne(doc);
      return send(res, 201, { link: linkToClient(doc, origin), url: linkUrl(origin, inv.id), code: inv.code });
    }

    const id = linkId(req);
    const link = await col.findOne({ _id: id });
    if (!link) throw new HttpError(404, 'Connection not found.');
    const status = effectiveStatus(link);
    const now = new Date();
    const decide = async (from, to, extra = {}) => {
      if (!from.includes(status)) throw new HttpError(409, `This connection is ${status}, so it can't be changed that way. Refresh the page.`);
      const r = await col.updateOne({ _id: id, status: link.status }, { $set: { status: to, decided_at: now, decided_by: admin.email, ...extra } });
      if (!r.modifiedCount) throw new HttpError(409, 'It changed in the meantime. Refresh the page.');
    };

    if (action === 'approve') {
      // Don't echo its own changes back: our destination on the same site as the sender, if any
      const reply = link.reply_destination_id || await findReplyDestination(d, link.sender && link.sender.site);
      await decide(['pending'], 'active', { reply_destination_id: reply || null });
    } else if (action === 'reject') {
      await decide(['pending'], 'rejected');
    } else if (action === 'disconnect') {
      await decide(['active', 'pending'], 'revoked');
    } else if (action === 'new-code') {
      if (status !== 'invited') throw new HttpError(409, 'This URL was already used by an app. Make a new connection instead.');
      const inv = newInvite();
      await col.updateOne({ _id: id }, { $set: { code_hash: inv.code_hash, code_expires_at: inv.code_expires_at, bad_codes: 0, updated_at: now } });
      const after = await col.findOne({ _id: id });
      return send(res, 200, { link: linkToClient(after, origin), url: linkUrl(origin, id), code: inv.code });
    } else {
      throw new HttpError(400, 'Unknown action.');
    }
    send(res, 200, { link: linkToClient(await col.findOne({ _id: id }), origin) });
  },

  async PATCH(req, res) {
    await requireFullAdmin(req);
    const d = await db();
    const id = linkId(req);
    const body = await readJson(req);
    const set = {};
    if (body.name !== undefined) set.name = cleanName(body.name);
    if (body.reply_destination_id !== undefined) {
      const v = body.reply_destination_id;
      if (v === '' || v == null) set.reply_destination_id = null;
      else {
        if (typeof v !== 'string' || !ObjectId.isValid(v)) throw new HttpError(400, 'Invalid destination.');
        const dest = await d.collection('destinations').findOne({ _id: new ObjectId(v) }, { projection: { _id: 1 } });
        if (!dest) throw new HttpError(400, 'That destination no longer exists.');
        set.reply_destination_id = dest._id;
      }
    }
    if (body.opens_lms !== undefined) {
      if (typeof body.opens_lms !== 'boolean') throw new HttpError(400, 'Invalid value for "opens_lms".');
      set.opens_lms = body.opens_lms;
    }
    if (!Object.keys(set).length) throw new HttpError(400, 'Nothing to update.');
    const r = await d.collection('links').updateOne({ _id: id }, { $set: { ...set, updated_at: new Date() } });
    if (!r.matchedCount) throw new HttpError(404, 'Connection not found.');
    send(res, 200, { ok: true });
  },

  async DELETE(req, res) {
    await requireFullAdmin(req);
    const d = await db();
    const id = linkId(req);
    const link = await d.collection('links').findOne({ _id: id });
    if (!link) throw new HttpError(404, 'Connection not found.');
    if (effectiveStatus(link) === 'active') throw new HttpError(409, 'Disconnect it first, so the other app is told to stop sending.');
    await d.collection('links').deleteOne({ _id: id });
    send(res, 200, { ok: true });
  }
});
