// The Ai Accounting email layout: brand blue header with the logo, white card with the thick ink
// border, yellow highlights, pill buttons. Built for email clients: tables, inline styles, no web
// fonts, no CSS the big clients drop (Gmail, Outlook, Apple Mail, phones). Every value is escaped.
//
// The logo travels inside the email (an inline "cid:" image), so it shows without the website being
// reachable and without "load remote images". assets/email-logo.png: 360×280 (shown at 180×140), 16 KB.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BRAND = { blue: '#0B2BD6', blueDeep: '#081FA3', yellow: '#FFD21F', ink: '#0B0B0B', paper: '#F6F3EA', muted: '#55555F', green: '#18A957' };
const LOGO_CID = 'logo@theaiaccounting';
let logo = null;
try {
  logo = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets', 'email-logo.png'));
} catch { /* no logo file: the header shows the name in text instead */ }

export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Only plain web, mail and phone links go into a button
const safeHref = (u) => (/^(https:\/\/|http:\/\/localhost[:/]|mailto:|tel:)/i.test(String(u || '')) ? String(u) : '');

const FONT = 'Arial, Helvetica, sans-serif';
const HEAVY = "'Arial Black', 'Arial Bold', Gadget, Arial, sans-serif";

function button({ href, label, tone = 'yellow' }) {
  const link = safeHref(href);
  if (!link) return '';
  const bg = tone === 'yellow' ? BRAND.yellow : tone === 'blue' ? BRAND.blue : '#FFFFFF';
  const fg = tone === 'blue' ? '#FFFFFF' : BRAND.ink;
  return `<td style="padding:0 8px 10px 0" class="btn-cell">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
  <td style="background:${bg};border:3px solid ${BRAND.ink};border-radius:999px;mso-padding-alt:12px 22px">
  <a href="${esc(link)}" target="_blank" style="display:inline-block;padding:12px 22px;font-family:${FONT};font-size:15px;font-weight:bold;line-height:18px;color:${fg};text-decoration:none;border-radius:999px;white-space:nowrap">${esc(label)}</a>
  </td></tr></table></td>`;
}

/**
 * Builds one email.
 * @param {object} o
 * @param {string} o.preheader   grey preview line shown next to the subject in the inbox
 * @param {string} o.badge       small yellow label above the title, e.g. "New enquiry"
 * @param {string} o.title       the big heading
 * @param {string} [o.intro]     one sentence under the title
 * @param {Array<[string,string]>} [o.rows]  label / value pairs shown as a table
 * @param {string} [o.quote]     a longer text (the visitor's message), shown in a yellow box
 * @param {string} [o.quoteLabel]
 * @param {Array<{href,label,tone}>} [o.buttons]
 * @param {{href,label}} [o.link]  a small plain link under the buttons
 * @param {string} [o.note]      small text under the buttons
 * @param {string} [o.siteUrl]   the website, linked in the footer
 * @param {string} [o.footer]    why the reader gets this email
 * @param {string} [o.rowsTitle] small heading above the table
 * @param {string} [o.stepsTitle]
 * @param {Array<{title,text}>} [o.steps]  a numbered "what happens next" list
 * @param {string} [o.aside]     a highlighted line in a blue-edged box (e.g. the same message in Malayalam)
 * @param {string} [o.signoff]   closing lines, e.g. "Warm regards,\nThe admissions team" 
 * @returns {{ html: string, text: string, attachments: object[] }}
 */
