/* The Ai Accounting — admin panel */
(() => {
  const Store = window.Store;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  const STATUS_LABEL = { new: 'New', contacted: 'Contacted', enrolled: 'Enrolled', not_interested: 'Not interested' };
  let leads = [];
  let current = null; // lead open in the dialog

  /* ---------- Helpers ---------- */
  const toastEl = $('[data-toast]');
  let toastTimer;
  const toast = (text, isError) => {
    toastEl.textContent = text;
    toastEl.classList.toggle('is-error', Boolean(isError));
    toastEl.classList.add('is-on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('is-on'), 3200);
  };
  const fmtDate = (iso) => {
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  // "Today, 10:52 am", "Yesterday, 4:10 pm", "3 Dec, 9:15 am"; the full date shows on hover
  const when = (iso) => {
    const d = new Date(iso);
    if (!iso || isNaN(d)) return el('span', { text: '–' });
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const now = new Date(), ago = Math.round((day(now) - day(d)) / 864e5);
    const date = ago === 0 ? 'Today' : ago === 1 ? 'Yesterday' : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
    return el('time', { datetime: d.toISOString(), title: fmtDate(iso), text: date + ', ' + d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }) });
  };
  const digits = (v) => String(v || '').replace(/[^\d]/g, '');
  const waLink = (phone) => {
    let d = digits(phone);
    if (d.length === 10) d = '91' + d; // assume India when no country code
    return 'https://wa.me/' + d;
  };
  // Build elements with textContent only, never innerHTML: enquiry data comes from the public.
  const el = (tag, props = {}, children = []) => {
    const n = document.createElement(tag);
    Object.entries(props).forEach(([k, v]) => {
      if (k === 'text') n.textContent = v;
      else if (k === 'class') n.className = v;
      else n.setAttribute(k, v);
    });
    children.forEach((c) => c && n.append(c));
    return n;
  };

  /* ---------- Views ---------- */
  const show = (view) => $$('[data-view]').forEach((v) => { v.hidden = v.dataset.view !== view; });

  /* ---------- Roles: admin = every section; user = Prompts and Enquiries only ---------- */
  let me = null;
  const isAdmin = () => !!me && me.role === 'admin';
  const selectTab = (name) => {
    $$('[data-tab]').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === name)));
    $$('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== name; });
  };
  const applySession = (session) => {
    me = session;
    $('[data-user]').textContent = session.name || session.email;
    $('[data-user]').title = session.email;
    $('[data-user-role]').textContent = session.role === 'admin' ? 'Admin' : 'User';
    $('[data-2fa-warning]').hidden = !!session.two_factor;
    // The server enforces the same rules (403); hiding the tabs just keeps the panel tidy.
    $$('[data-admin-only]').forEach((t) => { t.hidden = !isAdmin(); });
    const current = $('[data-tab][aria-selected="true"]');
    if (!current || current.hidden) selectTab('leads');
  };

  const start = async () => {
    try {
      const session = await Store.getSession();
      if (!session) { show('login'); $('[data-login] [name="email"]').focus(); return; }
      applySession(session);
      show('app');
      await Promise.all([loadLeads(), isAdmin() ? loadSettings() : null]);
    } catch (err) {
      console.error(err);
      show('login');
      $('[data-login-msg]').textContent = err.message;
    }
  };

  /* ---------- Login / logout ---------- */
  // Right password: the server emailed a code. Then only the code is asked for (null = back to email and password).
  const codeStep = (r) => {
    const f = $('[data-login]');
    f.querySelectorAll('[data-step="password"]').forEach((x) => { x.hidden = !!r; });
    f.querySelectorAll('[data-step="code"]').forEach((x) => { x.hidden = !r; });
    $('[data-code-label]').textContent = r ? 'Code from the email' : 'Authenticator app code (only if you use the app)';
    f.code.value = '';
    if (!r) return;
    $('[data-code-to]').textContent = r.again ? `We already sent a code to ${r.to} a moment ago. It still works.` : `We sent a 6-digit code to ${r.to}. It works for 10 minutes. Look in the Spam folder too.`;
    f.code.focus();
  };
  $('[data-code-back]').addEventListener('click', () => { codeStep(null); $('[data-login]').password.value = ''; $('[data-login-msg]').textContent = ''; });
  $('[data-code-again]').addEventListener('click', async (e) => {
    const f = $('[data-login]'), b = e.currentTarget;
    b.disabled = true; $('[data-login-msg]').textContent = '';
    try { codeStep(await Store.signIn(f.email.value.trim(), f.password.value, '')); } catch (err) { $('[data-login-msg]').textContent = err.message; }
    b.disabled = false;
  });
  $('[data-login]').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const btn = f.querySelector('[type="submit"]');
    btn.disabled = true;
    $('[data-login-msg]').textContent = '';
    try {
      const r = await Store.signIn(f.email.value.trim(), f.password.value, f.code.value.replace(/\s/g, ''), f.remember.checked);
      if (r && r.need === 'email_code') { codeStep(r); return; }
      codeStep(null);
      f.reset();
      await start();
    } catch (err) {
      $('[data-login-msg]').textContent = err.message || 'Sign in failed.';
    } finally {
      btn.disabled = false;
    }
  });
  // Session expired or signed out elsewhere: go back to the login screen
  document.addEventListener('store:unauthorized', () => {
    if ($('[data-view="app"]').hidden) return;
    leads = [];
    show('login');
    $('[data-login-msg]').textContent = 'Your session ended. Please sign in again.';
  });
  $('[data-signout]').addEventListener('click', async () => { await Store.signOut(); leads = []; show('login'); });

  /* ---------- Tabs ---------- */
  $$('[data-tab]').forEach((tab) => tab.addEventListener('click', () => {
    selectTab(tab.dataset.tab);
    if (tab.dataset.tab === 'settings') { loadSmtp(); fillIntroVideos($('[data-intro-video]').value); }
    if (tab.dataset.tab === 'integrations') { loadIntegrations(); loadKeys(); loadLinks(); loadLms(); }
    if (tab.dataset.tab === 'payments') loadPayments();
    if (tab.dataset.tab === 'prompts') loadPrompts();
    if (tab.dataset.tab === 'admins') loadAdmins();
  }));

  /* ---------- Lists (Enquiries and Payments): cards or a table ---------- */
  const PAGE = 60;   // more would make the page slow; "Show more" adds the next ones
  const savedLayout = (key) => { try { return localStorage.getItem('admin-layout-' + key) === 'table' ? 'table' : 'cards'; } catch (e) { return 'cards'; } };
  const lists = {
    leads: { seg: 'todo', layout: savedLayout('leads'), limit: PAGE, sort: null, draw: () => render() },
    pays: { seg: 'all', layout: savedLayout('pays'), limit: PAGE, sort: null, draw: () => renderPayments() }
  };
  /** cols: [{ label, cells: (row) => [elements], sort?: (row) => value }], card: (row) => element, empty: element or text */
  const drawList = (key, rows, cols, card, empty) => {
    const s = lists[key];
    $$(`[data-seg-of="${key}"]`).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.seg === s.seg)));
    $$(`[data-layout-of="${key}"]`).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.layout === s.layout)));
    const box = $(`[data-list="${key}"]`);
    if (!rows.length) { box.replaceChildren(el('div', { class: 'list-empty' }, [typeof empty === 'string' ? el('p', { text: empty }) : empty])); return; }
    let sorted = rows;
    const by = s.layout === 'table' && s.sort && cols.find((c) => c.label === s.sort.label);
    if (by) {
      sorted = rows.map((r) => [by.sort(r), r]).sort(([a], [b]) => (typeof a === 'number' ? a - b : String(a).localeCompare(String(b))) * s.sort.dir).map(([, r]) => r);
    }
    const some = sorted.slice(0, s.limit);
    let body;
    if (s.layout === 'cards') body = el('div', { class: 'people' }, some.map(card));
    else {
      const head = cols.map((c) => {
        const on = by === c;
        const th = el('th', { scope: 'col', ...(on ? { 'aria-sort': s.sort.dir > 0 ? 'ascending' : 'descending' } : {}) });
        if (!c.sort) { th.append(el('span', { class: c.hideLabel ? 'sr-only' : '', text: c.label })); return th; }
        const b = el('button', { type: 'button', title: 'Sort by ' + c.label.toLowerCase(), text: c.label + (on ? (s.sort.dir > 0 ? ' ↑' : ' ↓') : ' ↕') });
        b.addEventListener('click', () => {
          s.sort = { label: c.label, dir: on ? -s.sort.dir : c.first || 1 };
          s.draw();
          const again = [...box.querySelectorAll('th button')].find((x) => x.textContent.startsWith(c.label));
          if (again) again.focus();
        });
        th.append(b);
        return th;
      });
      body = el('div', { class: 'dt-wrap', tabindex: '0', role: 'region', 'aria-label': 'Table, scroll sideways for more' }, [el('table', { class: 'dt' }, [
        el('thead', {}, [el('tr', {}, head)]),
        el('tbody', {}, some.map((r) => el('tr', {}, cols.map((c) => el('td', c.cls ? { class: c.cls } : {}, c.cells(r))))))
      ])]);
    }
    const left = sorted.length - some.length;
    const more = left > 0 ? el('button', { class: 'btn btn--sm more', type: 'button', text: `Show more (${left} left)` }) : null;
    if (more) more.addEventListener('click', () => { s.limit += PAGE; s.draw(); });
    const x = box.querySelector('.dt-wrap')?.scrollLeft || 0;   // stay where they were in a wide table
    box.replaceChildren(body, ...(more ? [more] : []));
    if (x && s.layout === 'table') body.scrollLeft = x;
  };
  $$('[data-seg-of]').forEach((b) => b.addEventListener('click', () => { const s = lists[b.dataset.segOf]; s.seg = b.dataset.seg; s.limit = PAGE; s.draw(); }));
  $$('[data-layout-of]').forEach((b) => b.addEventListener('click', () => {
    const key = b.dataset.layoutOf;
    lists[key].layout = b.dataset.layout;
    try { localStorage.setItem('admin-layout-' + key, b.dataset.layout); } catch (e) { /* private mode */ }
    lists[key].draw();
  }));
  const setTile = (key, seg, value, note) => {
    const t = $(`[data-seg-of="${key}"][data-seg="${seg}"]`);
    t.querySelector('strong').textContent = value;
    if (note !== undefined) t.querySelector('small').textContent = note;
  };
  const telLink = (phone, props = {}) => el('a', { href: 'tel:' + String(phone).replace(/[^\d+]/g, ''), text: phone, ...props });
  const mailLink = (email) => (email ? el('a', { href: 'mailto:' + email, text: email }) : null);
  const waButton = (phone, name) => el('a', { class: 'btn btn--sm', href: waLink(phone), target: '_blank', rel: 'noopener', 'aria-label': 'WhatsApp ' + name, text: 'WhatsApp' });
  const line = (text) => (text ? el('span', { class: 'cell-sub', text }) : null);

  /* ---------- Attribution helpers ---------- */
  const lastTouch = (l) => (l.attribution && l.attribution.last_touch) || null;
  const firstTouch = (l) => (l.attribution && l.attribution.first_touch) || null;
  const channelOf = (l) => l.channel || (lastTouch(l) && lastTouch(l).channel) || 'Unknown';
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } };
  // "instagram / paid_social · dec_batch_reels"  or  "google.com"  or  ""
  const touchDetail = (t) => {
    if (!t) return '';
    const sm = [t.utm_source, t.utm_medium].filter(Boolean).join(' / ');
    const parts = [sm || hostOf(t.referrer || ''), t.utm_campaign, t.utm_content].filter(Boolean);
    return parts.join(' · ');
  };
  const touchLine = (t) => (t ? [t.channel, touchDetail(t)].filter(Boolean).join(' — ') + (t.at ? ` (${fmtDate(t.at)})` : '') : '');
  const CLICK_IDS = { gclid: 'Google Ads', gbraid: 'Google Ads (iOS)', wbraid: 'Google Ads (iOS)', fbclid: 'Meta', msclkid: 'Microsoft Ads', ttclid: 'TikTok', li_fat_id: 'LinkedIn', twclid: 'X' };
  const clickIds = (t) => (t ? Object.keys(CLICK_IDS).filter((k) => t[k]).map((k) => `${CLICK_IDS[k]}: ${k}=${t[k]}`).join('\n') : '');

  /* ---------- Payments of an enquiry (used here and in the Payments tab) ---------- */
  const rupees = (paise) => '₹' + (paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const money = (p) => (p.currency === 'INR' ? rupees(p.amount) : p.amount / 100 + ' ' + p.currency);
  const PAY_LABEL = { created: 'Not paid', expired: 'Not paid', paid: 'Paid', refunded: 'Refunded', review: 'Needs a check' };
  const PAY_METHOD = { upi: 'UPI', card: 'Card', netbanking: 'Net banking', wallet: 'Wallet', emi: 'EMI', paylater: 'Pay later' };
  const payGroup = (p) => (p.status === 'created' || p.status === 'expired' ? 'open' : p.status);
  const payPill = (p, text = PAY_LABEL[p.status]) => el('span', { class: 'pstat pstat--' + payGroup(p), text: text + (p.mode === 'test' ? ' (test)' : '') });
  // The one that matters most: paid, then "needs a check", refunded, and last a try that was never finished
  const mainPayment = (l) => ['paid', 'review', 'refunded', 'open'].map((g) => (l.payments || []).find((p) => payGroup(p) === g)).find(Boolean) || null;
  const paymentCell = (l) => {
    const p = mainPayment(l);
    if (!p) return el('span', { class: 'muted', text: '–' });
    const open = payGroup(p) === 'open';
    return el('div', {}, [
      payPill(p, open ? 'Not paid' : p.status === 'paid' ? 'Paid ' + money(p) : PAY_LABEL[p.status]),
      line(open ? p.last_error || 'Started, did not finish' : p.amount_refunded ? rupees(p.amount_refunded) + ' refunded' : '')
    ]);
  };

  /* ---------- Course access in the LMS ---------- */
  const LMS_LABEL = { done: 'LMS access given', waiting: 'LMS access: sending', failed: 'LMS access failed', closed: 'LMS access closed', none: 'No LMS access yet', app: 'Opened by another app' };
  const sameEmail = (l) => !l.lms.email || l.lms.email === (l.email || '').trim().toLowerCase();
  // For students who can't find the LMS's email: a link the team sends on WhatsApp. Two steps, because browsers
  // block a window that opens by itself after waiting for the server.
  const loginLink = (l) => {
    const box = el('div', { class: 'lms-link' });
    const b = el('button', { class: 'btn btn--sm', type: 'button', text: 'Get login link', title: 'For a student who can\'t find the email' });
    b.addEventListener('click', () => busy(b, async () => {
      let r;
      try { r = await Store.lms.link(l.id); } catch (err) { toast(err.message, true); return; }
      const fresh = r.status === 'link', first = (l.name || '').trim().split(/\s+/)[0];
      const ml = l.language === 'Malayalam' || l.language === 'Both';
      const text = [`Hi${first ? ' ' + first : ''}, your AI for Accountants course is ready.`,
        fresh ? 'Tap this link, choose a password, and start learning:' : `Sign in here with your email (${l.email}) and your password:`,
        r.url,
        fresh ? "The link is only for you and works for 3 days. Please don't share it." : 'Forgot your password? Press "Forgot password?" on that page.',
        ...(ml ? [fresh ? 'ഈ ലിങ്ക് തുറന്ന് ഒരു പാസ്‌വേഡ് തിരഞ്ഞെടുത്ത് പഠനം തുടങ്ങൂ. ലിങ്ക് 3 ദിവസം പ്രവർത്തിക്കും. മറ്റാർക്കും നൽകരുത്.' : 'നിങ്ങളുടെ ഇമെയിലും പാസ്‌വേഡും ഉപയോഗിച്ച് ഇവിടെ സൈൻ ഇൻ ചെയ്യൂ.'] : [])
      ].join('\n\n');
      const copy = el('button', { class: 'btn btn--sm', type: 'button', text: 'Copy message' });
      copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(text); copy.textContent = 'Copied ✓'; } catch (e) { toast('Could not copy. Use the WhatsApp button.', true); }
      });
      box.replaceChildren(
        el('span', { class: 'cell-sub', text: fresh ? 'Link ready, works for 3 days:' : 'They have a password already, so this is the sign-in page:' }),
        el('div', { class: 'lms-link__row' }, [
          digits(l.phone).length >= 8 ? el('a', { class: 'btn btn--sm btn--yellow', href: waLink(l.phone) + '?text=' + encodeURIComponent(text), target: '_blank', rel: 'noopener noreferrer', text: 'Send on WhatsApp' }) : null, copy
        ]));
    }));
    box.append(b);
    return box;
  };
  const lmsCell = (l) => {
    const a = l.lms;
    if (!a) return el('span', { class: 'muted', text: '–' });
    const why = a.state === 'failed' || a.state === 'waiting' ? a.error : a.state === 'done' && a.expires_at ? 'Until ' + new Date(a.expires_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : a.state === 'app' ? `${a.by} opens their account, after its own payment check.` : '';
    const other = !sameEmail(l);
    // Only for people marked Enrolled; the server checks the same
    const can = l.status === 'enrolled' && (other || a.state === 'none' || a.state === 'app' || a.state === 'closed' || a.state === 'failed' || (a.state === 'waiting' && a.attempts > 0));
    const give = can ? el('button', { class: 'btn btn--sm btn--yellow', type: 'button', text: !other && (a.state === 'failed' || a.state === 'waiting') ? 'Try again' : 'Give access' }) : null;
    if (give) give.addEventListener('click', async () => {
      if (!l.email) { toast('This enquiry has no email address, and the LMS needs one for the login.', true); return; }
      if (give.textContent === 'Give access' && !confirm(`Open the course in the LMS for ${l.name || 'this student'}?\n\nEmail: ${l.email}\n\nThe login goes to this address.${a.state === 'app' ? `\n\n${a.by} normally does this itself after the payment. Only continue if it did not.` : ''}`)) return;
      give.disabled = true; give.textContent = 'Sending…';
      try {
        l.lms = (await Store.lms.give(l.id)).lms;
        toast(l.lms.state === 'done' ? (l.lms.new_account ? 'Access given. The LMS emails them a link to choose a password.' : 'Access given. They sign in with their LMS account.') : l.lms.error || 'Still sending', l.lms.state === 'failed' || !!l.lms.error);
      } catch (err) { toast(err.message, true); }
      render();
      if (current === l && dialog.open) drawLms(l);
    });
    return el('div', { class: 'lms' }, [el('span', { class: 'pstat pstat--lms-' + a.state, text: LMS_LABEL[a.state] }), line(why), other ? line('For ' + a.email) : null, give, a.state === 'done' && !other && l.status === 'enrolled' ? loginLink(l) : null]);
  };
  // One phone number, several email addresses: the team asks the student and picks (api/leads.js)
  const drawEmailCheck = (l) => {
    const box = $('[data-dlg-email]');
    box.hidden = !l.email_check;
    if (!l.email_check) return box.replaceChildren();
    box.replaceChildren(
      el('strong', { text: 'Which email is right?' }),
      el('p', { text: 'The form was sent with this phone number and another email address. It could be a mistake, or someone else. Call the student, ask for their email, then choose it here. Until then the course can\'t be opened.' }),
      ...[...new Set([l.email, ...l.email_check].filter(Boolean))].map((email) => {
        const b = el('button', { class: 'btn btn--sm btn--yellow', type: 'button', text: 'Use this' });
        b.addEventListener('click', async () => {
          if (!confirm(`Did the student tell you this address?\n\n${email}\n\nTheir course login will go there.`)) return;
          b.disabled = true;
          try {
            await Store.confirmEmail(l.id, email);
            l.email = email; delete l.email_check;
            render(); openLead(l); toast('Email confirmed');
          } catch (err) { toast(err.message, true); b.disabled = false; }
        });
        return el('div', { class: 'email-check__row' }, [el('span', { text: email }), b]);
      }));
  };
  const drawLms = (l) => { const box = $('[data-dlg-lms]'); box.hidden = !l.lms; box.replaceChildren(...(l.lms ? [lmsCell(l)] : [])); };

  /* ---------- Enquiries ---------- */
  // Purchased: enrolled by the team or by a payment. Someone refunded has purchased too: they are not a new lead.
  const bought = (l) => l.status === 'enrolled' || (l.payments || []).some((p) => p.status === 'paid' || p.status === 'refunded');
  const startedOnly = (l) => { const p = mainPayment(l); return !bought(l) && !!p && payGroup(p) === 'open'; };
  const LEAD_SEG = { todo: (l) => !bought(l), new: (l) => !bought(l) && l.status === 'new', started: startedOnly, bought, all: () => true };
  const filtered = (seg = lists.leads.seg) => {
    const q = $('[data-search]').value.trim().toLowerCase();
    const st = $('[data-filter-status]').value;
    const pl = $('[data-filter-plan]').value;
    const ch = $('[data-filter-channel]').value;
    return leads.filter((l) => {
      if (!LEAD_SEG[seg](l)) return false;
      if (st && l.status !== st) return false;
      if (pl && l.plan !== pl) return false;
      if (ch && channelOf(l) !== ch) return false;
      if (!q) return true;
      return [l.name, l.phone, l.email, l.city, l.message, l.profile, l.source, touchDetail(lastTouch(l)), touchDetail(firstTouch(l)), ...(l.payments || []).map((p) => p.payment_id)]
        .some((v) => String(v || '').toLowerCase().includes(q));
    });
  };

  /* Source filter lists only the channels that actually occur */
  const fillChannelFilter = () => {
    const sel = $('[data-filter-channel]');
    const chosen = sel.value;
    const counts = {};
    leads.forEach((l) => { const c = channelOf(l); counts[c] = (counts[c] || 0) + 1; });
    sel.replaceChildren(el('option', { value: '', text: 'All sources' }),
      ...Object.keys(counts).sort().map((c) => el('option', { value: c, text: `${c} (${counts[c]})` })));
    sel.value = counts[chosen] ? chosen : '';
  };

  const statusSelect = (lead) => {
    const s = el('select', { class: 'status status--' + lead.status, 'aria-label': 'Status for ' + lead.name });
    Object.entries(STATUS_LABEL).forEach(([v, label]) => {
      const o = el('option', { value: v, text: label });
      if (v === lead.status) o.selected = true;
      s.append(o);
    });
    s.addEventListener('change', () => setStatus(lead, s.value));
    return s;
  };

  const lastSeen = (l) => l.last_submitted_at || l.created_at;
  const leadName = (l) => {
    const b = el('button', { class: 'link', text: l.name || '(no name)', type: 'button', title: 'Open details' });
    b.addEventListener('click', () => openLead(l));
    return el('div', {}, [b, l.submission_count > 1 ? el('span', { class: 'repeat', text: '×' + l.submission_count, title: `Sent the form ${l.submission_count} times (merged by phone number)` }) : null,
      l.email_check ? el('span', { class: 'repeat repeat--warn', text: 'Check email', title: 'Two email addresses with one phone number: open Details' }) : null]);
  };
  const channelChip = (l) => el('span', { class: 'chan chan--' + channelOf(l).toLowerCase().replace(/[^a-z]+/g, '-'), text: channelOf(l) });
  const detailsButton = (l) => {
    const b = el('button', { class: 'btn btn--sm', type: 'button', 'aria-label': 'Details of ' + l.name, text: 'Details' });
    b.addEventListener('click', () => openLead(l));
    return b;
  };
  const LEAD_COLS = [
    { label: 'Name', sort: (l) => (l.name || '').toLowerCase(), cells: (l) => [leadName(l), line([l.city, l.profile].filter(Boolean).join(' · '))] },
    { label: 'Contact', cls: 'nowrap', cells: (l) => [telLink(l.phone), el('span', { class: 'cell-sub' }, [mailLink(l.email)])] },
    { label: 'Enquired', cls: 'nowrap', first: -1, sort: (l) => new Date(lastSeen(l)).getTime(), cells: (l) => [when(lastSeen(l))] },
    { label: 'Course', cls: 'nowrap', sort: (l) => l.plan || '', cells: (l) => [el('span', { text: l.plan || '–' }), line(l.language)] },
    { label: 'Source', sort: channelOf, cells: (l) => [channelChip(l), line(touchDetail(lastTouch(l)))] },
    { label: 'Payment', sort: (l) => { const p = mainPayment(l); return p ? PAY_LABEL[p.status] : 'zz'; }, cells: (l) => [paymentCell(l)] },
    { label: 'Status', sort: (l) => STATUS_LABEL[l.status] || '', cells: (l) => [statusSelect(l)] },
    { label: 'LMS access', sort: (l) => (l.lms ? LMS_LABEL[l.lms.state] : 'zz'), cells: (l) => [lmsCell(l)] },
    { label: 'Actions', hideLabel: true, cells: (l) => [el('div', { class: 'dt__actions' }, [waButton(l.phone, l.name), detailsButton(l)])] }
  ];
  const leadCard = (l) => {
    const about = [l.plan, l.city, l.profile].filter(Boolean).join(' · ');
    return el('article', { class: 'person' }, [
      el('header', {}, [el('h3', {}, [leadName(l)]), when(lastSeen(l))]),
      el('p', { class: 'person__contact' }, [telLink(l.phone), mailLink(l.email)]),
      about ? el('p', { class: 'person__about', text: about }) : null,
      l.message ? el('p', { class: 'person__quote', text: l.message }) : null,
      l.notes ? el('p', { class: 'person__note', text: 'Note: ' + l.notes }) : null,
      el('div', { class: 'person__tags' }, [channelChip(l), mainPayment(l) ? paymentCell(l) : null]),
      l.lms ? lmsCell(l) : null,
      el('footer', {}, [statusSelect(l), waButton(l.phone, l.name), detailsButton(l)])
    ]);
  };

  const render = () => {
    const rows = filtered();
    // Nothing here, but found among the others (e.g. searching for a student who has purchased): offer to go there
    let empty = !leads.length ? "No enquiries yet. When someone fills the form on the website, they'll appear here."
      : lists.leads.seg === 'started' ? 'Nobody stopped half-way through paying.' : lists.leads.seg === 'new' ? 'No new enquiries. You have contacted everyone.' : 'Nobody matches your search or filters.';
    const elsewhere = rows.length || lists.leads.seg === 'all' || !$('[data-search]').value.trim() ? 0 : filtered('all').length;
    if (elsewhere) {
      const b = el('button', { class: 'btn btn--sm btn--yellow', type: 'button', text: `Show ${elsewhere} found under Everyone` });
      b.addEventListener('click', () => { lists.leads.seg = 'all'; render(); });
      empty = el('div', {}, [el('p', { text: 'No match in this group.' }), b]);
    }
    // No LMS connected: no empty column
    drawList('leads', rows, leads.some((l) => l.lms) ? LEAD_COLS : LEAD_COLS.filter((c) => c.label !== 'LMS access'), leadCard, empty);
    const inSeg = leads.filter(LEAD_SEG[lists.leads.seg]).length;
    $('[data-count]').textContent = leads.length && rows.length !== inSeg ? `${rows.length} of ${inSeg} match your search or filters` : '';

    const weekAgo = Date.now() - 7 * 864e5;
    const n = (f) => leads.filter(f).length;
    Object.keys(LEAD_SEG).forEach((k) => setTile('leads', k, n(LEAD_SEG[k])));
    setTile('leads', 'all', leads.length, n((l) => new Date(lastSeen(l)) >= weekAgo) + ' in the last 7 days');
    setTile('leads', 'todo', n(LEAD_SEG.todo), 'to follow up');
    $('[data-new-count]').textContent = n(LEAD_SEG.new);
  };

  const loadLeads = async () => {
    try {
      leads = await Store.listLeads();
      fillChannelFilter();
      render();
    } catch (err) {
      console.error(err);
      toast('Could not load enquiries: ' + err.message, true);
    }
  };

  const setStatus = async (lead, status) => {
    try {
      await Store.updateLead(lead.id, { status });
      const before = bought(lead);
      lead.status = status;
      render();
      toast(bought(lead) === before ? 'Status updated' : before ? 'Moved to Not purchased' : 'Enrolled: moved to Purchased');
      if (status === 'enrolled') setTimeout(() => { if (!dialog.open) loadLeads(); }, 2500);   // by then the LMS has usually answered
    } catch (err) { toast('Could not update: ' + err.message, true); render(); }
  };

  ['[data-search]', '[data-filter-status]', '[data-filter-plan]', '[data-filter-channel]'].forEach((s) => $(s).addEventListener('input', () => { lists.leads.limit = PAGE; render(); }));
  $('[data-refresh]').addEventListener('click', async () => { await loadLeads(); toast('Refreshed'); });

  /* CSV export (opens in Excel). Cells starting with = + - @ are prefixed so Excel won't run them as formulas. */
  $('[data-export]').addEventListener('click', () => {
    const rows = filtered();
    if (!rows.length) { toast('Nothing to export', true); return; }
    // [column header, value]: one row per person; campaign columns are the latest source, first_* the original one
    const T = (l, which, k) => { const t = which === 'first' ? firstTouch(l) : lastTouch(l); return t ? t[k] : ''; };
    const COLS = [
      ['first_enquiry', (l) => fmtDate(l.created_at)], ['last_enquiry', (l) => fmtDate(l.last_submitted_at || l.created_at)],
      ['times_sent', (l) => l.submission_count || 1],
      ...['name', 'phone', 'email', 'city', 'profile', 'plan', 'language', 'message', 'status', 'notes'].map((k) => [k, (l) => l[k]]),
      ...[
        ['payment', (p) => PAY_LABEL[p.status] + (p.mode === 'test' ? ' (test)' : '')], ['paid_amount', (p) => (p.payment_id ? p.amount / 100 : '')], ['refunded_amount', (p) => p.amount_refunded / 100 || ''],
        ['paid_at', (p) => (p.paid_at ? fmtDate(p.paid_at) : '')], ['payment_method', (p) => PAY_METHOD[p.method] || p.method], ['payment_id', (p) => p.payment_id]
      ].map(([h, f]) => [h, (l) => { const p = mainPayment(l); return p ? f(p) : ''; }]),
      ['channel', channelOf],
      ...['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'].map((k) => [k, (l) => T(l, 'last', k)]),
      ['referrer', (l) => T(l, 'last', 'referrer')], ['landing_page', (l) => T(l, 'last', 'landing')],
      ...['gclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid'].map((k) => [k, (l) => T(l, 'last', k)]),
      ['first_channel', (l) => T(l, 'first', 'channel')], ['first_utm_source', (l) => T(l, 'first', 'utm_source')],
      ['first_utm_medium', (l) => T(l, 'first', 'utm_medium')], ['first_utm_campaign', (l) => T(l, 'first', 'utm_campaign')],
      ['first_referrer', (l) => T(l, 'first', 'referrer')]
    ];
    downloadCsv('enquiries', COLS, rows);
  });
  const downloadCsv = (name, COLS, rows) => {
    const cell = (v) => {
      let s = String(v == null ? '' : v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return '"' + s.replace(/"/g, '""') + '"';
    };
    const csv = [COLS.map(([h]) => h).join(','), ...rows.map((r) => COLS.map(([, f]) => cell(f(r))).join(','))].join('\r\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
    const a = el('a', { href: URL.createObjectURL(blob), download: `${name}-${new Date().toISOString().slice(0, 10)}.csv` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  /* ---------- Detail dialog ---------- */
  const dialog = $('[data-dialog]');
  const openLead = (lead) => {
    current = lead;
    $('[data-dlg-name]').textContent = lead.name || '(no name)';
    const count = lead.submission_count || 1;
    const first = firstTouch(lead), last = lastTouch(lead);
    const fields = [
      ['First enquiry', fmtDate(lead.created_at)],
      ['Latest enquiry', count > 1 ? `${fmtDate(lead.last_submitted_at)} — sent the form ${count} times` : ''],
      ['Phone', lead.phone], ['Email', lead.email], ['City', lead.city], ['Profile', lead.profile], ['Plan', lead.plan], ['Language', lead.language], ['Message', lead.message],
      ['First came from', touchLine(first)],
      ['Latest source', last && first && JSON.stringify(last) !== JSON.stringify(first) ? touchLine(last) : ''],
      ['Landing page', (last && last.landing) || ''],
      ['Referring page', (last && last.referrer) || ''],
      ['Ad click IDs', [clickIds(last), first !== last && clickIds(first) && clickIds(first) !== clickIds(last) ? 'First visit — ' + clickIds(first) : ''].filter(Boolean).join('\n')]
    ];
    $('[data-dlg-details]').replaceChildren(...fields.filter(([, v]) => v).flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]));
    // Every online payment, also tries that were not finished (newest first)
    const lp = lead.payments || [];
    $('[data-dlg-pay-wrap]').hidden = !lp.length;
    $('[data-dlg-pay-count]').textContent = String(lp.length);
    $('[data-dlg-pay]').replaceChildren(...lp.map((p) => el('li', {}, [
      el('strong', { text: fmtDate(p.paid_at || p.created_at) }),
      payPill(p),
      el('span', { text: [money(p), PAY_METHOD[p.method] || p.method, p.payment_id].filter(Boolean).join(' · ') }),
      p.amount_refunded ? el('span', { text: rupees(p.amount_refunded) + ' refunded' }) : null,
      payGroup(p) === 'open' && p.last_error ? el('span', { text: 'Reason: ' + p.last_error }) : null
    ])));
    drawEmailCheck(lead);
    drawLms(lead);
    // Every time they sent the form (newest first)
    const subs = (lead.submissions || []).slice().reverse();
    $('[data-dlg-history-wrap]').hidden = subs.length < 2;
    $('[data-dlg-history-count]').textContent = String(subs.length);
    $('[data-dlg-history]').replaceChildren(...subs.map((x) => el('li', {}, [
      el('strong', { text: fmtDate(x.at) }),
      el('span', { text: [x.plan, x.attribution && [x.attribution.channel, touchDetail(x.attribution)].filter(Boolean).join(' — ')].filter(Boolean).join(' · ') }),
      x.name && x.name !== lead.name ? el('span', { text: 'Name given: ' + x.name }) : null,
      x.email && x.email !== lead.email ? el('span', { text: 'Email given: ' + x.email }) : null,
      x.message ? el('q', { text: x.message }) : null
    ])));
    $('[data-dlg-status]').value = lead.status;
    $('[data-dlg-notes]').value = lead.notes || '';
    $('[data-dlg-wa]').href = waLink(lead.phone);
    if (!dialog.open) dialog.showModal();
  };
  $('[data-dlg-save]').addEventListener('click', async () => {
    if (!current) return;
    const patch = { status: $('[data-dlg-status]').value, notes: $('[data-dlg-notes]').value };
    try {
      await Store.updateLead(current.id, patch);
      if (patch.status === 'enrolled' && current.status !== 'enrolled') setTimeout(() => { if (!dialog.open) loadLeads(); }, 2500);
      Object.assign(current, patch);
      render();
      dialog.close();
      toast('Saved');
    } catch (err) { toast('Could not save: ' + err.message, true); }
  });
  $('[data-dlg-delete]').addEventListener('click', async () => {
    if (!current || !confirm(`Delete the enquiry from ${current.name}? This cannot be undone.`)) return;
    try {
      await Store.deleteLead(current.id);
      leads = leads.filter((l) => l !== current);
      render();
      dialog.close();
      toast('Enquiry deleted');
    } catch (err) { toast('Could not delete: ' + err.message, true); }
  });

  /* ---------- Payments (Razorpay) ---------- */
  let pays = [];
  let paySetup = {};
  // Once real money is used, test payments are out of the way unless asked for, and never added to it
  const moneyMode = () => (paySetup.mode === 'live' || pays.some((p) => p.mode === 'live') ? 'live' : 'test');
  const paysShown = () => pays.filter((p) => p.mode === moneyMode() || $('[data-pay-tests]').checked);
  const payRows = (seg = lists.pays.seg) => {
    const q = $('[data-pay-search]').value.trim().toLowerCase();
    return paysShown().filter((p) => (seg === 'all' || payGroup(p) === seg) && (!q || [p.customer.name, p.customer.phone, p.customer.email, p.payment_id, p.order_id].some((v) => String(v || '').toLowerCase().includes(q))));
  };
  const checkButton = (p) => {
    if (!(payGroup(p) === 'open' || (p.status === 'paid' && !p.enrolled))) return null;
    const check = el('button', { class: 'btn btn--sm btn--yellow', type: 'button', text: 'Check now', title: 'Ask Razorpay whether this was paid' });
    check.addEventListener('click', async () => {
      check.disabled = true;
      try {
        const r = await Store.payments.check(p.id);
        Object.assign(p, r.payment);
        toast(r.payment.status === 'paid' ? 'Paid: the student is enrolled' : 'Razorpay says: not paid');
        await loadLeads();
        renderPayments();
      } catch (err) { toast(err.message, true); check.disabled = false; }
    });
    return check;
  };
  const payName = (p) => {
    const lead = leads.find((l) => l.id === p.lead_id);
    if (!lead) return el('span', { text: p.customer.name || '(no name)' });
    const b = el('button', { class: 'link', type: 'button', title: 'Open details', text: p.customer.name || '(no name)' });
    b.addEventListener('click', () => openLead(lead));
    return b;
  };
  const payLink = (p, text) => (p.payment_id ? el('a', { href: 'https://dashboard.razorpay.com/app/payments/' + encodeURIComponent(p.payment_id), target: '_blank', rel: 'noopener', title: 'Open in Razorpay', text: text || p.payment_id }) : null);
  const payReason = (p) => (payGroup(p) === 'open' ? p.last_error || 'Started, did not finish'
    : p.status === 'review' ? `Course price is ${rupees(p.price)}` : p.status === 'paid' && !p.enrolled ? 'Enrolling, please wait' : p.amount_refunded ? rupees(p.amount_refunded) + ' refunded' : '');
  const payMethod = (p) => PAY_METHOD[p.method] || p.method || '';
  const PAY_COLS = [
    { label: 'Date', cls: 'nowrap', first: -1, sort: (p) => new Date(p.paid_at || p.created_at).getTime(), cells: (p) => [when(p.paid_at || p.created_at)] },
    { label: 'Name', sort: (p) => (p.customer.name || '').toLowerCase(), cells: (p) => [payName(p)] },
    { label: 'Contact', cls: 'nowrap', cells: (p) => [telLink(p.customer.phone), el('span', { class: 'cell-sub' }, [mailLink(p.customer.email)])] },
    { label: 'Amount', cls: 'nowrap num', first: -1, sort: (p) => p.amount, cells: (p) => [el('strong', { text: money(p) })] },
    { label: 'Status', sort: (p) => PAY_LABEL[p.status], cells: (p) => [payPill(p), line(payReason(p))] },
    { label: 'Method', sort: payMethod, cls: 'nowrap', cells: (p) => [el('span', { text: payMethod(p) || '–' })] },
    { label: 'Payment ID', cls: 'nowrap', cells: (p) => [payLink(p) || el('span', { text: '–' })] },
    { label: 'Actions', hideLabel: true, cells: (p) => [el('div', { class: 'dt__actions' }, [checkButton(p), payGroup(p) === 'open' ? waButton(p.customer.phone, p.customer.name) : null])] }
  ];
  const payCard = (p) => el('article', { class: 'person person--pay person--' + payGroup(p) }, [
    el('header', {}, [el('strong', { class: 'person__money', text: money(p) }), payPill(p)]),
    el('h3', {}, [payName(p)]),
    el('p', { class: 'person__contact' }, [telLink(p.customer.phone), mailLink(p.customer.email)]),
    payReason(p) ? el('p', { class: 'person__note', text: payReason(p) }) : null,
    el('p', { class: 'person__about' }, [when(p.paid_at || p.created_at), payMethod(p) ? el('span', { text: ' · ' + payMethod(p) }) : null]),
    p.payment_id ? el('p', { class: 'person__id', text: p.payment_id }) : null,
    el('footer', {}, [checkButton(p), payGroup(p) === 'open' ? waButton(p.customer.phone, p.customer.name) : null,
      p.payment_id ? Object.assign(payLink(p, 'Open in Razorpay ↗'), { className: 'btn btn--sm' }) : null])
  ]);
  const renderPayments = () => {
    const s = paySetup;
    const box = $('[data-pay-setup]');
    box.className = 'pay-setup ' + (s.problem || (s.enabled && !s.webhook_secret) ? 'is-warn' : s.enabled ? 'is-on' : '');
    box.textContent = s.problem ? s.problem
      : !s.enabled ? 'Online payment is off: add your Razorpay keys on the server (see docs/RAZORPAY.md). Until then the website form works as "we will call you".'
      : (s.mode === 'test' ? 'TEST mode, no real money' : 'Live') + `: the website takes ${s.price} per student.`
        + (!s.webhook_secret ? ` The webhook is not set up yet. In Razorpay add: ${s.webhook_url}`
          : s.last_webhook_at ? ` Last message from Razorpay: ${fmtDate(s.last_webhook_at)}.` : ` No message from Razorpay yet. Webhook address: ${s.webhook_url}`);
    const mode = moneyMode(), tests = pays.filter((p) => p.mode !== mode).length;
    $('[data-pay-tests-wrap]').hidden = !tests;
    $('[data-pay-tests-wrap] span').textContent = `Show test payments (${tests})`;
    const shown = paysShown(), real = pays.filter((p) => p.mode === mode);
    const count = (g) => shown.filter((p) => payGroup(p) === g).length;
    const back = real.reduce((n, p) => n + p.amount_refunded, 0);
    const got = real.filter((p) => p.status === 'paid' || p.status === 'refunded').reduce((n, p) => n + p.amount, 0);
    setTile('pays', 'all', shown.length, rupees(got - back) + ' kept after refunds');
    setTile('pays', 'paid', count('paid'), rupees(real.filter((p) => p.status === 'paid').reduce((n, p) => n + p.amount, 0)) + ' received');
    setTile('pays', 'open', count('open'));
    setTile('pays', 'review', count('review'));
    setTile('pays', 'refunded', count('refunded'), rupees(back) + ' paid back');

    const rows = payRows();
    const inSeg = shown.filter((p) => lists.pays.seg === 'all' || payGroup(p) === lists.pays.seg).length;
    let empty = !pays.length ? 'No payments yet. When someone pays on the website, it shows here.'
      : inSeg ? 'No payment matches your search.' : { review: 'Nothing needs a check.', refunded: 'No refunds.', open: 'Nobody stopped half-way through paying.' }[lists.pays.seg] || 'No payments here.';
    const elsewhere = !rows.length && lists.pays.seg !== 'all' && $('[data-pay-search]').value.trim() ? payRows('all').length : 0;
    if (elsewhere) {
      const b = el('button', { class: 'btn btn--sm btn--yellow', type: 'button', text: `Show ${elsewhere} found under All transactions` });
      b.addEventListener('click', () => { lists.pays.seg = 'all'; renderPayments(); });
      empty = el('div', {}, [el('p', { text: 'No match in this group.' }), b]);
    }
    drawList('pays', rows, PAY_COLS, payCard, empty);
    $('[data-pay-count]').textContent = rows.length !== inSeg ? `${rows.length} of ${inSeg} match your search` : '';
  };
  const loadPayments = async () => {
    try {
      const r = await Store.payments.list();
      pays = r.payments; paySetup = r.setup;
      renderPayments();
    } catch (err) { toast('Could not load payments: ' + err.message, true); }
  };
  ['[data-pay-search]', '[data-pay-tests]'].forEach((s) => $(s).addEventListener('input', () => { lists.pays.limit = PAGE; renderPayments(); }));
  $('[data-pay-refresh]').addEventListener('click', async () => { await loadPayments(); toast('Refreshed'); });
  $('[data-pay-export]').addEventListener('click', () => {
    const rows = payRows();
    if (!rows.length) { toast('Nothing to export', true); return; }
    downloadCsv('payments', [
      ['started', (p) => fmtDate(p.created_at)], ['paid_at', (p) => (p.paid_at ? fmtDate(p.paid_at) : '')],
      ...['name', 'phone', 'email'].map((k) => [k, (p) => p.customer[k]]),
      ['status', (p) => PAY_LABEL[p.status]], ['mode', (p) => p.mode], ['currency', (p) => p.currency],
      ['amount', (p) => (p.payment_id ? p.amount / 100 : '')], ['refunded', (p) => p.amount_refunded / 100],
      ['razorpay_fee_incl_gst', (p) => p.fee / 100], ['gst_on_fee', (p) => p.tax / 100],
      ['method', (p) => p.method], ['payment_id', (p) => p.payment_id], ['order_id', (p) => p.order_id]
    ], rows);
  });

  /* ---------- Settings ---------- */
  const settingsForm = $('[data-settings]');
  // The videos an admin can show on the home page. The saved one is always listed, so saving never drops it by accident.
  const fillIntroVideos = async (current) => {
    let videos = [];
    try { videos = (await Store.prompts.list()).videos.filter((v) => v.kind === 'video'); } catch (e) { /* keep the saved one */ }
    const options = videos.map((v) => el('option', { value: v.url, text: v.name }));
    if (current && !videos.some((v) => v.url === current)) options.push(el('option', { value: current, text: 'Current video' }));
    $('[data-intro-video]').replaceChildren(el('option', { value: '', text: 'No video (hide the section)' }), ...options);
    $('[data-intro-video]').value = current;
  };
  const loadSettings = async () => {
    try {
      const s = await Store.getSettings({ fresh: true });
      await fillIntroVideos(s.intro_video || '');
      Store.SETTING_KEYS.forEach((k) => { if (settingsForm.elements[k]) settingsForm.elements[k].value = s[k] || ''; });
    } catch (err) { toast('Could not load settings: ' + err.message, true); }
  };
  settingsForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = settingsForm.elements;
    f.whatsapp.value = digits(f.whatsapp.value);
    if (!settingsForm.reportValidity()) return;
    const data = {};
    Store.SETTING_KEYS.forEach((k) => { data[k] = f[k] ? f[k].value.trim() : ''; });
    const msg = $('[data-settings-msg]');
    try {
      await Store.saveSettings(data);
      msg.textContent = 'Saved — the website shows these details within a minute.';
      msg.className = 'msg msg--ok';
      toast('Settings saved');
    } catch (err) {
      msg.textContent = 'Could not save: ' + err.message;
      msg.className = 'msg msg--error';
    }
  });

  /* ---------- Integrations (webhooks to LMS / CRM / automation tools) ---------- */
  const Int = Store.integrations;
  let intData = { events: {}, destinations: [], deliveries: [] };
  let editing = null; // destination being edited, or null when adding
  const RESULT_LABEL = { delivered: 'Delivered', pending: 'Retrying', sending: 'Sending…', failed: 'Failed', held: 'Waiting for approval' };
  const EVENT_LABEL = { 'lead.created': 'New enquiry', 'lead.updated': 'Enquiry updated', 'student.enrolled': 'Student enrolled', 'lead.deleted': 'Enquiry deleted', 'test.ping': 'Test' };
  const ago = (iso) => {
    if (!iso) return '';
    const s = (Date.now() - new Date(iso)) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return fmtDate(iso);
  };
  const until = (iso) => {
    const s = (new Date(iso) - Date.now()) / 1000;
    if (s <= 60) return 'within a minute';
    if (s < 3600) return 'in ' + Math.round(s / 60) + ' min';
    return 'in ' + Math.round(s / 3600) + ' h';
  };
  const busy = async (btn, fn) => {
    if (btn) btn.disabled = true;
    try { return await fn(); } finally { if (btn) btn.disabled = false; }
  };

  const loadIntegrations = async () => {
    try {
      intData = await Int.list();
      renderIntegrations();
    } catch (err) { toast('Could not load integrations: ' + err.message, true); }
  };

  const loadLms = async () => {
    const box = $('[data-lms-setup]');
    try {
      const s = await Store.lms.status();
      box.className = 'pay-setup lms-setup ' + (s.problem || (s.enabled && s.failed) ? 'is-warn' : s.enabled ? 'is-on' : '');
      $('[data-lms-text]').textContent = s.problem ? s.problem
        : !s.enabled ? 'Not connected. Students who pay do not get their course login by themselves (see docs/LMS-CONNECTION.md).'
        : `On: students get the course "${s.course}" at ${s.site}. Access given: ${s.given}.` + (s.waiting ? ` Waiting: ${s.waiting}.` : '') + (s.failed ? ` Failed: ${s.failed}. See Enquiries → Purchased.` : '');
      $('[data-lms-test]').hidden = !s.enabled;
      box.hidden = false;
    } catch (err) { toast('Could not load the LMS connection: ' + err.message, true); }
  };
  $('[data-lms-test]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try { const r = await Store.lms.test(); toast(r.message, !r.ok); } catch (err) { toast(err.message, true); }
  }));

  const LINK_STATE = {
    pending: ['⏳ Waiting for approval', 'chip--wait'], active: ['✓ Approved', 'chip--ok'], rejected: ['Rejected', 'chip--bad'],
    revoked: ['Disconnected', 'chip--bad'], expired: ['Expired', 'chip--bad'], failed: ['Connection lost', 'chip--bad']
  };
  const destCard = (d) => {
    const link = d.link;
    const closed = link && link.status !== 'active' && link.status !== 'pending';
    const health = link && link.status === 'pending'
      ? el('span', { class: 'dest__health', text: `Waiting for the admin of ${link.receiver_name || 'the other app'} to approve. New enquiries are kept and sent after that` + (d.held ? ` (${d.held} waiting).` : '.') + (link.message ? ' ' + link.message : '') })
      : closed ? el('span', { class: 'dest__health bad', text: link.message || 'This connection is closed.' })
      : d.consecutive_failures
      ? el('span', { class: 'dest__health bad', text: `⚠ Last ${d.consecutive_failures} send${d.consecutive_failures > 1 ? 's' : ''} failed: ${d.last_error}` })
      : d.last_success_at
        ? el('span', { class: 'dest__health ok', text: '✓ Working — last delivered ' + ago(d.last_success_at) })
        : el('span', { class: 'dest__health', text: 'Nothing sent yet. Use "Send test" to check the connection.' });
    const toggle = el('input', { type: 'checkbox', 'aria-label': 'Turn ' + d.name + ' on or off' });
    toggle.checked = d.enabled;
    if (link && link.status !== 'active') toggle.disabled = true;
    toggle.addEventListener('change', async () => {
      try {
        await Int.update(d.id, { enabled: toggle.checked });
        toast(d.name + (toggle.checked ? ' turned on' : ' turned off'));
        loadIntegrations();
      } catch (err) { toggle.checked = !toggle.checked; toast(err.message, true); }
    });
    const btn = (text, fn, cls = 'btn btn--sm') => {
      const b = el('button', { class: cls, type: 'button', text });
      b.addEventListener('click', () => busy(b, fn));
      return b;
    };
    const queue = [d.pending && `${d.pending} waiting`, d.failed && `${d.failed} failed`].filter(Boolean).join(' · ');
    const [stateText, stateCls] = link ? LINK_STATE[link.status] || [link.status, ''] : [];
    const del = btn(closed ? 'Remove' : 'Delete', async () => {
      const q = link && !closed ? `Disconnect from ${d.name}? It is told that the connection is closed, and nothing more is sent.` : `Delete "${d.name}"? Nothing more will be sent to it.`;
      if (!confirm(q)) return;
      try { await Int.remove(d.id); toast(link ? 'Connection removed' : 'Destination deleted'); loadIntegrations(); } catch (err) { toast(err.message, true); }
    }, 'btn btn--danger btn--sm');
    const actions = link && link.status === 'pending'
      ? [btn('Check now', async () => {
          try {
            const r = await Int.check(d.id);
            const st = r.destination.link.status;
            toast(st === 'active' ? 'Approved — sending is on' : st === 'pending' ? 'Still waiting for approval' : r.destination.link.message || 'Connection closed', st !== 'active' && st !== 'pending');
          } catch (err) { toast(err.message, true); }
          loadIntegrations();
        }, 'btn btn--yellow btn--sm'), del]
      : closed ? [del]
      : null;
    return el('article', { class: 'dest' + (d.enabled ? '' : ' is-off') }, [
      el('div', { class: 'dest__head' }, [
        el('span', { class: 'dest__name', text: d.name }),
        el('label', { class: 'switch' }, [toggle, el('span', { text: d.enabled ? 'On' : 'Off' })])
      ]),
      link ? el('div', { class: 'dest__state' }, [
        el('span', { class: 'chip ' + stateCls, text: stateText }),
        el('span', { class: 'result__why', text: link.status === 'active' && link.approved_at ? 'Connected app · approved ' + ago(link.approved_at) : 'Connected app · requested ' + ago(link.requested_at) })
      ]) : null,
      el('span', { class: 'dest__url', text: d.url }),
      el('div', { class: 'chips' }, d.events.map((e) => el('span', { class: 'chip', text: EVENT_LABEL[e] || e, title: e }))),
      health,
      queue ? el('span', { class: 'dest__health', text: queue }) : null,
      link ? null : el('span', { class: 'dest__health', text: 'Signing secret: ' + d.secret_hint }),
      el('div', { class: 'dest__actions' }, actions || [
        btn('Send test', async () => {
          const { delivery } = await Int.test(d.id).catch((err) => { toast(err.message, true); return {}; });
          if (delivery) toast(delivery.status === 'delivered' ? `Test delivered (HTTP ${delivery.last_status})` : 'Test failed: ' + delivery.last_error, delivery.status !== 'delivered');
          loadIntegrations();
        }, 'btn btn--yellow btn--sm'),
        btn('Edit', () => openDest(d)),
        link ? null : btn('New secret', async () => {
          if (!confirm(`Make a new signing secret for ${d.name}? The old one stops working immediately, so update the receiving side too.`)) return;
          try { const r = await Int.update(d.id, { rotate_secret: true }); showSecret(r.secret); loadIntegrations(); } catch (err) { toast(err.message, true); }
        }),
        del
      ])
    ]);
  };

  const deliveryRow = (x) => {
    // Each cell has ONE child element so the phone layout (label | value grid) stays aligned
    const result = el('td', {}, [el('div', {}, [
      el('span', { class: 'result result--' + x.status, text: RESULT_LABEL[x.status] || x.status }),
      x.status !== 'delivered' && x.last_error ? el('span', { class: 'result__why', text: x.last_error }) : null,
      x.status === 'delivered' ? el('span', { class: 'result__why', text: `HTTP ${x.last_status} · ${x.duration_ms} ms` }) : null
    ])]);
    const actions = el('td', { class: 'nowrap' });
    const view = el('button', { class: 'btn btn--sm', type: 'button', text: 'Details' });
    view.addEventListener('click', () => busy(view, () => openDelivery(x)));
    actions.append(view);
    if (x.status === 'failed' || x.status === 'pending') {
      const retry = el('button', { class: 'btn btn--yellow btn--sm', type: 'button', text: 'Retry' });
      retry.style.marginLeft = '6px';
      retry.addEventListener('click', () => busy(retry, async () => {
        try {
          const r = await Int.retry(x.id);
          toast(r.delivered ? 'Delivered' : 'Still failing — see the error', !r.delivered);
        } catch (err) { toast(err.message, true); }
        loadIntegrations();
      }));
      actions.append(retry);
    }
    const tr = el('tr', {}, [
      el('td', { class: 'nowrap', text: fmtDate(x.created_at) }),
      el('td', {}, [el('div', {}, [el('span', { text: EVENT_LABEL[x.event_type] || x.event_type }), el('span', { class: 'result__why mono', text: x.event_type })])]),
      el('td', { text: x.destination }),
      result,
      el('td', { text: `${x.attempts} of ${x.max_attempts}` }),
      el('td', { class: 'nowrap', text: x.next_at ? until(x.next_at) : '—' }),
      actions
    ]);
    ['Time', 'Event', 'Destination', 'Result', 'Attempts', 'Next retry', 'Actions'].forEach((label, i) => tr.children[i].setAttribute('data-label', label));
    return tr;
  };

  const renderIntegrations = () => {
    $('[data-dests]').replaceChildren(...intData.destinations.map(destCard));
    $('[data-dests-empty]').hidden = intData.destinations.length > 0;
    $('[data-deliveries]').replaceChildren(...intData.deliveries.map(deliveryRow));
    $('[data-deliveries-empty]').hidden = intData.deliveries.length > 0;
  };

  /* Add / edit destination */
  const destDialog = $('[data-dest-dialog]');
  const destForm = $('[data-dest-form]');
  const openDest = (d) => {
    editing = d || null;
    const linked = !!(d && d.link);
    $('[data-dest-title]').textContent = d ? 'Edit ' + d.name : 'Send data to an app';
    $('[data-dest-intro]').hidden = !!d;
    $('[data-dest-help]').hidden = !!d;
    $('[data-dest-code-field]').hidden = !!d;
    $('[data-dest-name-hint]').hidden = !!d;
    $('[data-dest-msg]').textContent = '';
    destForm.elements.name.value = d ? d.name : '';
    destForm.elements.url.value = d ? d.url : '';
    destForm.elements.url.disabled = linked;
    destForm.elements.code.value = '';
    destForm.elements.enabled.checked = d ? d.enabled : true;
    destForm.elements.enabled.disabled = linked && d.link.status !== 'active';
    syncDestCode();
    const chosen = d ? d.events : ['lead.created', 'student.enrolled'];
    $('[data-dest-events]').replaceChildren(...Object.entries(intData.events).map(([key, desc]) => {
      const box = el('input', { type: 'checkbox', name: 'events', value: key });
      box.checked = chosen.includes(key);
      box.disabled = linked;   // the other app approved exactly these
      return el('label', { class: 'check' }, [box, el('span', {}, [document.createTextNode(EVENT_LABEL[key] || key), el('small', { text: desc + ' — ' + key })])]);
    }));
    destDialog.showModal();
    (d ? destForm.elements.name : destForm.elements.url).focus();
  };
  // With a code the other app's admin approves first: "Turned on" doesn't apply yet
  const syncDestCode = () => {
    const hasCode = !!destForm.elements.code.value.trim();
    $('[data-dest-enabled]').hidden = hasCode;
    $('[data-dest-save]').textContent = editing ? 'Save' : hasCode ? 'Send connection request' : 'Save';
  };
  destForm.elements.code.addEventListener('input', syncDestCode);
  $('[data-int-add]').addEventListener('click', async () => {
    if (!Object.keys(intData.events).length) await loadIntegrations();
    openDest(null);
  });
  destForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = destForm.elements;
    const code = editing ? '' : f.code.value.trim();
    const body = {
      name: f.name.value.trim(),
      url: f.url.value.trim(),
      events: $$('input[name="events"]:checked', destForm).map((b) => b.value),
      enabled: f.enabled.checked
    };
    const msg = $('[data-dest-msg]');
    if (!body.url) { msg.textContent = 'Paste the webhook URL.'; return; }
    if (!body.name && !code) { msg.textContent = 'Give it a name, e.g. "Zapier – new leads".'; return; }
    if (!body.events.length) { msg.textContent = 'Choose at least one thing to send.'; return; }
    await busy($('[data-dest-save]'), async () => {
      try {
        if (editing) {
          const patch = editing.link ? { name: body.name, enabled: body.enabled } : body;
          if (editing.link && editing.link.status !== 'active') delete patch.enabled;
          await Int.update(editing.id, patch);
          destDialog.close();
          toast('Saved');
        } else if (code) {
          const r = await Int.create({ ...body, code });
          destDialog.close();
          const l = r.destination.link;
          toast(l.status === 'active' ? `Connected to ${r.destination.name}` : `Request sent. Waiting for the admin of ${l.receiver_name || r.destination.name} to approve.`);
        } else {
          const r = await Int.create(body);
          destDialog.close();
          showSecret(r.secret);
        }
        loadIntegrations();
      } catch (err) { msg.textContent = err.message; }
    });
  });

  /* One-time secret */
  const secretDialog = $('[data-secret-dialog]');
  const secretText = $('[data-secret-text]');
  const secretTextDefault = [...secretText.childNodes].map((n) => n.cloneNode(true));
  // Webhook signing secret by default; an API key passes its own title and text
  const showSecret = (secret, { title = 'Copy the signing secret', text = null } = {}) => {
    $('[data-secret-title]').textContent = title;
    secretText.replaceChildren(...(text || secretTextDefault.map((n) => n.cloneNode(true))));
    $('[data-secret-value]').textContent = secret;
    $('[data-secret-copy]').textContent = 'Copy';
    secretDialog.showModal();
  };
  $('[data-secret-copy]').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('[data-secret-value]').textContent); $('[data-secret-copy]').textContent = 'Copied ✓'; }
    catch (err) { toast('Select the secret and copy it manually', true); }
  });
  $('[data-secret-done]').addEventListener('click', () => { $('[data-secret-value]').textContent = ''; secretDialog.close(); });
  secretDialog.addEventListener('close', () => { $('[data-secret-value]').textContent = ''; });

  /* Delivery details */
  const openDelivery = async (x) => {
    let payload;
    try { payload = await Int.payload(x.event_id); } catch (err) { payload = { error: err.message }; }
    $('[data-payload-title]').textContent = (EVENT_LABEL[x.event_type] || x.event_type) + ' → ' + x.destination;
    const rows = [
      ['Result', RESULT_LABEL[x.status] || x.status],
      ['Event', x.event_type],
      ['Event ID', x.event_id + ' (sent as the webhook-id header; use it to ignore duplicates)'],
      ['Attempts', `${x.attempts} of ${x.max_attempts}`],
      ['Last try', x.last_attempt_at ? fmtDate(x.last_attempt_at) : '—'],
      ['HTTP status', x.last_status ? String(x.last_status) : '—'],
      ['Error', x.last_error],
      ['Next retry', x.next_at ? fmtDate(x.next_at) : ''],
      ['Their reply', x.response_snippet]
    ];
    $('[data-payload-details]').replaceChildren(...rows.filter(([, v]) => v).flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]));
    $('[data-payload-body]').textContent = JSON.stringify(payload, null, 2);
    $('[data-payload-dialog]').showModal();
  };

  $('[data-int-refresh]').addEventListener('click', (e) => busy(e.currentTarget, async () => { await loadIntegrations(); toast('Refreshed'); }));
  $('[data-int-run]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try { const r = await Int.run(); toast(r.processed ? `Sent ${r.processed}: ${r.delivered} delivered, ${r.retrying + r.failed} not yet` : 'Nothing is waiting'); } catch (err) { toast(err.message, true); }
    loadIntegrations();
  }));
  $('[data-int-retry-all]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try { const r = await Int.retry(); toast(r.queued ? `Retried ${r.queued}: ${r.delivered} delivered` : 'No failed deliveries'); } catch (err) { toast(err.message, true); }
    loadIntegrations();
  }));

  /* ---------- API keys: other software updating enquiries (api/inbound.js) ---------- */
  const Keys = Store.apiKeys;
  let keyData = { keys: [], log: [], destinations: [] };
  const IN_RESULT = {
    applied: ['Applied', 'delivered'], no_change: ['No change needed', 'pending'], stale: ['Skipped: older than the last change', 'pending'],
    processing: ['Processing…', 'pending'], unauthorized: ['Wrong or missing key', 'failed'], lead_not_found: ['Enquiry not found', 'failed']
  };
  const loadKeys = async () => {
    try { keyData = await Keys.list(); renderKeys(); }
    catch (err) { toast('Could not load API keys: ' + err.message, true); }
  };
  // On each app that can mark people Enrolled: does it open the LMS accounts itself? (api/_lib/lead-update.js)
  const opensLmsBox = (x, name, api, reload) => {
    const box = el('input', { type: 'checkbox' });
    box.checked = x.opens_lms;
    box.addEventListener('change', async () => {
      box.disabled = true;
      try { await api.update(x.id, { opens_lms: box.checked }); toast(box.checked ? `Saved: ${name} opens the LMS accounts` : 'Saved: this website opens the LMS accounts'); await reload(); }
      catch (err) { box.checked = !box.checked; toast(err.message, true); }
      box.disabled = false;
    });
    return el('label', { class: 'check dest__lms' }, [box, el('span', {}, [
      el('strong', { text: 'This app opens LMS accounts for the enquiries it marks Enrolled' }),
      el('small', { text: 'When on, this website does not open the course for them, and their welcome email tells them to wait for the email from Any Items.' })
    ])]);
  };
  const keyCard = (k) => {
    const toggle = el('input', { type: 'checkbox', 'aria-label': 'Turn the key ' + k.name + ' on or off' });
    toggle.checked = k.enabled;
    toggle.addEventListener('change', async () => {
      try { await Keys.update(k.id, { enabled: toggle.checked }); toast(k.name + (toggle.checked ? ' key turned on' : ' key turned off — its requests are refused')); loadKeys(); }
      catch (err) { toggle.checked = !toggle.checked; toast(err.message, true); }
    });
    const del = el('button', { class: 'btn btn--danger btn--sm', type: 'button', text: 'Delete' });
    del.addEventListener('click', () => busy(del, async () => {
      if (!confirm(`Delete the API key "${k.name}"? Anything still using it is refused from now on.`)) return;
      try { await Keys.remove(k.id); toast('API key deleted'); loadKeys(); } catch (err) { toast(err.message, true); }
    }));
    return el('article', { class: 'dest' + (k.enabled ? '' : ' is-off') }, [
      el('div', { class: 'dest__head' }, [
        el('span', { class: 'dest__name', text: k.name }),
        el('label', { class: 'switch' }, [toggle, el('span', { text: k.enabled ? 'On' : 'Off' })])
      ]),
      el('span', { class: 'dest__url', text: k.hint }),
      el('div', { class: 'chips' }, [el('span', { class: 'chip', text: 'Change status & add notes', title: (k.scopes || []).join(', ') })]),
      el('span', { class: 'dest__health' + (k.last_used_at ? ' ok' : ''), text: k.last_used_at ? `✓ Last used ${ago(k.last_used_at)} · ${k.use_count} request${k.use_count === 1 ? '' : 's'}` : 'Not used yet' }),
      k.destination ? el('span', { class: 'dest__health', text: 'Its changes are not sent back to: ' + k.destination }) : null,
      opensLmsBox(k, k.name, Keys, loadKeys),
      el('span', { class: 'dest__health', text: `Created ${fmtDate(k.created_at)}${k.created_by ? ' by ' + k.created_by : ''}` }),
      el('div', { class: 'dest__actions' }, [del])
    ]);
  };
  const inLogRow = (x) => {
    const [label, tone] = IN_RESULT[x.result] || (x.http_status >= 400 ? ['Refused', 'failed'] : [x.result || '—', 'pending']);
    const asked = [x.status && 'Status → ' + (STATUS_LABEL[x.status] || x.status), x.note && 'Note: ' + x.note].filter(Boolean).join(' · ');
    const tr = el('tr', {}, [
      el('td', { class: 'nowrap', text: fmtDate(x.at) }),
      el('td', { text: x.key || '(no valid key)' }),
      el('td', {}, [el('div', {}, [el('span', { text: x.lead_name || '—' }), x.matched_by ? el('span', { class: 'result__why', text: 'found by ' + x.matched_by.replace('_', ' ') }) : null])]),
      el('td', { text: asked || '—' }),
      el('td', {}, [el('div', {}, [
        el('span', { class: 'result result--' + tone, text: label }),
        x.error && !IN_RESULT[x.result] ? el('span', { class: 'result__why', text: x.error }) : null,
        el('span', { class: 'result__why', text: `HTTP ${x.http_status}${x.ms != null ? ' · ' + x.ms + ' ms' : ''}` })
      ])])
    ]);
    ['Time', 'From', 'Enquiry', 'Asked for', 'Result'].forEach((l, i) => tr.children[i].setAttribute('data-label', l));
    return tr;
  };
  const renderKeys = () => {
    $('[data-keys]').replaceChildren(...keyData.keys.map(keyCard));
    $('[data-keys-empty]').hidden = keyData.keys.length > 0;
    $('[data-inlog]').replaceChildren(...keyData.log.map(inLogRow));
    $('[data-inlog-empty]').hidden = keyData.log.length > 0;
  };
  const keyDialog = $('[data-key-dialog]');
  const keyForm = $('[data-key-form]');
  $('[data-key-add]').addEventListener('click', async () => {
    await loadKeys();
    keyForm.reset();
    $('[data-key-msg]').textContent = '';
    $('[data-key-dest]').replaceChildren(el('option', { value: '', text: '— none —' }), ...keyData.destinations.map((x) => el('option', { value: x.id, text: x.name })));
    keyDialog.showModal();
    keyForm.elements.name.focus();
  });
  keyForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = keyForm.elements.name.value.trim();
    const msg = $('[data-key-msg]');
    if (!name) { msg.textContent = 'Give the key a name, e.g. "Sales CRM".'; return; }
    busy($('[data-key-save]'), async () => {
      try {
        const r = await Keys.create({ name, destination_id: keyForm.elements.destination_id.value });
        keyDialog.close();
        showSecret(r.key, {
          title: 'Copy the API key for ' + r.api_key.name,
          text: [
            document.createTextNode('Give this key to the developer of ' + r.api_key.name + '. Their server sends it with every request as '),
            el('code', { text: 'Authorization: Bearer aia_…' }),
            document.createTextNode('. Keep it on the server, never in a web page or app. '),
            el('strong', { text: 'It is shown only once.' }),
            document.createTextNode(' If it is lost or leaked, delete the key and make a new one.')
          ]
        });
        loadKeys();
      } catch (err) { msg.textContent = err.message; }
    });
  });
  $('[data-inlog-refresh]').addEventListener('click', (e) => busy(e.currentTarget, async () => { await loadKeys(); toast('Refreshed'); }));

  /* ---------- Receive data from an app: AIA Link connections (api/links.js, docs/AIA-LINK.md) ---------- */
  const Links = Store.links;
  let linkData = { links: [], accepts: {}, destinations: [] };
  const ACCEPT_LABEL = { 'lead.update': 'Change status & add notes', 'test.ping': 'Test' };
  const LINK_LABEL = {
    invited: ['Code not used yet', 'chip--wait'], pending: ['Waiting for you', 'chip--wait'], active: ['✓ Connected', 'chip--ok'],
    rejected: ['Rejected', 'chip--bad'], revoked: ['Disconnected', 'chip--bad'], cancelled: ['Removed by the other app', 'chip--bad'], expired: ['Expired', 'chip--bad']
  };
  const loadLinks = async () => {
    try { linkData = await Links.list(); renderLinks(); }
    catch (err) { toast('Could not load connections: ' + err.message, true); }
  };
  const linkBtn = (text, fn, cls = 'btn btn--sm') => {
    const b = el('button', { class: cls, type: 'button', text });
    b.addEventListener('click', () => busy(b, fn));
    return b;
  };
  const act = async (l, action, done) => {
    try { await Links.act(l.id, action); toast(done); } catch (err) { toast(err.message, true); }
    loadLinks(); loadKeys();
  };
  const siteHost = (site) => { try { return new URL(site).host; } catch (e) { return site || ''; } };
  const eventChips = (events) => el('div', { class: 'chips' }, events.map((e) => el('span', { class: 'chip', text: ACCEPT_LABEL[e] || e, title: e })));

  // A pending request: who is asking, what they will send, Approve / Reject
  const requestCard = (l) => el('article', { class: 'dest dest--request' }, [
    el('div', { class: 'dest__head' }, [el('span', { class: 'dest__name', text: l.sender.name }), el('span', { class: 'chip chip--wait', text: 'Wants to connect' })]),
    el('p', { class: 'dest__ask' }, [
      document.createTextNode('From '), el('strong', { text: siteHost(l.sender.site) || 'an app with no website given' }),
      document.createTextNode(`, using the code you made for "${l.name}" ${ago(l.created_at)}. It wants to send:`)
    ]),
    eventChips(l.events),
    el('span', { class: 'dest__health', text: 'Approve only if you gave this code to this app yourself. Its changes then work like yours: on Enrolled, the LMS and the welcome email follow. If it opens the LMS accounts itself, turn that on afterwards on its card.' }),
    el('div', { class: 'dest__actions' }, [
      linkBtn('Approve', () => act(l, 'approve', `${l.sender.name} connected`), 'btn btn--yellow btn--sm'),
      linkBtn('Reject', async () => { if (confirm(`Reject ${l.sender.name}? Nothing it sends will be accepted.`)) await act(l, 'reject', 'Rejected'); }, 'btn btn--danger btn--sm')
    ])
  ]);

  const linkCard = (l) => {
    const [label, cls] = LINK_LABEL[l.status] || [l.status, ''];
    const title = l.sender ? `${l.sender.name}` : l.name;
    const lines = [];
    if (l.status === 'invited') {
      lines.push(el('span', { class: 'dest__health' + (l.code_expired || l.locked ? ' bad' : ''), text:
        l.locked ? 'Too many wrong codes were tried. Make a new code.'
        : l.code_expired ? 'The code expired (24 hours). Make a new one.'
        : 'Paste the URL and the code into the other app. The code works until ' + fmtDate(l.code_expires_at) + '.' }));
    }
    if (l.sender && l.sender.site) lines.push(el('span', { class: 'dest__health', text: 'Website: ' + siteHost(l.sender.site) }));
    if (l.status === 'active') {
      lines.push(el('span', { class: 'dest__health' + (l.last_event_at ? ' ok' : ''), text: l.last_event_at ? `✓ Last received ${ago(l.last_event_at)} · ${l.event_count} message${l.event_count === 1 ? '' : 's'}` : 'Approved. Nothing received yet.' }));
      if (l.reply_destination) lines.push(el('span', { class: 'dest__health', text: 'Its changes are not sent back to: ' + l.reply_destination }));
      if (l.events.includes('lead.update')) lines.push(opensLmsBox(l, title, Links, loadLinks));
    }
    if (l.decided_at && l.status !== 'active') lines.push(el('span', { class: 'dest__health', text: `${label} ${ago(l.decided_at)}${l.decided_by ? ' by ' + l.decided_by : ''}` }));
    const actions = [];
    if (l.status === 'invited') {
      actions.push(linkBtn('New code', async () => {
        try { const r = await Links.act(l.id, 'new-code'); showInvite(l.name, r.url, r.code); } catch (err) { toast(err.message, true); }
        loadLinks();
      }, 'btn btn--yellow btn--sm'));
    }
    if (l.status === 'active') {
      actions.push(linkBtn('Disconnect', async () => {
        if (confirm(`Disconnect ${title}? Anything it sends from now on is refused, and it is told to stop.`)) await act(l, 'disconnect', 'Disconnected');
      }, 'btn btn--danger btn--sm'));
    } else {
      actions.push(linkBtn('Delete', async () => {
        if (!confirm(`Delete "${title}"?`)) return;
        try { await Links.remove(l.id); toast('Deleted'); } catch (err) { toast(err.message, true); }
        loadLinks();
      }, 'btn btn--danger btn--sm'));
    }
    return el('article', { class: 'dest' + (l.status === 'active' || l.status === 'invited' ? '' : ' is-off') }, [
      el('div', { class: 'dest__head' }, [el('span', { class: 'dest__name', text: title }), el('span', { class: 'chip ' + cls, text: label })]),
      l.sender && l.sender.name !== l.name ? el('span', { class: 'result__why', text: 'Your name for it: ' + l.name }) : null,
      el('div', { class: 'secret secret--sm' }, [el('code', { class: 'dest__url', text: l.url }), (() => { const c = el('button', { class: 'btn btn--sm', type: 'button', text: 'Copy URL' }); c.addEventListener('click', () => copyText(l.url, c)); return c; })()]),
      l.events.length ? eventChips(l.events) : null,
      ...lines,
      el('div', { class: 'dest__actions' }, actions)
    ]);
  };

  const renderLinks = () => {
    const pending = linkData.links.filter((l) => l.status === 'pending');
    const rest = linkData.links.filter((l) => l.status !== 'pending');
    $('[data-requests]').replaceChildren(...pending.map(requestCard));
    $('[data-requests-wrap]').hidden = !pending.length;
    $('[data-links]').replaceChildren(...rest.map(linkCard));
    $('[data-links-empty]').hidden = rest.length > 0;
  };

  const copyText = async (text, btnEl) => {
    try { await navigator.clipboard.writeText(text); if (btnEl) { const t = btnEl.textContent; btnEl.textContent = 'Copied ✓'; setTimeout(() => { btnEl.textContent = t; }, 1500); } }
    catch (err) { toast('Select the text and copy it manually', true); }
  };
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-copy]');
    if (b) { const src = $(b.dataset.copy); if (src) copyText(src.textContent, b); }
  });

  const inviteDialog = $('[data-invite-dialog]');
  const showInvite = (name, url, code) => {
    $('[data-invite-name]').textContent = name;
    $('[data-invite-url]').textContent = url;
    $('[data-invite-code]').textContent = code;
    inviteDialog.showModal();
  };
  $('[data-invite-done]').addEventListener('click', () => inviteDialog.close());
  inviteDialog.addEventListener('close', () => { $('[data-invite-code]').textContent = ''; });

  const linkDialog = $('[data-link-dialog]');
  const linkForm = $('[data-link-form]');
  $('[data-link-add]').addEventListener('click', async () => {
    linkForm.reset();
    $('[data-link-msg]').textContent = '';
    if (!Object.keys(linkData.accepts).length) await loadLinks();
    $('[data-link-accepts]').textContent = 'This website can receive: ' + Object.values(linkData.accepts).join('; ') + '.';
    linkDialog.showModal();
    linkForm.elements.name.focus();
  });
  linkForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = linkForm.elements.name.value.trim();
    const msg = $('[data-link-msg]');
    if (!name) { msg.textContent = 'Name the app, e.g. "Sales CRM".'; return; }
    busy($('[data-link-save]'), async () => {
      try {
        const r = await Links.create({ name });
        linkDialog.close();
        showInvite(name, r.url, r.code);
        loadLinks();
      } catch (err) { msg.textContent = err.message; }
    });
  });

  // While the Integrations page is open and a connection waits for a decision, refresh every 20 s
  setInterval(() => {
    if ($('#panel-integrations').hidden || document.hidden || !isAdmin()) return;
    if (intData.destinations.some((x) => x.link && x.link.status === 'pending')) loadIntegrations();
    if (linkData.links.some((l) => l.status === 'invited' || l.status === 'pending')) loadLinks();
  }, 20000);

  /* ---------- Email notifications (SMTP) ---------- */
  const smtpForm = $('[data-smtp]');
  const smtpMsg = $('[data-smtp-msg]');
  let smtpEventsBuilt = false;
  const setSmtpMsg = (text, kind) => { smtpMsg.textContent = text; smtpMsg.className = 'msg' + (kind ? ' msg--' + kind : ''); };
  const PORT_FOR = { ssl: 465, starttls: 587 };
  // Tests work with emails switched off; say so, or the admin thinks real enquiries are emailed too
  const offNote = (r) => (r.enabled === false ? ' Note: "Send emails" is OFF, so real enquiries get no email until you turn it on and Save.' : '');

  const smtpStatus = (s) => {
    const st = $('[data-smtp-status]');
    st.className = 'smtp__status';
    if (!s.enabled) {
      st.classList.add('bad');
      st.textContent = s.host ? '⚠ Emails are OFF: enquiries get no email. Turn on "Send emails" (top right) and press Save.' : 'Email notifications are not set up yet.';
      return;
    }
    const lastOk = s.last_sent_at && (!s.last_error_at || new Date(s.last_sent_at) > new Date(s.last_error_at));
    if (s.last_error && !lastOk) { st.classList.add('bad'); st.textContent = '⚠ Last email failed ' + ago(s.last_error_at) + ': ' + s.last_error; }
    else if (s.last_sent_at) { st.classList.add('ok'); st.textContent = '✓ On — last email sent ' + ago(s.last_sent_at); }
    else { st.classList.add('ok'); st.textContent = '✓ On — nothing sent yet. Use "Send test email" to check.'; }
  };

  const boxes = (keys, prefix) => Object.entries(keys).map(([k, label]) =>
    el('label', { class: 'check' }, [el('input', { type: 'checkbox', name: prefix + k }), el('span', { text: label })]));
  const fillSmtp = (s, notifyKeys, studentKeys) => {
    const f = smtpForm.elements;
    if (notifyKeys && !smtpEventsBuilt) {
      smtpEventsBuilt = true;
      $('[data-smtp-events]').replaceChildren(...boxes(notifyKeys, 'notify_'));
      $('[data-smtp-student]').replaceChildren(...boxes(studentKeys || {}, 'student_'));
    }
    f.reply_time.value = s.reply_time || '';
    for (const [k, v] of Object.entries(s.student || {})) { const b = f['student_' + k]; if (b) b.checked = v; }
    f.enabled.checked = s.enabled;
    f.host.value = s.host; f.port.value = s.port; f.security.value = s.security;
    f.user.value = s.user; f.password.value = '';
    f.password.placeholder = s.has_password ? '•••••••• saved — leave blank to keep' : 'Mailbox password or app password';
    $('[data-smtp-pw-note]').textContent = s.has_password ? '(saved)' : '';
    f.from_name.value = s.from_name; f.from_email.value = s.from_email;
    f.notify_to.value = s.notify_to.join(', ');
    for (const [k, v] of Object.entries(s.notify)) { const b = f['notify_' + k]; if (b) b.checked = v; }
    smtpStatus(s);
  };

  const readSmtp = () => {
    const f = smtpForm.elements;
    const notify = {};
    $$('[data-smtp-events] input').forEach((b) => { notify[b.name.replace(/^notify_/, '')] = b.checked; });
    const student = {};
    $$('[data-smtp-student] input').forEach((b) => { student[b.name.replace(/^student_/, '')] = b.checked; });
    return {
      enabled: f.enabled.checked, host: f.host.value.trim(), port: Number(f.port.value), security: f.security.value,
      user: f.user.value.trim(), password: f.password.value, from_name: f.from_name.value.trim(),
      from_email: f.from_email.value.trim(), notify_to: f.notify_to.value, notify, student,
      reply_time: f.reply_time.value.trim()
    };
  };

  const loadSmtp = async () => {
    try {
      const r = await Store.email.get();
      fillSmtp(r.smtp, r.notify_keys, r.student_keys);
    } catch (err) { setSmtpMsg('Could not load email settings: ' + err.message, 'error'); }
  };

  // Picking a security type suggests its usual port (only while the port is still a standard one)
  smtpForm.elements.security.addEventListener('change', (e) => {
    const port = smtpForm.elements.port;
    if (PORT_FOR[e.target.value] && ['465', '587', '25', ''].includes(port.value)) port.value = PORT_FOR[e.target.value];
  });

  smtpForm.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(smtpForm.querySelector('[type=submit]'), async () => {
      setSmtpMsg('Saving…');
      try {
        const r = await Store.email.save(readSmtp());
        fillSmtp(r.smtp);
        if (r.smtp.enabled) setSmtpMsg('✓ Saved. Emails are ON: every enquiry now gets them. See "View mail logs".', 'ok');
        else setSmtpMsg('Saved, but emails are OFF: no enquiry gets an email. Turn on "Send emails" (top right) and save again.', 'error');
      } catch (err) { setSmtpMsg(err.message, 'error'); }
    });
  });

  $('[data-smtp-test]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
    setSmtpMsg('Connecting to the mail server…');
    try {
      const r = await Store.email.test(readSmtp());
      setSmtpMsg('✓ Test email sent to ' + r.to + ' (' + (r.ms / 1000).toFixed(1) + ' s). Check the inbox, and the spam folder.' + offNote(r), 'ok');
    } catch (err) { setSmtpMsg(err.message, 'error'); }
    refreshOpenLogs();
  }));

  // Samples of the student's emails, sent to you (the first notification address, or your login email)
  $$('[data-smtp-sample]').forEach((b) => b.addEventListener('click', () => busy(b, async () => {
    const what = b.dataset.smtpSample === 'welcome' ? 'welcome' : 'thank-you';
    setSmtpMsg('Sending a sample ' + what + ' email…');
    try {
      const r = await Store.email.test({ ...readSmtp(), kind: b.dataset.smtpSample });
      const who = r.sample_from === 'latest' ? 'your latest enquiry (' + r.sample_name + ')' : 'a made-up student (there are no enquiries yet)';
      setSmtpMsg('✓ Sample ' + what + ' email sent to ' + r.to + ', filled in with ' + who + '. Only you got it.' + offNote(r), 'ok');
    } catch (err) { setSmtpMsg(err.message, 'error'); }
    refreshOpenLogs();
  })));

  /* ---------- Mail logs (under the email settings) ---------- */
  const mlBox = $('[data-maillog]');
  const mlToggle = $('[data-maillog-toggle]');
  const mlRows = $('[data-maillog-rows]');
  const mlEmpty = $('[data-maillog-empty]');
  const mlMore = $('[data-maillog-more]');
  let mlFilter = '', mlLast = null, mlLoading = false;
  const STATUS_TEXT = { sent: 'Sent', failed: 'Failed', skipped: 'Skipped' };

  const mlRow = (l) => {
    // One wrapper per cell: on phones each cell is a two-column grid (label | value)
    const result = el('td', { 'data-label': 'Result' }, [el('div', {}, [
      el('span', { class: 'mstat mstat--' + l.status, text: STATUS_TEXT[l.status] || l.status }),
      l.status === 'sent' && l.ms != null ? el('span', { class: 'maillog__ms', text: (l.ms / 1000).toFixed(1) + ' s' }) : null,
      l.error || l.reason ? el('div', { class: 'maillog__why', text: l.error || l.reason }) : null
    ])]);
    const to = l.to.length > 2 ? l.to.slice(0, 2).join(', ') + ' +' + (l.to.length - 2) : l.to.join(', ');
    return el('tr', { class: 'maillog__row maillog__row--' + l.status }, [
      el('td', { 'data-label': 'Time' }, [el('span', { class: 'maillog__time', text: fmtDate(l.at), title: l.at })]),
      el('td', { 'data-label': 'Email' }, [el('div', {}, [el('span', { class: 'maillog__kind', text: l.kind_label }), l.by ? el('div', { class: 'maillog__by', text: 'by ' + l.by }) : null])]),
      el('td', { 'data-label': 'To', class: 'maillog__to', text: to, title: l.to.join(', ') }),
      el('td', { 'data-label': 'Subject', class: 'maillog__subject', text: l.subject }),
      result
    ]);
  };

  const loadMailLogs = async (more = false) => {
    if (mlLoading) return;
    mlLoading = true;
    if (!more) { mlLast = null; mlEmpty.hidden = false; mlEmpty.textContent = 'Loading…'; }
    try {
      const r = await Store.email.logs({ status: mlFilter, before: more ? mlLast : '' });
      const w = r.week || {};
      $('[data-maillog-week]').textContent = `Last 7 days: ${w.sent || 0} sent · ${w.failed || 0} failed · ${w.skipped || 0} skipped`;
      const rows = r.logs.map(mlRow);
      if (more) mlRows.append(...rows); else mlRows.replaceChildren(...rows);
      if (r.logs.length) mlLast = r.logs[r.logs.length - 1].at;
      mlMore.hidden = !r.more;
      const none = !mlRows.children.length;
      mlEmpty.hidden = !none;
      mlEmpty.textContent = none ? (mlFilter ? 'No ' + STATUS_TEXT[mlFilter].toLowerCase() + ' emails.' : 'No emails yet. Send a test email, or wait for the next enquiry.') : '';
    } catch (err) {
      mlEmpty.hidden = false;
      mlEmpty.textContent = 'Could not load the mail logs: ' + err.message;
    } finally { mlLoading = false; }
  };

  mlToggle.addEventListener('click', () => {
    const open = mlBox.hidden;
    mlBox.hidden = !open;
    mlToggle.setAttribute('aria-expanded', String(open));
    mlToggle.textContent = open ? '✕ Hide mail logs' : '☰ View mail logs';
    if (open) { loadMailLogs(); mlBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
  });
  $$('[data-maillog-filter]').forEach((b) => b.addEventListener('click', () => {
    mlFilter = b.dataset.maillogFilter;
    $$('[data-maillog-filter]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    loadMailLogs();
  }));
  $('[data-maillog-refresh]').addEventListener('click', () => loadMailLogs());
  mlMore.addEventListener('click', () => loadMailLogs(true));
  // After a test or sample, refresh an open log so the new entry shows up
  const refreshOpenLogs = () => { if (!mlBox.hidden) loadMailLogs(); };

  /* ---------- Prompt pages, video pages (/<slug>) and the library (videos and images) ---------- */
  const P = Store.prompts, V = Store.videos;
  let promptData = { prompts: [], video_pages: [], file_pages: [], videos: [] };
  const KIND = { video: 'Video', image: 'Image', file: 'File' };
  const ads = () => promptData.videos.filter((v) => v.kind !== 'file');   // what can be shown as an ad
  let editingPrompt = null;
  const origin = location.origin;
  $$('[data-origin]').forEach((n) => { n.textContent = origin; });
  const mb = (bytes) => bytes < 1048576 ? Math.max(1, Math.round(bytes / 1024)) + ' KB' : (bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0) + ' MB';
  const pageUrl = (slug) => origin + '/' + slug;

  /* Small versions for slow phones: made by the server after the upload (api/_lib/video-web.js) */
  const webStatus = (w) => {
    if (w.status === 'ready') return el('span', { class: 'video-card__web is-ready', text: '✓ Fast on slow phones (' + mb(w.low_size) + ' or ' + mb(w.high_size) + ')' });
    if (!promptData.can_convert) return el('span', { class: 'video-card__web is-bad', text: 'Slow on phones: ffmpeg is not installed on the server' });
    if (w.status === 'failed') return el('span', { class: 'video-card__web is-bad', text: 'Could not make the fast versions: visitors get this file', title: w.error || '' });
    return el('span', { class: 'video-card__web', text: '⏳ Making fast versions for slow phones… (a few minutes)' });
  };
  let webTimer = 0;
  // Look again every 15 s until they are ready, but never while a name is being typed or another tab is open
  const refreshWhileConverting = () => {
    if (!promptData.can_convert || !promptData.videos.some((v) => v.web && /waiting|working/.test(v.web.status))) return;
    webTimer = setTimeout(() => {
      if ($('[data-panel="prompts"]').hidden) return;
      if (document.hidden || $('[data-videos]').contains(document.activeElement)) return refreshWhileConverting();
      loadPrompts();
    }, 15000);
  };
  const loadPrompts = async () => {
    clearTimeout(webTimer);
    try { promptData = await P.list(); renderPrompts(); refreshWhileConverting(); }
    catch (err) { toast('Could not load prompt pages: ' + err.message, true); }
  };

  // The parts of a table row that prompt pages and video pages share
  const pageControls = (p, onEdit) => {
    const live = el('input', { type: 'checkbox', 'aria-label': 'Live' });
    live.checked = p.published;
    live.addEventListener('change', async () => {
      try { await P.update(p.id, { published: live.checked }); p.published = live.checked; toast('/' + p.slug + (live.checked ? ' is live' : ' is hidden')); }
      catch (err) { live.checked = !live.checked; toast(err.message, true); }
    });
    const copyLink = el('button', { class: 'btn btn--sm', type: 'button', text: 'Copy link' });
    copyLink.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(pageUrl(p.slug)); toast('Link copied: ' + pageUrl(p.slug)); } catch (e) { toast(pageUrl(p.slug)); }
    });
    const edit = el('button', { class: 'btn btn--sm', type: 'button', text: 'Edit' });
    edit.addEventListener('click', () => onEdit(p));
    const del = el('button', { class: 'btn btn--danger btn--sm', type: 'button', text: 'Delete' });
    del.addEventListener('click', async () => {
      if (!confirm(`Delete the page /${p.slug}? Ads that link to it will show "not found".`)) return;
      try { await P.remove(p.id); toast('Page deleted'); loadPrompts(); } catch (err) { toast(err.message, true); }
    });
    return { live, actions: el('div', { class: 'video-card__actions' }, [copyLink, edit, del]) };
  };

  const renderPrompts = () => {
    const videoName = new Map(promptData.videos.map((v) => [v.id, v.name]));
    const rows = promptData.prompts.map((p) => {
      const { live, actions } = pageControls(p, openPrompt);
      const watchedPct = p.stats.views ? Math.round(100 * p.stats.unlocks / p.stats.views) + '%' : '';
      return el('tr', {}, [
        el('td', { 'data-label': 'Page' }, [el('div', { class: 'prompt-cell' }, [
          el('a', { href: '/' + p.slug, target: '_blank', rel: 'noopener', text: '/' + p.slug }),
          el('small', { text: p.title + (p.prompts.length > 1 ? ' · ' + p.prompts.length + ' prompts' : '') })
        ])]),
        el('td', { 'data-label': 'Ad', text: p.video_id ? (videoName.get(p.video_id) || '(missing)') : 'No ad' }),
        el('td', { 'data-label': 'Skip', class: 'num', text: p.video_id ? p.skip_seconds + ' s' : '—' }),
        el('td', { 'data-label': 'Views', class: 'num', text: String(p.stats.views) }),
        el('td', { 'data-label': 'Watched', class: 'num', text: p.stats.unlocks + (watchedPct ? ' (' + watchedPct + ')' : '') }),
        el('td', { 'data-label': 'Copies', class: 'num', text: String(p.stats.copies) }),
        el('td', { 'data-label': 'Live' }, [live]),
        el('td', { 'data-label': 'Actions' }, [actions])
      ]);
    });
    $('[data-prompts]').replaceChildren(...rows);
    $('[data-prompts-empty]').hidden = rows.length > 0;

    const vrows = promptData.video_pages.map((p) => {
      const { live, actions } = pageControls(p, openVideoPage);
      return el('tr', {}, [
        el('td', { 'data-label': 'Page' }, [el('div', { class: 'prompt-cell' }, [
          el('a', { href: '/' + p.slug, target: '_blank', rel: 'noopener', text: '/' + p.slug }),
          p.title ? el('small', { text: p.title }) : null
        ])]),
        el('td', { 'data-label': 'Video', text: videoName.get(p.main_video_id) || '(missing)' }),
        el('td', { 'data-label': 'Ad', text: p.video_id ? (videoName.get(p.video_id) || '(missing)') : 'No ad' }),
        el('td', { 'data-label': 'Skip', class: 'num', text: p.video_id ? p.skip_seconds + ' s' : '—' }),
        el('td', { 'data-label': 'Views', class: 'num', text: String(p.stats.views) }),
        el('td', { 'data-label': 'Played', class: 'num', text: p.stats.plays + (p.stats.views ? ' (' + Math.round(100 * p.stats.plays / p.stats.views) + '%)' : '') }),
        el('td', { 'data-label': 'Live' }, [live]),
        el('td', { 'data-label': 'Actions' }, [actions])
      ]);
    });
    $('[data-vpages]').replaceChildren(...vrows);
    $('[data-vpages-empty]').hidden = vrows.length > 0;

    const frows = promptData.file_pages.map((p) => {
      const { live, actions } = pageControls(p, openFilePage);
      return el('tr', {}, [
        el('td', { 'data-label': 'Page' }, [el('div', { class: 'prompt-cell' }, [
          el('a', { href: '/' + p.slug, target: '_blank', rel: 'noopener', text: '/' + p.slug }), el('small', { text: p.title })
        ])]),
        el('td', { 'data-label': 'Files', text: p.file_ids.map((id) => videoName.get(id) || '(missing)').join(', ') }),
        el('td', { 'data-label': 'Ad', text: p.video_id ? (videoName.get(p.video_id) || '(missing)') : 'No ad' }),
        el('td', { 'data-label': 'Skip', class: 'num', text: p.video_id ? p.skip_seconds + ' s' : '—' }),
        el('td', { 'data-label': 'Views', class: 'num', text: String(p.stats.views) }),
        el('td', { 'data-label': 'Downloads', class: 'num', text: String(p.stats.downloads) }),
        el('td', { 'data-label': 'Live' }, [live]),
        el('td', { 'data-label': 'Actions' }, [actions])
      ]);
    });
    $('[data-fpages]').replaceChildren(...frows);
    $('[data-fpages-empty]').hidden = frows.length > 0;

    const cards = promptData.videos.map((v) => {
      const del = el('button', { class: 'btn btn--danger btn--sm', type: 'button', text: 'Delete' });
      del.addEventListener('click', async () => {
        if (!confirm(`Delete the ${KIND[v.kind].toLowerCase()} "${v.name}"?`)) return;
        try { await V.remove(v.id); toast(KIND[v.kind] + ' deleted'); loadPrompts(); } catch (err) { toast(err.message, true); }
      });
      const preview = v.kind === 'file' ? el('a', { class: 'video-card__doc', href: v.url, title: 'Download', text: v.ext.toUpperCase() })
        : v.kind === 'image'
        ? el('img', { src: v.url, alt: v.name, loading: 'lazy' })
        : el('video', v.web.files ? { src: v.web.files.high, poster: v.web.files.poster, preload: 'none', controls: '', playsinline: '' } : { src: v.url, preload: 'metadata', controls: '', playsinline: '' });
      // The ad's name (e.g. "Ad 1"): edit in place, saved with Enter or the Save button
      const nameIn = el('input', { type: 'text', maxlength: '60', placeholder: v.kind === 'file' ? 'Name, e.g. GST sheet' : 'Name, e.g. Ad 1', 'aria-label': 'Name' });
      nameIn.value = v.label;
      const saveName = el('button', { class: 'btn btn--sm', type: 'button', text: 'Save' });
      saveName.hidden = true;
      nameIn.addEventListener('input', () => { saveName.hidden = nameIn.value.trim() === v.label; });
      const doRename = () => busy(saveName, async () => {
        try { await V.rename(v.id, nameIn.value.trim()); toast(nameIn.value.trim() ? 'Renamed to "' + nameIn.value.trim() + '"' : 'Name removed: the file name is shown'); loadPrompts(); }
        catch (err) { toast(err.message, true); }
      });
      saveName.addEventListener('click', doRename);
      nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (!saveName.hidden) doRename(); } });
      return el('div', { class: 'video-card' }, [preview, el('div', { class: 'video-card__body' }, [
        el('div', { class: 'video-card__rename' }, [nameIn, saveName]),
        el('span', { class: 'video-card__file' }, [el('span', { class: 'kind-tag kind-tag--' + v.kind, text: KIND[v.kind] }), v.storage === 'r2' ? el('span', { class: 'kind-tag kind-tag--r2', text: '☁ R2', title: 'Stored in Cloudflare R2' }) : null, document.createTextNode('File: ' + v.file_name)].filter(Boolean)),
        el('span', { class: 'video-card__meta', text: mb(v.size) + ' · ' + (v.used_by.length ? 'used on /' + v.used_by.join(', /') : 'not used yet') }),
        v.kind === 'video' ? webStatus(v.web) : null,
        el('div', { class: 'video-card__actions' }, [del])
      ].filter(Boolean))]);
    });
    $('[data-videos]').replaceChildren(...cards);
    $('[data-videos-empty]').hidden = cards.length > 0;
  };

  /* Add / edit dialog */
  const pForm = $('[data-prompt-form]');
  const itemsBox = $('[data-prompt-items]');
  const MAX_ITEMS = 25;
  // One block per prompt: description + prompt text. Shown on the page in this order, numbered 1, 2, 3 …
  const renumberItems = () => {
    const blocks = $$('.prompt-item', itemsBox);
    blocks.forEach((b, i) => {
      b.querySelector('.prompt-item__num').textContent = i + 1;
      b.querySelector('[data-item-label]').textContent = 'Prompt ' + (i + 1);
      b.querySelector('[data-item-remove]').hidden = blocks.length === 1;
    });
    $('[data-prompt-item-add]').hidden = blocks.length >= MAX_ITEMS;
  };
  const addItem = (item = { description: '', prompt: '' }, focus = false) => {
    const desc = el('input', { maxlength: '300', placeholder: 'What this prompt does (optional), e.g. Find unmatched entries' });
    desc.value = item.description || '';
    const text = el('textarea', { rows: '7', maxlength: '20000', placeholder: 'Paste the prompt here. Line breaks are kept.' });
    text.value = item.prompt || '';
    const count = el('small');
    const recount = () => { count.textContent = text.value.length.toLocaleString('en') + ' / 20,000'; };
    text.addEventListener('input', recount);
    recount();
    const remove = el('button', { class: 'btn btn--danger btn--sm', type: 'button', text: 'Remove', 'data-item-remove': '' });
    const block = el('div', { class: 'prompt-item' }, [
      el('div', { class: 'prompt-item__head' }, [el('span', { class: 'prompt-item__num', 'aria-hidden': 'true' }), el('strong', { 'data-item-label': '' }), el('span', { class: 'spacer' }), remove]),
      el('label', { class: 'field' }, [el('span', {}, [document.createTextNode('Description '), el('small', { text: '(optional)' })]), desc]),
      el('label', { class: 'field' }, [el('span', {}, [document.createTextNode('Prompt '), count]), text])
    ]);
    remove.addEventListener('click', () => {
      if ((text.value.trim() || desc.value.trim()) && !confirm('Remove this prompt?')) return;
      block.remove(); renumberItems();
    });
    block._get = () => ({ description: desc.value.trim(), prompt: text.value });
    itemsBox.append(block);
    renumberItems();
    if (focus) { block.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); desc.focus({ preventScroll: true }); }
  };
  $('[data-prompt-item-add]').addEventListener('click', () => addItem(undefined, true));
  const tidySlug = (input) => input.addEventListener('input', () => {
    const v = input.value.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').replace(/-{2,}/g, '-');
    if (v !== input.value) input.value = v;
  });
  tidySlug(pForm.slug);
  const slugTaken = (slug) => [...promptData.prompts, ...promptData.video_pages, ...promptData.file_pages].some((x) => x.slug === slug);
  const fileOption = (v) => el('option', { value: v.id, text: ({ image: '🖼 ', file: '📄 ' }[v.kind] || '🎬 ') + v.name + ' (' + mb(v.size) + ')' });
  const openPrompt = (p) => {
    editingPrompt = p || null;
    $('[data-prompt-title]').textContent = p ? 'Edit /' + p.slug : 'New prompt page';
    const sel = $('[data-prompt-video]');
    sel.replaceChildren(el('option', { value: '', text: 'No ad (show the prompts at once)' }),
      ...ads().map(fileOption));
    const next = 'prompt' + (promptData.prompts.length + 1);
    pForm.slug.value = p ? p.slug : (slugTaken(next) ? '' : next);
    pForm.title.value = p ? p.title : '';
    pForm.description.value = p ? p.description : '';
    itemsBox.replaceChildren();
    (p && p.prompts.length ? p.prompts : [{ description: '', prompt: '' }]).forEach((it) => addItem(it));
    sel.value = p ? p.video_id : (ads()[0] ? ads()[0].id : '');
    pForm.skip_seconds.value = p ? p.skip_seconds : 5;
    pForm.copy_position.value = p ? p.copy_position : 'top';
    pForm.published.checked = p ? p.published : true;
    const open = $('[data-prompt-open]');
    open.hidden = !p; if (p) open.href = '/' + p.slug;
    $('[data-prompt-msg]').textContent = '';
    $('[data-prompt-dialog]').showModal();
    (p ? pForm.title : pForm.slug).focus();
  };
  $('[data-prompt-add]').addEventListener('click', async () => {
    if (!promptData.prompts.length && !promptData.videos.length) await loadPrompts();
    openPrompt(null);
  });
  pForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = pForm.querySelector('[type="submit"]');
    const skipRaw = pForm.skip_seconds.value.trim();
    const skip = skipRaw === '' ? 5 : Number(skipRaw);
    const data = {
      slug: pForm.slug.value.trim(), title: pForm.title.value.trim(), description: pForm.description.value.trim(),
      // Blocks left completely empty are dropped; the rest keep their order
      prompts: $$('.prompt-item', itemsBox).map((b) => b._get()).filter((it) => it.prompt.trim() || it.description),
      video_id: pForm.video_id.value, skip_seconds: skip,
      copy_position: pForm.copy_position.value, published: pForm.published.checked
    };
    const msg = $('[data-prompt-msg]');
    msg.textContent = '';
    if (!data.slug || !data.title || !data.prompts.length) { msg.textContent = 'Fill in the page address, title and at least one prompt.'; return; }
    const emptyAt = data.prompts.findIndex((it) => !it.prompt.trim());
    if (emptyAt >= 0) { msg.textContent = 'Prompt ' + (emptyAt + 1) + ' has a description but no prompt text. Paste it or remove that prompt.'; return; }
    if (!Number.isInteger(skip) || skip < 0 || skip > 60) { msg.textContent = 'Skip after: a whole number of seconds from 0 to 60.'; pForm.skip_seconds.focus(); return; }
    if (skipRaw === '') pForm.skip_seconds.value = 5;
    await busy(btn, async () => {
      try {
        if (editingPrompt) await P.update(editingPrompt.id, data); else await P.create(data);
        $('[data-prompt-dialog]').close();
        toast(editingPrompt ? 'Saved' : 'Page created: ' + pageUrl(data.slug));
        loadPrompts();
      } catch (err) { msg.textContent = err.message; }
    });
  });

  /* Uploads: a video, an image or a document */
  // The same list as DOC_TYPES in api/_lib/prompts.js. Windows names some of these differently, so the file ending decides.
  const DOC_EXT = {
    pdf: 'application/pdf', csv: 'text/csv', txt: 'text/plain', zip: 'application/zip', xls: 'application/vnd.ms-excel', doc: 'application/msword', ppt: 'application/vnd.ms-powerpoint',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsm: 'application/vnd.ms-excel.sheet.macroenabled.12',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  };
  const IMAGE_EXT = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
  /** Checks the file, uploads it and shows the progress in "box". Returns the new library entry; throws a clear message. */
  const uploadFile = async (file, box, { label = '', videoOnly = false, docs = '' } = {}) => {
    const ext = (file.name.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || '';
    const isImage = /^image\/(jpeg|png|webp|gif)$/.test(file.type) || (!file.type && !!IMAGE_EXT[ext]);
    const isVideo = /^video\/(mp4|webm)$/.test(file.type) || (!file.type && /^(mp4|webm)$/.test(ext));
    const isDoc = !!docs && Object.hasOwn(DOC_EXT, ext);   // docs: '' = not here, 'also', 'only'
    if (docs === 'only' && !isDoc) throw new Error(`"${file.name}" can't be used here. Choose a PDF, Excel, CSV, Word, PowerPoint, text or ZIP file.` + (isVideo ? ' For a video, make a video page.' : ''));
    if (!isDoc && ((!isImage && !isVideo) || (isImage && videoOnly))) {
      throw new Error(/\.mov$/i.test(file.name) || file.type === 'video/quicktime' ? 'This is an iPhone/QuickTime .mov file. Export or convert it to MP4 (H.264) first.'
        : /\.(heic|heif)$/i.test(file.name) || /heic|heif/.test(file.type) ? 'This is an iPhone HEIC photo. Save or export it as JPG first.'
        : videoOnly ? 'Choose an MP4 or WebM video.'
        : 'Choose an MP4 or WebM video, or a JPG, PNG, WebP or GIF image' + (docs ? ', or a PDF, Excel, CSV, Word, PowerPoint, text or ZIP file.' : '.'));
    }
    const maxMb = isDoc ? (promptData.max_file_mb || 50) : isImage ? (promptData.max_image_mb || 15) : (promptData.max_video_mb || 300);
    if (file.size > maxMb * 1048576) {
      throw new Error(isDoc ? `"${file.name}" is ${mb(file.size)}; the limit is ${maxMb} MB.` : isImage ? `The image is ${mb(file.size)}; the limit is ${maxMb} MB. Save it smaller (e.g. 1080 px wide JPG).` : `The video is ${mb(file.size)}; the limit is ${maxMb} MB. Compress it (e.g. 720p) and try again.`);
    }
    $('[data-upload-name]', box).textContent = label || file.name;
    box.hidden = false;
    // The last part (saving to cloud storage) has no progress of its own
    const show = (f) => { $('[data-upload-bar]', box).value = f; $('[data-upload-pct]', box).textContent = f >= 1 ? 'Saving…' : Math.round(f * 100) + '%'; };
    show(0);
    try {
      const typed = isDoc ? new File([file], file.name, { type: DOC_EXT[ext] }) : file.type ? file : new File([file], file.name, { type: IMAGE_EXT[ext] || (ext === 'webm' ? 'video/webm' : 'video/mp4') });
      return (await V.upload(typed, show, label)).video;
    } finally { box.hidden = true; }
  };
  const takeFile = (input) => { const f = input.files && input.files[0]; input.value = ''; return f; };
  $('[data-video-file]').addEventListener('change', async (e) => {
    const file = takeFile(e.currentTarget);
    if (!file) return;
    const labelIn = $('[data-video-label]');
    try {
      const v = await uploadFile(file, $('[data-upload]'), { label: labelIn.value.trim(), docs: 'also' });
      labelIn.value = '';
      toast(KIND[v.kind] + (v.label ? ' "' + v.label + '"' : '') + ' uploaded');
      loadPrompts();
    } catch (err) { toast(err.message, true); }
  });

  /* Video pages: add / edit dialog */
  const vForm = $('[data-vpage-form]');
  const vMsg = $('[data-vpage-msg]');
  let editingVideoPage = null;
  let vUpload = null;   // the select an upload is running for
  tidySlug(vForm.slug);
  const fillVideoSelects = () => {
    const [main, ad] = [vForm.main_video_id, vForm.video_id], [m, a] = [main.value, ad.value];
    main.replaceChildren(el('option', { value: '', text: 'Choose a video, or upload one →' }), ...promptData.videos.filter((v) => v.kind === 'video').map(fileOption));
    ad.replaceChildren(el('option', { value: '', text: 'Choose an ad, or upload one →' }), ...ads().map(fileOption));
    main.value = m; ad.value = a;
  };
  const showAdChoice = () => { $('[data-vpage-ad]').hidden = vForm.ad.value !== 'yes'; };
  $$('input[name="ad"]', vForm).forEach((r) => r.addEventListener('change', showAdChoice));
  const openVideoPage = (p) => {
    editingVideoPage = p || null;
    $('[data-vpage-title]').textContent = p ? 'Edit /' + p.slug : 'New video page';
    vForm.reset();
    fillVideoSelects();
    let n = promptData.video_pages.length + 1;
    while (slugTaken('video' + n)) n++;
    vForm.slug.value = p ? p.slug : 'video' + n;
    vForm.title.value = p ? p.title : '';
    vForm.main_video_id.value = p ? p.main_video_id : '';
    vForm.ad.value = p && p.video_id ? 'yes' : 'no';
    vForm.video_id.value = p ? p.video_id : '';
    vForm.skip_seconds.value = p ? p.skip_seconds : 5;
    vForm.published.checked = p ? p.published : true;
    showAdChoice();
    const link = $('[data-vpage-open]');
    link.hidden = !p; if (p) link.href = '/' + p.slug;
    vMsg.textContent = '';
    $('[data-vpage-dialog]').showModal();
    vForm.main_video_id.focus();
  };
  $('[data-vpage-add]').addEventListener('click', () => openVideoPage(null));
  $$('[data-vpage-file]').forEach((input) => input.addEventListener('change', async () => {
    const file = takeFile(input), select = vForm[input.dataset.vpageFile];
    if (!file) return;
    vMsg.textContent = '';
    if (vUpload) { vMsg.textContent = 'Wait until the first upload has finished.'; return; }
    vUpload = select;
    const page = editingVideoPage, save = $('[type="submit"]', vForm);
    save.disabled = true;
    try {
      const v = await uploadFile(file, $('[data-vpage-upload]'), { videoOnly: select.name === 'main_video_id' });
      await loadPrompts();
      fillVideoSelects();
      if (page === editingVideoPage) select.value = v.id;   // not when another page was opened meanwhile
    } catch (err) { vMsg.textContent = err.message; }
    finally { vUpload = null; save.disabled = false; }
  }));
  vForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (vUpload) return;
    const withAd = vForm.ad.value === 'yes';
    const skip = vForm.skip_seconds.value.trim() === '' ? 5 : Number(vForm.skip_seconds.value);
    const data = {
      kind: 'video', slug: vForm.slug.value.trim(), title: vForm.title.value.trim(), main_video_id: vForm.main_video_id.value,
      video_id: withAd ? vForm.video_id.value : '', published: vForm.published.checked
    };
    if (withAd) data.skip_seconds = skip;
    vMsg.textContent = '';
    if (!data.main_video_id) { vMsg.textContent = 'Choose or upload the video for this page.'; vForm.main_video_id.focus(); return; }
    if (!data.slug) { vMsg.textContent = 'Fill in the page address, e.g. video1.'; vForm.slug.focus(); return; }
    if (withAd && !data.video_id) { vMsg.textContent = 'Choose or upload the ad, or pick "Without ad".'; vForm.video_id.focus(); return; }
    if (withAd && (!Number.isInteger(skip) || skip < 0 || skip > 60)) { vMsg.textContent = 'Skip after: a whole number of seconds from 0 to 60.'; vForm.skip_seconds.focus(); return; }
    await busy($('[type="submit"]', vForm), async () => {
      try {
        if (editingVideoPage) await P.update(editingVideoPage.id, data); else await P.create(data);
        $('[data-vpage-dialog]').close();
        toast(editingVideoPage ? 'Saved' : 'Page created: ' + pageUrl(data.slug));
        loadPrompts();
      } catch (err) { vMsg.textContent = err.message; }
    });
  });

  /* File pages: add / edit dialog */
  const fForm = $('[data-fpage-form]');
  const fMsg = $('[data-fpage-msg]');
  const MAX_FILES = 10;
  let fState = { page: null, ids: [] };   // a new object each time the dialog opens, so a late upload can't land on another page
  let fBusy = false;
  tidySlug(fForm.slug);
  const drawPicks = () => {
    const byId = new Map(promptData.videos.map((v) => [v.id, v])), ids = fState.ids;
    const act = (text, label, fn) => { const b = el('button', { class: 'btn btn--sm', type: 'button', text, 'aria-label': label }); b.addEventListener('click', () => { fn(); drawPicks(); }); return b; };
    $('[data-fpage-files]').replaceChildren(...ids.map((id, i) => {
      const v = byId.get(id), name = v ? v.name : '(missing file)';
      return el('li', { class: 'file-pick' }, [
        el('span', { class: 'kind-tag kind-tag--file', text: v ? v.ext : '?' }), el('span', { class: 'file-pick__name', text: name + (v ? ' (' + mb(v.size) + ')' : '') }),
        i ? act('↑', 'Move up: ' + name, () => { [ids[i - 1], ids[i]] = [ids[i], ids[i - 1]]; }) : null,
        act('Remove', 'Remove ' + name, () => { ids.splice(i, 1); })
      ].filter(Boolean));
    }));
    $('[data-fpage-none]').hidden = ids.length > 0;
    const rest = promptData.videos.filter((v) => v.kind === 'file' && !ids.includes(v.id));
    $('[data-fpage-lib]').hidden = !rest.length || ids.length >= MAX_FILES;
    $('[data-fpage-pick]').replaceChildren(el('option', { value: '', text: 'Choose a file…' }), ...rest.map(fileOption));
  };
  $('[data-fpage-pick]').addEventListener('change', (e) => { if (e.currentTarget.value) { fState.ids.push(e.currentTarget.value); drawPicks(); } });
  const showFileAd = () => { $('[data-fpage-ad]').hidden = fForm.ad.value !== 'yes'; };
  $$('input[name="ad"]', fForm).forEach((r) => r.addEventListener('change', showFileAd));
  const openFilePage = (p) => {
    fState = { page: p || null, ids: p ? p.file_ids.slice() : [] };
    $('[data-fpage-title]').textContent = p ? 'Edit /' + p.slug : 'New file page';
    fForm.reset();
    let n = promptData.file_pages.length + 1;
    while (slugTaken('file' + n)) n++;
    fForm.slug.value = p ? p.slug : 'file' + n;
    fForm.title.value = p ? p.title : '';
    fForm.description.value = p ? p.description : '';
    fForm.video_id.replaceChildren(el('option', { value: '', text: ads().length ? 'Choose an ad' : 'Upload an ad to the library first' }), ...ads().map(fileOption));
    fForm.video_id.value = p ? p.video_id : '';
    fForm.ad.value = p && p.video_id ? 'yes' : 'no';
    fForm.skip_seconds.value = p ? p.skip_seconds : 5;
    fForm.published.checked = p ? p.published : true;
    $('[data-fpage-max]').textContent = promptData.max_file_mb || 50;
    showFileAd(); drawPicks();
    const link = $('[data-fpage-open]');
    link.hidden = !p; if (p) link.href = '/' + p.slug;
    fMsg.textContent = '';
    $('[data-fpage-dialog]').showModal();
  };
  $('[data-fpage-add]').addEventListener('click', () => openFilePage(null));
  $('[data-fpage-file]').addEventListener('change', async (e) => {
    const input = e.currentTarget, files = [...input.files], state = fState, save = $('[type="submit"]', fForm);
    input.value = '';
    if (!files.length) return;
    fMsg.textContent = '';
    if (fBusy) { fMsg.textContent = 'Wait until the first upload has finished.'; return; }
    if (state.ids.length + files.length > MAX_FILES) { fMsg.textContent = 'A page can have at most ' + MAX_FILES + ' files.'; return; }
    fBusy = true; save.disabled = true;
    const problems = [];
    for (const file of files) {
      try { state.ids.push((await uploadFile(file, $('[data-fpage-upload]'), { docs: 'only' })).id); } catch (err) { problems.push(err.message); }
    }
    await loadPrompts();
    fBusy = false; save.disabled = false;
    if (state !== fState) return;   // another page was opened meanwhile: the files are in the library
    drawPicks();
    fMsg.textContent = problems.join(' ');
  });
  fForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (fBusy) return;
    const page = fState.page, withAd = fForm.ad.value === 'yes';
    const skip = fForm.skip_seconds.value.trim() === '' ? 5 : Number(fForm.skip_seconds.value);
    const data = {
      kind: 'files', slug: fForm.slug.value.trim(), title: fForm.title.value.trim(), description: fForm.description.value.trim(), file_ids: fState.ids,
      video_id: withAd ? fForm.video_id.value : '', published: fForm.published.checked
    };
    if (withAd) data.skip_seconds = skip;
    fMsg.textContent = '';
    if (!data.file_ids.length) { fMsg.textContent = 'Upload or choose at least one file.'; return; }
    if (!data.slug) { fMsg.textContent = 'Fill in the page address, e.g. file1.'; fForm.slug.focus(); return; }
    if (!data.title) { fMsg.textContent = 'Give the page a title, e.g. Free GST Excel sheet.'; fForm.title.focus(); return; }
    if (withAd && !data.video_id) { fMsg.textContent = 'Choose the ad, or pick "Without ad".'; fForm.video_id.focus(); return; }
    if (withAd && (!Number.isInteger(skip) || skip < 0 || skip > 60)) { fMsg.textContent = 'Skip after: a whole number of seconds from 0 to 60.'; fForm.skip_seconds.focus(); return; }
    await busy($('[type="submit"]', fForm), async () => {
      try {
        if (page) await P.update(page.id, data); else await P.create(data);
        $('[data-fpage-dialog]').close();
        toast(page ? 'Saved' : 'Page created: ' + pageUrl(data.slug));
        loadPrompts();
      } catch (err) { fMsg.textContent = err.message; }
    });
  });

  /* ---------- Team: logins and roles (admins only) ---------- */
  const A = Store.admins;
  let adminRows = [];
  let editingAdmin = null; // login being edited, or null when adding
  const adminDialog = $('[data-admin-dialog]');
  const adminForm = $('[data-admin-form]');
  const ROLE_LABEL = { admin: 'Admin', user: 'User' };

  // 16 random characters without look-alikes (0/O, 1/l/I), easy to read out over the phone
  const genPassword = () => {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return [...bytes].map((b) => chars[b % chars.length]).join('').replace(/(.{4})(?!$)/g, '$1-');
  };

  let emailCode = false;   // logins without an authenticator app get a code by email
  const loadAdmins = async () => {
    try {
      const r = await A.list();
      adminRows = r.admins; emailCode = r.email_code;
      renderAdmins();
    } catch (err) { toast('Could not load team: ' + err.message, true); }
  };

  const renderAdmins = () => {
    const body = $('[data-admins]');
    body.replaceChildren(...adminRows.map((a) => {
      const edit = el('button', { class: 'btn btn--sm', type: 'button', text: 'Edit' });
      edit.addEventListener('click', () => openAdmin(a));
      const nameCell = el('td', {}, [el('strong', { text: a.name || '—' }), a.is_you ? el('span', { class: 'you', text: '(you)' }) : null]);
      return el('tr', {}, [
        nameCell,
        el('td', { text: a.email }),
        el('td', {}, [el('span', { class: 'role role--' + a.role, text: ROLE_LABEL[a.role] })]),
        el('td', {}, [el('span', { class: a.two_factor || emailCode ? 'twofa-on' : 'twofa-off', text: a.two_factor ? 'App code' : emailCode ? 'Email code' : 'Off' })]),
        el('td', { text: a.last_login_at ? ago(a.last_login_at) : 'Never' }),
        el('td', { text: (a.created_at ? fmtDate(a.created_at) : '—') + (a.created_by ? ' · by ' + a.created_by : '') }),
        el('td', {}, [edit])
      ]);
    }));
  };

  const openAdmin = (a) => {
    editingAdmin = a;
    adminForm.reset();
    $('[data-admin-msg]').textContent = '';
    $('[data-admin-title]').textContent = a ? 'Edit ' + (a.name || a.email) : 'Add login';
    const f = adminForm.elements;
    f.name.value = a ? a.name : '';
    f.email.value = a ? a.email : '';
    f.email.readOnly = !!a;
    f.role.value = a ? a.role : 'user';
    f.role.disabled = !!(a && a.is_you); // nobody changes their own role
    f.password.value = a ? '' : genPassword();
    f.password.placeholder = a ? 'Leave empty to keep the current password' : '';
    $('[data-admin-pw-label]').firstChild.textContent = a ? 'New password ' : 'Password ';
    $('[data-admin-2fa-wrap]').hidden = !(a && a.two_factor);
    $('[data-admin-delete]').hidden = !a || a.is_you;
    $('[data-admin-note]').hidden = !!a;
    adminDialog.showModal();
    (a ? f.name : f.email).focus();
  };

  $('[data-admin-add]').addEventListener('click', () => openAdmin(null));
  $('[data-admin-gen]').addEventListener('click', () => { adminForm.elements.password.value = genPassword(); });

  adminForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = adminForm.elements;
    const msg = $('[data-admin-msg]');
    msg.textContent = '';
    if (!editingAdmin && !f.email.checkValidity()) { msg.textContent = 'Enter a valid email address.'; return; }
    const pw = f.password.value;
    if ((pw || !editingAdmin) && pw.length < 12) { msg.textContent = 'The password needs at least 12 characters.'; return; }
    busy($('[data-admin-save]'), async () => {
      try {
        if (editingAdmin) {
          const patch = { name: f.name.value.trim() };
          if (!editingAdmin.is_you) patch.role = f.role.value;
          if (pw) patch.password = pw;
          if (f.two_factor_off.checked) patch.two_factor_off = true;
          const r = await A.update(editingAdmin.id, patch);
          adminDialog.close();
          if (r.signed_out) { document.dispatchEvent(new CustomEvent('store:unauthorized')); return; }
          toast(pw ? 'Saved. Share the new password with them privately.' : 'Saved');
        } else {
          await A.create({ name: f.name.value.trim(), email: f.email.value.trim(), role: f.role.value, password: pw });
          adminDialog.close();
          toast('Login created for ' + f.email.value.trim());
        }
        loadAdmins();
      } catch (err) { msg.textContent = err.message; }
    });
  });

  $('[data-admin-delete]').addEventListener('click', () => {
    const a = editingAdmin;
    if (!a || !confirm('Remove the login for ' + a.email + '? They are signed out at once and can no longer open the panel.')) return;
    busy($('[data-admin-delete]'), async () => {
      try { await A.remove(a.id); adminDialog.close(); toast('Login removed: ' + a.email); loadAdmins(); }
      catch (err) { $('[data-admin-msg]').textContent = err.message; }
    });
  });

  /* ---------- My devices (every role) ---------- */
  const devDialog = $('[data-dev-dialog]');
  const loadDevices = async () => {
    const list = $('[data-dev-list]'), others = $('[data-dev-others]');
    const rows = await Store.devices();
    list.textContent = '';
    others.hidden = rows.length < 2;
    rows.forEach((r) => {
      const li = document.createElement('li'), text = document.createElement('span'), small = document.createElement('small');
      li.className = 'file-pick'; text.className = 'file-pick__name'; small.className = 'dev__when';
      text.textContent = r.device;
      small.textContent = (r.current ? 'This device' : 'Last used ' + fmtDate(r.last_seen)) + (r.remember ? ' · stays signed in' : ' · signs out by itself after 12 hours');
      text.append(small); li.append(text);
      if (!r.current) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'btn btn--sm'; b.textContent = 'Sign out'; b.setAttribute('aria-label', 'Sign out ' + r.device);
        b.addEventListener('click', () => endDevices(b, r.id, r.device + ' is signed out.'));
        li.append(b);
      }
      list.append(li);
    });
  };
  const endDevices = (btn, id, done) => busy(btn, async () => {
    $('[data-dev-msg]').textContent = '';
    try { await Store.signOutDevice(id); toast(done); } catch (err) { $('[data-dev-msg]').textContent = err.message; }
    try { await loadDevices(); } catch (err) { $('[data-dev-msg]').textContent = err.message; }
  });
  $('[data-my-devices]').addEventListener('click', async () => {
    $('[data-dev-msg]').textContent = ''; $('[data-dev-list]').textContent = ''; $('[data-dev-others]').hidden = true;
    devDialog.showModal();
    try { await loadDevices(); } catch (err) { $('[data-dev-msg]').textContent = err.message; }
  });
  $('[data-dev-others]').addEventListener('click', (e) => endDevices(e.currentTarget, 'others', 'All other devices are signed out.'));

  /* ---------- My password (every role) ---------- */
  const pwDialog = $('[data-pw-dialog]');
  const pwForm = $('[data-pw-form]');
  $('[data-my-password]').addEventListener('click', () => { pwForm.reset(); $('[data-pw-msg]').textContent = ''; pwDialog.showModal(); });
  pwForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = pwForm.elements;
    const msg = $('[data-pw-msg]');
    msg.textContent = '';
    if (f.password.value.length < 12) { msg.textContent = 'The new password needs at least 12 characters.'; return; }
    if (f.password.value !== f.repeat.value) { msg.textContent = 'The two new passwords don\'t match.'; return; }
    busy(pwForm.querySelector('[type="submit"]'), async () => {
      try {
        const session = await Store.changePassword(f.current_password.value, f.password.value);
        applySession(session);
        pwDialog.close();
        toast('Password changed. Other devices are signed out.');
      } catch (err) { msg.textContent = err.message; }
    });
  });

  start();
})();
