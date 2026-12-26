// /api/leads
//   POST            public  — enquiry form submission (one lead per phone number: repeats are merged)
//   GET             admin   — list enquiries (newest first)
//   PATCH  ?id=...  admin   — update status / notes (other software: POST /api/inbound with an API key)
//   DELETE ?id=...  admin   — delete an enquiry
// Each change also emits an integration event (lead.created, lead.updated,
// student.enrolled, lead.deleted) that is sent to the configured webhooks, and an email
// notification when SMTP is set up (Site settings → Email notifications).
import { handler, send, readJson, db, requireAdmin, cleanLead, cleanPatch, toObjectId, query, ipHash, phoneKey, HttpError } from './_lib/core.js';
import { emit, leadPayload, kickDue } from './_lib/events.js';
import { cleanAttribution, sourceLabel } from './_lib/attribution.js';
import { notifyLead, MAIL_LOG } from './_lib/mail.js';
import { updateLead } from './_lib/lead-update.js';
import { razorpayConfig } from './_lib/razorpay.js';
import { checkoutTicket, paymentsByLead } from './_lib/payments.js';
import { accessByLead, lmsConfig } from './_lib/lms.js';

const PER_IP_LIMIT = 5;          // enquiries…
const WINDOW_MS = 10 * 60 * 1000; // …per 10 minutes from one IP
const HISTORY_MAX = 20;           // submissions kept per lead
// Fields a repeat enquiry may update. Empty values never erase what we already have.
const MERGE_FIELDS = ['name', 'email', 'city', 'profile', 'plan', 'language', 'message'];

const isoDeep = (v) => (v instanceof Date ? v.toISOString() : Array.isArray(v) ? v.map(isoDeep)
  : v && typeof v === 'object' && v.constructor === Object ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, isoDeep(x)])) : v);
const toClient = ({ _id, ip_hash, phone_key, ...rest }) => ({
  id: String(_id), ...isoDeep(rest),
  submission_count: rest.submission_count || 1,
  last_submitted_at: isoDeep(rest.last_submitted_at || rest.created_at)
});

/** Saves a new lead, or merges into the existing lead with the same phone number. */
const WEAK_CHANNELS = new Set(['Direct', 'Unknown']);

async function saveEnquiry(leads, lead, attribution, now) {
  const key = phoneKey(lead.phone);
  const last = attribution.last_touch;
  const submission = {
    at: now, name: lead.name, email: lead.email, plan: lead.plan, message: lead.message,
    language: lead.language, profile: lead.profile, city: lead.city, page: attribution.page, attribution: last
  };

  for (let tryNo = 0; tryNo < 3; tryNo++) {
    // 1. New person? Insert. The unique phone_key index rejects it if this number already exists.
    const doc = {
      ...lead, phone_key: key, status: 'new', notes: '',
      source: sourceLabel(last), channel: last.channel,
      attribution: { first_touch: attribution.first_touch, last_touch: last },
      submissions: [submission], submission_count: 1,
      created_at: now, last_submitted_at: now
    };
    try {
      const { insertedId } = await leads.insertOne(doc);
      return { created: true, after: { ...doc, _id: insertedId } };
    } catch (e) {
      if (e.code !== 11000) throw e;
    }

    // 2. Known person: update in one atomic step and keep their history.
    // A repeat visit with no known source (typed the address, another phone or browser) must not
    // erase the ad or link that brought them earlier: "last non-direct touch", as GA4 does.
    const weak = WEAK_CHANNELS.has(last.channel);
    const set = { last_submitted_at: now, updated_at: now };
    if (!weak) Object.assign(set, { source: sourceLabel(last), channel: last.channel, 'attribution.last_touch': last });
    for (const k of MERGE_FIELDS) if (lead[k]) set[k] = lead[k];
    const before = await leads.findOneAndUpdate(
      { phone_key: key },
      { $set: set, $inc: { submission_count: 1 }, $push: { submissions: { $each: [submission], $slice: -HISTORY_MAX } } },
      { returnDocument: 'before' }
    );
    if (!before) continue; // deleted between the two steps: try inserting again

    const extra = {};
    if (!before.attribution || !before.attribution.first_touch) extra['attribution.first_touch'] = attribution.first_touch;
    if (weak && !(before.attribution && before.attribution.last_touch)) Object.assign(extra, { source: sourceLabel(last), channel: last.channel, 'attribution.last_touch': last });
    // Someone marked "not interested" who comes back is a new opportunity again
    if (before.status === 'not_interested') Object.assign(extra, { status: 'new', status_changed_at: now });
    if (Object.keys(extra).length) await leads.updateOne({ _id: before._id }, { $set: extra });
    const after = await leads.findOne({ _id: before._id });
    return { created: false, before, after };
  }
  throw new HttpError(503, 'Please try again.');
}

