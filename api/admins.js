// /api/admins — admins only. The people who can sign in to the panel, and what they may do.
//   GET                 list logins
//   POST                create { email, name, role, password }
//   PATCH ?id=…         change { name?, role?, password?, two_factor_off? }
//   DELETE ?id=…        remove a login (they are signed out at once)
//
// Roles: "admin" = everything; "user" = only the Prompts and Enquiries sections.
// Safety rules: you can't change your own role or delete yourself, and the last admin can't be
// demoted or removed, so the panel can never end up with nobody able to manage it.
import {
  handler, send, readJson, db, requireFullAdmin, toObjectId, query, HttpError, normEmail, EMAIL_RE,
  hashPassword, passwordProblem, ROLES, roleOf, logSafe
} from './_lib/core.js';
import { emailCodeOn } from './_lib/login-code.js';

const iso = (d) => (d instanceof Date ? d.toISOString() : null);
const toClient = (a, me) => ({
  id: String(a._id), email: a.email, name: a.name || '', role: roleOf(a), two_factor: !!a.totp_enabled,
  created_at: iso(a.created_at), created_by: a.created_by || '', last_login_at: iso(a.last_login_at), is_you: a.email === me.email
});

function cleanName(v) {
  if (v == null) return '';
  if (typeof v !== 'string') throw new HttpError(400, 'Invalid name.');
  return v.normalize('NFC').replace(/[\u0000-\u001F\u007F-\u009F<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}
function cleanRole(v) {
  if (!ROLES.includes(v)) throw new HttpError(400, 'Role must be "admin" or "user".');
  return v;
}
// Logins created before roles existed have no role field: they count as admins.
const ADMIN_FILTER = { role: { $ne: 'user' } };

export default handler({
  async GET(req, res) {
    const me = await requireFullAdmin(req);
    const rows = await (await db()).collection('admins')
      .find({}, { projection: { password_hash: 0, totp_secret_enc: 0 } }).sort({ created_at: 1, email: 1 }).toArray();
    send(res, 200, { admins: rows.map((a) => toClient(a, me)), email_code: await emailCodeOn() });
  },

  async POST(req, res) {
    const me = await requireFullAdmin(req);
    const body = await readJson(req);
    const email = normEmail(typeof body.email === 'string' ? body.email : '');
    if (!EMAIL_RE.test(email) || email.length > 200) throw new HttpError(400, 'Enter a valid email address.');
    const role = cleanRole(body.role);
    const problem = passwordProblem(body.password, email);
    if (problem) throw new HttpError(400, problem);
    const now = new Date();
    const doc = { email, name: cleanName(body.name), role, password_hash: await hashPassword(body.password), created_at: now, updated_at: now, created_by: me.email };
    const admins = (await db()).collection('admins');
    try {
      const r = await admins.updateOne({ email }, { $setOnInsert: doc }, { upsert: true });
      if (!r.upsertedCount) throw new HttpError(409, 'A login with this email already exists.');
      doc._id = r.upsertedId;
    } catch (e) {
      if (e.code === 11000) throw new HttpError(409, 'A login with this email already exists.');
      throw e;
    }
    console.log(`[admins] ${logSafe(me.email)} created ${role} ${logSafe(email)}`);
    send(res, 201, { admin: toClient(doc, me) });
  },

  async PATCH(req, res) {
    const me = await requireFullAdmin(req);
    const _id = toObjectId(query(req).get('id'));
    const body = await readJson(req);
    const d = await db();
    const admins = d.collection('admins');
    const target = await admins.findOne({ _id });
    if (!target) throw new HttpError(404, 'Login not found.');
    const isMe = target.email === me.email;

    const set = { updated_at: new Date() };
    const unset = {};
    const changed = [];
    if (body.name !== undefined) { set.name = cleanName(body.name); changed.push('name'); }
    if (body.role !== undefined) {
      const role = cleanRole(body.role);
      if (role !== roleOf(target)) {
        if (isMe) throw new HttpError(400, 'You can\'t change your own role. Ask another admin.');
        if (role === 'user' && (await admins.countDocuments(ADMIN_FILTER)) <= 1) throw new HttpError(400, 'This is the last admin. Make someone else an admin first.');
        set.role = role; changed.push('role → ' + role);
      }
    }
    if (body.password !== undefined && body.password !== '') {
      const problem = passwordProblem(body.password, target.email);
      if (problem) throw new HttpError(400, problem);
      set.password_hash = await hashPassword(body.password); changed.push('password');
    }
    if (body.two_factor_off === true && target.totp_enabled) {
      set.totp_enabled = false; unset.totp_secret_enc = ''; unset.totp_last_step = ''; changed.push('two-step login off');
    }

    const update = { $set: set };
    if (Object.keys(unset).length) update.$unset = unset;
    const after = await admins.findOneAndUpdate({ _id }, update, { returnDocument: 'after', projection: { password_hash: 0, totp_secret_enc: 0 } });
    if (!after) throw new HttpError(404, 'Login not found.');
    // A new password or a removed 2FA: sign them out everywhere (a role change applies on their next click anyway)
    if (set.password_hash || set.totp_enabled === false) await d.collection('sessions').deleteMany({ email: target.email });
    if (changed.length) console.log(`[admins] ${logSafe(me.email)} changed ${logSafe(target.email)}: ${changed.join(', ')}`);
    send(res, 200, { admin: toClient(after, me), signed_out: !!(set.password_hash || set.totp_enabled === false) && isMe });
  },

  async DELETE(req, res) {
    const me = await requireFullAdmin(req);
    const _id = toObjectId(query(req).get('id'));
    const d = await db();
    const admins = d.collection('admins');
    const target = await admins.findOne({ _id });
    if (!target) throw new HttpError(404, 'Login not found.');
    if (target.email === me.email) throw new HttpError(400, 'You can\'t remove yourself. Ask another admin.');
    if (roleOf(target) === 'admin' && (await admins.countDocuments(ADMIN_FILTER)) <= 1) throw new HttpError(400, 'This is the last admin and can\'t be removed.');
    await admins.deleteOne({ _id });
    await d.collection('sessions').deleteMany({ email: target.email });
    console.log(`[admins] ${logSafe(me.email)} removed ${logSafe(target.email)}`);
    send(res, 200, { ok: true });
  }
});
