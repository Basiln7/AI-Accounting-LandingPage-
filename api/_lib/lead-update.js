// One way to change an enquiry's status or notes, used by the admin panel (PATCH /api/leads) and by
// other software through an API key (POST /api/inbound), and after an online payment (payments.js).
// All get the same side effects:
//   lead.updated event → webhooks, and on Enrolled: student.enrolled event (LMS) + emails.
import { db, HttpError } from './core.js';
import { emit, leadPayload } from './events.js';
import { notifyLead } from './mail.js';
import { grantForLead, lmsPlan } from './lms.js';

export const NOTES_MAX = 2000;

/** Two email addresses were given with one phone number (api/leads.js): the course must not go to the wrong person. */
export const assertEmailChecked = (lead) => {
  if (lead.email_check) throw new HttpError(409, 'This phone number was used with different email addresses. Open Details, ask the student which one is theirs, and choose it there first.');
};

/**
 * @param {ObjectId} _id
 * @param {{status?: string, notes?: string}} patch   notes replaces the notes
 * @param {object} actor  { label, via: 'admin'|'api'|'payment', key_id?, key_name?, skipDestinationId?, payment?, opensLms? }
 *   opensLms    this app opens the LMS account of whoever it marks Enrolled (a setting on its card in Admin →
 *               Integrations), after its own payment rule: so we don't, and the welcome email says what comes
 * @param {object} opts   { appendNote?: string, occurredAt?: Date }
 *   appendNote  adds a line to the notes instead of replacing them
 *   occurredAt  when the change happened in the other system: an older change than the last
 *               status change here is skipped (out-of-order delivery), and reported as stale
 * @returns {{ lead: object, changes: object, stale: boolean }}
 */
export async function updateLead(_id, patch, actor, { appendNote = '', occurredAt = null } = {}) {
  const col = (await db()).collection('leads');
  const opensLms = actor.via === 'api' && actor.opensLms === true;
  // Compare-and-set: the write only succeeds if status and notes are still what we read,
  // so two changes at the same moment (admin + CRM) never overwrite each other's notes.
  for (let attempt = 0; attempt < 8; attempt++) {
    const before = await col.findOne({ _id }, { projection: { ip_hash: 0 } });
    if (!before) throw new HttpError(404, 'Enquiry not found.');
    const now = new Date();
    const set = {};
    const changes = {};
    let stale = false;

    const current = before.status || 'new';
    if (patch.status !== undefined && patch.status !== current) {
      const lastChange = before.status_changed_at || null;
      if (occurredAt && lastChange && occurredAt < lastChange) stale = true;
      else {
        if (patch.status === 'enrolled' && actor.via !== 'payment') assertEmailChecked(before);
        set.status = patch.status;
        set.status_changed_at = now;
        changes.status = { from: current, to: patch.status };
        // Who opens their LMS account, for the Enquiries screen. Enrolled again by someone else: no longer that app.
        if (patch.status === 'enrolled' && (opensLms || before.lms_opened_by)) set.lms_opened_by = opensLms ? actor.key_name : null;
      }
    }
    let notes = patch.notes !== undefined ? patch.notes : before.notes || '';
    if (appendNote && !stale) notes = (notes ? notes + '\n' : '') + appendNote;
    if (notes.length > NOTES_MAX) notes = '…' + notes.slice(notes.length - NOTES_MAX + 1);   // keep the newest lines
    if (notes !== (before.notes || '')) { set.notes = notes; changes.notes = true; }

    if (!Object.keys(set).length) return { lead: leadPayload(before), changes, stale };

    set.updated_at = now;
    const r = await col.updateOne(
      { _id, status: before.status ?? null, notes: before.notes ?? null, ...(set.status === 'enrolled' && actor.via !== 'payment' ? { email_check: null } : {}) },
      { $set: set });
    if (r.matchedCount === 0) continue;   // changed in between: read again and redo

    const lead = leadPayload({ ...before, ...set });
    const api = actor.via === 'api' ? { changed_via: { type: 'api', key_id: actor.key_id, key_name: actor.key_name } } : {};
    const opts = { skipDestinationId: actor.skipDestinationId || null };
    await emit('lead.updated', { lead, changes, changed_by: actor.label, ...api }, opts);
    // Marking someone Enrolled is the signal for the LMS to create their account (unless the other app does that itself).
    if (changes.status && changes.status.to === 'enrolled') {
      await emit('student.enrolled', { lead, plan: lead.plan, enrolled_via: actor.via, changed_by: actor.label, ...api, ...(actor.payment ? { payment: actor.payment } : {}) }, opts);
      // Open the course in the LMS. A payment has done this already (payments.js).
      if (actor.via !== 'payment' && !opensLms && lmsPlan(before.plan)) await grantForLead(before, actor.label).catch((e) => console.error('[lms] could not queue:', e.message));
      notifyLead('enrolled', lead, { payment: actor.payment, lmsByApp: opensLms });   // team email + the student's welcome email (sent once)
    }
    return { lead, changes, stale };
  }
  throw new HttpError(409, 'The enquiry is being changed by someone else right now. Try again.');
}
