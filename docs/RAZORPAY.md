# Online payment with Razorpay

Students pay ₹1,499 on the course page and are enrolled by themselves. This guide takes you from no account to
the first real payment. Do the steps in order.

**Until you add the keys, nothing changes on the website:** the form keeps working as "we will call you".

## How it works

1. The student fills in the form and presses **Enroll and pay ₹1,499**. The enquiry is saved first, so you never lose a lead.
2. Razorpay's payment window opens (UPI, card, net banking, wallet). Card and UPI details go only to Razorpay, never to your server.
3. The server checks with Razorpay that the money really arrived. It never trusts the browser.
4. The student is marked **Enrolled**. That sends the welcome email and opens the course in your LMS ([LMS-CONNECTION.md](LMS-CONNECTION.md)), the same as when you click Enrolled yourself.

Students with questions press **Enquire** instead: nothing is paid, and you get a normal enquiry.

**If the student closes the page after paying**, Razorpay still tells the server (the *webhook*). If that fails too, the
server asks Razorpay by itself every few minutes. A payment is never lost, and nobody is enrolled twice.

## Words to know

| Word | Meaning |
|---|---|
| **Test mode / Live mode** | A switch in Razorpay. Test = pretend money. Live = real money. Each has its own keys. |
| **Key ID** | Your public name at Razorpay: `rzp_test_…` or `rzp_live_…` |
| **Key Secret** | A password. Never share it, never paste it in a chat, never put it on GitHub. |
| **Webhook** | A message Razorpay sends to your server: "this order was paid". |
| **Webhook secret** | A password **you** make up. It proves the message really comes from Razorpay. |

---

## Part A: Try it on your computer (test money)

### Step 1. Create a Razorpay account
Go to <https://razorpay.com>, sign up, and finish the business details (KYC) when you can. You can test before KYC is approved.

### Step 2. Get the test keys
1. In the Razorpay dashboard, switch to **Test Mode**.
2. Open **Account & Settings → Websites & API keys → Generate Key**.
3. Save the **Key Secret** at once: Razorpay shows it only one time.

### Step 3. Put them in `.env.local`
Open `.env.local` in the project folder and add:

```
RAZORPAY_KEY_ID=rzp_test_your_key_id
RAZORPAY_KEY_SECRET=your_key_secret
```

Never write real values in `.env.example`: that file goes to GitHub.

### Step 4. Start the site and pay with pretend money

```powershell
npm run dev
```

The start-up text must say `Online payment: Razorpay on, TEST mode`. Open <http://localhost:5188>, fill in the form and pay:

| Way to pay | Type this |
|---|---|
| Net banking (easiest) | choose any bank. A small bank window opens: press **Success** or **Failure** |
| Card (Visa) | `4100 2800 0000 1007`, any future date, any CVV, any OTP of 4 to 10 digits |
| UPI, works | on a phone: **UPI → Apps & UPI ID**, then `success@razorpay` |
| UPI, fails | the same, with `failure@razorpay` |

On a computer Razorpay shows only a QR code for UPI. Don't scan it for a test: use net banking.
If you see "Payment could not be completed" at once, your browser blocked the bank window: allow pop-ups for this page.

Check that:
- the page says **You're enrolled!**
- in the admin panel, **Payments** shows *Paid (test)* and the enquiry is **Enrolled**
- a failed or closed payment shows as *Not paid* and nobody is enrolled

The webhook can't reach your own computer. That is normal: the site finds the payment without it.

---

## Part B: Go live (real money)

### Step 5. Get your website ready
Razorpay checks your website before it gives you live keys. It asks for these pages:
**About us, Contact us, Pricing, Terms and conditions, Privacy policy, Refund policy.**

The last three are `terms.html`, `privacy.html` and `refund.html`, linked at the bottom of the course page and next to the pay
button. The course page itself shows the price, what the course is, and your contact details. If you change a rule, for example
refunds, change the page **and** the line next to the pay button (`f.legalNotePay` in `js/i18n.js`, English and Malayalam).

Also put your real phone number and email in **Admin → Site settings**.

### Step 6. Get the live keys
When Razorpay has approved you: switch to **Live Mode**, then **Account & Settings → Websites & API keys → Generate Key**.

Then check two settings, also in **Live Mode** under **Account & Settings**:
- **Payment Capture** must be **Automatic**. That is Razorpay's normal setting. Money that is not captured goes back to the student after a few days. (The site also captures it itself if it was missed.)
- If Razorpay asks for allowed website addresses, add `https://ai-accounting.anyitems.in`. Paying from inside Instagram and Facebook needs it.

### Step 7. Make up a webhook secret
This prints a strong one. Keep it for the next two steps:

```powershell
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

### Step 8. Add the webhook in Razorpay
In **Live Mode**: **Account & Settings → Webhooks → + Add New Webhook**

| Field | Value |
|---|---|
| Webhook URL | `https://ai-accounting.anyitems.in/api/payment-webhook` |
| Secret | the one from step 7 |
| Alert Email | your email |
| Active Events | `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`, `refund.processed` |

Test Mode and Live Mode have separate webhooks: this one must be in Live Mode.

### Step 9. Put the live keys on the server
First update the website on the server to the newest code. Then log in and open the settings file:

```bash
nano /ai-accounting-landing-page/.env
```

Add these lines, then save (`Ctrl+O`, `Enter`, `Ctrl+X`):

```
RAZORPAY_KEY_ID=rzp_live_your_key_id
RAZORPAY_KEY_SECRET=your_live_key_secret
RAZORPAY_WEBHOOK_SECRET=the_secret_from_step_7
```

