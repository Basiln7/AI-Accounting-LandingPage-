# Integrations: connecting the website to an LMS, CRM or any other software

> **Your own LMS (lms.anyitems.in) is connected in a simpler way: see [LMS-CONNECTION.md](LMS-CONNECTION.md).** This page is for other software.

The website doesn't talk to each tool in its own special way. It announces **events**, such as "a new enquiry arrived" or "this person enrolled", and sends each one as a **signed webhook** to every destination you add in **Admin → Integrations**. Any system that can receive a webhook can be connected, either directly or through an automation tool such as **n8n, Make, Zapier or Pabbly**. Switching CRM or LMS later means changing a URL, not rewriting the website.

```
 Website / admin panel                  MongoDB                         Your tools
 ─────────────────────                  ───────                         ──────────
 enquiry form  ──► save lead ──► events (outbox) ──► deliveries ──►  signed POST ──►  CRM   (lead.created → new lead)
 admin: Enrolled ──────────────►  "student.enrolled"     │      ──►  signed POST ──►  LMS   (student.enrolled → create account)
 admin: delete ────────────────►  "lead.deleted"         │      ──►  signed POST ──►  n8n / Make / Zapier → anything else
                                                          │
                       failed? retried at 1 min, 5 min, 30 min, 2 h, 6 h, 12 h, 24 h
                       (any page view or admin visit, next event, daily cron, "Retry" button)
```

## Why it is built this way

