// Reports → Salesperson Performance: quotations, sales by category and the transactions behind them, per sales rep.
Object.assign(App, {
  // Whose figures the signed-in person may see: 'all', 'own' or null. The
  // server decides (performanceScope in lib/salespersonPerformance.js).
  _sppScope() {
    if (this.can('sales_manager')) return 'all';
    if (this.currentUser?.is_salesperson) return 'own';
    return this.can('reports') ? 'all' : null;
  },

  // Sales → Sales Performance: how a rep without Reports gets to the report.
  renderSalespersonPerformance() {
    document.getElementById('content').innerHTML = `
      <div class="section-header"><h2>Sales Performance</h2></div>
      ${this._sppScope() === 'own'
        ? this._reportButtonCard('My Performance', 'Your quotations and conversion rate, sales with and without a quotation, and sales by category net of returns, with the transactions behind them.', 'App.showSalespersonPerformanceReport()')
        : this._reportButtonCard('Salesperson Performance', 'Every sales rep\'s quotations, conversion rate and sales, with the transactions behind them.', 'App.showSalespersonPerformanceReport()')}`;
    return this.showSalespersonPerformanceReport();
  },

  // The filter boxes hold the state, _sppView the level shown, _sppBack where
  // Back returns to (the same way Sales by Branch & Department works).
  async showSalespersonPerformanceReport(state) {
    let branches = [];
    try { branches = await this.api('GET', '/branches'); } catch(e) { /* the filter just offers All Branches */ }
    const today = this._storeDay(new Date()), own = this._sppScope() === 'own', me = this.currentUser;
    const box = (id, label, html) => `<div><label for="${id}" style="font-size:12px">${label}</label>${html}</div>`;
    const load = 'onchange="App.loadSalespersonPerformanceReport()"';
    this.showModal(`
      <div class="modal" style="max-width:1200px;width:96vw">
        <div class="modal-header"><span class="modal-title">${own ? 'My Performance' : 'Salesperson Performance'}</span><button class="modal-close">✕</button></div>
        <div class="modal-body" style="max-height:68vh;overflow-y:auto">
          <div style="display:flex;gap:10px;margin-bottom:12px;flex-wrap:wrap;align-items:flex-end">
            ${box('spp-start', 'From', `<input type="date" id="spp-start" style="width:145px" ${load}>`)}
            ${box('spp-end', 'To', `<input type="date" id="spp-end" style="width:145px" ${load}>`)}
            ${box('spp-rep', 'Sales Representative', `<select id="spp-rep" style="width:200px" ${own ? 'disabled' : ''} ${load}></select>`)}
            ${box('spp-dept', 'Sales Category', `<select id="spp-dept" style="width:150px" ${load}><option value="">All Categories</option><option value="retail">Retail</option><option value="rental">Rental</option><option value="work_order">Repairs</option><option value="special_project">Special Projects</option></select>`)}
            ${box('spp-branch', 'Branch', `<select id="spp-branch" style="width:170px" ${load}><option value="">All Branches</option>${this._reportBranchOptions(branches)}<option value="none">No Branch</option></select>`)}
            ${box('spp-basis', 'Sales shown', `<select id="spp-basis" style="width:140px" ${load}><option value="total">Including GCT</option><option value="net">Excluding GCT</option></select>`)}
          </div>
          <div style="display:flex;gap:8px;margin-bottom:14px;flex-wrap:wrap">
            <button class="btn btn-outline btn-sm" id="spp-back" onclick="App._sppGoBack()">← Back</button>
            ${[['summary', 'Summary'], ['transactions', 'Transactions']].map(([v, l]) => `<button class="btn btn-sm" data-spp-view="${v}" onclick="App._sppGo({ view: '${v}' })">${l}</button>`).join('')}
          </div>
          <div id="rpt-modal-content" data-report-title="Salesperson Performance" data-report-landscape="1"></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-outline" onclick="App.printReport('rpt-modal-content')">🖨 Print</button>
          <button class="btn btn-outline" onclick="App._sppExport('csv')" title="The transactions for these filters">⬇ Transactions CSV</button>
          <button class="btn btn-primary" onclick="App._sppExport('xlsx')" title="Summary, sales by category and transactions, one sheet each">⬇ Export Excel</button>
          <button class="btn btn-secondary" onclick="App.closeModal()">Close</button>
        </div>
      </div>`);
    this._sppBack = state?.back || [];
    if (own) document.getElementById('spp-rep').add(new Option(`${me.first_name || ''} ${me.last_name || ''}`.trim() || me.username, me.id));
    else this._sppFillReps(this._sppStaff || []);
    this._sppSet(state?.at || { view: 'summary', start: `${today.slice(0, 7)}-01`, end: today, rep: own ? String(me.id) : '', dept: '', branch: '', basis: 'total' });
  },

  // The rep list comes with the figures, so it fills in once they arrive.
  _sppFillReps(staff) {
    const el = document.getElementById('spp-rep'), at = el.value;
    this._sppStaff = staff;
    const group = (label, list) => list.length ? `<optgroup label="${label}">${list.map(e => `<option value="${e.id}">${this.escapeAttr(e.name)}${e.active ? '' : ' (inactive)'}</option>`).join('')}</optgroup>` : '';
    el.innerHTML = `<option value="">Everyone</option><option value="salespeople">All Sales Representatives</option>${group('Sales representatives', staff.filter(e => e.is_salesperson))}${group('Other staff', staff.filter(e => !e.is_salesperson))}`;
    el.value = at;
    if (el.selectedIndex < 0) el.value = '';
  },

  _sppState() {
    const v = id => document.getElementById(id).value;
    return { view: this._sppView, start: v('spp-start'), end: v('spp-end'), rep: v('spp-rep'), repName: document.getElementById('spp-rep').selectedOptions[0]?.text, dept: v('spp-dept'), branch: v('spp-branch'), basis: v('spp-basis') };
  },

  _sppSet(s) {
    this._sppView = s.view;
    const rep = document.getElementById('spp-rep');
    // Someone who has left is only in the list once their figures are opened.
    if (![...rep.options].some(o => o.value === s.rep)) rep.add(new Option(s.repName || `Employee ${s.rep}`, s.rep));
    for (const k of ['start', 'end', 'rep', 'dept', 'branch', 'basis']) document.getElementById(`spp-${k}`).value = s[k];
    this.loadSalespersonPerformanceReport();
  },

  _sppGo(change) {
    const at = this._sppState();
    if (change.view === at.view && Object.keys(change).length === 1) return;
    this._sppBack.push(at);
    this._sppSet({ ...at, ...change });
  },

  _sppGoBack() { const s = this._sppBack.pop(); if (s) this._sppSet(s); },

  _sppQuery(extra = {}) {
    const s = this._sppState();
    return new URLSearchParams({ start: s.start, end: s.end, employee_id: s.rep, department: s.dept, branch_id: s.branch, basis: s.basis, ...extra });
  },

  _sppExport(format) {
    const s = this._sppState();
    if (!s.start || !s.end || s.end < s.start) { this.alert('Choose a start and end date', 'error'); return; }
    const a = document.createElement('a');
    a.href = `/api/reports/salesperson-performance/export?${this._sppQuery({ format })}`;
    a.download = '';
    document.body.appendChild(a); a.click(); a.remove();
  },

  // A sale opens over the report; Back to Report returns to the same place.
  async _sppOpenSale(id) {
    const state = { at: this._sppState(), back: this._sppBack };
    await this.viewTransaction(id);
    const body = document.querySelector('.modal-overlay .modal-body');
    if (!body) return;
    const b = document.createElement('button');
    b.className = 'btn btn-outline btn-sm'; b.style.marginBottom = '12px'; b.textContent = '← Back to Report';
    b.onclick = () => this.showSalespersonPerformanceReport(state);
    body.prepend(b);
  },

  async loadSalespersonPerformanceReport() {
    const content = document.getElementById('rpt-modal-content');
    if (!content || !document.getElementById('spp-start')) return;
    const s = this._sppState();
    document.getElementById('spp-back').style.display = this._sppBack.length ? '' : 'none';
    document.querySelectorAll('[data-spp-view]').forEach(b => { b.classList.toggle('btn-primary', b.dataset.sppView === s.view); b.classList.toggle('btn-outline', b.dataset.sppView !== s.view); });
    content.innerHTML = '<div class="empty-state"><p>Loading...</p></div>';
    // A slower answer for earlier filters must not replace the latest one.
    const seq = this._sppSeq = (this._sppSeq || 0) + 1;
    let d, error;
    if (!s.start || !s.end) error = new Error('Choose a start and end date');
    else {
      try { d = await this.api('GET', `/reports/salesperson-performance${s.view === 'transactions' ? '/transactions' : ''}?${this._sppQuery()}`); }
      catch(e) { error = e; }
    }
    if (seq !== this._sppSeq || !content.isConnected) return;
    if (error) { content.innerHTML = `<div class="empty-state"><p>${this.escapeAttr(error.message)}</p></div>`; return; }
    if (this._sppScope() !== 'own' && !this._sppStaff?.length) this._sppFillReps(d.staff);

    const day = date => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
    const title = ['Salesperson Performance', d.employee_id ? this.escapeAttr(d.rep_name) : '', d.department ? d.labels[d.department] : '', d.branch_id ? this.escapeAttr(d.branch_name) : '',
      s.start === s.end ? day(s.start) : `${day(s.start)} – ${day(s.end)}`].filter(Boolean).join(' — ');
    content.dataset.reportTitle = title;
    const ctx = {
      d, s, day, title,
      th: l => `<th style="text-align:right">${l}</th>`,
      td: (html, bold) => `<td class="${bold ? 'fw-600' : ''}" style="text-align:right;white-space:nowrap">${html}</td>`,
      link: (html, change) => `<a href="#" onclick="event.preventDefault();App._sppGo(${this.escapeAttr(JSON.stringify({ view: 'transactions', ...change }))})">${html}</a>`,
    };
    content.innerHTML = this._sppCardsHtml(ctx) + (s.view === 'transactions' ? this._sppTransactionsHtml(ctx) : this._sppSummaryHtml(ctx)) + this._sppNoteHtml();
  },

  _sppNoteHtml() {
    return `<p style="font-size:11px;color:var(--text-muted)">Sales are completed sales less refunds and credit notes, on the day each was processed. Voided sales, cancelled rentals and rental deposits are left out, and an exchange counts only its difference. A rental counts as one transaction; its return settlement only changes the value. Repairs are work order assessment fees, deposits and final payments as collected, each a transaction. Quotations are those made in the period, by the rep they belong to; converted are those that have since become a sale. A sale is credited to the salesperson, or whoever made it if none was picked; a rental or repair to the customer's salesperson, or whoever arranged it.</p>`;
  },

  _sppCardsHtml({ d, s }) {
    const t = d.totals;
    const money = n => this.fmt(n).replace(/\u00a0/g, ' ');
    const card = (label, value, sub = '') => `<div class="stat-card" style="min-width:0;padding:14px"><div class="stat-label">${label}</div><div class="stat-value" style="font-size:18px;line-height:1.25;overflow-wrap:anywhere">${value}</div>${sub ? `<div class="stat-sub">${sub}</div>` : ''}</div>`;
    return `<div class="stats-grid" id="spp-cards" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr));margin-bottom:16px">
      ${card('Quotations Created', t.quotes_created)}
      ${card('Converted', t.quotes_converted, t.conversion_rate === null ? '' : `${t.conversion_rate}% conversion rate`)}
      ${card('Sales Through Quotations', money(t.with_quote[s.basis]))}
      ${card('Sales Without Quotations', money(t.without_quote[s.basis]))}
      ${card('Total Sales', money(t[s.basis]), t.returns[s.basis] ? `after ${money(t.returns[s.basis])} returned` : '')}
      ${card('Transactions', t.transaction_count)}
    </div>`;
  },

  _sppSummaryHtml({ d, s, td, th, link }) {
    const key = s.basis, { departments: depts, labels } = d;
    const rows = [...d.reps, ...(d.reps.length > 1 ? [{ ...d.totals, name: 'Total', last: true }] : [])];
    if (!d.reps.length) return '<div class="empty-state"><p>No sales or quotations for these filters.</p></div>';
    const to = r => r.last || r.employee_id === null ? {} : { rep: String(r.employee_id), repName: r.name };
    // Sales with nobody credited have no filter of their own to open.
    const open = (r, html, more) => r.employee_id === null ? html : link(html, { ...to(r), ...more });
    const name = r => `<td class="fw-600">${open(r, this.escapeAttr(r.name))}${r.last || r.is_salesperson ? '' : '<div style="font-size:11px;font-weight:400;color:var(--text-muted)">Not a sales rep</div>'}</td>`;
    const line = (r, cells) => `<tr${r.last ? ' style="border-top:2px solid var(--border)"' : ''}>${name(r)}${cells}</tr>`;
    return `
      <div class="card" style="margin-bottom:16px">
        <div class="card-header"><span class="card-title">Summary</span><span style="font-size:12px;color:var(--text-muted)">Click a name for the transactions</span></div>
        <div class="table-wrap"><table class="report-compact" id="spp-summary">
          <thead><tr><th>Sales Representative</th>${['Quotations', 'Converted', 'Conversion', 'Through Quotations', 'Without Quotations', 'Total Sales', 'Transactions'].map(th).join('')}</tr></thead>
          <tbody>${rows.map(r => line(r, td(r.quotes_created, r.last) + td(r.quotes_converted, r.last) + td(r.conversion_rate === null ? '—' : `${r.conversion_rate}%`, r.last) + td(this.fmt(r.with_quote[key]), r.last) + td(this.fmt(r.without_quote[key]), r.last) + td(this.fmt(r[key]), true) + td(r.transaction_count, r.last))).join('')}</tbody>
        </table></div>
      </div>
      <div class="card" style="margin-bottom:16px">
        <div class="card-header"><span class="card-title">Sales by Category</span><span style="font-size:12px;color:var(--text-muted)">Value and number of transactions; click a figure for them</span></div>
        <div class="table-wrap"><table class="report-compact" id="spp-categories">
          <thead><tr><th>Sales Representative</th>${depts.map(k => th(labels[k]) + th('No.')).join('')}${th('Total Sales')}${th('No.')}</tr></thead>
          <tbody>${rows.map(r => line(r, depts.map(k => { const x = r.departments[k]; return td(x.transaction_count || x[key] ? open(r, this.fmt(x[key]), { dept: k }) : this.fmt(0), r.last) + td(x.transaction_count, r.last); }).join('') + td(this.fmt(r[key]), true) + td(r.transaction_count, true))).join('')}</tbody>
        </table></div>
      </div>`;
  },

  _sppTransactionsHtml({ d, s, day, title, td, th, link }) {
    const esc = v => this.escapeAttr(v ?? ''), { totals, labels, transactions: list, voided } = d;
    const table = (id, rows, last, foot = '') => `<div class="table-wrap"><table class="report-compact" id="${id}">
      <thead><tr><th>Date</th><th>Transaction #</th><th>Customer</th><th>Sales Rep</th><th>Category</th><th>Quotation</th><th>Status</th>${th(last)}</tr></thead>
      <tbody>${rows.map(r => `<tr><td style="white-space:nowrap">${day(r.date)}</td><td><a href="#" onclick="event.preventDefault();App._sppOpenSale(${Number(r.id)})">${esc(r.transaction_number)}</a></td><td>${esc(r.customer_name)}</td><td>${esc(r.sales_rep)}</td><td>${labels[r.department]}</td><td>${esc(r.quote_number || '—')}</td><td>${esc(r.status)}${r.void_reason ? `<div style="font-size:11px;color:var(--text-muted)">${esc(r.void_reason)}</div>` : ''}</td>${td(this.fmt(r[s.basis]), true)}</tr>`).join('')}${foot}</tbody>
    </table></div>`;
    const value = s.basis === 'net' ? 'Value excl. GCT' : 'Value incl. GCT';
    return `
      ${d.departments.length > 1 ? `<div class="card" style="margin-bottom:16px"><div class="card-header"><span class="card-title">By Category</span></div><div class="table-wrap"><table id="spp-split">
        <thead><tr><th>Category</th>${th('Sales')}${th('Transactions')}</tr></thead>
        <tbody>${d.departments.map(k => { const x = totals.departments[k]; return `<tr><td class="fw-600">${x.transaction_count || x[s.basis] ? link(labels[k], { dept: k }) : labels[k]}</td>${td(this.fmt(x[s.basis]))}${td(x.transaction_count)}</tr>`; }).join('')}
        <tr style="border-top:2px solid var(--border)"><td class="fw-600">Total</td>${td(this.fmt(totals[s.basis]), true)}${td(totals.transaction_count, true)}</tr></tbody></table></div></div>` : ''}
      ${!list.length ? '<div class="empty-state"><p>No sales for these filters.</p></div>' : `
      <div class="card" style="margin-bottom:16px">
        <div class="card-header"><span class="card-title">${title}</span>${d.cut ? `<span style="font-size:12px;color:var(--warning)">First ${list.length} shown; the totals and exports cover them all</span>` : ''}</div>
        ${table('spp-transactions', list, value, `<tr style="border-top:2px solid var(--border)"><td class="fw-600">Total</td><td class="fw-600">${totals.transaction_count} transaction${totals.transaction_count === 1 ? '' : 's'}</td><td></td><td></td><td></td><td></td><td></td>${td(this.fmt(totals[s.basis]), true)}</tr>`)}
      </div>`}
      ${voided.length ? `<div class="card" style="margin-bottom:16px"><div class="card-header"><span class="card-title">Voided and Cancelled</span><span style="font-size:12px;color:var(--text-muted)">Not included in any figure above</span></div>${table('spp-voided', voided, value)}</div>` : ''}`;
  },
});
