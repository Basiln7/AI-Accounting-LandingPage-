# Microsoft Clarity on the landing page

Clarity is a free Microsoft tool. It shows **heatmaps** (where people tap and how far they scroll) and **recordings**
(a replay of a visit).

## Turn it on

1. Go to <https://clarity.microsoft.com> and sign in.
2. Make a new project. Name: `AI Accounting`. Website: `https://ai-accounting.anyitems.in`.
3. Open **Settings → Setup → Get tracking code**. The project ID is the short code after `clarity.ms/tag/`, or near the
   end of the code in quotes. Don't paste the whole code into the website: it is built in already.
4. (Done: `zyxc7abb0w`.) Put the ID in `js/config.js`: `clarity: { id: 'YOUR_ID', ... }`, and raise the number in
   `js/config.js?v=…` in `index.html` by one.
5. Commit, push and update the live website.

**Turn it off:** make the ID empty (`id: ''`) and update the website.

## Check that it works

Open the live website, scroll and click for a minute, then look at **Recordings** in Clarity. The first data can take
from a few minutes to a few hours. Ad blockers stop Clarity, so check in a browser without one.

## What is set up

| Thing | How |
|---|---|
| Where it runs | Only the landing page on the live address. Not on localhost, the admin panel or the policy pages |
| Student details | The form and the "You're enrolled" box are masked. Keep **Settings → Masking** on **Balanced** or **Strict** |
| Cookies | None: consent is sent as "denied", and the two ways Clarity still sets cookies are blocked. So a returning visitor counts as a new one |
| Events to filter by | `form_sent`, `payment_opened`, `payment_done`, `start_learning` |
| Tag to filter by | `language`: English or Malayalam |
| Security rules | `vercel.json` allows Clarity's scripts and data address on the landing page only. The console message "c.clarity.ms/c.gif blocked" is on purpose: that picture sets advertising cookies |
| Privacy | `privacy.html` names Clarity. Keep it true if you change these settings |

Microsoft says Clarity must not be used on websites aimed at people under 18. This course is for adults.
Recordings are kept for about 30 days.

Microsoft's guides: [setup](https://learn.microsoft.com/en-us/clarity/setup-and-installation/clarity-setup),
[masking](https://learn.microsoft.com/en-us/clarity/setup-and-installation/clarity-masking),
[consent](https://learn.microsoft.com/en-us/clarity/setup-and-installation/clarity-consent-api-v2).
