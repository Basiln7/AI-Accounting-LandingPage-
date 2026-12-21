# Feature: Prompt pages with a video ad (planned and built 2026-12-21) ✅

**Goal:** an ad on Instagram or Facebook links to a page such as `https://<domain>/prompt1`. A company video plays first in a pop-up, with a countdown ("Skip in 5"). When the countdown ends, the visitor can skip, and the prompt appears in a highlighted box with a **Copy** button. Everything is managed from the admin panel.

## What the admin can do (new "Prompts" tab)
| Field | Rules |
|---|---|
| Page address | `/<name>`, e.g. `prompt1`. Lowercase letters, digits and `-`, 2–60 characters. It must be unique and must not clash with the site's own addresses (`api`, `assets`, `css`, `js`, `admin`, the admin panel's address…). |
| Title | Shown at the top of the page (e.g. "ChatGPT prompt for bank reconciliation") |
| Short description | Optional line under the title |
| Prompt | The text to copy, up to 20,000 characters. Line breaks are kept. |
| Ad video | Picked from the **video library**: upload once, use on many pages. "No video" means the prompt shows straight away. |
| Skip time | 0–60 seconds, **default 5** |
| Copy box position | **Top** (right under the title) or **Bottom** (after the video and description). On phones a "Copy prompt" bar also stays at the bottom of the screen. |
| Published | Turned off → the address shows the normal 404 page |
| Statistics (read-only) | Views, videos skipped or finished, and copies, per page: shows which ad and prompt works |

**Video library:** upload MP4 or WebM (up to 200 MB; the limit is configurable), see size and which pages use each video, and delete. A video in use can't be deleted until those pages use another one.

## What the visitor sees on `/<name>`
1. The page in the site's own brand: logo, blue, yellow and black, the same fonts.
2. A pop-up plays the company video (muted autoplay, which phones allow, plus a "Tap for sound" button). A countdown on the button reads **"Skip in 5…"**, then **"Skip ✕"**. The pop-up also closes on its own when the video ends.
3. The prompt appears in a highlighted **yellow box** with a big **Copy prompt** button. After copying it shows "Copied ✓", with a fallback for older phones.
4. A "Learn AI for accounting → Join the course" button goes to the course page and **keeps the ad's UTM tags**, so enquiries from the prompt page are credited to that ad. If the ad had none, it adds `utm_content=prompt-<name>`.

## How it is built (and kept secure)
- **The skip time is enforced by the server, not just the browser.** The page first gets only the title and video, plus a signed ticket with the time it was issued (HMAC with `SESSION_SECRET`). The prompt text is sent only when the ticket is at least the skip time old, so it can't be read from the page source or by skipping the countdown in DevTools. Tickets expire after 2 hours.
- **API:**
  - `GET /api/prompt?slug=` and `POST /api/prompt?slug=&action=unlock|copy` are public.
  - `/api/prompts` (create, list, edit, delete) is admin only.
  - `/api/videos` (upload, list, delete) is admin only, and needs the same CSRF header as the rest of the admin API.
- **Uploads:**
  - Sent as a raw stream (not held in memory), with a size limit.
  - The file type is checked from its first bytes (MP4 `ftyp`, WebM EBML), not from its name.
  - Saved under a random id in `UPLOAD_DIR`, outside the website folder (`/var/lib/aiaccounting/uploads` on the VPS).
- **Video playback:** `/media/<id>.mp4|webm` with HTTP Range support (needed for seeking and for iPhones), `nosniff`, and long caching.
- **Prompt text** is always shown as plain text (`textContent`), never as HTML.
- **Routing:** `/<name>` is handled after the public files and the admin panel. An unknown or unpublished name gives the same 404 as before.
- **VPS:**
  - Nginx allows large bodies only on `/api/videos`, with request buffering off; everywhere else stays at 32 KB.
  - systemd may write only to the upload folder.
  - The guide adds a backup of the upload folder.
