// /api/email — admin only. SMTP settings for email notifications (Site settings tab).
//   GET                    the settings (the password is never returned: has_password only)
//   GET ?logs=1[&status=sent|failed|skipped][&before=<ISO time>]   the mail log, newest first, 50 at a time
//   PUT                    save them. A blank password keeps the saved one; { clear_password: true } removes it.
//   POST ?action=test      send a test email with the values in the form (not yet saved is fine),
//                          to { to } or else the first notification address or your own login email.
//                          { kind: 'thanks' | 'welcome' } sends a sample of the student's email instead.
import { handler, send, readJson, db, requireFullAdmin, query, HttpError, EMAIL_RE, normEmail } from './_lib/core.js';
import { leadPayload } from './_lib/events.js';
import { SMTP_ID, NOTIFY_KEYS, STUDENT_KEYS, SECURITY, smtpDoc, smtpToClient, cleanSmtp, sendMail, testMail, siteUrlFrom, studentMailFor, siteSettings, SAMPLE_LEAD, MAIL_LOG, MAIL_KINDS, mailLogToClient } from './_lib/mail.js';

const LOG_PAGE = 50;
const STATUSES = ['sent', 'failed', 'skipped'];

async function mailLogs(q) {
  const col = (await db()).collection(MAIL_LOG);
  const filter = {};
  const status = q.get('status');
  if (status) {
    if (!STATUSES.includes(status)) throw new HttpError(400, 'Unknown status.');
    filter.status = status;
  }
  const before = q.get('before');
  if (before) {
    const d = new Date(before);
    if (isNaN(d)) throw new HttpError(400, 'Invalid date.');
    filter.at = { $lt: d };
  }
  const since = new Date(Date.now() - 7 * 86400000);
  const [rows, counts] = await Promise.all([
    col.find(filter).sort({ at: -1 }).limit(LOG_PAGE + 1).toArray(),
    col.aggregate([{ $match: { at: { $gte: since } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]).toArray()
  ]);
  const week = Object.fromEntries(STATUSES.map((k) => [k, 0]));
  counts.forEach((c) => { if (c._id in week) week[c._id] = c.n; });
  return { logs: rows.slice(0, LOG_PAGE).map(mailLogToClient), more: rows.length > LOG_PAGE, week, kinds: MAIL_KINDS };
}

export default handler({
  async GET(req, res) {
    await requireFullAdmin(req);
    if (query(req).get('logs')) return send(res, 200, await mailLogs(query(req)));
    send(res, 200, { smtp: smtpToClient(await smtpDoc()), notify_keys: NOTIFY_KEYS, student_keys: STUDENT_KEYS, security: SECURITY });
  },

  async PUT(req, res) {
    const admin = await requireFullAdmin(req);
    const prev = await smtpDoc();
    const s = cleanSmtp(await readJson(req), prev);
    const after = await (await db()).collection('settings').findOneAndUpdate(
      { _id: SMTP_ID },
      { $set: { ...s, ...(siteUrlFrom(req) ? { site_url: siteUrlFrom(req) } : {}), updated_at: new Date(), updated_by: admin.email } },
      { upsert: true, returnDocument: 'after' }
    );
    send(res, 200, { smtp: smtpToClient(after) });
  },

  async POST(req, res) {
    const admin = await requireFullAdmin(req);
    if (query(req).get('action') !== 'test') throw new HttpError(400, 'Unknown action.');
    const body = await readJson(req);
    const prev = await smtpDoc();
    const s = cleanSmtp({ ...body, enabled: false }, prev);
    if (!s.host) throw new HttpError(400, 'Enter the SMTP server first.');
    if (!s.from_email) throw new HttpError(400, 'Enter the "From" email first.');
    const to = normEmail(body.to) || s.notify_to[0] || admin.email;
    if (!EMAIL_RE.test(to)) throw new HttpError(400, 'Enter a valid address to send the test to.');
    const started = Date.now();
    const siteUrl = siteUrlFrom(req) || (prev && prev.site_url);
    // kind: 'team' (default) = the connection test; 'thanks' / 'welcome' = a sample of the student's email
    const kind = body.kind === 'thanks' ? 'new_lead' : body.kind === 'welcome' ? 'enrolled' : null;
    // A sample shows the latest real enquiry (sent only to you), so it reads exactly like the real thing.
    // With no enquiries yet it uses a made-up student.
    let sampleLead = SAMPLE_LEAD;
    if (kind) {
      const latest = await (await db()).collection('leads').find({}).sort({ created_at: -1 }).limit(1).next();
      if (latest) sampleLead = leadPayload(latest);
    }
    const mail = kind
      ? studentMailFor(kind, sampleLead, await siteSettings(), { ...s, site_url: siteUrl }).mail
      : testMail(s, admin.email, siteUrl);
    if (kind) mail.subject = '[Sample] ' + mail.subject;
    await sendMail(s, { to, ...mail }, { kind: kind ? (kind === 'enrolled' ? 'sample_welcome' : 'sample_thanks') : 'test', by: admin.email });
    send(res, 200, { ok: true, to, ms: Date.now() - started, ...(kind ? { sample_from: sampleLead === SAMPLE_LEAD ? 'made_up' : 'latest', sample_name: sampleLead.name || '' } : {}), enabled: !!(prev && prev.enabled) });
  }
});