| Decision | Why |
|---|---|
| **Events, not one-off connections** | The website doesn't need to know which CRM or LMS you use. New tools are added from the admin panel, with no code changes. |
| **Outbox in MongoDB** | The event is saved before anything is sent. If a destination is down or a function times out, nothing is lost: the delivery job waits in the database and is retried. |
| **[Standard Webhooks](https://www.standardwebhooks.com) signatures** | An open spec used by many platforms. Receivers can verify messages with ready-made libraries in Node, Python, PHP, Go, Java and others, instead of custom code. |
| **Retries with backoff and jitter** | Short outages fix themselves. About two days of retries cover a weekend outage, and the jitter spreads retries so a recovering server isn't flooded. |
| **Same event id on every retry** | Receivers can safely ignore duplicates. |
| **One account per student** | If a student is marked Enrolled twice (e.g. set back to Contacted by mistake, then Enrolled again), a second `student.enrolled` with a *new* event id is sent. The LMS should look the student up by `data.lead.id` (or email) before creating an account. In n8n/Make/Zapier, use a "find or create user" step. |
| **Runs on Vercel + MongoDB you already have** | No queue service to pay for. If volume ever needs it, the delivery engine (`api/_lib/events.js`) can move to a managed queue (e.g. Upstash QStash, Inngest) without touching the code that emits events. |

## Events

| Event | When | Typical use |
|---|---|---|
| `lead.created` | Someone sends the enquiry form | Create a lead in the CRM; notify the sales team |
| `lead.updated` | Status or notes change in the admin panel | Keep the CRM lead's stage in sync |
| `student.enrolled` | An enquiry is marked **Enrolled** (by your team, your CRM, or an online payment: then `enrolled_via` is `payment`) | **Create the student's LMS account and enrol them in the course** |
| `lead.deleted` | An enquiry is deleted | Delete or anonymise the CRM copy (privacy) |
| `payment.succeeded` | Someone paid online (Razorpay, see [RAZORPAY.md](RAZORPAY.md)) | Record the sale. `data.payment` has the amount in paise and the payment ID |
| `payment.refunded` | A payment was refunded, fully or partly | Record it; remove access if you want to |
| `test.ping` | "Send test" button | Check that the connection works |

Each destination picks the events it wants. For example, an LMS might take only `student.enrolled`, while a CRM takes all four.

### Payload

```json
{
  "id": "evt_9f3c1a0b2d4e6f8a1b3c5d7e",
  "type": "student.enrolled",
  "version": 1,
  "timestamp": "2026-12-15T07:22:01.578Z",
  "data": {
    "lead": {
      "id": "6b20ea7a9343e818fa43ceef",
      "name": "ശ്രീലക്ഷ്മി പ്രദീപ്",
      "first_name": "ശ്രീലക്ഷ്മി",
      "last_name": "പ്രദീപ്",
      "phone": "+91 94470 55555",
      "phone_e164": "+919447055555",
      "email": "sreelakshmi@example.com",
      "city": "Thrissur",
      "profile": "Working accountant",
      "plan": "Live batch",
      "language": "Malayalam",
      "message": "…",
      "source": "website",
      "status": "enrolled",
      "notes": "Paid by UPI",
      "submission_count": 2,
      "last_submitted_at": "2026-12-15T07:21:30.191Z",
      "channel": "Paid Search",
      "attribution": {
        "first_touch": { "channel": "Paid Social", "utm_source": "instagram", "utm_medium": "paid_social", "utm_campaign": "jan_batch_reels", "fbclid": "IwAR…", "landing": "/", "at": "2026-12-12T10:02:11.000Z" },
        "last_touch":  { "channel": "Paid Search", "utm_source": "google", "utm_medium": "cpc", "utm_campaign": "brand_search", "gclid": "Cj0K…", "landing": "/", "at": "2026-12-15T07:20:58.000Z" }
      },
      "created_at": "2026-12-12T10:03:40.191Z",
      "updated_at": "2026-12-15T07:22:01.570Z"
    },
    "plan": "Live batch",
    "enrolled_via": "admin",
    "changed_by": "admin@yourdomain.com"
  }
}
```

- `data.lead.id` is the website's permanent id for this person. **Store it in the CRM or LMS** (for example in an "External ID" field) and use it to find the record again on later events.
- `lead.updated` also has `data.changes`, e.g. `{ "status": { "from": "new", "to": "contacted" } }`, or `"notes": true` when the notes changed. When the **same person sends the form again** (same phone number), you get `lead.updated` (not a second `lead.created`) with `changes.resubmitted = { "count": 2, "channel": "Paid Search" }` and `changes.fields` listing what changed, and `changed_by: "website"`.
- `channel` and `attribution` say which ad, post or link brought the person (first and latest). `submission_count` is how many times they sent the form. See [AD-TRACKING.md](AD-TRACKING.md).
- `lead.deleted` has only `id`, `email`, `phone` and `phone_e164`: enough to find and erase the record, and nothing more. When duplicates are merged by `npm run migrate:leads`, it also has `reason: "merged"` and `merged_into` (the id that was kept).
- `phone_e164` is the phone in international format (`+91…` is assumed for 10-digit numbers), which most CRMs, LMSs and WhatsApp tools need.
- `version` changes only if the payload format changes in a way that breaks existing receivers. New fields may be added at any time, so ignore fields you don't use.

## Receiving webhooks (for whoever builds the other side)

Every request is a `POST` with `content-type: application/json` and these headers:

| Header | Meaning |
|---|---|
| `webhook-id` | The event id. It stays the same on every retry, so **ignore an id you have already processed.** |
| `webhook-timestamp` | Unix seconds when this attempt was signed. **Reject anything more than 5 minutes old.** |
| `webhook-signature` | `v1,<base64>`: HMAC-SHA256 of `"{webhook-id}.{webhook-timestamp}.{raw body}"`, keyed with the base64-decoded part of the secret after `whsec_`. |

Answer with any **2xx within 8 seconds**. Anything else, including redirects, counts as a failure and is retried. Do slow work, like calling the LMS API, after replying, or keep it fast.

**Node.js** (the same check as `scripts/webhook-receiver.mjs`):
```js
import crypto from 'node:crypto';
function verify(secret, id, timestamp, rawBody, header) {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest();
  return header.split(' ').some((p) => {
    const given = Buffer.from(p.replace(/^v1,/, ''), 'base64');
    return p.startsWith('v1,') && given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}
```
Or use the official library: `npm i standardwebhooks`, then `new Webhook(secret).verify(rawBody, headers)`. Python, PHP and other languages have equivalents.

**PHP** (e.g. a WordPress-based LMS such as Tutor LMS or LearnDash):
```php
$secret = base64_decode(substr(getenv('WEBHOOK_SECRET'), 6));      // strip "whsec_"
$id = $_SERVER['HTTP_WEBHOOK_ID']; $ts = $_SERVER['HTTP_WEBHOOK_TIMESTAMP'];
$body = file_get_contents('php://input');                          // the RAW body
$expected = 'v1,' . base64_encode(hash_hmac('sha256', "$id.$ts.$body", $secret, true));
$ok = abs(time() - (int)$ts) <= 300 && in_array($expected, explode(' ', $_SERVER['HTTP_WEBHOOK_SIGNATURE']), true);
if (!$ok) { http_response_code(401); exit; }
```

Always verify the **raw** request body. If a framework parses the JSON first and re-serialises it, the signature won't match.

## Recipes

### 1. Create the student's LMS account when they enrol
1. Destination: your LMS's webhook URL, or an n8n/Make/Zapier webhook URL. Events: `student.enrolled`.
2. On each event, after verifying it:
   1. Look up the user by `data.lead.email`, or by your stored `data.lead.id`.
   2. If they don't exist, create them with `first_name`, `last_name`, `email` and `phone_e164`, and let the LMS email them a "set your password" link.
   3. Enrol them in the course that matches `data.plan` (Self-paced / Live batch / Mentorship).
3. Examples:
   - **Moodle:** the web-service functions `core_user_create_users` and `enrol_manual_enrol_users`.
   - **WordPress LMS** (Tutor, LearnDash, LifterLMS): create a WP user, then enrol them using the plugin's REST API or a small plugin with the PHP check above.
   - **Hosted LMS** (Teachable, Thinkific, Graphy, etc.): use its API or its Zapier/Make app.

The LMS stays the place where students log in, so passwords live in one system only.

### 2. Every enquiry becomes a CRM lead
1. Destination: CRM (or n8n/Make/Zapier). Events: `lead.created`, `lead.updated`, `lead.deleted`.
2. `lead.created`: create a lead with name, phone, email, city, plan and message, plus `data.lead.id` as its external id. Set the source to "Website".
3. `lead.updated`: find the lead by external id and update its stage. Suggested mapping: `new` → New, `contacted` → Contacted, `enrolled` → Won, `not_interested` → Lost.
4. `lead.deleted`: delete or anonymise the lead.

This works with Zoho CRM, HubSpot, LeadSquared, Freshsales, Salesforce or a Google Sheet; only the action step in your automation tool changes.

### 3. Notify the team instantly
Send `lead.created` to an automation tool and post to WhatsApp, Slack, Telegram or email.

## Running it

- **Add a destination:** Admin → Integrations → *Add destination*, then pick the events. Copy the **signing secret**: it is shown only once. Press **Send test** to check the connection.
- **Watch deliveries:** the *Delivery log* shows every send, with result, HTTP status, error and next retry time. *Details* shows the exact data sent and the receiver's reply.
- **Recover from an outage:** retries are automatic. Press **Retry** on one row, or **Retry all failed**, once the other side is fixed.
- **Lost or leaked secret:** press **New secret**, then update the receiving side. The old secret stops working immediately.
- **Pause a tool:** use its On/Off switch. While off, nothing is queued for it.
- **History:** events and deliveries are deleted automatically after 90 days.
- **If you change `SESSION_SECRET`:** the stored webhook secrets can't be decrypted any more, so press *New secret* on each destination.

### Settings

| Variable | Where | What |
|---|---|---|
| `CRON_SECRET` | Vercel | Lets Vercel Cron call `/api/dispatch` to retry due deliveries. |
| `ALLOW_PRIVATE_WEBHOOKS=1` | `.env.local` only | Allows `http://localhost` destinations for local testing. It is ignored on Vercel, where destinations must be public `https://` URLs. |

The retry schedule in `vercel.json` is daily (`0 3 * * *`), the most frequent Vercel Hobby allows. Due retries are also sent whenever someone opens the website or the admin panel (at most once a minute), whenever a new event is sent, and by the admin buttons, so on a site with visitors a retry goes out within minutes of its due time. On a very quiet site, a retry can wait until the next visit or until 3 am. On Vercel Pro, use `*/5 * * * *`. Alternatively, a free external cron service (e.g. cron-job.org) can call `GET https://<site>/api/dispatch` every 5 minutes with the header `Authorization: Bearer <CRON_SECRET>`.

## Connecting your own apps: URL + code + approval (AIA Link)

For your own projects (CRM, LMS, other sites), use [AIA-LINK.md](AIA-LINK.md) instead of copying secrets and keys:

- **Send data to an app**: paste the app's webhook URL and its connection code, then tick the events.
  The connection is saved *waiting for approval* and stays off. The other app's admin sees who is asking
  and what will be sent, then approves or rejects. This site asks for the decision every minute, and
  "Check now" asks at once. Enquiries that arrive meanwhile are held here and sent on
  approval, or cancelled on rejection. A rejected or later disconnected connection
  turns itself off (`410 Gone`).
- **Receive data from an app**: you get a webhook URL (`/api/connect?id=lnk_…`) and a one-time code
  (24 hours, single use). The other app's request appears under *Waiting for your approval*. This site
  accepts `lead.update` (status and notes, the same fields as the API below). A change is never sent
  back to your destination on the sender's site.

Code: `api/_lib/link.js`, `api/connect.js`, `api/links.js`. Kit for other projects: `docs/examples/aia-link.mjs`.
How to add it to your other projects and test any of them: [AIA-LINK-INTEGRATION.md](AIA-LINK-INTEGRATION.md).
Tests: `npm run test:link` (41 checks, both roles, with the kit as the other app).

## The other direction: other software updating enquiries

Built. Your CRM, payment system or automation tool can change an enquiry's status and add notes with
`POST /api/inbound` and an API key from **Admin → Integrations → API keys**. It has the same effect as a
click in the admin panel: `lead.updated`, and on Enrolled `student.enrolled` (LMS) plus the emails. The
change is not sent back to the destination linked to the key, so the two systems never loop.

| Decision | Why |
|---|---|
| **One key per tool, shown once, stored as a SHA-256 hash** (`aia_<id>_<secret>`) | A database leak doesn't leak working keys. The `aia_` prefix makes a key in code or logs easy to spot. One tool can be turned off without touching the others. |
| **Smallest possible permission** (`leads:update`) | A leaked key can change a status, but can't download, list or delete your enquiries. |
| **Idempotency-Key** ([IETF draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/)) | A retried request is answered from the first result: no second welcome email, no duplicate note. |
| **`occurred_at` / stale check** | A late or out-of-order call never undoes a newer change. |
| **Compare-and-set on status and notes** | The admin and the CRM changing the same enquiry at the same moment never overwrite each other. |
| **Same code path as the admin panel** (`api/_lib/lead-update.js`) | Webhooks, LMS and emails behave identically, whoever changed the status. |
| **Server-to-server only, rate-limited, every request logged** | Browser calls (Origin header) are refused, wrong keys are slowed down per address, and **Incoming updates** shows every request for 90 days. |

Full reference for the CRM developers: [CRM-RECEIVER.md → section 8](CRM-RECEIVER.md#8-updating-enquiries-from-the-crm-the-other-direction).
Tests: `npm run test:inbound` (39 checks against a local server).

## Building on it later

The parts below aren't built yet. The event layer is designed so each one plugs in without changing the existing integrations.

| Future feature | How it fits |
|---|---|
| **Student sign-up on the website** | Emit `student.signed_up`. Someone who signs up but doesn't pay is still a `lead.created` for the CRM. Keep logins in **one** place: prefer the LMS's own login, or single sign-on, over a second password store on the website. |
| **Built-in connectors** | Destinations already have a `type` (`webhook` today). A `hubspot` or `zoho` type can be added in `api/_lib/events.js` with its own sender, reusing the same outbox, retries and delivery log. |
| **More events** | Add the name and description to `EVENT_TYPES` in `api/_lib/events.js` and call `emit()` where it happens. It then appears automatically as a checkbox in the admin panel. |

## Testing

- `npm run test:integrations` runs 87 checks against a local test server: signatures against the official test vector, every event, retries, timeouts, redirects, secret rotation, the SSRF block, 20 parallel enquiries, and Malayalam, emoji and malformed input. See the README for how to run it.
- `npm run webhook:receiver` is a working receiver to watch events arrive locally, and a reference implementation for the other side.
