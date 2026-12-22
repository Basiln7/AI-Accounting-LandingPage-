// Emails to the student (not the team): a thank-you after they enquire, and a welcome when the team
// marks them Enrolled. Same layout as the team emails (mail-template.js).
//
// The enquiry form is public, so anyone can type someone else's address. To keep the domain off
// spam blocklists these emails never repeat free text from the form: only a cleaned first name and
// a known plan name. Phone numbers are shown masked. Sending limits live in mail.js.
import { renderEmail } from './mail-template.js';
import { EMAIL_RE } from './core.js';

export const STUDENT_KEYS = {
  student_thanks: 'Thank-you email to the person who enquired (if they gave an email)',
  student_welcome: 'Welcome email to the student when you mark them Enrolled'
};
export const DEFAULT_STUDENT = { student_thanks: true, student_welcome: true };
export const DEFAULT_REPLY_TIME = 'within 24 hours';

const PLANS = new Set(['Self-paced', 'Live batch', 'Mentorship']);
const digits = (v) => String(v || '').replace(/\D/g, '');

/** "anjali menon" → "Anjali". Anything that isn't a plain name (links, digits, symbols) → '' (we then say "Hello"). */
export function firstName(name) {
  const full = String(name || '').trim();
  // A "name" with a link, an address, digits or symbols is not a name: greet without it
  if (!full || /https?:|www\.|\.(com|net|org|in|xyz|ru)\b|@|\d|[$<>{}[\]\\/|*=_#%^~`]/i.test(full)) return '';
  const words = full.split(/\s+/).filter((w) => !/^(mr|mrs|ms|miss|dr|ca|adv|prof)\.?$/i.test(w));
  let first = words[0] || '';
  if (!/^[\p{L}\p{M}][\p{L}\p{M}.'-]{0,29}$/u.test(first)) return '';
  if (first === first.toLocaleUpperCase() && first.length > 1) first = first.toLocaleLowerCase();   // RAHUL → rahul → Rahul
  return first.charAt(0).toLocaleUpperCase() + first.slice(1);
}

/** "+91 98470 12345" → "+91 ••••• •2345": enough to recognise, useless to anyone else. */
export function maskPhone(phone) {
  const d = digits(phone);
  if (d.length < 6) return '';
  return (d.length > 10 ? '+' + d.slice(0, d.length - 10) + ' ' : '') + '••••• •' + d.slice(-4);
}

/** The team's contact details from Site settings, ready for buttons. */
function contact(site) {
  const wa = digits(site.whatsapp);
  const tel = digits(site.phone);
  return {
    wa: wa.length >= 8 ? wa : '',
    tel: tel.length >= 8 ? tel : '',
    phoneLabel: String(site.phone || '').trim(),
    email: site.email && EMAIL_RE.test(site.email) ? site.email : '',
    batch: String(site.batch || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 60)
  };
}

const waLink = (wa, text) => wa ? `https://wa.me/${wa}?text=${encodeURIComponent(text)}` : '';
const wantsMalayalam = (lang) => lang === 'Malayalam' || lang === 'Both';

/** Thank-you email after an enquiry. */
export function thanksMail(lead, site = {}, opts = {}) {
  const c = contact(site);
  const name = firstName(lead.name);
  const plan = PLANS.has(lead.plan) ? lead.plan : '';
  const replyTime = opts.replyTime || DEFAULT_REPLY_TIME;
  const callOrWa = c.wa && c.tel ? 'a call or WhatsApp message' : c.wa ? 'a WhatsApp message' : 'a call';

  const { html, text, attachments } = renderEmail({
    preheader: `Thanks for your interest in AI for Accountants. Our team will contact you ${replyTime}.`,
    badge: 'Enquiry received',
    title: name ? `Thank you, ${name}!` : 'Thank you for your enquiry!',
    intro: `We have received your enquiry for AI for Accountants${plan ? ' (' + plan + ')' : ''}. A member of our admissions team will get in touch with you ${replyTime} to answer your questions and help you choose the right batch.`,
    aside: wantsMalayalam(lead.language) ? 'നിങ്ങളുടെ അന്വേഷണം ഞങ്ങൾക്ക് ലഭിച്ചു. ഞങ്ങളുടെ ടീം ഉടൻ നിങ്ങളെ ബന്ധപ്പെടും. ക്ലാസുകൾ മലയാളത്തിലും ഇംഗ്ലീഷിലും ലഭ്യമാണ്.' : '',
    stepsTitle: 'What happens next',
    steps: [
      { title: `Expect ${callOrWa} from us`, text: `Our admissions team will reach you ${replyTime}${lead.phone ? ' on the number you gave us' : ''}.` },
      { title: 'Get your questions answered', text: 'Fees, batch timings, the language of classes, EMI options: ask us anything.' },
      { title: 'Reserve your seat', text: c.batch ? `The next batch starts ${c.batch}. Seats are limited, so we keep yours on hold while you decide.` : 'Seats in each batch are limited, so we keep yours on hold while you decide.' }
    ],
    rowsTitle: 'Your enquiry',
    rows: [
      ['Course', 'AI for Accountants'],
      ['Plan', plan || 'We will help you choose'],
      ['Class language', ['Malayalam', 'English', 'Both'].includes(lead.language) ? (lead.language === 'Both' ? 'Malayalam and English' : lead.language) : ''],
      ['Phone', maskPhone(lead.phone)],
      ['Next batch', c.batch]
    ],
    buttons: [
      c.wa ? { href: waLink(c.wa, `Hi, I just sent an enquiry for AI for Accountants${name ? '. My name is ' + name : ''}.`), label: 'Chat with us on WhatsApp', tone: 'yellow' } : null,
      c.tel ? { href: 'tel:+' + c.tel, label: 'Call us', tone: 'white' } : null,
      opts.siteUrl ? { href: opts.siteUrl, label: 'See the course', tone: 'white' } : null
    ].filter(Boolean),
    note: `Can't wait? Message us on WhatsApp${c.phoneLabel ? ' or call ' + c.phoneLabel : ''} and we will help you right away. You can also simply reply to this email.`,
    signoff: 'Warm regards,\nThe Admissions Team\nThe Ai Accounting',
    siteUrl: opts.siteUrl,
    footer: 'You received this email because this address was entered in the enquiry form on our website. If that was not you, please ignore this email: we will not write again.'
  });
  return { subject: 'We received your enquiry – The Ai Accounting', html, text, attachments, replyTo: c.email };
}

/** Welcome email when the team marks the enquiry Enrolled. */
export function welcomeMail(lead, site = {}, opts = {}) {
  const c = contact(site);
  const name = firstName(lead.name);
  const plan = PLANS.has(lead.plan) ? lead.plan : '';

  const { html, text, attachments } = renderEmail({
    preheader: 'Your seat is confirmed. Here is what happens before your first class.',
    badge: "You're enrolled",
    title: name ? `Welcome aboard, ${name}!` : 'Welcome aboard!',
    intro: `Your seat in AI for Accountants${plan ? ' (' + plan + ')' : ''} is confirmed. We are glad to have you with us. Here is how to get ready for your first class.`,
    aside: wantsMalayalam(lead.language) ? 'The Ai Accounting-ലേക്ക് സ്വാഗതം! നിങ്ങളുടെ സീറ്റ് ഉറപ്പായി. ക്ലാസ് വിവരങ്ങൾ ഞങ്ങൾ WhatsApp വഴി അയയ്ക്കും.' : '',
    stepsTitle: 'Before your first class',
    steps: [
      { title: 'Watch for our WhatsApp message', text: 'We will add you to your batch group and share the class schedule and joining links there.' },
      { title: c.batch ? `Mark your calendar: classes start ${c.batch}` : 'Mark your calendar', text: 'Join a few minutes early on the first day so we can help you set everything up.' },
      { title: 'Keep a laptop ready', text: 'A laptop or desktop with Excel and a free ChatGPT account is all you need. We will show you the rest.' },
      { title: c.wa || c.tel ? 'Save our number' : 'Stay in touch', text: c.phoneLabel ? `Save ${c.phoneLabel} so you never miss an update from us.` : 'Reply to this email any time you need help.' }
    ],
    rowsTitle: 'Your enrolment',
    rows: [
      ['Course', 'AI for Accountants'],
      ['Plan', plan],
      ['Class language', ['Malayalam', 'English', 'Both'].includes(lead.language) ? (lead.language === 'Both' ? 'Malayalam and English' : lead.language) : ''],
      ['Batch starts', c.batch]
    ],
    buttons: [
      c.wa ? { href: waLink(c.wa, `Hi, I just enrolled in AI for Accountants${name ? '. My name is ' + name : ''}.`), label: 'Message us on WhatsApp', tone: 'yellow' } : null,
      c.tel ? { href: 'tel:+' + c.tel, label: 'Call us', tone: 'white' } : null
    ].filter(Boolean),
    note: 'Questions before the batch starts? Reply to this email or message us on WhatsApp. We are happy to help.',
    signoff: 'See you in class,\nThe Ai Accounting Team',
    siteUrl: opts.siteUrl,
    footer: 'You received this email because you enrolled in a course with The Ai Accounting.'
  });
  return { subject: 'Welcome to The Ai Accounting – your seat is confirmed', html, text, attachments, replyTo: c.email };
}
