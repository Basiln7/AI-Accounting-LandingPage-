# Ad tracking and duplicate enquiries

## What the website records

Every enquiry records **where the person came from**, at two moments:

| | Meaning | Kept |
|---|---|---|
| **First came from** (`first_touch`) | The visit that first brought them to the site | 90 days in their browser, then forever on the lead |
| **Latest source** (`last_touch`) | The most recent visit that came from an ad, a post or another website. A later *direct* visit (typed address, bookmark) or a form sent from another phone or browser does **not** replace it. | Updated each time they come back through a campaign |

For each visit it keeps:
- the UTM tags (`utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, `utm_id`);
- the ad click IDs: Google Ads `gclid` / `gbraid` / `wbraid`, Meta `fbclid`, Microsoft Ads `msclkid`, TikTok `ttclid`, LinkedIn `li_fat_id`, X `twclid`;
- the referring website (without its query string, which can contain personal data);
- the landing page and the time.

The server sorts each visit into a **channel**: Paid Search, Paid Social, Display, Paid Other, Organic Search, Organic Social, WhatsApp / Messaging, Email, Affiliate, Offline / QR, Referral, Other Campaign, Direct or Unknown.

Where to see it:
- **Admin → Enquiries:** the *Source* column and the *All sources* filter.
- **Details dialog:** "First came from", "Latest source", the ad click IDs and every past submission.
- **CSV export:** one column per field.
- **Webhooks:** `data.lead.channel` and `data.lead.attribution.first_touch / last_touch`, so your CRM receives all of it.

No cookies are used. The data stays in the visitor's browser (localStorage) until they send the form. Mention it in your privacy policy: "we record which advert or link brought you to the site".

## Tag every link you share

The channel is only as good as the tags. Use **lowercase** and the same spelling every time.

| Where | Link to use |
|---|---|
| **Instagram / Facebook ads** | In Ads Manager → Ad → *URL parameters*: `utm_source={{site_source_name}}&utm_medium=paid_social&utm_campaign={{campaign.name}}&utm_content={{ad.name}}` |
| **Google Ads** | Turn on **auto-tagging** (adds `gclid`). Optionally a tracking template: `{lpurl}?utm_source=google&utm_medium=cpc&utm_campaign={campaignid}&utm_term={keyword}` |
| **Instagram bio / organic post** | `https://<site>/?utm_source=instagram&utm_medium=social&utm_campaign=bio` |
| **YouTube description** | `…/?utm_source=youtube&utm_medium=social&utm_campaign=<video-name>` |
| **WhatsApp broadcast / status** | `…/?utm_source=whatsapp&utm_medium=broadcast&utm_campaign=<jan-batch>` |
| **Email newsletter** | `…/?utm_source=newsletter&utm_medium=email&utm_campaign=<issue>` |
| **QR code on a poster or seminar** | `…/?utm_source=<seminar-kochi>&utm_medium=qr&utm_campaign=<jan-batch>` |
| **Partner / affiliate** | `…/?utm_source=<partner-name>&utm_medium=affiliate` |

Notes:
- Meta adds `fbclid` to **every** click from Facebook and Instagram, paid or not. That's why ads must carry `utm_medium=paid_social` to be counted as **Paid Social**. Without it, the visit counts as Organic Social.
- Google's `gclid` always means a Google Ads click, so those visits count as Paid Search even without UTM tags.

## Duplicate enquiries are merged

The **phone number** identifies a person. `98470 12345`, `+91 98470 12345`, `09847012345` and `0091 98470 12345` are treated as the same number.

When someone sends the form again:
- **One lead, not two.** The admin list shows a badge such as **×3**, and the details show every submission (the latest 20) with its date, plan, message and source.
- **Newer details replace older ones**, but empty fields never erase saved data. For example, a second form without an email keeps the email from the first.
- **Notes and status are kept.** A lead marked *Not interested* who comes back is reopened as *New*. An *Enrolled* student stays enrolled.
- **"First came from" never changes; "Latest source" is updated.** Credit goes to the ad that first found them and to the one that brought them back.
- **Connected tools get `lead.updated`, not a second `lead.created`.** The event has `changes.resubmitted = { count, channel }` and `changes.fields` (what changed), so the CRM updates the same record.
- **The visitor sees the same "Thank you" either way**, so the form can't be used to find out whether a number is already registered.
- **It's safe when submissions arrive at the same moment:** a unique database index on the phone number means two forms at once still give one lead.

Two people with **different phone numbers but the same email** (for example, a parent applying for two children) stay **separate** leads.

### Enquiries saved before this update

Run the one-time upgrade. It merges existing duplicates and fills in the new fields:

```powershell
npm run migrate:leads              # dry run: shows what would change
npm run migrate:leads -- --apply   # do it
```

Against Atlas, set `MONGODB_URI`, `MONGODB_DB` and `SESSION_SECRET` first, the same way as `npm run admin`. For each number:
- the **oldest** lead is kept;
- the most advanced status wins (Enrolled > Contacted > New > Not interested);
- notes are combined, and the full history is kept;
- connected tools receive `lead.updated` for the kept lead, and `lead.deleted` with `reason: "merged"` and `merged_into` for each removed one.

Running it twice is safe.

## Using this data for ad optimisation (next step)

With the click IDs stored, the ad platforms can learn which ads produce **students**, not just form fills:
- **Google Ads offline conversions:** when a lead becomes `student.enrolled`, send its `gclid` and the enrolment time to Google Ads. Zapier, Make and n8n have a "Google Ads – upload offline conversion" step.
- **Meta Conversions API:** send a `Lead` event on `lead.created` and a `Purchase` event on `student.enrolled`, with the `fbclid` formatted as `fbc` (`fb.1.<timestamp in ms>.<fbclid>`) and the hashed phone and email. This needs a consent line in the privacy policy.

Both can be built as webhook destinations, using the event layer described in [INTEGRATIONS.md](INTEGRATIONS.md).
