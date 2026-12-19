# AI-Accounting-LandingPage-

Course sales page for **The Ai Accounting**: the *AI for Accountants* course, in English and Malayalam (മലയാളം), with an admin panel.

- **Website** (`index.html`): the course page with an enquiry ("Reserve your seat") form
- **Admin** (`/admin/`): sign in to see and manage enquiries, and change the phone number, WhatsApp, email, Instagram, YouTube, address and next batch date

## How it works

```
Browser ──► Vercel (static files + 3 serverless functions in /api) ──► MongoDB Atlas
```

| Endpoint | Who | What |
|---|---|---|
| `POST /api/leads` | anyone | submit an enquiry (validated, honeypot, max 5 per 10 min per IP; same phone number = same lead) |
| `GET/PATCH/DELETE /api/leads` | admin | list, update status/notes, delete |
| `GET /api/settings` | anyone | contact details shown on the page (CDN-cached 30 s) |
| `PUT /api/settings` | admin | save contact details |
| `GET/POST/DELETE /api/auth` | — | session check / sign in / sign out |
| `/api/integrations` | admin | webhook destinations (LMS, CRM…), delivery log, test, retry |
| `GET /api/dispatch` | Vercel Cron | retries webhooks that failed (needs `CRON_SECRET`) |

**One lead per person, with its ad source:** a repeat enquiry from the same phone number (in any format) updates the existing lead and adds to its history, instead of creating a duplicate. Every lead records which ad, post or link first brought the person and which brought them back: UTM tags, Google/Meta/Microsoft/TikTok/LinkedIn click IDs and the referring site, sorted into channels such as *Paid Social* or *Organic Search*. See **[docs/AD-TRACKING.md](docs/AD-TRACKING.md)**, which includes ready-to-paste link tags for Meta ads, Google Ads, WhatsApp and QR codes.

**Integrations (LMS, CRM, any other software):** every enquiry and every change in the admin panel becomes an **event** (`lead.created`, `lead.updated`, `student.enrolled`, `lead.deleted`). Events are stored in MongoDB first (an *outbox*), then sent as **signed webhooks** to every destination added under **Admin → Integrations**. Failed sends are retried with backoff for about two days, and nothing is lost if a destination is down. Marking someone **Enrolled** is the signal for an LMS to create the student's account, and every new enquiry can go to a CRM as a lead. The full guide, with payloads, signature checking and ready-made recipes, is in **[docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)**.

**Security:**
- **Admin logins:** stored in MongoDB (`admins` collection). Passwords are saved only as salted **scrypt** hashes, never in plain text. A signed, HttpOnly, `SameSite=Strict` cookie keeps you signed in for 12 hours.
- **Sessions follow the database:** changing an admin's password or removing the admin signs out their open sessions straight away. A wrong email takes as long to reject as a wrong password, so nobody can work out which emails are admins.
- **Brute-force limit:** 8 failed logins lock that IP out for 15 minutes.
- **Cross-site request protection:** every request that changes data needs a same-origin `X-Requested-With` header.
- **Input checks:** all input is validated and length-capped on the server, and objects or arrays in any field are rejected (400), so MongoDB `$operator` injection doesn't work.
- **Webhooks:** signed with HMAC-SHA256 (Standard Webhooks). Each destination's secret is shown once and stored encrypted (AES-256-GCM). Destinations must be public `https://` addresses, so the server can't be pointed at internal networks.
- **No raw IPs stored:** visitor IPs are kept only as a keyed hash, for rate limiting.
- **Browser headers:** strict Content-Security-Policy and security headers (`vercel.json`).
- **Admin panel:** `noindex`, and it renders enquiry text as plain text, never as HTML.

## Deploy (Vercel + MongoDB Atlas): about 15 minutes

### 1. MongoDB Atlas (free)
1. Sign up at https://www.mongodb.com/cloud/atlas/register and create a **Free** cluster. Pick the **Mumbai (ap-south-1)** region on AWS, the closest to Kerala.
2. **Database Access → Add New Database User.** Use a username and an auto-generated password, with the role *Read and write to any database*.
3. **Network Access → Add IP Address → `0.0.0.0/0`.** Vercel functions don't have fixed IPs, so this is required; the database password still protects the data.
4. **Connect → Drivers:** copy the connection string and put the password from step 2 into it.

### 2. Vercel
1. Go to https://vercel.com/new → **Import** the GitHub repo `Basiln7/AI-Accounting-LandingPage-`. Framework preset: **Other**. No build command.
2. Before clicking Deploy, open **Environment Variables** and add:

   | Name | Value |
   |---|---|
   | `MONGODB_URI` | the connection string from Atlas step 4 |
   | `MONGODB_DB` | `aiaccounting` |
   | `SESSION_SECRET` | 64 random characters: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
   | `CRON_SECRET` | another random value (same command). Vercel Cron uses it to retry failed webhooks. |

3. **Deploy.** Every push to `main` redeploys automatically, and every other branch gets its own preview URL.
4. In **Project Settings → Functions**, set the region to **Mumbai (bom1)** so it sits next to the database.
5. **Create your admin login** in the live database, from this folder on your computer (the password is typed at a hidden prompt):
   ```bash
   npm install
   MONGODB_URI="<Atlas connection string>" MONGODB_DB=aiaccounting npm run admin -- add you@example.com
   ```
   In PowerShell: `$env:MONGODB_URI="<Atlas connection string>"; $env:MONGODB_DB="aiaccounting"; npm run admin -- add you@example.com`
