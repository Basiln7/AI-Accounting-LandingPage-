// Example CRM for The Ai Accounting landing page(s), built on the AIA Link kit (./aia-link.mjs).
// It is the reference for your real CRM, and a way to try the whole flow on your own computer:
//
//   node docs/examples/crm-receiver.mjs            → open http://127.0.0.1:4000
//
// Both directions, the way docs/AIA-LINK.md describes them:
//   landing page → CRM   On this page, "Make a connection code" gives you a webhook URL and a code.
//                        Paste both into the landing page: Admin → Integrations → Send data to an app.
//                        The request appears here, and you Approve it. New enquiries then become leads.
//   CRM → landing page   In the landing page, Integrations → Receive data from an app gives a URL and a
//                        code. Paste them here under "Send changes to a landing page", then approve it
//                        there. After that, "Mark paid" on a lead marks the enquiry Enrolled on the site.
//
// Storage is a JSON file (crm-data.json in the current folder). In your CRM, use your database instead.
// The admin page has no login and answers only on 127.0.0.1. Put it behind your CRM's own login.
// Settings: PORT (4000), PUBLIC_URL (the address the landing page reaches this CRM at; default http://127.0.0.1:PORT).
// To try it against a local landing page, start that one with ALLOW_PRIVATE_WEBHOOKS=1 (it refuses local URLs otherwise).
import http from 'node:http';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  createInvite, handleIncoming, approve, reject, disconnect,
  requestConnection, checkStatus, sendEvent
} from './aia-link.mjs';

const PORT = Number(process.env.PORT || 4000);
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://127.0.0.1:${PORT}`).replace(/\/+$/, '');
const NAME = 'Sales CRM (example)';
const FILE = process.env.CRM_DATA || 'crm-data.json';
const ACCEPT = ['lead.created', 'lead.updated', 'student.enrolled', 'lead.deleted'];

/* ---------------- Storage: replace with your database ---------------- */
// Tables you'd want:  links (incoming connections), outgoing (connections to landing pages),
//                     leads UNIQUE(source, external_id), webhook_events(event_id PRIMARY KEY)
const data = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : { links: {}, outgoing: [], leads: {}, events: [] };
const save = () => fs.writeFileSync(FILE, JSON.stringify(data, null, 2));
const linkStore = {
  async get(id) { return data.links[id] || null; },
  async put(link) { data.links[link.id] = link; save(); },
  async list() { return Object.values(data.links); }
};

/* ---------------- Landing page events → leads ---------------- */
const STAGE = { new: 'New', contacted: 'Contacted', enrolled: 'Won', not_interested: 'Lost' };
function leadFields(source, l) {
  const t = (l.attribution && l.attribution.last_touch) || {};
  return {
    source, external_id: l.id, name: l.name, first_name: l.first_name, last_name: l.last_name,
    phone_e164: l.phone_e164 || '', email: l.email || '', city: l.city || '', profile: l.profile || '',
    plan: l.plan || '', language: l.language || '', message: l.message || '', channel: l.channel || '',
    utm_source: t.utm_source || '', utm_campaign: t.utm_campaign || '', gclid: t.gclid || '', fbclid: t.fbclid || '',
    submission_count: l.submission_count || 1, external_created_at: l.created_at, updated_at: new Date().toISOString()
  };
}
const leadKey = (source, id) => `${source}:${id}`;
function findLead(source, externalId, phone) {
  return data.leads[leadKey(source, externalId)] || Object.values(data.leads).find((l) => phone && l.phone_e164 === phone) || null;
}

async function onEvent(link, event) {
  const source = link.id;            // each connected landing page is its own source
  const l = event.data && event.data.lead;
  const existing = l ? findLead(source, l.id, l.phone_e164) : null;
  switch (event.type) {
    case 'lead.created':
    case 'lead.updated': {
      // Keep the stage your sales team set; follow the landing page only for real status changes
      let stage = existing ? existing.stage : STAGE[l.status] || 'New';
      if (existing && event.data.changes && event.data.changes.status) stage = STAGE[l.status] || stage;
      data.leads[leadKey(source, l.id)] = { ...(existing || {}), ...leadFields(source, l), stage };
      save();
      return existing ? 'updated' : 'created';
    }
    case 'student.enrolled':
      data.leads[leadKey(source, l.id)] = { ...(existing || {}), ...leadFields(source, l), stage: 'Won' };
      save();
      return 'won';
    case 'lead.deleted':
      if (existing) { delete data.leads[leadKey(existing.source, existing.external_id)]; save(); }
      return 'deleted';
    default:
      return 'ignored';
  }
}
// Retries reuse the webhook-id: process each id once
const isDuplicate = async (link, id) => data.events.includes(id);
// Recorded only after onEvent succeeded, so a failed event is processed again on the retry
const markProcessed = async (link, id) => { data.events = [...data.events.slice(-999), id]; save(); };

