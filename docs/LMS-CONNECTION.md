# Connecting the landing page to the LMS

When a student pays, their LMS account is made and the course opens by itself.

```
Student pays → Razorpay confirms → landing page sends a signed message → LMS makes the account,
opens the course for 2 years, and emails the student a link to choose their own password
```

The LMS has two addresses for this, both signed with the same key:

- `POST /api/v1/enrollments/sync`: opens the course (its "enrolment webhook").
- `POST /api/v1/enrollments/activation-link`: gives a new student's way in, so nobody has to wait for an email.
  Needs the LMS version with the migration `20261225180000_purchase_activation`. **Update the LMS first**, then the
  landing page. With an older LMS everything still works, but students have to use the email.

## Set it up (once)

### 1. Give the course a product id, in the LMS console

1. Open the LMS admin → **Courses** → your **published** course.
2. Open **Publish & sell** → the box **Where it's sold** → **Product ids**.
3. Type `ai-accounting-course` and press **Add**.

A product id can belong to one course only. Use the published course, not an archived one.

### 2. Put the new code on the server

The settings below do nothing until the server has this version of the landing page.

### 3. Add three settings, on the server

Log in to the server first. These commands run **on the server**, not on your computer.
They copy the key from the LMS's settings straight into the landing page's settings, so you never see or type it.

Make a copy of the settings file:

```bash
cp -p /ai-accounting-landing-page/.env /root/backups/ai-accounting/env-before-lms
```

Add the settings:

```bash
cd /ai-accounting-landing-page
KEY=$(grep '^ENROLLMENT_WEBHOOK_KEYS=' /lms/.env | cut -d= -f2- | tr -d "\"' \r" | cut -d, -f1)
sed -i '/^LMS_URL=/d;/^LMS_WEBHOOK_KEY=/d;/^LMS_COURSE_CODE=/d' .env
printf '\nLMS_URL=https://lms.anyitems.in\nLMS_WEBHOOK_KEY=%s\nLMS_COURSE_CODE=ai-accounting-course\n' "$KEY" >> .env
unset KEY
chown aiaccounting:aiaccounting .env && chmod 600 .env
```

Restart:

```bash
sudo -u aiaccounting -H pm2 restart ai-accounting
sudo -u aiaccounting -H pm2 logs ai-accounting --lines 15 --nostream
```

The log should say `LMS: on, students get course "ai-accounting-course" at https://lms.anyitems.in`.

### 4. Test it, without paying

1. Landing page admin → **Integrations** → **Course access in the LMS** → **Test the connection**.
   This checks the address and the key.
2. Send the website's form with **your own second email** (not your LMS admin email) and press **Enquire**.
3. In **Enquiries**, change that enquiry to **Enrolled**. After a few seconds it says **LMS access given**.
   This checks the product id too.
4. Open the LMS email, choose a password, and check that you see the course.

## What the student sees after paying

The student does not need their email. The "You're enrolled!" screen, in English or Malayalam, shows:

| Student | Screen |
|---|---|
| New, in the browser that paid | The LMS opens by itself after 3 seconds (or with the button **Start learning now**; "Stay on this page" stops it) → choose a password (one box, readable while typing) → signed in → the course |
| Has an LMS account already | **Sign in to your course** |
| New, but we can't be sure this browser paid (for example the payment window was closed early) | 3 steps with the LMS's email "Activate your account" |
| The LMS is slow or down | "Your payment is safe…": we keep trying |

## A student can't get in or can't find the email

1. In **Enquiries**, find the student and press **Get login link**.
2. Press **Send on WhatsApp**. The message is ready; you only press send.

The link works for 3 days and only for that student, so send it only to their own number. If they have a password already,
the message has the sign-in page instead: the LMS never lets anyone skip an existing password.

## When your Sales CRM opens the accounts itself

The Sales CRM has its own LMS key. It opens the account once **its** payment is confirmed. This website must then not
open the course as well, or the student gets in before paying and the LMS doesn't count them as the CRM's student.

Each connected app has a setting for this: **This app opens LMS accounts for the enquiries it marks Enrolled**. It is off by default.

**Do this once, after this version is live:**