export function renderEmail(o) {
  const rows = (o.rows || []).filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '');
  const buttons = (o.buttons || []).map(button).filter(Boolean);
  const site = safeHref(o.siteUrl);
  const siteLabel = site ? site.replace(/^https?:\/\//, '').replace(/\/$/, '') : '';

  const header = logo
    ? `<img src="cid:${LOGO_CID}" width="180" height="140" alt="The Ai Accounting" style="display:block;margin:0 auto;width:180px;height:140px;border:0;outline:none;text-decoration:none">`
    : `<div style="font-family:${HEAVY};font-size:30px;line-height:34px;color:#FFFFFF;text-transform:uppercase">The <span style="color:${BRAND.yellow}">Ai</span> Accounting</div>`;

  const table = rows.length ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;border:3px solid ${BRAND.ink};border-radius:14px;overflow:hidden;margin:0 0 22px">
${rows.map(([k, v], i) => `<tr>
<td class="cell-k" width="34%" style="background:${BRAND.yellow};padding:11px 14px;font-family:${FONT};font-size:13px;font-weight:bold;color:${BRAND.ink};text-transform:uppercase;letter-spacing:.4px;vertical-align:top;${i ? `border-top:2px solid ${BRAND.ink};` : ''}border-right:2px solid ${BRAND.ink}">${esc(k)}</td>
<td class="cell-v" style="background:#FFFFFF;padding:11px 14px;font-family:${FONT};font-size:15px;line-height:21px;color:${BRAND.ink};vertical-align:top;word-break:break-word;${i ? `border-top:2px solid ${BRAND.ink};` : ''}">${esc(v)}</td>
</tr>`).join('\n')}
</table>` : '';

  const label = (t) => `<p style="margin:0 0 10px;font-family:${FONT};font-size:13px;font-weight:bold;text-transform:uppercase;letter-spacing:.6px;color:${BRAND.muted}">${esc(t)}</p>`;
  const steps = (o.steps || []).filter((x) => x && x.title);
  const stepsHtml = steps.length ? `${o.stepsTitle ? label(o.stepsTitle) : ''}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px">
${steps.map((st, i) => `<tr>
<td width="44" valign="top" style="padding:0 12px ${i === steps.length - 1 ? 0 : 14}px 0">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" valign="middle" width="32" height="32" style="width:32px;height:32px;background:${BRAND.blue};border:2px solid ${BRAND.ink};border-radius:50%;font-family:${HEAVY};font-size:15px;line-height:28px;color:${BRAND.yellow}">${i + 1}</td></tr></table>
</td>
<td valign="top" style="padding:0 0 ${i === steps.length - 1 ? 0 : 14}px;font-family:${FONT};font-size:15px;line-height:22px;color:${BRAND.ink}"><strong>${esc(st.title)}</strong>${st.text ? `<br><span style="color:${BRAND.muted}">${esc(st.text)}</span>` : ''}</td>
</tr>`).join('\n')}
</table>` : '';
  const aside = o.aside ? `<div style="margin:0 0 22px;padding:14px 16px;background:#EEF1FF;border-left:6px solid ${BRAND.blue};border-radius:8px;font-family:${FONT};font-size:15px;line-height:24px;color:${BRAND.ink}">${esc(o.aside)}</div>` : '';
  const signoff = o.signoff ? `<p style="margin:22px 0 0;font-family:${FONT};font-size:15px;line-height:22px;color:${BRAND.ink}">${esc(o.signoff).replace(/\n/g, '<br>')}</p>` : '';

  const quote = o.quote ? `<p style="margin:0 0 8px;font-family:${FONT};font-size:13px;font-weight:bold;text-transform:uppercase;letter-spacing:.4px;color:${BRAND.muted}">${esc(o.quoteLabel || 'Message')}</p>
<div style="margin:0 0 22px;padding:14px 16px;background:#FFF6CC;border-left:6px solid ${BRAND.yellow};border-radius:8px;font-family:${FONT};font-size:15px;line-height:22px;color:${BRAND.ink};white-space:pre-wrap;word-break:break-word">${esc(o.quote)}</div>` : '';

  const html = `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${esc(o.title)}</title>
<style>
  body { margin:0; padding:0; -webkit-text-size-adjust:100%; }
  a { color:${BRAND.blue}; }
  @media (max-width: 620px) {
    .wrap { padding:14px 8px !important; }
    .card-pad { padding:24px 18px !important; }
    .title { font-size:24px !important; line-height:29px !important; }
    .cell-k, .cell-v { display:block !important; width:auto !important; border-right:0 !important; }
    .cell-v { border-top:0 !important; }
    .btn-row { width:100% !important; }
    .btn-cell { display:block !important; width:100% !important; padding-right:0 !important; }
    .btn-cell table { width:100% !important; }
    .btn-cell a { display:block !important; text-align:center !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:${BRAND.paper}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">${esc(o.preheader || o.intro || '')}&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${BRAND.paper}">
<tr><td align="center" class="wrap" style="padding:28px 12px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;border-collapse:separate;border:3px solid ${BRAND.ink};border-radius:20px;overflow:hidden;background:#FFFFFF">
    <tr><td align="center" style="background:${BRAND.blue};padding:26px 20px 22px;border-bottom:3px solid ${BRAND.ink}">${header}</td></tr>
    <tr><td style="background:${BRAND.yellow};height:8px;line-height:8px;font-size:0;border-bottom:3px solid ${BRAND.ink}">&nbsp;</td></tr>
    <tr><td class="card-pad" style="padding:30px 32px 26px">
      ${o.badge ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 14px"><tr><td style="background:${BRAND.ink};border-radius:999px;padding:6px 14px;font-family:${FONT};font-size:12px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;color:${BRAND.yellow}">${esc(o.badge)}</td></tr></table>` : ''}
      <h1 class="title" style="margin:0 0 10px;font-family:${HEAVY};font-size:28px;line-height:33px;font-weight:900;color:${BRAND.ink};text-transform:uppercase;word-break:break-word">${esc(o.title)}</h1>
      ${o.intro ? `<p style="margin:0 0 22px;font-family:${FONT};font-size:16px;line-height:24px;color:${BRAND.muted}">${esc(o.intro)}</p>` : ''}
      ${aside}
      ${stepsHtml}
      ${o.rowsTitle && table ? label(o.rowsTitle) : ''}${table}
      ${quote}
      ${buttons.length ? `<table role="presentation" class="btn-row" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 6px"><tr>${buttons.join('')}</tr></table>` : ''}
      ${o.link && safeHref(o.link.href) ? `<p style="margin:6px 0 0;font-family:${FONT};font-size:14px;line-height:21px"><a href="${esc(safeHref(o.link.href))}" target="_blank" style="color:${BRAND.blue};text-decoration:underline">${esc(o.link.label)}</a></p>` : ''}
      ${o.note ? `<p style="margin:10px 0 0;font-family:${FONT};font-size:14px;line-height:21px;color:${BRAND.muted}">${esc(o.note)}</p>` : ''}
      ${signoff}
    </td></tr>
    <tr><td style="background:${BRAND.ink};padding:18px 24px;text-align:center">
      <p style="margin:0 0 4px;font-family:${HEAVY};font-size:13px;letter-spacing:.5px;text-transform:uppercase;color:#FFFFFF">The <span style="color:${BRAND.yellow}">Ai</span> Accounting</p>
      ${site ? `<p style="margin:0 0 6px;font-family:${FONT};font-size:13px"><a href="${esc(site)}" target="_blank" style="color:${BRAND.yellow};text-decoration:none">${esc(siteLabel)}</a></p>` : ''}
      ${o.footer ? `<p style="margin:0;font-family:${FONT};font-size:12px;line-height:18px;color:#B8B8C2">${esc(o.footer)}</p>` : ''}
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;

  // Plain-text version for clients that don't show HTML (and for spam filters, which like having both)
  const text = [
    'THE AI ACCOUNTING', '',
    (o.badge ? o.badge.toUpperCase() + ': ' : '') + o.title,
    o.intro || '', '',
    ...(o.aside ? [o.aside, ''] : []),
    ...(steps.length ? [(o.stepsTitle || 'Next steps').toUpperCase(), ...steps.map((st, i) => `${i + 1}. ${st.title}${st.text ? ' ' + st.text : ''}`), ''] : []),
    ...(o.rowsTitle && rows.length ? [o.rowsTitle.toUpperCase()] : []),
    ...rows.map(([k, v]) => `${k}: ${v}`),
    ...(o.quote ? ['', (o.quoteLabel || 'Message') + ':', o.quote] : []),
    '',
    ...(o.buttons || []).filter((b) => safeHref(b.href)).map((b) => `${b.label}: ${b.href.replace(/^mailto:|^tel:/, '')}`),
    ...(o.link && safeHref(o.link.href) ? [`${o.link.label}: ${o.link.href}`] : []),
    o.note || '', '',
    ...(o.signoff ? [o.signoff, ''] : []),
    '—', site || 'The Ai Accounting', o.footer || ''
  ].join('\n').replace(/\n{3,}/g, '\n\n').trim();

  const attachments = logo ? [{ filename: 'the-ai-accounting.png', content: logo, contentType: 'image/png', cid: LOGO_CID, contentDisposition: 'inline' }] : [];
  return { html, text, attachments };
}
