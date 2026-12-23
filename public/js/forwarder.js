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
    const opt = (v, l) => `<option value="${v}" ${f.freight_status === v ? 'selected' : ''}>${l}</option>`;
    document.getElementById('content').innerHTML = `
      <div class="section-header"><h2>Purchase Orders <span id="fwd-who" style="font-size:14px;font-weight:400;color:var(--text-muted)"></span></h2></div>
      <div class="card" style="margin-bottom:12px;padding:12px 16px">
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <input id="fwd-q" type="search" value="${this.escapeAttr(f.q)}" placeholder="Search PO #, supplier, order #, tracking # or item…" style="flex:1;min-width:200px" oninput="App._fwdFilterChanged(true)">
          <select id="fwd-status" style="width:190px" onchange="App._fwdFilterChanged()">
            ${opt('open', 'To do (not shipped)')}${opt('', 'All')}${Object.entries(this._fwdStatusLabel).map(([v, l]) => opt(v, l)).join('')}
          </select>
        </div>
      </div>
      <div class="card" id="fwd-list"><div class="empty-state"><p>Loading...</p></div></div>`;
    await this._fwdLoadList();
  },

  _fwdFilterChanged(typing) {
    this._fwdFilters = { q: document.getElementById('fwd-q').value.trim(), freight_status: document.getElementById('fwd-status').value };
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
    el.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>PO #</th><th>Buy from</th><th>For</th><th>Approved</th><th>Needed by</th><th>Items</th><th>Documents</th><th>Status</th><th></th></tr></thead>
      <tbody>${data.orders.map(o => `<tr>
        <td class="fw-600">${esc(o.po_number)}${o.vendor_order_number ? `<div style="font-size:11px;font-weight:400;color:var(--text-muted)">Order # ${esc(o.vendor_order_number)}</div>` : ''}</td>
        <td>${esc(o.supplier_name || '-')}</td><td>${esc(o.branch_name || '-')}</td>
        <td>${o.approved_at ? this.fmtDate(o.approved_at) : '-'}</td><td>${o.expected_date ? this.fmtDate(o.expected_date) : '-'}</td>
        <td>${o.line_count}</td><td>${o.document_count || '-'}</td>
        <td>${o.status === 'cancelled' ? '<span class="badge-pill badge-danger">Cancelled</span>' : this._fwdBadge(o.freight_status)}</td>
        <td><button class="btn btn-sm btn-primary" onclick="App.openForwarding(${o.id})">Open</button></td></tr>`).join('')
        || `<tr><td colspan="9" class="empty-state">${this._fwdFilters.q || this._fwdFilters.freight_status ? 'No purchase orders match' : 'No purchase orders yet'}</td></tr>`}</tbody></table></div>`;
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

  _fwdPaint(keepScroll) {
    const portal = this._isPortalUser();
    const top = keepScroll ? document.querySelector('#fwd-body')?.scrollTop : 0;
    const html = this._fwdHtml(portal);
    const overlay = portal ? (this.showModal(html), null) : this.showSecondaryModal(html);
    // Closing with typed quantities or costs asks first, and the PO behind is redrawn.
    const x = (overlay || document).querySelector('#fwd-modal .modal-close');
    if (x) { const btn = x.cloneNode(true); x.replaceWith(btn); btn.addEventListener('click', () => this.closeForwarding()); }
    if (top) document.querySelector('#fwd-body').scrollTop = top;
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
      const u = this._orderLineUnit(l), dis = live ? '' : 'disabled';
      return `<tr data-fwd-line="${l.id}">
        <td style="min-width:180px"><span class="fw-600">${esc(u.name)}</span><div style="font-size:11px;color:var(--text-muted)">${esc([l.sku, u.unit].filter(Boolean).join(' · '))}</div>
          ${l.notes ? `<div style="font-size:11px;color:var(--text-muted)">${esc(l.notes)}</div>` : ''}
          ${/^https?:\/\//i.test(l.product_url || '') ? `<a href="${esc(l.product_url)}" target="_blank" rel="noopener noreferrer" style="font-size:11px;color:var(--primary)">🔗 Item link</a>` : ''}</td>
        <td style="text-align:center">${l.quantity_ordered}</td>
        <td style="white-space:nowrap">${esc(d.currency)} ${this._n2(l.unit_cost)}</td>
        <td><input class="fwd-buy" type="number" min="0" step="any" value="${l.purchased}" style="width:76px" ${dis} oninput="App._fwdLineTyped(this)"></td>
        <td><select class="fwd-rest" style="width:125px" ${dis} onchange="App._fwdLineTyped(this)">${['pending', 'outstanding', 'unavailable'].map(r => `<option value="${r}" ${l.rest_status === r ? 'selected' : ''}>${this._fwdStatusLabel[r]}</option>`).join('')}</select><div class="fwd-rest-qty" style="font-size:11px;color:var(--text-muted)"></div></td>
        <td><input class="fwd-cost" type="number" min="0" step="any" value="${l.actual_cost ?? ''}" placeholder="0.00" style="width:92px" ${dis} oninput="App._fwdLineTyped(this)"></td>
        <td><input class="fwd-ship" type="number" min="0" step="any" value="${l.shipped}" style="width:76px" ${dis} oninput="App._fwdLineTyped(this)"></td>
        <td><input class="fwd-note" value="${esc(l.note || '')}" style="width:130px" ${dis} oninput="App._fwdLineTyped(this)"></td></tr>`;
    };
    const rate = d.usd_rate, base = d.base_currency;
    const inBase = n => !portal && rate && base !== 'USD' ? ` <span style="font-size:11px;color:var(--text-muted);font-weight:400">≈ ${esc(base)} ${this._n2(n * rate)}</span>` : '';
    const row = (l, n, bold) => `<div style="display:flex;justify-content:space-between;gap:16px;${bold ? 'font-weight:700;border-top:1px solid var(--border);padding-top:4px;margin-top:4px' : ''}"><span>${l}</span><span>${this._fwdUsd(n)}${inBase(n)}</span></div>`;
    const docUrl = a => portal ? `/api/forwarder/orders/${d.id}/attachments/${a.id}/download` : `/api/purchase-orders/${d.id}/attachments/${a.id}/download`;
    return `<div class="modal" id="fwd-modal" style="max-width:1080px">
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
        <div class="table-wrap"><table>
          <thead><tr><th>Item</th><th>Ordered</th><th>PO cost</th><th>Purchased</th><th>The rest is</th><th>Actual cost each (USD)</th><th>Shipped</th><th>Note</th></tr></thead>
          <tbody>${d.lines.map(line).join('')}</tbody></table></div>
        ${live ? '<div style="text-align:right;margin-top:8px"><button class="btn btn-primary btn-sm" id="fwd-save-lines" onclick="App._fwdSaveLines()">Save Items</button></div>' : ''}

        <div style="${head}">Order and shipping details</div>
        <div class="input-row">
          <div class="form-group"><label>Vendor Order/Quote #</label><input id="fwd-order-no" value="${esc(d.vendor_order_number || '')}" placeholder="e.g. Amazon order #"></div>
          <div class="form-group"><label>Freight Tracking #</label><input id="fwd-tracking" value="${esc(d.freight_tracking_number || '')}"></div>
        </div>
        <div class="form-group"><label>Notes <span style="font-weight:400;font-size:12px;color:var(--text-muted)">(${portal ? 'the store sees these' : 'the freight forwarder sees these'})</span></label><textarea id="fwd-notes" rows="2">${esc(d.freight_notes || '')}</textarea></div>
        <div style="text-align:right"><button class="btn btn-primary btn-sm" id="fwd-save-details" onclick="App._fwdSaveDetails()">Save Details</button></div>

        <div style="${head}">Payments, freight and fees (USD)</div>
        ${d.entries.length ? `<div class="table-wrap"><table><thead><tr><th>Date</th><th>For</th><th>Paid to</th><th>Method</th><th>Reference</th><th>Note</th><th style="text-align:right">Amount</th><th></th></tr></thead><tbody>
          ${d.entries.map(e => `<tr><td>${this.fmtDate(e.entry_date)}</td><td>${esc((this._fwdKindLabel[e.kind] || e.kind).split(' (')[0])}</td><td>${esc(e.payee || '-')}</td><td>${esc(e.method || '-')}</td><td>${esc(e.reference || '-')}</td><td>${esc(e.note || '')}</td>
            <td class="fw-600" style="text-align:right;white-space:nowrap">${this._fwdUsd(e.amount)}</td><td style="white-space:nowrap"><button class="btn btn-sm btn-outline" title="Change" onclick="App._fwdEditEntry(${e.id})">✎</button> <button class="btn btn-sm btn-danger" title="Remove" onclick="App._fwdRemoveEntry(${e.id})">✕</button></td></tr>`).join('')}</tbody></table></div>` : '<div style="font-size:13px;color:var(--text-muted);margin-bottom:8px">Nothing recorded yet.</div>'}
        ${canCost ? `<div id="fwd-entry" style="border:1px solid var(--border);border-radius:6px;padding:10px 12px;margin-top:8px">
          <div id="fwd-entry-title" style="font-weight:600;font-size:13px;margin-bottom:6px">Add an amount</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end">
            <div><label style="font-size:12px">For</label><select id="fwd-e-kind" style="width:215px">${Object.entries(this._fwdKindLabel).map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
            <div><label style="font-size:12px">Date</label><input id="fwd-e-date" type="date" value="${this._storeDay()}" style="width:145px"></div>
            <div><label style="font-size:12px">Amount (USD)</label><input id="fwd-e-amount" type="number" min="0" step="0.01" style="width:120px"></div>
            <div><label style="font-size:12px">Paid to</label><input id="fwd-e-payee" style="width:150px"></div>
            <div><label style="font-size:12px">Method</label><input id="fwd-e-method" placeholder="Card, wire…" style="width:110px"></div>
            <div><label style="font-size:12px">Reference</label><input id="fwd-e-ref" style="width:130px"></div>
            <div><label style="font-size:12px">Note</label><input id="fwd-e-note" style="width:150px"></div>
            <button class="btn btn-primary btn-sm" id="fwd-e-save" onclick="App._fwdSaveEntry()">Add</button>
          </div></div>` : ''}
        <div id="fwd-totals" style="max-width:460px;margin:12px 0 0 auto;font-size:13px;line-height:1.7">
          ${row('Items at actual cost', t.goods)}${t.purchase_extra ? row('Other purchase costs', t.purchase_extra) : ''}${row('Freight / shipping', t.freight)}${row('Agent fees', t.agent_fee)}${row('Total cost', t.total, true)}
          <div style="margin-top:6px">${row('Paid to suppliers', t.supplier_payment)}${row(t.unpaid < 0 ? 'Paid over the purchase cost' : 'Purchase cost not yet paid', Math.abs(t.unpaid))}</div>
          ${t.uncosted ? `<div style="color:var(--warning,#d97706);font-size:12px">${t.uncosted} purchased item${t.uncosted === 1 ? ' has' : 's have'} no actual cost yet.</div>` : ''}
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

  _fwdLineTyped(el) {
    this._fwdDirty = true;
    const tr = el.closest('tr'), l = this._fwd.lines.find(x => x.id === Number(tr.dataset.fwdLine));
    const rest = Math.max(0, Math.round((l.quantity_ordered - (Number(tr.querySelector('.fwd-buy').value) || 0)) * 1000) / 1000);
    tr.querySelector('.fwd-rest-qty').textContent = rest ? `${rest} not purchased` : 'All purchased';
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
    const lines = [...document.querySelectorAll('[data-fwd-line]')].map(tr => {
      const l = this._fwd.lines.find(x => x.id === Number(tr.dataset.fwdLine)), out = { id: l.id };
      for (const [k, c, was] of [['purchased', '.fwd-buy', l.purchased], ['rest_status', '.fwd-rest', l.rest_status], ['unit_cost', '.fwd-cost', l.actual_cost], ['shipped', '.fwd-ship', l.shipped], ['note', '.fwd-note', l.note]]) {
        const v = tr.querySelector(c).value;
        if (v !== String(was ?? '')) out[k] = v;
      }
      return out;
    }).filter(l => Object.keys(l).length > 1);
    if (!lines.length) { this._fwdDirty = false; if (silent !== true) this.alert('Nothing has changed'); return true; }
    return this._fwdKeepTyped(() => this._fwdDo('PATCH', '/lines', { lines }, silent === true ? null : 'Items saved'));
  },
  // Redrawing after one part is saved keeps what's typed in the other parts.
  async _fwdKeepTyped(fn, skip = []) {
    const ids = ['fwd-order-no', 'fwd-tracking', 'fwd-notes', 'fwd-e-kind', 'fwd-e-date', 'fwd-e-amount', 'fwd-e-payee', 'fwd-e-method', 'fwd-e-ref', 'fwd-e-note'].filter(i => !skip.includes(i));
    const was = ids.map(i => [i, document.getElementById(i)?.value]);
    const editing = this._fwdEditing;
    const ok = await fn();
    if (ok) {
      for (const [i, v] of was) { const el = document.getElementById(i); if (el && v !== undefined) el.value = v; }
      if (editing && !skip.includes('fwd-e-amount')) this._fwdEntryMode(editing);
      else this._fwdEditing = null;
    }
    return ok;
  },

  // The statuses that would change something on this PO.
  _fwdStatusButtons(d, onclick) {
    const canBuy = d.lines.some(l => l.rest > 0 && l.rest_status !== 'unavailable');
    const other = st => d.lines.some(l => l.rest > 0 && l.rest_status !== st);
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

  _fwdEntryMode(id) {
    this._fwdEditing = id;
    document.getElementById('fwd-entry-title').textContent = 'Change this amount';
    document.getElementById('fwd-e-save').textContent = 'Save Change';
  },
  _fwdEditEntry(id) {
    const e = this._fwd.entries.find(x => x.id === id);
    if (!e || !document.getElementById('fwd-entry')) return;
    for (const [k, v] of Object.entries({ kind: e.kind, date: e.entry_date, amount: e.amount, payee: e.payee, method: e.method, ref: e.reference, note: e.note })) document.getElementById(`fwd-e-${k}`).value = v ?? '';
    this._fwdEntryMode(id);
    document.getElementById('fwd-entry').scrollIntoView({ block: 'center' });
  },
  async _fwdSaveEntry() {
    const v = id => document.getElementById(`fwd-e-${id}`).value;
    if (!(Number(v('amount')) > 0)) return this.alert('Enter an amount in USD above 0', 'error');
    const body = { kind: v('kind'), entry_date: v('date'), amount: v('amount'), payee: v('payee'), method: v('method'), reference: v('ref'), note: v('note') };
    const id = this._fwdEditing;
    if (!await this._fwdFlush()) return;
    await this._fwdKeepTyped(() => this._fwdDo(id ? 'PUT' : 'POST', id ? `/entries/${id}` : '/entries', body, id ? 'Amount changed' : 'Amount added'),
      ['fwd-e-kind', 'fwd-e-date', 'fwd-e-amount', 'fwd-e-payee', 'fwd-e-method', 'fwd-e-ref', 'fwd-e-note']);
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
        ${t.total || t.supplier_payment ? `<div><strong>Actual cost:</strong> ${this._fwdUsd(t.purchases)} purchases + ${this._fwdUsd(t.freight)} freight + ${this._fwdUsd(t.agent_fee)} agent fees = <strong>${this._fwdUsd(t.total)}</strong>${d.usd_rate && d.base_currency !== 'USD' ? ` <span style="color:var(--text-muted)">≈ ${this.fmt(t.total * d.usd_rate)}</span>` : ''}</div>` : ''}
      </div></div>`;
  },
  async _fwdAssign(poId, id) {
    try { await this.api('PUT', `/purchase-orders/${poId}/forwarder`, { forwarder_id: id || null }); this.alert('Freight forwarder saved'); } catch (e) { this.alert(e.message, 'error'); }
    this.viewPO(poId);
  },
});
