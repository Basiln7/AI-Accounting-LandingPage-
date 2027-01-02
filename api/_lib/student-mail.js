// Emails to the student (not the team): a thank-you after they enquire, and a welcome when the team
// marks them Enrolled. Same layout as the team emails (mail-template.js).
//
// The enquiry form is public, so anyone can type someone else's address. To keep the domain off
// spam blocklists these emails never repeat free text from the form: only a cleaned first name and
// a known plan name. Phone numbers are shown masked. Sending limits live in mail.js.
import { renderEmail } from './mail-template.js';
import { EMAIL_RE } from './core.js';
import { inr } from './razorpay.js';

export const STUDENT_KEYS = {
  student_thanks: 'Thank-you email to the person who enquired (if they gave an email)',
  student_welcome: 'Welcome email to the student when you mark them Enrolled'
};
export const DEFAULT_STUDENT = { student_thanks: true, student_welcome: true };
export const DEFAULT_REPLY_TIME = 'within 24 hours';

const PLANS = new Set(['Recorded course', 'Self-paced', 'Live batch', 'Mentorship']);   // older enquiries keep their plan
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
    intro: `We have received your enquiry for AI for Accountants${plan ? ' (' + plan + ')' : ''}. A member of our team will get in touch with you ${replyTime} to answer your questions and share the payment link.`,
    aside: wantsMalayalam(lead.language) ? 'നിങ്ങളുടെ അന്വേഷണം ഞങ്ങൾക്ക് ലഭിച്ചു. ഞങ്ങളുടെ ടീം ഉടൻ നിങ്ങളെ ബന്ധപ്പെടും. ക്ലാസുകൾ മലയാളത്തിലും ഇംഗ്ലീഷിലും ലഭ്യമാണ്.' : '',
    stepsTitle: 'What happens next',
    steps: [
      { title: `Expect ${callOrWa} from us`, text: `Our admissions team will reach you ${replyTime}${lead.phone ? ' on the number you gave us' : ''}.` },
      { title: 'Get your questions answered', text: 'Fees, EMI options, the course language, what you will learn: ask us anything.' },
      { title: 'Start learning right away', text: 'As soon as you pay, you get access to every recorded lesson. Learn at your own pace, any time, for 2 full years.' }
    ],
    rowsTitle: 'Your enquiry',
    rows: [
      ['Course', 'AI for Accountants'],
      ['Plan', plan || 'Recorded course'],
      ['Preferred language', ['Malayalam', 'English', 'Both'].includes(lead.language) ? (lead.language === 'Both' ? 'Malayalam and English' : lead.language) : ''],
      ['Phone', maskPhone(lead.phone)]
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

/**
 * Welcome email when someone is Enrolled. They may have no LMS password yet, so signing in is never the main button.
 * The LMS's own email has different subjects, so we describe it instead of naming it.
 *   opts.lmsUrl    we open their account in the LMS (or know its address)
 *   opts.lmsByApp  another app opens it, later: after the payment is confirmed there
 */
export function welcomeMail(lead, site = {}, opts = {}) {
  const c = contact(site);
  const onLms = opts.lmsUrl || opts.lmsByApp;
  const name = firstName(lead.name);
  const plan = PLANS.has(lead.plan) ? lead.plan : '';

  const { html, text, attachments } = renderEmail({
    preheader: 'You are enrolled. Here is how to start learning.',
    badge: "You're enrolled",
    title: name ? `Welcome aboard, ${name}!` : 'Welcome aboard!',
    intro: `You are now enrolled in AI for Accountants${plan ? ' (' + plan + ')' : ''}. We are glad to have you with us.${opts.lmsByApp ? '' : ' Your recorded lessons are ready whenever you are.'}`,
    aside: wantsMalayalam(lead.language) ? (onLms ? 'The Ai Accounting-ലേക്ക് സ്വാഗതം! പാസ്‌വേഡ് തിരഞ്ഞെടുക്കാനുള്ള ബട്ടണുമായി Any Items-ൽ നിന്ന് ഒരു ഇമെയിൽ ലഭിക്കും. അത് തുറന്ന് ബട്ടൺ അമർത്തുക. അവിടെ നേരത്തേ പാസ്‌വേഡ് ഉണ്ടെങ്കിൽ ഈ ഇമെയിൽ വിലാസം ഉപയോഗിച്ച് സൈൻ ഇൻ ചെയ്യാം.' : 'The Ai Accounting-ലേക്ക് സ്വാഗതം! കോഴ്സ് കാണാനുള്ള ലോഗിൻ വിവരങ്ങൾ ഞങ്ങൾ WhatsApp-ലും ഇമെയിലിലും അയയ്ക്കും.') : '',
    stepsTitle: 'Getting started',
    steps: [
      opts.lmsByApp ? { title: 'Choose your password', text: "You'll get an email from Any Items with a button to choose your password. Open it and press the button. Already have a password there? Sign in with this email address." }
        : opts.lmsUrl ? { title: 'Choose your password', text: 'Your lessons are on Any Items, our learning site. New there? You\'ll get an email from Any Items with a button to choose your password. Open it and press the button. It works for 3 days; after that, use "Forgot password" on the sign-in page. Already have a password there? Sign in with this email address.' }
        : { title: 'Watch for your access details', text: 'We will send the link and login for your recorded lessons on WhatsApp and by email.' },
      { title: 'Learn at your own pace', text: 'Watch the lessons any time, as often as you like, for 2 full years. Try each one in Excel as you go.' },
      { title: 'Keep a laptop ready', text: 'A laptop or desktop with Excel and a free ChatGPT account is all you need. We will show you the rest.' },
      { title: c.wa || c.tel ? 'Save our number' : 'Stay in touch', text: c.phoneLabel ? `Save ${c.phoneLabel} so you never miss an update from us.` : 'Reply to this email any time you need help.' }
    ],
    rowsTitle: 'Your enrolment',
    rows: [
      ['Course', 'AI for Accountants'],
      ['Plan', plan],
      ['Preferred language', ['Malayalam', 'English', 'Both'].includes(lead.language) ? (lead.language === 'Both' ? 'Malayalam and English' : lead.language) : ''],
      ['Access', '2 years'],
      ...(opts.payment ? [
        ['Paid', inr(opts.payment.amount)],
        ['Paid on', new Date(opts.payment.paid_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' })],
        ['Payment ID', opts.payment.payment_id]
      ] : [])
    ],
    buttons: [
      c.wa ? { href: waLink(c.wa, `Hi, I just enrolled in AI for Accountants${name ? '. My name is ' + name : ''}.`), label: 'Message us on WhatsApp', tone: 'yellow' } : null,
      opts.lmsUrl && !opts.lmsByApp ? { href: opts.lmsUrl + '/login', label: 'Sign in to your course', tone: 'white' } : null,
      c.tel ? { href: 'tel:+' + c.tel, label: 'Call us', tone: 'white' } : null
    ].filter(Boolean),
    link: opts.lmsUrl && opts.lmsByApp ? { href: opts.lmsUrl + '/login', label: 'Already have a password? Sign in' } : null,
    note: 'Stuck on a lesson or have a question? Reply to this email or message us on WhatsApp. We are happy to help.',
    signoff: 'Happy learning,\nThe Ai Accounting Team',
    siteUrl: opts.siteUrl,
    footer: 'You received this email because you enrolled in a course with The Ai Accounting.'
  });
  return { subject: "Welcome to The Ai Accounting – you're enrolled", html, text, attachments, replyTo: c.email };
}
