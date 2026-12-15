// One-time upgrade for enquiries saved before de-duplication and attribution existed.
//
//   npm run migrate:leads            → dry run: shows what would change, changes nothing
//   npm run migrate:leads -- --apply → merges duplicates (same phone number) and fills in the new fields
//
// Uses MONGODB_URI / MONGODB_DB (and SESSION_SECRET, to sign webhooks) from .env.local or the environment.
// Run it against Atlas the same way as `npm run admin`. Safe to run more than once.
//
// For each phone number the OLDEST enquiry is kept. The others are folded into it (their details go
// into its history, notes are combined, the most advanced status wins) and then deleted. Connected
// tools are told: lead.updated for the kept lead and lead.deleted (reason "merged") for each removed one.
import { db, phoneKey } from '../api/_lib/core.js';
import { emit, leadPayload, deliverDue } from '../api/_lib/events.js';
import { classifyChannel } from '../api/_lib/attribution.js';

const APPLY = process.argv.includes('--apply');
const RANK = { enrolled: 4, contacted: 3, new: 2, not_interested: 1 };
const FIELDS = ['name', 'email', 'city', 'profile', 'plan', 'language', 'message'];

/** Old leads only have `source` (utm_source or referring host); turn it into a touch. */
function legacyTouch(doc) {
  const src = String(doc.source || '').trim();
  const t = { at: doc.created_at || new Date() };
  if (src && src !== 'website') {
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(src)) t.referrer = 'https://' + src + '/';
    else t.utm_source = src;
  }
  t.channel = src ? classifyChannel(t) : 'Unknown';
  return t;
}
const asSubmission = (doc) => (doc.submissions && doc.submissions.length ? doc.submissions : [{
  at: doc.created_at, name: doc.name, email: doc.email, plan: doc.plan, message: doc.message,
  language: doc.language, profile: doc.profile, city: doc.city, page: '', attribution: (doc.attribution && doc.attribution.last_touch) || legacyTouch(doc)
}]);

const d = await db();
const leads = d.collection('leads');
const all = await leads.find().sort({ created_at: 1 }).toArray();
const groups = new Map();
for (const doc of all) {
  const key = doc.phone_key || phoneKey(doc.phone);
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(doc);
}

let toFill = 0, toMerge = 0, removed = 0;
for (const [key, docs] of groups) {
  const keep = docs.find((x) => x.phone_key === key) || docs[0];
  const others = docs.filter((x) => x !== keep);
  const needsFill = !keep.phone_key || !keep.attribution || !keep.submission_count;
  if (!needsFill && !others.length) continue;
  if (needsFill) toFill++;
  if (others.length) {
    toMerge++;
    console.log(`${key}: keep "${keep.name}" (${keep._id}), merge ${others.length}: ${others.map((o) => `"${o.name}" ${o._id}`).join(', ')}`);
  }
  if (!APPLY) continue;

  const ordered = [keep, ...others].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  const latest = ordered[ordered.length - 1];
  const submissions = ordered.flatMap(asSubmission).sort((a, b) => new Date(a.at) - new Date(b.at)).slice(-20);
  const firstTouch = (ordered[0].attribution && ordered[0].attribution.first_touch) || legacyTouch(ordered[0]);
  const lastTouch = (latest.attribution && latest.attribution.last_touch) || legacyTouch(latest);
  const set = {
    phone_key: key,
    status: ordered.reduce((best, x) => ((RANK[x.status] || 0) > (RANK[best] || 0) ? x.status : best), keep.status || 'new'),
    notes: ordered.map((x) => x.notes).filter(Boolean).join('\n---\n').slice(0, 2000),
    submission_count: ordered.reduce((n, x) => n + (x.submission_count || 1), 0),
    submissions,
    attribution: { first_touch: firstTouch, last_touch: lastTouch },
    channel: lastTouch.channel,
    created_at: ordered[0].created_at,
    last_submitted_at: new Date(Math.max(...ordered.map((x) => +new Date(x.last_submitted_at || x.created_at))))
  };
  for (const k of FIELDS) { const v = [...ordered].reverse().map((x) => x[k]).find(Boolean); if (v) set[k] = v; }
  if (others.length) set.updated_at = new Date();

  // Remove the duplicates first, so the unique phone index accepts the kept lead's key.
  if (others.length) await leads.deleteMany({ _id: { $in: others.map((o) => o._id) } });
  try {
    await leads.updateOne({ _id: keep._id }, { $set: set });
  } catch (e) {
    if (e.code === 11000) { console.warn(`  ! ${key}: a new enquiry with this number arrived during the migration. Run it again.`); continue; }
    throw e;
  }
  removed += others.length;
  if (others.length) {
    const after = await leads.findOne({ _id: keep._id });
    await emit('lead.updated', { lead: leadPayload(after), changes: { merged: others.map((o) => String(o._id)) }, changed_by: 'migration' });
    for (const o of others) {
      await emit('lead.deleted', { lead: { id: String(o._id), email: o.email || '', phone: o.phone || '', phone_e164: leadPayload(o).phone_e164 }, reason: 'merged', merged_into: String(keep._id), changed_by: 'migration' });
    }
  }
}

const pl = (n, one, many) => `${n} ${n === 1 ? one : many}`;
console.log(`\n${pl(all.length, 'enquiry', 'enquiries')}, ${pl(groups.size, 'person', 'people')}. ${pl(toMerge, 'person has', 'people have')} duplicates; ${pl(toFill, 'lead needs', 'leads need')} the new fields.`);
if (!APPLY) console.log('Dry run: nothing changed. Run again with --apply to do it.');
else {
  console.log(`Done: ${removed} duplicate enquiries merged.`);
  const sent = await deliverDue({ limit: 500, deadlineMs: 60000 });
  // Let deliveries started in the background finish before exiting
  for (let i = 0; i < 100 && (await d.collection('deliveries').countDocuments({ status: 'sending' })); i++) await new Promise((r) => setTimeout(r, 100));
  if (sent.processed) console.log(`Webhooks: ${sent.delivered} delivered, ${sent.retrying + sent.failed} will be retried by the server.`);
}
process.exit(0);
