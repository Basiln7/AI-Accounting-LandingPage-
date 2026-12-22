// /api/email — admin only. SMTP settings for email notifications (Integrations tab).
//   GET                    the settings (the password is never returned: has_password only)
//   PUT                    save them. A blank password keeps the saved one; { clear_password: true } removes it.
//   POST ?action=test      send a test email with the values in the form (not yet saved is fine),
//                          to { to } or else the first notification address or your own login email
import { handler, send, readJson, db, requireFullAdmin, query, HttpError, EMAIL_RE, normEmail } from './_lib/core.js';
import { SMTP_ID, NOTIFY_KEYS, SECURITY, smtpDoc, smtpToClient, cleanSmtp, sendMail, testMail, siteUrlFrom } from './_lib/mail.js';

export default handler({
  async GET(req, res) {
    await requireFullAdmin(req);
    send(res, 200, { smtp: smtpToClient(await smtpDoc()), notify_keys: NOTIFY_KEYS, security: SECURITY });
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
    await sendMail(s, { to, ...testMail(s, admin.email, siteUrlFrom(req) || (prev && prev.site_url)) });
    send(res, 200, { ok: true, to, ms: Date.now() - started });
  }
});
