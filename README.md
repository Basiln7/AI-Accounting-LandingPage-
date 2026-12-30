# AI-Accounting-LandingPage-

Course sales page for **The Ai Accounting**: the *AI for Accountants* course, in English and Malayalam (മലയാളം), with an admin panel.

- **Website** (`index.html`): the course page with an enquiry ("Reserve your seat") form
- **Admin** (at a secret address you choose, `/<ADMIN_PATH>/`; `/admin` is a plain 404): sign in to see and manage enquiries, and change the phone number, WhatsApp, email, Instagram, YouTube, address and next batch date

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

**Fast videos on slow phones:** the server makes small versions of every uploaded video, and each visitor gets the one that fits their internet. Needs ffmpeg: see [docs/VIDEO-SPEED.md](docs/VIDEO-SPEED.md).

**Prompt pages for ads:** in **Admin → Prompts**, create pages such as `/prompt1` that you can link from an Instagram or Facebook ad. A video from the library plays first, with a "Skip in 5" countdown that you set per page. The server releases the prompt only once that time has passed. The prompt then appears in a yellow box with a Copy button. Each page shows views, watched and copies. Videos are uploaded in the same tab (MP4/WebM, up to `MAX_VIDEO_MB`, default 200) and stored in `UPLOAD_DIR`. Test: `npm run test:prompts`.

**Video pages:** press **+ New video page** in **Admin → Prompts**, upload or choose a video, and share its link (such as `/video1`). The page shows only that video, in the site's design. Pick **Without ad**, or **With ad** to play an ad (video or image) first, with a skip time from 0 to 60 seconds. The server gives out the video only when the skip time is over. Addresses are shared with prompt pages, so one address is never used twice. Page: `api/_prompt/video.html`, script: `js/prompt.js`.

**File pages:** press **+ New file page**, upload up to 10 files (PDF, Excel, CSV, Word, PowerPoint, text or ZIP, 50 MB each; `MAX_FILE_MB`), and share its link (such as `/file1`). Each file has a Download button; an ad before them is optional. Turning **Live** off also stops the downloads.

**Integrations (LMS, CRM, any other software):** every enquiry and every change in the admin panel becomes an **event** (`lead.created`, `lead.updated`, `student.enrolled`, `lead.deleted`). Events are stored in MongoDB first (an *outbox*), then sent as **signed webhooks** to every destination added under **Admin → Integrations**. Failed sends are retried with backoff for about two days, and nothing is lost if a destination is down. Marking someone **Enrolled** is the signal for an LMS to create the student's account, and every new enquiry can go to a CRM as a lead. The full guide, with payloads, signature checking and ready-made recipes, is in **[docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)**.

**Security:**
- **Hidden admin panel:** there is no `/admin` page. The panel is served only at the secret address in `ADMIN_PATH` (an environment variable, so it is not in this public repository). Every other address returns the same 404 as any missing page, and the login API answers 404 to anyone not using the panel at that address. Scanners and bots that try `/admin`, `/wp-admin` and similar find nothing.
- **Two-step login by email:** after the right password a 6-digit code goes to the admin's email address (10 minutes, one use, 5 tries). On by itself while email notifications are on; emergency switch: `EMAIL_2FA=off`.
- **Two-step login by app (TOTP), instead of email:** works with Google/Microsoft Authenticator or Authy. Codes can't be reused, the secret is stored encrypted, and `REQUIRE_2FA=1` makes it mandatory.
- **Admin logins:** stored in MongoDB (`admins` collection). Passwords are saved only as salted **scrypt** hashes, never in plain text.
- **Server-side sessions:** a random session id in an HttpOnly, `SameSite=Strict` cookie. With **Keep me signed in on this device** (ticked by default) it lasts until sign-out or 90 days without use; unticked, 12 hours. A new device always needs the password and the code. **My devices** in the panel lists where a login is signed in and signs a lost phone out. Signing out, changing the password, removing the admin or running `npm run admin -- signout-all` ends sessions on the server, so a copied cookie stops working.
- **Brute-force limits:** 8 failed logins per IP and 20 per admin account per 15 minutes. These are counted safely even when guesses arrive at the same time. A wrong email takes as long to reject as a wrong password, and the error never says which part was wrong.
- **Brute-force limit:** 8 failed logins lock that IP out for 15 minutes.
- **Cross-site request protection:** every request that changes data needs a same-origin `X-Requested-With` header.
- **Input checks:** all input is validated and length-capped on the server, and objects or arrays in any field are rejected (400), so MongoDB `$operator` injection doesn't work.
- **Webhooks:** signed with HMAC-SHA256 (Standard Webhooks). Each destination's secret is shown once and stored encrypted (AES-256-GCM). Destinations must be public `https://` addresses, so the server can't be pointed at internal networks.
- **No raw IPs stored:** visitor IPs are kept only as a keyed hash, for rate limiting.
- **Browser headers:** strict Content-Security-Policy and security headers (`vercel.json`).
- **Webhooks can't reach internal servers (SSRF):** private, loopback, cloud-metadata and IPv6-embedded addresses are refused, both when a destination is saved and again at the moment of connecting (so DNS tricks don't work).
- **Full security review:** see [plan.md](plan.md) for the findings, fixes and retest results.
- **Admin panel:** `noindex`, `no-store`, and it renders enquiry text as plain text, never as HTML.

