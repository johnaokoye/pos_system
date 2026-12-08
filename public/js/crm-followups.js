// CRM follow-up prompts: notices, the count on CRM / Sales and the Follow Up box on Home, from GET /crm/inbox.
// What it reads (lib/crmFollowUps.js): leads newly assigned to you (until
// you open the lead or log an activity on it), your follow-ups due today or
// overdue, leads still at New with nothing logged after the set days (your
// own; every one for a Sales Manager) and, for Sales Managers, leads with no
// salesperson. Polled every 2 minutes for anyone with CRM; each item pops a
// notice once (remembered per user in this browser), several at sign-in come
// up as one summary per kind.
Object.assign(App, {
  _startCrmInbox() {
    clearInterval(this._crmInboxTimer);
    this._crmInbox = null;
    this._crmInboxFirst = true;
    if (!this.can('crm')) return this._paintCrmBadges();
    this._pollCrmInbox();
    this._crmInboxTimer = setInterval(() => this._pollCrmInbox(), 2 * 60000);
  },

  _stopCrmInbox() {
    clearInterval(this._crmInboxTimer);
    this._crmInboxTimer = null;
    this._crmInbox = null;
    this._paintCrmBadges();
  },

  _crmSeenKey() { return `crmSeen:${this.currentUser?.id}`; },

  _crmLeadName(l) {
    return `${this.escapeAttr(`${l.first_name || ''} ${l.last_name || ''}`.trim())}${l.company ? ` · ${this.escapeAttr(l.company)}` : ''}`;
  },

  _crmSourceLabel(s) {
    return { website: 'Website', referral: 'Referral', cold_call: 'Cold call', trade_show: 'Trade show', social_media: 'Social media', email_campaign: 'Email campaign', walk_in: 'Walk-in', bid: 'Bid', other: 'Other' }[s] || s || '';
  },

  // What a follow-up is about: its lead, opportunity or customer.
  _crmActRegarding(a) {
    if (a.lead_id) return `${this.escapeAttr(a.lead_number || '')} ${this.escapeAttr(a.lead_name || '')}${a.lead_company ? ` · ${this.escapeAttr(a.lead_company)}` : ''}${a.lead_phone ? ` · ${this.escapeAttr(a.lead_phone)}` : ''}`;
    if (a.opportunity_id) return `${this.escapeAttr(a.opp_number || '')} ${this.escapeAttr(a.opp_title || '')}`;
    return this.escapeAttr(a.customer_name || '');
  },

  _crmDueLabel(a) {
    return a.bucket === 'overdue' ? `${a.days_overdue} day${a.days_overdue === 1 ? '' : 's'} overdue` : 'due today';
  },

  // Opens a lead on the CRM screen (its buttons refresh the CRM tabs).
  async _crmOpenLead(id, edit = false) {
    if (this.section !== 'crm') await this.showSection('crm');
    return edit ? this.showLeadModal(id) : this.viewLead(id);
  },

  async _crmOpenActivity(a) {
    if (a.lead_id) return this._crmOpenLead(a.lead_id);
    if (this.section !== 'crm') await this.showSection('crm');
    if (a.opportunity_id) return this.viewOpp(a.opportunity_id);
    this._actFilter = 'open';
    this.switchCrmTab('activities');
  },

  async _crmOpenLeads(assigned = '') {
    this.crmTab = 'leads';
    if (this.section !== 'crm') await this.showSection('crm'); else await this.renderCRM();
    const sel = document.getElementById('crm-lead-assigned');
    if (sel && assigned) { sel.value = assigned; this.filterCrmLeads(); }
  },

  async _pollCrmInbox() {
    if (!this.currentUser || !this.can('crm')) return;
    let inbox;
    try { inbox = await this.api('GET', '/crm/inbox'); } catch { return; }
    if (!this.currentUser) return;
    this._crmInbox = inbox;
    this._paintCrmBadges();
    if (this.section === 'home') this._paintHomeCrm();

    let seen;
    try { seen = new Set(JSON.parse(localStorage.getItem(this._crmSeenKey()) || '[]')); } catch { seen = new Set(); }
    const kinds = [
      ['assigned', l => `a:${l.id}:${l.assigned_at}`],
      ['due', a => `d:${a.id}:${a.bucket}:${a.due_day}`],
      ['stale', l => `s:${l.id}`],
      ['unassigned', l => `u:${l.id}`],
    ];
    for (const [kind, key] of kinds) {
      const fresh = (inbox[kind] || []).filter(x => !seen.has(key(x)));
      if (!fresh.length) continue;
      if (fresh.length > 3 || (this._crmInboxFirst && fresh.length > 1)) this._crmNotifySummary(kind, fresh, inbox);
      else fresh.forEach(x => this._crmNotifyOne(kind, x, inbox));
      fresh.forEach(x => seen.add(key(x)));
    }
    try { localStorage.setItem(this._crmSeenKey(), JSON.stringify([...seen].slice(-1000))); } catch {}
    this._crmInboxFirst = false;
  },

  _crmNotifyOne(kind, x, inbox) {
    if (kind === 'assigned') {
      return this._notify({
        title: `🎯 New lead assigned to you — ${this.escapeAttr(x.lead_number)}`,
        body: `<strong>${this._crmLeadName(x)}</strong>${x.phone ? ` · ${this.escapeAttr(x.phone)}` : ''}
          <div style="color:var(--text-muted)">${this._crmSourceLabel(x.source)}${x.assigned_by_name ? ` · assigned by ${this.escapeAttr(x.assigned_by_name)}` : ''}${Number(x.estimated_value) > 0 ? ` · ${this.fmt(x.estimated_value)}` : ''}</div>`,
        actions: [{ label: 'View Lead', primary: true, run: () => this._crmOpenLead(x.id) }],
      });
    }
    if (kind === 'due') {
      return this._notify({
        title: `${x.bucket === 'overdue' ? '⏰' : '📞'} Follow-up ${this._crmDueLabel(x)}: ${this.escapeAttr(x.subject)}`,
        body: `${this._crmActRegarding(x)}<div style="color:var(--text-muted)">${this.escapeAttr((x.type || 'task').replace(/_/g, ' '))} · ${this.fmtDue(x.due_date)}</div>`,
        actions: [{ label: 'Open', primary: true, run: () => this._crmOpenActivity(x) }],
      });
    }
    if (kind === 'stale') {
      return this._notify({
        title: `⚠️ Lead not followed up — ${this.escapeAttr(x.lead_number)}`,
        body: `<strong>${this._crmLeadName(x)}</strong> came in ${x.days_old} day${x.days_old === 1 ? '' : 's'} ago and is still at New with nothing logged.
          <div style="color:var(--text-muted)">${x.assigned_name ? `Salesperson: ${this.escapeAttr(x.assigned_name)}` : 'No salesperson yet'}</div>`,
        actions: [{ label: x.assigned_to ? 'View Lead' : 'Assign', primary: true, run: () => this._crmOpenLead(x.id, !x.assigned_to) }],
      });
    }
    return this._notify({
      title: `📥 ${x.source === 'website' ? 'New website lead' : 'Lead with no salesperson'} — ${this.escapeAttr(x.lead_number)}`,
      body: `<strong>${this._crmLeadName(x)}</strong>${x.phone ? ` · ${this.escapeAttr(x.phone)}` : ''}<div style="color:var(--text-muted)">${this._crmSourceLabel(x.source)} · ${this.fmtDateTime(x.created_at)}</div>`,
      actions: [{ label: 'Assign', primary: true, run: () => this._crmOpenLead(x.id, true) }],
    });
  },

  _crmNotifySummary(kind, list, inbox) {
    const lines = list.slice(0, 6).map(x => kind === 'due'
      ? `<strong>${this.escapeAttr(x.subject)}</strong> · ${this._crmActRegarding(x)} · <span style="color:${x.bucket === 'overdue' ? 'var(--danger)' : 'var(--warning,#b45309)'}">${this._crmDueLabel(x)}</span>`
      : `<strong>${this.escapeAttr(x.lead_number)}</strong> ${this._crmLeadName(x)}${kind === 'stale' ? ` · ${x.days_old} days${x.assigned_name ? ` · ${this.escapeAttr(x.assigned_name)}` : ''}` : ''}`).join('<br>');
    const more = list.length > 6 ? `<br>…and ${list.length - 6} more` : '';
    const title = {
      assigned: `🎯 ${list.length} new leads assigned to you`,
      due: `📞 ${list.length} follow-ups due`,
      stale: `⚠️ ${list.length} leads not followed up in ${inbox.stale_days}+ days`,
      unassigned: `📥 ${list.length} leads with no salesperson`,
    }[kind];
    const action = {
      assigned: { label: 'Open Leads', run: () => this._crmOpenLeads() },
      due: { label: 'Open Activities', run: async () => { if (this.section !== 'crm') await this.showSection('crm'); this._actFilter = 'open'; this.switchCrmTab('activities'); } },
      stale: { label: 'Open Leads', run: () => this._crmOpenLeads() },
      unassigned: { label: 'Assign Leads', run: () => this._crmOpenLeads('none') },
    }[kind];
    this._notify({ title, body: `<div style="font-size:12px">${lines}${more}</div>`, actions: [{ ...action, primary: true }] });
  },

  // The count on the Sales menu item and the CRM / Sales tile.
  _paintCrmBadges() {
    const n = this._crmInbox?.count || 0, s = this._crmInbox?.summary || {};
    const parts = [
      s.assigned && `${s.assigned} new lead${s.assigned === 1 ? '' : 's'} assigned to you`,
      s.overdue && `${s.overdue} follow-up${s.overdue === 1 ? '' : 's'} overdue`,
      s.due_today && `${s.due_today} due today`,
      s.stale && `${s.stale} not followed up`,
      s.unassigned && `${s.unassigned} with no salesperson`,
    ].filter(Boolean);
    for (const el of [document.querySelector('.nav-item[data-section="sales-hub"]'), document.querySelector('.hub-tile[data-section="crm"]')]) {
      if (!el) continue;
      let pill = el.querySelector('.count-pill.crm-due');
      if (!n) { pill?.remove(); continue; }
      if (!pill) { pill = document.createElement('span'); pill.className = 'count-pill crm-due'; el.appendChild(pill); }
      pill.textContent = n > 99 ? '99+' : n;
      pill.title = `CRM: ${parts.join(', ')}`;
    }
  },

  // Home's Follow Up box: what's waiting, each line opening it.
  _paintHomeCrm() {
    const el = document.getElementById('home-crm');
    if (!el) return;
    const inbox = this._crmInbox;
    if (!inbox?.count) { el.style.display = 'none'; return; }
    const s = inbox.summary;
    const row = (n, label, run, color = 'inherit') => n ? `<div style="display:flex;justify-content:space-between;gap:8px;font-size:13px;padding:3px 0"><a href="#" style="color:${color}" onclick="event.preventDefault();${run}">${label}</a><strong>${n}</strong></div>` : '';
    el.style.display = '';
    el.innerHTML = `<h3>🎯 Sales follow-up</h3>
      ${row(s.assigned, 'New leads assigned to you', "App._crmOpenLeads()")}
      ${row(s.overdue, 'Follow-ups overdue', "App._crmHomeActivities()", 'var(--danger)')}
      ${row(s.due_today, 'Follow-ups due today', "App._crmHomeActivities()")}
      ${row(s.stale, `Leads not followed up in ${inbox.stale_days}+ days`, "App._crmOpenLeads()", 'var(--warning,#b45309)')}
      ${row(s.unassigned, 'Leads with no salesperson', "App._crmOpenLeads('none')")}`;
  },

  async _crmHomeActivities() {
    if (this.section !== 'crm') await this.showSection('crm');
    this._actFilter = 'open';
    this.switchCrmTab('activities');
  },
});
