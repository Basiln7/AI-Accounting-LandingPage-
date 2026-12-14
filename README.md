# AI-Accounting-LandingPage-

Landing page for **The Ai Accounting**: the podcast, community and playbooks for accountants putting AI to work. The page is in English and Malayalam (മലയാളം).

## Run locally

It's a static site with no build step:

```bash
python -m http.server 5188
```

Then open http://localhost:5188 (add `?lang=ml` for Malayalam).

## Structure

| Path | What it is |
|---|---|
| `index.html` | Page markup and all **English** text |
| `js/i18n.js` | All **Malayalam** text, keyed by each element's `data-i18n` attribute |
| `js/main.js` | Language switch, mobile menu, filters, counters, scroll effects |
| `css/styles.css` | Styles (brand colours: `#0B2BD6`, `#FFFFFF`, `#0B0B0B`, `#FFD21F`) |
| `assets/` | Logo, favicon and social share image |

After changing CSS or JS, bump the `?v=` number on the links in `index.html` so browsers load the new files.
