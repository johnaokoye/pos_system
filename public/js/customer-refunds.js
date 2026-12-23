// Payables → Customer Refunds: rental deposit refunds paid by bank transfer
// (routes/customer-refunds.js, Finance's rule 2026-12-01). Refunds owed by
// bank transfer are listed for Payables to raise a request with the
// customer's bank details; someone else approves it; once the transfer is
// made it's marked paid, which records the refund on the rental agreement.
Object.assign(App, {
  _crrStatus: { submitted: ['Awaiting Approval', 'badge-warning'], approved: ['Approved — To Pay', 'badge-info'], paid: ['Paid', 'badge-success'], rejected: ['Rejected', 'badge-danger'], cancelled: ['Cancelled', 'badge-secondary'] },

  async _renderApCustRefunds() {
    const el = document.getElementById('ap-tab-body');
    if (!el) return;
    const f = this._crrFilter || (this._crrFilter = { status: 'open', q: '' });
    el.innerHTML = '<div class="empty-state"><p>Loading...</p></div>';
    let due, list;
    try {
      [due, list] = await Promise.all([
        this.api('GET', '/payables/customer-refunds/due'),
        this.api('GET', `/payables/customer-refunds?status=${encodeURIComponent(f.status)}&q=${encodeURIComponent(f.q)}`),
      ]);
    } catch (e) { el.innerHTML = `<div class="empty-state"><p>${this.escapeAttr(e.message)}</p></div>`; return; }
    this._crrDue = due;
    const canRaise = this.can('payables_requests');
    const badge = s => { const [l, c] = this._crrStatus[s] || [s, 'badge-secondary']; return `<span class="badge-pill ${c}">${l}</span>`; };
    el.innerHTML = `
      <p style="font-size:13px;color:var(--text-muted);margin-top:0">Rental deposit refunds paid by bank transfer — over J$10,000, or on a deposit not paid by cash or debit card. Cash refunds are paid at the rental desk from the office till.</p>
      <div class="card" style="margin-bottom:16px">
        <div class="card-header"><h3 style="margin:0;font-size:15px">Owed by Bank Transfer — No Request Yet <span class="badge-pill ${due.length ? 'badge-warning' : 'badge-secondary'}" style="font-size:11px">${due.length}</span></h3></div>
        ${due.length ? `<div class="table-container"><table class="data-table"><thead><tr><th>Rental</th><th>Customer</th><th>Checkout</th><th>Returned</th><th style="text-align:right">Refund Due</th><th style="text-align:right">Store Credit</th><th style="text-align:right">To Transfer</th><th></th></tr></thead><tbody>
          ${due.map((d, i) => `<tr>
            <td class="fw-600">${this.escapeAttr(d.agreement_number)}</td>
            <td>${this.escapeAttr(d.customer_name || '—')}${d.customer_number ? `<div style="font-size:11px;color:var(--text-muted)">${this.escapeAttr(d.customer_number)}</div>` : ''}</td>
            <td>${this.escapeAttr(d.checkout_transaction_number || '—')}<div style="font-size:11px;color:var(--text-muted)">${this.escapeAttr((d.checkout_payment_method || '').replace(/_/g, ' '))}</div></td>
            <td>${d.returned_at ? this.fmtDate(d.returned_at) : '—'}</td>
            <td style="text-align:right">${this.fmt(d.refund_due)}</td>
            <td style="text-align:right">${d.store_credit > 0 ? this.fmt(d.store_credit) : '—'}</td>
            <td style="text-align:right" class="fw-600">${this.fmt(d.remaining)}</td>
            <td style="text-align:right">${canRaise ? `<button class="btn btn-sm btn-primary" onclick="App.showCustRefundForm(${i})">Raise Request</button>` : ''}</td>
          </tr>`).join('')}</tbody></table></div>` : '<div style="padding:14px;color:var(--text-muted);font-size:13px">Nothing owed by bank transfer without a request.</div>'}
      </div>
      <div style="display:flex;gap:10px;margin-bottom:10px;align-items:center">
        <select class="form-control" style="max-width:200px" onchange="App._crrFilter.status=this.value;App._renderApCustRefunds()">
          ${[['open', 'Open (to approve / pay)'], ['paid', 'Paid'], ['rejected', 'Rejected'], ['cancelled', 'Cancelled'], ['', 'All']].map(([v, l]) => `<option value="${v}" ${f.status === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
        <input class="form-control" style="max-width:260px" placeholder="Request #, rental #, customer…" value="${this.escapeAttr(f.q)}" onkeydown="if(event.key==='Enter'){App._crrFilter.q=this.value.trim();App._renderApCustRefunds()}">
      </div>
      ${list.length ? `<div class="table-container"><table class="data-table"><thead><tr><th>Request</th><th>Customer</th><th>Rental</th><th>Pay To</th><th style="text-align:right">Amount</th><th>Status</th><th></th></tr></thead><tbody>
        ${list.map(r => `<tr>
          <td class="fw-600">${this.escapeAttr(r.request_number)}<div style="font-size:11px;color:var(--text-muted)">${this.fmtDate(r.requested_at)} · ${this.escapeAttr(r.requested_by_name || '—')}</div></td>
          <td>${this.escapeAttr(r.customer_name || '—')}</td>
          <td>${this.escapeAttr(r.agreement_number)}</td>
          <td>${this.escapeAttr(r.payee_name)}<div style="font-size:11px;color:var(--text-muted)">${this.escapeAttr(r.bank_name)} ····${this.escapeAttr(String(r.account_number).slice(-4))}</div></td>
          <td style="text-align:right">${this.fmt(r.amount)}</td>
          <td>${badge(r.status)}</td>
          <td style="text-align:right"><button class="btn btn-sm btn-outline" onclick="App.viewCustRefund(${r.id})">View</button></td>
        </tr>`).join('')}</tbody></table></div>` : '<div class="empty-state"><p>No requests.</p></div>'}`;
  },

  // A returned rental's deposit has to be refunded by bank transfer and no
  // request is open for it: one notice per refund (again if its request is
  // rejected or cancelled), several at once as one summary. Announced ones are
  // remembered per user in this browser, only while they're still owed.
  _notifyRefundsDue(due) {
    const seenKey = `apRefundsSeen:${this.currentUser.id}`;
    let seen;
    try { seen = new Set(JSON.parse(localStorage.getItem(seenKey) || '[]')); } catch { seen = new Set(); }
    const key = d => `${d.agreement_id}:${d.last_request_id || 0}`;
    const fresh = due.filter(d => !seen.has(key(d)));
    if (fresh.length > 2) {
      this._notify({
        title: `💵 ${fresh.length} rental deposit refunds to request`,
        body: `${this.fmt(fresh.reduce((t, d) => t + d.remaining, 0))} owed to customers by bank transfer, no request yet`
          + `<div style="margin-top:6px;font-size:12px">${fresh.slice(0, 6).map(d => `<strong>${this.escapeAttr(d.customer_name || '—')}</strong> · ${this.escapeAttr(d.agreement_number)} · ${this.fmt(d.remaining)}`).join('<br>')}${fresh.length > 6 ? `<br>…and ${fresh.length - 6} more` : ''}</div>`,
        actions: [{ label: 'Open Customer Refunds', primary: true, run: () => this._openCustRefunds() }],
      });
    } else {
      for (const d of fresh) {
        this._notify({
          title: `💵 Rental deposit refund to request — ${this.escapeAttr(d.agreement_number)}`,
          body: `<strong>${this.escapeAttr(d.customer_name || '—')}</strong> · ${this.fmt(d.remaining)} by bank transfer`
            + `<div style="color:var(--text-muted)">${d.returned_at ? `Returned ${this.fmtDate(d.returned_at)}` : 'Returned'}${d.branch_name ? ` · ${this.escapeAttr(d.branch_name)}` : ''}</div>`
            + (d.last_request_number ? `<div>Request ${this.escapeAttr(d.last_request_number)} was ${this.escapeAttr(d.last_request_status)} — a new one is needed</div>` : ''),
          actions: [{ label: 'Raise Request', primary: true, run: () => this._openCustRefunds(d.agreement_id) }],
        });
      }
    }
    try { localStorage.setItem(seenKey, JSON.stringify(due.map(key))); } catch {}
  },

  // The Customer Refunds tab, with the request form open for one rental.
  async _openCustRefunds(agreementId) {
    this._apTab = 'cust-refunds';
    await this.showSection('payables');
    if (!agreementId) return;
    try { this._crrDue = await this.api('GET', '/payables/customer-refunds/due'); } catch (e) { return this.alert(e.message, 'error'); }
    const i = this._crrDue.findIndex(d => d.agreement_id === agreementId);
    if (i < 0) return this.alert('This refund no longer needs a request — one was raised, or it was taken as store credit', 'warning');
    this.showCustRefundForm(i);
  },

  showCustRefundForm(i) {
    const d = (this._crrDue || [])[i];
    if (!d) return;
    this.showModal(`
      <div class="modal" style="max-width:500px">
        <div class="modal-header"><span class="modal-title">Customer Refund — Bank Transfer</span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          <div style="font-size:13px;margin-bottom:12px;padding:10px 12px;background:var(--bg-secondary,#f9fafb);border-radius:6px">
            <strong>${this.escapeAttr(d.customer_name || '—')}</strong>${d.customer_number ? ` (${this.escapeAttr(d.customer_number)})` : ''} — rental ${this.escapeAttr(d.agreement_number)}, deposit taken on ${this.escapeAttr(d.checkout_transaction_number || '—')}<br>
            Refund to transfer: <strong>${this.fmt(d.remaining)}</strong>${d.store_credit > 0 ? ` (${this.fmt(d.refund_due)} due, ${this.fmt(d.store_credit)} taken as store credit)` : ''}
            <div style="font-size:12px;color:var(--text-muted);margin-top:4px">${this.escapeAttr(d.reason)}</div>
          </div>
          <div class="form-group"><label>Account name *</label><input id="crr-payee" class="form-control" value="${this.escapeAttr(d.customer_name || '')}"></div>
          <div class="input-row">
            <div class="form-group"><label>Bank *</label><input id="crr-bank" class="form-control"></div>
            <div class="form-group"><label>Branch</label><input id="crr-branch" class="form-control"></div>
          </div>
          <div class="input-row">
            <div class="form-group"><label>Account number *</label><input id="crr-account" class="form-control"></div>
            <div class="form-group"><label>Account type</label><select id="crr-type" class="form-control"><option value="savings">Savings</option><option value="chequing">Chequing</option></select></div>
          </div>
          <div class="form-group"><label>Notes</label><textarea id="crr-notes" class="form-control" rows="2"></textarea></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
          <button class="btn btn-primary" id="crr-save" onclick="App._saveCustRefund(${d.agreement_id})">Submit for Approval</button>
        </div>
      </div>`);
  },

  async _saveCustRefund(agreementId) {
    const v = id => document.getElementById(id)?.value.trim() || '';
    const btn = document.getElementById('crr-save');
    if (btn) btn.disabled = true;
    try {
      const r = await this.api('POST', '/payables/customer-refunds', { rental_agreement_id: agreementId, payee_name: v('crr-payee'), bank_name: v('crr-bank'), bank_branch: v('crr-branch'), account_number: v('crr-account'), account_type: v('crr-type'), notes: v('crr-notes') });
      this.closeModal();
      this.alert(`Request ${r.request_number} submitted for approval`, 'success');
      this._renderApCustRefunds();
      this._pollPayablesInbox(); // the waiting count
    } catch (e) { if (btn) btn.disabled = false; this.alert(e.message, 'error'); }
  },

  async viewCustRefund(id) {
    let r;
    try { r = await this.api('GET', `/payables/customer-refunds/${id}`); } catch (e) { return this.alert(e.message, 'error'); }
    const [label, cls] = this._crrStatus[r.status] || [r.status, 'badge-secondary'];
    const mine = Number(r.requested_by) === Number(this.currentUser?.id);
    const row = (k, v) => `<tr><td style="color:var(--text-muted);padding:3px 12px 3px 0;white-space:nowrap">${k}</td><td style="padding:3px 0">${v}</td></tr>`;
    const actions = [
      r.status === 'submitted' && this.can('payables_approve') && !mine ? `<button class="btn btn-danger" onclick="App._crrReject(${r.id})">Reject</button><button class="btn btn-success" onclick="App._crrApprove(${r.id})">Approve</button>` : '',
      r.status === 'approved' && this.can('payables_payments') ? `<button class="btn btn-success" onclick="App._crrPayForm(${r.id})">Mark Paid</button>` : '',
      ['submitted', 'approved'].includes(r.status) && this.can('payables_requests') ? `<button class="btn btn-outline" onclick="App._crrCancel(${r.id})">Cancel Request</button>` : '',
    ].join('');
    this.showModal(`
      <div class="modal" style="max-width:540px">
        <div class="modal-header"><span class="modal-title">${this.escapeAttr(r.request_number)} <span class="badge-pill ${cls}" style="font-size:11px">${label}</span></span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          ${r.status === 'submitted' && mine ? '<div style="font-size:12px;color:var(--text-muted);margin-bottom:8px">You raised this request, so someone else approves it.</div>' : ''}
          <table style="font-size:13px;border-collapse:collapse">
            ${row('Customer', `${this.escapeAttr(r.customer_name || '—')}${r.customer_number ? ` (${this.escapeAttr(r.customer_number)})` : ''}${r.customer_phone ? ` · ${this.escapeAttr(r.customer_phone)}` : ''}`)}
            ${row('Rental', `${this.escapeAttr(r.agreement_number)} — deposit ${this.fmt(r.deposit_total)} taken on ${this.escapeAttr(r.checkout_transaction_number || '—')}${r.checkout_at ? ` (${this.fmtDate(r.checkout_at)}, ${this.escapeAttr((r.checkout_payment_method || '').replace(/_/g, ' '))})` : ''}`)}
            ${row('Amount', `<strong>${this.fmt(r.amount)}</strong>`)}
            ${row('Pay to', `${this.escapeAttr(r.payee_name)}<br>${this.escapeAttr(r.bank_name)}${r.bank_branch ? `, ${this.escapeAttr(r.bank_branch)}` : ''} — ${this.escapeAttr(r.account_type || '')} ${this.escapeAttr(r.account_number)}`)}
            ${r.notes ? row('Notes', this.escapeAttr(r.notes)) : ''}
            ${row('Requested', `${this.escapeAttr(r.requested_by_name || '—')} · ${this.fmtDateTime(r.requested_at)}`)}
            ${r.approved_at ? row('Approved', `${this.escapeAttr(r.approved_by_name || '—')} · ${this.fmtDateTime(r.approved_at)}`) : ''}
            ${r.rejected_at ? row('Rejected', `${this.escapeAttr(r.rejected_by_name || '—')} · ${this.fmtDateTime(r.rejected_at)} — ${this.escapeAttr(r.rejection_reason || '')}`) : ''}
            ${r.cancelled_at ? row('Cancelled', `${this.escapeAttr(r.cancelled_by_name || '—')} · ${this.fmtDateTime(r.cancelled_at)} — ${this.escapeAttr(r.cancel_reason || '')}`) : ''}
            ${r.paid_at ? row('Paid', `${this.fmtDate(r.payment_date)} from ${this.escapeAttr(r.bank_account_name || '—')}${r.bank_account_last4 ? ` ····${this.escapeAttr(r.bank_account_last4)}` : ''} · Ref ${this.escapeAttr(r.payment_reference || '—')} · recorded by ${this.escapeAttr(r.paid_by_name || '—')}`) : ''}
          </table>
        </div>
        <div class="modal-footer" style="gap:8px">
          <button class="btn btn-secondary" onclick="App.closeModal()">Close</button>
          ${actions}
        </div>
      </div>`);
  },

  _crrAfter(msg) {
    this.closeModal();
    this.alert(msg, 'success');
    this._pollPayablesInbox?.();
    if (this.section === 'payables') this._renderApCustRefunds();
  },

  async _crrApprove(id) {
    const r = await this.api('GET', `/payables/customer-refunds/${id}`).catch(() => null);
    this._showApprovalDialog({
      title: `Approve Customer Refund${r ? ` ${r.request_number}` : ''}`,
      intro: 'Once approved, Payables makes the bank transfer and marks it paid.',
      context: r ? `<div style="font-size:13px;margin-bottom:12px;padding:10px 12px;background:var(--bg-secondary,#f9fafb);border-radius:6px">
        <strong>${this.escapeAttr(r.customer_name || '—')}</strong> — ${this.fmt(r.amount)} deposit refund on rental ${this.escapeAttr(r.agreement_number)}<br>
        To ${this.escapeAttr(r.payee_name)}, ${this.escapeAttr(r.bank_name)} ${this.escapeAttr(r.account_number)} · raised by ${this.escapeAttr(r.requested_by_name || '—')}</div>` : '',
      approve: async (signature) => {
        await this.api('POST', `/payables/customer-refunds/${id}/approve`, { signature });
        this._crrAfter('Customer refund approved');
      },
    });
  },

  async _crrReject(id) {
    const reason = prompt('Reject this refund request? Tell the person who raised it why:');
    if (reason === null) return;
    if (!reason.trim()) return this.alert('A reason is required', 'error');
    try { await this.api('POST', `/payables/customer-refunds/${id}/reject`, { reason: reason.trim() }); this._crrAfter('Customer refund rejected'); }
    catch (e) { this.alert(e.message, 'error'); }
  },

  async _crrCancel(id) {
    const reason = prompt('Cancel this refund request? Reason:');
    if (reason === null) return;
    if (!reason.trim()) return this.alert('A reason is required', 'error');
    try { await this.api('POST', `/payables/customer-refunds/${id}/cancel`, { reason: reason.trim() }); this._crrAfter('Customer refund request cancelled'); }
    catch (e) { this.alert(e.message, 'error'); }
  },

  async _crrPayForm(id) {
    let r, banks;
    try { [r, banks] = await Promise.all([this.api('GET', `/payables/customer-refunds/${id}`), this.api('GET', '/payables/payment-requests/bank-accounts')]); }
    catch (e) { return this.alert(e.message, 'error'); }
    this.showModal(`
      <div class="modal" style="max-width:460px">
        <div class="modal-header"><span class="modal-title">Mark Paid — ${this.escapeAttr(r.request_number)}</span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          <p style="font-size:13px;margin-top:0">Bank transfer of <strong>${this.fmt(r.amount)}</strong> to ${this.escapeAttr(r.payee_name)} (${this.escapeAttr(r.bank_name)} ${this.escapeAttr(r.account_number)}). Record it once the transfer has gone through.</p>
          <div class="form-group"><label>Paid from *</label><select id="crr-pay-bank" class="form-control">
            <option value="">Choose the bank account…</option>
            ${(banks || []).map(b => `<option value="${b.id}">${this.escapeAttr(b.name)}${b.last4 ? ` ····${this.escapeAttr(b.last4)}` : ''} (${this.escapeAttr(b.currency)})</option>`).join('')}
          </select></div>
          <div class="input-row">
            <div class="form-group"><label>Payment date *</label><input id="crr-pay-date" type="date" class="form-control" value="${this._storeDay(new Date())}" max="${this._storeDay(new Date())}"></div>
            <div class="form-group"><label>Transfer reference *</label><input id="crr-pay-ref" class="form-control"></div>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.viewCustRefund(${id})">Back</button>
          <button class="btn btn-success" id="crr-pay-btn" onclick="App._crrPay(${id})">Mark Paid</button>
        </div>
      </div>`);
  },

  async _crrPay(id) {
    const btn = document.getElementById('crr-pay-btn');
    if (btn) btn.disabled = true;
    try {
      await this.api('POST', `/payables/customer-refunds/${id}/pay`, {
        bank_account_id: Number(document.getElementById('crr-pay-bank').value) || null,
        payment_date: document.getElementById('crr-pay-date').value,
        reference: document.getElementById('crr-pay-ref').value.trim(),
      });
      this._crrAfter('Refund paid — recorded on the rental');
    } catch (e) { if (btn) btn.disabled = false; this.alert(e.message, 'error'); }
  },
});
