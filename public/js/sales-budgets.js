// Reports → Sales Budget & Performance: budgets against actual sales, the transactions behind them, entering and importing budgets, revision history.
Object.assign(App, {
  // The filter boxes hold the state; _sbTab is the tab shown and _sbBack the
  // places Back returns to. Clicking a name or figure narrows the filters.
  // Unsaved budget amounts wait in _sbEdits until Save, whatever is on screen.
  async showSalesBudgets(state) {
    let setup;
    try { setup = await this.api('GET', '/sales-budgets'); } catch(e) { this.alert(e.message, 'error'); return; }
    this._sbSetup = setup;
    const esc = v => this.escapeAttr(v ?? '');
    const opts = (list, all) => `<option value="">${all}</option>${list.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}`;
    const field = (id, label, html) => `<div><label for="${id}" style="font-size:12px">${label}</label>${html}</div>`;
    const reload = 'onchange="App.loadSalesBudgets()"';
    this.showModal(`
      <div class="modal" style="max-width:1250px;width:97vw">
        <div class="modal-header"><span class="modal-title">Sales Budget &amp; Performance</span><button class="modal-close">✕</button></div>
        <div class="modal-body" style="max-height:68vh;overflow-y:auto">
          <div style="display:flex;gap:8px;margin-bottom:14px;flex-wrap:wrap">
            ${[['performance', 'Budget vs Actual'], ['transactions', 'Transactions'], ['budgets', setup.can_edit ? 'Set Budgets' : 'Budgets'], ['history', 'Revision History']].map(([v, l]) => `<button class="btn btn-sm" data-sb-tab="${v}" onclick="App._sbTabTo('${v}')">${l}</button>`).join('')}
          </div>
          <div id="sb-filters" style="display:flex;gap:10px;margin-bottom:12px;flex-wrap:wrap;align-items:flex-end">
            <button class="btn btn-outline btn-sm" id="sb-back" onclick="App._sbGoBack()">← Back</button>
            ${field('sb-period', 'Period', `<select id="sb-period" style="width:130px" onchange="App._sbPickPeriod(this.value)">${['Today', 'This month', 'Last month', 'This quarter', 'This year', 'Next year', 'Custom'].map(p => `<option>${p}</option>`).join('')}</select>`)}
            ${field('sb-start', 'From', `<input type="date" id="sb-start" style="width:140px" ${reload}>`)}
            ${field('sb-end', 'To', `<input type="date" id="sb-end" style="width:140px" ${reload}>`)}
            ${field('sb-group', 'Show by', `<select id="sb-group" style="width:100px" ${reload}><option value="day">Day</option><option value="month">Month</option><option value="quarter">Quarter</option><option value="year">Year</option></select>`)}
            ${field('sb-section', 'Department', `<select id="sb-section" style="width:160px" ${reload}>${opts([['sales', 'Sales Department'], ['branch_ops', 'Branch Operations']], 'All')}</select>`)}
            ${field('sb-branch', 'Branch', `<select id="sb-branch" style="width:150px" ${reload}>${opts([...setup.branches.map(b => [b.id, b.name]), ['none', 'No Branch']], 'All')}</select>`)}
            ${field('sb-category', 'Revenue category', `<select id="sb-category" style="width:140px" ${reload}>${opts(Object.entries(setup.categories), 'All')}</select>`)}
            ${field('sb-rep', 'Sales rep', `<select id="sb-rep" style="width:160px" ${reload}>${opts(setup.reps.map(r => [r.id, r.name + (r.active ? '' : ' (inactive)')]), 'All')}</select>`)}
          </div>
          <div id="rpt-modal-content" data-report-title="Sales Budget &amp; Performance" data-report-landscape="1"></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-outline" data-sb-report onclick="App.printReport('rpt-modal-content')">🖨 Print</button>
          <button class="btn btn-primary" data-sb-report onclick="App._sbDownload('export')" title="Budget vs actual, every breakdown, the detail and the transactions, one sheet each">⬇ Export Excel</button>
          <button class="btn btn-secondary" onclick="App._sbClose()">Close</button>
        </div>
      </div>`);
    // ✕ asks about unsaved amounts too: caught before the window's own handler.
    document.querySelector('.modal-overlay').addEventListener('click', e => { if (e.target.closest('.modal-close') && !this._sbLeaveOk()) e.stopPropagation(); }, true);
    this._sbEdits = state?.edits || new Map();
    this._sbBack = state?.back || [];
    const year = this._storeDay(new Date()).slice(0, 4);
    this._sbSet(state?.at || { tab: 'performance', start: `${year}-01-01`, end: `${year}-12-31`, group: 'month', section: '', branch: '', category: '', rep: '' });
  },

  _sbClose() { if (this._sbLeaveOk()) this.closeModal(); },
  _sbLeaveOk() {
    if (!this._sbEdits?.size) return true;
    if (!confirm(`${this._sbEdits.size} budget change${this._sbEdits.size === 1 ? ' has' : 's have'} not been saved. Leave without saving?`)) return false;
    this._sbEdits = new Map();
    return true;
  },

  _sbPickPeriod(p) {
    const today = this._storeDay(new Date()), [y, m] = today.split('-').map(Number);
    const iso = (yy, mm, d) => new Date(Date.UTC(yy, mm, d)).toISOString().slice(0, 10), q = Math.floor((m - 1) / 3) * 3;
    const range = { Today: [today, today, 'day'], 'This month': [iso(y, m - 1, 1), iso(y, m, 0), 'day'], 'Last month': [iso(y, m - 2, 1), iso(y, m - 1, 0), 'day'],
      'This quarter': [iso(y, q, 1), iso(y, q + 3, 0), 'month'], 'This year': [iso(y, 0, 1), iso(y, 11, 31), 'month'], 'Next year': [iso(y + 1, 0, 1), iso(y + 1, 11, 31), 'month'] }[p];
    this._sbPeriods = range ? { p, start: range[0], end: range[1] } : null;
    if (!range) return;
    document.getElementById('sb-start').value = range[0];
    document.getElementById('sb-end').value = range[1];
    document.getElementById('sb-group').value = range[2];
    this.loadSalesBudgets();
  },

  _sbFields: { start: 'sb-start', end: 'sb-end', group: 'sb-group', section: 'sb-section', branch: 'sb-branch', category: 'sb-category', rep: 'sb-rep' },
  _sbState() { return { tab: this._sbTab, ...Object.fromEntries(Object.entries(this._sbFields).map(([k, id]) => [k, document.getElementById(id).value])) }; },
  _sbSet(s) {
    this._sbTab = s.tab;
    for (const [k, id] of Object.entries(this._sbFields)) document.getElementById(id).value = s[k];
    this.loadSalesBudgets();
  },
  _sbGo(change) {
    const at = this._sbState();
    this._sbBack.push(at);
    this._sbSet({ ...at, ...change });
  },
  _sbTabTo(tab) { if (tab !== this._sbTab) this._sbSet({ ...this._sbState(), tab }); },
  _sbGoBack() { const s = this._sbBack.pop(); if (s) this._sbSet(s); },
  // Clicking a period opens it a step finer.
  _sbOpenPeriod(start, end) { this._sbGo({ start, end, group: { year: 'quarter', quarter: 'month', month: 'day', day: 'day' }[this._sbState().group] }); },

  _sbQuery() {
    const s = this._sbState();
    return new URLSearchParams({ start: s.start, end: s.end, group: s.group, section: s.section, branch_id: s.branch, category: s.category, employee_id: s.rep });
  },
  _sbDownload(what, params) {
    const a = document.createElement('a');
    a.href = `/api/sales-budgets/${what}?${params || this._sbQuery()}`;
    a.download = '';
    document.body.appendChild(a); a.click(); a.remove();
  },

  async loadSalesBudgets() {
    const content = document.getElementById('rpt-modal-content');
    if (!content || !document.getElementById('sb-start')) return;
    const s = this._sbState(), report = s.tab === 'performance' || s.tab === 'transactions';
    document.querySelectorAll('[data-sb-tab]').forEach(b => { b.classList.toggle('btn-primary', b.dataset.sbTab === s.tab); b.classList.toggle('btn-outline', b.dataset.sbTab !== s.tab); });
    document.querySelectorAll('[data-sb-report]').forEach(b => { b.style.display = report ? '' : 'none'; });
    document.getElementById('sb-filters').style.display = report ? 'flex' : 'none';
    document.getElementById('sb-back').style.display = this._sbBack.length ? '' : 'none';
    document.getElementById('sb-period').value = this._sbPeriodName(s);
    content.innerHTML = '<div class="empty-state"><p>Loading...</p></div>';
    // A slower answer for earlier filters must not replace the latest one.
    const seq = this._sbSeq = (this._sbSeq || 0) + 1;
    try {
      let html;
      if (s.tab === 'budgets') { await this._sbLoadYear(this._sbYear || this._storeDay(new Date()).slice(0, 4)); html = this._sbBudgetsHtml(); }
      else if (s.tab === 'history') html = await this._sbHistoryHtml();
      else {
        if (!s.start || !s.end) throw new Error('Choose a start and end date');
        const d = await this.api('GET', `/sales-budgets/${s.tab === 'transactions' ? 'transactions' : 'report'}?${this._sbQuery()}`);
        if (seq === this._sbSeq) content.dataset.reportTitle = `Sales Budget &amp; Performance — ${this.escapeAttr(d.scope)} — ${this._sbDay(d.start)} to ${this._sbDay(d.end)}`;
        html = s.tab === 'transactions' ? this._sbTransactionsHtml(d) : this._sbPerformanceHtml(d);
      }
      if (seq === this._sbSeq && content.isConnected) content.innerHTML = html;
    } catch(e) {
      if (seq === this._sbSeq && content.isConnected) content.innerHTML = `<div class="empty-state"><p style="white-space:pre-line">${this.escapeAttr(e.message)}</p></div>`;
    }
  },

  _sbPeriodName(s) {
    const p = this._sbPeriods;
    if (p && p.start === s.start && p.end === s.end) return p.p;
    const y = this._storeDay(new Date()).slice(0, 4);
    return s.start === `${y}-01-01` && s.end === `${y}-12-31` ? 'This year' : 'Custom';
  },
  _sbDay(d) { return new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }); },
  // Accounting style: a shortfall reads ($10,000,000.00).
  _sbSigned(n) { return n < 0 ? `(${this.fmt(-n)})` : this.fmt(n); },
  _sbStatus(x) {
    const s = { met: ['badge-success', '▲ On target'], close: ['badge-warning', '● Within 10%'], below: ['badge-danger', '▼ Below target'] }[x.status];
    return s ? `<span class="badge-pill ${s[0]}" style="white-space:nowrap">${s[1]}</span>` : '<span style="color:var(--text-muted)">—</span>';
  },

  _sbPerformanceHtml(d) {
    const esc = v => this.escapeAttr(v ?? ''), muted = t => `<span style="color:var(--text-muted)">${t}</span>`;
    const pct = n => n === null ? '—' : `${n}%`, t = d.total;
    const th = l => `<th style="text-align:right">${l}</th>`, td = (h, b) => `<td class="${b ? 'fw-600' : ''}" style="text-align:right;white-space:nowrap">${h}</td>`;
    const tint = n => n >= 0 ? '#2E7D32' : '#C62828';
    const card = (label, value, sub, badge = '') => `<div class="stat-card" style="min-width:0;padding:14px"><div class="stat-label">${label}</div><div class="stat-value" style="font-size:18px;line-height:1.25;overflow-wrap:anywhere">${value}</div><div class="stat-sub">${sub}</div>${badge ? `<div style="margin-top:6px">${badge}</div>` : ''}</div>`;
    const money = n => this._sbSigned(n).replace(/\u00a0/g, ' ');
    const toDate = (label, x) => card(label, money(x.actual), `of ${money(x.budget)} budget${x.achievement === null ? '' : ` · ${pct(x.achievement)}`}<br>${x.variance >= 0 ? 'Ahead by' : 'Behind by'} ${this.fmt(Math.abs(x.variance)).replace(/\u00a0/g, ' ')}`, this._sbStatus(x));
    const cells = (x, bold, drill) => {
      const future = x.state === 'future';
      const actual = future ? muted('—') : x.sales || x.actual ? `<a href="#" onclick="event.preventDefault();App._sbGo(${esc(JSON.stringify({ tab: 'transactions', ...drill }))})">${this._sbSigned(x.actual)}</a>` : this._sbSigned(x.actual);
      const v = future || (!x.budget && !x.actual) ? null : x.variance;
      return td(this.fmt(x.budget), bold) + td(actual, bold) + td(v === null ? muted('—') : `<span style="color:${tint(v)}">${this._sbSigned(v)}</span>`, bold)
        + `<td>${v === null || !x.budget ? muted('—') : x.state === 'current' && v < 0 ? 'Still open' : v >= 0 ? 'Favourable' : 'Unfavourable'}</td>` + td(pct(x.achievement), bold) + `<td>${this._sbStatus(x)}</td>`;
    };
    const table = (id, title, first, rows, open, drill, hint) => `
      <div class="card" style="margin-bottom:16px">
        <div class="card-header"><span class="card-title">${title}</span><span style="font-size:12px;color:var(--text-muted)">${hint}</span></div>
        <div class="table-wrap"><table id="${id}">
          <thead><tr><th>${first}</th>${th('Budgeted Sales')}${th('Actual Sales')}${th('Variance')}<th>Variance Is</th>${th('Achievement %')}<th>Status</th></tr></thead>
          <tbody>${rows.map(r => `<tr><td class="fw-600">${open(r) ? `<a href="#" onclick="event.preventDefault();${esc(open(r))}">${esc(r.label)}</a>` : esc(r.label)}</td>${cells(r, false, drill(r))}</tr>`).join('')}
          <tr style="border-top:2px solid var(--border)"><td class="fw-600">Total</td>${cells(t, true, {})}</tr></tbody>
        </table></div>
      </div>`;
    const go = o => `App._sbGo(${JSON.stringify(o)})`;
    const rep = r => r.id > 0 ? { rep: String(r.id) } : null;
    const breakdowns = [
      ['section', 'By Department', 'Department', r => ({ section: r.id })],
      ['branch', 'By Store and Sales Department', 'Store', r => r.id === 0 ? { section: 'sales' } : { branch: r.id === null ? 'none' : String(r.id) }],
      ['category', 'By Revenue Category', 'Revenue Category', r => ({ category: r.id })],
      ['rep', 'By Sales Representative', 'Sales Representative', r => rep(r) || (r.id === 0 ? { section: 'branch_ops' } : null)],
    ];
    const needed = t.state === 'past' ? ['Period over', t.variance < 0 ? `Ended ${this.fmt(-t.variance).replace(/\u00a0/g, ' ')} short` : 'Budget reached']
      : d.daily_required ? [money(d.daily_required), `a day for ${d.days_left} day${d.days_left === 1 ? '' : 's'}, today included`] : t.budget ? ['Nothing more', 'Budget reached'] : ['—', 'No budget set'];
    return `
      <p class="fw-600" style="margin-bottom:10px;font-size:15px">${esc(d.scope)} · ${this._sbDay(d.start)} to ${this._sbDay(d.end)}</p>
      <div class="stats-grid" style="grid-template-columns:repeat(auto-fit,minmax(300px,1fr));margin-bottom:16px">
        ${card('Budget for the Period', money(t.budget), t.state === 'current' ? `${money(t.budget_to_date)} of it to date` : t.state === 'future' ? 'Not started yet' : 'Whole period')}
        ${card('Actual Sales', money(t.actual), `${pct(t.achievement)} of budget${t.returned ? `<br>after ${this.fmt(t.returned).replace(/\u00a0/g, ' ')} returned` : ''}`, this._sbStatus(t))}
        ${card('Still Needed', money(d.outstanding), t.budget ? 'to reach the budget' : 'No budget set')}
        ${card('Average Needed per Day', ...needed)}
        ${toDate('Month to Date', d.mtd)}
        ${toDate('Year to Date', d.ytd)}
      </div>
      ${this._sbChart(d)}
      ${table('sb-periods', 'Budget vs Actual', 'Reporting Period', d.periods, r => d.group === 'day' ? '' : `App._sbOpenPeriod('${r.start}', '${r.end}')`, r => ({ start: r.start, end: r.end }), 'Click a period to open it, or actual sales for the transactions')}
      ${breakdowns.filter(([k]) => d.by[k]).map(([k, title, first, f]) => table(`sb-by-${k}`, title, first, d.by[k], r => { const c = f(r); return c ? go(c) : ''; }, r => f(r) || {}, 'Click a name to drill into it')).join('')}
      <p style="font-size:11px;color:var(--text-muted)">Budgets and actual sales both exclude GCT. Actual sales are completed sales less refunds and credit notes, without rental security deposits; they update as sales are completed. Part of a month counts its share of the budget by calendar day. Status compares sales so far with the budget up to today: ▲ 100% or more, ● 90% to 99.9%, ▼ below 90%. The Sales Department is everyone marked as a Salesperson, whichever branch they sell at. Its budget and sales are separate from the stores', so a store shows only sales not credited to a salesperson, and nothing is counted twice. Sales reps' budgets are part of the Sales Department's.</p>`;
  },

  // Budget and actual columns side by side; the tables under it hold every figure.
  _sbChart(d) {
    let bars = d.periods;
    if (bars.length > 31) {
      const months = new Map();
      for (const p of bars) {
        const k = p.start.slice(0, 7), m = months.get(k) || { label: new Date(`${k}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }), budget: 0, actual: 0, state: 'future' };
        m.budget += p.budget; m.actual += p.actual; if (p.state !== 'future') m.state = p.state;
        months.set(k, m);
      }
      bars = [...months.values()];
    }
    const top = Math.max(...bars.map(b => Math.max(b.budget, b.actual)), 0);
    if (!top) return '';
    const W = 1100, H = 250, L = 62, B = 26, T = 10, plot = H - B - T;
    const mag = 10 ** Math.floor(Math.log10(top / 4)), step = [1, 2, 2.5, 5, 10].map(x => x * mag).find(x => x * 4 >= top), max = step * 4;
    const y = v => T + plot - Math.max(0, v) / max * plot;
    const compact = n => new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
    const slot = (W - L) / bars.length, w = Math.min(24, Math.max(3, (slot - 8) / 2 - 1));
    const col = (x, v, c) => { const h = T + plot - y(v), r = Math.min(4, w / 2, h); return h <= 0 ? '' : `<path d="M${x} ${T + plot}v${-(h - r)}q0 ${-r} ${r} ${-r}h${w - 2 * r}q${r} 0 ${r} ${r}v${h - r}z" fill="${c}"/>`; };
    const every = Math.ceil(bars.length / 16), C = { budget: '#2a78d6', actual: '#007e37' };
    const key = (c, l) => `<span style="display:inline-flex;align-items:center;gap:6px"><span style="width:10px;height:10px;border-radius:2px;background:${c};display:inline-block"></span>${l}</span>`;
    const short = l => bars.length > 6 ? l.replace(/,? 20\d\d/, '') : l;
    return `<div class="card" id="sb-chart" style="margin-bottom:16px;position:relative">
      <div class="card-header"><span class="card-title">Budgeted and Actual Sales</span><span style="display:flex;gap:16px;font-size:12px">${key(C.budget, 'Budget')}${key(C.actual, 'Actual')}</span></div>
      <svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Budgeted and actual sales by period; the table below has the figures" style="display:block" onmouseleave="App._sbTip()">
        ${[0, 1, 2, 3, 4].map(i => `<line x1="${L}" x2="${W}" y1="${y(step * i)}" y2="${y(step * i)}" stroke="${i ? '#e7e7e7' : '#c2c2c2'}" stroke-width="1"/><text x="${L - 8}" y="${y(step * i) + 4}" text-anchor="end" font-size="11" fill="#757575">${compact(step * i)}</text>`).join('')}
        ${bars.map((b, i) => {
          const mid = L + slot * (i + 0.5), tip = [b.label, `Budget ${this.fmt(b.budget)}`, b.state === 'future' ? 'Not started yet' : `Actual ${this._sbSigned(b.actual)}`, b.state !== 'future' && b.budget ? `${Math.round(b.actual / b.budget * 1000) / 10}% of budget` : ''].filter(Boolean).join('\n');
          return `${col(mid - w - 1, b.budget, C.budget)}${b.state === 'future' ? '' : col(mid + 1, b.actual, C.actual)}${i % every ? '' : `<text x="${mid}" y="${H - 8}" text-anchor="middle" font-size="11" fill="#757575">${this.escapeAttr(short(b.label))}</text>`}
            <rect x="${L + slot * i}" y="${T}" width="${slot}" height="${plot}" fill="transparent" data-tip="${this.escapeAttr(tip)}" onmousemove="App._sbTip(event)"/>`;
        }).join('')}
      </svg>
      <div id="sb-tip" style="display:none;position:absolute;pointer-events:none;background:#212121;color:#fff;border-radius:6px;padding:8px 10px;font-size:12px;white-space:pre;z-index:2"></div>
    </div>`;
  },
  _sbTip(e) {
    const tip = document.getElementById('sb-tip');
    if (!tip) return;
    if (!e) { tip.style.display = 'none'; return; }
    const box = document.getElementById('sb-chart').getBoundingClientRect();
    tip.textContent = e.target.dataset.tip; tip.style.display = 'block';
    tip.style.left = `${Math.min(e.clientX - box.left + 14, box.width - tip.offsetWidth - 6)}px`;
    tip.style.top = `${Math.max(4, e.clientY - box.top - tip.offsetHeight - 8)}px`;
  },

  _sbTransactionsHtml(d) {
    const esc = v => this.escapeAttr(v ?? ''), t = d.total;
    const td = (h, b) => `<td class="${b ? 'fw-600' : ''}" style="text-align:right;white-space:nowrap">${h}</td>`, th = l => `<th style="text-align:right">${l}</th>`;
    return `
      <p class="fw-600" style="margin-bottom:10px;font-size:15px">${esc(d.scope)} · ${this._sbDay(d.start)} to ${this._sbDay(d.end)}</p>
      <p style="margin-bottom:12px">Actual sales excluding GCT: <strong id="sb-tx-total">${this._sbSigned(t.actual)}</strong> · ${t.sales} sale${t.sales === 1 ? '' : 's'}${t.returned ? ` · ${this.fmt(t.returned)} returned` : ''}${d.more ? ` · <span style="color:#E65100">first ${d.transactions.length} shown; the total and the Excel export cover them all</span>` : ''}</p>
      ${!d.transactions.length ? '<div class="empty-state"><p>No sales for these filters.</p></div>' : `
      <div class="card"><div class="table-wrap"><table id="sb-transactions">
        <thead><tr><th>Date</th><th>Transaction #</th><th>Customer</th><th>Sales Rep</th><th>Branch</th><th>Category</th>${th('Excl. GCT')}${th('GCT')}${th('Incl. GCT')}</tr></thead>
        <tbody>${d.transactions.map(r => `<tr><td style="white-space:nowrap">${this._sbDay(r.date)}</td><td><a href="#" onclick="event.preventDefault();App._sbOpenSale(${Number(r.id)})">${esc(r.transaction_number)}</a>${r.is_return ? ' <span class="badge-pill badge-warning">Return</span>' : ''}</td><td>${esc(r.customer_name)}</td><td>${esc(r.sales_rep || '—')}</td><td>${esc(r.branch_name)}</td><td>${d.labels[r.department]}</td>${td(this._sbSigned(r.net), true)}${td(this._sbSigned(r.tax))}${td(this._sbSigned(r.total))}</tr>`).join('')}</tbody>
      </table></div></div>`}`;
  },

  // A sale opens over the report; Back to Report returns to the same place.
  async _sbOpenSale(id) {
    const state = { at: this._sbState(), back: this._sbBack, edits: this._sbEdits };
    await this.viewTransaction(id);
    const body = document.querySelector('.modal-overlay .modal-body');
    if (!body) return;
    const b = document.createElement('button');
    b.className = 'btn btn-outline btn-sm'; b.style.marginBottom = '12px'; b.textContent = '← Back to Report';
    b.onclick = () => this.showSalesBudgets(state);
    body.prepend(b);
  },

  // ── Set Budgets ──
  async _sbLoadYear(year) {
    this._sbYear = year;
    const d = this._sbSetup = await this.api('GET', `/sales-budgets?year=${year}`);
    this._sbNow = new Map(d.budgets.map(r => [[r.month, r.branch_id, r.category, r.employee_id].join('|'), Number(r.amount)]));
    // '0' = the Sales Department, which has its own budget beside the stores'.
    if (this._sbBranch !== '0' && !d.branches.some(b => String(b.id) === String(this._sbBranch))) { this._sbBranch = '0'; this._sbFor = '0'; }
    if (!this._sbFor) this._sbFor = '0';
  },
  _sbAmount(key) { return this._sbEdits.has(key) ? this._sbEdits.get(key) : this._sbNow.get(key) ?? null; },
  _sbShares(month, category) {
    return this._sbSetup.reps.map(r => String(r.id)).reduce((n, id) => n + (this._sbAmount([month, this._sbBranch, category, id].join('|')) || 0), 0);
  },
  _sbMonths() { return Array.from({ length: 12 }, (_, i) => `${this._sbYear}-${String(i + 1).padStart(2, '0')}`); },

  _sbBudgetsHtml() {
    const d = this._sbSetup, esc = v => this.escapeAttr(v ?? ''), cats = Object.entries(d.categories);
    const thisYear = Number(this._storeDay(new Date()).slice(0, 4)), years = [...new Set([thisYear - 1, thisYear, thisYear + 1, thisYear + 2, Number(this._sbYear)])].sort();
    const opt = (v, l, on) => `<option value="${esc(v)}"${String(v) === String(on) ? ' selected' : ''}>${esc(l)}</option>`;
    const who = [['0', 'Whole department'], ...d.reps.filter(r => r.active || d.budgets.some(b => Number(b.employee_id) === r.id)).map(r => [r.id, r.name])];
    const names = m => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
    const field = (id, label, html) => `<div><label for="${id}" style="font-size:12px">${label}</label>${html}</div>`;
    const sumRow = (label, id) => `<tr style="background:var(--bg)"><td class="fw-600">${label}</td>${cats.map(([c]) => `<td class="fw-600" style="text-align:right" data-sb-sum="${id}|${c}"></td>`).join('')}<td class="fw-600" style="text-align:right" data-sb-sum="${id}|"></td></tr>`;
    setTimeout(() => this._sbSums(), 0);
    return `
      <p style="margin-bottom:12px;color:var(--text-muted)">Amounts <strong>exclude GCT</strong>. The Sales Department has its own budget, separate from the stores: it covers sales credited to a salesperson at any branch, and each store's budget covers the rest of that store's sales. You can share the Sales Department's budget out to its reps; their shares are part of it, not added to it.</p>
      <div style="display:flex;gap:10px;margin-bottom:12px;flex-wrap:wrap;align-items:flex-end">
        ${field('sb-b-year', 'Year', `<select id="sb-b-year" style="width:90px" onchange="App._sbPickYear(this.value)">${years.map(y => opt(y, y, this._sbYear)).join('')}</select>`)}
        ${field('sb-b-branch', 'Budget for', `<select id="sb-b-branch" style="width:200px" onchange="App._sbBranch=this.value;App._sbFor='0';App._sbRedraw()">${opt('0', 'Sales Department', this._sbBranch)}<optgroup label="Stores">${d.branches.map(b => opt(b.id, b.name, this._sbBranch)).join('')}</optgroup></select>`)}
        ${this._sbBranch === '0' ? field('sb-b-for', 'Department or sales rep', `<select id="sb-b-for" style="width:220px" onchange="App._sbFor=this.value;App._sbRedraw()">${who.map(([v, l]) => opt(v, l, this._sbFor)).join('')}</select>`) : ''}
        <button class="btn btn-outline" onclick="App._sbDownload('template', new URLSearchParams({ year: App._sbYear }))" title="This year's budgets in the layout Import reads">⬇ Download Excel</button>
        ${d.can_edit ? `<label class="btn btn-outline" style="cursor:pointer;margin:0;text-transform:none;letter-spacing:normal">⬆ Import Excel<input type="file" id="sb-import" accept=".xlsx,.xls,.csv" style="display:none" onchange="App._sbImport(this)"></label>` : ''}
      </div>
      ${d.can_edit ? `<div style="display:flex;gap:10px;margin-bottom:12px;flex-wrap:wrap;align-items:flex-end;padding:10px 12px;border:1px solid var(--border);border-radius:8px">
        ${field('sb-fill-cat', 'Spread an amount over', `<select id="sb-fill-cat" style="width:150px">${cats.map(([k, l]) => opt(k, l)).join('')}</select>`)}
        ${field('sb-fill-part', 'For', `<select id="sb-fill-part" style="width:130px"><option value="0-12">Whole year</option>${[1, 2, 3, 4].map(q => `<option value="${(q - 1) * 3}-3">Quarter ${q}</option>`).join('')}</select>`)}
        ${field('sb-fill-amount', 'Amount', '<input id="sb-fill-amount" inputmode="decimal" style="width:160px" placeholder="e.g. 120,000,000">')}
        <button class="btn btn-outline" onclick="App._sbSpread()">Spread Evenly by Month</button>
      </div>` : ''}
      <div class="table-wrap"><table id="sb-grid">
        <thead><tr><th>Month</th>${cats.map(([, l]) => `<th style="text-align:right">${l}</th>`).join('')}<th style="text-align:right">Total</th></tr></thead>
        <tbody>${this._sbMonths().map((m, i) => `<tr><td class="fw-600">${names(m)}</td>${cats.map(([c, l]) => {
          const key = [m, this._sbBranch, c, this._sbFor].join('|'), v = this._sbAmount(key);
          return `<td style="text-align:right">${d.can_edit ? `<input data-sb-key="${key}" aria-label="${names(m)} ${l}" inputmode="decimal" value="${v === null ? '' : this._n2(v)}" style="width:100%;min-width:120px;text-align:right" onchange="App._sbEdit(this)">` : `<span>${v === null ? '—' : this._n2(v)}</span>`}<div data-sb-note="${m}|${c}" style="font-size:11px;color:var(--text-muted);min-height:15px"></div></td>`;
        }).join('')}<td class="fw-600" style="text-align:right" data-sb-sum="${m}|"></td></tr>${i % 3 === 2 ? sumRow(`Quarter ${(i + 1) / 3}`, `q${(i + 1) / 3}`) : ''}`).join('')}
        ${sumRow(`Year ${this._sbYear}`, 'y')}</tbody>
      </table></div>
      ${d.can_edit ? `<div style="display:flex;gap:10px;align-items:flex-end;margin-top:14px;flex-wrap:wrap">
        <div style="flex:1;min-width:220px"><label for="sb-reason" style="font-size:12px">Reason for the change (kept in the revision history)</label><input id="sb-reason" maxlength="500" placeholder="Optional"></div>
        <button class="btn btn-secondary" id="sb-discard" onclick="App._sbDiscard()">Discard</button>
        <button class="btn btn-primary" id="sb-save" onclick="App._sbSave()">Save</button>
      </div>` : ''}`;
  },

  _sbRedraw() {
    const reason = document.getElementById('sb-reason')?.value || '';
    document.getElementById('rpt-modal-content').innerHTML = this._sbBudgetsHtml();
    const box = document.getElementById('sb-reason'); if (box) box.value = reason;
  },
  _sbPickYear(year) { this._sbYear = year; this.loadSalesBudgets(); },

  // Totals, what's shared out or left, and the Save button's count.
  _sbSums() {
    const grid = document.getElementById('sb-grid');
    if (!grid) return;
    const cats = Object.keys(this._sbSetup.categories), months = this._sbMonths();
    const at = (m, c) => this._sbAmount([m, this._sbBranch, c, this._sbFor].join('|')) || 0;
    const parts = { y: months, ...Object.fromEntries([1, 2, 3, 4].map(q => [`q${q}`, months.slice(q * 3 - 3, q * 3)])), ...Object.fromEntries(months.map(m => [m, [m]])) };
    grid.querySelectorAll('[data-sb-sum]').forEach(el => {
      const [part, c] = el.dataset.sbSum.split('|');
      el.textContent = this._n2(parts[part].reduce((n, m) => n + (c ? [c] : cats).reduce((k, x) => k + at(m, x), 0), 0));
    });
    grid.querySelectorAll('[data-sb-note]').forEach(el => {
      if (this._sbBranch !== '0') return;
      const [m, c] = el.dataset.sbNote.split('|');
      const whole = this._sbAmount([m, this._sbBranch, c, '0'].join('|')) || 0, given = this._sbShares(m, c), over = given > whole + 0.005;
      el.style.color = over ? '#C62828' : '';
      el.textContent = over ? `Over the department by ${this._n2(given - whole)}` : this._sbFor === '0' ? (given ? `${this._n2(given)} given to reps` : '') : whole ? `${this._n2(whole - given)} left to share` : '';
    });
    const n = this._sbEdits.size, save = document.getElementById('sb-save');
    if (save) { save.disabled = !n; save.textContent = n ? `Save ${n} Change${n === 1 ? '' : 's'}` : 'Save'; document.getElementById('sb-discard').disabled = !n; }
  },

  _sbParse(text) {
    const t = String(text).replace(/[$,\s]/g, '');
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : undefined;
  },
  _sbPut(key, amount) { if (amount === (this._sbNow.get(key) ?? null)) this._sbEdits.delete(key); else this._sbEdits.set(key, amount); },
  _sbEdit(input) {
    const key = input.dataset.sbKey, amount = this._sbParse(input.value);
    if (amount === undefined) { this.alert('Enter an amount of zero or more', 'error'); const v = this._sbAmount(key); input.value = v === null ? '' : this._n2(v); return; }
    this._sbPut(key, amount);
    input.value = amount === null ? '' : this._n2(amount);
    this._sbSums();
  },
  _sbSpread() {
    const amount = this._sbParse(document.getElementById('sb-fill-amount').value), cat = document.getElementById('sb-fill-cat').value;
    if (amount === null || amount === undefined) { this.alert('Enter the amount to spread', 'error'); return; }
    const [from, n] = document.getElementById('sb-fill-part').value.split('-').map(Number), each = Math.floor(amount * 100 / n) / 100;
    this._sbMonths().slice(from, from + n).forEach((m, i) => {
      this._sbPut([m, this._sbBranch, cat, this._sbFor].join('|'), i === n - 1 ? Math.round((amount - each * (n - 1)) * 100) / 100 : each);
    });
    this._sbRedraw();
  },
  // Refusals can run to several lines, too long for a notice that fades.
  _sbProblem(msg) {
    document.getElementById('sb-problem')?.remove();
    const box = document.createElement('div');
    box.id = 'sb-problem'; box.setAttribute('role', 'alert'); box.textContent = msg;
    box.style.cssText = 'white-space:pre-line;background:#FFEBEE;color:#C62828;border-radius:6px;padding:10px 12px;margin-bottom:12px';
    const content = document.getElementById('rpt-modal-content');
    content.prepend(box); content.closest('.modal-body').scrollTop = 0;
  },
  _sbDiscard() { this._sbEdits = new Map(); this._sbRedraw(); },
  async _sbSave() {
    const btn = document.getElementById('sb-save');
    btn.disabled = true;
    // `was` lets the server refuse if someone else changed an amount meanwhile.
    // Edits left from another year have nothing loaded to compare with.
    const entries = [...this._sbEdits].map(([key, amount]) => {
      const [month, branch_id, category, employee_id] = key.split('|');
      return { month, branch_id: Number(branch_id), category, employee_id: Number(employee_id), amount, ...(month.startsWith(this._sbYear) ? { was: this._sbNow.get(key) ?? null } : {}) };
    });
    try {
      const r = await this.api('PUT', '/sales-budgets', { entries, reason: document.getElementById('sb-reason').value });
      this._sbEdits = new Map();
      this.alert(`${r.saved} budget amount${r.saved === 1 ? '' : 's'} saved`, 'success');
      await this.loadSalesBudgets();
    } catch(e) { this._sbProblem(e.message); btn.disabled = false; }
  },

  async _sbImport(input) {
    const file = input.files[0];
    input.value = '';
    if (!file || !this._sbLeaveOk()) return;
    const content = document.getElementById('rpt-modal-content');
    try {
      const { rows } = await this._readImportFile(file);
      const p = await this.api('POST', '/sales-budgets/import', { rows, file_name: file.name });
      if (!p.saved) { this.alert('Nothing to change: the file matches the budgets already here', 'success'); this._sbRedraw(); return; }
      this._sbImportRows = { rows, file_name: file.name };
      const show = n => n === null ? '—' : this._n2(n);
      content.innerHTML = `
        <p class="fw-600" style="font-size:15px;margin-bottom:6px">Import ${this.escapeAttr(file.name)}</p>
        <p style="margin-bottom:12px">${p.saved} amount${p.saved === 1 ? '' : 's'} will change${p.unchanged ? `, ${p.unchanged} already match${p.unchanged === 1 ? 'es' : ''}` : ''}. Blank cells in the file are left as they are. Nothing is saved yet.</p>
        <div class="table-wrap"><table id="sb-preview"><thead><tr><th>Budget</th><th style="text-align:right">Now</th><th style="text-align:right">Will Be</th></tr></thead>
          <tbody>${p.changes.map(c => `<tr><td>${this.escapeAttr(c.label)}</td><td style="text-align:right">${show(c.old_amount)}</td><td class="fw-600" style="text-align:right">${show(c.new_amount)}</td></tr>`).join('')}</tbody></table></div>
        ${p.saved > p.changes.length ? `<p style="margin-top:8px;color:var(--text-muted)">…and ${p.saved - p.changes.length} more</p>` : ''}
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:14px"><button class="btn btn-secondary" onclick="App._sbRedraw()">Cancel</button><button class="btn btn-primary" onclick="App._sbImportApply(this)">Import ${p.saved} Amount${p.saved === 1 ? '' : 's'}</button></div>`;
    } catch(e) { this._sbProblem(e.message); }
  },
  async _sbImportApply(btn) {
    btn.disabled = true;
    try {
      const r = await this.api('POST', '/sales-budgets/import', { ...this._sbImportRows, apply: true });
      this._sbYear = String(this._sbImportRows.rows.map(x => x.Year ?? x.year ?? '').find(y => /^20\d\d$/.test(y)) || this._sbYear);
      this.alert(`${r.saved} budget amount${r.saved === 1 ? '' : 's'} imported`, 'success');
      await this.loadSalesBudgets();
    } catch(e) { this._sbProblem(e.message); btn.disabled = false; }
  },

  async _sbHistoryHtml() {
    const f = this._sbHist = this._sbHist || { year: '', branch_id: '' }, q = new URLSearchParams(f);
    const list = await this.api('GET', `/sales-budgets/history?${q}`), esc = v => this.escapeAttr(v ?? '');
    const show = n => n === null ? '—' : this._n2(n), year = Number(this._storeDay(new Date()).slice(0, 4));
    const opt = (v, l, on) => `<option value="${esc(v)}"${String(v) === String(on) ? ' selected' : ''}>${esc(l)}</option>`;
    return `
      <div style="display:flex;gap:10px;margin-bottom:12px;flex-wrap:wrap;align-items:center">
        <select aria-label="Budget year" style="width:140px" onchange="App._sbHist.year=this.value;App.loadSalesBudgets()">${opt('', 'All years', f.year)}${[year - 1, year, year + 1, year + 2].map(y => opt(y, y, f.year)).join('')}</select>
        <select aria-label="Branch" style="width:180px" onchange="App._sbHist.branch_id=this.value;App.loadSalesBudgets()">${opt('', 'All budgets', f.branch_id)}${opt('0', 'Sales Department', f.branch_id)}${this._sbSetup.branches.map(b => opt(b.id, b.name, f.branch_id)).join('')}</select>
        <button class="btn btn-outline" onclick="App._sbDownload('history/export', new URLSearchParams(App._sbHist))">⬇ Export Excel</button>
        ${list.length === 500 ? '<span style="color:var(--text-muted);font-size:12px">Latest 500 shown; the export has more</span>' : ''}
      </div>
      ${!list.length ? '<div class="empty-state"><p>No budget changes yet.</p></div>' : `<div class="table-wrap"><table id="sb-history">
        <thead><tr><th>Changed</th><th>By</th><th>Month</th><th>Budget</th><th>Category</th><th>For</th><th style="text-align:right">Previous</th><th style="text-align:right">Revised</th><th>Reason</th></tr></thead>
        <tbody>${list.map(r => `<tr><td style="white-space:nowrap">${this.fmtDateTime(r.changed_at)}</td><td>${esc(r.changed_by_name || '—')}</td><td style="white-space:nowrap">${esc(r.month_label)}</td><td>${esc(r.branch_name)}</td><td>${esc(r.category_label)}</td><td>${esc(r.for_name)}</td><td style="text-align:right">${show(r.old_amount)}</td><td class="fw-600" style="text-align:right">${show(r.new_amount)}</td><td>${r.source === 'import' ? `Imported${r.reason ? `: ${esc(r.reason)}` : ''}` : esc(r.reason || '')}</td></tr>`).join('')}</tbody>
      </table></div>`}`;
  },
});
