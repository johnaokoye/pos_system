// Layaway plans.
Object.assign(App, {
  // ─── Layaway ──────────────────────────────────────────────────────────────

  _layawayTabs: [
    { key: 'awaiting_payment', label: 'Awaiting Payment' },
    { key: 'active',    label: 'Active' },
    { key: 'overdue',   label: 'Overdue' },
    { key: 'completed', label: 'Completed' },
    { key: 'cancelled', label: 'Cancelled' },
    { key: 'all',       label: 'All' },
  ],

  async renderLayaway() {
    // Guarded — createLayawayPlan() calls this unconditionally on success,
    // including when the plan was created from POS's "Create Layaway" grid
    // button while still on the POS screen; without this check it would
    // blow away the POS kiosk layout underneath the closing modal (same
    // class of bug as renderQuotations() had for Create Quote from POS).
    if (this.section !== 'layaway') return;
    this.layawayTab = this.layawayTab || 'active';
    document.getElementById('content').innerHTML = `
      <div class="section-header">
        <h2>Layaway</h2>
        <div id="layaway-header-actions">${this.can('layaway_create') ? `<button class="btn btn-primary btn-sm" onclick="App.showLayawayCheckoutModal()">+ New Layaway</button>` : ''}</div>
      </div>
      <div class="crm-tabs" id="layaway-tabs-nav">
        ${this._layawayTabs.map(t=>`<button class="crm-tab ${this.layawayTab===t.key?'active':''}" onclick="App.filterLayaway('${t.key}')">${t.label}</button>`).join('')}
      </div>
      <div id="layaway-content"></div>`;
    await this.loadLayawayTab();
  },

  async filterLayaway(tab) {
    this.layawayTab = tab;
    document.querySelectorAll('#layaway-tabs-nav .crm-tab').forEach((btn,i) => {
      btn.classList.toggle('active', this._layawayTabs[i].key === tab);
    });
    await this.loadLayawayTab();
  },

  async loadLayawayTab() {
    const el = document.getElementById('layaway-content');
    if (!el) return;
    const view = this.layawayTab === 'all' ? '' : this.layawayTab;
    const plans = await this.api('GET', `/layaway/plans${view ? '?view='+view : ''}`);
    if (!document.getElementById('layaway-content')) return;
    const sc = this._layawayStatusBadges;
    document.getElementById('layaway-content').innerHTML = !plans.length ? '<div class="empty-state"><p>No layaway plans found.</p></div>' : `
      <table class="table">
        <thead><tr><th>Plan #</th><th>Customer</th><th>Total</th><th>Paid</th><th>Remaining</th><th>Next Due</th><th>Status</th><th></th></tr></thead>
        <tbody>${plans.map(p => {
          const displayStatus = p.status === 'active' && p.is_overdue ? 'overdue' : p.status;
          const remaining = Math.max(0, p.total - p.amount_paid);
          return `<tr>
          <td class="fw-600">${p.plan_number}</td>
          <td>${p.customer_name||'—'}</td>
          <td>${this.fmt(p.total)}</td>
          <td>${this.fmt(p.amount_paid)}</td>
          <td>${this.fmt(remaining)}</td>
          <td>${p.next_due_date ? this.fmtDate(p.next_due_date) : '—'}</td>
          <td><span class="badge-pill ${sc[displayStatus]||'badge-secondary'}">${this._layawayStatusLabel(displayStatus)}</span>${p.status === 'active' && p.pending_amount != null ? `<div style="font-size:11px;color:#b45309;margin-top:2px">${this.fmt(p.pending_amount)} at the POS</div>` : ''}</td>
          <td style="text-align:right"><button class="btn btn-sm btn-outline" onclick="App.viewLayawayPlan(${p.id})">View</button></td>
        </tr>`;
        }).join('')}</tbody>
      </table>`;
  },

  // ─── New Layaway (customer + items + deposit) ──────────────────────────────

  async showLayawayCheckoutModal() {
    // Reset on every open — posCreateLayawayFromCart() sets this true right
    // after this call returns, for that one attempt only.
    this._layawayFromPOSCart = false;
    const branches = this._posBranches(); // never a warehouse
    const defaultBranch = branches.find(b => b.is_default) || branches[0] || null;
    const products = await this.api('GET', `/products?is_layaway_eligible=1&active=1${defaultBranch ? '&branch_id='+defaultBranch.id : ''}`);
    this._layawayProducts = products;
    this._layawayCustomers = [];
    this._layawayLineIdx = 0;
    const depositPct = this.settings?.layaway_deposit_percent || 20;
    this.showModal(`
      <div class="modal" style="max-width:640px">
        <div class="modal-header">
          <span class="modal-title">New Layaway</span>
          <button class="modal-close">✕</button>
        </div>
        <div class="modal-body">
          <div class="input-row">
            <div class="form-group" style="position:relative"><label>Customer *</label>
              <input type="text" id="lc-customer-search" placeholder="Search customer…" autocomplete="off"
                oninput="App._filterLayawayCustomers(this.value)" onfocus="App._filterLayawayCustomers(this.value)">
              <input type="hidden" id="lc-customer" value="">
              <div id="lc-customer-dd" style="display:none;position:absolute;top:100%;left:0;right:0;background:var(--bg);border:1px solid var(--border);border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.18);z-index:200;max-height:220px;overflow-y:auto;margin-top:2px"></div>
            </div>
            <div class="form-group"><label>Branch / Location *</label>
              <select id="lc-branch" onchange="App._refreshLayawayCheckoutBranch();App._refreshLayawayTill()">
                <option value="">Select location…</option>
                ${branches.map(b=>`<option value="${b.id}" ${defaultBranch && b.id===defaultBranch.id?'selected':''}>${b.name}</option>`).join('')}
              </select>
            </div>
          </div>
          <div id="lc-customer-info" style="margin:-6px 0 10px"></div>
          <div class="form-group"><label>Payment Frequency</label>
            <select id="lc-frequency">
              <option value="weekly">Weekly</option>
              <option value="biweekly">Biweekly</option>
              <option value="monthly" selected>Monthly</option>
            </select>
          </div>
          <hr style="margin:12px 0">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
            <strong>Items</strong>
            <button class="btn btn-sm btn-outline" onclick="App.addLayawayLine()">+ Add Item</button>
          </div>
          <div id="layaway-checkout-lines"></div>
          <div id="layaway-totals" style="margin-top:12px;border-top:1px solid var(--border);padding-top:10px;font-size:13px"></div>
          <div id="lc-till-note" style="display:none;margin-top:10px;padding:8px 10px;border-radius:6px;background:#fff7ed;border:1px solid #fed7aa;font-size:12px;color:#9a3412">You have no cash drawer open, so this layaway goes to <strong>POS Hold Recall</strong> for a cashier to take the deposit. Nothing is set aside until it's paid.</div>
          <div class="input-row" style="margin-top:8px">
            <div class="form-group" id="lc-paymethod-wrap"><label>Payment Method</label>
              <select id="lc-paymethod">
                <option value="cash">Cash</option>
                <option value="credit_card">Card</option>
                <option value="check">Check</option>
                <option value="tax_exempt_tender">Tax Exempt</option>
              </select>
            </div>
            <div class="form-group"><label id="lc-tendered-label">Deposit Collected (min ${depositPct}%)</label><input type="number" id="lc-tendered" step="0.01" min="0" oninput="this.dataset.touched='1'"></div>
          </div>
          <div class="form-group"><label>Notes</label><input id="lc-notes" placeholder="Optional"></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
          <button class="btn btn-primary" id="lc-create-btn" onclick="App.createLayawayPlan()">Create Layaway</button>
        </div>
      </div>`);
    this.addLayawayLine();
    this._refreshLayawayTill();
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#lc-customer-search') && !e.target.closest('#lc-customer-dd')) {
        const dd = document.getElementById('lc-customer-dd');
        if (dd) dd.style.display = 'none';
      }
      if (!e.target.closest('.ll-prod-search-wrap')) {
        document.querySelectorAll('[id^="ll-prod-dd-"]').forEach(dd => { dd.style.display = 'none'; });
      }
    });
  },

  async _filterLayawayCustomers(q) {
    const dd = document.getElementById('lc-customer-dd');
    if (!dd) return;
    if (dd.style.display === 'none') { dd.innerHTML = '<div style="padding:10px;color:var(--text-muted);font-size:13px">Searching…</div>'; dd.style.display = ''; }
    let matches;
    try { matches = await this._customerSearch('layaway', q); }
    catch (e) { dd.innerHTML = `<div style="padding:10px;color:var(--danger);font-size:13px">${this.escapeAttr(e.message)}</div>`; return; }
    if (!matches) return;
    this._layawayCustomers = this._mergeCustomers(this._layawayCustomers, matches);
    const esc = v => this.escapeAttr(v ?? '');
    if (!matches.length) {
      dd.innerHTML = this._addCustomerRowHtml('layaway') + '<div style="padding:10px;color:var(--text-muted);font-size:13px">No customers found</div>';
      dd.style.display = '';
      return;
    }
    dd.innerHTML = this._addCustomerRowHtml('layaway') + matches.map(c => `<div class="nav-item" style="padding:8px 10px;cursor:pointer;color:var(--text)" onclick="App._selectLayawayCustomer(${c.id})">
        <div><strong>${esc(c.first_name)} ${esc(c.last_name)}</strong><span style="color:var(--text-muted);font-size:12px;margin-left:4px">${esc(c.customer_number)}</span></div>
      </div>`).join('');
    dd.style.display = '';
  },

  // Settings → Layaway's price rule, shown under the product form's Eligible
  // for Layaway box (lib/layawayEligibility.js applies it).
  _layawayRuleNote() {
    const min = parseFloat(this.settings?.layaway_min_price) || 0;
    const auto = String(this.settings?.layaway_auto_eligible) === '1';
    if (!min && !auto) return '';
    const text = auto
      ? (min ? `Every item priced at ${this.fmt(min)} or more is eligible automatically; below that, none are.` : 'Every retail item is eligible automatically (Settings → Layaway).')
      : `Only items priced at ${this.fmt(min)} or more can go on layaway, even when ticked.`;
    return `<p style="font-size:11px;color:var(--text-muted);margin:6px 0 0">${text}</p>`;
  },

  async _selectLayawayCustomer(id) {
    let c = (this._layawayCustomers || []).find(x => x.id === id);
    if (!c) {
      try { c = await this._customerById(id); } catch (e) { c = null; }
      if (!c) return;
      this._layawayCustomers = this._mergeCustomers(this._layawayCustomers, [c]);
    }
    const idEl = document.getElementById('lc-customer');
    const searchEl = document.getElementById('lc-customer-search');
    const dd = document.getElementById('lc-customer-dd');
    if (idEl) idEl.value = id;
    if (searchEl) searchEl.value = `${c.first_name} ${c.last_name}`;
    if (dd) dd.style.display = 'none';
    const info = document.getElementById('lc-customer-info');
    if (info) info.innerHTML = this._customerInfoNoticeHtml(c, 'layaway');
  },

  addLayawayLine() {
    const container = document.getElementById('layaway-checkout-lines');
    if (!container) return;
    const idx = this._layawayLineIdx++;
    const wrap = document.createElement('div');
    wrap.id = `layaway-line-${idx}`;
    wrap.style.cssText = 'display:flex;gap:6px;align-items:flex-start;border:1px solid var(--border);border-radius:6px;padding:8px;margin-bottom:8px';
    wrap.innerHTML = `
      <span class="ll-prod-search-wrap" style="flex:2;position:relative">
        <input type="text" id="ll-prod-search-${idx}" placeholder="Search products…" autocomplete="off" style="width:100%;padding:6px;border:1px solid var(--border);border-radius:4px;font-size:13px"
          oninput="App._filterLayawayLineOptions(${idx},this.value)" onfocus="App._filterLayawayLineOptions(${idx},this.value)">
        <input type="hidden" id="ll-prod-${idx}" value="">
        <div id="ll-prod-dd-${idx}" style="display:none;position:absolute;top:100%;left:0;right:0;background:var(--bg);border:1px solid var(--border);border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.18);z-index:200;max-height:220px;overflow-y:auto;margin-top:2px"></div>
      </span>
      <select id="ll-unit-${idx}" style="width:120px;padding:6px;display:none" onchange="App._recalcLayawayTotals()" title="Unit of measure"><option value="">Each</option></select>
      <input type="number" id="ll-qty-${idx}" value="1" min="0" step="any" style="width:70px;padding:6px;border:1px solid var(--border);border-radius:4px" onchange="App._recalcLayawayTotals()">
      <span id="ll-warn-${idx}" style="font-size:11px;color:var(--danger);align-self:center"></span>
      <button class="btn btn-sm btn-outline" onclick="document.getElementById('layaway-line-${idx}').remove();App._recalcLayawayTotals()">✕</button>`;
    container.appendChild(wrap);
    this._recalcLayawayTotals();
  },

  // Searchable replacement for what used to be a plain <select> of every
  // layaway-eligible product — same pattern as the Quotation item picker.
  // createLayawayPlan/_recalcLayawayTotals read ll-prod-${idx}'s value
  // directly (a hidden input here, same id/semantics as the old select).
  // Shelf price + Settings → Layaway markup, per unit, rounded — must match
  // POST /layaway/plans (routes/layaway.js), which is what actually charges.
  _layawayUnitPrice(price) {
    const markup = Math.max(0, parseFloat(this.settings?.layaway_markup_percent) || 0);
    return parseFloat(((parseFloat(price) || 0) * (1 + markup / 100)).toFixed(2));
  },

  _filterLayawayLineOptions(idx, query) {
    const dd = document.getElementById(`ll-prod-dd-${idx}`);
    if (!dd) return;
    const q = (query || '').toLowerCase().trim();
    const matches = (this._layawayProducts || []).filter(p => !q || `${p.name} ${p.sku || ''}`.toLowerCase().includes(q));
    dd.innerHTML = matches.length ? matches.slice(0, 50).map(p => `
      <div class="nav-item" style="padding:8px 10px;cursor:pointer;color:var(--text)" onclick="App._selectLayawayLineOption(${idx},${p.id})">
        <strong>${p.name}</strong>
        <div style="font-size:11px;color:var(--text-muted)">${this.fmt(this._layawayUnitPrice(p.price))} &bull; ${p.stock_qty} available${p.sku ? ' · ' + p.sku : ''}</div>
      </div>`).join('') : `<div style="padding:10px;color:var(--text-muted);font-size:13px">No products found</div>`;
    dd.style.display = '';
  },

  _selectLayawayLineOption(idx, productId) {
    const p = (this._layawayProducts || []).find(x => x.id === productId);
    if (!p) return;
    const hidden = document.getElementById(`ll-prod-${idx}`);
    const searchEl = document.getElementById(`ll-prod-search-${idx}`);
    const dd = document.getElementById(`ll-prod-dd-${idx}`);
    if (hidden) { hidden.value = productId; hidden.dataset.price = p.price; hidden.dataset.tax = p.tax_rate||0; hidden.dataset.avail = p.stock_qty; }
    if (searchEl) searchEl.value = `${p.name} (${p.stock_qty}${p.base_unit_id ? ' ' + (p.base_unit_abbr || p.base_unit_name) : ''} available)`;
    if (dd) dd.style.display = 'none';
    // Unit of measure (lib/units.js) — offered when the item has alternate units.
    const unitSel = document.getElementById(`ll-unit-${idx}`);
    if (unitSel) {
      const choices = this._unitChoices(p);
      unitSel.innerHTML = choices.map(c => `<option value="${c.isBase ? '' : c.uom_id}">${this.escapeAttr(c.label || c.name)}</option>`).join('');
      unitSel.style.display = choices.length > 1 ? '' : 'none';
    }
    this._recalcLayawayTotals();
  },

  async _refreshLayawayCheckoutBranch() {
    const branchId = document.getElementById('lc-branch')?.value;
    this._layawayProducts = branchId ? await this.api('GET', `/products?is_layaway_eligible=1&active=1&branch_id=${branchId}`) : [];
    if (!document.getElementById('lc-branch')) return;
    document.querySelectorAll('#layaway-checkout-lines [id^="layaway-line-"]').forEach(line => {
      const idx = line.id.replace('layaway-line-','');
      const hidden = document.getElementById(`ll-prod-${idx}`);
      const searchEl = document.getElementById(`ll-prod-search-${idx}`);
      if (!hidden) return;
      const currentVal = hidden.value;
      const match = currentVal ? this._layawayProducts.find(p => String(p.id) === String(currentVal)) : null;
      if (match) {
        hidden.dataset.price = match.price;
        hidden.dataset.tax = match.tax_rate||0;
        hidden.dataset.avail = match.stock_qty;
        if (searchEl) searchEl.value = `${match.name} (${match.stock_qty} available)`;
      } else if (currentVal) {
        // Selected item isn't available at the new branch — clear it rather
        // than silently keeping a stale selection the new branch can't serve.
        hidden.value = '';
        hidden.dataset.price = '';
        hidden.dataset.tax = '';
        hidden.dataset.avail = '';
        if (searchEl) searchEl.value = '';
      }
    });
    this._recalcLayawayTotals();
  },

  _recalcLayawayTotals() {
    let subtotal = 0, taxAmount = 0;
    document.querySelectorAll('#layaway-checkout-lines [id^="layaway-line-"]').forEach(line => {
      const idx = line.id.replace('layaway-line-','');
      const hidden = document.getElementById(`ll-prod-${idx}`);
      const qtyEl = document.getElementById(`ll-qty-${idx}`);
      const warnEl = document.getElementById(`ll-warn-${idx}`);
      if (!hidden || !qtyEl) return;
      // A line in another unit (lib/units.js): that unit's price, and
      // availability in that unit.
      const product = (this._layawayProducts || []).find(p => String(p.id) === hidden.value);
      const unitVal = document.getElementById(`ll-unit-${idx}`)?.value;
      const choice = product ? this._unitChoiceFor(product, unitVal ? Number(unitVal) : (product.base_unit_id || null)) : null;
      const per = choice?.factor || 1;
      const avail = choice?.allow_decimal ? (Number(hidden.dataset.avail) || 0) / per : Math.floor((Number(hidden.dataset.avail) || 0) / per);
      const qty = Number(qtyEl.value) || 0;
      if (warnEl) warnEl.textContent = (hidden.value && qty > avail) ? `Only ${Math.round(avail * 1000) / 1000} ${choice?.label || ''} available` : '';
      if (!hidden.value) return;
      const price = this._layawayUnitPrice(choice ? choice.price : hidden.dataset.price);
      const taxRate = parseFloat(hidden.dataset.tax) || 0;
      const lineTotal = price * qty;
      subtotal += lineTotal;
      taxAmount += lineTotal * taxRate / 100;
    });
    const total = subtotal + taxAmount;
    const depositPct = this.settings?.layaway_deposit_percent || 20;
    const depositRequired = parseFloat((total * depositPct / 100).toFixed(2));
    const totalsEl = document.getElementById('layaway-totals');
    const markupPct = Math.max(0, parseFloat(this.settings?.layaway_markup_percent) || 0);
    if (totalsEl) totalsEl.innerHTML = `
      <div style="display:flex;justify-content:space-between"><span>Subtotal${markupPct > 0 ? ` <span style="font-size:11px;color:var(--text-muted)">(includes ${markupPct}% layaway markup)</span>` : ''}</span><span>${this.fmt(subtotal)}</span></div>
      <div style="display:flex;justify-content:space-between"><span>Tax</span><span>${this.fmt(taxAmount)}</span></div>
      <div style="display:flex;justify-content:space-between;font-weight:600"><span>Total</span><span>${this.fmt(total)}</span></div>
      <div style="display:flex;justify-content:space-between;font-weight:600;color:var(--primary)"><span>Required Deposit (${depositPct}%)</span><span>${this.fmt(depositRequired)}</span></div>`;
    const tenderedEl = document.getElementById('lc-tendered');
    if (tenderedEl && !tenderedEl.dataset.touched) tenderedEl.value = depositRequired.toFixed(2);
  },

  async createLayawayPlan() {
    const customer_id = document.getElementById('lc-customer').value;
    const branch_id = document.getElementById('lc-branch').value || null;
    const payment_frequency = document.getElementById('lc-frequency').value;
    const payment_method = document.getElementById('lc-paymethod').value;
    const amount_tendered = parseFloat(document.getElementById('lc-tendered').value) || 0;
    const notes = document.getElementById('lc-notes').value.trim() || null;
    if (!customer_id) { this.alert('Please select a customer', 'error'); return; }
    if (!branch_id) { this.alert('Please select a branch/location', 'error'); return; }
    const items = [];
    document.querySelectorAll('#layaway-checkout-lines [id^="layaway-line-"]').forEach(line => {
      const idx = line.id.replace('layaway-line-','');
      const product_id = document.getElementById(`ll-prod-${idx}`)?.value;
      const quantity = Number(document.getElementById(`ll-qty-${idx}`)?.value) || 0;
      const uom_id = Number(document.getElementById(`ll-unit-${idx}`)?.value) || null;
      if (product_id && quantity > 0) items.push({ product_id, quantity, uom_id });
    });
    if (!items.length) { this.alert('Add at least one item', 'error'); return; }
    const btn = document.getElementById('lc-create-btn');
    if (btn) btn.disabled = true;
    try {
      const till = this._layawayTill ?? await this._myLayawayDrawer(branch_id);
      const plan = await this.api('POST', '/layaway/plans', {
        customer_id, branch_id, employee_id: this.currentUser.id, items,
        payment_method, amount_tendered, payment_frequency, notes,
        drawer_session_id: till, hold_for_cashier: !till,
      });
      this.closeModal();
      if (plan.sent_to_cashier) {
        this.alert(`Layaway ${plan.plan_number} sent to the cashier — the customer pays the ${this.fmt(plan.pending_amount)} deposit at the POS (Hold Recall)`, 'success');
        if (this._layawayFromPOSCart) { this._layawayFromPOSCart = false; this._dropRecalledHold(); this.clearCart(); }
        if (typeof this.updateHoldBadge === 'function') this.updateHoldBadge();
        this.renderLayaway();
        return;
      }
      this.alert(`Layaway ${plan.plan_number} created — deposit collected`);
      // Only clear the POS ticket when this plan was seeded from it — a
      // layaway created normally from the Layaway section has no relation
      // to whatever (if anything) happens to be sitting in this.cart.
      if (this._layawayFromPOSCart) { this._layawayFromPOSCart = false; this._dropRecalledHold(); this.clearCart(); }
      this.renderLayaway();
      this._printLayawayReceipt(plan.deposit_transaction_id);
    } catch(e) { if (btn) btn.disabled = false; this.alert(e.message, 'error'); }
  },

  // ─── Money through the till (owner's request, 2026-12-09) ────────────────
  // Someone with no open cash drawer can't take layaway money: the deposit or
  // installment goes to POS Hold Recall for a cashier (POST /plans/:id/collect).

  _layawayStatusBadges: { pending_deposit: 'badge-warning', active: 'badge-info', overdue: 'badge-danger', completed: 'badge-success', cancelled: 'badge-secondary' },

  _layawayStatusLabel(status) {
    return status === 'pending_deposit' ? 'awaiting deposit' : status;
  },

  // The signed-in person's open drawer session id at a branch, or null.
  async _myLayawayDrawer(branchId) {
    if (this.currentDrawerSession?.id && (!branchId || String(this.currentDrawerSession.branch_id || '') === String(branchId) || !this.currentDrawerSession.branch_id)) return this.currentDrawerSession.id;
    try { return (await this.api('GET', `/layaway/my-drawer${branchId ? `?branch_id=${branchId}` : ''}`)).drawer_session_id || null; } catch { return null; }
  },

  async _refreshLayawayTill() {
    const branchId = document.getElementById('lc-branch')?.value || null;
    this._layawayTill = await this._myLayawayDrawer(branchId);
    if (!document.getElementById('lc-branch')) return;
    const hold = !this._layawayTill;
    document.getElementById('lc-till-note').style.display = hold ? '' : 'none';
    document.getElementById('lc-paymethod-wrap').style.display = hold ? 'none' : '';
    const pct = this.settings?.layaway_deposit_percent || 20;
    document.getElementById('lc-tendered-label').textContent = hold ? `Deposit to Pay at the POS (min ${pct}%)` : `Deposit Collected (min ${pct}%)`;
    document.getElementById('lc-create-btn').textContent = hold ? 'Create & Send to Cashier' : 'Create Layaway';
  },

  // What's waiting at the POS for a plan, for its view.
  _layawayPendingHtml(p) {
    if (p.status === 'pending_deposit') return `<div style="margin-bottom:12px;padding:8px 10px;border-radius:6px;background:#fff7ed;border:1px solid #fed7aa;font-size:13px;color:#9a3412">
      Waiting at <strong>POS Hold Recall</strong> for the deposit of <strong>${this.fmt(p.pending_amount ?? p.deposit_required)}</strong> (minimum ${this.fmt(p.deposit_required)})${p.pending_requested_by_name ? ` — sent by ${this.escapeAttr(p.pending_requested_by_name)}` : ''}${p.pending_requested_at ? ` ${this._storeDateTime(p.pending_requested_at)}` : ''}. Nothing is set aside until it's paid.</div>`;
    if (p.status === 'active' && p.pending_amount != null) return `<div style="margin-bottom:12px;padding:8px 10px;border-radius:6px;background:#fff7ed;border:1px solid #fed7aa;font-size:13px;color:#9a3412;display:flex;justify-content:space-between;align-items:center;gap:8px">
      <span>Installment of <strong>${this.fmt(p.pending_amount)}</strong> waiting at <strong>POS Hold Recall</strong>${p.pending_requested_by_name ? ` — sent by ${this.escapeAttr(p.pending_requested_by_name)}` : ''}.</span>
      ${this.can('layaway_payments') ? `<button class="btn btn-sm btn-outline" style="flex-shrink:0" onclick="App._takeLayawayPaymentOffHold(${p.id})">Take Off Hold</button>` : ''}</div>`;
    return '';
  },

  async _takeLayawayPaymentOffHold(id) {
    try {
      await this.api('DELETE', `/layaway/plans/${id}/payment-hold`);
      this.closeModal();
      this.alert('Installment taken off Hold Recall');
      this.renderLayaway();
      if (typeof this.updateHoldBadge === 'function') this.updateHoldBadge();
    } catch (e) { this.alert(e.message, 'error'); }
  },

  // Hold Recall card for a layaway deposit or installment waiting for the cashier.
  _layawayRecallCardHtml(p) {
    const isDeposit = p.status === 'pending_deposit';
    return `<div style="border:1px solid var(--border);border-radius:8px;padding:12px 14px;margin-bottom:8px;cursor:pointer;transition:background 0.15s" onmouseover="this.style.background='#f0f4ff'" onmouseout="this.style.background=''" onclick="App.closeModal();App.showLayawayCollectModal(${p.id})">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <strong style="font-size:14px">${this.escapeAttr(p.customer_name || '—')} <span class="badge-pill badge-warning" style="font-size:10px;margin-left:4px">${isDeposit ? 'LAYAWAY DEPOSIT' : 'LAYAWAY PAYMENT'}</span></strong>
        <span style="font-size:12px;color:var(--text-muted);font-family:monospace">${this.escapeAttr(p.plan_number)}</span>
      </div>
      <div style="font-size:13px;color:var(--text-muted);margin-top:3px">
        ${isDeposit ? 'Deposit' : 'Installment'}: <strong>${this.fmt(p.pending_amount ?? p.deposit_required)}</strong> &bull; Layaway total ${this.fmt(p.total)}${isDeposit ? '' : ` &bull; Balance ${this.fmt(Math.max(0, p.total - p.amount_paid))}`} &bull; ${this._storeDateTime(p.pending_requested_at || p.created_at)}
      </div>
      ${this._recallMetaLine(p.pending_requested_by_name || p.employee_name, p.branch_name)}
    </div>`;
  },

  // The cashier takes a layaway deposit or installment into their till.
  async showLayawayCollectModal(id) {
    try {
      const p = await this.api('GET', `/layaway/plans/${id}`);
      const isDeposit = p.status === 'pending_deposit';
      if (!isDeposit && !(p.status === 'active' && p.pending_amount != null)) { this.alert(`${p.plan_number} has nothing waiting to be paid`, 'info'); this.updateHoldBadge?.(); return; }
      const remaining = Math.max(0, Math.round((p.total - p.amount_paid) * 100) / 100);
      const amount = p.pending_amount ?? (isDeposit ? p.deposit_required : remaining);
      this.showModal(`
        <div class="modal" style="max-width:480px">
          <div class="modal-header"><span class="modal-title">${isDeposit ? 'Layaway Deposit' : 'Layaway Payment'} — ${this.escapeAttr(p.plan_number)}</span><button class="modal-close">✕</button></div>
          <div class="modal-body">
            <div style="border:1px solid var(--border);border-radius:6px;padding:8px 10px;margin-bottom:12px;font-size:13px">
              <div style="display:flex;justify-content:space-between"><span>Customer</span><span>${this.escapeAttr(p.customer_name || '—')}</span></div>
              ${p.items.map(i => `<div style="display:flex;justify-content:space-between;gap:8px"><span>${i.quantity} × ${this.escapeAttr(i.product_name)}</span><span>${this.fmt(i.line_total)}</span></div>`).join('')}
              <div style="display:flex;justify-content:space-between;margin-top:4px;border-top:1px solid var(--border);padding-top:4px"><span>Layaway Total</span><strong>${this.fmt(p.total)}</strong></div>
              ${isDeposit ? `<div style="display:flex;justify-content:space-between"><span>Minimum Deposit</span><span>${this.fmt(p.deposit_required)}</span></div>` : `<div style="display:flex;justify-content:space-between"><span>Paid So Far</span><span>${this.fmt(p.amount_paid)}</span></div><div style="display:flex;justify-content:space-between"><span>Balance</span><span>${this.fmt(remaining)}</span></div>`}
              ${p.pending_note ? `<div style="color:var(--text-muted);margin-top:4px">${this.escapeAttr(p.pending_note)}</div>` : ''}
            </div>
            <div class="form-group"><label>${isDeposit ? 'Deposit' : 'Amount'}</label>
              <input type="number" id="lcol-amount" step="0.01" min="${isDeposit ? p.deposit_required : 0.01}" max="${remaining}" value="${Number(amount).toFixed(2)}" style="font-size:16px;font-weight:600">
            </div>
            <div class="form-group"><label>Payment Method</label>
              <select id="lcol-method">
                <option value="cash">Cash</option>
                <option value="credit_card">Credit Card</option>
                <option value="debit_card">Debit Card</option>
                <option value="check">Check</option>
                <option value="tax_exempt_tender">Tax Exempt</option>
              </select>
            </div>
            ${isDeposit ? `<p style="font-size:12px;color:var(--text-muted);margin:0">Taking the deposit sets the items aside for the customer.</p>` : ''}
          </div>
          <div class="modal-footer">
            <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
            <button class="btn btn-primary" id="lcol-btn" onclick="App._confirmLayawayCollect(${p.id})">Take Payment</button>
          </div>
        </div>`);
    } catch (e) { this.alert(e.message, 'error'); }
  },

  async _confirmLayawayCollect(id) {
    const amount = parseFloat(document.getElementById('lcol-amount')?.value);
    const payment_method = document.getElementById('lcol-method')?.value;
    if (!amount || amount <= 0) { this.alert('Enter a valid amount', 'error'); return; }
    const btn = document.getElementById('lcol-btn');
    if (btn) btn.disabled = true;
    try {
      const plan = await this.api('POST', `/layaway/plans/${id}/collect`, { amount, payment_method, drawer_session_id: this.currentDrawerSession?.id || null });
      this.closeModal();
      this.alert(plan.status === 'completed' ? `Layaway ${plan.plan_number} fully paid — ready for pickup!` : `Payment taken on ${plan.plan_number}`, 'success');
      this.updateHoldBadge?.();
      if (this.section === 'layaway') this.renderLayaway();
      this._printLayawayReceipt(plan.collected_transaction_id);
    } catch (e) {
      if (btn) btn.disabled = false;
      this.alert(e.message, 'error');
    }
  },

  // The receipt for a layaway deposit/payment/refund — the transaction's
  // printout lists the items on the plan and the balance after it.
  async _printLayawayReceipt(txId) {
    if (!txId) return;
    try {
      const tx = await this.api('GET', `/transactions/${txId}`);
      this.showReceipt(tx, tx.change_amount || 0);
    } catch(e) { this.alert(e.message, 'error'); }
  },

  // ─── Detail / payments / cancellation ──────────────────────────────────────

  async viewLayawayPlan(id) {
    const p = await this.api('GET', `/layaway/plans/${id}`);
    const sc = this._layawayStatusBadges;
    const displayStatus = p.status === 'active' && p.is_overdue ? 'overdue' : p.status;
    const remaining = Math.max(0, p.total - p.amount_paid);
    this.showModal(`
      <div class="modal" style="max-width:640px">
        <div class="modal-header">
          <span class="modal-title">Layaway ${p.plan_number}</span>
          <button class="modal-close">✕</button>
        </div>
        <div class="modal-body">
          <div class="input-row" style="margin-bottom:10px">
            <div><label style="font-size:11px;color:var(--text-muted);text-transform:uppercase">Customer</label><div>${p.customer_name||'—'}</div></div>
            <div><label style="font-size:11px;color:var(--text-muted);text-transform:uppercase">Branch</label><div>${p.branch_name||'—'}</div></div>
            <div><label style="font-size:11px;color:var(--text-muted);text-transform:uppercase">Status</label><div><span class="badge-pill ${sc[displayStatus]||'badge-secondary'}">${this._layawayStatusLabel(displayStatus)}</span></div></div>
          </div>
          ${this._layawayPendingHtml(p)}
          <table class="table" style="margin-bottom:12px">
            <thead><tr><th>Item</th><th>Qty</th><th>Unit Price</th><th>Line Total</th></tr></thead>
            <tbody>${p.items.map(i => `<tr><td>${i.product_name}</td><td>${i.quantity}</td><td>${this.fmt(i.unit_price)}${i.base_unit_price != null && i.base_unit_price !== i.unit_price ? `<div style="font-size:11px;color:var(--text-muted)">Regular ${this.fmt(i.base_unit_price)}</div>` : ''}</td><td>${this.fmt(i.line_total)}</td></tr>`).join('')}</tbody>
          </table>
          ${p.markup_percent > 0 ? `<p style="font-size:12px;color:var(--text-muted);margin:-6px 0 10px">Prices include the ${p.markup_percent}% layaway markup in effect when this plan was created.</p>` : ''}
          <div style="border:1px solid var(--border);border-radius:6px;padding:10px;margin-bottom:12px;display:flex;flex-wrap:wrap;gap:14px;font-size:13px">
            <span>Total: <strong>${this.fmt(p.total)}</strong></span>
            <span>Paid: <strong>${this.fmt(p.amount_paid)}</strong></span>
            <span>Remaining: <strong>${this.fmt(remaining)}</strong></span>
            ${p.next_due_date ? `<span>Next Due: <strong>${this.fmtDate(p.next_due_date)}</strong></span>` : ''}
            ${p.status==='cancelled' ? `<span>Forfeited: <strong>${this.fmt(p.forfeited_amount)}</strong></span><span>Refunded: <strong>${this.fmt(p.refunded_amount)}</strong></span>` : ''}
          </div>
          <strong>Payment History</strong>
          <table class="table">
            <thead><tr><th>Payment #</th><th>Date</th><th>Amount</th><th>Method</th><th>Type</th><th></th></tr></thead>
            <tbody>${p.payments.map(pay => `<tr${pay.reversed_at ? ' style="color:var(--text-muted)"' : ''}><td>${pay.payment_number}</td><td>${this.fmtDateTime(pay.created_at)}</td><td>${pay.reversed_at ? `<s>${this.fmt(pay.amount)}</s>` : this.fmt(pay.amount)}</td><td>${(pay.payment_method||'').replace(/_/g, ' ')}</td><td>${pay.is_deposit ? 'Deposit' : 'Installment'}${pay.reversed_at ? ` <span class="badge-pill badge-secondary">Refunded ${this.fmtDate(pay.reversed_at)}</span>` : ''}</td><td>${pay.transaction_id ? `<button class="btn btn-sm btn-outline" onclick="App._printLayawayReceipt(${pay.transaction_id})">🧾 Receipt</button>` : ''}</td></tr>`).join('')}</tbody>
          </table>
          ${this._layawayReopeningsHtml(p)}
        </div>
        <div class="modal-footer">
          ${p.status==='completed' && this.can('layaway') ? `<button class="btn btn-outline" onclick="App.closeModal();App.reopenLayawayPlan(${p.id})">↩ Reopen Plan</button>` : ''}
          ${p.status==='active' && this.can('layaway_payments') ? `<button class="btn btn-primary" onclick="App.closeModal();App.showLayawayPaymentModal(${p.id})">Record Payment</button>` : ''}
          ${(p.status==='active' || p.status==='pending_deposit') && this.can('layaway_cancel') ? `<button class="btn btn-danger" onclick="App.closeModal();App.cancelLayawayPlan(${p.id}${p.status==='pending_deposit' ? ', true' : ''})">Cancel Plan</button>` : ''}
          <button class="btn btn-secondary" onclick="App.closeModal()">Close</button>
        </div>
      </div>`);
  },

  async showLayawayPaymentModal(id) {
    const p = await this.api('GET', `/layaway/plans/${id}`);
    if (p.status !== 'active') { this.alert('This plan is not active', 'warning'); return; }
    const remaining = Math.max(0, p.total - p.amount_paid);
    const till = await this._myLayawayDrawer(p.branch_id);
    this.showModal(`
      <div class="modal" style="max-width:420px">
        <div class="modal-header">
          <span class="modal-title">Record Payment — ${p.plan_number}</span>
          <button class="modal-close">✕</button>
        </div>
        <div class="modal-body">
          <p style="font-size:13px;color:var(--text-muted);margin-bottom:12px">Remaining balance: <strong>${this.fmt(remaining)}</strong></p>
          <div class="form-group"><label>Amount</label><input type="number" id="lp-amount" step="0.01" min="0.01" max="${remaining}" value="${remaining.toFixed(2)}"></div>
          ${till ? '' : `<div style="margin-bottom:10px;padding:8px 10px;border-radius:6px;background:#fff7ed;border:1px solid #fed7aa;font-size:12px;color:#9a3412">You have no cash drawer open, so this payment goes to <strong>POS Hold Recall</strong> for a cashier to take.</div>`}
          <div class="form-group" style="${till ? '' : 'display:none'}"><label>Payment Method</label>
            <select id="lp-paymethod">
              <option value="cash">Cash</option>
              <option value="credit_card">Card</option>
              <option value="check">Check</option>
              <option value="tax_exempt_tender">Tax Exempt</option>
            </select>
          </div>
          <div class="form-group"><label>Notes</label><input id="lp-notes" placeholder="Optional"></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
          <button class="btn btn-primary" id="lp-save" onclick="App.saveLayawayPayment(${id}, ${till || 'null'})">${till ? 'Record Payment' : 'Send to Cashier'}</button>
        </div>
      </div>`);
  },

  async saveLayawayPayment(id, till = null) {
    const amount = parseFloat(document.getElementById('lp-amount').value);
    const payment_method = document.getElementById('lp-paymethod').value;
    const notes = document.getElementById('lp-notes').value.trim() || null;
    if (!amount || amount <= 0) { this.alert('Enter a valid amount', 'error'); return; }
    try {
      if (!till) {
        const held = await this.api('PATCH', `/layaway/plans/${id}/payment-hold`, { amount, notes });
        this.closeModal();
        this.alert(`${this.fmt(amount)} on ${held.plan_number} sent to the cashier — the customer pays at the POS (Hold Recall)`, 'success');
        this.renderLayaway();
        this.updateHoldBadge?.();
        return;
      }
      const plan = await this.api('PATCH', `/layaway/plans/${id}/payments`, {
        amount, payment_method, notes, employee_id: this.currentUser.id,
        drawer_session_id: till,
      });
      this.closeModal();
      this.alert(plan.status === 'completed' ? `Layaway ${plan.plan_number} fully paid — ready for pickup!` : 'Payment recorded');
      this.renderLayaway();
      this._printLayawayReceipt([...(plan.payments || [])].sort((a, b) => b.id - a.id)[0]?.transaction_id);
    } catch(e) { this.alert(e.message, 'error'); }
  },

  // Reopenings of a plan completed in error (PATCH /layaway/plans/:id/reopen).
  _layawayReopeningsHtml(p) {
    const list = p.reopenings || [];
    if (!list.length) return '';
    const how = { cash: 'Cash', credit_card: 'Card', debit_card: 'Debit card', check: 'Cheque' };
    return `<div style="margin-top:12px"><strong>Reopened</strong>
      <table class="table" style="margin-top:4px">
        <thead><tr><th>Date</th><th>Payment</th><th>Refunded</th><th>Reason</th><th>Authorized By</th><th></th></tr></thead>
        <tbody>${list.map(r => `<tr>
          <td>${this.fmtDateTime(r.created_at)}</td>
          <td>${this.escapeAttr(r.payment_number || '')}</td>
          <td>${r.refund_transaction_id ? `${this.fmt(r.amount)} · ${how[r.refund_method] || r.refund_method}` : `<span style="color:var(--text-muted)">none — payment already voided</span>`}</td>
          <td>${this.escapeAttr(r.reason || '')}</td>
          <td>${this.escapeAttr(r.authorized_by_name || '')}${r.employee_name && r.employee_name !== r.authorized_by_name ? `<div style="font-size:11px;color:var(--text-muted)">by ${this.escapeAttr(r.employee_name)}</div>` : ''}</td>
          <td>${r.refund_transaction_id ? `<button class="btn btn-sm btn-outline" onclick="App._printLayawayReceipt(${r.refund_transaction_id})">🧾 Receipt</button>` : ''}</td>
        </tr>`).join('')}</tbody>
      </table></div>`;
  },

  async reopenLayawayPlan(id) {
    const p = await this.api('GET', `/layaway/plans/${id}`);
    if (p.status !== 'completed') { this.alert('Only a completed layaway can be reopened', 'warning'); return; }
    const pay = (p.payments || []).find(x => x.transaction_id && x.transaction_id === p.completion_transaction_id)
      || [...(p.payments || [])].filter(x => !x.reversed_at).sort((a, b) => b.id - a.id)[0];
    if (!pay) { this.alert('No payment on this layaway to reverse', 'error'); return; }
    const methods = [['cash', 'Cash'], ['credit_card', 'Card'], ['debit_card', 'Debit card'], ['check', 'Cheque']];
    const dflt = methods.some(([k]) => k === pay.payment_method) ? pay.payment_method : 'cash';
    this.showModal(`
      <div class="modal" style="max-width:440px">
        <div class="modal-header">
          <span class="modal-title">Reopen Layaway ${this.escapeAttr(p.plan_number)}</span>
          <button class="modal-close">✕</button>
        </div>
        <div class="modal-body">
          <p style="font-size:13px;color:var(--text-muted);margin-bottom:12px">The payment that completed this plan — <strong>${this.escapeAttr(pay.payment_number)}</strong>, ${this.fmt(pay.amount)} on ${this.fmtDate(pay.created_at)} — is refunded to the customer, and the plan goes back to <strong>Active</strong> with ${this.fmt(pay.amount)} owing again. The items stay held for the customer. If the plan shouldn't exist at all, cancel it once it's reopened.</p>
          <div class="form-group"><label>Reason *</label>
            <input type="text" id="lr-reason" placeholder="e.g. Final payment entered on the wrong plan">
          </div>
          <div class="form-group"><label>Refund Method</label>
            <select id="lr-method">${methods.map(([k, l]) => `<option value="${k}" ${k === dflt ? 'selected' : ''}>${l}</option>`).join('')}</select>
            <div style="font-size:11px;color:var(--text-muted);margin-top:4px">A cash refund comes out of your open cash drawer. If the payment's sale was already voided, nothing is refunded again.</div>
          </div>
          <div class="form-group"><label>Manager PIN *</label>
            <input type="password" id="lr-pin" autocomplete="off" placeholder="PIN of someone who can reopen layaways">
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Back</button>
          <button class="btn btn-danger" id="lr-save" onclick="App._confirmReopenLayaway(${id})">Refund &amp; Reopen</button>
        </div>
      </div>`);
  },

  async _confirmReopenLayaway(id) {
    const reason = document.getElementById('lr-reason')?.value.trim();
    const refund_method = document.getElementById('lr-method')?.value;
    const pin = document.getElementById('lr-pin')?.value.trim();
    if (!reason) { this.alert('Enter the reason for reopening this layaway', 'error'); return; }
    if (!pin) { this.alert('A manager must enter their PIN', 'error'); return; }
    const btn = document.getElementById('lr-save');
    if (btn) btn.disabled = true;
    try {
      const plan = await this.api('PATCH', `/layaway/plans/${id}/reopen`, {
        reason, refund_method, pin, drawer_session_id: this.currentDrawerSession?.id || null,
      });
      this.closeModal();
      const r = plan.reopened || {};
      this.alert(r.refund_transaction_id ? `Layaway ${plan.plan_number} reopened — ${this.fmt(r.amount)} refunded` : `Layaway ${plan.plan_number} reopened`);
      this.renderLayaway();
      if (r.refund_transaction_id) this._printLayawayReceipt(r.refund_transaction_id);
    } catch(e) {
      if (btn) btn.disabled = false;
      this.alert(e.message, 'error');
    }
  },

  cancelLayawayPlan(id, pending = false) {
    this.showModal(`
      <div class="modal" style="max-width:400px">
        <div class="modal-header">
          <span class="modal-title">Cancel Layaway Plan</span>
          <button class="modal-close">✕</button>
        </div>
        <div class="modal-body">
          <p style="font-size:13px;color:var(--text-muted);margin-bottom:14px">${pending ? "This layaway's deposit was never paid, so nothing was set aside and there's nothing to refund — it's taken off Hold Recall." : `Items will be restocked. Any cancellation fee configured in Settings → Layaway will be forfeited from what's already been paid; the rest is refunded automatically.`}</p>
          <div class="form-group"><label>Reason (optional)</label>
            <input type="text" id="cancel-layaway-reason" placeholder="e.g. Customer no longer wants the item...">
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Back</button>
          <button class="btn btn-danger" onclick="App._confirmCancelLayawayPlan(${id})">Cancel Plan</button>
        </div>
      </div>`);
  },

  async _confirmCancelLayawayPlan(id) {
    const reason = document.getElementById('cancel-layaway-reason')?.value.trim() || null;
    try {
      const plan = await this.api('PATCH', `/layaway/plans/${id}/cancel`, { reason, employee_id: this.currentUser?.id || null });
      this.closeModal();
      this.alert(plan.deposit_transaction_id ? `Layaway cancelled — forfeited ${this.fmt(plan.forfeited_amount)}, refunded ${this.fmt(plan.refunded_amount)}` : `Layaway ${plan.plan_number} cancelled`);
      this.updateHoldBadge?.();
      this.renderLayaway();
    } catch(e) { this.alert(e.message, 'error'); }
  },

});
