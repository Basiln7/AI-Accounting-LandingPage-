# Connecting your own CRM: what the CRM must build

This guide is for the developers of the sales CRM. The landing page already sends every enquiry out as a
**signed webhook** (see [INTEGRATIONS.md](INTEGRATIONS.md)). The CRM needs **one endpoint** that receives
those webhooks and turns them into leads (sections 1–7). To send changes back, such as "this student
paid", the CRM calls the landing page's inbound API with an API key (section 8). Nothing has to change on the landing page: once the endpoint is
live, an admin adds its URL in **Admin → Integrations → + Send data to an app**.

> **Recommended: connect with AIA Link** ([AIA-LINK.md](AIA-LINK.md)). The CRM shows a webhook URL and a
> one-time connection code. The landing page admin pastes both under **Send data to an app**, and the
> CRM admin approves the request. For the other direction, the landing page gives a URL and a code
> under **Receive data from an app**, and the landing page admin approves. You need no API keys and no
> copied secrets. The kit [examples/aia-link.mjs](examples/aia-link.mjs) does the protocol; the
> sections below still apply to what the CRM does with each event.

A working, dependency-free sample CRM is in [examples/crm-receiver.mjs](examples/crm-receiver.mjs): run
`node docs/examples/crm-receiver.mjs` and open http://127.0.0.1:4000. It was tested against this landing
page in both directions. Copy it and replace its JSON-file storage with your database. Without AIA Link,
the endpoint below works with a plain webhook URL and the signing secret shown once.

```
 Landing page                                   CRM
 ────────────                                   ───
 enquiry form ─► lead.created ──┐
 admin status ─► lead.updated ──┤  POST https://crm.yourdomain.com/webhooks/landing/<source>
 admin Enrolled ► student.enrolled ┤  headers: webhook-id, webhook-timestamp, webhook-signature
 admin delete ─► lead.deleted ──┘  body: { id, type, version, timestamp, data: { lead, … } }
                                          │
                                          ▼
                     1. check the signature   2. skip if already processed   3. upsert the lead   4. reply 200
```

## 1. The endpoint

| | |
|---|---|
| Method / URL | `POST https://<crm-domain>/webhooks/landing/<source>`. `<source>` is a short key for the sending site, e.g. `website`. |
| Must be | Public **HTTPS**. The landing page refuses `http://`, IP addresses inside private networks, and redirects. |
| Reply | Any **2xx** within **8 seconds** = delivered. Anything else, or no reply, is retried after 1 min, 5 min, 30 min, 2 h, 6 h, 12 h and 24 h. |
| Body | JSON, a few KB. Read it as **raw text** first: the signature covers the exact bytes. |

Reply **200** to event types you don't handle yet (new ones may be added later), and **401** to a bad
signature. Use **5xx** only for a temporary problem on your side (database down): that's what retries are for.

## 2. Check that it really came from the landing page

