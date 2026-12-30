// /api/lms — course access in the LMS (see _lib/lms.js and docs/LMS-CONNECTION.md)
//   GET                        full admin — is it connected, how many are waiting or failed
//   POST ?action=test          full admin — checks the address and the key; changes nothing in the LMS
//   POST ?action=give&lead=…   any login  — open the course for an Enrolled student, or try again
//                              (the same people can already do this by marking someone Enrolled)
//   POST ?action=link&lead=…   any login  — a link to send the student: choose a password and start (3 days)
import { handler, send, db, requireAdmin, requireFullAdmin, toObjectId, query, HttpError } from './_lib/core.js';
import { lmsConfig, lmsProblem, lmsOverview, testLms, grantForLead, deliverLms, accessToClient, entryForLead } from './_lib/lms.js';
import { assertEmailChecked } from './_lib/lead-update.js';

export default handler({
  async GET(req, res) {
    await requireFullAdmin(req);
    send(res, 200, await lmsOverview());
  },

  async POST(req, res) {
    const q = query(req);
    const action = q.get('action');
    if (action === 'test') {
      await requireFullAdmin(req);
      return send(res, 200, await testLms());
    }
    if (action === 'give') {
      const admin = await requireAdmin(req);
      if (!lmsConfig().enabled) throw new HttpError(400, lmsProblem() || 'The LMS is not connected yet.');
      const d = await db();
      const lead = await d.collection('leads').findOne({ _id: toObjectId(q.get('lead')) });
      if (!lead) throw new HttpError(404, 'Enquiry not found.');
      if (lead.status !== 'enrolled') throw new HttpError(409, 'Mark them Enrolled first.');
      assertEmailChecked(lead);
      if (!lead.email) throw new HttpError(400, 'This enquiry has no email address, and the LMS needs one for the login.');
      const row = await grantForLead(lead, admin.email);
      await deliverLms({ only: [row._id], limit: 1, deadlineMs: 15000 });
      // The background send may have taken it a moment earlier: give it time to finish
      const c = d.collection('lms_access');
      let now = await c.findOne({ _id: row._id });
      for (let i = 0; i < 40 && now.status === 'sending'; i++) { await new Promise((r) => setTimeout(r, 250)); now = await c.findOne({ _id: row._id }); }
      return send(res, 200, { lms: accessToClient(now) });
    }
    if (action === 'link') {
      const admin = await requireAdmin(req);
      const lead = await (await db()).collection('leads').findOne({ _id: toObjectId(q.get('lead')) });
      if (!lead) throw new HttpError(404, 'Enquiry not found.');
      if (lead.status !== 'enrolled') throw new HttpError(409, 'Mark them Enrolled first.');
      assertEmailChecked(lead);
      const link = await entryForLead(lead);
      console.log(`[lms] ${admin.email} asked for a login link for enquiry ${lead._id}`);
      return send(res, 200, link);
    }
    throw new HttpError(400, 'Unknown action.');
  }
});
