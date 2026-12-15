// Marketing attribution: which ad / post / link brought this person.
//
// The browser (js/attribution.js) remembers two "touches" for 90 days:
//   first_touch — the visit that first brought them to the site
//   last_touch  — the latest visit that came from a campaign or another site
//                 (a later direct visit does not overwrite it: "last non-direct click")
// The server never trusts that data: only known keys, plain strings and capped lengths are kept,
// referrers lose their query string (it can contain personal data), and the channel is
// worked out here, not in the browser.

export const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id'];
// Ad-platform click IDs: Google Ads (gclid, gbraid/wbraid on iOS), Meta (fbclid), Microsoft Ads (msclkid),
// TikTok (ttclid), LinkedIn (li_fat_id), X/Twitter (twclid). Needed later for offline-conversion uploads.
export const CLICK_ID_KEYS = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid', 'ttclid', 'li_fat_id', 'twclid'];

export const CHANNELS = ['Paid Search', 'Paid Social', 'Display', 'Paid Other', 'Organic Search', 'Organic Social',
  'WhatsApp / Messaging', 'Email', 'Affiliate', 'Offline / QR', 'Referral', 'Other Campaign', 'Direct', 'Unknown'];

const text = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, max) : '');

/** "https://l.instagram.com/x?u=secret" → "https://l.instagram.com/x" (http/https only). */
function cleanReferrer(v) {
  const s = text(v, 1000);
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return (u.origin + u.pathname).slice(0, 300);
  } catch (e) { return ''; }
}

function cleanTouch(t) {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return null;
  const out = {};
  for (const k of UTM_KEYS) { const v = text(t[k], 200); if (v) out[k] = v; }
  for (const k of CLICK_ID_KEYS) { const v = text(t[k], 300); if (v && /^[\w.\-~]+$/.test(v)) out[k] = v; }
  const referrer = cleanReferrer(t.referrer);
  if (referrer) out.referrer = referrer;
  const landing = text(t.landing, 200);
  if (landing.startsWith('/')) out.landing = landing.split(/[?#]/)[0];
  // Time of the visit: must be a real date from the last year (else the server's "now")
  const at = Date.parse(text(t.at, 40));
  const now = Date.now();
  out.at = Number.isFinite(at) && at <= now + 864e5 && at >= now - 366 * 864e5 ? new Date(at) : new Date(now);
  out.channel = classifyChannel(out);
  return out;
}

/** Cleans the attribution sent with the form. Never throws: bad tracking data must not lose an enquiry. */
export function cleanAttribution(raw) {
  const a = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const last = cleanTouch(a.last_touch);
  const first = cleanTouch(a.first_touch) || last;
  const page = text(a.page, 200);
  if (!first) {
    const unknown = { at: new Date(), channel: 'Unknown' };
    return { first_touch: unknown, last_touch: unknown, page: '' };
  }
  return { first_touch: first, last_touch: last || first, page: page.startsWith('/') ? page.split(/[?#]/)[0] : '' };
}

/* ---------------- Channel grouping (simplified from GA4's default channel groups) ---------------- */
const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch (e) { return ''; } };
const matches = (host, list) => list.some((d) => host === d || host.endsWith('.' + d));

const SEARCH_HOSTS = ['google.com', 'google.co.in', 'bing.com', 'duckduckgo.com', 'yahoo.com', 'yandex.com', 'ecosia.org', 'search.brave.com', 'baidu.com'];
const SOCIAL_HOSTS = ['facebook.com', 'fb.com', 'fb.me', 'm.facebook.com', 'l.facebook.com', 'lm.facebook.com', 'instagram.com', 'l.instagram.com', 'threads.net',
  'linkedin.com', 'lnkd.in', 't.co', 'twitter.com', 'x.com', 'youtube.com', 'youtu.be', 'm.youtube.com', 'pinterest.com', 'reddit.com',
  'snapchat.com', 'tiktok.com', 'quora.com', 'sharechat.com'];
const MESSAGING_HOSTS = ['whatsapp.com', 'web.whatsapp.com', 'wa.me', 't.me', 'telegram.org', 'telegram.me'];
const SEARCH_SOURCES = /^(google|bing|yahoo|duckduckgo|yandex|ecosia|baidu|adwords|google[-_ ]?ads)$/;
const SOCIAL_SOURCES = /^(facebook|fb|instagram|ig|meta|threads|linkedin|li|youtube|yt|twitter|x|pinterest|reddit|snapchat|tiktok|quora|sharechat|moj)$/;
const MESSAGING_SOURCES = /^(whatsapp|wa|telegram|tg|sms)$/;

export function classifyChannel(t) {
  if (!t) return 'Unknown';
  const src = String(t.utm_source || '').toLowerCase();
  const med = String(t.utm_medium || '').toLowerCase();
  const ref = hostOf(t.referrer || '');
  const socialish = SOCIAL_SOURCES.test(src) || matches(ref, SOCIAL_HOSTS) || /social/.test(med);
  const paidMedium = /^(cpc|ppc|cpm|cpv|cpa|paid.*|.*[-_]paid|ads?|display|banner)$/.test(med) || /paid/.test(med);

  if (t.gclid || t.gbraid || t.wbraid || t.msclkid) return 'Paid Search';
  if (paidMedium) {
    if (/display|banner|cpm/.test(med)) return 'Display';
    if (socialish || t.fbclid || t.ttclid || t.li_fat_id || t.twclid) return 'Paid Social';
    if (SEARCH_SOURCES.test(src)) return 'Paid Search';
    return 'Paid Other';
  }
  if (t.ttclid || t.li_fat_id || t.twclid) return 'Paid Social'; // only added to ad clicks
  if (/^(e-?mail|newsletter)$/.test(med) || /^(e-?mail|newsletter)$/.test(src)) return 'Email';
  if (med === 'affiliate') return 'Affiliate';
  if (/^(qr|qr[-_]?code|print|offline|poster|flyer|brochure|event|seminar)$/.test(med)) return 'Offline / QR';
  if (MESSAGING_SOURCES.test(src) || /^(whatsapp|sms|messaging|chat)$/.test(med) || matches(ref, MESSAGING_HOSTS)) return 'WhatsApp / Messaging';
  // fbclid is added to EVERY link click from Facebook/Instagram, ads or not; ads should be tagged utm_medium=paid_social
  if (socialish || t.fbclid) return 'Organic Social';
  if (med === 'organic' || SEARCH_SOURCES.test(src) || matches(ref, SEARCH_HOSTS) || /(^|\.)google\.[a-z.]+$/.test(ref)) return 'Organic Search';
  if (med === 'referral' || ref) return 'Referral';
  if (src || med || t.utm_campaign) return 'Other Campaign';
  return 'Direct';
}

/** Short "where from" label: the utm_source, else the referring site, else the channel. */
export function sourceLabel(t) {
  if (!t) return 'website';
  return t.utm_source || hostOf(t.referrer || '') || (t.channel === 'Direct' ? 'direct' : 'website');
}

/** Attribution as sent to other systems (dates as ISO strings). */
export function touchPayload(t) {
  if (!t) return null;
  const out = { ...t };
  if (out.at instanceof Date) out.at = out.at.toISOString();
  return out;
}