- **Tests:** API tests for create, edit, delete and validation, the early-unlock refusal, upload type checks and Range requests, plus a browser test of the full visitor flow.

**Result:**
- `npm run test:prompts` passes 57 of 57 checks, covering:
  - permissions and CSRF;
  - HTML disguised as `.mp4`, `.mov` and tiny files are refused, and file names are cleaned;
  - Range requests (206/416) and path tricks;
  - reserved addresses, the admin-panel address and NoSQL operators are refused;
  - an unlock before the skip time gets 425, and forged or other-page tickets are refused;
  - statistics, hiding a page, and the "video in use" rule.
- Browser test:
  - the video autoplays with the countdown, Skip appears after the set time, the prompt is revealed, and Copy works;
  - the course link keeps the ad's UTM tags;
  - the admin tab lists pages and videos, and saving from the edit dialog works;
  - hiding the pop-up through DevTools still leaves the prompt locked.
- The existing suites still pass: API (49) and integrations (87).

**QA pass (senior tester, 2026-12-21):** 49 more edge-case checks, plus phone, desktop, keyboard, production-server and admin UI tests. 8 bugs were found and fixed:
- skip time 0 hid the video;
- an empty skip field saved 0;
- a visitor got stuck when the page was hidden mid-view;
- a short video froze on its last frame;
- the admin address field had an invalid pattern;
- the `.mov` message was unclear;
- oversized videos were uploaded in full before being refused;
- small videos showed as "0.0 MB".

The full report and a manual checklist are in [docs/PROMPT-PAGES-TESTING.md](docs/PROMPT-PAGES-TESTING.md).

---

# Security review and fix plan

Scope: the landing page, the admin panel, every `/api` endpoint, the webhook sender, the local dev server and the deployment config. Method: I read all the server and browser code, ran `npm audit`, and ran 49 automated attacks (`attack.mjs`) against a local test copy with a throwaway database. Production was not touched.

Dates: reviewed 2026-12-20, fixed 2026-12-20.

## Findings

| # | Severity | Finding | Proof | Status |
|---|---|---|---|---|
| V1 | **High** | **Admin panel at the predictable `/admin/`, and the login API accepts guesses from anyone.** Every scanner and bot tries `/admin` first. | `GET /admin/` → 200 login page; `POST /api/auth` answers any guess | ✅ Fixed |
| V2 | **High** | **No second factor.** A leaked, reused or guessed password gives full access to every enquiry (names, phones, emails) and to the integrations. | Password alone signs in | ✅ Fixed |
| V3 | **High** | **The SSRF guard can be bypassed** for webhook destinations. (a) IPv6 forms that reach internal hosts were allowed: NAT64 `64:ff9b::7f00:1`, 6to4 `2002:7f00:1::`, IPv4-compatible `::127.0.0.1`. (b) DNS rebinding: the address was checked when the destination was saved, but `fetch` resolved the name again when sending, so a hostile DNS server could answer with `169.254.169.254` the second time. | 3 of 14 bypass URLs accepted in production mode; the check and the send are separate DNS lookups | ✅ Fixed |
| V4 | Medium | **The login limit loses a race.** The count happened before the failed attempt was recorded, so parallel guesses all got through. | 30 simultaneous guesses from one IP: 30 checked (limit 8) | ✅ Fixed |
| V5 | Medium | **No per-account limit.** A botnet with many IPs gets 8 guesses per IP every 15 minutes, with no limit at all on the admin account. | Code review | ✅ Fixed |
| V6 | Medium | **Signing out doesn't end the session.** The cookie is self-contained, so a stolen cookie keeps working for 12 hours after "Sign out". | `GET /api/leads` with the old cookie after sign-out → 200 | ✅ Fixed |
| V7 | Medium (outside Vercel) | **Client IP taken from `X-Forwarded-For`**, which anyone can set when there is no trusted proxy in front. That would bypass the login and form limits. Vercel overwrites this header, so the live site is not affected. | 20 guesses with rotating fake IPs: 20 checked (limit 8) | ✅ Fixed |
| V8 | Low | **Project files readable:** `/package.json`, `/package-lock.json` and `/vercel.json` reveal dependency versions and configuration to attackers. | HTTP 200 on each | ✅ Fixed |
| V9 | Low | **Hard-coded password `admin123`** for the old "demo" mode, in public `js/config.js`. It was unused in live mode, but it is a credential in public code, and switching the mode would expose an unprotected panel. | Code review | ✅ Fixed |
| V10 | Low | **Log forging.** A newline in the login email was written into the server log, so an attacker could fake log lines. | Code review | ✅ Fixed |
| V11 | Info | Missing `Cross-Origin-Opener-Policy` / `Cross-Origin-Resource-Policy` headers (defence in depth). | Header check | ✅ Fixed |