export default handler({
  async POST(req, res) {
    const body = await readJson(req);
    // Honeypot: bots fill the hidden "company" field. Pretend success, store nothing.
    if (String(body.company || '').trim()) return send(res, 201, { ok: true });

    const lead = cleanLead(body);
    const attribution = cleanAttribution(body.attribution);
    const d = await db();
    const hits = d.collection('form_hits');
    const key = ipHash(req);
    const now = new Date();
    const recent = await hits.countDocuments({ key, at: { $gt: new Date(now.getTime() - WINDOW_MS) } });
    if (recent >= PER_IP_LIMIT) throw new HttpError(429, 'Too many enquiries. Please call or WhatsApp us instead.');
    await hits.insertOne({ key, at: now });

    // "Pay and enrol" instead of "Call me back": the answer carries a ticket for the checkout (api/payments.js)
    const pay = body.pay === true && !!lead.email && razorpayConfig().enabled;
    const r = await saveEnquiry(d.collection('leads'), lead, attribution, now);
    if (r.created) {
      const payload = leadPayload(r.after);
      await emit('lead.created', { lead: payload });
      notifyLead('new_lead', payload, { paying: pay });   // email the team (Site settings → Email notifications)
    } else {
      const changes = {
        resubmitted: { count: r.after.submission_count, channel: attribution.last_touch.channel },
        fields: MERGE_FIELDS.filter((k) => lead[k] && lead[k] !== (r.before[k] || ''))
      };
      if (r.before.status !== r.after.status) changes.status = { from: r.before.status, to: r.after.status };
      const payload = leadPayload(r.after);
      await emit('lead.updated', { lead: payload, changes, changed_by: 'website' });
      notifyLead('repeat_lead', payload, { paying: pay });
    }
    // Same answer either way, so nobody can use the form to find out whether a number is already registered.
    send(res, 201, { ok: true, ...(pay ? { checkout: checkoutTicket(r.after._id, lead) } : {}) });
  },

  async GET(req, res) {
    await requireAdmin(req);
    kickDue();
    const [rows, paid, access] = await Promise.all([
      (await db()).collection('leads')
        .find({}, { projection: { ip_hash: 0 } })
        .sort({ last_submitted_at: -1, created_at: -1 })
        .limit(5000)
        .toArray(),
      paymentsByLead(),
      accessByLead()
    ]);
    const lmsOn = lmsConfig().enabled;
    send(res, 200, rows.map((l) => ({ ...toClient(l), payments: paid.get(String(l._id)) || [],
      // null: nothing to say (no LMS, or not a student). state 'none': Enrolled, but the course was never opened from here
      lms: access.get(String(l._id)) || (lmsOn && l.status === 'enrolled' ? { state: 'none' } : null)
    })));
  },

  async PATCH(req, res) {
    const admin = await requireAdmin(req);
    const _id = toObjectId(query(req).get('id'));
    const patch = cleanPatch(await readJson(req));
    // Same code path as other software changing a lead (api/inbound.js): events, LMS, emails
    await updateLead(_id, patch, { label: admin.email, via: 'admin' });
    send(res, 200, { ok: true });
  },

  async DELETE(req, res) {
    const admin = await requireAdmin(req);
    const _id = toObjectId(query(req).get('id'));
    const gone = await (await db()).collection('leads').findOneAndDelete({ _id });
    if (!gone) throw new HttpError(404, 'Enquiry not found.');
    await (await db()).collection(MAIL_LOG).deleteMany({ lead_id: _id }).catch(() => {});   // their emails in the mail log go too
    // Finished access requests go too; those of a payment stay with it (a refund still has to close the course)
    await (await db()).collection('lms_access').deleteMany({ lead_id: _id, payment: null, status: { $in: ['done', 'failed', 'cancelled'] } }).catch(() => {});
    // Only identifiers: enough for a CRM to find and erase its copy.
    await emit('lead.deleted', { lead: { id: String(gone._id), email: gone.email || '', phone: gone.phone || '', phone_e164: leadPayload(gone).phone_e164 }, changed_by: admin.email });
    send(res, 200, { ok: true });
  }
});
