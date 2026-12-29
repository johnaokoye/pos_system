// Freight forwarding on POs: the supplier / forwarder's own page and the form staff share with it.
Object.assign(App, {
  // A supplier / freight forwarder login (employees.portal_supplier_id) has
  // this one page; the server refuses it everything else (portalGate).
  _isPortalUser() { return !!this.currentUser?.portal_supplier_id; },

  _fwdStatusLabel: { pending: 'Pending', outstanding: 'Outstanding', unavailable: 'Unavailable', part_purchased: 'Part purchased', purchased: 'Purchased', part_forwarded: 'Part forwarded', forwarded: 'Forwarded (shipped)' },
  _fwdStatusColor: { pending: 'badge-warning', outstanding: 'badge-purple', unavailable: 'badge-danger', part_purchased: 'badge-info', purchased: 'badge-info', part_forwarded: 'badge-teal', forwarded: 'badge-success' },
  _fwdKindLabel: { supplier_payment: 'Supplier payment', freight: 'Freight / shipping charge', agent_fee: 'Agent fee', purchase_extra: 'Other purchase cost (sales tax, store delivery…)' },
  _fwdDocTypes: ['supplier_invoice', 'receipt', 'freight_invoice', 'agent_invoice', 'shipping_document', 'other'],
  _fwdBadge(s) { return `<span class="badge-pill ${this._fwdStatusColor[s] || 'badge-warning'}">${this._fwdStatusLabel[s] || this.escapeAttr(s)}</span>`; },
  _fwdUsd(n) { return `USD ${this._n2(n)}`; },
  _fwdQtyText(s) {
    return [['Purchased', s.purchased], ['Pending', s.pending], ['Outstanding', s.outstanding], ['Unavailable', s.unavailable], ['Shipped', s.shipped]]
      .filter(([k, n]) => n > 0 || k === 'Purchased').map(([k, n]) => `${k}: <strong>${n}</strong> of ${s.ordered}`).join(' &nbsp;·&nbsp; ');
  },

  // ── The forwarder's page ────────────────────────────────────
  async renderForwarderOrders() {
    const f = this._fwdFilters ||= { q: '', freight_status: 'open' };
    document.getElementById('content').innerHTML = `
      <div class="section-header"><h2>Purchase Orders <span id="fwd-who" style="font-size:14px;font-weight:400;color:var(--text-muted)"></span></h2></div>
      <div class="card" style="margin-bottom:12px;padding:12px 16px">
        <input id="fwd-q" type="search" value="${this.escapeAttr(f.q)}" placeholder="Search PO #, supplier, source, order #, tracking # or item…" style="margin-bottom:10px" oninput="App._fwdFilterChanged(true)">
        ${this._fwdFilterHtml(f, 'App._fwdFilterChanged()')}
      </div>
      <div class="card" id="fwd-list"><div class="empty-state"><p>Loading...</p></div></div>`;
    await this._fwdLoadList();
  },

  // Filters and export buttons, on the forwarder's page and in the staff dialog.
  _fwdFilterHtml(f, onchange) {
    const opts = (cur, list) => list.map(([v, l]) => `<option value="${v}" ${(cur || '') === v ? 'selected' : ''}>${l}</option>`).join('');
    return `<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end">
      <div><label for="fwd-status">Status</label><select id="fwd-status" style="width:175px" onchange="${onchange}">${opts(f.freight_status, [['open', 'To do (not shipped)'], ['', 'All'], ...Object.entries(this._fwdStatusLabel)])}</select></div>
      <div><label for="fwd-reimb-filter">Reimbursable</label><select id="fwd-reimb-filter" style="width:160px" onchange="${onchange}">${opts(f.reimbursable, [['', 'All'], ['yes', 'Reimbursable'], ['no', 'Not reimbursable']])}</select></div>
      <div><label for="fwd-date-by">Dates are</label><select id="fwd-date-by" style="width:150px" onchange="${onchange}">${opts(f.date_by, [['', 'PO approved'], ['payment', 'Payment date']])}</select></div>
      <div><label for="fwd-start">From</label><input id="fwd-start" type="date" value="${f.start || ''}" style="width:145px" onchange="${onchange}"></div>
      <div><label for="fwd-end">To</label><input id="fwd-end" type="date" value="${f.end || ''}" style="width:145px" onchange="${onchange}"></div>
      <div><label>Export</label><div style="display:flex;gap:6px;flex-wrap:wrap">
        <button class="btn btn-outline" id="fwd-export-xlsx" title="Items and payments, one sheet each" onclick="App._fwdExport('xlsx')">Excel</button>
        <button class="btn btn-outline" id="fwd-export-items" onclick="App._fwdExport('csv', 'items')">Items CSV</button>
        <button class="btn btn-outline" id="fwd-export-payments" onclick="App._fwdExport('csv', 'payments')">Payments CSV</button></div></div>
    </div>`;
  },
  _fwdReadFilters() {
    const v = id => document.getElementById(id)?.value.trim() || '';
    return { q: v('fwd-q'), freight_status: v('fwd-status'), reimbursable: v('fwd-reimb-filter'), date_by: v('fwd-date-by'), start: v('fwd-start'), end: v('fwd-end') };
  },
  _fwdExport(format, what = '') {
    const supplier = document.getElementById('fwd-export-supplier')?.value;
    const params = new URLSearchParams({ ...this._fwdReadFilters(), format, what, ...(supplier && { supplier_id: supplier }) });
    const a = document.createElement('a');
    a.href = `/api${this._isPortalUser() ? '/forwarder/export' : '/purchase-orders/forwarding-export'}?${params}`;
    a.download = '';
    document.body.appendChild(a); a.click(); a.remove();
  },
  // Staff: the same export over every forwarder, from the Purchase Orders list.
  async showForwardingExport() {
    const list = await this.api('GET', '/purchase-orders/forwarders').catch(() => []);
    this.showModal(`<div class="modal" style="max-width:760px">
      <div class="modal-header"><span class="modal-title">Export Freight Forwarding</span><button class="modal-close">✕</button></div>
      <div class="modal-body">
        <p style="font-size:13px;color:var(--text-muted);margin-bottom:12px">What suppliers and freight forwarders recorded on approved POs: each item by source, and each payment, freight charge and fee.</p>
        <div class="form-group"><label for="fwd-export-supplier">Supplier / forwarder</label><select id="fwd-export-supplier"><option value="">All</option>${list.map(x => `<option value="${x.id}">${this.escapeAttr(x.name)}</option>`).join('')}</select></div>
        ${this._fwdFilterHtml({ freight_status: '' }, '')}
      </div>
      <div class="modal-footer"><button class="btn btn-secondary" onclick="App.closeModal()">Close</button></div></div>`);
  },

  _fwdFilterChanged(typing) {
    this._fwdFilters = this._fwdReadFilters();
    clearTimeout(this._fwdTimer);
    this._fwdTimer = setTimeout(() => this._fwdLoadList(), typing ? 300 : 0);
  },

  async _fwdLoadList() {
    const seq = (this._fwdSeq = (this._fwdSeq || 0) + 1);
    let data, err;
    try { data = await this.api('GET', `/forwarder/orders?${new URLSearchParams(this._fwdFilters || {})}`); } catch (e) { err = e.message; }
    const el = document.getElementById('fwd-list');
    if (!el || seq !== this._fwdSeq) return;
    if (err) { el.innerHTML = `<div class="empty-state"><p>${this.escapeAttr(err)}</p></div>`; return; }
    if (data.store_timezone) this.settings.store_timezone = data.store_timezone;
    document.getElementById('fwd-who').textContent = data.supplier_name ? `— ${data.supplier_name}` : '';
    const esc = v => this.escapeAttr(v);
    el.innerHTML = `<div class="table-wrap"><table class="fwd-table">
      <thead><tr><th>PO #</th><th>Buy from</th><th>For</th><th>Approved</th><th>Needed by</th><th>Items</th><th>Documents</th><th style="text-align:right">Reimbursable</th><th>Status</th><th></th></tr></thead>
      <tbody>${data.orders.map(o => `<tr>
        <td class="fw-600"><span style="white-space:nowrap">${esc(o.po_number)}</span>${o.vendor_order_number ? `<div style="font-size:11px;font-weight:400;color:var(--text-muted)">Order # ${esc(o.vendor_order_number)}</div>` : ''}</td>
        <td>${esc(o.supplier_name || '-')}</td><td>${esc(o.branch_name || '-')}</td>
        <td>${o.approved_at ? this.fmtDate(o.approved_at) : '-'}</td><td>${o.expected_date ? this.fmtDate(o.expected_date) : '-'}</td>
        <td>${o.line_count}</td><td>${o.document_count || '-'}</td><td style="text-align:right;white-space:nowrap">${o.reimbursable ? this._fwdUsd(o.reimbursable) : '-'}</td>
        <td>${o.status === 'cancelled' ? '<span class="badge-pill badge-danger">Cancelled</span>' : this._fwdBadge(o.freight_status)}</td>
        <td><button class="btn btn-sm btn-primary" onclick="App.openForwarding(${o.id})">Open</button></td></tr>`).join('')
        || `<tr><td colspan="10" class="empty-state">${Object.values(this._fwdFilters).some(Boolean) ? 'No purchase orders match' : 'No purchase orders yet'}</td></tr>`}</tbody></table></div>`;
  },

  // ── One PO's forwarding form ────────────────────────────────
  // Used by both: the forwarder on their page, staff over the PO view.
  _fwdUrl(rest = '') { return this._isPortalUser() ? `/forwarder/orders/${this._fwd.id}${rest}` : `/purchase-orders/${this._fwd.id}/forwarding${rest}`; },

  async openForwarding(poId) {
    this._fwd = { id: poId };
    this._fwdDirty = false;
    try { this._fwd = await this.api('GET', this._fwdUrl()); } catch (e) { return this.alert(e.message, 'error'); }
    this._fwdPaint();
  },

  _fwdMethods: ['Credit card', 'Debit card', 'Cash', 'Bank transfer / wire', 'Zelle', 'PayPal', 'Check', 'Other'],

  _fwdPaint(keepScroll) {
    const portal = this._isPortalUser();
    const top = keepScroll ? document.querySelector('#fwd-modal')?.scrollTop : 0;
    const html = this._fwdHtml(portal);
    const overlay = portal ? (this.showModal(html), null) : this.showSecondaryModal(html);
    // Closing with typed quantities or costs asks first, and the PO behind is redrawn.
    const x = (overlay || document).querySelector('#fwd-modal .modal-close');
    if (x) { const btn = x.cloneNode(true); x.replaceWith(btn); btn.addEventListener('click', () => this.closeForwarding()); }
    document.querySelectorAll('#fwd-modal [data-fwd-line]').forEach(el => this._fwdHints(el));
    if (top) document.querySelector('#fwd-modal').scrollTop = top;
    this._fwdDirty = false;
  },

  closeForwarding() {
    if (this._fwdDirty && !confirm('You have changes that are not saved. Close without saving them?')) return;
    this._fwdDirty = false;
    if (this._isPortalUser()) { this.closeModal(); this._fwdLoadList(); }
    else { this.closeSecondaryModal(); this.viewPO(this._fwd.id); }
  },

  _fwdHtml(portal) {
    const d = this._fwd, s = d.summary, t = d.totals, esc = v => this.escapeAttr(v);
    const live = ['approved', 'partial', 'received'].includes(d.status);
    const canCost = live || !!d.approved_at;
    const head = 'font-weight:700;font-size:14px;margin:18px 0 8px;border-top:1px solid var(--border);padding-top:14px';
    const line = l => {
      const u = this._orderLineUnit(l);
      return `<div class="fwd-line" data-fwd-line="${l.id}">
        <div class="fwd-line-head">
          <div style="flex:1;min-width:200px"><span class="fw-600">${esc(u.name)}</span> <span style="font-size:12px;color:var(--text-muted)">${esc([l.sku, u.unit].filter(Boolean).join(' · '))}</span>
            ${l.notes ? `<div style="font-size:12px;color:var(--text-muted);white-space:pre-wrap">${esc(l.notes)}</div>` : ''}
            ${/^https?:\/\//i.test(l.product_url || '') ? `<a href="${esc(l.product_url)}" target="_blank" rel="noopener noreferrer" style="font-size:12px;color:var(--primary)">🔗 Item link</a>` : ''}</div>
          <div style="font-size:13px">Ordered: <strong>${l.quantity_ordered}</strong> &nbsp;·&nbsp; PO cost: ${esc(d.currency)} ${this._n2(l.unit_cost)}<div class="fwd-split-total" style="font-size:12px"></div></div>
          ${live ? '<button class="btn btn-sm btn-outline fwd-split" onclick="App._fwdAddSource(this)">+ Split to another source</button>' : ''}
        </div>
        ${l.sources.map(x => this._fwdSourceHtml(x, live)).join('')}</div>`;
    };
    const rate = d.usd_rate, base = d.base_currency;
    const inBase = n => !portal && rate && base !== 'USD' ? ` <span style="font-size:11px;color:var(--text-muted);font-weight:400">≈ ${esc(base)} ${this._n2(n * rate)}</span>` : '';
    const row = (l, n, bold) => `<div style="display:flex;justify-content:space-between;gap:16px;${bold ? 'font-weight:700;border-top:1px solid var(--border);padding-top:4px;margin-top:4px' : ''}"><span>${l}</span><span>${this._fwdUsd(n)}${inBase(n)}</span></div>`;
    const docUrl = a => portal ? `/api/forwarder/orders/${d.id}/attachments/${a.id}/download` : `/api/purchase-orders/${d.id}/attachments/${a.id}/download`;
    return `<div class="modal" id="fwd-modal" style="max-width:1240px">
      <div class="modal-header"><span class="modal-title">${portal ? 'Purchase Order' : 'Freight Forwarding'}: ${esc(d.po_number)}</span>
        <div style="display:flex;gap:8px;align-items:center">${d.status === 'cancelled' ? '<span class="badge-pill badge-danger">Cancelled</span>' : `<span id="fwd-status-badge">${this._fwdBadge(s.status)}</span>`}<button class="modal-close">✕</button></div></div>
      <div class="modal-body" id="fwd-body">
        ${d.status === 'cancelled' ? '<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:6px;padding:10px 12px;margin-bottom:12px;font-size:13px;color:#991b1b"><strong>This PO was cancelled.</strong> Don\'t buy anything more for it.</div>' : ''}
        ${!canCost ? '<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:6px;padding:10px 12px;margin-bottom:12px;font-size:13px;color:#92400e">The PO has to be approved before purchases and costs can be recorded.</div>' : ''}
        <div class="two-col" style="font-size:13px;margin-bottom:12px">
          <div><strong>Buy from:</strong> ${esc(d.supplier_name || '-')}<br><strong>For:</strong> ${esc(d.branch_name || '-')}${!portal ? `<br><strong>Forwarder:</strong> ${esc(d.forwarder_name || 'the supplier')}` : ''}</div>
          <div><strong>Needed by:</strong> ${d.expected_date ? this.fmtDate(d.expected_date) : '-'}<br><strong>PO total:</strong> ${esc(d.currency)} ${this._n2(d.total)}${d.freight_forwarded_at ? `<br><strong>All shipped:</strong> ${this.fmtDate(d.freight_forwarded_at)}` : ''}</div>
        </div>
        ${d.notes ? `<div style="padding:8px 12px;background:var(--bg-secondary,#f8f9fa);border-radius:6px;font-size:13px;margin-bottom:12px;white-space:pre-wrap"><strong>Notes:</strong> ${esc(d.notes)}</div>` : ''}
        <div style="font-size:13px;margin-bottom:8px">${this._fwdQtyText(s)}</div>
        ${live ? `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px"><span style="font-size:13px;font-weight:600">Mark the whole PO:</span>
          ${this._fwdStatusButtons(d, st => `App._fwdSetStatus('${st}')`) || '<span style="font-size:13px;color:var(--text-muted)">Everything is recorded.</span>'}</div>` : ''}
        ${d.lines.map(line).join('')}
        ${live ? '<div style="text-align:right;margin-top:8px"><button class="btn btn-primary btn-sm" id="fwd-save-lines" onclick="App._fwdSaveLines()">Save Items</button></div>' : ''}

        <div style="${head}">Order and shipping details for the whole PO</div>
        <div style="font-size:12px;color:var(--text-muted);margin:-4px 0 8px">For an order or shipment that covers everything. Otherwise use the Order # and Tracking # on each item above.</div>
        <div class="input-row">
          <div class="form-group"><label>Vendor Order/Quote #</label><input id="fwd-order-no" value="${esc(d.vendor_order_number || '')}" placeholder="e.g. Amazon order #"></div>
          <div class="form-group"><label>Freight Tracking #</label><input id="fwd-tracking" value="${esc(d.freight_tracking_number || '')}"></div>
        </div>
        <div class="form-group"><label>Notes <span style="font-weight:400;font-size:12px;color:var(--text-muted)">(${portal ? 'the store sees these' : 'the freight forwarder sees these'})</span></label><textarea id="fwd-notes" rows="5" style="resize:vertical;font-family:inherit">${esc(d.freight_notes || '')}</textarea></div>
        <div style="text-align:right"><button class="btn btn-primary btn-sm" id="fwd-save-details" onclick="App._fwdSaveDetails()">Save Details</button></div>

        <div style="${head}">Payments, freight and fees (USD)</div>
        ${d.entries.length ? `<div class="table-wrap"><table><thead><tr><th>Date</th><th>For</th><th>Paid to</th><th>Method</th><th>Reference</th><th>Note</th><th>Reimbursable</th><th style="text-align:right">Amount</th><th></th></tr></thead><tbody>
          ${d.entries.map(e => `<tr><td>${this.fmtDate(e.entry_date)}</td><td>${esc((this._fwdKindLabel[e.kind] || e.kind).split(' (')[0])}</td><td>${esc(e.payee || '-')}</td><td>${esc(e.method || '-')}${e.card_last4 ? `<div style="font-size:11px;color:var(--text-muted);white-space:nowrap">ending ${esc(e.card_last4)}</div>` : ''}</td><td style="overflow-wrap:anywhere">${esc(e.reference || '-')}</td><td style="min-width:160px;white-space:pre-wrap;overflow-wrap:anywhere">${esc(e.note || '')}</td><td>${e.reimbursable ? '✓ Yes' : '-'}</td>
            <td class="fw-600" style="text-align:right;white-space:nowrap">${this._fwdUsd(e.amount)}</td><td style="white-space:nowrap"><button class="btn btn-sm btn-outline" title="Change" onclick="App._fwdEditEntry(${e.id})">✎</button> <button class="btn btn-sm btn-danger" title="Remove" onclick="App._fwdRemoveEntry(${e.id})">✕</button></td></tr>`).join('')}</tbody></table></div>` : '<div style="font-size:13px;color:var(--text-muted);margin-bottom:8px">Nothing recorded yet.</div>'}
        ${canCost ? `<div id="fwd-entry" style="border:1px solid var(--border);border-radius:6px;padding:10px 12px;margin-top:8px">
          <div id="fwd-entry-title" style="font-weight:600;font-size:13px;margin-bottom:6px">Add an amount</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end">
            <div><label style="font-size:12px">For</label><select id="fwd-e-kind" style="width:215px">${Object.entries(this._fwdKindLabel).map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
            <div><label style="font-size:12px">Date</label><input id="fwd-e-date" type="date" value="${this._storeDay()}" style="width:145px"></div>
            <div><label style="font-size:12px">Amount (USD)</label><input id="fwd-e-amount" type="number" min="0" step="0.01" style="width:120px"></div>
            <div><label style="font-size:12px">Paid to</label><input id="fwd-e-payee" style="width:150px"></div>
            <div><label style="font-size:12px">Payment method</label><select id="fwd-e-method" style="width:170px" onchange="App._fwdMethodChanged()"><option value="">Choose…</option>${this._fwdMethods.map(m => `<option>${m}</option>`).join('')}</select></div>
            <div id="fwd-e-last4-wrap" style="display:none"><label style="font-size:12px">Card last 4 digits</label><input id="fwd-e-last4" inputmode="numeric" maxlength="4" autocomplete="off" placeholder="1234" style="width:120px"></div>
            <div><label style="font-size:12px">Reference</label><input id="fwd-e-ref" style="width:130px"></div>
          </div>
          <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:flex-end;margin-top:8px">
            <div style="flex:1;min-width:240px"><label style="font-size:12px">Note</label><textarea id="fwd-e-note" rows="3" style="resize:vertical;font-family:inherit"></textarea></div>
            <label style="display:flex;align-items:center;gap:6px;font-size:13px;text-transform:none;cursor:pointer;margin-bottom:8px"><input type="checkbox" id="fwd-e-reimbursable" style="width:auto"> Reimbursable</label>
            <button class="btn btn-primary btn-sm" id="fwd-e-save" style="margin-bottom:4px" onclick="App._fwdSaveEntry()">Add</button>
          </div></div>` : ''}
        <div id="fwd-totals" style="max-width:460px;margin:12px 0 0 auto;font-size:13px;line-height:1.7">
          ${row('Cost', t.goods)}${t.purchase_extra ? row('Other purchase costs', t.purchase_extra) : ''}${row('Freight / shipping', t.freight)}${row('Agent fees', t.agent_fee)}${row('Total cost', t.total, true)}
          <div id="fwd-reimbursable" style="margin-top:6px">${row('Reimbursable', t.reimbursable)}</div>
          <div style="margin-top:6px">${row('Paid to suppliers', t.supplier_payment)}${row(t.unpaid < 0 ? 'Paid over the purchase cost' : 'Purchase cost not yet paid', Math.abs(t.unpaid))}</div>
          ${t.uncosted ? `<div style="color:var(--warning,#d97706);font-size:12px">${t.uncosted} purchased item${t.uncosted === 1 ? ' has' : 's have'} no cost yet.</div>` : ''}
          ${!portal && base !== 'USD' && !rate ? '<div style="font-size:12px;color:var(--text-muted)">Add a USD rate in Settings to see these in local currency.</div>' : ''}
        </div>

        <div style="${head}">${portal ? 'Invoices, receipts and documents' : 'Documents from the forwarder'}</div>
        ${d.attachments.map(a => `<div style="display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--border);border-radius:6px;margin-bottom:6px;font-size:13px">
          <div style="flex:1;min-width:0"><div class="fw-600" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(a.original_name)}</div><div style="font-size:11px;color:var(--text-muted)">${esc(this._poDocTypeLabels[a.document_type] || 'Other')} · ${this.fmtDate(a.uploaded_at)}</div></div>
          <a class="btn btn-sm btn-secondary" href="${docUrl(a)}" target="_blank">Download</a>${portal ? `<button class="btn btn-sm btn-danger" onclick="App._fwdRemoveDoc(${a.id})">✕</button>` : ''}</div>`).join('') || '<div style="font-size:13px;color:var(--text-muted);margin-bottom:8px">None yet.</div>'}
        ${portal ? `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px">
          <select id="fwd-doc-type" style="width:190px">${this._fwdDocTypes.map(k => `<option value="${k}">${this._poDocTypeLabels[k]}</option>`).join('')}</select>
          <input type="file" id="fwd-doc-file" multiple accept=".pdf,.doc,.docx,.xls,.xlsx,.jpg,.jpeg,.png,.gif,.webp,.txt" style="flex:1;min-width:200px">
          <button class="btn btn-primary btn-sm" id="fwd-doc-save" onclick="App._fwdUpload()">Upload</button></div>
          <div style="font-size:11px;color:var(--text-muted);margin-top:4px">PDF, Word, Excel or image, up to 20 MB each.</div>` : ''}
        ${!portal ? `<div style="${head}">History</div>${(d.history || []).map(h => `<div style="font-size:12px;padding:2px 0"><span style="color:var(--text-muted)">${this.fmtDateTime(h.created_at)}${h.employee_name ? ` · ${esc(h.employee_name)}` : ''}</span> — ${esc(h.detail)}</div>`).join('') || '<div style="font-size:13px;color:var(--text-muted)">No changes yet.</div>'}` : ''}
      </div>
      <div class="modal-footer"><button class="btn btn-secondary" onclick="App.closeForwarding()">Close</button></div></div>`;
  },

  // One place a line is bought from. data-source: its id, 0 when the line was
  // never split, empty for one just added.
  _fwdSourceHtml(x, live) {
    const esc = v => this.escapeAttr(v), dis = live ? '' : 'disabled', typed = 'oninput="App._fwdLineTyped(this)"';
    const num = (cls, label, v, hint = '', extra = '') => `<div><label>${label}</label><input class="${cls}" type="number" min="0" step="any" value="${v}" ${extra} ${dis} ${typed}>${hint}</div>`;
    return `<div class="fwd-source" data-source="${x.id ?? ''}">
      <div class="fwd-grid">
        <div class="fwd-wide"><label>Source (store or seller)</label><input class="fwd-src" value="${esc(x.source || '')}" placeholder="e.g. Amazon" maxlength="200" ${dis} ${typed}></div>
        ${num('fwd-qty', 'Quantity', x.quantity)}
        <div><label>Sold as</label><div style="display:flex;gap:4px"><select class="fwd-pack-kind" ${dis} onchange="App._fwdPackKind(this)"><option value="1">Singles</option><option value="pack" ${x.pack_size > 1 ? 'selected' : ''}>Packs of</option></select><input class="fwd-pack" type="number" min="1" step="1" aria-label="Pack size" value="${x.pack_size}" style="width:54px;flex:none;${x.pack_size > 1 ? '' : 'display:none'}" ${dis} ${typed}></div><div class="fwd-hint fwd-packs"></div></div>
        ${num('fwd-cost', '<span class="fwd-cost-label"></span>', x.actual_cost ?? '', '', 'placeholder="0.00"')}
        ${num('fwd-buy', 'Purchased', x.purchased, '<div class="fwd-hint fwd-rest-qty"></div>')}
        <div><label>The rest is</label><select class="fwd-rest" ${dis} onchange="App._fwdLineTyped(this)">${['pending', 'outstanding', 'unavailable'].map(r => `<option value="${r}" ${x.rest_status === r ? 'selected' : ''}>${this._fwdStatusLabel[r]}</option>`).join('')}</select></div>
        ${num('fwd-ship', 'Shipped', x.shipped)}
      </div>
      <div class="fwd-grid fwd-ship-row">
        <div><label>Order #</label><input class="fwd-order" value="${esc(x.order_number || '')}" maxlength="200" ${dis} ${typed}></div>
        <div><label>Tracking #</label><input class="fwd-track" value="${esc(x.tracking_number || '')}" maxlength="200" ${dis} ${typed}></div>
        <div class="fwd-note-cell"><label>Note</label><textarea class="fwd-note" rows="3" maxlength="2000" ${dis} ${typed}>${esc(x.note || '')}</textarea></div>
        ${live ? '<div class="fwd-remove-cell"><button class="btn btn-sm btn-outline fwd-remove" onclick="App._fwdRemoveSource(this)">Remove source</button></div>' : ''}
      </div></div>`;
  },
  _fwdNum(v) { return Math.round((Number(v) || 0) * 1000) / 1000; },

  // The hints under the boxes, which follow what's typed.
  _fwdHints(lineEl) {
    const l = this._fwd.lines.find(x => x.id === Number(lineEl.dataset.fwdLine)), rows = [...lineEl.querySelectorAll('.fwd-source')];
    let total = 0;
    for (const r of rows) {
      const val = c => this._fwdNum(r.querySelector(c).value), qty = val('.fwd-qty'), size = r.querySelector('.fwd-pack-kind').value === 'pack' ? val('.fwd-pack') : 1;
      total += qty;
      const packs = size > 1 ? Math.ceil(this._fwdNum(qty / size)) : 0, extra = this._fwdNum(packs * size - qty);
      r.querySelector('.fwd-packs').textContent = packs ? `${packs} pack${packs === 1 ? '' : 's'}${extra ? ` (${extra} extra)` : ''}` : '';
      r.querySelector('.fwd-cost-label').textContent = size > 1 ? 'Cost per pack (USD)' : 'Cost each (USD)';
      const rest = this._fwdNum(Math.max(0, qty - val('.fwd-buy')));
      r.querySelector('.fwd-rest-qty').textContent = rest ? `${rest} not purchased` : 'All purchased';
      const x = r.querySelector('.fwd-remove');
      if (x) x.style.display = rows.length > 1 ? '' : 'none';
    }
    total = this._fwdNum(total);
    const el = lineEl.querySelector('.fwd-split-total');
    const over = total > l.quantity_ordered, left = this._fwdNum(l.quantity_ordered - total);
    el.textContent = rows.length < 2 && !left ? '' : `${total} of ${l.quantity_ordered} assigned to ${rows.length === 1 ? 'a source' : `${rows.length} sources`}${left > 0 ? `, ${left} left` : ''}`;
    el.style.color = over ? 'var(--danger)' : 'var(--text-muted)';
  },
  _fwdLineTyped(el) {
    this._fwdDirty = true;
    const lineEl = el.closest('[data-fwd-line]');
    // Between two sources, what one doesn't take the other does.
    if (el.classList.contains('fwd-qty') && el.value !== '') {
      const rows = [...lineEl.querySelectorAll('.fwd-source')], other = rows.length === 2 && rows.find(r => !r.contains(el));
      const l = this._fwd.lines.find(x => x.id === Number(lineEl.dataset.fwdLine));
      const rest = this._fwdNum(l.quantity_ordered - this._fwdNum(el.value));
      if (other && rest > 0 && rest >= this._fwdNum(other.querySelector('.fwd-buy').value)) other.querySelector('.fwd-qty').value = rest;
    }
    this._fwdHints(lineEl);
  },
  _fwdPackKind(el) {
    const n = el.parentElement.querySelector('.fwd-pack');
    n.style.display = el.value === 'pack' ? '' : 'none';
    if (el.value === 'pack' && !(Number(n.value) > 1)) { n.value = ''; n.focus(); }
    this._fwdLineTyped(el);
  },
  _fwdAddSource(btn) {
    const lineEl = btn.closest('[data-fwd-line]'), l = this._fwd.lines.find(x => x.id === Number(lineEl.dataset.fwdLine));
    const used = [...lineEl.querySelectorAll('.fwd-qty')].reduce((t, i) => t + this._fwdNum(i.value), 0), left = this._fwdNum(l.quantity_ordered - used);
    lineEl.insertAdjacentHTML('beforeend', this._fwdSourceHtml({ quantity: left > 0 ? left : '', pack_size: 1, purchased: 0, shipped: 0, rest_status: 'pending' }, true));
    this._fwdDirty = true;
    this._fwdHints(lineEl);
    const row = lineEl.lastElementChild;
    row.querySelector('.fwd-src').focus();
    row.scrollIntoView({ block: 'nearest' });
  },
  // Its quantity goes to the first source left. Nothing is final until Save Items.
  _fwdRemoveSource(btn) {
    const row = btn.closest('.fwd-source'), lineEl = row.closest('[data-fwd-line]');
    if (this._fwdNum(row.querySelector('.fwd-buy').value) > 0 && !confirm('Purchases are recorded on this source. Remove it?')) return;
    if (row.dataset.source) lineEl.dataset.removed = [lineEl.dataset.removed, row.dataset.source].filter(Boolean).join(',');
    const qty = this._fwdNum(row.querySelector('.fwd-qty').value);
    row.remove();
    const l = this._fwd.lines.find(x => x.id === Number(lineEl.dataset.fwdLine)), first = lineEl.querySelector('.fwd-qty');
    const used = [...lineEl.querySelectorAll('.fwd-qty')].reduce((t, i) => t + this._fwdNum(i.value), 0);
    first.value = this._fwdNum(this._fwdNum(first.value) + Math.max(0, Math.min(qty, l.quantity_ordered - used)));
    this._fwdDirty = true;
    this._fwdHints(lineEl);
  },

  async _fwdDo(method, rest, body, done) {
    if (this._fwdBusy) return false;
    this._fwdBusy = true;
    try {
      this._fwd = await this.api(method, this._fwdUrl(rest), body);
      this._fwdPaint(true);
      if (done) this.alert(done);
      return true;
    } catch (e) { this.alert(e.message, 'error'); return false; } finally { this._fwdBusy = false; }
  },

  // Quantities and costs typed but not saved go in with whatever is pressed
  // next, as the form is redrawn afterwards. False = they were refused.
  async _fwdFlush() {
    if (!this._fwdDirty) return true;
    return this._fwdSaveLines(true);
  },
  _fwdSaveLines(silent) {
    // Only what was changed, so someone else's update since this was opened stays.
    const lines = [...document.querySelectorAll('[data-fwd-line]')].map(el => {
      const l = this._fwd.lines.find(x => x.id === Number(el.dataset.fwdLine));
      const sources = [...el.querySelectorAll('.fwd-source')].map(r => {
        const isNew = r.dataset.source === '', x = isNew ? {} : l.sources.find(y => y.id === Number(r.dataset.source)), out = isNew ? {} : { id: x.id };
        for (const [k, c, was] of [['source', '.fwd-src', x.source], ['quantity', '.fwd-qty', x.quantity], ['purchased', '.fwd-buy', x.purchased], ['rest_status', '.fwd-rest', x.rest_status], ['unit_cost', '.fwd-cost', x.actual_cost], ['shipped', '.fwd-ship', x.shipped],
          ['order_number', '.fwd-order', x.order_number], ['tracking_number', '.fwd-track', x.tracking_number], ['note', '.fwd-note', x.note]]) {
          const v = r.querySelector(c).value;
          if (isNew || v !== String(was ?? '')) out[k] = v;
        }
        // "Packs of" with no size typed goes as 0, which is refused.
        const size = r.querySelector('.fwd-pack-kind').value === 'pack' ? Number(r.querySelector('.fwd-pack').value) || 0 : 1;
        if (isNew || size !== x.pack_size) out.pack_size = size;
        return out;
      }).filter(x => x.id === undefined || Object.keys(x).length > 1);
      const removed = (el.dataset.removed || '').split(',').filter(Boolean).map(Number);
      return { id: l.id, sources, removed };
    }).filter(l => l.sources.length || l.removed.length);
    if (!lines.length) { this._fwdDirty = false; if (silent !== true) this.alert('Nothing has changed'); return true; }
    return this._fwdKeepTyped(() => this._fwdDo('PATCH', '/lines', { lines }, silent === true ? null : 'Items saved'));
  },
  // Redrawing after one part is saved keeps what's typed in the other parts.
  async _fwdKeepTyped(fn, skip = []) {
    const ids = ['fwd-order-no', 'fwd-tracking', 'fwd-notes', 'fwd-e-kind', 'fwd-e-date', 'fwd-e-amount', 'fwd-e-payee', 'fwd-e-method', 'fwd-e-last4', 'fwd-e-ref', 'fwd-e-note'].filter(i => !skip.includes(i));
    const was = ids.map(i => [i, document.getElementById(i)?.value]), ticked = !skip.includes('fwd-e-amount') && document.getElementById('fwd-e-reimbursable')?.checked;
    const editing = this._fwdEditing;
    const ok = await fn();
    if (ok) {
      for (const [i, v] of was) { const el = document.getElementById(i); if (el && v !== undefined) { if (i === 'fwd-e-method') this._fwdSetMethod(v); else el.value = v; } }
      const tick = document.getElementById('fwd-e-reimbursable');
      if (tick && ticked) tick.checked = true;
      if (editing && !skip.includes('fwd-e-amount')) this._fwdEntryMode(editing);
      else this._fwdEditing = null;
    }
    return ok;
  },

  // The statuses that would change something on this PO.
  _fwdStatusButtons(d, onclick) {
    const parts = d.lines.flatMap(l => l.sources);
    const canBuy = parts.some(l => l.rest > 0 && l.rest_status !== 'unavailable');
    const other = st => parts.some(l => l.rest > 0 && l.rest_status !== st);
    return [['purchased', 'Purchased', 'btn-primary', canBuy], ['pending', 'Pending', 'btn-outline', other('pending')], ['outstanding', 'Outstanding', 'btn-outline', other('outstanding')],
      ['unavailable', 'Unavailable', 'btn-outline', other('unavailable')], ['forwarded', 'Forwarded (Shipped)', 'btn-success', d.summary.purchased > d.summary.shipped]]
      .filter(b => b[3]).map(([st, label, cls]) => `<button class="btn btn-sm ${cls}" data-fwd-set="${st}" onclick="${onclick(st)}">${label}</button>`).join('');
  },
  _fwdConfirmStatus(status) {
    return confirm({ purchased: 'Mark everything still to buy as purchased?', forwarded: 'Mark everything purchased as shipped?' }[status] || `Mark everything not purchased yet as ${status}?`);
  },
  async _fwdPanelStatus(poId, status) {
    if (!this._fwdConfirmStatus(status)) return;
    try { await this.api('POST', `/purchase-orders/${poId}/forwarding/status`, { status }); this.alert('Status updated'); } catch (e) { this.alert(e.message, 'error'); }
    this.viewPO(poId);
  },

  async _fwdSetStatus(status) {
    if (!this._fwdConfirmStatus(status)) return;
    if (!await this._fwdFlush()) return;
    await this._fwdKeepTyped(() => this._fwdDo('POST', '/status', { status }, 'Status updated'));
  },

  async _fwdSaveDetails() {
    const v = id => document.getElementById(id).value;
    if (!await this._fwdFlush()) return;
    await this._fwdKeepTyped(() => this._fwdDo('PATCH', '/details', { vendor_order_number: v('fwd-order-no'), freight_tracking_number: v('fwd-tracking'), freight_notes: v('fwd-notes') }, 'Details saved'));
  },

  _fwdMethodChanged() {
    const card = /card/i.test(document.getElementById('fwd-e-method').value), el = document.getElementById('fwd-e-last4');
    document.getElementById('fwd-e-last4-wrap').style.display = card ? '' : 'none';
    if (!card) el.value = '';
  },
  // One typed before there was a list is kept as an extra choice.
  _fwdSetMethod(v) {
    const el = document.getElementById('fwd-e-method');
    if (v && ![...el.options].some(o => o.value === v)) el.add(new Option(v, v));
    el.value = v || '';
    this._fwdMethodChanged();
  },
  _fwdEntryMode(id) {
    this._fwdEditing = id;
    document.getElementById('fwd-entry-title').textContent = 'Change this amount';
    document.getElementById('fwd-e-save').textContent = 'Save Change';
  },
  _fwdEditEntry(id) {
    const e = this._fwd.entries.find(x => x.id === id);
    if (!e || !document.getElementById('fwd-entry')) return;
    for (const [k, v] of Object.entries({ kind: e.kind, date: e.entry_date, amount: e.amount, payee: e.payee, ref: e.reference, note: e.note })) document.getElementById(`fwd-e-${k}`).value = v ?? '';
    this._fwdSetMethod(e.method);
    document.getElementById('fwd-e-last4').value = e.card_last4 || '';
    document.getElementById('fwd-e-reimbursable').checked = !!e.reimbursable;
    this._fwdEntryMode(id);
    document.getElementById('fwd-entry').scrollIntoView({ block: 'center' });
  },
  async _fwdSaveEntry() {
    const v = id => document.getElementById(`fwd-e-${id}`).value;
    if (!(Number(v('amount')) > 0)) return this.alert('Enter an amount in USD above 0', 'error');
    const body = { kind: v('kind'), entry_date: v('date'), amount: v('amount'), payee: v('payee'), method: v('method'), card_last4: v('last4').trim(), reference: v('ref'), note: v('note'), reimbursable: document.getElementById('fwd-e-reimbursable').checked };
    if (body.card_last4 && !/^\d{4}$/.test(body.card_last4)) return this.alert('Enter the last 4 digits of the card', 'error');
    const id = this._fwdEditing;
    if (!await this._fwdFlush()) return;
    await this._fwdKeepTyped(() => this._fwdDo(id ? 'PUT' : 'POST', id ? `/entries/${id}` : '/entries', body, id ? 'Amount changed' : 'Amount added'),
      ['fwd-e-kind', 'fwd-e-date', 'fwd-e-amount', 'fwd-e-payee', 'fwd-e-method', 'fwd-e-last4', 'fwd-e-ref', 'fwd-e-note']);
  },
  async _fwdRemoveEntry(id) {
    if (!confirm('Remove this amount?')) return;
    if (!await this._fwdFlush()) return;
    if (this._fwdEditing === id) this._fwdEditing = null;
    await this._fwdKeepTyped(() => this._fwdDo('DELETE', `/entries/${id}`, undefined, 'Amount removed'));
  },

  async _fwdUpload() {
    const files = [...document.getElementById('fwd-doc-file').files], type = document.getElementById('fwd-doc-type').value;
    if (!files.length) return this.alert('Choose a file first', 'error');
    if (!await this._fwdFlush()) return;
    const btn = document.getElementById('fwd-doc-save');
    btn.disabled = true; btn.textContent = 'Uploading…';
    let sent = 0;
    await this._fwdKeepTyped(async () => {
      try {
        for (const f of files) {
          const fd = new FormData();
          fd.append('file', f); fd.append('document_type', type);
          const res = await fetch(`/api${this._fwdUrl('/attachments')}`, { method: 'POST', headers: { 'X-Pos-User': String(this.currentUser.id) }, body: fd });
          const json = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(`${f.name}: ${json.error || 'upload failed'}`);
          this._fwd = json; sent++;
        }
        this.alert(`${sent} document${sent === 1 ? '' : 's'} uploaded`);
      } catch (e) { this.alert(e.message, 'error'); }
      this._fwdPaint(true);
      return true;
    });
  },
  async _fwdRemoveDoc(id) {
    if (!confirm('Remove this document?')) return;
    if (!await this._fwdFlush()) return;
    await this._fwdKeepTyped(() => this._fwdDo('DELETE', `/attachments/${id}`, undefined, 'Document removed'));
  },

  // ── Staff: told when the forwarder updates a PO ─────────────
  // Everyone with Purchasing (owner, 2026-12-23). Polled each minute; a PO is
  // announced once the forwarder has left it alone for a bit, so a run of saves
  // is one notice. Per user in this browser: the last change announced (n) and
  // the last one there when they opened the PO (o), which clears the count.
  _fwdQuietMs: 2 * 60 * 1000,

  _startForwarderInbox() {
    clearInterval(this._fwdInboxTimer);
    this._fwdUpdates = [];
    if (this._isPortalUser() || !this.can('purchasing')) return this._paintForwarderBadges();
    this._pollForwarderUpdates();
    this._fwdInboxTimer = setInterval(() => this._pollForwarderUpdates(), 60000);
  },
  _stopForwarderInbox() {
    clearInterval(this._fwdInboxTimer);
    this._fwdInboxTimer = null;
    this._fwdUpdates = [];
    this._paintForwarderBadges();
  },

  _fwdSeen() {
    try { const s = JSON.parse(localStorage.getItem(`fwdUpdatesSeen:${this.currentUser?.id}`)); if (s?.n && s?.o) return s; } catch {}
    return { n: {}, o: {} };
  },
  _fwdSaveSeen(s) { try { localStorage.setItem(`fwdUpdatesSeen:${this.currentUser.id}`, JSON.stringify(s)); } catch {} },
  _fwdUnopened(poId) {
    const u = (this._fwdUpdates || []).find(x => x.po_id === poId);
    return !!u && u.last_id > (this._fwdSeen().o[poId] || 0);
  },
  _fwdMarkOpened(poId, d) {
    const last = d?.history?.[0]?.id;
    if (!last) return;
    const s = this._fwdSeen();
    s.n[poId] = s.o[poId] = last;
    this._fwdSaveSeen(s);
    this._paintForwarderBadges();
  },

  async _pollForwarderUpdates() {
    if (!this.currentUser || !this.can('purchasing')) return;
    const me = this.currentUser.id;
    let updates;
    try { updates = await this.api('GET', '/purchase-orders/forwarder-updates'); } catch { return; }
    if (this.currentUser?.id !== me) return;
    this._fwdUpdates = updates;
    const seen = this._fwdSeen(), esc = v => this.escapeAttr(v);
    const fresh = updates.filter(u => u.last_id > (seen.n[u.po_id] || 0) && Date.now() - this._toDate(u.last_at) >= this._fwdQuietMs);
    if (fresh.length > 2) {
      this._notify({
        title: `🚚 ${fresh.length} POs updated by the freight forwarder`,
        body: fresh.slice(0, 6).map(u => `<strong>${esc(u.po_number)}</strong> · ${esc(this._fwdStatusLabel[u.freight_status])} · ${esc(u.forwarder_name)}`).join('<br>') + (fresh.length > 6 ? `<br>and ${fresh.length - 6} more` : ''),
        actions: [{ label: 'Open Purchase Orders', primary: true, run: () => { this._purchasingTab = 'orders'; this.showSection('purchasing'); } }],
      });
    } else {
      for (const u of fresh) {
        const news = u.changes.filter(c => c.id > (seen.n[u.po_id] || 0));
        this._notify({
          title: `🚚 ${esc(u.po_number)} updated by ${esc(u.forwarder_name)}`,
          body: `Now <strong>${esc(this._fwdStatusLabel[u.freight_status])}</strong><div style="margin-top:4px;font-size:12px;overflow-wrap:anywhere">${news.slice(0, 4).map(c => esc(c.detail.length > 140 ? `${c.detail.slice(0, 140)}…` : c.detail)).join('<br>')}${news.length > 4 ? `<br>and ${news.length - 4} more changes` : ''}</div>`,
          actions: [{ label: 'Open PO', primary: true, run: () => this.viewPO(u.po_id) }],
        });
      }
    }
    // Forget POs with nothing recent, so this doesn't grow.
    const keep = m => Object.fromEntries(updates.filter(u => m[u.po_id]).map(u => [u.po_id, m[u.po_id]]));
    const next = { n: keep(seen.n), o: keep(seen.o) };
    for (const u of fresh) next.n[u.po_id] = u.last_id;
    this._fwdSaveSeen(next);
    this._paintForwarderBadges();
  },

  // POs with an update not opened yet, on the Purchasing menu item and tile.
  _paintForwarderBadges() {
    const n = this.currentUser ? (this._fwdUpdates || []).filter(u => this._fwdUnopened(u.po_id)).length : 0;
    for (const el of [document.querySelector('.nav-item[data-section="purchasing-hub"]'), document.querySelector('.hub-tile[data-section="purchasing"]')]) {
      if (!el) continue;
      let pill = el.querySelector('.count-pill.fwd-inbox');
      if (!n) { pill?.remove(); continue; }
      if (!pill) { pill = document.createElement('span'); pill.className = 'count-pill fwd-inbox'; el.appendChild(pill); }
      pill.textContent = n > 99 ? '99+' : n;
      pill.title = `${n} PO${n === 1 ? '' : 's'} updated by the freight forwarder`;
    }
  },

  // ── Staff: the panel on the PO view ─────────────────────────
  _fwdPanelHtml(po, d, forwarders) {
    if (!d) return '';
    const esc = v => this.escapeAttr(v), t = d.totals;
    const list = d.forwarder_id && !forwarders.some(f => f.id === d.forwarder_id) ? [{ id: d.forwarder_id, name: d.forwarder_name }, ...forwarders] : forwarders;
    const live = ['approved', 'partial', 'received'].includes(d.status);
    return `<div id="po-forwarding" style="margin-top:20px;border-top:1px solid var(--border);padding-top:14px">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
        <span style="font-weight:700;font-size:14px">Freight Forwarding</span>
        <button class="btn btn-sm ${live ? 'btn-primary' : 'btn-outline'}" id="po-fwd-open" onclick="App.openForwarding(${po.id})">${live ? 'Items, Costs & Documents' : 'Open'}</button>
      </div>
      <div style="font-size:13px;display:flex;flex-direction:column;gap:5px">
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><strong>Forwarder:</strong>
          <select id="po-forwarder" style="width:auto;max-width:280px" onchange="App._fwdAssign(${po.id}, this.value)"><option value="">${esc(po.supplier_name || 'The supplier')} (supplier on the PO)</option>${list.map(f => `<option value="${f.id}" ${f.id === d.forwarder_id ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}</select>
          ${list.length ? '' : '<span style="font-size:12px;color:var(--text-muted)">Forwarders appear here once they have a login (Employees → Supplier / freight forwarder login).</span>'}</div>
        <div><strong>Status:</strong> ${this._fwdBadge(d.summary.status)} &nbsp; ${this._fwdQtyText(d.summary)}</div>
        ${live && this._fwdStatusButtons(d, () => '') ? `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><strong>Mark as:</strong>${this._fwdStatusButtons(d, st => `App._fwdPanelStatus(${po.id}, '${st}')`)}</div>` : ''}
        ${d.freight_forwarded_at ? `<div><strong>All shipped:</strong> ${this.fmtDate(d.freight_forwarded_at)}</div>` : ''}
        ${d.freight_tracking_number ? `<div><strong>Tracking #:</strong> ${esc(d.freight_tracking_number)}</div>` : ''}
        ${d.freight_notes ? `<div style="white-space:pre-wrap"><strong>Notes:</strong> ${esc(d.freight_notes)}</div>` : ''}
        ${t.total || t.supplier_payment ? `<div><strong>Cost:</strong> ${this._fwdUsd(t.purchases)} purchases + ${this._fwdUsd(t.freight)} freight + ${this._fwdUsd(t.agent_fee)} agent fees = <strong>${this._fwdUsd(t.total)}</strong>${d.usd_rate && d.base_currency !== 'USD' ? ` <span style="color:var(--text-muted)">≈ ${this.fmt(t.total * d.usd_rate)}</span>` : ''}</div>` : ''}
        ${t.reimbursable ? `<div><strong>Reimbursable:</strong> ${this._fwdUsd(t.reimbursable)}</div>` : ''}
      </div></div>`;
  },
  async _fwdAssign(poId, id) {
    try { await this.api('PUT', `/purchase-orders/${poId}/forwarder`, { forwarder_id: id || null }); this.alert('Freight forwarder saved'); } catch (e) { this.alert(e.message, 'error'); }
    this.viewPO(poId);
  },
});