1. Admin → **Integrations** → scroll to **Receiving from**.
2. On the **Sales CRM**'s card, tick **This app opens LMS accounts for the enquiries it marks Enrolled**.

If the CRM uses an API key instead, tick it on that key's card, under **API keys**.

| When that app marks someone Enrolled | Off | On |
|---|---|---|
| Course in the LMS | This website opens it at once | This website does nothing. The app opens it |
| Enquiry, webhooks and team email | As always | The same |
| Student's welcome email | Has a **Sign in to your course** button | Says to wait for the email from Any Items. Only a small sign-in link |
| In Enquiries | **LMS access given** | **Opened by another app**, with its name |

- The setting counts for changes that arrive after you tick it. It doesn't change students who were enrolled before.
- Online payments on this website always open the course here, whatever the setting.
- **Give access** still works for these students. Use it only when the other app did not open the account.
- This website can't see whether the other app has opened the account. Check that in the Sales CRM.

## Keep the emails out of spam

The LMS sends from the address in `MAIL_FROM` in `/lms/.env`. A personal Gmail address for a business site often lands in
spam. Use an address on your own domain, with your mail provider's SPF, DKIM and DMARC records. Your domain already has a
strict DMARC rule, so add the provider's records **before** changing the address, or the emails will be stopped.
Google's rules: <https://support.google.com/mail/answer/81126>

## Why it is safe

- The button works only in the browser where Razorpay's signature was right (a cookie for 24 hours). The order number alone is not enough.
- The LMS gives a link only for a student account that never had a password. Paying with someone else's email can't open their account.
- A link works once. The button's link lasts 1 hour, the WhatsApp one 3 days. A new link replaces the old one.
- The email address stays "not confirmed" in the LMS, because paying doesn't prove whose address it is.

The welcome email has the steps too. Its main button is **Message us on WhatsApp**, because a new student has no password yet; **Sign in to your course** is the second one. It doesn't name the LMS's email, because its subject is not always the same. Reloading the page shows the button again, not the payment form.
The page and the email call the LMS "Any Items". If you rename it, change the name in `index.html`, `js/i18n.js` and `api/_lib/student-mail.js`.

## What you see in Enquiries

| Label | Meaning |
|---|---|
| **LMS access given** | The course is open, until the date shown |
| **LMS access: sending** | Not confirmed yet. We try again by ourselves for about two days |
| **LMS access failed** | We stopped. The reason is shown. Fix it and press **Try again** |
| **LMS access closed** | Closed after a full refund |
| **No LMS access yet** | Enrolled before this was connected. Press **Give access** |
| **Opened by another app** | The app that marked them Enrolled opens the account itself (see above) |

The team also gets one email when a student has no access and a person has to look at it.

## The rules

- The account belongs to the **email that paid**. Someone who already has a student account keeps it and gets the course added.
- Marking someone **Enrolled** yourself opens the course too. So does a connected app, unless it opens the accounts itself (see above). Changing Enrolled back to something else does **not** close it.
- A **full refund** closes the course. A part refund does not. Nor does a refund when the student has another valid payment, or got access by hand.
- Test payments never open the course on the live site.
- Old enquiries with another plan (such as Live batch) are not opened by themselves. Press **Give access** if they should have the recorded course.
- The password link works for 3 days. After that the student uses **Forgot password?** on the LMS sign-in page and gets a new one.

## When it doesn't work

| Message | What to do |
|---|---|
| No course in the LMS has the product id … | Do step 1, or correct `LMS_COURSE_CODE` |
| The LMS refused the key | Do step 3 again: the key in the LMS was changed |
| Could not reach the LMS / HTTP 502, 503 | The LMS is down. Start it; the message goes by itself |
| This email belongs to a staff account in the LMS | The LMS never turns staff into students. Use another email |
| The LMS could not match this student safely | Give them the course in the LMS console |

## For developers

- Code: `api/_lib/lms.js` (rules and sending), `api/lms.js` (admin API), `api/_lib/buyer-cookie.js` (which browser paid). Requests are kept in the `lms_access` collection.
- Tests: `npm run test:lms` (own database, pretend LMS).
- To switch it off, empty the three `LMS_…` settings and restart.
