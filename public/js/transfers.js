// Branch transfers and transfer dispatch.
Object.assign(App, {
  // ─── Branch Transfers ─────────────────────────────────────
  // ─── Transfers sent but not received ─────────────────────────────────
  // GET /transfers/not-received: sent (pending / in transit) at least
  // `days` (setting transfer_not_received_days, default 2) ago and still not
  // received — coming to the person's branches (transfers_receive) or sent
  // from them (transfers_approve). Checked at sign-in and every 15 minutes;
  // a notice once a store day while there are any, a card on Home and a
  // banner on Branch Transfers.
  _startTransfersNotReceived() {
    clearInterval(this._trfLateTimer);
    this._trfLate = null;
    if (!this.can('transfers_receive') && !this.can('transfers_approve')) return;
    this._pollTransfersNotReceived();
    this._trfLateTimer = setInterval(() => this._pollTransfersNotReceived(), 15 * 60000);
  },

  _stopTransfersNotReceived() {
    clearInterval(this._trfLateTimer);
    this._trfLateTimer = null;
    this._trfLate = null;
  },

  async _pollTransfersNotReceived() {
    if (!this.currentUser) return;
    let late;
    try { late = await this.api('GET', '/transfers/not-received'); } catch { return; }
    if (!this.currentUser) return;
    this._trfLate = late;
    if (this.section === 'home') this._paintHomeTransfersLate();
    if (!late.count) return;
    const key = `trfLateNotified:${this.currentUser.id}`;
    const today = this._storeDay(new Date());
    if (localStorage.getItem(key) === today) return;
    try { localStorage.setItem(key, today); } catch {}
    const customer = late.transfers.filter(t => t.transaction_id && t.sale_status === 'completed').length;
    this._notify({
      title: `🚚 ${late.count} transfer${late.count === 1 ? '' : 's'} sent but not received`,
      body: `Sent ${late.days}+ days ago and still not counted in at ${[...new Set(late.transfers.map(t => this.escapeAttr(t.to_branch_name)))].join(', ')}${customer ? ` — <strong>${customer} for paid customer orders</strong>` : ''}. If the goods arrived, receive them; if they never left, the sending branch cancels the transfer.`,
      actions: [{ label: 'Open Branch Transfers', primary: true, run: () => this.showSection('transfers') }],
    });
  },

  // One line per late transfer, with View and (if it can be received here) Receive.
  _transfersLateListHtml(list, { compact = false } = {}) {
    const esc = v => this.escapeAttr(v == null ? '' : String(v));
    return list.map(t => `<div style="display:flex;gap:8px;align-items:center;justify-content:space-between;padding:6px 0;border-top:1px solid var(--border);font-size:${compact ? 12 : 13}px">
      <div style="min-width:0">
        <div><strong>${esc(t.transfer_number)}</strong> ${esc(t.from_branch_name)} → ${esc(t.to_branch_name)} · <span style="color:var(--danger);font-weight:600">${Math.floor(t.days_since_sent)} day${Math.floor(t.days_since_sent) === 1 ? '' : 's'}</span>${t.transaction_id && t.sale_status === 'completed' ? ` <span class="badge-pill" style="background:#ede7f6;color:#5e35b1">Customer order${t.sale_number ? ` ${esc(t.sale_number)}` : ''}</span>` : ''}</div>
        <div style="color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t.item_summary)}</div>
      </div>
      <div style="display:flex;gap:4px;flex-shrink:0">
        <button class="btn btn-sm btn-secondary" onclick="App.viewTransfer(${t.id})">View</button>
        ${this.can('transfers_receive') ? `<button class="btn btn-sm btn-success" onclick="App.showReceiveTransfer(${t.id})">Receive</button>` : ''}
      </div>
    </div>`).join('');
  },

  async _paintTransfersLateBanner() {
    if (!this.can('transfers_receive') && !this.can('transfers_approve')) return;
    const late = await this.api('GET', '/transfers/not-received').catch(() => null);
    const el = document.getElementById('trf-late-banner');
    if (!el || !late) return;
    this._trfLate = late;
    el.innerHTML = late.count ? `<div class="card" style="margin-bottom:12px;border-left:4px solid var(--danger)">
      <div class="fw-600" style="margin-bottom:4px">🚚 ${late.count} transfer${late.count === 1 ? '' : 's'} sent ${late.days}+ days ago and not received</div>
      <div style="font-size:12px;color:var(--text-muted);margin-bottom:4px">If the goods arrived, Receive them so the stock (and any customer order) is right. If they never left, the sending branch opens the transfer and cancels it, which puts its stock back.</div>
      ${this._transfersLateListHtml(late.transfers)}
    </div>` : '';
  },

  _paintHomeTransfersLate() {
    const el = document.getElementById('home-trf-late');
    const late = this._trfLate;
    if (!el) return;
    if (!late?.count) { el.style.display = 'none'; return; }
    el.style.display = '';
    el.innerHTML = `<h3>🚚 Transfers not received</h3>
      <div style="font-size:12px;color:var(--text-muted);margin-bottom:4px">Sent ${late.days}+ days ago. Receive them if the goods arrived; the sending branch cancels any that never left.</div>
      ${this._transfersLateListHtml(late.transfers.slice(0, 6), { compact: true })}
      ${late.count > 6 ? `<div style="font-size:12px;margin-top:6px"><a href="#" onclick="event.preventDefault();App.showSection('transfers')">All ${late.count} on Branch Transfers →</a></div>` : ''}`;
  },

  // One row of the Branch Transfers table (extra = an older one the search
  // fetched from the server, removed when the search changes).
  _transferRowHtml(t, extra = false) {
    const statusColor = this._transferStatusColor;
    return `                <tr data-trf-id="${t.id}" data-trf-num="${(t.transfer_number||'').toLowerCase()}" data-trf-sale="${(t.sale_number||'').toLowerCase()}"${extra ? ' data-trf-extra="1"' : ''}>
                  <td class="fw-600">${t.transfer_number}${this._transferCustomerOrderBadge(t)}</td>
                  <td>${t.from_branch_name||'-'}</td>
                  <td>${t.to_branch_name||'-'}</td>
                  <td><span class="badge-pill ${statusColor[t.status]||'badge-info'}">${this._transferStatusLabel(t.status, t)}</span>${t.is_quick ? ' <span class="badge-pill badge-secondary" title="Quick transfer — moved instantly">⚡ Quick</span>' : ''}</td>
                  <td style="color:var(--text-muted)">${this.fmtDate(t.created_at)}</td>
                  <td style="color:var(--text-muted)">${t.received_at ? this.fmtDate(t.received_at) : '—'}</td>
                  <td>
                    <button class="btn btn-sm btn-secondary" onclick="App.viewTransfer(${t.id})">View</button>
                    ${t.status==='requested' && this.can('transfers_approve') ? `<button class="btn btn-sm btn-primary" onclick="App.showSendTransfer(${t.id})">Review &amp; Send</button>` : ''}
                    ${t.status==='requested'||t.status==='pending' ? `<button class="btn btn-sm btn-outline" onclick="App.printTransferPickList(${t.id})" title="Print Pick List">🗒 Pick List</button>` : ''}
                    ${(t.status==='pending'||t.status==='in_transit') && this.can('transfers_receive') ? `<button class="btn btn-sm btn-success" onclick="App.showReceiveTransfer(${t.id})">Receive</button>` : ''}
                  </td>
                </tr>`;
  },

  async renderTransfers() {
    const c = document.getElementById('content');
    c.innerHTML = '<div class="empty-state"><p>Loading...</p></div>';
    // The latest 100, plus every transfer still open however old (a sent
    // transfer nobody received used to drop off the list).
    const [latest, open] = await Promise.all([
      this.api('GET', '/transfers?limit=100'),
      this.api('GET', '/transfers?open=1&limit=1000'),
    ]);
    const seen = new Set();
    const transfers = [...open, ...latest].filter(t => !seen.has(t.id) && seen.add(t.id))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || b.id - a.id);
    if (this.section !== 'transfers') return;
    const branches = this.currentUser.branches || [];
    const statusColor = this._transferStatusColor;
    c.innerHTML = `
      <div class="section-header">
        <h2>Branch Transfers</h2>
        <div style="display:flex;gap:8px">
          ${this.can('transfers_quick') ? `<button class="btn btn-outline" onclick="App.showTransferForm(null, { quick: true })" title="Move stock between branches instantly — no request, pickup or receiving">⚡ Quick Transfer</button>` : ''}
          ${this.can('transfers_create') ? `<button class="btn btn-primary" onclick="App.showTransferForm()">+ Request Transfer</button>` : ''}
        </div>
      </div>
      <div id="trf-late-banner"></div>
      <div class="card">
        <div style="margin-bottom:10px;display:flex;gap:12px;align-items:center;flex-wrap:wrap">
          <div class="search-bar" style="max-width:280px">
            <svg viewBox="0 0 24 24" fill="currentColor" width="16" height="16"><path d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>
            <input type="text" id="trf-search" placeholder="Search transfer # or sale #..." style="width:220px">
          </div>
          <span style="font-size:12px;color:var(--text-muted)">Shows the latest 100 and every transfer not yet received; the search looks through all of them.</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Transfer #</th><th>From</th><th>To</th><th>Status</th><th>Created</th><th>Date Received</th><th>Actions</th></tr></thead>
            <tbody id="trf-tbody">
              ${transfers.length ? transfers.map(t => this._transferRowHtml(t)).join('') : '<tr><td colspan="7" class="empty-state">No transfers yet</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>`;
    this._paintTransfersLateBanner();
    const trfSearch = document.getElementById('trf-search');
    if (trfSearch) {
      let timer = null;
      trfSearch.addEventListener('input', () => {
        const q = trfSearch.value.toLowerCase().trim();
        document.querySelectorAll('#trf-tbody tr[data-trf-num]').forEach(row => {
          if (row.dataset.trfExtra) { row.remove(); return; }
          row.style.display = !q || row.dataset.trfNum.includes(q) || (row.dataset.trfSale || '').includes(q) ? '' : 'none';
        });
        // Older transfers aren't on the page: ask the server for matches.
        clearTimeout(timer);
        if (q.length < 3) return;
        timer = setTimeout(async () => {
          const found = await this.api('GET', `/transfers?q=${encodeURIComponent(q)}&limit=50`).catch(() => []);
          if (trfSearch.value.toLowerCase().trim() !== q) return;
          const tbody = document.getElementById('trf-tbody');
          const shown = new Set([...tbody.querySelectorAll('tr[data-trf-id]')].map(r => r.dataset.trfId));
          for (const t of found) if (!shown.has(String(t.id))) tbody.insertAdjacentHTML('beforeend', this._transferRowHtml(t, true));
        }, 300);
      });
    }
    this._transferBranches = branches;
  },

  // prefill (optional): { fromBranchId, productId } — used by Rental Items'
  // "Transfer" action to jump straight into a transfer of one specific item
  // instead of making the user reselect the branch and product by hand.
  // A transfer starts as a request: the branch that needs stock asks another
  // branch for it; the inventory team there sets what's actually sent
  // (showSendTransfer) and the requesting branch receives it.
  // { quick: true } — Quick Transfer (transfers_quick): pick any source and
  // destination and the stock moves at once (POST /transfers/quick), for
  // branches in the same building.
  async showTransferForm(prefill, { quick = false } = {}) {
    // Ask any branch, for one of your own (the one receiving it).
    const myBranches = this.currentUser.branches || [];
    const allBranches = await this.api('GET', '/branches').catch(() => myBranches);
    const toBranches = quick ? allBranches : myBranches;
    this._transferProducts = [];
    this._transferItemIdx = 0;
    this._transferQuick = quick;
    this.showModal(`
      <div class="modal" style="max-width:720px">
        <div class="modal-header"><span class="modal-title">${quick ? '⚡ Quick Transfer' : 'Request Branch Transfer'}</span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          <p style="font-size:13px;color:var(--text-muted);margin:0 0 12px">${quick ? 'Stock moves the moment you click Transfer — out of the source branch and into the destination. No request, pickup or receiving; use it for branches in the same building.' : "No stock moves yet — the sending branch's inventory team confirms the quantities and sends it, then you receive it."}</p>
          <div class="input-row">
            <div class="form-group"><label>${quick ? 'From (source branch)' : 'Request From (sending branch)'} *</label>
              <select id="trf-from" onchange="App.onTransferFromChange()">
                <option value="">-- Select Source --</option>
                ${allBranches.map(b => `<option value="${b.id}" ${prefill?.fromBranchId && String(prefill.fromBranchId)===String(b.id)?'selected':''}>${b.name}</option>`).join('')}
              </select>
            </div>
            <div class="form-group"><label>${quick ? 'To (destination branch)' : 'Deliver To (receiving branch)'} *</label>
              <select id="trf-to">
                <option value="">-- Select Destination --</option>
                ${toBranches.map(b => `<option value="${b.id}" ${!quick && myBranches.length === 1 ? 'selected' : ''}>${b.name}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="form-group"><label>Notes</label><input id="trf-notes"></div>
          <div style="margin-bottom:10px">
            <div class="card-header"><span class="card-title">${quick ? 'Items to Move' : 'Items Requested'}</span><button class="btn btn-sm btn-outline" id="trf-add-btn" onclick="App.addTransferItem()" disabled>+ Add Item</button></div>
            <div id="trf-items"><p style="color:var(--text-muted);font-size:13px;padding:8px 0">Select a source branch to load available products.</p></div>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
          <button class="btn btn-primary" id="trf-save" onclick="App.saveTransfer()">${quick ? '⚡ Transfer Now' : 'Send Request'}</button>
        </div>
      </div>`);
    if (prefill?.fromBranchId) await this.onTransferFromChange(prefill.productId);
    // Item lines are added dynamically (addTransferItem), so this closes
    // whichever trfi-prod-dd-* dropdown is currently open rather than
    // binding to a specific line's id — same pattern as the Quotation
    // item picker.
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.trfi-prod-search-wrap')) {
        document.querySelectorAll('[id^="trfi-prod-dd-"]').forEach(dd => { dd.style.display = 'none'; });
      }
    });
  },

  // preselectedId (optional): passed through when the source-branch load was
  // triggered by showTransferForm's prefill, so the one item it cares about
  // gets added automatically instead of leaving the item list empty.
  async onTransferFromChange(preselectedId) {
    const branchId = document.getElementById('trf-from')?.value;
    const container = document.getElementById('trf-items');
    const addBtn = document.getElementById('trf-add-btn');
    if (!container) return;
    if (!branchId) {
      this._transferProducts = [];
      this._transferItemIdx = 0;
      container.innerHTML = '<p style="color:var(--text-muted);font-size:13px;padding:8px 0">Select a source branch to load available products.</p>';
      if (addBtn) addBtn.disabled = true;
      return;
    }
    container.innerHTML = '<p style="color:var(--text-muted);font-size:13px;padding:8px 0">Loading…</p>';
    const all = await this.api('GET', `/products?active=1&branch_id=${branchId}`);
    // A rental item's stock_qty is the total owned count, not what's free to
    // move — units currently out on an active rental from this branch don't
    // physically sit on the shelf here, so they're excluded from what can be
    // transferred (matches the same subtraction the server enforces).
    all.forEach(p => { p.available_qty = (p.stock_qty || 0) - (p.rental_outstanding_qty || 0); });
    this._transferProducts = all.filter(p => p.available_qty > 0);
    this._transferItemIdx = 0;
    container.innerHTML = '';
    if (addBtn) addBtn.disabled = false;
    if (this._transferProducts.length === 0) {
      container.innerHTML = '<p style="color:var(--text-muted);font-size:13px;padding:8px 0">No products with available stock at this branch.</p>';
      if (addBtn) addBtn.disabled = true;
      return;
    }
    this.addTransferItem(preselectedId);
  },

  addTransferItem(preselectedId) {
    const container = document.getElementById('trf-items');
    if (!container) return;
    const products = this._transferProducts || [];
    if (!products.length) return;
    const idx = this._transferItemIdx++;
    const preselectedProduct = preselectedId ? products.find(p => String(p.id) === String(preselectedId)) : null;
    const prefillLabel = preselectedProduct ? `${preselectedProduct.name} (${preselectedProduct.sku})${preselectedProduct.is_rental?' [Rental]':''} — Avail: ${preselectedProduct.available_qty}` : '';
    const div = document.createElement('div');
    div.className = 'po-receive-row';
    div.id = `trf-item-${idx}`;
    div.innerHTML = `
      <span class="trfi-prod-search-wrap" style="flex:2;position:relative">
        <input type="text" id="trfi-prod-search-${idx}" placeholder="Search products…" autocomplete="off" style="width:100%"
          value="${this.escapeAttr(prefillLabel)}"
          oninput="App._filterTransferItemOptions(${idx},this.value)" onfocus="App._filterTransferItemOptions(${idx},this.value)">
        <input type="hidden" id="trfi-prod-${idx}" value="${preselectedProduct?preselectedProduct.id:''}" data-stock="${preselectedProduct?preselectedProduct.available_qty:''}">
        <div id="trfi-prod-dd-${idx}" style="display:none;position:absolute;top:100%;left:0;right:0;background:var(--bg);border:1px solid var(--border);border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.18);z-index:200;max-height:220px;overflow-y:auto;margin-top:2px"></div>
      </span>
      <input id="trfi-qty-${idx}" type="number" min="1" value="1" style="width:80px" placeholder="Qty">
      <span id="trfi-stock-${idx}" style="font-size:12px;color:var(--text-muted);white-space:nowrap">${preselectedProduct?`Avail: ${preselectedProduct.available_qty}`:''}</span>
      <button class="btn btn-sm btn-danger" onclick="document.getElementById('trf-item-${idx}').remove()">✕</button>`;
    container.appendChild(div);
  },

  // Searchable replacement for what used to be a plain <select> of every
  // product available at the source branch — same pattern as the
  // Quotation item picker. saveTransfer reads trfi-prod-${idx}'s value
  // directly (a hidden input here, same id/semantics as the old select).
  _filterTransferItemOptions(idx, query) {
    const dd = document.getElementById(`trfi-prod-dd-${idx}`);
    if (!dd) return;
    const q = (query || '').toLowerCase().trim();
    const matches = (this._transferProducts || []).filter(p => !q || `${p.name} ${p.sku || ''}`.toLowerCase().includes(q));
    dd.innerHTML = matches.length ? matches.slice(0, 50).map(p => `
      <div class="nav-item" style="padding:8px 10px;cursor:pointer;color:var(--text)" onclick="App._selectTransferItemOption(${idx},${p.id})">
        <strong>${p.name}${p.is_rental?' [Rental]':''}</strong>
        <div style="font-size:11px;color:var(--text-muted)">Avail: ${p.available_qty}${p.sku ? ' · ' + p.sku : ''}</div>
      </div>`).join('') : `<div style="padding:10px;color:var(--text-muted);font-size:13px">No products found</div>`;
    dd.style.display = '';
  },

  _selectTransferItemOption(idx, productId) {
    const p = (this._transferProducts || []).find(x => x.id === productId);
    if (!p) return;
    const hidden = document.getElementById(`trfi-prod-${idx}`);
    const searchEl = document.getElementById(`trfi-prod-search-${idx}`);
    const dd = document.getElementById(`trfi-prod-dd-${idx}`);
    if (hidden) { hidden.value = productId; hidden.dataset.stock = p.available_qty; }
    if (searchEl) searchEl.value = `${p.name} (${p.sku})${p.is_rental?' [Rental]':''} — Avail: ${p.available_qty}`;
    if (dd) dd.style.display = 'none';
    this.onTransferProductChange(idx);
  },

  onTransferProductChange(idx) {
    const hidden = document.getElementById(`trfi-prod-${idx}`);
    const stockEl = document.getElementById(`trfi-stock-${idx}`);
    const qtyEl = document.getElementById(`trfi-qty-${idx}`);
    if (!hidden || !hidden.value) { if (stockEl) stockEl.textContent = ''; return; }
    const stock = parseInt(hidden.dataset.stock) || 0;
    if (stockEl) stockEl.textContent = `Avail: ${stock}`;
  },

  async saveTransfer() {
    const from_branch_id = document.getElementById('trf-from').value;
    const to_branch_id = document.getElementById('trf-to').value;
    const notes = document.getElementById('trf-notes').value;
    if (!from_branch_id) { this.alert('Select a source branch', 'error'); return; }
    if (!to_branch_id) { this.alert('Select a destination branch', 'error'); return; }
    if (from_branch_id === to_branch_id) { this.alert('Source and destination must differ', 'error'); return; }
    const items = [];
    document.querySelectorAll('#trf-items [id^="trf-item-"]').forEach(line => {
      const idx = line.id.replace('trf-item-','');
      const product_id = document.getElementById(`trfi-prod-${idx}`)?.value;
      if (!product_id) return;
      const qty = parseInt(document.getElementById(`trfi-qty-${idx}`).value) || 1;
      items.push({ product_id, quantity: qty });
    });
    if (!items.length) { this.alert('Add at least one item', 'error'); return; }
    const quick = this._transferQuick;
    const btn = document.getElementById('trf-save');
    if (btn) btn.disabled = true;
    try {
      const t = await this.api('POST', quick ? '/transfers/quick' : '/transfers', { from_branch_id, to_branch_id, notes, items });
      this.closeModal();
      this.alert(quick ? `${t.transfer_number}: ${items.length} item${items.length > 1 ? 's' : ''} moved from ${t.from_branch_name} to ${t.to_branch_name}` : 'Transfer requested — the sending branch will confirm quantities and send it');
      // Not renderTransfers() directly — it can be opened from other
      // sections (e.g. Rental Items' "Transfer" quick action), and
      // renderTransfers() bails out after its own "Loading..." placeholder
      // if this.section isn't already 'transfers' by the time its fetch
      // resolves, leaving the screen stuck. showSection() sets that first.
      this.showSection('transfers');
    } catch(e) { this.alert(e.message, 'error'); if (btn) btn.disabled = false; }
  },

  _transferStatusColor: { requested:'badge-secondary', pending:'badge-warning', in_transit:'badge-info', received:'badge-success', cancelled:'badge-danger' },
  // 'pending' is a sent transfer waiting for pickup / receiving.
  // A transfer the driver has dropped off but the branch hasn't counted in yet
  // shows as "dropped off".
  _transferStatusLabel(status, t) {
    if (status === 'in_transit' && t && t.dropped_off_at) return 'dropped off';
    return { requested: 'requested', pending: 'sent', in_transit: 'in transit' }[status] || status;
  },

  async viewTransfer(id) {
    const t = await this.api('GET', `/transfers/${id}`);
    const statusColor = this._transferStatusColor;
    // Sent = stock left the source: anything past 'requested', except a
    // request cancelled before sending (no sent_at; transfers from before
    // requests existed have no quantity_asked).
    const sent = t.status !== 'requested' && (!!t.sent_at || t.status !== 'cancelled' || t.items.every(i => i.quantity_asked == null));
    this.showModal(`
      <div class="modal" style="max-width:660px">
        <div class="modal-header">
          <span class="modal-title">Transfer: ${t.transfer_number}</span>
          <div style="display:flex;gap:8px;align-items:center">
            <span class="badge-pill ${statusColor[t.status]||''}">${this._transferStatusLabel(t.status, t)}</span>
            <button class="modal-close">✕</button>
          </div>
        </div>
        <div class="modal-body">
          <div class="two-col" style="margin-bottom:14px;font-size:13px">
            <div><strong>From:</strong> ${t.from_branch_name||'-'}</div>
            <div><strong>To:</strong> ${t.to_branch_name||'-'}</div>
            <div><strong>Requested by:</strong> ${t.employee_name||'-'} · ${this.fmtDate(t.created_at)}</div>
            ${t.sent_at ? `<div><strong>Sent by:</strong> ${t.sent_by_name||'-'} · ${this.fmtDate(t.sent_at)}</div>` : ''}
            ${t.dispatched_at ? `<div><strong>Picked up by:</strong> ${this.escapeAttr(t.driver_display_name||'-')} · ${this.fmtDateTime(t.dispatched_at)}${t.dispatched_by_name && t.dispatched_by_name !== t.driver_display_name ? ` <span style="color:var(--text-muted)">(marked by ${this.escapeAttr(t.dispatched_by_name)})</span>` : ''}</div>` : ''}
            ${t.dropped_off_at ? `<div><strong>Dropped off by:</strong> ${this.escapeAttr(t.dropped_off_by_name || '-')} · ${this.fmtDateTime(t.dropped_off_at)}${t.dropoff_note ? ` <span style="color:var(--text-muted)">— ${this.escapeAttr(t.dropoff_note)}</span>` : ''}</div>` : ''}
          </div>
          ${this._transferCustomerOrderBanner(t)}
          ${this._transferCancelReopenHtml(t)}
          ${t.notes ? `<p style="font-size:13px;color:var(--text-muted);margin-bottom:12px">${t.notes}</p>` : ''}
          <div class="table-wrap">
            <table>
              <thead><tr><th>Product</th><th>SKU</th><th>Requested</th>${sent ? '<th>Sent</th><th>Received</th>' : ''}</tr></thead>
              <tbody>
                ${t.items.map(i => `<tr>
                  <td>${i.product_name}</td>
                  <td>${i.sku||'-'}</td>
                  <td>${i.quantity_asked ?? i.quantity_requested}</td>
                  ${sent ? `<td><span class="${i.quantity_asked != null && i.quantity_requested < i.quantity_asked ? 'color-warning fw-600' : ''}">${i.quantity_requested}</span></td>
                  <td><span class="${(i.quantity_received||0)>=i.quantity_requested?'color-success':'color-warning'}">${i.quantity_received||0}</span></td>` : ''}
                </tr>`).join('')}
              </tbody>
            </table>
          </div>
          ${(t.receipts || []).length ? `
          <h4 style="font-size:13px;margin:16px 0 6px">Deliveries Received</h4>
          <div class="table-wrap"><table>
            <thead><tr><th>Received</th><th>Delivered by</th><th>Received by</th><th>Items</th></tr></thead>
            <tbody>${t.receipts.map(r => `<tr>
              <td style="white-space:nowrap">${this.fmtDateTime(r.received_at)}</td>
              <td>${this.escapeAttr(r.delivered_by_display || '—')}</td>
              <td>${this.escapeAttr(r.received_by_name || '—')}</td>
              <td style="font-size:12px">${r.lines.map(l => `${this.escapeAttr(l.product_name)} × ${l.quantity}`).join('<br>')}${r.notes ? `<div style="color:var(--text-muted)">${this.escapeAttr(r.notes)}</div>` : ''}</td>
            </tr>`).join('')}</tbody>
          </table></div>` : (t.status === 'received' ? '<p style="font-size:12px;color:var(--text-muted);margin-top:12px">Received before deliveries were recorded — who delivered and received it wasn\'t captured.</p>' : '')}
        </div>
        <div class="modal-footer">
          ${t.status==='requested' && this.can('transfers_approve') ? `<button class="btn btn-primary" onclick="App.closeModal();App.showSendTransfer(${t.id})">Review &amp; Send</button>` : ''}
          ${t.status!=='cancelled' ? `<button class="btn btn-outline" onclick="App.printTransferPickList(${t.id})">🗒 Print Pick List</button>` : ''}
          ${t.status==='pending' && this.can('transfers_pickup') ? `<button class="btn btn-secondary" onclick="App.dispatchTransfer(${t.id})">Mark In-Transit</button>` : ''}
          ${t.status!=='cancelled'&&t.status!=='received' ? `<button class="btn btn-danger" onclick="App.cancelTransfer(${t.id})">Cancel</button>` : ''}
          ${t.status==='cancelled' && (this.can('transfers_create') || this.can('transfers_approve')) && !t.items.some(i => Number(i.quantity_received) > 0) ? `<button class="btn btn-primary" onclick="App.showReopenTransfer(${t.id})">↺ Reopen Transfer</button>` : ''}
          ${t.status==='in_transit' && !t.dropped_off_at && this.can('transfers_dropoff') ? `<button class="btn btn-secondary" onclick="App.closeModal();App.markTransferDroppedOff(${t.id})">Mark Dropped Off</button>` : ''}
          ${(t.status==='pending'||t.status==='in_transit') && this.can('transfers_receive') ? `<button class="btn btn-success" onclick="App.closeModal();App.showReceiveTransfer(${t.id})">Receive Items</button>` : ''}
          <button class="btn btn-secondary" onclick="App.closeModal()">Close</button>
        </div>
      </div>`);
  },

  // Both the Warehouse "Branch Transfers" screen and the Dispatch "Branch
  // Transfers" page call the same dispatch/receive/cancel actions — refresh
  // whichever one is actually on screen instead of always bouncing back to
  // the Warehouse screen.
  _refreshTransferView() {
    if (this.section === 'transfer-dispatch') this.loadTransferDispatch();
    else this.renderTransfers();
    this._pollTransferInbox(); // sent / cancelled requests leave the badge count
  },

  // Employees for the carrier pickers (GET /transfers/people), drivers first.
  async _transferPeople() {
    if (!this._transferPeopleCache) this._transferPeopleCache = await this.api('GET', '/transfers/people').catch(() => []);
    return this._transferPeopleCache;
  },

  // "Who carried it" picker: an employee, or Someone else with a typed name
  // (an outside courier). Read back with _readCarrier(prefix).
  _carrierPickerHtml(prefix, people, { id = null, name = '' } = {}) {
    const drivers = people.filter(p => p.is_driver), others = people.filter(p => !p.is_driver);
    const opt = p => `<option value="${p.id}" ${String(id) === String(p.id) ? 'selected' : ''}>${this.escapeAttr(p.name)}</option>`;
    const other = !id && !!name;
    return `
      <select id="${prefix}-emp" onchange="document.getElementById('${prefix}-name').style.display = this.value === 'other' ? '' : 'none'">
        <option value="">— Select —</option>
        ${drivers.length ? `<optgroup label="Drivers">${drivers.map(opt).join('')}</optgroup>` : ''}
        <optgroup label="${drivers.length ? 'Other employees' : 'Employees'}">${others.map(opt).join('')}</optgroup>
        <option value="other" ${other ? 'selected' : ''}>Someone else (outside courier)…</option>
      </select>
      <input id="${prefix}-name" placeholder="Name of the person / courier" value="${this.escapeAttr(other ? name : '')}" style="margin-top:6px;${other ? '' : 'display:none'}">`;
  },
  _readCarrier(prefix) {
    const v = document.getElementById(`${prefix}-emp`)?.value;
    if (v === 'other') return { name: document.getElementById(`${prefix}-name`).value.trim() };
    return v ? { id: Number(v) } : {};
  },

  // Picked Up: record who's taking the stock to the other branch.
  async dispatchTransfer(id) {
    const people = await this._transferPeople();
    const me = this.currentUser?.id;
    this.showModal(`
      <div class="modal" style="max-width:420px">
        <div class="modal-header"><span class="modal-title">Picked Up — In Transit</span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          <div class="form-group"><label>Who is taking it? *</label>${this._carrierPickerHtml('tdisp', people, { id: people.some(p => p.id === me) ? me : null })}</div>
          <p style="font-size:12px;color:var(--text-muted);margin:0">They'll be shown as the deliverer when the other branch receives it.</p>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
          <button class="btn btn-primary" onclick="App.confirmDispatchTransfer(${id})">Mark In-Transit</button>
        </div>
      </div>`);
  },

  async confirmDispatchTransfer(id) {
    const driver = this._readCarrier('tdisp');
    if (!driver.id && !driver.name) { this.alert('Choose who is taking it', 'error'); return; }
    try {
      await this.api('PATCH', `/transfers/${id}/dispatch`, { driver_id: driver.id || null, driver_name: driver.name || null });
      this.closeModal();
      this.alert('Transfer marked as in-transit');
      this._refreshTransferView();
    } catch(e) { this.alert(e.message, 'error'); }
  },

  async cancelTransfer(id) {
    const t = await this.api('GET', `/transfers/${id}`).catch(() => null);
    const isRequest = t?.status === 'requested';
    if (!confirm(isRequest ? 'Cancel this transfer request?' : 'Cancel this transfer? Unreceived quantities will be returned to the source branch.')) return;
    try {
      await this.api('PATCH', `/transfers/${id}/cancel`, {});
      this.closeModal();
      this.alert(isRequest ? 'Transfer request cancelled' : 'Transfer cancelled — stock restored to source branch');
      this._refreshTransferView();
    } catch(e) { this.alert(e.message, 'error'); }
  },

  // Cancelled by / when on a cancelled transfer, and every earlier
  // cancellation it was reopened from (PATCH /transfers/:id/reopen).
  _transferCancelReopenHtml(t) {
    const stage = s => this._transferStatusLabel(s) || s;
    const parts = [];
    if (t.status === 'cancelled') {
      parts.push(`<div><strong>Cancelled</strong>${t.cancelled_by_name ? ` by ${this.escapeAttr(t.cancelled_by_name)}` : ''}${t.cancelled_at ? ` · ${this.fmtDateTime(t.cancelled_at)}` : ''}${t.cancelled_from_status ? ` (while ${this.escapeAttr(stage(t.cancelled_from_status))})` : ''}</div>`);
      if (t.items.some(i => Number(i.quantity_received) > 0)) parts.push('<div style="color:var(--text-muted)">Part of it was received, so it can\'t be reopened — raise a new transfer request for the rest.</div>');
    }
    for (const r of t.reopenings || []) {
      parts.push(`<div>↺ <strong>Reopened</strong> by ${this.escapeAttr(r.reopened_by_name || '—')} · ${this.fmtDateTime(r.reopened_at)} — ${this.escapeAttr(r.reason)}
        <span style="color:var(--text-muted)">(had been cancelled${r.cancelled_by_name ? ` by ${this.escapeAttr(r.cancelled_by_name)}` : ''}${r.cancelled_at ? ` ${this.fmtDateTime(r.cancelled_at)}` : ''}${r.cancelled_from_status ? ` while ${this.escapeAttr(stage(r.cancelled_from_status))}` : ''})</span></div>`);
    }
    return parts.length ? `<div style="font-size:13px;margin-bottom:12px;padding:8px 10px;border:1px solid var(--border);border-radius:6px">${parts.join('')}</div>` : '';
  },

  // Reopen a cancelled transfer: it goes back to a request under the same
  // number for the inventory team to review and send again.
  async showReopenTransfer(id) {
    const t = await this.api('GET', `/transfers/${id}`);
    this.showModal(`
      <div class="modal" style="max-width:480px">
        <div class="modal-header"><span class="modal-title">Reopen Transfer — ${this.escapeAttr(t.transfer_number)}</span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          <p style="font-size:13px;margin-top:0">This puts the transfer back as a <strong>request</strong> from <strong>${this.escapeAttr(t.from_branch_name)}</strong> to <strong>${this.escapeAttr(t.to_branch_name)}</strong>. Nothing moves now: the inventory team reviews it and sends it again, then it's picked up and received as usual.</p>
          <p style="font-size:12px;color:var(--text-muted)">Items asked for: ${t.items.map(i => `${this.escapeAttr(i.product_name)} × ${i.quantity_asked ?? i.quantity_requested}`).join(', ')}${t.transaction_id ? ' — for a customer\'s sale, only what the sale is still short of is asked for.' : ''}</p>
          <div class="form-group"><label>Why is it being reopened? *</label><textarea id="treopen-reason" rows="3" placeholder="e.g. Cancelled by mistake — the branch still needs the stock"></textarea></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Close</button>
          <button class="btn btn-primary" id="treopen-btn" onclick="App.confirmReopenTransfer(${t.id})">Reopen Transfer</button>
        </div>
      </div>`);
  },

  async confirmReopenTransfer(id) {
    const reason = document.getElementById('treopen-reason').value.trim();
    if (!reason) { this.alert('Enter why this transfer is being reopened', 'error'); return; }
    const btn = document.getElementById('treopen-btn');
    btn.disabled = true;
    try {
      const t = await this.api('PATCH', `/transfers/${id}/reopen`, { reason });
      this.closeModal();
      this.alert(`${t.transfer_number} reopened — it's waiting to be sent`);
      this._refreshTransferView();
    } catch(e) { btn.disabled = false; this.alert(e.message, 'error'); }
  },

  // Inventory team: set what's actually being sent for each requested line
  // (defaults to the ask, capped at what the sending branch has free), then
  // send — stock leaves the sending branch at this point.
  async showSendTransfer(id) {
    const t = await this.api('GET', `/transfers/${id}`);
    this._sendingTransfer = t;
    if (t.status !== 'requested') { this.alert('This transfer has already been sent', 'warning'); return this.viewTransfer(id); }
    const canAdjust = this.can('inventory_adjust');
    const overlay = this.showModal(`
      <div class="modal" style="max-width:680px">
        <div class="modal-header"><span class="modal-title">Send Transfer — ${t.transfer_number}</span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          <p style="font-size:13px;color:var(--text-muted);margin-bottom:6px">From <strong>${t.from_branch_name}</strong> to <strong>${t.to_branch_name}</strong> · requested by ${t.employee_name || '—'}</p>
          ${this._transferCustomerOrderBanner(t)}
          ${t.notes ? `<p style="font-size:13px;color:var(--text-muted);margin-bottom:6px">${t.notes}</p>` : ''}
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:14px">
            <p style="font-size:13px;color:var(--text-muted);margin:0">Enter the quantity you're sending for each item (0 to leave it out). Stock is taken from ${t.from_branch_name} when you send.${canAdjust ? ' If a stock figure is wrong, use <strong>Adjust</strong> on the line — no need to leave this screen.' : ''}</p>
            <button class="btn btn-outline btn-sm" style="flex-shrink:0" onclick="App._refreshSendTransferStock(true)" title="Re-read stock at ${this.escapeAttr(t.from_branch_name)} — the quantities you've typed stay">↻ Refresh stock</button>
          </div>
          ${t.items.map(i => {
            const avail = i.product_id ? (i.source_stock ?? 0) : null;
            const def = avail == null ? i.quantity_requested : Math.max(0, Math.min(i.quantity_requested, avail));
            return `
            <div class="po-receive-row" style="flex-wrap:wrap">
              <div style="flex:1">
                <div class="fw-600">${i.product_name}</div>
                <div style="font-size:12px;color:var(--text-muted)">${i.sku || ''}${i.sku ? ' · ' : ''}Requested: ${i.quantity_requested}${avail != null ? ` · In stock at ${t.from_branch_name}: <span id="tsend-stock-${i.id}" class="${avail < i.quantity_requested ? 'color-danger fw-600' : ''}">${avail}</span>${canAdjust ? ` · <a href="#" onclick="event.preventDefault();App._toggleSendTransferAdjust(${i.id})">Adjust</a>` : ''}` : ''}</div>
              </div>
              <input id="tsend-${i.id}" type="number" min="0" step="1" value="${def}" style="width:80px" placeholder="Qty" oninput="this.dataset.touched='1'">
              ${avail != null && canAdjust ? `
              <div id="tsend-adj-${i.id}" style="display:none;flex-basis:100%;margin-top:8px;padding:10px;border:1px solid var(--border);border-radius:6px;background:var(--bg-secondary, rgba(0,0,0,.02))">
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end">
                  <div class="form-group" style="margin:0"><label style="font-size:12px">Counted at ${this.escapeAttr(t.from_branch_name)}</label><input id="tsend-adj-qty-${i.id}" type="number" step="1" style="width:110px"></div>
                  <div class="form-group" style="margin:0;flex:1;min-width:180px"><label style="font-size:12px">Reason *</label><input id="tsend-adj-reason-${i.id}" type="text" placeholder="e.g. Recount while picking ${this.escapeAttr(t.transfer_number)}"></div>
                  <button class="btn btn-primary btn-sm" id="tsend-adj-btn-${i.id}" onclick="App._saveSendTransferAdjust(${i.id})">Save count</button>
                  <button class="btn btn-secondary btn-sm" onclick="App._toggleSendTransferAdjust(${i.id})">Cancel</button>
                </div>
                <div style="font-size:11px;color:var(--text-muted);margin-top:4px">Sets ${this.escapeAttr(t.from_branch_name)}'s stock to the number counted, logged as an adjustment — the same as adjusting it on the item.</div>
              </div>` : ''}
            </div>`;
          }).join('')}
        </div>
        <div class="modal-footer">
          <button class="btn btn-danger" onclick="App.cancelTransfer(${t.id})">Cancel Request</button>
          <button class="btn btn-outline" onclick="App.printTransferPickList(${t.id})">🗒 Print Pick List</button>
          <button class="btn btn-secondary" onclick="App.closeModal()">Close</button>
          <button class="btn btn-primary" id="tsend-btn" onclick="App.confirmSendTransfer(${t.id}, [${t.items.map(i => i.id).join(',')}])">Send</button>
        </div>
      </div>`);
    // Stock adjusted in another tab shows here when you come back to this one.
    const onFocus = () => { if (document.visibilityState === 'visible') this._refreshSendTransferStock(false); };
    document.addEventListener('visibilitychange', onFocus);
    window.addEventListener('focus', onFocus);
    const stop = () => { document.removeEventListener('visibilitychange', onFocus); window.removeEventListener('focus', onFocus); };
    new MutationObserver((_, obs) => { if (!overlay.isConnected) { stop(); obs.disconnect(); } }).observe(document.body, { childList: true });
  },

  // Re-reads the sending branch's stock for the open Send Transfer screen and
  // updates the "In stock" figures. Quantities typed in are kept; a line not
  // touched yet takes the new default (the ask, capped at what's there).
  async _refreshSendTransferStock(announce) {
    const cur = this._sendingTransfer;
    if (!cur || !document.getElementById('tsend-btn') || this._tsendRefreshing) return;
    this._tsendRefreshing = true;
    try {
      const t = await this.api('GET', `/transfers/${cur.id}`);
      if (t.status !== 'requested') { this.closeModal(); this.alert(`${t.transfer_number} has been ${t.status === 'cancelled' ? 'cancelled' : 'sent'} by someone else`, 'warning'); return this._refreshTransferView?.(); }
      const changed = [];
      for (const i of t.items) {
        const el = document.getElementById(`tsend-stock-${i.id}`);
        if (!el) continue;
        const avail = i.source_stock ?? 0;
        if (String(avail) !== el.textContent) changed.push(`${i.product_name}: ${el.textContent} → ${avail}`);
        el.textContent = avail;
        el.className = avail < i.quantity_requested ? 'color-danger fw-600' : '';
        const input = document.getElementById(`tsend-${i.id}`);
        if (input && !input.dataset.touched) input.value = Math.max(0, Math.min(i.quantity_requested, avail));
      }
      this._sendingTransfer = { ...cur, items: t.items };
      if (announce || changed.length) this.alert(changed.length ? `Stock updated — ${changed.join('; ')}` : 'Stock is up to date', changed.length ? 'warning' : 'success');
    } catch (e) { if (announce) this.alert(e.message, 'error'); }
    finally { this._tsendRefreshing = false; }
  },

  _toggleSendTransferAdjust(itemId) {
    const box = document.getElementById(`tsend-adj-${itemId}`);
    if (!box) return;
    const open = box.style.display === 'none';
    box.style.display = open ? 'block' : 'none';
    if (open) {
      const qty = document.getElementById(`tsend-adj-qty-${itemId}`);
      qty.value = document.getElementById(`tsend-stock-${itemId}`)?.textContent || '';
      qty.focus(); qty.select();
    }
  },

  // Sets the sending branch's stock of one line to the number counted
  // (PATCH /products/:id/stock with the difference), then refreshes the screen.
  async _saveSendTransferAdjust(itemId) {
    const t = this._sendingTransfer;
    const line = t?.items.find(i => i.id === itemId);
    if (!line) return;
    const counted = parseInt(document.getElementById(`tsend-adj-qty-${itemId}`).value, 10);
    const reason = document.getElementById(`tsend-adj-reason-${itemId}`).value.trim();
    if (!Number.isFinite(counted)) { this.alert('Enter the number counted', 'error'); return; }
    if (!reason) { this.alert('Enter a reason for the adjustment', 'error'); return; }
    const btn = document.getElementById(`tsend-adj-btn-${itemId}`);
    if (btn) btn.disabled = true;
    try {
      // Re-read the live figure first so the adjustment is against what's there now.
      const fresh = await this.api('GET', `/transfers/${t.id}`);
      const now = fresh.items.find(i => i.id === itemId)?.source_stock ?? 0;
      const diff = counted - now;
      if (diff !== 0) await this.api('PATCH', `/products/${line.product_id}/stock`, { adjustment: diff, branch_id: t.from_branch_id, reason: `${reason} (transfer ${t.transfer_number})` });
      document.getElementById(`tsend-adj-${itemId}`).style.display = 'none';
      await this._refreshSendTransferStock(false);
      this.alert(diff ? `${line.product_name}: stock at ${t.from_branch_name} set to ${counted} (${diff > 0 ? '+' : ''}${diff})` : `${line.product_name}: already ${counted} — nothing to adjust`);
    } catch (e) { this.alert(e.message, 'error'); }
    finally { if (btn) btn.disabled = false; }
  },

  // Pick list for the sending branch's inventory team: each item with its
  // bin location(s) there, in the order the items were entered, the
  // quantity to pick (asked while still a request, sent once sent), what's
  // in stock, and blank Picked boxes + sign-off lines. Once sent, the stock
  // (and bin counts) already exclude these units, so those are left off.
  async printTransferPickList(id) {
    const t = await this.api('GET', `/transfers/${id}`);
    const store = this.settings || {};
    const esc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const date = new Date().toLocaleDateString('en-US', { year:'numeric', month:'long', day:'numeric' });
    const isRequest = t.status === 'requested';
    const qtyLabel = isRequest ? 'Requested' : 'Sent';
    const binText = i => i.bins.length ? i.bins.map(b => `${esc(b.bin_code)}${b.zone_name ? ` <span style="color:#777">(${esc(b.zone_name)})</span>` : ''}${isRequest && i.bins.length > 1 ? ` <span style="color:#777">· ${b.quantity}</span>` : ''}`).join('<br>') : '—';
    // Lines print in the order they were entered on the request (GET
    // /transfers/:id returns them by ti.id) — never re-sorted (owner's rule:
    // requesters group items the way the warehouse stores them).
    const lines = t.items.filter(i => isRequest || i.quantity_requested > 0);
    const totalQty = lines.reduce((n, i) => n + (Number(i.quantity_requested) || 0), 0);
    const rows = lines.map(i => `
      <tr>
        <td>${binText(i)}</td>
        <td>${esc(i.product_name)}</td>
        <td>${esc(i.sku)}</td>
        <td style="text-align:center;font-weight:bold">${i.quantity_requested}</td>
        ${isRequest ? `<td style="text-align:center;${(i.source_stock ?? 0) < i.quantity_requested ? 'color:#c00;font-weight:bold' : ''}">${i.source_stock ?? 0}</td>` : ''}
        <td style="width:80px">&nbsp;</td>
      </tr>`).join('');
    const win = window.open('', '_blank', 'width=850,height=1000');
    win.document.write(`<!DOCTYPE html><html><head><title>Pick List – ${esc(t.transfer_number)}</title>
    <style>
      body{font-family:Arial,sans-serif;font-size:13px;margin:32px;color:#111}
      h1{font-size:20px;margin:0}h2{font-size:15px;font-weight:normal;margin:4px 0 0}
      .meta{display:flex;flex-wrap:wrap;gap:16px 40px;margin:16px 0 12px;font-size:12px}
      .meta div{line-height:1.6}
      .meta label{font-weight:bold;text-transform:uppercase;font-size:10px;color:#555;display:block}
      table{width:100%;border-collapse:collapse;margin-top:12px}
      th{background:#f0f0f0;text-align:left;padding:6px 8px;font-size:11px;text-transform:uppercase;border:1px solid #ccc}
      td{padding:6px 8px;border:1px solid #ddd;vertical-align:middle}
      tr:nth-child(even) td{background:#fafafa}
      .sign{display:flex;gap:40px;margin-top:36px;font-size:12px}
      .sign div{flex:1;border-top:1px solid #333;padding-top:4px}
      .footer{margin-top:24px;font-size:11px;color:#777;border-top:1px solid #ddd;padding-top:8px}
      @media print{body{margin:16px}}
    </style></head><body>
    ${this._printLogoTag(50)}
    <h1>${esc(store.store_name || 'Pick List')}</h1>
    <h2>TRANSFER PICK LIST</h2>
    <div class="meta">
      <div><label>Transfer #</label>${esc(t.transfer_number)}</div>
      <div><label>Pick From</label>${esc(t.from_branch_name || '—')}</div>
      <div><label>Deliver To</label>${esc(t.to_branch_name || '—')}</div>
      <div><label>Requested</label>${this.fmtDate(t.created_at)}${t.employee_name ? ` · ${esc(t.employee_name)}` : ''}</div>
      ${t.sent_at ? `<div><label>Sent</label>${this.fmtDate(t.sent_at)}${t.sent_by_name ? ` · ${esc(t.sent_by_name)}` : ''}</div>` : ''}
      <div><label>Status</label>${esc(this._transferStatusLabel(t.status))}</div>
    </div>
    ${t.notes ? `<p style="font-size:12px"><strong>Notes:</strong> ${esc(t.notes)}</p>` : ''}
    <table>
      <thead><tr><th>Bin Location</th><th>Product</th><th>SKU</th><th>${qtyLabel}</th>${isRequest ? '<th>In Stock</th>' : ''}<th>Picked ✓</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <div class="sign"><div>Picked by</div><div>Checked by</div><div>Date</div></div>
    <div class="footer">Printed: ${date} &nbsp;|&nbsp; ${lines.length} item(s), ${totalQty} unit(s)</div>
    <script>window.onload=()=>{window.print()}<\/script>
    </body></html>`);
    win.document.close();
  },

  async confirmSendTransfer(transferId, itemIds) {
    const items = itemIds.map(id => ({ item_id: id, quantity: parseInt(document.getElementById(`tsend-${id}`).value) || 0 }));
    if (!items.some(i => i.quantity > 0)) { this.alert('Enter a quantity for at least one item, or cancel the request', 'error'); return; }
    // A paid customer order: sending less leaves the customer short — say so.
    const t = this._sendingTransfer;
    if (t && t.id === transferId && this._isCustomerOrderTransfer(t)) {
      const short = items.map(i => ({ i, line: t.items.find(l => l.id === i.item_id) }))
        .filter(x => x.line && x.i.quantity < x.line.quantity_requested)
        .map(x => `• ${x.line.product_name}: the customer has paid for ${x.line.quantity_requested}; sending ${x.i.quantity} leaves them ${x.line.quantity_requested - x.i.quantity} short`);
      if (short.length && !confirm(`This is a paid customer order (sale ${t.sale_number}${t.sale_customer_name ? `, ${t.sale_customer_name}` : ''}).\n\n${short.join('\n')}\n\nThe branch selling it will see it as short and can refund the rest. Send anyway?`)) return;
    }
    const btn = document.getElementById('tsend-btn');
    if (btn) btn.disabled = true;
    try {
      await this.api('PATCH', `/transfers/${transferId}/send`, { items });
      this.closeModal();
      this.alert('Transfer sent — stock taken from the sending branch; the receiving branch can now receive it');
      this._refreshTransferView();
    } catch(e) { if (btn) btn.disabled = false; this.alert(e.message, 'error'); }
  },

  // A transfer raised for a paid POS sale (sell now, collect later —
  // lib/saleTransfers.js), while that sale stands.
  _isCustomerOrderTransfer(t) { return !!(t && t.transaction_id && t.sale_status === 'completed'); },
  _transferCustomerOrderBadge(t) {
    if (!this._isCustomerOrderTransfer(t)) return '';
    return ` <span class="badge-pill badge-purple" style="font-size:10px" title="Sale ${this.escapeAttr(t.sale_number)}${t.sale_customer_name ? ` · ${this.escapeAttr(t.sale_customer_name)}` : ''} — the customer has paid and collects at ${this.escapeAttr(t.to_branch_name || 'the receiving branch')}">Customer order — paid</span>`
      + `<div style="font-size:11px;color:var(--text-muted);font-weight:400">${this.escapeAttr(t.sale_number)}${t.sale_customer_name ? ` · ${this.escapeAttr(t.sale_customer_name)}` : ''}</div>`;
  },
  _transferCustomerOrderBanner(t) {
    if (!this._isCustomerOrderTransfer(t)) return '';
    return `<div style="border:2px solid #7c3aed;background:rgba(124,58,237,.07);border-radius:6px;padding:8px 10px;margin-bottom:10px;font-size:13px">
      <span class="badge-pill badge-purple" style="font-size:10px">Customer order — paid</span>
      <strong>Sale ${this.escapeAttr(t.sale_number)}</strong>${t.sale_customer_name ? ` · ${this.escapeAttr(t.sale_customer_name)}` : ''}<br>
      The customer has already paid for these and collects them at <strong>${this.escapeAttr(t.to_branch_name || 'the receiving branch')}</strong>. Send everything requested if you can — anything you don't send leaves them short.</div>`;
  },

  async showReceiveTransfer(id) {
    const cached = (this._transferDriverCache || []).find(x => x.id === id);
    const [t, people] = await Promise.all([cached || this.api('GET', `/transfers/${id}`), this._transferPeople()]);
    if (t.status === 'requested') { this.alert('This transfer has not been sent yet', 'warning'); return; }
    const pending = t.items.filter(i => (i.quantity_received||0) < i.quantity_requested);
    if (!pending.length) { this.alert('All items already received', 'warning'); return; }
    this.showModal(`
      <div class="modal" style="max-width:600px">
        <div class="modal-header"><span class="modal-title">Receive Transfer — ${t.transfer_number}</span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          <p style="font-size:13px;color:var(--text-muted);margin-bottom:10px">Receiving at: <strong>${t.to_branch_name}</strong></p>
          <div class="input-row">
            <div class="form-group"><label>Delivered by *</label>${this._carrierPickerHtml('trecv-by', people, { id: t.driver_id, name: t.driver_name || '' })}</div>
            <div class="form-group"><label>Received by</label><input value="${this.escapeAttr(this.currentUser ? `${this.currentUser.first_name} ${this.currentUser.last_name}` : '')}" disabled title="Recorded as the person signed in"></div>
          </div>
          <p style="font-size:13px;color:var(--text-muted);margin-bottom:14px">Enter quantities received. Branch inventory will be updated automatically.</p>
          ${pending.map(i => `
            <div class="po-receive-row">
              <div style="flex:1">
                <div class="fw-600">${i.product_name}</div>
                <div style="font-size:12px;color:var(--text-muted)">Sent: ${i.quantity_requested} | Received: ${i.quantity_received||0} | Pending: ${i.quantity_requested-(i.quantity_received||0)}</div>
              </div>
              <input id="trecv-${i.id}" type="number" min="0" max="${i.quantity_requested-(i.quantity_received||0)}" value="${i.quantity_requested-(i.quantity_received||0)}" style="width:80px" placeholder="Qty">
            </div>`).join('')}
          <div class="form-group" style="margin-top:10px"><label>Notes</label><input id="trecv-notes" placeholder="Optional — e.g. one box damaged"></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
          <button class="btn btn-success" onclick="App.confirmReceiveTransfer(${t.id}, [${pending.map(i=>i.id).join(',')}])">Confirm Receipt</button>
        </div>
      </div>`);
  },

  async confirmReceiveTransfer(transferId, itemIds) {
    const items = itemIds.map(id => ({ item_id: id, quantity_received: parseInt(document.getElementById(`trecv-${id}`).value) || 0 })).filter(i => i.quantity_received > 0);
    if (!items.length) { this.alert('Enter at least one quantity', 'error'); return; }
    const by = this._readCarrier('trecv-by');
    if (!by.id && !by.name) { this.alert('Choose who delivered the items', 'error'); return; }
    try {
      await this.api('PATCH', `/transfers/${transferId}/receive`, { items, delivered_by_id: by.id || null, delivered_by_name: by.name || null, notes: document.getElementById('trecv-notes')?.value.trim() || null });
      this.closeModal();
      this.alert('Items received — destination branch inventory updated');
      this._refreshTransferView();
    } catch(e) { this.alert(e.message, 'error'); }
  },

  // ─── Branch Transfer Dispatch (Dispatch hub tile) ──────────────────────
  // Driver-facing view of transfers still moving between branches — same
  // underlying data/actions as the Warehouse "Branch Transfers" screen, just
  // framed as "Picked Up" (dispatch) / "Dropped Off" (receive) and limited
  // to jobs that still need one of those two things done.

  // Driver: delivered to the receiving branch. The branch counts it in later
  // (Receive, transfers_receive) — no quantities here.
  markTransferDroppedOff(id) {
    const t = (this._transferDriverCache || []).find(x => x.id === id);
    this.showModal(`
      <div class="modal" style="max-width:420px">
        <div class="modal-header"><span class="modal-title">Dropped Off${t ? ` — ${t.transfer_number}` : ''}</span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          <p style="font-size:13px;margin-top:0">Confirm you've delivered ${t ? `<strong>${this.escapeAttr(t.item_summary || 'the items')}</strong> to <strong>${this.escapeAttr(t.to_branch_name || 'the branch')}</strong>` : 'this transfer'}. Someone there will count it in.</p>
          <div class="form-group"><label>Note</label><input id="tdrop-note" placeholder="Optional — e.g. left with Kim at the counter"></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
          <button class="btn btn-success" onclick="App.confirmTransferDroppedOff(${id})">Mark Dropped Off</button>
        </div>
      </div>`);
  },

  async confirmTransferDroppedOff(id) {
    try {
      await this.api('PATCH', `/transfers/${id}/dropoff`, { note: document.getElementById('tdrop-note')?.value.trim() || null });
      this.closeModal();
      this.alert('Dropped off — the branch will count it in');
      this._refreshTransferView();
    } catch(e) { this.alert(e.message, 'error'); }
  },

  async renderTransferDispatch() {
    document.getElementById('content').innerHTML = `
      <div class="section-header">
        <h2>Branch Transfer Dispatch</h2>
      </div>
      <div id="transfer-dispatch-content"></div>`;
    await this.loadTransferDispatch();
  },

  async loadTransferDispatch() {
    const el = document.getElementById('transfer-dispatch-content');
    if (!el) return;
    // A driver (Mark Picked Up / Mark Dropped Off only) reads their own
    // slim list; everyone else the full transfer list.
    const manage = this._canManageTransfers();
    const transferList = manage
      ? (await Promise.all([this.api('GET', '/transfers?status=pending&limit=100'), this.api('GET', '/transfers?status=in_transit&limit=100')])).flat()
      : await this.api('GET', '/transfers/driver-queue');
    this._transferDriverCache = manage ? null : transferList;
    if (!document.getElementById('transfer-dispatch-content')) return;
    const statusColor = { pending:'badge-warning', in_transit:'badge-info' };
    document.getElementById('transfer-dispatch-content').innerHTML = !transferList.length ? '<div class="empty-state"><p>No transfers awaiting pickup or drop-off.</p></div>' : `
      <table class="table">
        <thead><tr><th>Transfer #</th><th>From</th><th>To</th><th>Items</th><th>Status</th><th></th></tr></thead>
        <tbody>${transferList.map(t => `<tr>
          <td class="fw-600">${t.transfer_number}</td>
          <td>${t.from_branch_name||'—'}</td>
          <td>${t.to_branch_name||'—'}</td>
          <td style="max-width:260px">${t.item_summary||'—'}</td>
          <td><span class="badge-pill ${statusColor[t.status]||'badge-secondary'}">${this._transferStatusLabel(t.status, t)}</span>${t.driver_display_name ? `<div style="font-size:11px;color:var(--text-muted);margin-top:2px">${t.dropped_off_at ? 'by' : 'with'} ${this.escapeAttr(t.driver_display_name)}</div>` : ''}</td>
          <td style="text-align:right;white-space:nowrap">
            ${t.status==='pending' && this.can('transfers_pickup') ? `<button class="btn btn-sm btn-primary" onclick="App.dispatchTransfer(${t.id})">Picked Up</button>` : ''}
            ${t.status==='in_transit' && !t.dropped_off_at && this.can('transfers_dropoff') ? `<button class="btn btn-sm btn-success" onclick="App.markTransferDroppedOff(${t.id})">Dropped Off</button>` : ''}
            ${manage && t.status==='in_transit' && t.dropped_off_at && this.can('transfers_receive') ? `<button class="btn btn-sm btn-success" onclick="App.showReceiveTransfer(${t.id})">Receive</button>` : ''}
            ${manage ? `<button class="btn btn-sm btn-outline" onclick="App.viewTransfer(${t.id})">View</button>` : ''}
          </td>
        </tr>`).join('')}</tbody>
      </table>`;
  },

});
