// Email notifications over SMTP (cPanel mail, Gmail, Zoho, Brevo, Amazon SES …).
// The settings live in the "settings" collection as { _id: 'smtp' }. The password is encrypted
// at rest (AES-256-GCM, key derived from SESSION_SECRET) and never sent back to the browser.
import nodemailer from 'nodemailer';
import { waitUntil } from '@vercel/functions';
import { db, HttpError, EMAIL_RE, normEmail } from './core.js';
import { encryptSecret, decryptSecret } from './events.js';
import { renderEmail } from './mail-template.js';
import { inr } from './razorpay.js';
import { lmsConfig, lmsPlan } from './lms.js';
import { STUDENT_KEYS, DEFAULT_STUDENT, DEFAULT_REPLY_TIME, thanksMail, welcomeMail } from './student-mail.js';
import { ObjectId } from 'mongodb';

export { STUDENT_KEYS };

export const SMTP_ID = 'smtp';
export const SECURITY = ['ssl', 'starttls', 'none'];
export const NOTIFY_KEYS = {
  new_lead: 'A new enquiry arrives',
  repeat_lead: 'Someone sends the enquiry form again',
  enrolled: 'An enquiry is marked Enrolled'
};
const DEFAULT_NOTIFY = { new_lead: true, repeat_lead: true, enrolled: true };
const MAX_RECIPIENTS = 10;
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;

const oneLine = (v, max) => String(v ?? '').replace(/[\r\n\t\0]+/g, ' ').trim().slice(0, max);

export async function smtpDoc() {
  return (await (await db()).collection('settings').findOne({ _id: SMTP_ID })) || null;
}

/** What the admin panel sees: never the password itself. */
export function smtpToClient(doc) {
  const d = doc || {};
  return {
    enabled: !!d.enabled,
    host: d.host || '', port: d.port || 465, security: d.security || 'ssl',
    user: d.user || '', has_password: !!d.pass_enc,
    from_name: d.from_name || 'The Ai Accounting', from_email: d.from_email || '',
    notify_to: d.notify_to || [],
    notify: { ...DEFAULT_NOTIFY, ...(d.notify || {}) },
    student: { ...DEFAULT_STUDENT, ...(d.student || {}) },
    reply_time: d.reply_time || DEFAULT_REPLY_TIME,
    last_sent_at: d.last_sent_at ? d.last_sent_at.toISOString() : null,
    last_error: d.last_error || '', last_error_at: d.last_error_at ? d.last_error_at.toISOString() : null,
    updated_at: d.updated_at ? d.updated_at.toISOString() : null
  };
}

function parseRecipients(v) {
  const list = (Array.isArray(v) ? v : String(v ?? '').split(/[\s,;]+/)).map(normEmail).filter(Boolean);
  const uniq = [...new Set(list)];
  if (uniq.length > MAX_RECIPIENTS) throw new HttpError(400, `Send notifications to ${MAX_RECIPIENTS} addresses at most.`);
  const bad = uniq.find((e) => !EMAIL_RE.test(e) || e.length > 200);
  if (bad) throw new HttpError(400, `"${bad.slice(0, 60)}" is not a valid email address.`);
  return uniq;
}

/**
 * Validates the form. `prev` is the saved document: a blank password keeps the saved one.
 * Returns the fields to store (pass_enc included when a new password was typed).
 */
