// Example webhook receiver, for local testing and as a reference for whoever builds the LMS / CRM side.
//
//   WEBHOOK_SECRET=whsec_… npm run webhook:receiver          (listens on http://127.0.0.1:5300/webhook)
//
// Options (environment variables):
//   PORT=5300            port to listen on
//   FAIL_FIRST=2         answer 500 to the first N deliveries of each event (to watch the retries)
//   FAIL_ALL=1           answer 500 to everything
//
// It shows the three checks every receiver must do:
//   1. verify the Standard Webhooks signature with the destination's secret
//   2. reject old timestamps (replay protection)
//   3. ignore an event id it has already processed (retries can deliver the same event twice)
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.PORT) || 5300;
const SECRETS = String(process.env.WEBHOOK_SECRET || '').split(/[\s,]+/).filter(Boolean);
const FAIL_FIRST = Number(process.env.FAIL_FIRST) || 0;
const FAIL_ALL = process.env.FAIL_ALL === '1';
const TOLERANCE_S = 5 * 60;

/** Returns true if any "v1,<sig>" in the header matches one of our secrets. */
export function verify(secrets, id, timestamp, body, header) {
  const given = String(header || '').split(' ').filter((p) => p.startsWith('v1,')).map((p) => Buffer.from(p.slice(3), 'base64'));
  return secrets.some((secret) => {
    const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
    const expected = crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest();
    return given.some((g) => g.length === expected.length && crypto.timingSafeEqual(g, expected));
  });
}

const seen = new Set();          // processed event ids (use a database table in real life)
const tries = new Map();         // event id → deliveries received (for FAIL_FIRST)
const received = [];             // everything accepted, for GET /received

const server = http.createServer(async (req, res) => {
  const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

  if (req.method === 'GET' && req.url === '/received') return reply(200, received);
  if (req.method === 'DELETE' && req.url === '/received') { received.length = 0; seen.clear(); tries.clear(); return reply(200, { ok: true }); }
  if (req.method !== 'POST' || !req.url.startsWith('/webhook')) return reply(404, { error: 'not found' });

  let body = '';
  for await (const chunk of req) body += chunk;   // keep the RAW body: the signature covers these exact bytes
  const id = req.headers['webhook-id'];
  const ts = req.headers['webhook-timestamp'];
  const sig = req.headers['webhook-signature'];
  const time = new Date().toLocaleTimeString();

  if (!id || !ts || !sig) { console.log(`${time}  400  missing webhook headers`); return reply(400, { error: 'missing webhook headers' }); }
  if (Math.abs(Date.now() / 1000 - Number(ts)) > TOLERANCE_S) { console.log(`${time}  400  ${id} timestamp too old`); return reply(400, { error: 'timestamp outside tolerance' }); }
  if (!SECRETS.length || !verify(SECRETS, id, ts, body, sig)) { console.log(`${time}  401  ${id} BAD SIGNATURE`); return reply(401, { error: 'invalid signature' }); }

  const n = (tries.get(id) || 0) + 1;
  tries.set(id, n);
  if (FAIL_ALL || n <= FAIL_FIRST) { console.log(`${time}  500  ${id} (simulated failure, try ${n})`); return reply(500, { error: 'simulated failure' }); }
  if (seen.has(id)) { console.log(`${time}  200  ${id} duplicate — ignored`); return reply(200, { ok: true, duplicate: true }); }
  seen.add(id);

  const event = JSON.parse(body);
  received.push({ ...event, _received: { try: n, headers: { 'webhook-id': id, 'webhook-timestamp': ts } } });
  const lead = event.data && event.data.lead;
  console.log(`${time}  200  ${event.type.padEnd(17)} ${id}${lead ? `  ${lead.name || ''} ${lead.phone_e164 || ''} ${lead.email || ''}` : ''}`);

  // ↓ This is where a real integration does its work, e.g.
  //   student.enrolled → create the user in the LMS and enrol them in the course
  //   lead.created     → create a lead in the CRM
  // Answer 2xx quickly (within 8 seconds); do slow work in the background.
  reply(200, { ok: true });
});

// Start only when run directly (the test suite imports verify() from this file)
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) server.listen(PORT, '127.0.0.1', () => {
  console.log(`Webhook receiver: http://127.0.0.1:${PORT}/webhook`);
  if (!SECRETS.length) console.warn('WEBHOOK_SECRET is not set — every delivery will be rejected (401). Copy the secret shown when you add the destination.');
  if (FAIL_FIRST) console.log(`Simulating failure for the first ${FAIL_FIRST} tries of each event.`);
});
