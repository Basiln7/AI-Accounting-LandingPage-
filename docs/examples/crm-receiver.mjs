// Example CRM webhook receiver for The Ai Accounting landing page(s).
// Copy it into your CRM and replace the in-memory `store` with your database. No dependencies:
// Node 18+ only. Run it on its own to try it:
//
//   SOURCES='{"website":"whsec_…"}' PORT=4000 node crm-receiver.mjs
//
// Then add a destination in the landing page's Admin → Integrations with the URL
//   https://crm.yourdomain.com/webhooks/landing/website
// ("website" = the source key; give every landing site its own key and secret).
//
// What it does, in order, for every request:
//   1. find the source from the URL and its signing secret
//   2. verify the Standard Webhooks signature on the RAW body (and reject old timestamps)
//   3. ignore an event id it has already processed (retries send the same id)
//   4. create / update / close / delete the lead, matched by (source, lead id), else by phone
//   5. answer 200 quickly: the landing page waits at most 8 seconds, then retries later
import http from 'node:http';
import crypto from 'node:crypto';

/* ---------------- Settings ---------------- */
// One entry per landing site: source key → signing secret shown once in Admin → Integrations.
const SOURCES = JSON.parse(process.env.SOURCES || '{}');
const TOLERANCE_S = 5 * 60;          // reject messages signed more than 5 minutes ago (replay protection)
const MAX_BODY = 256 * 1024;         // a lead event is a few KB

/* ---------------- Storage: replace with your database ---------------- */
// Suggested tables:
//   leads(id, source, external_id, name, first_name, last_name, phone_e164, email, city, profile, plan,
//         language, message, stage, channel, utm_source, utm_campaign, gclid, fbclid, submission_count,
//         external_created_at, updated_at)       UNIQUE(source, external_id)
//   webhook_events(event_id PRIMARY KEY, source, type, received_at)   -- duplicates are ignored
const store = {
  leads: new Map(),          // `${source}:${external_id}` → lead
  events: new Set(),         // processed event ids
  async seen(eventId) { return this.events.has(eventId); },
  async markSeen(eventId) { this.events.add(eventId); },
  async findLead(source, externalId, phone) {
    const byId = this.leads.get(`${source}:${externalId}`);
    if (byId) return byId;
    // Same person from another page or typed by your sales team: match on the phone number
    return [...this.leads.values()].find((l) => phone && l.phone_e164 === phone) || null;
  },
  async saveLead(lead) { this.leads.set(`${lead.source}:${lead.external_id}`, lead); return lead; },
  async deleteLead(lead) { this.leads.delete(`${lead.source}:${lead.external_id}`); }
};

/* ---------------- Signature check (Standard Webhooks) ---------------- */
function verify(secret, id, timestamp, rawBody, header) {
  const key = Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64');
  const expected = crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest();
  return String(header || '').split(' ').some((part) => {
    if (!part.startsWith('v1,')) return false;
    const given = Buffer.from(part.slice(3), 'base64');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}

/* ---------------- Mapping ---------------- */
// Landing page status → your CRM stage
const STAGE = { new: 'New', contacted: 'Contacted', enrolled: 'Won', not_interested: 'Lost' };

function leadFields(source, l) {
  const t = (l.attribution && l.attribution.last_touch) || {};
  return {
    source, external_id: l.id,
    name: l.name, first_name: l.first_name, last_name: l.last_name,
    phone_e164: l.phone_e164 || '', email: l.email || '', city: l.city || '',
    profile: l.profile || '', plan: l.plan || '', language: l.language || '', message: l.message || '',
    channel: l.channel || '', utm_source: t.utm_source || '', utm_campaign: t.utm_campaign || '',
    gclid: t.gclid || '', fbclid: t.fbclid || '',
    submission_count: l.submission_count || 1,
    external_created_at: l.created_at, updated_at: new Date().toISOString()
  };
}

async function handleEvent(source, event) {
  const l = event.data && event.data.lead;
  switch (event.type) {
    case 'test.ping':
      return 'pong';
    case 'lead.created':
    case 'lead.updated': {
      const existing = await store.findLead(source, l.id, l.phone_e164);
      const fields = leadFields(source, l);
      // Keep the stage your sales team set in the CRM; only follow the landing page for real status changes
      let stage = existing ? existing.stage : STAGE[l.status] || 'New';
      if (existing && event.data.changes && event.data.changes.status) stage = STAGE[l.status] || stage;
      await store.saveLead({ ...(existing || {}), ...fields, stage });
      // A repeat enquiry (submission_count > 1) is a good moment to alert the owner of the lead
      return existing ? 'updated' : 'created';
    }
    case 'student.enrolled': {
      const existing = await store.findLead(source, l.id, l.phone_e164);
      await store.saveLead({ ...(existing || {}), ...leadFields(source, l), stage: 'Won' });
      return 'won';
    }
    case 'lead.deleted': {
      // Privacy request on the landing page: delete (or anonymise) your copy too
      const existing = await store.findLead(source, l.id, l.phone_e164);
      if (existing) await store.deleteLead(existing);
      return 'deleted';
    }
    default:
      return 'ignored';   // newer event types: accept, so the landing page doesn't retry them
  }
}

/* ---------------- HTTP ---------------- */
const reply = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

const server = http.createServer((req, res) => {
  const m = req.method === 'POST' && req.url.match(/^\/webhooks\/landing\/([a-z0-9_-]{1,40})$/);
  if (!m) return reply(res, 404, { error: 'not found' });
  const source = m[1];
  const secret = SOURCES[source];
  if (!secret) return reply(res, 404, { error: 'unknown source' });

  let size = 0;
  const chunks = [];
  req.on('data', (c) => { size += c.length; if (size > MAX_BODY) req.destroy(); else chunks.push(c); });
  req.on('end', async () => {
    const raw = Buffer.concat(chunks).toString('utf8');   // verify the RAW body, before parsing
    const id = req.headers['webhook-id'];
    const ts = Number(req.headers['webhook-timestamp']);
    if (!id || !ts || Math.abs(Date.now() / 1000 - ts) > TOLERANCE_S || !verify(secret, id, ts, raw, req.headers['webhook-signature'])) {
      return reply(res, 401, { error: 'bad signature' });
    }
    try {
      if (await store.seen(id)) return reply(res, 200, { ok: true, duplicate: true });
      const result = await handleEvent(source, JSON.parse(raw));
      await store.markSeen(id);
      console.log(new Date().toISOString(), source, id, result);
      reply(res, 200, { ok: true, result });
    } catch (e) {
      console.error('webhook failed:', e);
      reply(res, 500, { error: 'temporary failure' });   // 5xx = the landing page retries later
    }
  });
});

server.listen(Number(process.env.PORT || 4000), () => console.log('CRM webhook receiver on port ' + (process.env.PORT || 4000)));
export { server, store, verify, handleEvent };
