// Gift Me reimbursement (Accounts → Gift Me, routes/gift-me.js): the Gift Me amounts taken at the POS that Gift Me owes us, gathered into claims — create, submit, record Gift Me's payment, cancel; CSV/print of a claim to send them.
Object.assign(App, {
  async renderGiftMe(tab) {
    if (tab) this._gmTab = tab;
    const t = this._gmTab || 'unclaimed';
    const f = this._gmFilters || (this._gmFilters = { q: '', start: '', end: '', branch_id: '' });
    const el = document.getElementById('content');
    el.innerHTML = `
      <div class="section-header"><h2>Gift Me</h2>
        <div><button class="btn btn-primary" onclick="App.showGiftMeNewClaim()">+ New Claim</button></div>
      </div>
      <div id="gm-summary" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin-bottom:14px"></div>
      <div class="tabs" style="margin-bottom:12px">
        ${[['unclaimed', 'Not Yet Claimed'], ['claims', 'Claims'], ['all', 'All Gift Me Tenders']].map(([k, l]) => `<button class="tab-btn ${t === k ? 'active' : ''}" onclick="App.renderGiftMe('${k}')">${l}</button>`).join('')}
      </div>
      ${t === 'claims' ? '' : `<div class="filter-bar" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">
        <input id="gm-q" placeholder="Card #, sale #, ref, claim #" value="${this.escapeAttr(f.q)}" style="min-width:220px" onkeydown="if(event.key==='Enter')App._gmFilter()">
        <label style="font-size:12px">From <input type="date" id="gm-start" value="${f.start}"></label>
        <label style="font-size:12px">To <input type="date" id="gm-end" value="${f.end}"></label>
        <select id="gm-branch"><option value="">All branches</option>${(this.currentUser?.branches || this.branches || []).map(b => `<option value="${b.id}" ${String(b.id) === String(f.branch_id) ? 'selected' : ''}>${this.escapeAttr(b.name)}</option>`).join('')}</select>
        <button class="btn btn-secondary" onclick="App._gmFilter()">Show</button>
      </div>`}
      <div id="gm-body"><div class="loading">Loading…</div></div>`;
    try {
      if (t === 'claims') {
        const [claims, { summary }] = await Promise.all([this.api('GET', '/gift-me/claims'), this.api('GET', '/gift-me/tenders?summary_only=1')]);
        this._gmPaintSummary(summary);
        this._gmPaintClaims(claims);
      } else {
        const qs = new URLSearchParams({ status: t === 'all' ? 'all' : 'unclaimed', ...(f.q ? { q: f.q } : {}), ...(f.start ? { start: f.start } : {}), ...(f.end ? { end: f.end } : {}), ...(f.branch_id ? { branch_id: f.branch_id } : {}) });
        const { tenders, summary } = await this.api('GET', `/gift-me/tenders?${qs}`);
        this._gmPaintSummary(summary);
        document.getElementById('gm-body').innerHTML = this._gmTendersTable(tenders, { showClaim: t === 'all' });
      }
    } catch (e) { document.getElementById('gm-body').innerHTML = `<p class="color-danger">${this.escapeAttr(e.message)}</p>`; }
  },

  _gmFilter() {
    this._gmFilters = { q: document.getElementById('gm-q')?.value.trim() || '', start: document.getElementById('gm-start')?.value || '', end: document.getElementById('gm-end')?.value || '', branch_id: document.getElementById('gm-branch')?.value || '' };
    this.renderGiftMe();
  },

  _gmPaintSummary(s) {
    const box = document.getElementById('gm-summary');
    if (!box || !s) return;
    const card = (label, value, note) => `<div class="card" style="padding:12px"><div style="font-size:12px;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px">${label}</div><div style="font-size:22px;font-weight:700">${this.fmt(value)}</div>${note ? `<div style="font-size:11px;color:var(--text-muted)">${note}</div>` : ''}</div>`;
    box.innerHTML = card('Not yet claimed', s.unclaimed_amount, `${s.unclaimed_count} tender${s.unclaimed_count === 1 ? '' : 's'}`)
      + card('On draft claims', s.draft_amount, 'not sent yet')
      + card('Claimed, awaiting payment', s.submitted_amount, 'submitted to Gift Me')
      + card('Gift Me owes us', s.unclaimed_amount + s.draft_amount + s.submitted_amount, 'all of the above');
  },

  _gmTendersTable(rows, { showClaim = false, claim = null } = {}) {
    if (!rows.length) return '<p style="color:var(--text-muted)">No Gift Me tenders here.</p>';
    const removable = claim?.status === 'draft';
    return `<div class="table-wrap"><table class="data-table"><thead><tr>
        <th>Date</th><th>Sale #</th><th>Gift Me Card #</th><th>Gift Me Ref</th><th>Branch</th><th>Cashier</th><th>Customer</th>${showClaim ? '<th>Claim</th>' : ''}<th style="text-align:right">Amount</th>${removable ? '<th></th>' : ''}
      </tr></thead><tbody>
      ${rows.map(r => `<tr${r.voided ? ' style="opacity:.6"' : ''}>
        <td>${this.fmtDateTime(r.created_at)}</td>
        <td><a href="#" onclick="App.viewTransaction && App.viewTransaction(${r.transaction_id});return false">${this.escapeAttr(r.transaction_number)}</a>${r.voided ? ` <span class="badge-pill badge-danger" title="Voided ${r.voided_at ? this.fmtDateTime(r.voided_at) : ''}">voided${claim && claim.status !== 'draft' ? ' after claimed' : ''}</span>` : ''}</td>
        <td style="font-family:monospace">${this.escapeAttr(r.card_number)}</td>
        <td>${this.escapeAttr(r.reference || '')}</td>
        <td>${this.escapeAttr(r.branch_name || '')}</td>
        <td>${this.escapeAttr(r.cashier_name || '')}</td>
        <td>${this.escapeAttr((r.customer_name || '').trim())}</td>
        ${showClaim ? `<td>${r.claim_number ? `<a href="#" onclick="App.viewGiftMeClaim(${r.claim_id});return false">${r.claim_number}</a> <span style="font-size:11px;color:var(--text-muted)">${r.claim_status}</span>` : '<span style="color:var(--text-muted)">—</span>'}</td>` : ''}
        <td style="text-align:right">${this.fmt(r.amount)}</td>
        ${removable ? `<td><a href="#" onclick="App._gmRemoveTender(${claim.id}, ${r.id});return false">Remove</a></td>` : ''}
      </tr>`).join('')}
      </tbody><tfoot><tr><td colspan="${showClaim ? 8 : 7}" style="text-align:right;font-weight:600">Total (not voided)</td><td style="text-align:right;font-weight:700">${this.fmt(rows.filter(r => !r.voided).reduce((t, r) => t + r.amount, 0))}</td>${removable ? '<td></td>' : ''}</tr></tfoot></table></div>`;
  },

  _gmStatusBadge(status) {
    const c = { draft: 'badge-secondary', submitted: 'badge-warning', settled: 'badge-success', cancelled: 'badge-danger' }[status] || 'badge-secondary';
    return `<span class="badge-pill ${c}">${status}</span>`;
  },

  _gmPaintClaims(claims) {
    const body = document.getElementById('gm-body');
    if (!claims.length) { body.innerHTML = '<p style="color:var(--text-muted)">No claims yet. <strong>+ New Claim</strong> gathers the unclaimed Gift Me tenders up to a day.</p>'; return; }
    body.innerHTML = `<div class="table-wrap"><table class="data-table"><thead><tr>
        <th>Claim #</th><th>Period</th><th>Branch</th><th>Status</th><th style="text-align:right">Tenders</th><th style="text-align:right">Owed</th><th style="text-align:right">Received</th><th style="text-align:right">Fee / short</th><th>Received On</th>
      </tr></thead><tbody>
      ${claims.map(c => `<tr style="cursor:pointer" onclick="App.viewGiftMeClaim(${c.id})">
        <td><strong>${c.claim_number}</strong></td>
        <td>${c.period_start ? `${this.fmtDate(c.period_start)} – ` : 'Up to '}${this.fmtDate(c.period_end)}</td>
        <td>${this.escapeAttr(c.branch_name || 'All')}</td>
        <td>${this._gmStatusBadge(c.status)}</td>
        <td style="text-align:right">${c.live_count}</td>
        <td style="text-align:right">${this.fmt(c.status === 'cancelled' ? 0 : c.expected_amount)}</td>
        <td style="text-align:right">${c.received_amount != null ? this.fmt(c.received_amount) : '—'}</td>
        <td style="text-align:right">${c.fee_amount ? this.fmt(c.fee_amount) : '—'}</td>
        <td>${c.received_date ? this.fmtDate(c.received_date) : ''}</td>
      </tr>`).join('')}
      </tbody></table></div>`;
  },

  showGiftMeNewClaim() {
    const today = this._storeDay(new Date());
    this.showModal(`
      <div class="modal" style="max-width:440px">
        <div class="modal-header"><span class="modal-title">New Gift Me Claim</span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          <p style="font-size:13px;color:var(--text-muted);margin-top:0">Gathers every Gift Me tender not yet claimed (voided sales left out) up to the day below.</p>
          <div class="form-group"><label>From (optional)</label><input type="date" id="gmc-start" max="${today}"></div>
          <div class="form-group"><label>Up to *</label><input type="date" id="gmc-end" value="${today}" max="${today}"></div>
          <div class="form-group"><label>Branch</label><select id="gmc-branch"><option value="">All branches</option>${(this.currentUser?.branches || this.branches || []).map(b => `<option value="${b.id}">${this.escapeAttr(b.name)}</option>`).join('')}</select></div>
          <div class="form-group"><label>Notes</label><input id="gmc-notes"></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
          <button class="btn btn-primary" onclick="App._gmCreateClaim()">Create Claim</button>
        </div>
      </div>`);
  },

  async _gmCreateClaim() {
    try {
      const c = await this.api('POST', '/gift-me/claims', {
        start: document.getElementById('gmc-start').value || null,
        end: document.getElementById('gmc-end').value || null,
        branch_id: document.getElementById('gmc-branch').value || null,
        notes: document.getElementById('gmc-notes').value.trim() || null,
      });
      this.closeModal();
      this._gmTab = 'claims';
      this.renderGiftMe();
      this.viewGiftMeClaim(c.id);
    } catch (e) { this.alert(e.message, 'error'); }
  },

  async viewGiftMeClaim(id) {
    let c;
    try { c = await this.api('GET', `/gift-me/claims/${id}`); } catch (e) { this.alert(e.message, 'error'); return; }
    this._gmClaim = c;
    const who = (name, at) => name ? `${this.escapeAttr(name)}${at ? ` · ${this.fmtDateTime(at)}` : ''}` : '';
    const rows = [
      ['Status', this._gmStatusBadge(c.status)],
      ['Period', `${c.period_start ? `${this.fmtDate(c.period_start)} – ` : 'Up to '}${this.fmtDate(c.period_end)}`],
      ['Branch', this.escapeAttr(c.branch_name || 'All branches')],
      ['Created', who(c.created_by_name, c.created_at)],
      c.submitted_at ? ['Submitted', `${who(c.submitted_by_name, c.submitted_at)}${c.submitted_reference ? ` — Gift Me ref ${this.escapeAttr(c.submitted_reference)}` : ''}`] : null,
      c.status === 'submitted' || c.status === 'settled' ? ['Claimed', this.fmt(c.claimed_amount)] : null,
      c.voided_amount > 0 && c.status !== 'draft' ? ['Voided after claimed', `<span class="color-danger">−${this.fmt(c.voided_amount)}</span> (tell Gift Me)`] : null,
      c.status !== 'cancelled' ? ['Owed by Gift Me', `<strong>${this.fmt(c.expected_amount)}</strong> (${c.live_count} tender${c.live_count === 1 ? '' : 's'})`] : null,
      c.status === 'settled' ? ['Received', `${this.fmt(c.received_amount)} on ${this.fmtDate(c.received_date)}${c.received_reference ? ` — ref ${this.escapeAttr(c.received_reference)}` : ''}${c.bank_account_name ? ` into ${this.escapeAttr(c.bank_account_name)}` : ''}`] : null,
      c.status === 'settled' && c.fee_amount ? ['Fee / short-paid', `${this.fmt(c.fee_amount)}${c.settle_note ? ` — ${this.escapeAttr(c.settle_note)}` : ''}`] : null,
      c.status === 'settled' ? ['Settled by', who(c.settled_by_name, c.settled_at)] : null,
      c.status === 'cancelled' ? ['Cancelled', `${who(c.cancelled_by_name, c.cancelled_at)} — ${this.escapeAttr(c.cancel_reason || '')}`] : null,
      c.notes ? ['Notes', this.escapeAttr(c.notes)] : null,
    ].filter(Boolean);
    this.showModal(`
      <div class="modal" style="max-width:1000px">
        <div class="modal-header"><span class="modal-title">Gift Me Claim ${c.claim_number}</span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          <table style="font-size:13px;margin-bottom:12px">${rows.map(([k, v]) => `<tr><td style="color:var(--text-muted);padding:2px 14px 2px 0">${k}</td><td>${v}</td></tr>`).join('')}</table>
          ${this._gmTendersTable(c.tenders, { claim: c })}
        </div>
        <div class="modal-footer" style="flex-wrap:wrap;gap:6px">
          <button class="btn btn-secondary" onclick="App._gmClaimCsv()">CSV</button>
          <button class="btn btn-secondary" onclick="App._gmPrintClaim()">Print</button>
          ${c.status === 'draft' || c.status === 'submitted' ? `<button class="btn btn-danger" onclick="App._gmCancelClaim(${c.id})">Cancel Claim</button>` : ''}
          ${c.status === 'draft' ? `<button class="btn btn-primary" onclick="App._gmSubmitClaim(${c.id})">Submit to Gift Me</button>` : ''}
          ${c.status === 'submitted' ? `<button class="btn btn-primary" onclick="App._gmShowSettle()">Record Gift Me Payment</button>` : ''}
        </div>
      </div>`);
  },

  async _gmRemoveTender(claimId, tenderId) {
    if (!confirm('Take this tender off the claim? It goes back to Not Yet Claimed.')) return;
    try { await this.api('DELETE', `/gift-me/claims/${claimId}/tenders/${tenderId}`); this.viewGiftMeClaim(claimId); this.renderGiftMe(); } catch (e) { this.alert(e.message, 'error'); }
  },

  async _gmSubmitClaim(id) {
    const ref = prompt("Submit this claim to Gift Me. Voided sales come off and the amount is fixed.\n\nGift Me's batch / invoice reference (optional):", '');
    if (ref === null) return;
    try { await this.api('POST', `/gift-me/claims/${id}/submit`, { reference: ref.trim() || null }); this.renderGiftMe(); this.viewGiftMeClaim(id); } catch (e) { this.alert(e.message, 'error'); }
  },

  async _gmCancelClaim(id) {
    const reason = prompt('Cancel this claim? Its tenders go back to Not Yet Claimed.\n\nReason:', '');
    if (reason === null) return;
    if (!reason.trim()) { this.alert('Give a reason for cancelling the claim', 'error'); return; }
    try { await this.api('POST', `/gift-me/claims/${id}/cancel`, { reason: reason.trim() }); this.closeModal(); this.renderGiftMe(); } catch (e) { this.alert(e.message, 'error'); }
  },

  async _gmShowSettle() {
    const c = this._gmClaim;
    const today = this._storeDay(new Date());
    let banks = [];
    try { banks = await this.api('GET', '/gift-me/bank-accounts'); } catch (e) { banks = []; }
    this.showModal(`
      <div class="modal" style="max-width:440px">
        <div class="modal-header"><span class="modal-title">Gift Me Payment — ${c.claim_number}</span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          <p style="font-size:13px;margin-top:0">Owed on this claim: <strong>${this.fmt(c.expected_amount)}</strong></p>
          <div class="form-group"><label>Amount Gift Me paid *</label><input type="number" id="gms-amount" min="0" step="0.01" value="${c.expected_amount.toFixed(2)}" oninput="App._gmSettleDiff()"></div>
          <div id="gms-diff" style="font-size:12px;margin:-6px 0 10px"></div>
          <div class="form-group"><label>Date received *</label><input type="date" id="gms-date" value="${today}" max="${today}"></div>
          <div class="form-group"><label>Payment reference</label><input id="gms-ref" placeholder="Bank / Gift Me payment reference"></div>
          ${banks.length ? `<div class="form-group"><label>Paid into</label><select id="gms-bank"><option value="">—</option>${banks.map(b => `<option value="${b.id}">${this.escapeAttr(b.name)}${b.currency ? ` (${b.currency})` : ''}</option>`).join('')}</select></div>` : ''}
          <div class="form-group"><label>Note <span id="gms-note-req" style="color:var(--danger)"></span></label><input id="gms-note" placeholder="e.g. Gift Me commission 5%"></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.viewGiftMeClaim(${c.id})">Back</button>
          <button class="btn btn-primary" onclick="App._gmSettle()">Record Payment</button>
        </div>
      </div>`);
    this._gmSettleDiff();
  },

  _gmSettleDiff() {
    const c = this._gmClaim;
    const paid = parseFloat(document.getElementById('gms-amount')?.value) || 0;
    const diff = Math.round((c.expected_amount - paid) * 100) / 100;
    const el = document.getElementById('gms-diff');
    if (!el) return;
    el.innerHTML = diff > 0.005 ? `<span class="color-danger">${this.fmt(diff)} short — recorded as Gift Me's fee / short-pay (note required)</span>` : diff < -0.005 ? '<span class="color-danger">More than owed — check the amount</span>' : '<span style="color:var(--success)">Paid in full</span>';
    document.getElementById('gms-note-req').textContent = diff > 0.005 ? '*' : '';
  },

  async _gmSettle() {
    const c = this._gmClaim;
    try {
      await this.api('POST', `/gift-me/claims/${c.id}/settle`, {
        received_amount: document.getElementById('gms-amount').value,
        received_date: document.getElementById('gms-date').value,
        reference: document.getElementById('gms-ref').value.trim() || null,
        bank_account_id: document.getElementById('gms-bank')?.value || null,
        note: document.getElementById('gms-note').value.trim() || null,
      });
      this.renderGiftMe();
      this.viewGiftMeClaim(c.id);
    } catch (e) { this.alert(e.message, 'error'); }
  },

  _gmClaimCsv() {
    const c = this._gmClaim;
    const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [['Claim', 'Sale Date', 'Sale #', 'Gift Me Card #', 'Gift Me Ref', 'Branch', 'Cashier', 'Amount', 'Voided'].join(',')];
    for (const r of c.tenders) lines.push([c.claim_number, r.sale_day, r.transaction_number, r.card_number, r.reference || '', r.branch_name || '', r.cashier_name || '', Number(r.amount).toFixed(2), r.voided ? 'yes' : ''].map(q).join(','));
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `gift-me-${c.claim_number}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  },

  _gmPrintClaim() {
    const c = this._gmClaim;
    const company = this.escapeAttr(this.settings?.company_name || this.settings?.store_name || '');
    const live = c.tenders.filter(r => !r.voided);
    const win = window.open('', '_blank');
    if (!win) { this.alert('Allow pop-ups to print', 'error'); return; }
    win.document.write(`<!DOCTYPE html><html><head><title>Gift Me Claim ${c.claim_number}</title>
      <style>body{font-family:Arial,sans-serif;font-size:12px;margin:24px}h1{font-size:18px;margin:0 0 4px}table{border-collapse:collapse;width:100%;margin-top:12px}th,td{border:1px solid #ccc;padding:4px 6px;text-align:left}td.r,th.r{text-align:right}</style></head><body>
      <h1>${company} — Gift Me Reimbursement Claim ${c.claim_number}</h1>
      <div>Period: ${c.period_start ? `${this.fmtDate(c.period_start)} – ` : 'up to '}${this.fmtDate(c.period_end)}${c.branch_name ? ` · ${this.escapeAttr(c.branch_name)}` : ''}</div>
      <div>${live.length} redemption${live.length === 1 ? '' : 's'} · Total claimed: <strong>${this.fmt(c.expected_amount)}</strong></div>
      <table><thead><tr><th>Date</th><th>Our Receipt #</th><th>Gift Me Card #</th><th>Gift Me Ref</th><th>Branch</th><th class="r">Amount</th></tr></thead><tbody>
      ${live.map(r => `<tr><td>${this.fmtDate(r.sale_day)}</td><td>${r.transaction_number}</td><td>${this.escapeAttr(r.card_number)}</td><td>${this.escapeAttr(r.reference || '')}</td><td>${this.escapeAttr(r.branch_name || '')}</td><td class="r">${this.fmt(r.amount)}</td></tr>`).join('')}
      </tbody><tfoot><tr><th colspan="5" class="r">Total</th><th class="r">${this.fmt(c.expected_amount)}</th></tr></tfoot></table>
      <script>window.onload=()=>window.print()<\/script></body></html>`);
    win.document.close();
  },
});