## Deploy on a VPS (production)

The live site runs on a VPS: Nginx (HTTPS) → Node (`npm start`, `scripts/server.mjs`) → MongoDB. The full step-by-step guide, from a fresh Ubuntu server to a secure live site with backups, is **[docs/VPS-DEPLOY.md](docs/VPS-DEPLOY.md)**. The server files are in `deploy/`: the Nginx site, the systemd service, the update script `deploy.sh`, the admin helper `admin.sh` and nightly backups. The production settings file `.env.production.local` is never committed.

After the first setup, updating the live site is one command on the server: `sudo /srv/aiaccounting/deploy/deploy.sh`. Manage admins with `sudo /srv/aiaccounting/deploy/admin.sh add|2fa|list|unlock …`.

## Alternative: deploy on Vercel + MongoDB Atlas (about 15 minutes)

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
   | `ADMIN_PATH` | the panel's secret address, from `npm run admin -- path` (without it the admin panel is off) |
   | `REQUIRE_2FA` | `1`, once every admin has run `npm run admin -- 2fa …` |

3. **Deploy.** Every push to `main` redeploys automatically, and every other branch gets its own preview URL.
4. In **Project Settings → Functions**, set the region to **Mumbai (bom1)** so it sits next to the database.
5. **Create your admin login** in the live database, from this folder on your computer (the password is typed at a hidden prompt):
   ```bash
   npm install
   MONGODB_URI="<Atlas connection string>" MONGODB_DB=aiaccounting npm run admin -- add you@example.com
   ```
   In PowerShell: `$env:MONGODB_URI="<Atlas connection string>"; $env:MONGODB_DB="aiaccounting"; npm run admin -- add you@example.com`
6. Generate the panel's secret address with `npm run admin -- path`. Add the `ADMIN_PATH=…` it prints under Vercel → Settings → Environment Variables, then redeploy. Then turn on two-step login: `npm run admin -- 2fa you@example.com`, with the same `MONGODB_URI` as step 5.
7. Open `https://<your-project>.vercel.app/<ADMIN_PATH>/` (bookmark it), sign in, and fill in **Site settings**. If the live database already has enquiries from before the de-duplication update, run `npm run migrate:leads` against it (dry run first, then `-- --apply`). See docs/AD-TRACKING.md.
7. **Webhook retries.** `vercel.json` runs the retry job once a day, which is the most Vercel Hobby allows. Failed sends are also retried whenever a new event happens, and by the **Retry** buttons. On **Pro**, change the schedule in `vercel.json` to every 5 minutes (`*/5 * * * *`) for faster retries.
8. Once you know the final domain, replace the `basiln7.github.io` URLs in `index.html` (`og:image`, `og:url`, `canonical`) with it.

### Managing admins

| Task | Command (with `MONGODB_URI` / `MONGODB_DB` pointing at the database) |
|---|---|
| Add an admin, or change a password | `npm run admin -- add someone@example.com` |
| List admins and their last login | `npm run admin -- list` |
| Clear a "Too many attempts" lockout | `npm run admin -- unlock` |
| Remove an admin | `npm run admin -- remove someone@example.com` |
| Turn on two-step login (scan the key into an authenticator app) | `npm run admin -- 2fa someone@example.com` |
| Turn it off (lost phone) | `npm run admin -- 2fa-off someone@example.com` |
| Sign every admin out on every device | `npm run admin -- signout-all` |
| Generate a secret admin address (16+ characters), optionally starting with your own word | `npm run admin -- path` or `npm run admin -- path basil` |

