# AIA Link: adding it to all your projects, and testing it

This is the hands-on guide. The rules of the protocol itself are in [AIA-LINK.md](AIA-LINK.md); read
that once. Here you get:

1. [Try it in 10 minutes](#1-try-it-in-10-minutes) on your own computer (landing page + sample CRM)
2. [Plan your projects](#2-plan-your-projects): who sends what to whom
3. [Add it to a Node project](#3-add-it-to-a-node-project): receiver, sender, admin screens
4. [Projects in PHP or Python](#4-projects-in-php-or-python)
5. [Test any project with the checker](#5-test-any-project-with-the-checker)
6. [Test on the live servers](#6-test-on-the-live-servers)
7. [Troubleshooting](#7-troubleshooting)
8. [Security checklist](#8-security-checklist) and [go-live checklist](#9-go-live-checklist)

Files you copy into every project:

| File | What it is |
|---|---|
| [examples/aia-link.mjs](examples/aia-link.mjs) | The kit: both roles, no dependencies, Node 18+ |
| [examples/aia-link-check.mjs](examples/aia-link-check.mjs) | The checker: tests a project against the spec |
| [examples/crm-receiver.mjs](examples/crm-receiver.mjs) | A complete small CRM built on the kit, to copy from |

---

## 1. Try it in 10 minutes

Everything runs on your computer. You need the landing page project and Node 20+.

**Step 1: start the landing page.** Either use the Claude preview, or in a terminal in the project folder:

```powershell
npm run dev
```

It runs at http://localhost:5188. The admin is at `http://localhost:5188/<your admin path>/`. Your
`.env.local` already has `ALLOW_PRIVATE_WEBHOOKS=1`, which lets the local site send to other programs
on your computer. That setting is ignored in production.

**Step 2: start the sample CRM.** Open a second terminal in the same folder:

```powershell
node docs/examples/crm-receiver.mjs
```

Open http://127.0.0.1:4000. This is "Sales CRM (example)". It saves its data in `crm-data.json`, which
is not committed.

**Step 3: landing page → CRM (new enquiries become leads)**

1. In the **CRM** page, under *1. Receive enquiries from a landing page*, type `Landing page` and press
   **Make a connection code**. Copy the **Webhook URL** and the **Connection code**. They are shown once.
2. In the **landing page admin**, open **Integrations → + Send data to an app**. Paste the URL and the
   code, leave the name empty, tick **New enquiry** and **Student enrolled**, then press **Send connection request**.
   The card under *Sending to* says **⏳ Waiting for approval**.
3. In the **CRM** page, press **↻ Refresh**. A yellow box says *The Ai Accounting (http://localhost:5188)
   wants to send: lead.created, student.enrolled*. Press **Approve**.
4. In the **landing page admin**, press **Check now** on the card. It turns **✓ Approved** and **On**.
   Without pressing anything, it switches by itself within about a minute.
5. Press **Send test** on the card: *Test delivered*.
6. Open the landing page (http://localhost:5188), fill in the enquiry form with a test name, and send it.
   Refresh the CRM page: the lead appears under *3. Leads*.

**Step 4: CRM → landing page (the CRM marks a student paid)**

1. In the **landing page admin**, press **+ Receive data from an app**, type `Sales CRM`, then press
   **Get URL and code**. Copy both.
2. In the **CRM** page, under *2. Send changes to a landing page*, paste them and press
   **Send connection request**.
3. In the **landing page admin**, a card appears under **Waiting for your approval**. The page refreshes
   by itself every 20 seconds; you can also click the Integrations tab again. Press **Approve**.
4. In the **CRM** page, press **Check now**: the status becomes *active*. The CRM also checks by itself
   once a minute, so it may already say *active* with no button.
5. Press **Mark paid** next to your test lead. In the landing page admin, under **Enquiries**, that
   enquiry is now **Enrolled**, with the note *[… · Sales CRM (example)] Marked Won in Sales CRM (example)*.
   It also appears under **Integrations → Received from apps**. The CRM does not get its own change
   back: the landing page recognises it is the same site.

**Step 5: try the "no" paths**

- **Reject:** make another code in the CRM, connect from the landing page, and press **Reject** in the
  CRM. Then **Check now** on the landing page: the card says **Rejected** and stays off.
- **Disconnect:** press **Disconnect** in the CRM. The next enquiry gets *410 Gone*, and the landing
  page card turns to **Disconnected** and off by itself.
- **Expired or wrong code:** paste a wrong code. You get a clear red message, and nothing is saved.

**Clean up:** in the landing page admin, **Disconnect** and **Delete** the connection under *Receiving from*,
**Delete** the one under *Sending to*, and delete the test enquiry. Stop the CRM
(Ctrl+C) and delete `crm-data.json`.

---

## 2. Plan your projects

Every project can play both roles. Write down, for each pair, who sends what:

| From → To | Events | Why |
|---|---|---|
| Landing page → CRM | `lead.created`, `lead.updated`, `lead.deleted` | Every enquiry becomes a lead |
| Landing page → LMS | `student.enrolled` | Create the student's login |
| CRM → landing page | `lead.update` | "Paid" / "contacted" goes back; the LMS and the welcome email follow |
| CRM → LMS | `student.enrolled` (if the CRM is where sales are closed) | |
| LMS → CRM | `course.completed`, `certificate.issued` (new events, if you need them) | Upsell, testimonials |

### Naming events

- `noun.verb_in_past_tense`, lowercase: `lead.created`, `student.enrolled`, `payment.received`.
  A command uses the present tense: `lead.update` ("please update this lead").
- Never change what an existing event means. Add a new event, or a new field, instead. Receivers
  ignore fields they don't know.
- Every event has the same envelope:
  `{ "id": "evt_…", "type": "…", "version": 1, "timestamp": "ISO time", "data": { … } }`.
- Put the whole record in `data` (e.g. `data.lead` with every field), not just an id. The receiver
  should not need to call back to read it.
- Write each project's events down in its README: name, when it happens, and an example `data`.

---

## 3. Add it to a Node project

### 3.1 Copy the kit

Copy `docs/examples/aia-link.mjs` into the project, e.g. to `lib/aia-link.mjs`. Nothing to install.

### 3.2 Storage

The receiver role needs one table of **incoming connections**. The sender role needs one table of
**outgoing connections** and one **outbox** (events waiting to be sent).

MongoDB:

```js
// incoming connections (receiver). _id = link id "lnk_…"
{ _id, name, status: 'invited'|'pending'|'active'|'rejected'|'revoked'|'cancelled'|'expired',
  code_hash, code_expires_at, bad_codes, sender: { name, site }, events: [...],
  secret /* encrypt it! */, requested_at, decided_at, decided_by, created_at }
// outgoing connections (sender)
{ _id, name, url, secret /* encrypt */, events: [...], status: 'pending'|'active'|'rejected'|'revoked'|'expired'|'failed',
  receiver_name, requested_at, checked_at, enabled }
// outbox (sender): one row per event per connection
{ _id, connection_id, event_id, type, data, status: 'pending'|'delivered'|'failed', attempts, next_at, last_error }
// seen event ids (receiver): drop duplicates; a TTL index of 7 days is enough
{ _id: `${link_id}:${webhook_id}`, at }
```

SQL:

```sql
CREATE TABLE aia_incoming (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL, code_hash TEXT, code_expires_at TIMESTAMP,
  bad_codes INT DEFAULT 0, sender_name TEXT, sender_site TEXT, events TEXT, secret_enc TEXT,
  requested_at TIMESTAMP, decided_at TIMESTAMP, decided_by TEXT, created_at TIMESTAMP NOT NULL);
CREATE TABLE aia_outgoing (
  id SERIAL PRIMARY KEY, name TEXT, url TEXT NOT NULL, secret_enc TEXT NOT NULL, events TEXT NOT NULL,
  status TEXT NOT NULL, receiver_name TEXT, requested_at TIMESTAMP, checked_at TIMESTAMP);
CREATE TABLE aia_outbox (
  id SERIAL PRIMARY KEY, connection_id INT NOT NULL, event_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', attempts INT DEFAULT 0, next_at TIMESTAMP NOT NULL, last_error TEXT);
CREATE TABLE aia_seen (id TEXT PRIMARY KEY, at TIMESTAMP NOT NULL);
```

The kit's receiver functions take a `store` with `get(id)`, `put(link)` and `list()`. Map them to the
incoming table. When you use a real database, make "use the code" atomic: update to `pending` only
`WHERE id = ? AND status = 'invited'`, so that two requests at the same moment can't both win.

### 3.3 Receiver: the webhook URL

The signature covers the **raw** body, so read it before any JSON parser touches it. With Express:

```js
import express from 'express';
import { handleIncoming } from './lib/aia-link.mjs';

app.post('/aia-link', express.raw({ type: 'application/json', limit: '256kb' }), async (req, res) => {
  if (req.headers.origin) return res.status(403).json({ error: 'Server-to-server only', code: 'browser_not_allowed' });
  const out = await handleIncoming(incomingStore, {
    id: req.query.id,
    headers: req.headers,
    rawBody: req.body.toString('utf8'),
    receiverName: 'Sales CRM',                       // shown to the sender's admin
    accept: ['lead.created', 'lead.updated', 'student.enrolled', 'lead.deleted'],
    isDuplicate: (link, eventId) => seen.has(`${link.id}:${eventId}`),        // only look
    markProcessed: (link, eventId) => seen.add(`${link.id}:${eventId}`),      // after onEvent succeeded
    onEvent: async (link, event) => {
      // link.id identifies WHICH project sent it: use it as the lead's "source"
      if (event.type === 'lead.created') await leads.upsert(link.id, event.data.lead);
      // … one case per event type. Throw on a temporary problem: the answer is 500 and the sender retries.
    }
  });
  res.status(out.status).json(out.body);
});
```

Rules that `handleIncoming` already follows (keep them if you write your own):
- `connection.request` is checked against the code. Every other message must be signed.
- Pending gets **409**. Rejected, disconnected or cancelled gets **410**.
- Event types that weren't approved get **200 ignored**.
- **Answer fast** (within 8 seconds). If the work is slow, save the event and process it in the background.
- Treat `onEvent` as "at least once": the same event can arrive twice, and `isDuplicate` catches that.

### 3.4 Receiver: the admin screen

It needs four things, with the same words in every project (users learn them once):

1. **"+ Receive data from an app"** button. Ask for a name, call `createInvite(store, { name, baseUrl })`,
   and show **Webhook URL** and **Connection code**, each with a Copy button. Show the code once only.
   Write: *works for 24 hours and only once; send it privately.*
2. **"Waiting for your approval"** cards for each `pending` connection. Show `sender.name`, the
   **website** (`sender.site`), the **events in plain words**, and **Approve** / **Reject** buttons that call
   `approve()` / `reject()`. Add a warning: *Approve only if you gave this code to this app yourself.*
   Show the sender's text as plain text, never as HTML.
3. **"Receiving from"** list: the status of every connection, the last time something arrived,
   a **Disconnect** button (`disconnect()`), and **New code** for an unused one.
4. A **log** of what arrived and what it changed.

Only admins can see or press these buttons.

### 3.5 Sender: the "Send data to an app" form

Ask for **Webhook URL**, **Connection code** and the **events to send** (checkboxes). On save:

```js
import { requestConnection, checkStatus, sendEvent, cancel } from './lib/aia-link.mjs';

const link = await requestConnection({
  url, code, events,                                  // what the admin entered and ticked
  sender: { name: 'Sales CRM', site: 'https://crm.yourdomain.com' }
});
// Shows the receiver's own message on an error, e.g. "Wrong connection code." → show it in the form
await outgoing.insert({ ...link, name: link.receiver_name, secret_enc: encrypt(link.secret) });
// status is 'pending': show "Waiting for <receiver_name> to approve", plus a "Check now" button
```

**Ask for the decision** every minute (a timer or cron job), and when the admin presses **Check now**:

```js
for (const c of await outgoing.find({ status: 'pending' })) {
  await checkStatus(c);                     // → 'pending' | 'active' | 'rejected' | 'revoked' | 'expired' | 'failed'
  await outgoing.update(c);                 // show the new status; 'active' = sending is on
}
```

### 3.6 Sender: sending events without losing them

Never send straight from the code that saves the record: if the other side is down, the event is lost.
Use an **outbox**. Save the event in the same step as the change, and send it from a loop:

```js
const DELAYS_MIN = [1, 5, 30, 120, 360, 720, 1440];   // then give up and show "Failed" with a Retry button

// 1. When something happens (e.g. a lead is marked paid):
for (const c of await outgoing.find({ status: { $in: ['active', 'pending'] }, events: type }))   // pending: kept until approved
  await outbox.insert({ connection_id: c.id, event_id: 'evt_' + crypto.randomBytes(12).toString('hex'),
                        type, data, status: 'pending', attempts: 0, next_at: new Date() });

// 2. Every minute (and right after step 1):
for (const job of await outbox.find({ status: 'pending', next_at: { $lte: new Date() } })) {
  const c = await outgoing.get(job.connection_id);
  if (c.status === 'pending') continue;   // not approved yet: keep it, send nothing
  if (c.status !== 'active') { await outbox.update(job.id, { status: 'failed', last_error: 'connection ' + c.status }); continue; }
  let r;
  try { r = await sendEvent({ ...c, secret: decrypt(c.secret_enc) }, job.type, job.data, job.event_id); }  // SAME id on every retry
  catch (e) { r = { status: 0, body: { error: e.message } }; }
  if (r.status >= 200 && r.status < 300) { await outbox.update(job.id, { status: 'delivered' }); continue; }
  if (r.status === 410) {   // the receiver disconnected: stop for good
    await outgoing.update(c.id, { status: 'revoked' });
    await outbox.update(job.id, { status: 'failed', last_error: 'disconnected' }); continue;
  }
  const attempts = job.attempts + 1;
  await outbox.update(job.id, attempts > DELAYS_MIN.length
    ? { status: 'failed', attempts, last_error: r.body.error || 'HTTP ' + r.status }
    : { attempts, next_at: new Date(Date.now() + DELAYS_MIN[attempts - 1] * 60e3), last_error: r.body.error || 'HTTP ' + r.status });
}
```

When the admin removes a connection, call `cancel(link)` first. Then the receiver's list says "Removed by the other app".

---

## 4. Projects in PHP or Python

The kit is Node, but the protocol is plain HTTPS and JSON. In another language, follow
[AIA-LINK.md](AIA-LINK.md) and use these signing functions (Standard Webhooks). For both roles, the
checker in section 5 tells you whether you got it right.

**Python** (tested against the kit, ₹ and other non-English text included):

```python
import base64, hmac, hashlib, time

def aia_sign(secret, msg_id, ts, body):          # body = the raw JSON text
    key = base64.b64decode(secret.removeprefix("whsec_"))
    mac = hmac.new(key, f"{msg_id}.{ts}.{body}".encode(), hashlib.sha256).digest()
    return "v1," + base64.b64encode(mac).decode()

def aia_verify(secret, headers, raw_body, tolerance=300):
    msg_id, ts = headers.get("webhook-id"), headers.get("webhook-timestamp")
    if not msg_id or not ts or abs(time.time() - int(ts)) > tolerance:
        return False
    expected = aia_sign(secret, msg_id, ts, raw_body)
    return any(hmac.compare_digest(p, expected) for p in headers.get("webhook-signature", "").split(" "))
```

**PHP** (written to the same rules; not run here, so test it with the checker):

```php
function aia_sign(string $secret, string $id, int $ts, string $body): string {
    $key = base64_decode(preg_replace('/^whsec_/', '', $secret));
    return 'v1,' . base64_encode(hash_hmac('sha256', "$id.$ts.$body", $key, true));
}
function aia_verify(string $secret, string $id, string $ts, string $sigHeader, string $rawBody): bool {
    if ($id === '' || !ctype_digit($ts) || abs(time() - (int)$ts) > 300) return false;
    $expected = aia_sign($secret, $id, (int)$ts, $rawBody);
    foreach (explode(' ', $sigHeader) as $part) if (hash_equals($expected, $part)) return true;
    return false;
}
// Raw body: $raw = file_get_contents('php://input');
// Headers:   $_SERVER['HTTP_WEBHOOK_ID'], $_SERVER['HTTP_WEBHOOK_TIMESTAMP'], $_SERVER['HTTP_WEBHOOK_SIGNATURE']
```

Also needed in any language:
- **New code:** `"aial_" + 24 random bytes, base64url`. Store `sha256(code)`, compare in constant time,
  allow 24 hours and a single use, and allow at most 10 wrong tries.
- **New secret (sender):** `"whsec_" + base64(24 random bytes)`.

---

## 5. Test any project with the checker

`aia-link-check.mjs` acts as the other side and checks every rule. Copy it with `aia-link.mjs` into a
folder and run it with Node 18+. It needs no install.

### Checking a project's RECEIVER

In that project's admin, press **Receive data from an app**, then run:

```powershell
node docs/examples/aia-link-check.mjs receiver "<webhook URL>" "<connection code>" --events lead.update
```

Use `--events` to list event types that project accepts. Without it, the checker asks to send `test.ping`.
When it says **press Approve**, approve "AIA Link checker" in that project's admin. It then sends test
events, forged and old signatures, and a duplicate, and finally closes the connection. The end of the
run looks like this (from the landing page):

```
19 passed, 0 failed, 1 warning
Compatible with AIA Link v1.
```

Locally, the one warning is "the URL is not https://", which is expected.

### Checking a project's SENDER

```powershell
node docs/examples/aia-link-check.mjs sender
```

In this project, `npm run link:check -- sender` does the same.

It prints a **Webhook URL** and a **Connection code**. Paste them into that project's
**Send data to an app**, tick the events, and save. The checker approves the request by itself after
the project's first status check. It then waits for an event: press **Send test** or create a record.
Options:

| Option | Checks |
|---|---|
| `--reject` | The checker rejects; the project must stop and show "Rejected" |
| `--retry` | The first real event gets `503`; the project must send it again with the **same** `webhook-id`. Use a real event, because test pings are never retried. The landing page retries after about 1 minute |
| `--port 5311` | Use another port |
| `--public-url https://…` | When the project runs on a server, see section 6 |

Results from the landing page: sender **15/15**, `--reject` **10/10**, `--retry` **16/16**.

### The automated test suite (landing page only)

```powershell
npm run test:link
```

This runs 41 checks of both roles against a local server. Instructions are at the top of
`scripts/link-test.mjs`. Run it only against a local or test database: it creates and deletes test data.

---

## 6. Test on the live servers

Do this once per project when it goes live, and after big changes.

**Receiver on a server:** run the checker from your own computer. It only needs to *reach* the URL:

```powershell
node docs/examples/aia-link-check.mjs receiver "https://theaiaccounting.in/api/connect?id=lnk_…" "aial_…" --events lead.update
```

**Sender on a server:** the server must reach the checker on your computer. Open a temporary tunnel
(cloudflared is installed on this PC):

```powershell
cloudflared tunnel --url http://localhost:5310
```

It prints an address like `https://random-words.trycloudflare.com`. In a second terminal:

```powershell
node docs/examples/aia-link-check.mjs sender --port 5310 --public-url https://random-words.trycloudflare.com
```

Paste the printed URL and code into the live project's admin. Afterwards, **remove the test connection**
in that admin and close the tunnel (Ctrl+C).

**End-to-end between two live projects:** connect them as in section 1, steps 3–4, with a test enquiry
named e.g. *ZZ Test – delete me*. Check both sides' logs, then delete the test enquiry on both sides.

---

## 7. Troubleshooting

| What you see | Cause | Fix |
|---|---|---|
| *The app refused the connection: Wrong connection code* | Typo, or an old code | Copy it again. If that fails, press **New code** on the receiving side |
| *…code was already used* | A code works once | Make a new connection or a new code on the receiving side |
| *…more than 24 hours old* | Expired | **New code** |
| *Too many wrong codes* | 10 wrong tries | **New code** (or a new connection) |
| *Nothing is waiting at this URL* | URL cut off when copying, or the connection was deleted | Copy the whole URL, including `?id=lnk_…` |
| *Could not reach the app (connection refused / server not found)* | The other app is down or the URL is wrong | Open the URL in a browser: an AIA Link URL answers with a short JSON message |
| *Webhook URL must start with https://* | Local URL on a live server | Live servers need https. Locally, set `ALLOW_PRIVATE_WEBHOOKS=1` |
| *…can't receive: lead.created* | You ticked events the receiver doesn't accept | Untick them. The message lists what it accepts |
| Stays **Waiting for approval** | Nobody approved yet | Ask the other admin. Press **Check now** after they approve |
| **Disconnected** by itself | The other side disconnected (410) | Connect again with a new code, if wanted |
| Sending **Failed** after many tries | The other side is down for ~2 days, or answers an error | Open **Details** in the log to see its answer. Fix it, then press **Retry** |
| Receiver answers **401 bad signature** to everything | Wrong secret, a body changed before checking, or the clock is wrong | Check the raw body, not re-serialised JSON. Sync the server clock (NTP). After a `SESSION_SECRET` change, connect again |
| **422** in the log (*Received from apps*) | The data is wrong, e.g. unknown enquiry or a typo in a field | The log shows the exact message |

---

## 8. Security checklist

For every project:

- [ ] The webhook URL is **https** on live servers.
- [ ] Codes are stored as a **hash**, used **once**, expire in **24 h**, and lock after **10** wrong tries.
- [ ] Secrets are stored **encrypted**, never shown, and never written to logs.
- [ ] The signature is checked on the **raw** body in constant time, with a **5-minute** time window.
- [ ] Duplicate `webhook-id`s are ignored.
- [ ] Nothing is accepted before **Approve**. Rejected, cancelled or disconnected connections get **410**.
- [ ] The admin screens need a **login**, and only admins can approve.
- [ ] Sender text (name, site) is shown as **plain text**, never as HTML.
- [ ] Senders refuse private or local URLs on live servers (stops your server being used to reach internal addresses).
- [ ] Calls with a browser `Origin` header are refused (server-to-server only).
- [ ] The encryption key (on the landing page: `SESSION_SECRET`) never changes once connections exist.
- [ ] Codes are sent privately (not in group chats), and admins approve only requests they expect.

## 9. Go-live checklist

For each new project:

1. [ ] Copy `aia-link.mjs`, add the tables, the webhook URL route and the admin screens.
2. [ ] Run the checker locally: `receiver` and `sender` (plus `--reject` and `--retry`) all pass.
3. [ ] Write the project's events (name, when, example `data`) in its README.
4. [ ] Deploy. Run the checker against the live URL (section 6).
5. [ ] Connect it to the other projects. Do one test record end to end, then delete it on both sides.
6. [ ] Watch both logs for a day. Every message shows delivered, or an error you understand.

## Known limits (landing page today)

- Enquiries that arrive while a connection waits for approval are **held and sent after approval** (a
  rejection cancels them). Enquiries from **before** the connection request are not sent.
- As a receiver, the landing page accepts only `lead.update` (status and notes).
- To change a connection's events or secret, remove it and connect again with a new code.
