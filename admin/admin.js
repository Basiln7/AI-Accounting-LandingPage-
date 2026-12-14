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

  if (Store.mode === 'demo') {
    $('[data-demo]').hidden = false;
    $('[data-demo-hint]').hidden = false;
    $('[data-email-field]').hidden = true;
  }

  const start = async () => {
    try {
      const session = await Store.getSession();
      if (!session) { show('login'); $('[data-login] [name="' + (Store.mode === 'demo' ? 'password' : 'email') + '"]').focus(); return; }
      $('[data-user]').textContent = session.email;
      show('app');
      await Promise.all([loadLeads(), loadSettings()]);
    } catch (err) {
      console.error(err);
      show('login');
      $('[data-login-msg]').textContent = err.message;
    }
  };

  /* ---------- Login / logout ---------- */
  $('[data-login]').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const btn = f.querySelector('button');
    btn.disabled = true;
    $('[data-login-msg]').textContent = '';
    try {
      await Store.signIn(f.email.value.trim(), f.password.value);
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
    $$('[data-tab]').forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
    $$('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== tab.dataset.tab; });
  }));

  /* ---------- Enquiries ---------- */
  const filtered = () => {
    const q = $('[data-search]').value.trim().toLowerCase();
    const st = $('[data-filter-status]').value;
    const pl = $('[data-filter-plan]').value;
    return leads.filter((l) => {
      if (st && l.status !== st) return false;
      if (pl && l.plan !== pl) return false;
      if (!q) return true;
      return [l.name, l.phone, l.email, l.city, l.message, l.profile].some((v) => String(v || '').toLowerCase().includes(q));
    });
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

  const render = () => {
    const rows = filtered();
    const tbody = $('[data-rows]');
    tbody.replaceChildren(...rows.map((l) => {
      const tr = el('tr', {}, [
        el('td', { class: 'nowrap', text: fmtDate(l.created_at) }),
        el('td', {}, [el('button', { class: 'link', text: l.name || '(no name)', type: 'button' })]),
        el('td', { class: 'nowrap' }, [el('a', { href: 'tel:' + String(l.phone).replace(/[^\d+]/g, ''), text: l.phone })]),
        el('td', {}, [l.email ? el('a', { href: 'mailto:' + l.email, text: l.email }) : null]),
        el('td', { text: l.city || '' }),
        el('td', { text: l.profile || '' }),
        el('td', { text: l.plan || '' }),
        el('td', { text: l.language || '' }),
        el('td', {}, [statusSelect(l)]),
        el('td', { class: 'nowrap' }, [
          el('a', { class: 'icon-btn', href: waLink(l.phone), target: '_blank', rel: 'noopener', title: 'WhatsApp', 'aria-label': 'WhatsApp ' + l.name, text: '💬' }),
          el('button', { class: 'icon-btn', type: 'button', title: 'View details', 'aria-label': 'View ' + l.name, text: '👁' })
        ])
      ]);
      // Labels let the phone layout show each cell as "Label: value"
      ['Date', 'Name', 'Phone', 'Email', 'City', 'Profile', 'Plan', 'Language', 'Status', 'Actions']
        .forEach((label, i) => tr.children[i].setAttribute('data-label', label));
      tr.querySelectorAll('button.link, button.icon-btn').forEach((b) => b.addEventListener('click', () => openLead(l)));
      return tr;
    }));
    const empty = $('[data-empty]');
    empty.hidden = rows.length > 0;
    empty.textContent = leads.length
      ? 'No enquiries match your search or filters.'
      : "No enquiries yet. When someone fills the form on the website, they'll appear here.";
    $('[data-count]').textContent = leads.length ? `Showing ${rows.length} of ${leads.length}` : '';

    const weekAgo = Date.now() - 7 * 864e5;
    const n = (f) => leads.filter(f).length;
    $('[data-stat="total"]').textContent = leads.length;
    $('[data-stat="new"]').textContent = n((l) => l.status === 'new');
    $('[data-stat="week"]').textContent = n((l) => new Date(l.created_at) >= weekAgo);
    $('[data-stat="enrolled"]').textContent = n((l) => l.status === 'enrolled');
    $('[data-new-count]').textContent = n((l) => l.status === 'new');
  };

  const loadLeads = async () => {
    try {
      leads = await Store.listLeads();
      render();
    } catch (err) {
      console.error(err);
      toast('Could not load enquiries: ' + err.message, true);
    }
  };

  const setStatus = async (lead, status) => {
    try {
      await Store.updateLead(lead.id, { status });
      lead.status = status;
      render();
      toast('Status updated');
    } catch (err) { toast('Could not update: ' + err.message, true); render(); }
  };

  ['[data-search]', '[data-filter-status]', '[data-filter-plan]'].forEach((s) => $(s).addEventListener('input', render));
  $('[data-refresh]').addEventListener('click', async () => { await loadLeads(); toast('Refreshed'); });

  /* CSV export (opens in Excel). Cells starting with = + - @ are prefixed so Excel won't run them as formulas. */
  $('[data-export]').addEventListener('click', () => {
    const rows = filtered();
    if (!rows.length) { toast('Nothing to export', true); return; }
    const cols = ['created_at', 'name', 'phone', 'email', 'city', 'profile', 'plan', 'language', 'message', 'status', 'notes', 'source'];
    const cell = (v) => {
      let s = String(v == null ? '' : v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return '"' + s.replace(/"/g, '""') + '"';
    };
    const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => cell(c === 'created_at' ? fmtDate(r[c]) : r[c])).join(','))].join('\r\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
    const a = el('a', { href: URL.createObjectURL(blob), download: `enquiries-${new Date().toISOString().slice(0, 10)}.csv` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  /* ---------- Detail dialog ---------- */
  const dialog = $('[data-dialog]');
  const openLead = (lead) => {
    current = lead;
    $('[data-dlg-name]').textContent = lead.name || '(no name)';
    const fields = [['Received', fmtDate(lead.created_at)], ['Phone', lead.phone], ['Email', lead.email], ['City', lead.city], ['Profile', lead.profile], ['Plan', lead.plan], ['Language', lead.language], ['Message', lead.message], ['Source', lead.source]];
    $('[data-dlg-details]').replaceChildren(...fields.filter(([, v]) => v).flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]));
    $('[data-dlg-status]').value = lead.status;
    $('[data-dlg-notes]').value = lead.notes || '';
    $('[data-dlg-wa]').href = waLink(lead.phone);
    dialog.showModal();
  };
  $('[data-dlg-save]').addEventListener('click', async () => {
    if (!current) return;
    const patch = { status: $('[data-dlg-status]').value, notes: $('[data-dlg-notes]').value };
    try {
      await Store.updateLead(current.id, patch);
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

  /* ---------- Settings ---------- */
  const settingsForm = $('[data-settings]');
  const loadSettings = async () => {
    try {
      const s = await Store.getSettings({ fresh: true });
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

  start();
})();