Passwords need 12+ characters. Changing a password or removing an admin signs that person out everywhere.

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
npm run dev                  # http://localhost:5188  (it prints the admin address, from ADMIN_PATH in .env.local)
                             # restarts by itself when a file in api/ or scripts/ changes
npm run test:api             # 39 end-to-end API checks (cleans up after itself)
```

**Integration tests** (87 checks: duplicate merging (including 15 simultaneous forms), ad tracking, signatures, retries, failures, security, 20 parallel enquiries, Malayalam/emoji/odd input). Run them against a second dev server that uses a throwaway database:
```powershell
# terminal 1
$env:PORT="5199"; $env:MONGODB_DB="aiaccounting_test"; npm run dev
# terminal 2 (create the test admin in that database first: $env:MONGODB_DB="aiaccounting_test"; npm run admin -- add admin@example.test)
$env:BASE="http://localhost:5199"; $env:MONGODB_DB="aiaccounting_test"; npm run test:integrations
```
Both need `ALLOW_PRIVATE_WEBHOOKS=1`, `TRUST_PROXY=1`, `ADMIN_PATH` and `CRON_SECRET` in the test server's environment. To watch webhooks arrive while you click around, run `npm run webhook:receiver` (with `WEBHOOK_SECRET` set to the destination's secret) and add `http://127.0.0.1:5300/webhook` as a destination.

`npm run test:api` signs in with `TEST_ADMIN_EMAIL` / `TEST_ADMIN_PASSWORD`, and its last check locks logins from your IP for 15 minutes. Run it against a local or preview database, not the live one. To test against a Vercel preview, set `BASE=https://….vercel.app` (and the same admin values).


## Structure

| Path | What it is |
|---|---|
| `index.html` | Page markup and all **English** text |
| `js/i18n.js` | All **Malayalam** text, keyed by each element's `data-i18n` attribute |
| `js/main.js` | Language switch, enquiry form, contact details from settings, menu, animations |
| `js/config.js` | Default contact details |
| `js/store.js` | Browser data layer: calls `/api` |
| `api/` | Vercel serverless functions; shared code in `api/_lib/core.js`, integrations in `api/_lib/events.js` |
| `api/_admin/` + `api/panel.js` | Admin panel (served only at `/<ADMIN_PATH>/`, plus the 404 page for every unknown address): enquiries, status and notes, CSV export, site settings, integrations |
| `docs/RAZORPAY.md` | Online payment: test it, go live, refunds, problems and fixes. Tests: `npm run test:payments` |
| `docs/INTEGRATIONS.md` | How to connect an LMS, CRM or automation tool: events, payloads, signatures, recipes |
| `docs/AD-TRACKING.md` | How sources are tracked, how to tag ad links, how duplicate enquiries are merged |
| `js/attribution.js` | Remembers which ad or link brought the visitor (first and latest), sent with the form |
| `vercel.json` | Security headers, caching, catch-all rewrite to the panel/404 function, blocks project files, daily webhook-retry cron |
| `deploy/` | VPS: Nginx site, systemd service, deploy/admin/backup scripts (see docs/VPS-DEPLOY.md) |
| `scripts/` | `server.mjs` (production server, `npm start`), dev server, `admin.mjs` (manage admin logins), `migrate-leads.mjs` (one-time duplicate merge), example webhook receiver and tests (not deployed) |
| `css/styles.css` | Site styles (brand colours: `#0B2BD6`, `#FFFFFF`, `#0B0B0B`, `#FFD21F`) |
| `assets/` | Logo, favicon and social share image |

Prices, curriculum and the mentor bio are written in `index.html` (English) and `js/i18n.js` (Malayalam).
After changing CSS or JS, bump the `?v=` number on the links in `index.html` (and `api/_admin/index.html`) so browsers load the new files.
If you edit the small inline `<script>` in the `<head>` of `index.html`, update its `sha256-…` hash in the CSP in `vercel.json`, or browsers will block it.