6. Open `https://<your-project>.vercel.app/admin/`, sign in, and fill in **Site settings**. If the live database already has enquiries from before the de-duplication update, run `npm run migrate:leads` against it (dry run first, then `-- --apply`). See docs/AD-TRACKING.md.
7. **Webhook retries.** `vercel.json` runs the retry job once a day, which is the most Vercel Hobby allows. Failed sends are also retried whenever a new event happens, and by the **Retry** buttons. On **Pro**, change the schedule in `vercel.json` to every 5 minutes (`*/5 * * * *`) for faster retries.
8. Once you know the final domain, replace the `basiln7.github.io` URLs in `index.html` (`og:image`, `og:url`, `canonical`) with it.

### Managing admins

| Task | Command (with `MONGODB_URI` / `MONGODB_DB` pointing at the database) |
|---|---|
| Add an admin, or change a password | `npm run admin -- add someone@example.com` |
| List admins and their last login | `npm run admin -- list` |
| Clear a "Too many attempts" lockout | `npm run admin -- unlock` |
| Remove an admin | `npm run admin -- remove someone@example.com` |

Passwords need 10+ characters. Changing a password or removing an admin signs that person out everywhere.

### Cost

| | Free tier | When you'd pay |
|---|---|---|
| **MongoDB Atlas** | Free cluster: 512 MB (roughly 500,000+ enquiries) | Never, at this size |
| **Vercel** | Hobby: free, but **non-commercial use only** | Selling a course is commercial, so Vercel's terms require **Pro: $20/month** (1 TB bandwidth included) |
| **Domain** (optional) | — | ~₹800–1,200/year for a `.com` or `.in` |

## Run locally

Needs Node 20.19+ and a MongoDB, either local or an Atlas test database.

```bash
npm install
cp .env.example .env.local   # then fill in the values
npm run admin -- add you@example.com   # create a local admin
npm run dev                  # http://localhost:5188  and  /admin/
npm run test:api             # 39 end-to-end API checks (cleans up after itself)
```

**Integration tests** (87 checks: duplicate merging (including 15 simultaneous forms), ad tracking, signatures, retries, failures, security, 20 parallel enquiries, Malayalam/emoji/odd input). Run them against a second dev server that uses a throwaway database:
```powershell
# terminal 1
$env:PORT="5199"; $env:MONGODB_DB="aiaccounting_test"; npm run dev
# terminal 2 (create the test admin in that database first: $env:MONGODB_DB="aiaccounting_test"; npm run admin -- add admin@example.test)
$env:BASE="http://localhost:5199"; $env:MONGODB_DB="aiaccounting_test"; npm run test:integrations
```
Both need `ALLOW_PRIVATE_WEBHOOKS=1` and `CRON_SECRET` in `.env.local`. To watch webhooks arrive while you click around, run `npm run webhook:receiver` (with `WEBHOOK_SECRET` set to the destination's secret) and add `http://127.0.0.1:5300/webhook` as a destination.

`npm run test:api` signs in with `TEST_ADMIN_EMAIL` / `TEST_ADMIN_PASSWORD`, and its last check locks logins from your IP for 15 minutes. Run it against a local or preview database, not the live one. To test against a Vercel preview, set `BASE=https://….vercel.app` (and the same admin values).

**Design-only preview without a database:** set `backend: 'demo'` in `js/config.js`. In demo mode, data stays in your browser and the admin password is `admin123`. Never deploy in demo mode.

## Structure

| Path | What it is |
|---|---|
| `index.html` | Page markup and all **English** text |
| `js/i18n.js` | All **Malayalam** text, keyed by each element's `data-i18n` attribute |
| `js/main.js` | Language switch, enquiry form, contact details from settings, menu, animations |
| `js/config.js` | `backend` (`api` / `demo`) and default contact details |
| `js/store.js` | Browser data layer: calls `/api` (or uses localStorage in demo mode) |
| `api/` | Vercel serverless functions; shared code in `api/_lib/core.js`, integrations in `api/_lib/events.js` |
| `admin/` | Admin panel: enquiries, status and notes, CSV export, site settings, integrations |
| `docs/INTEGRATIONS.md` | How to connect an LMS, CRM or automation tool: events, payloads, signatures, recipes |
| `docs/AD-TRACKING.md` | How sources are tracked, how to tag ad links, how duplicate enquiries are merged |
| `js/attribution.js` | Remembers which ad or link brought the visitor (first and latest), sent with the form |
| `vercel.json` | Security headers, caching, `/admin` redirect, daily webhook-retry cron |
| `scripts/` | Local dev server, `admin.mjs` (manage admin logins), `migrate-leads.mjs` (one-time duplicate merge), example webhook receiver and tests (not deployed) |
| `css/styles.css` | Site styles (brand colours: `#0B2BD6`, `#FFFFFF`, `#0B0B0B`, `#FFD21F`) |
| `assets/` | Logo, favicon and social share image |

Prices, curriculum and the mentor bio are written in `index.html` (English) and `js/i18n.js` (Malayalam).
After changing CSS or JS, bump the `?v=` number on the links in `index.html` (and `admin/index.html`) so browsers load the new files.
If you edit the small inline `<script>` in the `<head>` of `index.html`, update its `sha256-…` hash in the CSP in `vercel.json`, or browsers will block it.
