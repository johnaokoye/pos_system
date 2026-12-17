// Special Project rental charges (lib/spRentalCharges.js): the Rental Charges
// box on a project's view (adjust/waive, Bill Now), and collecting a bill at
// the POS from Hold Recall.
Object.assign(App, {
  async _spLoadRentalCharges(quoteId) {
    const box = document.getElementById('sp-rental-charges');
    if (!box) return;
    let s;
    try { s = await this.api('GET', `/sp-rental-charges/projects/${quoteId}`); }
    catch (e) { box.innerHTML = `<div style="font-size:12px;color:var(--danger)">Rental charges: ${this.escapeAttr(e.message)}</div>`; return; }
    if (!document.getElementById('sp-rental-charges')) return;
    this._inCurrencyOf(s, () => {
    const canAdjust = this.can('special_projects_approve');
    const canBill = this.can('special_projects') || this.can('special_projects_approve');
    const statusBadge = c => c.status === 'billed' ? '<span class="badge-pill badge-success" style="font-size:10px">billed</span>'
      : c.status === 'waived' ? '<span class="badge-pill badge-secondary" style="font-size:10px">waived</span>'
      : '<span class="badge-pill badge-warning" style="font-size:10px">to bill</span>';
    const billStatus = b => b.status === 'awaiting_payment' ? '<span class="badge-pill badge-danger" style="font-size:10px">awaiting payment at the POS</span>'
      : b.status === 'on_account' ? '<span class="badge-pill badge-info" style="font-size:10px">on account</span>'
      : '<span class="badge-pill badge-success" style="font-size:10px">paid</span>';
    const rows = s.charges.map(c => `<tr>
        <td style="font-family:monospace;font-size:12px">${this.escapeAttr(c.agreement_number)}</td>
        <td>${this.escapeAttr(c.description)}${c.adjust_reason ? `<div style="font-size:11px;color:var(--text-muted)">${c.status === 'waived' ? 'Waived' : `Changed from ${this.fmt(c.original_amount)}`} by ${this.escapeAttr(c.adjusted_by_name || '—')} — ${this.escapeAttr(c.adjust_reason)}</div>` : ''}</td>
        <td style="text-align:right">${this.fmt(c.amount)}</td>
        <td style="text-align:right">${this.fmt(c.tax_amount)}</td>
        <td>${statusBadge(c)}</td>
        <td style="text-align:right">${c.status !== 'billed' && canAdjust ? `<button class="btn btn-sm btn-outline" onclick="App._spAdjustRentalCharge(${c.id}, ${quoteId})">Adjust / Waive</button>` : ''}</td>
      </tr>`).join('');
    const bills = s.bills.map(b => `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:13px;padding:4px 0">
        <span><strong style="font-family:monospace">${this.escapeAttr(b.bill_number)}</strong> ${billStatus(b)} · ${this.fmt(b.total)} · billed ${this._storeDateTime(b.billed_at)}${b.billed_how === 'manual' ? ` by ${this.escapeAttr(b.billed_by_name || '—')} (Bill Now)` : ' (last item back)'}</span>
        <span>${b.transaction_id ? `<a href="#" style="color:var(--primary);text-decoration:none" onclick="event.preventDefault();App.closeModal();App.viewTransaction(${b.transaction_id})">${this.escapeAttr(b.transaction_number)}</a>` : ''}
          ${b.status === 'awaiting_payment' && this.can('pos') ? `<button class="btn btn-sm btn-primary" onclick="App.closeModal();App.showSpChargesPayModal(${b.id})">Collect</button>` : ''}</span>
      </div>`).join('');
    const pendingNote = s.pending_total > 0.005
      ? `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:8px;font-size:13px">
          <span><strong>To bill: ${this.fmt(s.pending_total)}</strong> (incl. ${this.fmt(s.pending_tax)} GCT) — ${s.rentals_still_out ? `billed automatically when the last item is back (${s.rentals_still_out} still to come back)` : 'will be billed on the next return'}</span>
          ${canBill ? `<button class="btn btn-sm btn-primary" onclick="App._spBillRentalChargesNow(${quoteId}, '${this.fmt(s.pending_total)}')">Bill Now</button>` : ''}
        </div>` : '';
    document.getElementById('sp-rental-charges').innerHTML = `
      <div style="font-weight:700;font-size:14px;margin-bottom:4px">Rental Charges</div>
      <div style="font-size:12px;color:var(--text-muted);margin-bottom:8px">Extra time past the due date, damage and later pickups from this project's rental returns. They're billed together on one invoice — on account for a credit customer, otherwise collected at the POS (Hold Recall).</div>
      ${s.charges.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Rental</th><th>Charge</th><th style="text-align:right">Amount</th><th style="text-align:right">GCT</th><th>Status</th><th></th></tr></thead>
        <tbody>${rows}</tbody></table></div>` : '<div style="font-size:13px;color:var(--text-muted)">No charges from returns so far.</div>'}
      ${pendingNote}
      ${bills ? `<div style="margin-top:8px;border-top:1px dashed var(--border);padding-top:6px">${bills}</div>` : ''}`;
    });
  },

  async _spAdjustRentalCharge(chargeId, quoteId) {
    const s = await this.api('GET', `/sp-rental-charges/projects/${quoteId}`);
    const c = s.charges.find(x => x.id === chargeId);
    if (!c) return;
    this._spChargeFx = this._docFxOf(s);
    this.showModal(`
      <div class="modal" style="max-width:440px">
        <div class="modal-header"><span class="modal-title">Adjust Rental Charge</span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          <p style="font-size:13px;margin-bottom:10px">${this.escapeAttr(c.description)} on ${this.escapeAttr(c.agreement_number)} — originally ${this._docMoney(c.original_amount, s)}${c.tax_rate ? ` + ${c.tax_rate}% GCT` : ''}.</p>
          <div class="form-group"><label>Amount to charge${this._spChargeFx ? ` in ${this.escapeAttr(this._spChargeFx.currency)}` : ''} (before GCT) — 0 waives it</label>
            <input type="number" id="spc-amount" min="0" max="${this._fxIn(c.original_amount, this._spChargeFx)}" step="0.01" value="${this._fxIn(c.amount, this._spChargeFx)}"></div>
          <div class="form-group"><label>Reason <span style="color:var(--danger)">*</span></label>
            <textarea id="spc-reason" rows="2" placeholder="e.g. Agreed with the customer — delay was on our side"></textarea></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.viewQuote(${quoteId})">Back</button>
          <button class="btn btn-primary" onclick="App._spSaveRentalCharge(${chargeId}, ${quoteId})">Save</button>
        </div>
      </div>`);
  },

  async _spSaveRentalCharge(chargeId, quoteId) {
    const amount = document.getElementById('spc-amount')?.value;
    const reason = document.getElementById('spc-reason')?.value.trim();
    if (amount === '' || amount == null) { this.alert('Enter the amount (0 to waive it)', 'error'); return; }
    if (!reason) { this.alert('Enter the reason', 'error'); return; }
    try {
      await this.api('PATCH', `/sp-rental-charges/charges/${chargeId}`, { amount: this._fxAmount(this._fxOut(amount, this._spChargeFx), this._spChargeFx), reason });
      this.alert(parseFloat(amount) > 0 ? 'Charge changed' : 'Charge waived', 'success');
      this.viewQuote(quoteId);
    } catch (e) { this.alert(e.message, 'error'); }
  },

  async _spBillRentalChargesNow(quoteId, totalText) {
    if (!confirm(`Bill ${totalText} of rental charges on this project now? Charges from later returns go on a new invoice.`)) return;
    try {
      const bill = await this.api('POST', `/sp-rental-charges/projects/${quoteId}/bill`, {});
      this.alert(bill.on_account ? `${bill.bill_number} put on the customer's account (${bill.transaction_number})` : `${bill.bill_number} is waiting at the POS (Hold Recall) for the customer to pay`, 'success');
      this.viewQuote(quoteId);
    } catch (e) { this.alert(e.message, 'error'); }
  },

  // Hold Recall card for a bill awaiting payment.
  _spChargesRecallCardHtml(b) {
    return `<div style="border:1px solid var(--border);border-radius:8px;padding:12px 14px;margin-bottom:8px;cursor:pointer;transition:background 0.15s" onmouseover="this.style.background='#f0f4ff'" onmouseout="this.style.background=''" onclick="App.closeModal();App.showSpChargesPayModal(${b.id})">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <strong style="font-size:14px">${this.escapeAttr(b.customer_business || b.customer_name || '—')} <span class="badge-pill badge-warning" style="font-size:10px;margin-left:4px">PROJECT RENTAL CHARGES</span></strong>
        <span style="font-size:12px;color:var(--text-muted);font-family:monospace">${this.escapeAttr(b.bill_number)}</span>
      </div>
      <div style="font-size:13px;color:var(--text-muted);margin-top:3px">
        Amount Due: <strong>${this.fmt(b.total)}</strong> &bull; Special Project ${this.escapeAttr(b.quote_number)} &bull; billed ${this._storeDateTime(b.billed_at)}
      </div>
      ${this._recallMetaLine(b.billed_by_name, b.branch_name)}
    </div>`;
  },

  async showSpChargesPayModal(billId) {
    try {
      const b = await this.api('GET', `/sp-rental-charges/bills/${billId}`);
      if (b.status !== 'awaiting_payment') { this.alert(`${b.bill_number} has already been paid`, 'info'); this.updateHoldBadge(); return; }
      const total = b.total;
      this._payFx = this._docFxOf(b);
      this._inCurrencyOf(b, () => {
      this.showModal(`
        <div class="modal" style="max-width:480px">
          <div class="modal-header"><span class="modal-title">Collect Project Rental Charges — ${this.escapeAttr(b.bill_number)}</span><button class="modal-close">✕</button></div>
          <div class="modal-body">
            <div style="border:1px solid var(--border);border-radius:6px;padding:8px 10px;margin-bottom:12px;font-size:13px">
              <div style="display:flex;justify-content:space-between"><span>Customer</span><span>${this.escapeAttr(b.customer_business || b.customer_name || '—')}</span></div>
              <div style="display:flex;justify-content:space-between"><span>Special Project</span><span>${this.escapeAttr(b.quote_number)}${b.po_number ? ` · P.O. ${this.escapeAttr(b.po_number)}` : ''}</span></div>
              ${b.charges.map(c => `<div style="display:flex;justify-content:space-between;gap:8px"><span>${this.escapeAttr(c.description)} <span style="color:var(--text-muted)">(${this.escapeAttr(c.agreement_number)})</span></span><span>${this.fmt(c.amount)}</span></div>`).join('')}
              <div style="display:flex;justify-content:space-between"><span>GCT</span><span>${this.fmt(b.tax_amount)}</span></div>
              <div style="display:flex;justify-content:space-between;margin-top:4px;border-top:1px solid var(--border);padding-top:4px"><strong>Amount Due</strong><strong>${this.fmt(total)}</strong></div>
              ${this._docCurrencyNote(b, total)}
            </div>
            <div class="form-group"><label>Payment Method</label>
              <select id="rb-paymethod" onchange="App._toggleRentalBalanceTenderFields()">
                <option value="cash">Cash</option>
                <option value="credit_card">Credit Card</option>
                <option value="debit_card">Debit Card</option>
                <option value="check">Check</option>
                <option value="tax_exempt_tender">Tax Exempt</option>
                <option value="direct_deposit">Direct Deposit</option>
                <option value="split">Split Tender (Multiple Methods)</option>
              </select>
            </div>
            <div class="form-group" id="rb-tendered-group" style="display:none">
              <label>Amount Tendered${this._payCurrencyHtml(`document.getElementById('rb-tendered').placeholder=App._payTotalText(${total});App._updateRentalBalanceTenderChange(${total})`)}</label>
              <input type="number" id="rb-tendered" step="any" placeholder="${this._fxIn(total, this._payFx).toFixed(2)}" oninput="App._updateRentalBalanceTenderChange(${total})" style="font-size:16px;font-weight:600">
            </div>
            <div id="rb-change-info" style="display:none;font-size:13px;font-weight:600;text-align:right"></div>
          </div>
          <div class="modal-footer">
            <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
            <button class="btn btn-primary" id="spc-pay-btn" onclick="App._confirmSpChargesPayment(${b.id}, ${total})">Confirm Payment</button>
          </div>
        </div>`);
      this._toggleRentalBalanceTenderFields();
      });
    } catch (e) { this.alert(e.message, 'error'); }
  },

  async _confirmSpChargesPayment(billId, total) {
    const payment_method = document.getElementById('rb-paymethod')?.value;
    const amount_tendered = document.getElementById('rb-tendered')?.value ? this._payTendered(document.getElementById('rb-tendered').value, total) : undefined;
    let tenders = null, splitForeignCash = null;
    if (payment_method === 'split') {
      const split = await this.showSplitTenderModal(total, { fx: this._payFx });
      if (!split) { this.showSpChargesPayModal(billId); return; }
      tenders = split.tenders;
      splitForeignCash = split.foreignCash;
    }
    const btn = document.getElementById('spc-pay-btn');
    if (btn) btn.disabled = true;
    try {
      const saved = await this.api('POST', `/sp-rental-charges/bills/${billId}/collect`, {
        payment_method, amount_tendered, tenders, drawer_session_id: this.currentDrawerSession?.id || null,
      });
      this.closeModal();
      const tx = await this.api('GET', `/transactions/${saved.id}`);
      this.showReceipt(tx, tx.change_amount || 0, null, splitForeignCash);
      this.updateHoldBadge();
    } catch (e) {
      if (btn) btn.disabled = false;
      this.alert(e.message, 'error');
      if (tenders) this.showSpChargesPayModal(billId);
    }
  },
});