export function cleanSmtp(body, prev) {
  if (!body || typeof body !== 'object') throw new HttpError(400, 'Invalid request.');
  const out = {};
  out.enabled = body.enabled === true;
  out.host = oneLine(body.host, 253).toLowerCase();
  if (out.host && !(HOST_RE.test(out.host) || IPV4_RE.test(out.host))) throw new HttpError(400, 'SMTP server must be a host name like mail.yourdomain.com.');
  const port = Number(body.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'Port must be a number from 1 to 65535 (usually 465 or 587).');
  out.port = port;
  out.security = SECURITY.includes(body.security) ? body.security : 'ssl';
  out.user = oneLine(body.user, 200);
  out.from_name = oneLine(body.from_name, 100).replace(/["<>]/g, '');
  out.from_email = normEmail(oneLine(body.from_email, 200));
  if (out.from_email && !EMAIL_RE.test(out.from_email)) throw new HttpError(400, '"From" email is not a valid address.');
  out.notify_to = parseRecipients(body.notify_to);
  const n = body.notify && typeof body.notify === 'object' ? body.notify : {};
  out.notify = Object.fromEntries(Object.keys(NOTIFY_KEYS).map((k) => [k, n[k] === true]));
  // Left out of the request (an older panel or script): keep what was saved, or the defaults
  out.student = body.student && typeof body.student === 'object'
    ? Object.fromEntries(Object.keys(STUDENT_KEYS).map((k) => [k, body.student[k] === true]))
    : { ...DEFAULT_STUDENT, ...((prev && prev.student) || {}) };
  out.reply_time = oneLine(body.reply_time, 60) || DEFAULT_REPLY_TIME;

  const pass = typeof body.password === 'string' ? body.password : '';
  if (pass.length > 500) throw new HttpError(400, 'Password is too long.');
  if (/[\r\n]/.test(pass)) throw new HttpError(400, 'Password must be on one line.');
  if (pass) out.pass_enc = encryptSecret(pass);
  else if (body.clear_password === true) out.pass_enc = null;
  else out.pass_enc = prev && prev.pass_enc ? prev.pass_enc : null;

  if (out.enabled) {
    if (!out.host) throw new HttpError(400, 'Enter the SMTP server to turn email on.');
    if (!out.from_email) throw new HttpError(400, 'Enter the "From" email to turn email on.');
    if (!out.notify_to.length) throw new HttpError(400, 'Enter at least one address to send notifications to.');
  }
  return out;
}

function transportFor(s) {
  let pass = '';
  if (s.pass_enc) {
    try { pass = decryptSecret(s.pass_enc); } catch { throw new HttpError(500, 'The saved SMTP password cannot be read (SESSION_SECRET changed?). Enter it again and save.'); }
  }
  return nodemailer.createTransport({
    host: s.host, port: s.port,
    secure: s.security === 'ssl',             // 465: TLS from the start
    requireTLS: s.security === 'starttls',     // 587: upgrade, and refuse if the server can't
    ignoreTLS: s.security === 'none',
    auth: s.user ? { user: s.user, pass } : undefined,
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000, dnsTimeout: 8000,
    disableFileAccess: true, disableUrlAccess: true,
    tls: { minVersion: 'TLSv1.2', servername: s.host }
  });
}

/** The website address for the email footer: the panel's own origin when an admin saves (never a header
    from the public form, which anyone could fake). */
export function siteUrlFrom(req) {
  try {
    const u = new URL(String(req.headers.origin || ''));
    if (u.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(u.hostname)) return u.origin;
  } catch { /* no origin */ }
  return null;
}

/** Turns SMTP errors into something an admin can act on. */
export function explainSmtpError(e) {
  const raw = oneLine(e && (e.response || e.message) || 'Unknown error', 300);
  const code = e && e.code;
  if (code === 'EAUTH' || /\b535\b|authentication|invalid login/i.test(raw)) return 'Login refused by the mail server: check the username (usually the full email address) and password. (' + raw + ')';
  if (code === 'ETIMEDOUT' || code === 'ECONNECTION' && /timeout/i.test(raw)) return 'Could not reach the mail server in time: check the server name and port, and that the VPS firewall allows outgoing port ' + (e.port || '465/587') + '. (' + raw + ')';
  if (code === 'EDNS' || /ENOTFOUND|EAI_AGAIN/.test(raw)) return 'Mail server name not found: check the SMTP server. (' + raw + ')';
  if (/ECONNREFUSED/.test(raw)) return 'The mail server refused the connection on this port: try 465 with SSL, or 587 with STARTTLS. (' + raw + ')';
  if (/wrong version number|ssl3_get_record|tls/i.test(raw)) return 'Security setting does not match the port: use SSL with port 465, STARTTLS with 587. (' + raw + ')';
  if (/certificate|self.signed|altnames/i.test(raw)) return 'The mail server\'s certificate does not match its name: use the exact host name your mail provider shows (for cPanel, often the server name like server123.web-hosting.com). (' + raw + ')';
  return raw;
}

async function record(ok, err) {
  const set = ok ? { last_sent_at: new Date(), last_error: '' } : { last_error: err, last_error_at: new Date() };
  await (await db()).collection('settings').updateOne({ _id: SMTP_ID }, { $set: set }).catch(() => {});
}

/* ---------------- Mail log (Site settings → Email notifications → View mail logs) ----------------
   One entry per email: sent, failed (with the reason) or skipped (with why). Kept 90 days, admin-only. */
export const MAIL_LOG = 'mail_log';
const LOG_DAYS = 90;
export const MAIL_KINDS = {
  team_new_lead: 'Team: new enquiry',
  team_repeat_lead: 'Team: enquiry again',
  team_enrolled: 'Team: enrolled',
  team_payment: 'Team: payment',
  team_lms: 'Team: course access',
  student_thanks: 'Student: thank-you',
  student_welcome: 'Student: welcome',
  login_code: 'Admin: sign-in code',
  test: 'Test email',
  sample_thanks: 'Sample: thank-you',
  sample_welcome: 'Sample: welcome'
};
let logIndexed = false;
/** Never throws: a logging problem must not stop an email. */
export async function logMail({ kind, to, subject, status, error, reason, ms, lead_id, by }) {
  try {
    const col = (await db()).collection(MAIL_LOG);
    if (!logIndexed) {
      logIndexed = true;
      await col.createIndex({ at: 1 }, { expireAfterSeconds: LOG_DAYS * 86400, name: 'expire' }).catch(() => {});
    }
    await col.insertOne({
      at: new Date(), kind: MAIL_KINDS[kind] ? kind : 'test',
      to: (Array.isArray(to) ? to : [to]).filter(Boolean).map((x) => oneLine(x, 254)).slice(0, MAX_RECIPIENTS),
      subject: oneLine(subject, 200), status,
      ...(error ? { error: oneLine(error, 500) } : {}), ...(reason ? { reason: oneLine(reason, 200) } : {}),
      ...(ms != null ? { ms } : {}), ...(lead_id && ObjectId.isValid(lead_id) ? { lead_id: new ObjectId(lead_id) } : {}),
      ...(by ? { by: oneLine(by, 254) } : {})
    });
  } catch (e) { console.error('[mail] log:', e.message); }
}

export const mailLogToClient = (l) => ({
  id: String(l._id), at: l.at instanceof Date ? l.at.toISOString() : l.at, kind: l.kind, kind_label: MAIL_KINDS[l.kind] || l.kind,
  to: l.to || [], subject: l.subject || '', status: l.status, error: l.error || '', reason: l.reason || '',
  ms: l.ms ?? null, lead_id: l.lead_id ? String(l.lead_id) : null, by: l.by || ''
});

/**
 * Sends one message with the given settings. Throws HttpError(502) with a readable reason.
 * `log` = { kind, lead_id, by } records the result in the mail log.
 */
export async function sendMail(s, { to, subject, text, html, replyTo, attachments }, log) {
  const t = transportFor(s);
  const started = Date.now();
  try {
    await t.sendMail({
      from: { name: s.from_name || 'The Ai Accounting', address: s.from_email },
      to, subject: oneLine(subject, 200), text, html, attachments: attachments || [],
      ...(replyTo && EMAIL_RE.test(replyTo) ? { replyTo } : {})
    });
    if (log) await logMail({ ...log, to, subject, status: 'sent', ms: Date.now() - started });
  } catch (e) {
    const msg = explainSmtpError(e);
    if (log) await logMail({ ...log, to, subject, status: 'failed', error: msg, ms: Date.now() - started });
    throw new HttpError(502, msg);
  } finally { t.close(); }
}

/* ---------------- Notification emails (layout: api/_lib/mail-template.js) ---------------- */
const digits = (v) => String(v || '').replace(/\D/g, '');

/** The email for an enquiry event. `siteUrl` is the website saved with the SMTP settings. */
export function leadMail(kind, lead, siteUrl, { payment, paying, otherEmail } = {}) {
  const name = String(lead.name || 'Someone').trim();
  const plan = lead.plan ? ' (' + lead.plan + ')' : '';
  const content = {
    new_lead: {
      subject: `New enquiry: ${name}${plan}`, badge: 'New enquiry', title: name,
      intro: 'just sent the enquiry form on the website. A quick reply wins the student.',
      note: 'Tip: reply within the hour. Use Reply in your mail app to answer them by email.'
    },
    repeat_lead: {
      subject: `Enquiry again: ${name} (${lead.submission_count || 2} times)`, badge: `Enquiry again · ${lead.submission_count || 2} times`, title: name,
      intro: 'sent the enquiry form again. They are still interested: follow up today.',
      note: 'Their earlier enquiries are in the admin panel under Enquiries.'
    },
    enrolled: {
      subject: `Enrolled: ${name}${plan}`, badge: 'Student enrolled', title: name,
      intro: 'was marked Enrolled in the admin panel. Welcome them and share the class details.',
      note: 'If an LMS is connected in Integrations, their account is created there too.'
    }
  }[kind];
  if (paying) content.note = 'They chose to pay online. When the payment succeeds you get a "Paid and enrolled" email. If none comes within half an hour, call them: they may be stuck at the payment.';
  if (otherEmail) content.note = `CHECK THE EMAIL: this time they gave another email address (${otherEmail}). It could be someone else using this phone number. Call them, then open the enquiry in the admin panel and choose the right one.`;
  if (payment) Object.assign(content, {
    subject: `Paid and enrolled: ${name}${plan}`, badge: 'Paid online',
    intro: `paid ${inr(payment.amount)} on the website and is now enrolled.${payment.mode === 'test' ? ' This was a TEST payment: no real money.' : ''}`
  });
  const phone = digits(lead.phone_e164 || lead.phone);
  const { html, text, attachments } = renderEmail({
    preheader: `${name}${plan} · ${lead.phone || ''}${lead.city ? ' · ' + lead.city : ''}`,
    badge: content.badge, title: content.title, intro: `${name} ${content.intro}`,
    rows: [
      ...(payment ? [['Paid', inr(payment.amount) + (payment.method ? ' by ' + payment.method : '')], ['Payment ID', payment.payment_id]] : []),
      ['Phone', lead.phone], ['Email', lead.email], ['City', lead.city], ['Profile', lead.profile],
      ['Plan', lead.plan], ['Language', lead.language], ['Came from', lead.source || lead.channel],
      ['Enquiries', lead.submission_count > 1 ? String(lead.submission_count) : '']
    ],
    quote: lead.message, quoteLabel: 'Their message',
    buttons: [
      phone.length >= 8 ? { href: 'https://wa.me/' + phone, label: 'Chat on WhatsApp', tone: 'yellow' } : null,
      phone.length >= 8 ? { href: 'tel:+' + phone, label: 'Call now', tone: 'white' } : null,
      lead.email && EMAIL_RE.test(lead.email) ? { href: 'mailto:' + lead.email, label: 'Email them', tone: 'white' } : null
    ].filter(Boolean),
    note: content.note,
    siteUrl,
    footer: 'You get this because your address is in Admin → Site settings → Email notifications.'
  });
  return { subject: content.subject, text, html, attachments, replyTo: lead.email };
}

/** Payments the team must know about or act on, where no "enrolled" email goes out. */
export function paymentMail(kind, p, customer, siteUrl) {
  const name = String(customer.name || 'Someone').trim();
  const c = {
    paid: { subject: `Payment received: ${name}`, badge: 'Paid online', intro: `paid ${inr(p.amount)}. They were already marked Enrolled, so no welcome email was sent.`, note: 'Nothing to do if they already have access to the lessons.' },
    twice: { subject: `Paid twice: ${name}`, badge: 'Check this payment', intro: `paid ${inr(p.amount)}, but had already paid before.`, note: 'If it was a mistake, refund one of the payments in the Razorpay dashboard: Transactions → Payments.' },
    review: { subject: `Check a payment: ${name}`, badge: 'Check this payment', intro: `paid ${p.currency === 'INR' ? inr(p.amount) : p.amount / 100 + ' ' + p.currency}, which is not the course price. They were NOT enrolled.`, note: 'Look at the payment in the Razorpay dashboard. Then refund it, or mark the person Enrolled in the admin panel.' },
    refunded: { subject: `Refunded: ${name}`, badge: 'Refund', intro: `got ${inr(p.amount_refunded)} back.`, note: 'Their status and their access to the lessons did not change. If they should lose access, change it in the LMS and in Enquiries.' },
    refunded_closed: { subject: `Refunded: ${name}`, badge: 'Refund', intro: `got ${inr(p.amount_refunded)} back. Their course in the LMS is being closed.`, note: 'Their status in Enquiries did not change. If they should keep the course, open Enquiries and press "Give access".' }
  }[kind];
  const { html, text, attachments } = renderEmail({
    preheader: `${name} · ${inr(p.amount)}`, badge: c.badge, title: name, intro: `${name} ${c.intro}${p.mode === 'test' ? ' This was a TEST payment: no real money.' : ''}`,
    rows: [['Payment ID', p.payment_id], ['Order ID', p.order_id], ['Phone', customer.phone], ['Email', customer.email]],
    note: c.note, siteUrl,
    footer: 'You get this because your address is in Admin → Site settings → Email notifications.'
  });
  return { subject: c.subject, text, html, attachments, replyTo: customer.email };
}

/** Never throws, runs after the answer. Always sent when emails are on: it is about money. */
export function notifyPayment(kind, payment, customer) {
  const work = (async () => {
    const s = await smtpDoc();
    if (!s || !s.enabled || !s.host || !s.from_email || !(s.notify_to || []).length) return;
    try {
      await sendMail(s, { to: s.notify_to, ...paymentMail(kind, payment, customer, s.site_url) }, { kind: 'team_payment' });
      await record(true);
    } catch (e) { console.error('[mail] payment notification failed:', e.message); await record(false, e.message); }
  })().catch((e) => console.error('[mail]', e.message));
  try { waitUntil(work); } catch { /* outside Vercel the promise simply runs on */ }
  return work;
}

/** Course access that needs a person: a wrong setting, or the LMS refused the student. */
export function lmsMail({ action, customer, error, again }, siteUrl) {
  const name = String(customer.name || 'A student').trim();
  const open = action === 'GRANT';
  const { html, text, attachments } = renderEmail({
    preheader: error, badge: 'Check the LMS', title: open ? `${name} has no course access yet` : `${name} still has course access`,
    intro: open ? `${name} is enrolled, but the LMS did not open the course.` : `${name} was refunded, but the LMS did not close the course.`,
    rows: [['Reason', error], ['Phone', customer.phone], ['Email', customer.email]],
    note: (again ? 'We keep trying for about two days. ' : 'We stopped trying. ') + (open ? 'After fixing the reason, open Enquiries → Purchased and press "Try again".' : 'Close the course in the LMS console if it stays open.'),
    siteUrl, footer: 'You get this because your address is in Admin → Site settings → Email notifications.'
  });
  return { subject: (open ? 'No course access: ' : 'Course not closed: ') + name, text, html, attachments, replyTo: customer.email };
}
/** Never throws, runs after the answer. Always sent when emails are on: a student is waiting. */
export function notifyLms(info) {
  const work = (async () => {
    const s = await smtpDoc();
    if (!s || !s.enabled || !s.host || !s.from_email || !(s.notify_to || []).length) return;
    try { await sendMail(s, { to: s.notify_to, ...lmsMail(info, s.site_url) }, { kind: 'team_lms' }); await record(true); }
    catch (e) { console.error('[mail] LMS notification failed:', e.message); await record(false, e.message); }
  })().catch((e) => console.error('[mail]', e.message));
  try { waitUntil(work); } catch { /* outside Vercel the promise simply runs on */ }
  return work;
}

/** The "Send test email" message. */
export function testMail(s, sentBy, siteUrl) {
  const { html, text, attachments } = renderEmail({
    preheader: 'Your SMTP settings work. Enquiry notifications will look like this.',
    badge: 'Test email', title: 'It works!',
    intro: 'Your email settings are correct. Enquiry notifications will arrive in this style.',
    rows: [['Mail server', `${s.host}:${s.port}`], ['Security', { ssl: 'SSL/TLS', starttls: 'STARTTLS', none: 'None' }[s.security]], ['From', `${s.from_name || 'The Ai Accounting'} <${s.from_email}>`], ['Sent by', sentBy]],
    note: 'Not in the inbox? Check the spam folder, and make sure your domain has SPF and DKIM records.',
    siteUrl,
    footer: 'Sent from Admin → Site settings → Email notifications.'
  });
  return { subject: 'Test email from The Ai Accounting', text, html, attachments };
}

/* ---------------- Emails to the student ---------------- */
// Limits, because the form is public and anyone can type someone else's address:
const STUDENT_GAP_MS = 24 * 60 * 60 * 1000;   // one thank-you per address per 24 hours
const STUDENT_PER_HOUR = 40;                   // and no more than this many thank-yous in an hour overall

export async function siteSettings() {
  return (await (await db()).collection('settings').findOne({ _id: 'site' })) || {};
}

/** A sample lead for the "preview" buttons in the admin panel. */
export const SAMPLE_LEAD = {
  id: null, name: 'Anjali Menon', phone: '+91 98470 12345', phone_e164: '+919847012345', email: 'anjali@example.com',
  city: 'Kochi', profile: 'Working accountant', plan: 'Recorded course', language: 'Malayalam', source: 'Instagram ad',
  message: 'Is the weekend batch available?', submission_count: 1
};

/** Builds the student email for an event (null when that event sends none). */
export function studentMailFor(kind, lead, site, s, { payment, lmsByApp } = {}) {
  // lmsByApp: another app opens the account, whatever the plan; our own LMS connection only gives the sign-in address
  const opts = { lmsByApp: !!lmsByApp, siteUrl: s.site_url, payment, replyTime: s.reply_time || DEFAULT_REPLY_TIME, lmsUrl: lmsConfig().enabled && (lmsByApp || lmsPlan(lead.plan)) ? lmsConfig().site : '' };
  if (kind === 'new_lead' || kind === 'repeat_lead') return { key: 'student_thanks', mail: thanksMail(lead, site, opts) };
  if (kind === 'enrolled') return { key: 'student_welcome', mail: welcomeMail(lead, site, opts) };
  return null;
}

async function emailStudent(kind, lead, s, ctx) {
  const to = normEmail(lead.email);
  const pick = studentMailFor(kind, lead, {}, s, ctx);
  if (!pick || !lead.id || !ObjectId.isValid(lead.id)) return;
  const early = (reason) => logMail({ kind: pick.key, lead_id: lead.id, to, subject: pick.mail.subject, status: 'skipped', reason });
  if (ctx.paying) return early('They went on to pay online: they get the welcome email when the payment succeeds.');
  if (!to) return early('The enquiry has no email address (the email field is optional on the form).');
  if (!EMAIL_RE.test(to)) return early('The email address in the enquiry is not valid.');
  if (!{ ...DEFAULT_STUDENT, ...(s.student || {}) }[pick.key]) return early('Switched off under "Emails to the student".');
  const leads = (await db()).collection('leads');
  const _id = new ObjectId(lead.id);
  const now = new Date();
  const field = pick.key === 'student_thanks' ? 'thanks_sent_at' : 'welcome_sent_at';
  const log = { kind: pick.key, lead_id: lead.id };
  const skip = (reason) => logMail({ ...log, to, subject: pick.mail.subject, status: 'skipped', reason });

  let claim;
  if (field === 'thanks_sent_at') {
    const dayAgo = new Date(now - STUDENT_GAP_MS);
    // Same address already thanked today (maybe under another phone number)? Or too many this hour? Skip.
    if (await leads.countDocuments({ email: to, thanks_sent_at: { $gt: dayAgo } }, { limit: 1 })) return skip('This address already got a thank-you in the last 24 hours.');
    if (await leads.countDocuments({ thanks_sent_at: { $gt: new Date(now - 3600000) } }) >= STUDENT_PER_HOUR) {
      console.warn('[mail] thank-you emails paused: hourly limit reached');
      return skip(`Paused: ${STUDENT_PER_HOUR} thank-you emails already sent in the last hour (limit against misuse).`);
    }
    // Claim it first, so two requests at once can't both send
    claim = await leads.updateOne({ _id, $or: [{ thanks_sent_at: { $exists: false } }, { thanks_sent_at: { $lt: dayAgo } }] }, { $set: { thanks_sent_at: now } });
  } else {
    claim = await leads.updateOne({ _id, welcome_sent_at: { $exists: false } }, { $set: { welcome_sent_at: now } });   // welcome: once, ever
  }
  if (!claim.modifiedCount) return skip(field === 'welcome_sent_at' ? 'The welcome email was already sent to this student.' : 'Already sent.');

  const { mail } = studentMailFor(kind, lead, await siteSettings(), s, ctx);
  try {
    await sendMail(s, { to, ...mail }, log);
    await record(true);
  } catch (e) {
    await leads.updateOne({ _id }, { $unset: { [field]: '' } }).catch(() => {});   // let a later event try again
    console.error('[mail] student email failed:', e.message);
    await record(false, 'Email to the student failed: ' + e.message);
  }
}

/**
 * Emails the team about an enquiry, and the student their thank-you or welcome email, after the
 * response is sent. Never throws: a mail problem
 * must not break the enquiry form. ctx: { paying } the visitor went on to the checkout; { payment } enrolled by paying; { lmsByApp } another app opens their LMS account. The result (or the error) is shown in Site settings → View mail logs.
 */
export function notifyLead(kind, lead, ctx = {}) {
  const work = (async () => {
    const s = await smtpDoc();
    const teamMail = leadMail(kind, lead, s && s.site_url, ctx);
    const skipTeam = (reason) => logMail({ kind: 'team_' + kind, lead_id: lead.id, to: (s && s.notify_to) || [], subject: teamMail.subject, status: 'skipped', reason });
    // Nothing set up at all: stay quiet. Saved but not sending: say why in the mail log, so no enquiry goes unexplained.
    if (!s) return;
    if (!s.enabled) return skipTeam('"Send emails" is switched off in Site settings → Email notifications: nobody was emailed.');
    if (!s.host || !s.from_email) return skipTeam('The mail server or "From" email is missing: nobody was emailed.');
    let team = null;
    if (!(s.notify_to || []).length) team = skipTeam('No team address under "Send notifications to".');
    else if (!{ ...DEFAULT_NOTIFY, ...(s.notify || {}) }[kind]) team = skipTeam('Switched off under "Email me when".');
    else {
      team = sendMail(s, { to: s.notify_to, ...teamMail }, { kind: 'team_' + kind, lead_id: lead.id }).then(() => record(true), (e) => {
        console.error('[mail] notification failed:', e.message);
        return record(false, e.message);
      });
    }
    await Promise.all([team, emailStudent(kind, lead, s, ctx).catch((e) => console.error('[mail] student:', e.message))]);
  })().catch((e) => console.error('[mail]', e.message));
  try { waitUntil(work); } catch { /* outside Vercel the promise simply runs on */ }
  return work;
}

