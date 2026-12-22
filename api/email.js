// /api/email — admin only. SMTP settings for email notifications (Integrations tab).
//   GET                    the settings (the password is never returned: has_password only)
//   PUT                    save them. A blank password keeps the saved one; { clear_password: true } removes it.
//   POST ?action=test      send a test email with the values in the form (not yet saved is fine),
//                          to { to } or else the first notification address or your own login email.
//                          { kind: 'thanks' | 'welcome' } sends a sample of the student's email instead.
import { handler, send, readJson, db, requireFullAdmin, query, HttpError, EMAIL_RE, normEmail } from './_lib/core.js';
import { SMTP_ID, NOTIFY_KEYS, STUDENT_KEYS, SECURITY, smtpDoc, smtpToClient, cleanSmtp, sendMail, testMail, siteUrlFrom, studentMailFor, siteSettings, SAMPLE_LEAD } from './_lib/mail.js';

export default handler({
  async GET(req, res) {
    await requireFullAdmin(req);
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
    const mail = kind
      ? studentMailFor(kind, SAMPLE_LEAD, await siteSettings(), { ...s, site_url: siteUrl }).mail
      : testMail(s, admin.email, siteUrl);
    if (kind) mail.subject = '[Sample] ' + mail.subject;
    await sendMail(s, { to, ...mail });
    send(res, 200, { ok: true, to, ms: Date.now() - started });
  }
});