/* ---------------- CRM → landing page ---------------- */
async function markLead(key, status) {
  const lead = data.leads[key];
  const out = data.outgoing.find((o) => o.status === 'active');
  if (!lead || !out) throw new Error(out ? 'Lead not found.' : 'Connect to a landing page first (and approve it there).');
  // In a real CRM: keep the event id with a send queue and retry 5xx with the SAME id
  const r = await sendEvent(out, 'lead.update', { lead_id: lead.external_id, status, note: `Marked ${STAGE[status]} in ${NAME}`, occurred_at: new Date().toISOString() });
  if (r.status >= 300) { save(); throw new Error(r.body.error || 'HTTP ' + r.status); }
  lead.stage = STAGE[status];
  save();
  return r.body;
}

// Ask every pending outgoing connection for its decision once a minute
setInterval(async () => {
  for (const o of data.outgoing.filter((x) => x.status === 'pending')) await checkStatus(o);
  save();
}, 60e3).unref();

/* ---------------- Admin page (local only) ---------------- */
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
let flash = '';
let lastInvite = null;   // the code is shown on one page view only, never stored
async function page() {
  const links = await linkStore.list();
  const pending = links.filter((l) => l.status === 'pending');
  const others = links.filter((l) => l.status !== 'pending');
  const leads = Object.entries(data.leads);
  const f = flash, inv = lastInvite;
  flash = ''; lastInvite = null;
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(NAME)}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:960px;margin:24px auto;padding:0 16px;color:#111}h1{font-size:22px}h2{font-size:17px;margin-top:28px}
.box{border:2px solid #111;border-radius:12px;padding:12px 16px;margin:10px 0}.ask{background:#fff8d6}code{background:#f3f1ea;padding:2px 6px;border-radius:4px;word-break:break-all}
button{font:inherit;font-weight:700;border:2px solid #111;border-radius:999px;padding:5px 14px;background:#ffd21f;cursor:pointer}button.no{background:#fff}
input{font:inherit;padding:6px 8px;border:2px solid #111;border-radius:8px;width:100%;box-sizing:border-box;margin:4px 0}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:6px;text-align:left}
.flash{background:#111;color:#fff;padding:10px 14px;border-radius:10px}form.inline{display:inline}</style>
<h1>${esc(NAME)}</h1>${f ? `<p class="flash">${esc(f)}</p>` : ''}
<p><button onclick="location.reload()" class="no">↻ Refresh</button></p>

<h2>1. Receive enquiries from a landing page</h2>
<form method="post" action="/admin/invite"><input name="name" placeholder="Which landing page? e.g. theaiaccounting.in" required><button>Make a connection code</button></form>
${inv ? `<div class="box">Paste into the landing page → Admin → Integrations → <b>Send data to an app</b>:<br>Webhook URL <code data-url>${esc(inv.url)}</code><br>Connection code <code data-code>${esc(inv.code)}</code><br><small>Shown once. Valid 24 hours, once.</small></div>` : ''}
${pending.map((l) => `<div class="box ask"><b>${esc(l.sender.name)}</b> (${esc(l.sender.site || 'no site given')}) wants to send: ${l.events.map(esc).join(', ')}<br>
<small>Using the code you made for "${esc(l.name)}". Approve only if you gave it this code.</small><br>
<form class="inline" method="post" action="/admin/approve?id=${l.id}"><button>Approve</button></form>
<form class="inline" method="post" action="/admin/reject?id=${l.id}"><button class="no">Reject</button></form></div>`).join('')}
${others.map((l) => `<div class="box"><b>${esc(l.sender ? l.sender.name : l.name)}</b> · ${esc(l.status)} ${l.status === 'active' ? `<form class="inline" method="post" action="/admin/disconnect?id=${l.id}"><button class="no">Disconnect</button></form>` : ''}</div>`).join('')}

<h2>2. Send changes to a landing page</h2>
<form method="post" action="/admin/connect"><input name="url" placeholder="Webhook URL from the landing page (…/api/connect?id=lnk_…)" required><input name="code" placeholder="Connection code (aial_…)" required><button>Send connection request</button></form>
${data.outgoing.map((o) => `<div class="box"><b>${esc(o.receiver_name || o.url)}</b> · ${esc(o.status)}${o.status === 'pending' ? ' (waiting for its admin to approve) <form class="inline" method="post" action="/admin/check"><button class="no">Check now</button></form>' : ''}</div>`).join('')}

<h2>3. Leads (${leads.length})</h2>
<table><tr><th>Name</th><th>Phone</th><th>Plan</th><th>Stage</th><th></th></tr>
${leads.map(([k, l]) => `<tr><td>${esc(l.name)}</td><td>${esc(l.phone_e164)}</td><td>${esc(l.plan)}</td><td>${esc(l.stage)}</td>
<td><form class="inline" method="post" action="/admin/mark?lead=${encodeURIComponent(k)}&status=enrolled"><button>Mark paid</button></form>
<form class="inline" method="post" action="/admin/mark?lead=${encodeURIComponent(k)}&status=contacted"><button class="no">Contacted</button></form></td></tr>`).join('')}</table>`;
}

const readBody = (req) => new Promise((resolve, reject) => {
  let raw = '';
  req.on('data', (c) => { raw += c; if (raw.length > 256 * 1024) req.destroy(); });
  req.on('end', () => resolve(raw));
  req.on('error', reject);
});
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const back = (res, msg) => { flash = msg; res.writeHead(303, { location: '/' }); res.end(); };
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    // The webhook URL you hand out: everything from the landing page arrives here
    if (url.pathname === '/aia-link' && req.method === 'POST') {
      const rawBody = await readBody(req);        // RAW body: the signature covers these exact bytes
      const out = await handleIncoming(linkStore, { id: url.searchParams.get('id'), headers: req.headers, rawBody, accept: ACCEPT, receiverName: NAME, onEvent, isDuplicate, markProcessed });
      console.log(new Date().toISOString(), 'aia-link', out.status, JSON.stringify(out.body).slice(0, 120));
      return json(res, out.status, out.body);
    }
    if (!isLocal(req)) return json(res, 404, { error: 'not found' });
    if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(await page()); }
    if (req.method !== 'POST') return json(res, 404, { error: 'not found' });
    const form = new URLSearchParams(await readBody(req));
    const id = url.searchParams.get('id');
    switch (url.pathname) {
      case '/admin/invite':
        lastInvite = await createInvite(linkStore, { name: form.get('name'), baseUrl: PUBLIC_URL + '/aia-link' });
        return back(res, 'Connection code made. Paste the URL and the code into the landing page.');
      case '/admin/approve': return back(res, (await approve(linkStore, id)) ? 'Approved: enquiries will arrive now.' : 'Could not approve (already decided?)');
      case '/admin/reject': return back(res, (await reject(linkStore, id)) ? 'Rejected.' : 'Could not reject.');
      case '/admin/disconnect': return back(res, (await disconnect(linkStore, id)) ? 'Disconnected.' : 'Could not disconnect.');
      case '/admin/connect': {
        const out = await requestConnection({ url: form.get('url'), code: form.get('code'), sender: { name: NAME, site: PUBLIC_URL }, events: ['lead.update'] });
        data.outgoing.push(out);
        save();
        return back(res, `Request sent to ${out.receiver_name || 'the landing page'}. Approve it there, then press Check now.`);
      }
      case '/admin/check':
        for (const o of data.outgoing.filter((x) => x.status === 'pending')) await checkStatus(o);
        save();
        return back(res, 'Checked: ' + data.outgoing.map((o) => `${o.receiver_name || o.url}: ${o.status}`).join(', '));
      case '/admin/mark': {
        const r = await markLead(url.searchParams.get('lead'), url.searchParams.get('status'));
        return back(res, r.applied ? 'Sent: the landing page changed the enquiry.' : 'Sent: no change was needed (' + (r.reason || 'already so') + ').');
      }
      default: return json(res, 404, { error: 'not found' });
    }
  } catch (e) {
    console.error(e);
    if (url.pathname === '/aia-link') return json(res, 500, { error: 'temporary failure' });
    return back(res, 'Error: ' + e.message);
  }
});

// Started directly (node crm-receiver.mjs): listen. Imported (tests): the caller decides.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.listen(PORT, () => console.log(`${NAME} on http://127.0.0.1:${PORT} (webhook URL base: ${PUBLIC_URL}/aia-link)`));
}
export { server, data, onEvent, linkStore, markLead };
