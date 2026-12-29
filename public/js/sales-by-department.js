// Reports → Sales by Branch & Department: summary, daily sales and the transactions behind them, one set of filters.
Object.assign(App, {
  // The filter boxes hold the state; _sbdView is the level shown and _sbdBack
  // the places Back returns to. A figure clicked anywhere narrows the filters
  // (_sbdGo) and opens the next level.
  async showSalesByDepartmentReport(state) {
    let branches = [];
    try { branches = await this.api('GET', '/branches'); } catch(e) { /* the filter just offers All Branches */ }
    const month = this._storeDay(new Date()).slice(0, 7);
    this.showModal(`
      <div class="modal" style="max-width:1150px;width:96vw">
        <div class="modal-header"><span class="modal-title">Sales by Branch &amp; Department</span><button class="modal-close">✕</button></div>
        <div class="modal-body" style="max-height:68vh;overflow-y:auto">
          <div style="display:flex;gap:10px;margin-bottom:12px;flex-wrap:wrap;align-items:flex-end">
            <div><label for="sbd-month" style="font-size:12px">Month</label><input type="month" id="sbd-month" style="width:160px" onchange="App._sbdPickMonth(this.value)"></div>
            <div><label for="sbd-start" style="font-size:12px">From</label><input type="date" id="sbd-start" style="width:145px" onchange="App.loadSalesByDepartmentReport()"></div>
            <div><label for="sbd-end" style="font-size:12px">To</label><input type="date" id="sbd-end" style="width:145px" onchange="App.loadSalesByDepartmentReport()"></div>
            <div><label for="sbd-branch" style="font-size:12px">Branch</label><select id="sbd-branch" style="width:180px" onchange="App.loadSalesByDepartmentReport()"><option value="">All Branches</option>${this._reportBranchOptions(branches)}<option value="none">No Branch</option></select></div>
            <div><label for="sbd-dept" style="font-size:12px">Department</label><select id="sbd-dept" style="width:160px" onchange="App.loadSalesByDepartmentReport()"><option value="">All Departments</option><option value="retail">Retail</option><option value="rental">Rental</option><option value="work_order">Repairs</option><option value="special_project">Special Projects</option></select></div>
            <div><label for="sbd-basis" style="font-size:12px">Sales shown</label><select id="sbd-basis" style="width:150px" onchange="App.loadSalesByDepartmentReport()"><option value="total">Including GCT</option><option value="net">Excluding GCT</option></select></div>
          </div>
          <div style="display:flex;gap:8px;margin-bottom:14px;flex-wrap:wrap">
            <button class="btn btn-outline btn-sm" id="sbd-back" onclick="App._sbdGoBack()">← Back</button>
            ${[['summary', 'Summary'], ['daily', 'Daily Sales'], ['transactions', 'Transactions']].map(([v, l]) => `<button class="btn btn-sm" data-sbd-view="${v}" onclick="App._sbdGo({ view: '${v}' })">${l}</button>`).join('')}
          </div>
          <div id="rpt-modal-content" data-report-title="Sales by Branch &amp; Department" data-report-landscape="1"></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-outline" onclick="App.printReport('rpt-modal-content')">🖨 Print</button>
          <button class="btn btn-outline" onclick="App._sbdExportCsv()">⬇ Export CSV</button>
          <button class="btn btn-primary" onclick="App._sbdExport('xlsx')" title="Summary, daily averages, daily sales and transactions, one sheet each">⬇ Export Excel</button>
          <button class="btn btn-secondary" onclick="App.closeModal()">Close</button>
        </div>
      </div>`);
    this._sbdBack = state?.back || [];
    this._sbdSet(state?.at || { view: 'summary', start: `${month}-01`, end: this._sbdMonthEnd(month), branch: '', dept: '', basis: 'total' });
  },

  _sbdMonthEnd(month) {
    const [y, m] = month.split('-').map(Number);
    return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  },

  _sbdPickMonth(month) {
    if (!month) return;
    document.getElementById('sbd-start').value = `${month}-01`;
    document.getElementById('sbd-end').value = this._sbdMonthEnd(month);
    this.loadSalesByDepartmentReport();
  },

  _sbdState() {
    const v = id => document.getElementById(id).value;
    return { view: this._sbdView, start: v('sbd-start'), end: v('sbd-end'), branch: v('sbd-branch'), branchName: document.getElementById('sbd-branch').selectedOptions[0]?.text, dept: v('sbd-dept'), basis: v('sbd-basis') };
  },

  _sbdSet(s) {
    this._sbdView = s.view;
    const branch = document.getElementById('sbd-branch');
    // A closed branch is only in the list once its figures are opened.
    if (![...branch.options].some(o => o.value === s.branch)) branch.add(new Option(s.branchName || `Branch ${s.branch}`, s.branch));
    for (const [id, k] of [['sbd-start', 'start'], ['sbd-end', 'end'], ['sbd-branch', 'branch'], ['sbd-dept', 'dept'], ['sbd-basis', 'basis']]) document.getElementById(id).value = s[k];
    this.loadSalesByDepartmentReport();
  },

  _sbdGo(change) {
    const at = this._sbdState();
    if (change.view === at.view && Object.keys(change).length === 1) return;
    this._sbdBack.push(at);
    this._sbdSet({ ...at, ...change });
  },

  _sbdGoBack() { const s = this._sbdBack.pop(); if (s) this._sbdSet(s); },

  _sbdQuery(extra = {}) {
    const s = this._sbdState();
    return new URLSearchParams({ start: s.start, end: s.end, branch_id: s.branch, department: s.dept, basis: s.basis, ...extra });
  },

  _sbdExport(format) {
    const s = this._sbdState();
    if (!s.start || !s.end || s.end < s.start) { this.alert('Choose a start and end date', 'error'); return; }
    const a = document.createElement('a');
    a.href = `/api/reports/sales-by-department/export?${this._sbdQuery({ format })}`;
    a.download = '';
    document.body.appendChild(a); a.click(); a.remove();
  },

  // The transactions list on screen can be cut short, so its CSV comes from the server.
  _sbdExportCsv() { if (this._sbdView === 'transactions') this._sbdExport('csv'); else this.exportReportCsv('rpt-modal-content'); },

  // A sale opens over the report; Back to Report returns to the same place.
  async _sbdOpenSale(id) {
    const state = { at: this._sbdState(), back: this._sbdBack };
    await this.viewTransaction(id);
    const body = document.querySelector('.modal-overlay .modal-body');
    if (!body) return;
    const b = document.createElement('button');
    b.className = 'btn btn-outline btn-sm'; b.style.marginBottom = '12px'; b.textContent = '← Back to Report';
    b.onclick = () => this.showSalesByDepartmentReport(state);
    body.prepend(b);
  },

  async loadSalesByDepartmentReport() {
    const content = document.getElementById('rpt-modal-content');
    if (!content || !document.getElementById('sbd-start')) return;
    const s = this._sbdState();
    const wholeMonth = s.start.endsWith('-01') && s.end === this._sbdMonthEnd(s.start.slice(0, 7));
    document.getElementById('sbd-month').value = wholeMonth ? s.start.slice(0, 7) : '';
    document.getElementById('sbd-back').style.display = this._sbdBack.length ? '' : 'none';
    document.querySelectorAll('[data-sbd-view]').forEach(b => { b.classList.toggle('btn-primary', b.dataset.sbdView === s.view); b.classList.toggle('btn-outline', b.dataset.sbdView !== s.view); });
    content.innerHTML = '<div class="empty-state"><p>Loading...</p></div>';
    // A slower answer for earlier filters must not replace the latest one.
    const seq = this._sbdSeq = (this._sbdSeq || 0) + 1;
    let d, error;
    if (!s.start || !s.end) error = new Error('Choose a start and end date');
    else {
      try { d = await this.api('GET', `/reports/sales-by-department${s.view === 'transactions' ? '/transactions' : ''}?${this._sbdQuery()}`); }
      catch(e) { error = e; }
    }
    if (seq !== this._sbdSeq || !content.isConnected) return;
    if (error) { content.innerHTML = `<div class="empty-state"><p>${this.escapeAttr(error.message)}</p></div>`; return; }

    const day = (date, opts) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC', ...opts });
    const period = wholeMonth ? day(s.start, { month: 'long', day: undefined, year: 'numeric' })
      : s.start === s.end ? day(s.start, { year: 'numeric' }) : `${day(s.start, { year: 'numeric' })} – ${day(s.end, { year: 'numeric' })}`;
    const name = { summary: 'Sales by Branch &amp; Department', daily: 'Daily Sales', transactions: 'Transactions' }[s.view];
    const title = [name, this.escapeAttr(d.branch_name), d.department ? d.labels[d.department] : '', period].filter(Boolean).join(' — ');
    content.dataset.reportTitle = title;
    const ctx = {
      d, s, day, wholeMonth, title, key: s.basis,
      gct: s.basis === 'net' ? 'excluding GCT' : 'including GCT',
      th: l => `<th style="text-align:right">${l}</th>`,
      td: (html, bold) => `<td class="${bold ? 'fw-600' : ''}" style="text-align:right;white-space:nowrap">${html}</td>`,
      // A figure that opens the sales behind it; nothing to open when there are none.
      drill: (fig, change) => fig.transaction_count ? `<a href="#" onclick="event.preventDefault();App._sbdGo(${this.escapeAttr(JSON.stringify({ view: 'transactions', ...change }))})">${this.fmt(fig[s.basis])}</a>` : this.fmt(fig[s.basis]),
    };
    content.innerHTML = this[{ summary: '_sbdSummaryHtml', daily: '_sbdDailyHtml', transactions: '_sbdTransactionsHtml' }[s.view]](ctx);
  },

  _sbdNote(gct, more = '') {
    return `<p style="font-size:11px;color:var(--text-muted)">Completed sales${gct ? `, ${gct}` : ''}, before returns. Rental leaves out refundable security deposits. Repairs are work orders: assessment fees, deposits and final payments as collected.${more}</p>`;
  },

  _sbdSummaryHtml({ d, s, title, key, gct, th, td, drill }) {
    const { departments, branches, totals, labels } = d;
    const esc = v => this.escapeAttr(v ?? '');
    const colors = { retail: 'blue', rental: 'orange', work_order: 'purple', special_project: 'green' };
    const pct = (part, whole) => whole ? (part / whole * 100).toFixed(1) + '%' : '—';
    // Intl puts a non-breaking space after the currency code ("JMD 868,049.85"),
    // so a big total can't wrap and spills out of a narrow card — let it break there.
    const money = n => this.fmt(n).replace(/\u00a0/g, ' ');
    const avg = (n, days) => this.fmt(days ? n / days : 0);
    const go = b => `App._sbdGo(${esc(JSON.stringify({ view: 'daily', branch: b.branch_id == null ? 'none' : String(b.branch_id), branchName: b.branch_name }))})`;
    const to = b => ({ branch: b.branch_id == null ? 'none' : String(b.branch_id), branchName: b.branch_name });
    const heads = departments.map(k => th(labels[k])).join('');
    const all = !d.branch_id;
    return `
      <div class="stats-grid" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr));margin-bottom:18px">
        <div class="stat-card" style="grid-column:1/-1;min-width:0"><div class="stat-label">Total Sales (${gct})</div><div class="stat-value" style="font-size:24px;overflow-wrap:anywhere">${money(totals[key])}</div><div class="stat-sub">${totals.transaction_count} transactions</div></div>
        ${departments.map(k => `<div class="stat-card ${colors[k]}" style="min-width:0;padding:14px"><div class="stat-label">${labels[k]}</div><div class="stat-value" style="font-size:18px;line-height:1.25;overflow-wrap:anywhere">${money(totals.departments[k][key])}</div><div class="stat-sub">${pct(totals.departments[k][key], totals[key])} of total</div></div>`).join('')}
      </div>
      <div class="card" style="margin-bottom:16px">
        <div class="card-header"><span class="card-title">By Branch</span><span style="font-size:12px;color:var(--text-muted)">Click a branch for its daily sales, or a figure for its transactions</span></div>
        <div class="table-wrap"><table id="sbd-by-branch">
          <thead><tr><th>Branch</th>${heads}${th('Branch Total')}</tr></thead>
          <tbody>${branches.map(b => `<tr><td class="fw-600"><a href="#" onclick="event.preventDefault();${go(b)}">${esc(b.branch_name)}</a></td>${departments.map(k => td(drill(b.departments[k], { ...to(b), dept: k }))).join('')}${td(drill(b, to(b)), true)}</tr>`).join('')}
          ${all ? `<tr style="border-top:2px solid var(--border)"><td class="fw-600"><a href="#" onclick="event.preventDefault();App._sbdGo({ view: 'daily' })">All Branches</a></td>${departments.map(k => td(drill(totals.departments[k], { dept: k }), true)).join('')}${td(drill(totals, {}), true)}</tr>` : ''}</tbody>
        </table></div>
      </div>
      <div class="card" style="margin-bottom:16px">
        <div class="card-header"><span class="card-title">Daily Average (${gct})</span><span style="font-size:12px;color:var(--text-muted)">Over ${d.day_count} day${d.day_count === 1 ? '' : 's'}${s.end > d.today ? ' to date' : ''}</span></div>
        <div class="table-wrap"><table id="sbd-average">
          <thead><tr><th>Branch</th>${heads}${th('Total per Day')}${th('Days with Sales')}${th('Avg per Day with Sales')}</tr></thead>
          <tbody>${[...branches, ...(all ? [{ ...totals, branch_name: 'All Branches', last: true }] : [])].map(b => `<tr${b.last ? ' style="border-top:2px solid var(--border)"' : ''}><td class="fw-600">${esc(b.branch_name)}</td>${departments.map(k => td(avg(b.departments[k][key], d.day_count), b.last)).join('')}${td(avg(b[key], d.day_count), true)}${td(b.days_with_sales)}${td(avg(b[key], b.days_with_sales))}</tr>`).join('')}</tbody>
        </table></div>
      </div>
      ${branches.map(b => `
      <div class="card" style="margin-bottom:16px">
        <div class="card-header"><span class="card-title">${esc(b.branch_name)} — ${this.fmt(b[key])}</span></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Department</th>${th('Transactions')}${th('GCT')}${th('Sales')}${th('% of Branch')}</tr></thead>
          <tbody>${departments.map(k => { const x = b.departments[k]; return `<tr><td class="fw-600">${labels[k]}</td>${td(x.transaction_count)}${td(this.fmt(x.tax))}${td(this.fmt(x[key]))}${td(pct(x[key], b[key]))}</tr>`; }).join('')}
          <tr style="border-top:2px solid var(--border)"><td class="fw-600">Branch Total</td>${td(b.transaction_count, true)}${td(this.fmt(b.tax), true)}${td(this.fmt(b[key]), true)}<td></td></tr></tbody>
        </table></div>
      </div>`).join('')}
      ${this._sbdNote(gct, ' Every selling branch is listed, with or without sales. Warehouses and rental yards appear only if they have some.')}`;
  },

  _sbdDailyHtml({ d, day, wholeMonth, title, gct, th, td, drill }) {
    const { departments, labels, totals } = d;
    const blank = td('');
    return `
      <div class="card" style="margin-bottom:16px">
        <div class="card-header"><span class="card-title">${title}</span><span style="font-size:12px;color:var(--text-muted)">Click a date or a figure for its transactions</span></div>
        <div class="table-wrap"><table id="sbd-daily-table">
          <thead><tr><th>Date</th>${departments.map(k => th(labels[k])).join('')}${th('Total Sales')}</tr></thead>
          <tbody>${d.days.map(r => {
            const label = day(r.date, d.start.slice(0, 4) === d.end.slice(0, 4) ? {} : { year: 'numeric' });
            const on = { start: r.date, end: r.date };
            // Dates still to come are left blank rather than shown as no sales.
            if (r.date > d.today && !r.transaction_count) return `<tr><td class="fw-600" style="white-space:nowrap">${label}</td>${blank.repeat(departments.length + 1)}</tr>`;
            return `<tr><td class="fw-600" style="white-space:nowrap">${r.transaction_count ? `<a href="#" onclick="event.preventDefault();App._sbdGo({ view: 'transactions', start: '${r.date}', end: '${r.date}' })">${label}</a>` : label}</td>${departments.map(k => td(drill(r.departments[k], { ...on, dept: k }))).join('')}${td(drill(r, on), true)}</tr>`;
          }).join('')}
          <tr style="border-top:2px solid var(--border)"><td class="fw-600">${wholeMonth ? 'Monthly Total' : 'Total'}</td>${departments.map(k => td(drill(totals.departments[k], { dept: k }), true)).join('')}${td(drill(totals, {}), true)}</tr></tbody>
        </table></div>
      </div>
      ${this._sbdNote(gct)}`;
  },

  _sbdTransactionsHtml({ d, day, title, td, th }) {
    const { totals, transactions: list, labels } = d;
    const esc = v => this.escapeAttr(v ?? '');
    return `
      <div class="stats-grid" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr));margin-bottom:16px">
        ${[['Transactions', totals.transaction_count], ['Sales excl. GCT', this.fmt(totals.net)], ['GCT', this.fmt(totals.tax)], ['Total incl. GCT', this.fmt(totals.total)]].map(([l, v]) => `<div class="stat-card" style="min-width:0;padding:14px"><div class="stat-label">${l}</div><div class="stat-value" style="font-size:18px;overflow-wrap:anywhere">${v}</div></div>`).join('')}
      </div>
      ${!list.length ? '<div class="empty-state"><p>No completed sales for these filters.</p></div>' : `
      <div class="card" style="margin-bottom:16px">
        <div class="card-header"><span class="card-title">${title}</span>${list.length < totals.transaction_count ? `<span id="sbd-cut" style="font-size:12px;color:var(--warning)">First ${list.length} of ${totals.transaction_count} shown; the totals and exports cover them all</span>` : ''}</div>
        <div class="table-wrap"><table id="sbd-transactions">
          <thead><tr><th>Date</th><th>Transaction #</th><th>Customer</th><th>Sales Rep</th><th>Branch</th><th>Department</th>${th('Excl. GCT')}${th('GCT')}${th('Incl. GCT')}</tr></thead>
          <tbody>${list.map(r => `<tr><td style="white-space:nowrap">${day(r.date, { year: 'numeric' })}</td><td><a href="#" onclick="event.preventDefault();App._sbdOpenSale(${Number(r.id)})">${esc(r.transaction_number)}</a></td><td>${esc(r.customer_name)}</td><td>${esc(r.sales_rep || '—')}</td><td>${esc(r.branch_name)}</td><td>${labels[r.department]}</td>${td(this.fmt(r.net))}${td(this.fmt(r.tax))}${td(this.fmt(r.total), true)}</tr>`).join('')}
          <tr style="border-top:2px solid var(--border)"><td class="fw-600">Total</td><td class="fw-600">${totals.transaction_count} transaction${totals.transaction_count === 1 ? '' : 's'}</td><td></td><td></td><td></td><td></td>${td(this.fmt(totals.net), true)}${td(this.fmt(totals.tax), true)}${td(this.fmt(totals.total), true)}</tr></tbody>
        </table></div>
      </div>`}
      ${this._sbdNote('', ' Sales Rep is who the sale is credited to: the salesperson, or whoever made the sale if none was picked.')}`;
  },
});
