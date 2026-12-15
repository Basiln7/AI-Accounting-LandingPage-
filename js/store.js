/* Data layer shared by the landing page and the admin panel.
   window.Store has the same API in both modes:
     getSettings, saveSettings, addLead, listLeads, updateLead, deleteLead,
     signIn, signOut, getSession, integrations.*, mode ('api' | 'demo')
   The server re-validates everything; the checks here only give quick feedback. */
(function () {
  const cfg = window.APP_CONFIG || {};
  const DEFAULTS = cfg.defaults || {};

  const SETTING_KEYS = ['phone', 'whatsapp', 'email', 'instagram', 'youtube', 'address', 'batch'];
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

  /* ---------- Live mode: Vercel functions + MongoDB ---------- */
  const request = async (method, path, body) => {
    let res;
    try {
      res = await fetch('/api/' + path, {
        method,
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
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
      return out;
    },
    async saveSettings(s) { return request('PUT', 'settings', cleanSettings(s)); },
    async addLead(l) { return request('POST', 'leads', { ...cleanLead(l), consent: l.consent === true, company: l.company || '', attribution: l.attribution }); },
    async listLeads() { return request('GET', 'leads'); },
    async updateLead(id, patch) { return request('PATCH', 'leads?id=' + encodeURIComponent(id), cleanPatch(patch)); },
    async deleteLead(id) { return request('DELETE', 'leads?id=' + encodeURIComponent(id)); },
    async signIn(email, password) { return request('POST', 'auth', { email, password }); },
    async signOut() { return request('DELETE', 'auth'); },
    async getSession() { return (await request('GET', 'auth')).session; },
    // Webhook destinations for the LMS / CRM / automation tools (admin only)
    integrations: {
      list: () => request('GET', 'integrations'),
      payload: (eventId) => request('GET', 'integrations?event=' + encodeURIComponent(eventId)),
      create: (d) => request('POST', 'integrations', d),
      update: (id, patch) => request('PATCH', 'integrations?id=' + encodeURIComponent(id), patch),
      remove: (id) => request('DELETE', 'integrations?id=' + encodeURIComponent(id)),
      test: (id) => request('POST', 'integrations?action=test&id=' + encodeURIComponent(id)),
      retry: (id) => request('POST', 'integrations?action=retry' + (id ? '&id=' + encodeURIComponent(id) : '')),
      run: () => request('POST', 'integrations?action=run')
    }
  };

  /* ---------- Demo mode: localStorage (this browser only) ---------- */
  const LS = { settings: 'aia_settings', leads: 'aia_leads', session: 'aia_demo_session' };
  const read = (k, f) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? f : v; } catch (e) { return f; } };
  const write = (k, v) => localStorage.setItem(k, JSON.stringify(v));
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

  const demo = {
    mode: 'demo',
    async getSettings() { return { ...DEFAULTS, ...read(LS.settings, {}) }; },
    async saveSettings(s) { write(LS.settings, cleanSettings(s)); },
    async addLead(l) {
      const leads = read(LS.leads, []);
      leads.unshift({ id: uid(), created_at: new Date().toISOString(), status: 'new', notes: '', ...cleanLead(l) });
      write(LS.leads, leads);
    },
    async listLeads() { return read(LS.leads, []); },
    async updateLead(id, patch) { const p = cleanPatch(patch); write(LS.leads, read(LS.leads, []).map((l) => (l.id === id ? { ...l, ...p } : l))); },
    async deleteLead(id) { write(LS.leads, read(LS.leads, []).filter((l) => l.id !== id)); },
    async signIn(_email, password) {
      if (password !== cfg.demoAdminPassword) throw new Error('Wrong password.');
      sessionStorage.setItem(LS.session, '1');
    },
    async signOut() { sessionStorage.removeItem(LS.session); },
    async getSession() { return sessionStorage.getItem(LS.session) ? { email: 'demo admin' } : null; },
    integrations: new Proxy({}, { get: () => async () => { throw new Error('Integrations need the live backend (Vercel + MongoDB).'); } })
  };

  window.Store = cfg.backend === 'demo' ? demo : api;
  window.Store.STATUSES = STATUSES;
  window.Store.SETTING_KEYS = SETTING_KEYS;
})();
