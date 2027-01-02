# AIA Link v1: connect two apps with a URL, a code and an approval

One small protocol for connecting any two of your projects: the landing page, the sales CRM,
the LMS, and whatever comes next. Each project can be a **sender**, a **receiver**, or both.

```
 RECEIVER (e.g. the CRM)                                   SENDER (e.g. the landing page)
 ───────────────────────                                   ──────────────────────────────
 1. Admin clicks "Receive data from an app"
    → gets a webhook URL + a one-time connection code
                 ── the admin copies both to the other app ──►
                                                           2. Admin clicks "Send data to an app",
                                                              pastes the URL and the code,
                                                              ticks what to send
            ◄── connection.request (code, who, which events, secret)
    answers 202 "pending"                                     shows "Waiting for approval"
 3. Admin sees: "The Ai Accounting (theaiaccounting.in)
    wants to send: New enquiry, Student enrolled"
    [Approve] [Reject]
            ◄── connection.status (signed), every minute
    answers "active" (or "rejected")                       4. Turns sending on (or shows "Rejected")
            ◄── events (signed, Standard Webhooks)
```

Nothing is sent before the receiver approves. A rejected, disconnected or expired connection
never sends anything.

## Why it is built this way

It combines three patterns that are already used everywhere:

| Piece | Borrowed from | Why |
|---|---|---|
| The receiver hands out the URL and a short-lived, one-time code | Slack's `url_verification` and Meta's `hub.verify_token` handshakes, where the receiver proves it owns the URL | Only someone you gave the code to can ask to connect, and only once |
| The receiver's admin approves or rejects what the sender says it will send | The OAuth Device Authorization Grant ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)): a code entered on one side, "approve or deny" on the other, the first side polls until the decision | A person decides; the sender can't push data nobody agreed to |
| Signed events, retries, `410 Gone` to stop | [Standard Webhooks](https://www.standardwebhooks.com) and Zapier's REST Hooks | Any webhook library can verify the messages; disconnecting works even if the sender's admin does nothing |

The sender makes the signing secret and sends it inside the request. Both sides then share it,
and every later message is signed with it. The request itself is protected by the code
(and HTTPS).

## Messages

All messages are `POST <webhook URL>` with `Content-Type: application/json`. The receiver tells
them apart by `type`: names that start with `connection.` are control messages; anything else
is an ordinary event.

### 1. `connection.request` (not signed: the code is the proof)

```json
{
  "type": "connection.request",
  "version": 1,
  "code": "aial_3hD9…",
  "sender": { "name": "The Ai Accounting", "site": "https://theaiaccounting.in" },
  "events": ["lead.created", "student.enrolled"],
  "secret": "whsec_…"
}
```

The receiver checks the code. It must be the one made for this URL, unused, and less than 24 hours old.
If it is, the receiver uses up the code, stores the request as **pending** (with the secret, encrypted)
and answers:

```json
202 { "status": "pending", "receiver": { "name": "Sales CRM" }, "message": "Waiting for the Sales CRM admin to approve." }
```

The receiver refuses the request in these cases. Each answer carries `{ "error": "<text for the admin>", "code": "<one of these>" }`:

| HTTP | `code` | Meaning |
|---|---|---|
| 400 | `invalid_request` | Missing or bad field |
| 400 | `unsupported_events` | The receiver can't take some of the events; `supported` lists the ones it can |
| 401 | `invalid_code` | Wrong code |
| 401 | `code_used` | The code was already used. Ask for a new one. |
| 401 | `code_expired` | Older than 24 hours. Ask for a new one. |
| 404 | `not_found` | Nothing is waiting at this URL |
| 429 | `rate_limited` | Too many wrong codes. After 10 wrong codes the URL stops taking codes until its admin makes a new one. |

### 2. `connection.status` (signed)

The sender asks this until it gets a decision. It asks when its admin opens the page, every minute
in the background, or when the admin presses "Check now".

```json
{ "type": "connection.status", "version": 1 }
→ 200 { "status": "pending" | "active" | "rejected" | "revoked" | "expired", "receiver": { "name": "Sales CRM" } }
```

`active`: start sending. `rejected` / `revoked` / `expired`: stop, and show the admin why.
A pending request that nobody decides on expires after 7 days on both sides.

### 3. `connection.cancel` (signed)

The sender removed the connection. The receiver marks it cancelled and answers `200 { "status": "cancelled" }`.
Sending this is a courtesy. The receiver must still answer `410` to anything that arrives later.

### 4. Events (signed)

These are ordinary Standard Webhooks messages, exactly like a plain webhook:

```
webhook-id: evt_…            unique per event (the same on retries: use it to drop duplicates)
webhook-timestamp: 1766400000
webhook-signature: v1,<base64 HMAC-SHA256 of "id.timestamp.body" with the secret>
{ "id": "evt_…", "type": "lead.created", "version": 1, "timestamp": "…", "data": { … } }
```

How the receiver answers:

| Situation | Answer |
|---|---|
| Active, and the event was processed or is a duplicate | `2xx` |
| Still pending | `409 { "code": "not_approved" }` |
| Rejected, disconnected, cancelled or expired | `410 Gone`. The sender turns the connection off for good. |
| Bad or old signature (more than 5 minutes) | `401` |
| A temporary problem | `5xx`. The sender retries at 1 m, 5 m, 30 m, 2 h, 6 h, 12 h and 24 h. |

## Signing (both sides)

The signature is the Standard Webhooks one. The key is the base64-decoded secret after `whsec_`.

```
signature = "v1," + base64( HMAC-SHA256( key, webhook-id + "." + webhook-timestamp + "." + rawBody ) )
```

Verify the **raw** body before parsing it. Compare in constant time. Reject timestamps more than
5 minutes away. Control messages use a `webhook-id` that starts with `msg_`.

## Rules every implementation follows

- The connection code is shown once and stored only as a SHA-256 hash. It is used once and lasts 24 hours.
- The secret is stored encrypted, and the admin never has to see or copy it.
- The webhook URL must be `https://` and public (no private or local addresses), and redirects are not followed.
- Show the admin who is asking (name and site), but treat that text as a claim. What proves the request is
  the code, which only the person you gave it to has. Show it as text, never as HTML.
- Sending starts only on `active`. Events that happen while a connection is
  pending are held, sent after approval, and discarded after a rejection.
- A receiver ignores event types that weren't approved, answering `200` with `ignored`.

## Using it in your other projects

**Step-by-step guide, test tools and checklists: [AIA-LINK-INTEGRATION.md](AIA-LINK-INTEGRATION.md).**

[`docs/examples/aia-link.mjs`](examples/aia-link.mjs) is a dependency-free Node 18+ module with both roles.
You plug in your own storage (three functions).
[`docs/examples/crm-receiver.mjs`](examples/crm-receiver.mjs) is a small working CRM built on it: a page to
create codes and approve requests, the receiving endpoint, and sending status changes back.

```js
import { createInvite, handleIncoming, approve, requestConnection, checkStatus, sendEvent } from './aia-link.mjs';

// Receiver
const { url, code } = await createInvite(store, { name: 'Landing page', baseUrl: 'https://crm.example.com/aia-link' });
app.post('/aia-link', async (req, res) => {           // raw body needed for the signature
  const out = await handleIncoming(store, { id: req.query.id, headers: req.headers, rawBody: req.rawBody, accept: ['lead.created'], onEvent });
  res.status(out.status).json(out.body);
});
await approve(store, linkId);

// Sender
const link = await requestConnection({ url, code, sender: { name: 'CRM', site: 'https://crm.example.com' }, events: ['lead.update'] });
await checkStatus(link);                               // → 'pending' | 'active' | …
await sendEvent(link, 'lead.update', { lead_id, status: 'enrolled' });
```

## The landing page's implementation

| Role | Where |
|---|---|
| Sender: Admin → Integrations → **Send data to an app** (webhook URL + optional connection code) | `api/integrations.js`, `api/_lib/link.js` |
| Receiver: Admin → Integrations → **Receive data from an app** (URL + code, Approve / Reject) | `api/links.js` (admin), `api/connect.js` (the webhook URL) |
| What it accepts as a receiver | `lead.update` with `data: { lead_id \| phone \| email, status?, note?, occurred_at? }`, the same fields as the API in `docs/CRM-RECEIVER.md` §8. A change is never sent back to the app it came from. |

### When the other app opens the LMS accounts itself (receiving side)

By default, a `lead.update` with `status: "enrolled"` also opens the course in the LMS, like a click in the admin panel.
If the other app opens LMS accounts on its own (the Sales CRM does, after its payment is confirmed), the admin ticks
**This app opens LMS accounts for the enquiries it marks Enrolled** on its card: Admin → Integrations → the Sales CRM's card.

- It is stored here only, as `opens_lms` on the connection (`PATCH /api/links?id=…`), or on the API key
  (`PATCH /api/api-keys?id=…`). It is off by default.
- **Nothing in the protocol changes.** The sender sends the same fields and gets the same answers.
- On: the enquiry is still marked Enrolled, `student.enrolled` and `lead.updated` are still sent, and the team is still
  emailed. This site doesn't ask the LMS for anything, and the student's welcome email has no sign-in button.
- A new connection starts with it off again. Tick it again if you connect the app anew.

More: [LMS-CONNECTION.md](LMS-CONNECTION.md#when-your-sales-crm-opens-the-accounts-itself).

Plain webhook URLs without a code (Zapier, Make, n8n) and API keys still work as before, for tools
that don't speak this protocol.