### Already secure (tested, no change needed)
- NoSQL injection in login (`{"$ne": ""}` in email or password) → rejected.
- Forged or tampered session cookie → rejected (HMAC-SHA256, timing-safe).
- CSRF: no custom header, or a foreign `Origin` with a valid admin cookie → 403. Cookie is `HttpOnly; SameSite=Strict; Secure`.
- Every admin API without a session → 401. Cron endpoint without the secret → 401.
- Mass assignment: the public form can't set `status`, `notes` or internal fields.
- Stored XSS: the admin panel renders visitor data with `textContent` only. A strict CSP (`script-src 'self'`) is in place.
- `javascript:` links in settings → rejected. CSV export neutralises `= + - @` formulas.
- Path traversal on the dev server (`..%2f`, `%2e%2e`, `..%5c`) → 404. `.env*`, `/api` source, `/scripts`, `.git` → 404.
- Request bodies over 16 KB → 413. Passwords are hashed with scrypt; unknown emails take the same time as wrong passwords.
- `npm audit`: 0 known vulnerabilities.

## How each one is fixed

1. **V1, hidden admin address and gated login API.**
   - The panel no longer exists at `/admin`. It is served only at a secret address set in the `ADMIN_PATH` environment variable (e.g. `/console-7f3k9q2mzx/`).
   - The value lives in Vercel's settings, not in the code, because the GitHub repository is public.
   - Every other address, `/admin` included, returns the same 404 as any missing page, so scanners can't tell an admin panel exists.
   - The panel's files moved to `api/_admin/` (never served as static files) and are delivered by `api/panel.js`.
   - The login API answers 404 unless the request comes from the panel's secret address, so bots that find `/api/auth` can't use it to guess.
   - `npm run admin -- path` generates a strong address.
   - This is one layer, not the protection itself: V2, V4 and V5 still apply if the address leaks.
2. **V2, two-step login (TOTP, RFC 6238).**
   - Works with Google Authenticator, Microsoft Authenticator, Authy and 1Password.
   - Turn it on with `npm run admin -- 2fa you@example.com`.
   - The secret is stored encrypted (AES-256-GCM). Codes can't be reused (replay protection).
   - A wrong code counts as a failed login, and the error never says whether the password was right.
   - The panel shows a warning to any admin without two-step login. Setting `REQUIRE_2FA=1` makes it mandatory.
3. **V3, SSRF.**
   - Blocked ranges now also include NAT64, 6to4, IPv4-compatible, Teredo, documentation and benchmark networks.
   - Webhooks are sent with `https.request` and a DNS `lookup` hook that validates the exact IP being connected to. The check and the connection now use the same answer, which closes the rebinding window. Redirects are still never followed.
4. **V4, V5, brute force.** The failed attempt is written *before* counting, so parallel requests are counted. There are two limits: 8 per IP and 20 per admin account, per 15 minutes.
5. **V6, server-side sessions.**
   - Each sign-in creates a random session id, stored hashed in a `sessions` collection that expires on its own.
   - Sign-out deletes it. Changing the password or running `npm run admin -- unlock --sessions` ends every session.