Restart and read the log:

```bash
sudo -u aiaccounting -H pm2 restart ai-accounting
```
```bash
sudo -u aiaccounting -H pm2 logs ai-accounting --lines 30 --nostream
```

It must say `Online payment: Razorpay on, LIVE mode`.

### Step 10. Make one real payment yourself
1. Pay ₹1,499 on the website with your own UPI.
2. In **Admin → Payments** you see *Paid*, and the green box shows a time after "Last message from Razorpay". That means the webhook works.
3. Refund yourself (see below). Within minutes it shows as *Refunded*.

---

## Every day

**Refund someone:** Razorpay → **Transactions → Payments** → open the payment → issue the refund. The site records it and
emails you. A **full** refund also closes the course in the LMS, if it is connected ([LMS-CONNECTION.md](LMS-CONNECTION.md)). The status in Enquiries stays: change it if needed.
The website itself can't send money, on purpose: someone who steals an admin password can't refund anything.

**Where you see payments in the admin panel**

| Place | What it shows | Who sees it |
|---|---|---|
| **Enquiries** | Opens on people who have **not purchased**, with any payment they started. Paying (or marking someone *Enrolled*) moves them to **Purchased**. Click a name to see every try | Everyone who can log in |
| **Payments** | All payments together, totals, set-up status, *Check now* | Admins only |

Both have a **Cards / Table** switch. In the table, click a column title to sort.

**Who to call first:** in **Enquiries** press **Started, not paid**. They filled in the form but didn't finish paying: these are your warmest leads.

**Disputes (chargebacks):** a student can ask their bank to take the money back. The site doesn't show these. Look in Razorpay →
**Disputes** and answer before the date shown there; if you lose, Razorpay takes the amount from your account.

**Emails you may get**

| Subject | What to do |
|---|---|
| Paid and enrolled | Nothing |
| Paid twice | Refund one of the two payments in Razorpay |
| Check a payment | The amount was not the course price. Refund it, or mark the person Enrolled yourself |
| Refunded | Remove access if they should lose it |

**Change the price:** three places must say the same: `PRODUCT.amount` in `api/_lib/razorpay.js` (in paise: ₹1,499 = `149900`),
`index.html`, and `js/i18n.js`. Then run `npm run test:payments`: it fails if they differ.

**GST invoices:** the site doesn't make them. **Payments → Export CSV** has what your accountant needs, including Razorpay's fee and the GST on it.

## If something is wrong

| You see | Reason and fix |
|---|---|
| No pay button | Look at the box at the top of **Admin → Payments**. It says why |
| `these are TEST keys on the live site` | Put the live keys in. For a short trial on the live site add `RAZORPAY_ALLOW_TEST=1`, and **remove it afterwards**: until then anyone can enrol with a test card |
| `Razorpay refused the API keys` | Key ID and Secret don't belong together, or one was copied only partly |
| `webhook with a wrong signature refused` | `RAZORPAY_WEBHOOK_SECRET` is not the same as the secret in Razorpay |
| Paid, but shows *Not paid* | Press **Check now**. If it stays *Not paid*, search the payment in Razorpay |
| Razorpay emails that the webhook is disabled | It failed for 24 hours. Fix the reason, then switch it on again in Razorpay → Webhooks |
| Someone got your Key Secret | Razorpay → Websites & API keys → **Rotate secret**, then put the new one in `.env` and restart |

---

## For developers

| File | Job |
|---|---|
| `api/_lib/razorpay.js` | Keys, price, REST calls, signature checks |
| `api/_lib/payments.js` | The rules: `startPayment`, `recordPayment`, `syncOrder`, `fulfil`, `reconcilePayments` |
| `api/payments.js` | Order, verify, status (public); list and "Check now" (admins only) |
| `api/payment-webhook.js` | Razorpay → us. Signature over the raw body, repeated deliveries recognised |
| `api/razorpay-callback.js` | Return address when the checkout can't open as a window (Instagram, Facebook) |
| `scripts/payment-test.mjs` | `npm run test:payments`: pretend Razorpay, mail server and LMS, throwaway database |

**Decisions**
- The price is only on the server. The browser gets an encrypted ticket for its enquiry, valid for 2 hours.
- The browser result, the webhook and our own check all end in `recordPayment()`. One atomic update decides who enrols; a server that stops half-way finishes later.
- A valid signature alone is not enough: amount, currency and the status "captured" are checked too. A wrong amount becomes *Needs a check*.
- Our own check asks after 4, 10 and 30 minutes, 2 and 12 hours, 1, 3 and 5 days, then stops. A later webhook still counts.
- Only the course page allows Razorpay in its security headers (`vercel.json`). The admin panel doesn't.
- Payments stay in the database when an enquiry is deleted: they are accounting records. Say so in the privacy policy.

**Webhook events for your LMS or CRM:** `payment.succeeded` and `payment.refunded` (tick them under Integrations).
`student.enrolled` now has `enrolled_via: "payment"` and a `payment` object. Amounts are in paise.

**Razorpay's documentation:** [integration steps](https://razorpay.com/docs/payments/server-integration/nodejs/integration-steps/) ·
[webhooks](https://razorpay.com/docs/webhooks/validate-test) · [payment capture](https://razorpay.com/docs/payments/payments/capture-settings) ·
[test cards](https://razorpay.com/docs/payments/payments/test-card-details) ·
[website details](https://razorpay.com/docs/payments/dashboard/account-settings/business-website-details/)
