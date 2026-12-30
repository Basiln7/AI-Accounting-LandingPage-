/* Data layer shared by the landing page and the admin panel.
   window.Store:
     getSettings, saveSettings, addLead, listLeads, updateLead, deleteLead,
     signIn, signOut, getSession, changePassword, admins.*, integrations.*, email.*
   The server re-validates everything; the checks here only give quick feedback. */
(function () {
  const cfg = window.APP_CONFIG || {};
  const DEFAULTS = cfg.defaults || {};

  const SETTING_KEYS = ['phone', 'whatsapp', 'email', 'instagram', 'youtube', 'address', 'batch', 'intro_video'];
  const LEAD_FIELDS = ['name', 'phone', 'email', 'city', 'profile', 'plan', 'language', 'message', 'source'];
  const STATUSES = ['new', 'contacted', 'enrolled', 'not_interested'];

  const cleanLead = (o) => {
    const r = {};
    LEAD_FIELDS.forEach((f) => { r[f] = String(o[f] == null ? '' : o[f]).trim().slice(0, f === 'message' ? 1000 : 200); });
    return r;
  };
  const cleanSettings = (o) => {
    const r = {};
    SETTING_KEYS.forEach((k) => { r[k] = String(o[k] == null ? '' : o[k]).trim().slice(0, 300); });
    return r;
  };
  const cleanPatch = (p) => {
    const r = {};
    if (p.status != null) { if (!STATUSES.includes(p.status)) throw new Error('Invalid status'); r.status = p.status; }
    if (p.notes != null) r.notes = String(p.notes).slice(0, 2000);
    return r;
  };

  /* ---------- Vercel functions + MongoDB ---------- */
  const request = async (method, path, body, extraHeaders) => {
    let res;
    try {
      res = await fetch('/api/' + path, {
        method,
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch', ...(extraHeaders || {}) },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (e) {
      throw new Error('Could not reach the server. Check your connection and try again.');
    }
    let data = null;
    try { data = await res.json(); } catch (e) { /* empty body */ }
    if (!res.ok) {
      if (res.status === 401) document.dispatchEvent(new CustomEvent('store:unauthorized'));
      const err = new Error((data && data.error) || 'Server error (' + res.status + ').');
      err.status = res.status;
      throw err;
    }
    return data;
  };

  const api = {
    mode: 'api',
    async getSettings(opts) {
      // Admin passes { fresh: true } to skip the 30-second CDN cache.
      const s = await request('GET', 'settings' + (opts && opts.fresh ? '?t=' + Date.now() : ''));
      const out = { ...DEFAULTS };
      SETTING_KEYS.forEach((k) => { if (s && s[k]) out[k] = s[k]; });
      if (s && s.online_payment === true) { out.online_payment = true; out.price = s.price; }
      if (s && s.intro_files) out.intro_files = s.intro_files;
      return out;
    },
    async saveSettings(s) { return request('PUT', 'settings', cleanSettings(s)); },
    async addLead(l) { return request('POST', 'leads', { ...cleanLead(l), consent: l.consent === true, company: l.company || '', pay: l.pay === true, attribution: l.attribution }); },
    // Online payment (Razorpay): order and verify are public, the rest is for admins
    payments: {
      order: (checkout) => request('POST', 'payments?action=order', { checkout }),
      verify: (d) => request('POST', 'payments?action=verify', d),
      enter: (orderId) => request('POST', 'payments?action=enter', { order_id: orderId }),
      status: (orderId) => request('GET', 'payments?order=' + encodeURIComponent(orderId)),
      list: () => request('GET', 'payments'),
      check: (id) => request('POST', 'payments?action=check&id=' + encodeURIComponent(id))
    },
    // Course access in the LMS
    lms: {
      status: () => request('GET', 'lms'),
      test: () => request('POST', 'lms?action=test'),
      link: (leadId) => request('POST', 'lms?action=link&lead=' + encodeURIComponent(leadId)),
      give: (leadId) => request('POST', 'lms?action=give&lead=' + encodeURIComponent(leadId))
    },
    async listLeads() { return request('GET', 'leads'); },
    async updateLead(id, patch) { return request('PATCH', 'leads?id=' + encodeURIComponent(id), cleanPatch(patch)); },
    async confirmEmail(id, email) { return request('PATCH', 'leads?id=' + encodeURIComponent(id), { confirm_email: email }); },
    async deleteLead(id) { return request('DELETE', 'leads?id=' + encodeURIComponent(id)); },
    // The login API only answers the panel at its secret address (first part of this page's path).
    async signIn(email, password, code, remember) { return request('POST', 'auth', { email, password, code: code || '', remember: !!remember }, { 'X-Admin-Path': location.pathname.split('/')[1] || '' }); },
    async signOut() { return request('DELETE', 'auth'); },
    async devices() { return (await request('GET', 'auth?devices=1')).devices; },
    async signOutDevice(id) { return (await request('DELETE', 'auth?device=' + encodeURIComponent(id))).signed_out; },
    async getSession() { return (await request('GET', 'auth')).session; },
    async changePassword(current_password, password) { return (await request('PUT', 'auth', { current_password, password })).session; },
    // Team logins and roles (admins only)
    admins: {
      list: () => request('GET', 'admins'),
      create: (d) => request('POST', 'admins', d),
      update: (id, patch) => request('PATCH', 'admins?id=' + encodeURIComponent(id), patch),
      remove: (id) => request('DELETE', 'admins?id=' + encodeURIComponent(id))
    },
    // Webhook destinations for the LMS / CRM / automation tools (admin only)
    integrations: {
      list: () => request('GET', 'integrations'),
      payload: (eventId) => request('GET', 'integrations?event=' + encodeURIComponent(eventId)),
      create: (d) => request('POST', 'integrations', d),
      update: (id, patch) => request('PATCH', 'integrations?id=' + encodeURIComponent(id), patch),
      remove: (id) => request('DELETE', 'integrations?id=' + encodeURIComponent(id)),
      test: (id) => request('POST', 'integrations?action=test&id=' + encodeURIComponent(id)),
      retry: (id) => request('POST', 'integrations?action=retry' + (id ? '&id=' + encodeURIComponent(id) : '')),
      run: () => request('POST', 'integrations?action=run'),
      check: (id) => request('POST', 'integrations?action=check&id=' + encodeURIComponent(id))
    },
    // API keys that let other software update enquiries, and what it sent (admin only)
    links: {
      list: () => request('GET', 'links'),
      create: (d) => request('POST', 'links', d),
      act: (id, action) => request('POST', 'links?action=' + encodeURIComponent(action) + '&id=' + encodeURIComponent(id)),
      update: (id, patch) => request('PATCH', 'links?id=' + encodeURIComponent(id), patch),
      remove: (id) => request('DELETE', 'links?id=' + encodeURIComponent(id))
    },
    apiKeys: {
      list: () => request('GET', 'api-keys'),
      create: (d) => request('POST', 'api-keys', d),
      update: (id, patch) => request('PATCH', 'api-keys?id=' + encodeURIComponent(id), patch),
      remove: (id) => request('DELETE', 'api-keys?id=' + encodeURIComponent(id))
    },
    // SMTP settings for email notifications (admin only)
    email: {
      get: () => request('GET', 'email'),
      save: (d) => request('PUT', 'email', d),
      test: (d) => request('POST', 'email?action=test', d),
      logs: (o = {}) => request('GET', 'email?logs=1' + (o.status ? '&status=' + encodeURIComponent(o.status) : '') + (o.before ? '&before=' + encodeURIComponent(o.before) : ''))
    },
    // Prompt pages (/<slug>) and their ad videos (admin only)
    prompts: {
      list: () => request('GET', 'prompts'),
      create: (d) => request('POST', 'prompts', d),
      update: (id, patch) => request('PATCH', 'prompts?id=' + encodeURIComponent(id), patch),
      remove: (id) => request('DELETE', 'prompts?id=' + encodeURIComponent(id))
    },
    videos: {
      remove: (id) => request('DELETE', 'videos?id=' + encodeURIComponent(id)),
      rename: (id, label) => request('PATCH', 'videos?id=' + encodeURIComponent(id), { label }),
      // XMLHttpRequest instead of fetch: it reports upload progress
      upload: (file, onProgress, label = '') => new Promise((resolve, reject) => {
        const x = new XMLHttpRequest();
        x.open('POST', '/api/videos?name=' + encodeURIComponent(file.name) + (label ? '&label=' + encodeURIComponent(label) : ''));
        x.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
        x.setRequestHeader('X-Requested-With', 'fetch');
        x.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
        x.onload = () => {
          let d = null; try { d = JSON.parse(x.responseText); } catch (e) { /* not JSON */ }
          if (x.status >= 200 && x.status < 300) return resolve(d);
          if (x.status === 401) document.dispatchEvent(new CustomEvent('store:unauthorized'));
          reject(new Error((d && d.error) || (x.status === 413 ? 'The file is too large.' : 'Upload failed (' + x.status + ').')));
        };
        x.onerror = () => reject(new Error('Upload failed. Check your connection and try again.'));
        x.send(file);
      })
    }
  };

  window.Store = api;
  window.Store.STATUSES = STATUSES;
  window.Store.SETTING_KEYS = SETTING_KEYS;
})();