6. **V7, client IP.** `X-Forwarded-For` is trusted only on Vercel (which overwrites it) or with `TRUST_PROXY=1`. Otherwise the socket address is used.
7. **V8.**
   - `vercel.json` redirects `/package.json`, `/package-lock.json` and `/vercel.json` to the 404 page.
   - The dev server also refuses them.
   - `README.md` and `docs/` are already excluded from deployment.
8. **V9.** Demo mode and its password are removed: the site always uses the real API.
9. **V10.** Control characters are stripped from anything written to logs.
10. **V11.** `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Resource-Policy: same-origin` are added.

## After deploying (owner checklist)
- [ ] In Vercel → Settings → Environment Variables, add `ADMIN_PATH`. Generate it with `npm run admin -- path`. **Bookmark the address, and don't share it in public chats.**
- [ ] Turn on two-step login for every admin: `npm run admin -- 2fa you@example.com`. Run it against the live database the same way as `npm run admin -- add`. Then set `REQUIRE_2FA=1`.
- [ ] Use a long, unique admin password (a password manager).
- [ ] Optional: turn off GitHub Pages. Vercel hosts the real site, and the Pages copy has no backend.
- [ ] Every few months: run `npm audit` and check Vercel → Logs for `[auth]` warnings.

## Second-pass review (independent reviewer, after the fixes)

| # | Severity | Finding | Fix |
|---|---|---|---|
| R1 | High (deploy) | The Vercel rewrite `/:path*` dropped the trailing slash, so `/<ADMIN_PATH>/` could loop or 404 on Vercel. The local server hid this. | ✅ Rewrite is now `/(.*)` → `/api/panel?p=$1`. **Check on the first Vercel preview** that `/<ADMIN_PATH>/` opens. |
| R2 | Medium | Lockout abuse. Anyone who knows the panel address and the admin's email could keep the account locked for good. | ✅ Refused requests no longer count, so an attack can't extend its own lockout. While an account is locked, an admin with two-step login can still sign in with the right password *and* a fresh code. Attackers still get 429. |
| R3 | Low | Each IPv6 address was counted on its own, so an attacker with a /64 block could rotate addresses. | ✅ Limits now count the whole IPv6 /64. |
| R4 | Low | The SSRF guard missed `::ffff:0:a.b.c.d` (IPv4-translated). | ✅ Blocked. |
| R5 | Info | `/api/auth` answers 403 (not 404) to a POST without the CSRF header, so its existence can be inferred. | Accepted: nothing to gain without the panel address, password and code. |
| R6 | Info | `panel.js` looked up inherited object keys (`__proto__`). This was harmless: it already returned 404. | ✅ Uses `Object.hasOwn`. |

## Retest (2026-12-20, local test server + throwaway database)
- **Attack script:** 61 checks.
  - Every login, session, admin-path, file, CSRF, header and injection attack is refused.
  - Spoofed IPs: 8 of 20 guesses checked (limit 8).
  - 30 parallel guesses: at most 8 checked.
  - 22 IPs against one account: then blocked.
  - The real 2FA admin still gets in during an attack.
  - `/admin`, `/wp-admin`, `/login`, `/api/_admin/*`: plain 404.
- **SSRF with production settings:**
  - 10 internal destinations, created through the real API, are all refused (400).
  - A connection-time test refuses `localtest.me`, `127.0.0.1` and `[::1]`, and still reaches public hosts.
- **Two-step login:** matches the RFC 6238 test vectors. A wrong or reused code is refused, and the right code works.
- **Test suites:**
  - `npm run test:api`: 49 of 49 pass, including the new 2FA, sign-out, race and hidden-panel checks.
  - `npm run test:integrations`: 87 of 87 pass.
- **Browser:**
  - `/admin/` shows the 404 page.
  - The panel opens at the secret address, signs in and shows the "two-step login is off" warning.
  - The landing page has no errors.