Every request is signed with the destination's secret (`whsec_…`, shown once when the destination is
added). The scheme is [Standard Webhooks](https://www.standardwebhooks.com):

```
signed text  = webhook-id + "." + webhook-timestamp + "." + raw body
signature    = base64( HMAC-SHA256( key = base64-decode(secret without "whsec_"), signed text ) )
header       = "v1," + signature        (may hold several, separated by spaces)
```

Also reject a `webhook-timestamp` more than 5 minutes from now, so an old captured request can't be replayed.
Ready-made libraries: `npm i standardwebhooks` (Node), `pip install standardwebhooks` (Python), and the same
for PHP, Go, Java, Ruby and C#. The sample uses Node's built-in `crypto` instead.

Store the secret like a password (environment variable or secrets table), never in the code.

## 3. Ignore duplicates

A retry sends the **same `webhook-id`** (it equals the event's `id`). Save each processed id with a unique
constraint and answer 200 straight away when it comes again. Keep them at least a week.

## 4. What each event should do

| `type` | CRM action |
|---|---|
| `test.ping` | Nothing. Reply 200 (the admin's **Send test** button). |
| `lead.created` | Create the lead. Save `data.lead.id` as its **external id** together with the source. |
| `lead.updated` | Find by (source, external id) and update the fields. Change the stage only when `data.changes.status` is present, so a repeat enquiry doesn't undo your sales team's stage. `data.changes.resubmitted` means the person sent the form again: a good moment to alert the lead's owner. |
| `student.enrolled` | Set the stage to **Won**. |
| `lead.deleted` | Delete or anonymise the lead (privacy request on the landing page). |

**Matching.** Look up by (source, external id) first. If not found, match on `phone_e164`, so the same
person coming from another page, or already typed in by your team, doesn't become a second lead.

**Stage mapping.** `new` → New, `contacted` → Contacted, `enrolled` → Won, `not_interested` → Lost.

## 5. Fields to store

From `data.lead`:

| Field | Example | Notes |
|---|---|---|
| `id` | `6b20ea7a9343e818fa43ceef` | External id. Unique per source. |
| `name`, `first_name`, `last_name` | `Anjali Menon`, `Anjali`, `Menon` | |
| `phone_e164` | `+919847012345` | Use this for matching and click-to-call; `phone` is as typed. |
| `email`, `city` | | May be empty: only name and phone are required on the form. |
| `profile` | `Working accountant` | Student / Working accountant / CA / tax consultant / Business owner / Other |
| `plan` | `Recorded course` | Older enquiries may say Self-paced / Live batch / Mentorship. |
| `language` | `Malayalam` | Malayalam / English / Both |
| `message` | | Free text from the form. Show it as plain text, never as HTML. |
| `status`, `notes` | `new` | Set by the landing page's admin panel. |
| `submission_count`, `last_submitted_at` | `2` | How often this person sent the form. |
| `channel` | `Paid Social` | Where they came from. |
| `attribution.first_touch` / `last_touch` | `utm_source`, `utm_campaign`, `gclid`, `fbclid`, `landing`, `at` | Which ad or campaign brought them. Keep these for reporting and ad conversion uploads. |
| `created_at`, `updated_at` | ISO time | |

A full example payload is in [INTEGRATIONS.md](INTEGRATIONS.md#payload).

## 6. Other pages and sites

Every enquiry from **this** site, whatever page it was sent from, arrives through the same destination.
For more landing sites:

- **Another site built from this codebase:** in its admin, add a destination with the same endpoint and its
  own source key, e.g. `/webhooks/landing/gst-course`. Each source gets its own secret, so one leaked
  secret never affects the others, and the CRM knows which site each lead came from.
- **A page built some other way** (WordPress, a page builder, a different stack): don't post from the
  visitor's browser straight to the CRM, because anything in the page, including a key, is public. Either
  send the form to that site's own server, which then calls the CRM signed the same way, or give the CRM a
  separate public "lead capture" endpoint with a captcha and a per-IP rate limit.

## 7. Try it before the CRM is live

1. Run the sample: `SOURCES='{"website":"<secret>"}' PORT=4000 node docs/examples/crm-receiver.mjs`.
2. Make it reachable over HTTPS, for example with `cloudflared tunnel --url http://localhost:4000`, or
   deploy it to a test server.
3. In **Admin → Integrations**, add a destination with `https://<that address>/webhooks/landing/website`, tick
   all four events, copy the secret into `SOURCES`, and restart the sample.
4. Press **Send test**, then send an enquiry from the website. The sample prints each event, and the
   **Delivery log** shows **Delivered**.

When the CRM is ready, change the destination's URL to the real endpoint. Nothing else changes.

## 8. Updating enquiries from the CRM (the other direction)

When the student pays or your team calls them, the CRM tells the landing page, and the landing page
does exactly what a click in its admin panel does:

```
 CRM: deal Won / payment received
        │  POST https://<site>/api/inbound   Authorization: Bearer aia_…
        ▼
 Landing page: status → Enrolled, note added
        ├─► student.enrolled webhook → LMS creates the student's account
        ├─► team email + the student's welcome email (sent once)
        └─► lead.updated webhook to every other destination (not back to the CRM itself)
```

### Get a key

In **Admin → Integrations → API keys**, press **+ New API key**, name it (e.g. "Sales CRM") and, under
*Don't send its own changes back to*, pick the CRM's destination. The key (`aia_…`) is shown **once**.
Store it like a password on the CRM's server. A key can only change status and add notes: it cannot
list, read or delete enquiries. Each tool gets its own key, so one can be turned off on its own.

### Check the key (changes nothing)

```bash
curl https://<site>/api/inbound -H "Authorization: Bearer $LANDING_API_KEY"
# 200 {"ok":true,"key":{"name":"Sales CRM","scopes":["leads:update"]}}
```

### Update an enquiry

```bash
curl -X POST https://<site>/api/inbound \
  -H "Authorization: Bearer $LANDING_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: deal-48213-won" \
  -d '{"lead_id":"6b20ea7a9343e818fa43ceef","status":"enrolled","note":"Paid ₹1,499 by UPI","occurred_at":"2026-12-22T10:30:00Z"}'
```

| Field | Required | Meaning |
|---|---|---|
| `lead_id` | one of these three | `data.lead.id` from the webhook. Best: always exact. |
| `phone` | | Any format (`98470 12345`, `+91…`). Unique per enquiry. |
| `email` | | Used last; refused with 409 if two enquiries share it. |
| `status` | `status` and/or `note` | `new`, `contacted`, `enrolled`, `not_interested`. Also accepted: `won`/`paid` → enrolled, `lost` → not_interested. |
| `note` | | Up to 1000 characters. Added as a new line in the enquiry's notes: `[22 Dec, 04:00 pm · Sales CRM] Paid ₹1,499 by UPI`. |
| `occurred_at` | optional | When it happened in the CRM (ISO 8601). If the landing page has a newer status change, this one is skipped as `stale`, so late or out-of-order calls never undo a newer change. |

Unknown fields are refused (400), so a typo like `"stauts"` is never silently ignored.

**Answer** (200):

```json
{ "ok": true, "applied": true, "lead": { "id": "6b20…", "status": "enrolled" },
  "changes": { "status": { "from": "contacted", "to": "enrolled" }, "notes": true },
  "matched_by": "lead_id", "request_id": "6b2a46ff543ef04854787353" }
```

`applied: false` comes with `reason`: `no_change` (already that status) or `stale` (see `occurred_at`).
Both are successes: don't retry them.

### Retries: send an Idempotency-Key

Send a unique `Idempotency-Key` for every change, e.g. `deal-<id>-won` or a UUID, and **reuse it when
retrying the same change**. A retry is then answered with the first result (header
`Idempotent-Replayed: true`) and is never applied twice, so the student never gets two welcome emails
and the note isn't added twice. This follows the IETF
[Idempotency-Key draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/).
Keys are remembered for 90 days.

### Errors

Every error is `{"error": "<readable message>", "code": "<code>", "request_id": "…"}`.

| HTTP | `code` | What to do |
|---|---|---|
| 400 | `invalid_request`, `invalid_json`, `nothing_to_update` | Fix the request. Don't retry as is. |
| 401 | `unauthorized` | Wrong, deleted or turned-off key. |
| 403 | `browser_not_allowed` | The call came from a browser. Call from the server. |
| 404 | `lead_not_found` | No enquiry matches. Check `lead_id` / phone. |
| 409 | `ambiguous` | Two enquiries share the email: send `lead_id` or `phone`. |
| 409 | `request_in_progress` | The same Idempotency-Key is still being processed. Retry after `Retry-After` seconds. |
| 413 / 415 | `too_large`, `unsupported_media_type` | Body over 8 KB / not `application/json`. |
| 422 | `idempotency_key_reused` | That key was used for a different change. Use a new key. |
| 429 | `rate_limited` | Over 120 requests a minute for the key (or 20 wrong keys in 15 minutes from one address). Wait `Retry-After` seconds. |
| 5xx | `server_error` | Retry with backoff (e.g. 1 s, 5 s, 30 s, 5 min), same Idempotency-Key. |

Retry only 409 `request_in_progress`, 429 and 5xx. Everything else needs a change first.

### Node example

```js
async function markEnrolled(leadId, dealId, note) {
  const res = await fetch(process.env.LANDING_URL + '/api/inbound', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.LANDING_API_KEY,
      'Content-Type': 'application/json',
      'Idempotency-Key': `deal-${dealId}-won`
    },
    body: JSON.stringify({ lead_id: leadId, status: 'enrolled', note, occurred_at: new Date().toISOString() })
  });
  const body = await res.json();
  if (res.ok) return body;                                   // applied, no_change or stale
  if (res.status === 429 || res.status >= 500 || body.code === 'request_in_progress') throw Object.assign(new Error(body.error), { retry: true });
  throw new Error(`${body.code}: ${body.error}`);            // needs fixing, don't retry
}
```

Every request, accepted or refused, is listed in **Admin → Integrations → Incoming updates** for 90
days, with the `request_id` the CRM received.

### Security notes

- The key goes in the `Authorization` header only, never in a URL or a web page.
- Only a hash of the key is stored on the landing page. A lost key can't be shown again: delete it and
  make a new one. A leaked key: delete it at once; the new key works immediately.
- Requests from browsers (with an `Origin` header) are refused.
- Wrong keys are rate-limited per address, and each key is limited to 120 requests a minute.

## Checklist

- [ ] HTTPS endpoint `POST /webhooks/landing/<source>`, answers within 8 s
- [ ] Signature verified on the raw body, timestamp within 5 minutes, 401 otherwise
- [ ] Processed event ids stored; duplicates answered 200 without changes
- [ ] Leads upserted by (source, external id), then by phone
- [ ] Stage changed only on real status changes; Enrolled → Won
- [ ] `lead.deleted` deletes or anonymises the lead
- [ ] Unknown event types answered 200
- [ ] Secrets stored outside the code, one per source
- [ ] Updates back to the landing page: `POST /api/inbound` with the API key, `lead_id`, an Idempotency-Key per change, retries only on 409 in progress / 429 / 5xx
