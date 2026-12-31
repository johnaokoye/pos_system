// Accounts → Lodgments (routes/lodgments.js): money ready to lodge from counted drawers and elsewhere, recording and verifying lodgments, other receipts; and Reports → Accounts → Lodgments.
Object.assign(App, {
  _ldgStatus: { available: ['Not lodged', 'badge-warning'], draft: ['Draft', 'badge-info'], lodged: ['Lodged, not verified', 'badge-purple'], verified: ['Verified', 'badge-success'], void: ['Void', 'badge-danger'] },
  _ldgBadge(s) { const [l, c] = this._ldgStatus[s] || [s, 'badge-secondary']; return `<span class="badge-pill ${c}">${l}</span>`; },
  _ldgAmt(n, cur) { return n == null ? '—' : `${n < 0 ? '−' : ''}${cur ? `${this.escapeAttr(cur)} ` : ''}${this._n2(Math.abs(n))}`; },
  _ldgBank(b) { return `${this.escapeAttr(b.bank_account_name || b.name || '')}${b.last4 ? ` ••${this.escapeAttr(b.last4)}` : ''}`; },
  _ldgOpts(list, sel, all) { return `<option value="">${all}</option>${list.map(([v, l]) => `<option value="${this.escapeAttr(v)}"${String(sel ?? '') === String(v) ? ' selected' : ''}>${this.escapeAttr(l)}</option>`).join('')}`; },

  async renderLodgments(tab) {
    if (tab) this._ldgTab = tab;
    const t = this._ldgTab || 'funds';
    const el = document.getElementById('content');
    el.innerHTML = `
      <div class="section-header"><h2>Lodgments</h2>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-outline" onclick="App.showLodgmentReport()">📊 Lodgment Report</button>
          ${this.can('lodgments_receipts') ? '<button class="btn btn-secondary" onclick="App.showLodgmentReceiptForm()">+ Money Received Outside the POS</button>' : ''}
        </div>
      </div>
      <div class="tabs" style="margin-bottom:12px">
        ${[['funds', 'To Lodge'], ['lodgments', 'Lodgments'], ['receipts', 'Received Outside the POS']].map(([k, l]) => `<button class="tab-btn ${t === k ? 'active' : ''}" onclick="App.renderLodgments('${k}')">${l}</button>`).join('')}
      </div>
      <div id="ldg-body"><div class="loading">Loading…</div></div>`;
    try {
      this._ldgSetup = await this.api('GET', '/lodgments/setup');
      if (t === 'funds') await this._ldgLoadFunds();
      else if (t === 'lodgments') await this._ldgLoadList();
      else await this._ldgLoadReceipts();
    } catch (e) { const b = document.getElementById('ldg-body'); if (b) b.innerHTML = `<p class="color-danger">${this.escapeAttr(e.message)}</p>`; }
  },

  // ─── To Lodge ─────────────────────────────────────────────────────────────
  // _ldgSel: fund key → amount being lodged. _ldgEdit: the draft being changed.
  async _ldgLoadFunds() {
    const d = await this.api('GET', `/lodgments/funds${this._ldgEdit ? `?except=${this._ldgEdit.id}` : ''}`);
    this._ldgFunds = d.funds;
    this._ldgAwaiting = d.awaiting;
    const sel = this._ldgSel = this._ldgSel || {};
    for (const k of Object.keys(sel)) if (!d.funds.some(f => f.key === k)) delete sel[k];
    this._ldgPaintFunds();
  },

  _ldgPaintFunds() {
    const body = document.getElementById('ldg-body');
    if (!body) return;
    const s = this._ldgSetup, f = this._ldgFilter = this._ldgFilter || {}, esc = v => this.escapeAttr(v ?? '');
    const all = this._ldgFunds, prepare = this.can('lodgments_prepare');
    const rows = all.filter(x => (!f.branch || String(x.branch_id) === f.branch) && (!f.method || `${x.method}:${x.currency}` === f.method) && (!f.source || x.source === f.source));
    this._ldgShown = rows;
    const methods = [...new Map(all.map(x => [`${x.method}:${x.currency}`, x.method_label])).entries()];
    const totals = {};
    for (const x of all) { const k = `${x.method}:${x.currency}`; (totals[k] = totals[k] || { label: x.method_label, cur: x.currency, n: 0, c: 0 }); totals[k].n += x.remaining; totals[k].c++; }
    const r = 'style="text-align:right"';
    const paint = "onchange=\"App._ldgFilter[this.dataset.f]=this.value;App._ldgPaintFunds()\"";
    body.innerHTML = `
      ${this._ldgEdit ? `<div class="card" style="padding:10px 14px;margin-bottom:12px;border-left:4px solid var(--primary)">Changing draft <strong>${esc(this._ldgEdit.lodgment_number)}</strong> — tick or untick the money on it, then Continue. <a href="#" onclick="App._ldgStopEdit();return false">Leave it as it was</a></div>` : ''}
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:14px">
        ${Object.values(totals).map(t => `<div class="card" style="padding:12px;margin:0"><div style="font-size:12px;color:var(--text-muted);text-transform:uppercase">${esc(t.label)}</div><div style="font-size:20px;font-weight:700">${this._ldgAmt(t.n, t.cur)}</div><div style="font-size:11px;color:var(--text-muted)">${t.c} collection${t.c === 1 ? '' : 's'} to lodge</div></div>`).join('')}
        ${this._ldgAwaiting.length ? `<div class="card" style="padding:12px;margin:0"><div style="font-size:12px;color:var(--text-muted);text-transform:uppercase">Awaiting count</div><div style="font-size:20px;font-weight:700">${this._ldgAwaiting.length} drawer${this._ldgAwaiting.length === 1 ? '' : 's'}</div><div style="font-size:11px;color:var(--text-muted)">about ${this._ldgAmt(this._ldgAwaiting.reduce((a, x) => a + x.recorded, 0), s.base)} — listed below</div></div>` : ''}
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px">
        <select data-f="branch" ${paint} style="width:170px">${this._ldgOpts(s.branches.map(b => [b.id, b.name]), f.branch, 'All branches')}</select>
        <select data-f="method" id="ldg-method" ${paint} style="width:170px">${this._ldgOpts(methods, f.method, 'All payment methods')}</select>
        <select data-f="source" ${paint} style="width:200px">${this._ldgOpts(Object.entries(s.sources), f.source, 'All sources')}</select>
        <span style="font-size:12px;color:var(--text-muted)">Collected from ${this.fmtDate(s.start_date)}${this.can('lodgments_verify') ? ` <a href="#" onclick="App._ldgChangeStart();return false">change</a>` : ''}</span>
      </div>
      ${rows.length ? `<style>#ldg-funds th,#ldg-funds td{padding:8px;font-size:13px}#ldg-funds th{font-size:11px}#ldg-funds td[style*=right]{white-space:nowrap}</style><div class="table-wrap"><table class="data-table" id="ldg-funds"><thead><tr>
          ${prepare ? `<th style="width:32px"><input type="checkbox" title="Tick all shown" onchange="App._ldgTickAll(this.checked)" ${rows.every(x => x.key in this._ldgSel) ? 'checked' : ''}></th>` : ''}
          <th>Date</th><th>Branch</th><th>Where It Was Taken</th><th>Cashier / From</th><th>Method</th><th ${r}>Collected</th><th ${r}>Lodged</th><th ${r}>To Lodge</th></tr></thead><tbody>
        ${rows.map((x, i) => `<tr${x.remaining < 0 ? ' style="background:rgba(230,81,0,.08)"' : ''}>
          ${prepare ? `<td><input type="checkbox" data-ldg="${esc(x.key)}" ${x.key in this._ldgSel ? 'checked' : ''} onchange="App._ldgTick(${i}, this.checked)"></td>` : ''}
          <td>${this.fmtDate(x.collection_date)}</td><td>${esc(x.branch_name || '—')}</td>
          <td><a href="#" onclick="App._ldgToggleDetail(this, '${esc(x.source_type)}', ${x.source_id}, '${x.method}');return false">${esc(x.source_ref)}</a><div style="font-size:11px;color:var(--text-muted);max-width:260px">${esc([x.source_label, x.note].filter(Boolean).join(' · '))}</div></td>
          <td>${esc([x.cashier, x.received_from].filter(Boolean).join(' · ') || '—')}</td><td>${esc(x.method_label)}</td>
          <td ${r}>${this._ldgAmt(x.amount)}</td><td ${r}>${x.lodged ? this._ldgAmt(x.lodged) : '—'}</td><td ${r} class="fw-600">${this._ldgAmt(x.remaining)}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty-state"><p>Nothing to lodge here. Drawers appear once they are reconciled.</p></div>'}
      ${this._ldgAwaiting.length ? `<div class="card" style="margin-top:16px"><div class="card-header"><span class="card-title">Awaiting Count</span><span style="font-size:11px;color:var(--text-muted)">reconcile these in Cash Drawers before their money can be lodged</span></div>
        <div class="table-wrap"><table class="data-table"><thead><tr><th>Date</th><th>Branch</th><th>Drawer</th><th>Cashier</th><th>Status</th><th ${r}>Recorded Takings</th></tr></thead><tbody>
        ${this._ldgAwaiting.map(a => `<tr><td>${this.fmtDate(a.collection_date)}</td><td>${esc(a.branch_name || '—')}</td><td>${esc(a.drawer_name || 'Drawer')} #${a.id}</td><td>${esc(a.cashier)}</td><td>${a.status === 'open' ? 'Still open' : 'Closed, not counted'}</td><td ${r}>${this._ldgAmt(a.recorded, s.base)}</td></tr>`).join('')}
        </tbody></table></div></div>` : ''}
      <div id="ldg-bar"></div>`;
    this._ldgPaintBar();
  },

  _ldgTick(i, on) {
    const x = this._ldgShown[i];
    if (on) this._ldgSel[x.key] = x.remaining; else delete this._ldgSel[x.key];
    this._ldgPaintBar();
  },
  _ldgTickAll(on) {
    for (const x of this._ldgShown) if (on) this._ldgSel[x.key] = this._ldgSel[x.key] ?? x.remaining; else delete this._ldgSel[x.key];
    this._ldgPaintFunds();
  },
  _ldgPicked() { return this._ldgFunds.filter(x => x.key in this._ldgSel); },

  // Buttons on the left: notices (#notify-stack) sit over the bottom right.
  _ldgPaintBar() {
    const bar = document.getElementById('ldg-bar');
    if (!bar) return;
    const picked = this._ldgPicked(), by = {};
    for (const x of picked) by[x.currency] = (by[x.currency] || 0) + this._ldgSel[x.key];
    bar.style.cssText = picked.length ? 'position:sticky;bottom:0;background:var(--card);border:1px solid var(--border);border-radius:8px;padding:12px 16px;margin-top:12px;display:flex;align-items:center;gap:20px;flex-wrap:wrap;box-shadow:0 -2px 10px rgba(0,0,0,.08)' : '';
    bar.innerHTML = picked.length ? `<span>${picked.length} ticked · <strong>${Object.entries(by).map(([c, n]) => this._ldgAmt(n, c)).join(' + ')}</strong></span>
      <span style="display:flex;gap:8px"><button class="btn btn-secondary" onclick="App._ldgSel={};App._ldgPaintFunds()">Clear</button><button class="btn btn-primary" onclick="App.showLodgmentForm()">${this._ldgEdit ? 'Continue' : 'Lodge These'}</button></span>` : '';
  },

  _ldgStopEdit() { this._ldgEdit = null; this._ldgSel = {}; this.renderLodgments('lodgments'); },

  async _ldgChangeStart() {
    const d = prompt('Only money collected from this day on is listed for lodging (YYYY-MM-DD). Money already on a lodgment stays.', this._ldgSetup.start_date);
    if (d === null) return;
    try { await this.api('PUT', '/lodgments/start-date', { start_date: d.trim() }); this.renderLodgments(); } catch (e) { this.alert(e.message, 'error'); }
  },

  // The payments behind a collection, opened under its row.
  async _ldgToggleDetail(link, type, id, method) {
    const tr = link.closest('tr'), next = tr.nextElementSibling;
    if (next?.classList.contains('ldg-detail')) { next.remove(); return; }
    const row = document.createElement('tr');
    row.className = 'ldg-detail';
    row.innerHTML = `<td colspan="${tr.children.length}" style="background:var(--bg);padding:10px 16px">Loading…</td>`;
    tr.after(row);
    const esc = v => this.escapeAttr(v ?? '');
    try {
      const list = await this.api('GET', `/lodgments/fund-detail?${new URLSearchParams({ source_type: type, source_id: id, method })}`);
      const base = this._ldgSetup?.base || '';
      row.firstElementChild.innerHTML = list.length ? `<table style="width:100%;font-size:12px"><thead><tr><th>Time</th><th>Type</th><th>Number</th><th>Customer / Paid To</th><th>Tender</th><th style="text-align:right">Amount (${esc(base)})</th></tr></thead><tbody>
        ${list.map(x => `<tr><td>${this.fmtDateTime(x.created_at)}</td><td>${esc(x.kind)}</td><td>${x.transaction_id ? `<a href="#" onclick="App.viewTransaction(${Number(x.transaction_id)});return false">${esc(x.number)}</a>` : esc(x.number)}${x.status === 'voided' ? ' <span class="badge-pill badge-danger">voided</span>' : ''}</td><td>${esc(x.customer || '—')}</td><td>${esc(String(x.payment_method).replace(/_/g, ' '))}</td><td style="text-align:right">${this._ldgAmt(x.amount)}</td></tr>`).join('')}
        <tr style="font-weight:600"><td colspan="5">Recorded${type === 'drawer' ? ' — what was counted can differ (see the drawer report)' : ''}</td><td style="text-align:right">${this._ldgAmt(list.reduce((s, x) => s + x.amount, 0))}</td></tr></tbody></table>`
        : 'No separate payments behind this one.';
    } catch (e) { row.firstElementChild.textContent = e.message; }
  },

  // ─── Record a lodgment ────────────────────────────────────────────────────
  showLodgmentForm() {
    const picked = this._ldgPicked(), s = this._ldgSetup, esc = v => this.escapeAttr(v ?? ''), g = this._ldgEdit || {};
    const cur = [...new Set(picked.map(x => x.currency))];
    if (!picked.length) { this.alert('Tick the money being lodged', 'error'); return; }
    if (cur.length > 1) { this.alert(`A lodgment is in one currency — lodge ${cur.join(' and ')} separately`, 'error'); return; }
    const isCard = x => ['debit_card', 'credit_card'].includes(x.method), cards = picked.some(isCard);
    if (cards && picked.some(x => !isCard(x) && x.method !== 'tax_exempt')) { this.alert('Card settlements reach the bank separately from cash and cheques — record them as separate lodgments', 'error'); return; }
    const banks = s.banks.filter(b => b.active && b.currency === cur[0]);
    if (!banks.length) { this.alert(`There is no active ${cur[0]} bank account. Bank accounts come from RetailPOS Books — add it there and run its POS sync.`, 'error'); return; }
    const branches = new Set(picked.map(x => x.branch_id));
    const refunds = this._ldgFunds.filter(x => x.source === 'office_refund' && !(x.key in this._ldgSel) && x.currency === cur[0] && branches.has(x.branch_id));
    const today = this._storeDay(new Date());
    this.showModal(`
      <div class="modal" style="max-width:820px">
        <div class="modal-header"><span class="modal-title">${g.id ? `Lodgment ${esc(g.lodgment_number)}` : cards ? 'Card Settlement' : 'New Lodgment'}</span><button class="modal-close">✕</button></div>
        <div class="modal-body" style="max-height:72vh;overflow-y:auto">
          ${refunds.length && !cards ? `<div style="background:rgba(230,81,0,.1);border-radius:6px;padding:10px 12px;font-size:13px;margin-bottom:12px"><strong>${this._ldgAmt(-refunds.reduce((a, x) => a + x.remaining, 0), cur[0])}</strong> of deposit refunds was paid in cash from the office till and isn't taken off this lodgment. <a href="#" onclick="App._ldgAddRefunds();return false">Take it off</a></div>` : ''}
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0 14px">
            <div class="form-group"><label for="ldg-bank">Bank Account *</label><select id="ldg-bank">${this._ldgOpts(banks.map(b => [b.id, `${b.name}${b.last4 ? ` ••${b.last4}` : ''} (${b.currency})`]), g.bank_account_id || (banks.length === 1 ? banks[0].id : ''), '— Choose —')}</select></div>
            <div class="form-group"><label for="ldg-date">${cards ? 'Settlement' : 'Lodgment'} Date *</label><input type="date" id="ldg-date" value="${esc(g.lodgment_date || today)}" max="${today}"></div>
            <div class="form-group"><label for="ldg-ref">Reference No. *</label><input id="ldg-ref" maxlength="100" value="${esc(g.reference)}" placeholder="${cards ? 'Settlement / batch number' : 'Lodgment slip number'}"></div>
          </div>
          <div class="table-wrap" style="margin-bottom:12px"><table class="data-table"><thead><tr><th>Collected</th><th>Source</th><th>Method</th><th style="text-align:right">Available</th><th style="text-align:right">Lodging Now</th></tr></thead><tbody>
            ${picked.map(x => `<tr><td>${this.fmtDate(x.collection_date)}</td><td>${esc(x.source_ref)}<div style="font-size:11px;color:var(--text-muted)">${esc([x.branch_name, x.cashier].filter(Boolean).join(' · '))}</div></td><td>${esc(x.method_label)}</td><td style="text-align:right">${this._ldgAmt(x.remaining)}</td>
              <td style="text-align:right"><input type="number" step="0.01" data-ldg-amt="${esc(x.key)}" value="${Number(this._ldgSel[x.key]).toFixed(2)}" oninput="App._ldgCalc()" style="width:130px;text-align:right"></td></tr>`).join('')}
          </tbody><tfoot><tr><td colspan="4" style="text-align:right;font-weight:600">Expected (${esc(cur[0])})</td><td style="text-align:right;font-weight:700" id="ldg-expected"></td></tr></tfoot></table></div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0 14px">
            <div class="form-group"><label for="ldg-actual">Amount ${cards ? 'Received in the Bank' : 'Lodged'} *</label><input type="number" id="ldg-actual" min="0" step="0.01" value="${g.actual_amount != null ? Number(g.actual_amount).toFixed(2) : ''}" oninput="this.dataset.typed=1;App._ldgCalc()" ${g.actual_amount != null ? 'data-typed="1"' : ''}></div>
            <div class="form-group"><label for="ldg-charges">Bank Charges Taken Off</label><input type="number" id="ldg-charges" min="0" step="0.01" value="${Number(g.bank_charges || 0).toFixed(2)}" oninput="App._ldgCalc()"></div>
            <div class="form-group"><label>Over / Short</label><div id="ldg-diff" style="padding:8px 0;font-weight:600"></div></div>
          </div>
          <div class="form-group" id="ldg-reason-box"><label for="ldg-reason">Reason for the Difference *</label><input id="ldg-reason" maxlength="500" value="${esc(g.variance_reason)}" placeholder="e.g. bank counted one $1,000 note less"></div>
          <div class="form-group"><label for="ldg-remarks">Remarks</label><textarea id="ldg-remarks" rows="2">${esc(g.remarks)}</textarea></div>
          <div class="form-group" style="margin-bottom:0"><label for="ldg-files">Lodgment Slip &amp; Documents</label><input type="file" id="ldg-files" multiple accept=".pdf,image/*,.doc,.docx,.xls,.xlsx,.csv,.txt">
            <div style="font-size:11px;color:var(--text-muted);margin-top:3px">You can also add them later, once the slip is back from the bank.</div></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button>
          <button class="btn btn-secondary" data-ldg-save onclick="App._ldgSave(false)">Save as Draft</button>
          <button class="btn btn-primary" data-ldg-save onclick="App._ldgSave(true)">${cards ? 'Record Settlement' : 'Record Lodgment'}</button>
        </div>
      </div>`);
    this._ldgCalc();
  },

  _ldgAddRefunds() {
    const branches = new Set(this._ldgPicked().map(x => x.branch_id));
    for (const x of this._ldgFunds) if (x.source === 'office_refund' && branches.has(x.branch_id) && !(x.key in this._ldgSel)) this._ldgSel[x.key] = x.remaining;
    this._ldgPaintFunds();
    this.showLodgmentForm();
  },

  // Expected, and over / short = lodged + charges − expected. The amount
  // follows the expected figure until it's typed.
  _ldgCalc() {
    const c = v => Math.round((parseFloat(v) || 0) * 100), val = id => document.getElementById(id);
    let expected = 0;
    document.querySelectorAll('[data-ldg-amt]').forEach(i => { expected += c(i.value); this._ldgSel[i.dataset.ldgAmt] = c(i.value) / 100; });
    if (!val('ldg-actual').dataset.typed) val('ldg-actual').value = (Math.max(0, expected - c(val('ldg-charges').value)) / 100).toFixed(2);
    const diff = (c(val('ldg-actual').value) + c(val('ldg-charges').value) - expected) / 100;
    val('ldg-expected').textContent = this._n2(expected / 100);
    val('ldg-diff').innerHTML = diff ? `<span class="color-danger">${this._n2(Math.abs(diff))} ${diff < 0 ? 'short' : 'over'}</span>` : '<span style="color:var(--success)">None</span>';
    val('ldg-reason-box').style.display = diff ? '' : 'none';
    return diff;
  },

  async _ldgSave(lodge) {
    const v = id => document.getElementById(id).value.trim();
    const diff = this._ldgCalc();
    const data = {
      lodge, bank_account_id: v('ldg-bank'), lodgment_date: v('ldg-date'), reference: v('ldg-ref'), actual_amount: v('ldg-actual'), bank_charges: v('ldg-charges'),
      variance_reason: diff ? v('ldg-reason') : null, remarks: v('ldg-remarks'),
      lines: [...document.querySelectorAll('[data-ldg-amt]')].map(i => ({ key: i.dataset.ldgAmt, amount: i.value })),
    };
    const files = [...document.getElementById('ldg-files').files], buttons = document.querySelectorAll('[data-ldg-save]');
    buttons.forEach(b => { b.disabled = true; });
    let g;
    try { g = await this.api(this._ldgEdit ? 'PUT' : 'POST', `/lodgments${this._ldgEdit ? `/${this._ldgEdit.id}` : ''}`, data); }
    catch (e) { buttons.forEach(b => { b.disabled = false; }); this.alert(e.message, 'error'); return; }
    this._ldgSel = {};
    this._ldgEdit = null;
    this.closeModal();
    try { await this._ldgUpload(g.id, files); this.alert(`${g.lodgment_number} ${lodge ? 'recorded — it now needs verifying against the bank statement' : 'saved as a draft'}`); }
    catch (e) { this.alert(`${g.lodgment_number} was saved, but a document wasn't: ${e.message}. Add it from the lodgment.`, 'error'); }
    this.renderLodgments('lodgments');
    this.viewLodgment(g.id);
  },

  async _ldgUpload(id, files) {
    for (const file of files) {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch(`/api/lodgments/${id}/attachments`, { method: 'POST', body: fd });
      if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(`${file.name}: ${e.error || 'Upload failed'}`); }
    }
  },

  // ─── Lodgments ────────────────────────────────────────────────────────────
  async _ldgLoadList() {
    const f = this._ldgListFilter = this._ldgListFilter || {}, s = this._ldgSetup, r = 'style="text-align:right"', esc = v => this.escapeAttr(v ?? '');
    const list = await this.api('GET', `/lodgments?${new URLSearchParams(Object.fromEntries(Object.entries(f).filter(([, v]) => v)))}`);
    const body = document.getElementById('ldg-body');
    if (!body) return;
    const set = 'onchange="App._ldgListFilter[this.dataset.f]=this.value.trim();App._ldgLoadList()"';
    body.innerHTML = `
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">
        <select data-f="status" ${set} style="width:190px">${this._ldgOpts(['draft', 'lodged', 'verified', 'void'].map(k => [k, this._ldgStatus[k][0]]), f.status, 'Any status')}</select>
        <select data-f="bank_account_id" ${set} style="width:220px">${this._ldgOpts(s.banks.map(b => [b.id, `${b.name} (${b.currency})`]), f.bank_account_id, 'All bank accounts')}</select>
        <input data-f="q" ${set} value="${esc(f.q)}" placeholder="Lodgment # or reference" style="width:220px">
      </div>
      ${list.length ? `<div class="table-wrap"><table class="data-table" id="ldg-list"><thead><tr><th>Lodgment #</th><th>Date</th><th>Type</th><th>Bank Account</th><th>Reference</th><th ${r}>Expected</th><th ${r}>Lodged</th><th ${r}>Charges</th><th ${r}>Over / Short</th><th>Prepared By</th><th>Status</th><th>Docs</th></tr></thead><tbody>
        ${list.map(g => `<tr style="cursor:pointer" onclick="App.viewLodgment(${g.id})"><td><strong>${esc(g.lodgment_number)}</strong></td><td>${this.fmtDate(g.lodgment_date)}</td><td>${g.kind === 'card_settlement' ? 'Card settlement' : 'Lodgment'}</td><td>${this._ldgBank(g)}</td><td>${esc(g.reference || '—')}</td>
          <td ${r}>${this._ldgAmt(g.expected_amount, g.currency)}</td><td ${r}>${g.status === 'draft' ? '—' : this._ldgAmt(g.actual_amount)}</td><td ${r}>${g.bank_charges ? this._ldgAmt(g.bank_charges) : '—'}</td>
          <td ${r}>${g.status !== 'draft' && g.variance ? `<span class="color-danger">${this._ldgAmt(g.variance)}</span>` : '—'}</td><td>${esc(g.prepared_by_name)}</td><td>${this._ldgBadge(g.status)}</td><td>${g.attachment_count || '—'}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty-state"><p>No lodgments here yet. Tick money under To Lodge to record one.</p></div>'}`;
  },

  // How the posting stands in RetailPOS Books (it reads verified lodgments).
  _ldgBooks(g) {
    const ref = this.escapeAttr(g.gl_ref || ''), why = g.gl_error ? ` — ${this.escapeAttr(g.gl_error)}` : '';
    if (g.gl_status === 'posted') return g.status === 'void' ? `Entry ${ref} will be reversed at the next sync` : `Posted as ${ref} · ${this.fmtDateTime(g.gl_posted_at)}`;
    if (g.gl_status === 'reversed') return ref ? `Entry ${ref} reversed` : 'Never posted';
    if (g.gl_status) return `<span class="color-danger">Not posted yet${why}</span>`;
    return g.status === 'void' ? 'Not posted' : 'Not posted yet';
  },

  async viewLodgment(id) {
    let g;
    try { g = await this.api('GET', `/lodgments/${id}`); } catch (e) { this.alert(e.message, 'error'); return; }
    this._ldgOpen = g;
    const esc = v => this.escapeAttr(v ?? ''), r = 'style="text-align:right"', live = g.status !== 'void';
    const who = (n, at) => n ? `${esc(n)} · ${this.fmtDateTime(at)}` : '';
    const mine = [g.prepared_by, g.lodged_by].some(e => Number(e) === Number(this.currentUser?.id));
    const info = [
      ['Status', this._ldgBadge(g.status)], ['Bank account', `${this._ldgBank(g)}${g.bank_name ? ` — ${esc(g.bank_name)}` : ''} (${esc(g.currency)})`], [g.kind === 'card_settlement' ? 'Settlement date' : 'Lodgment date', this.fmtDate(g.lodgment_date)], ['Reference', esc(g.reference || '—')],
      ['Expected', this._ldgAmt(g.expected_amount, g.currency)], g.actual_amount != null ? ['Lodged', `<strong>${this._ldgAmt(g.actual_amount, g.currency)}</strong>`] : null, g.bank_charges ? ['Bank charges', this._ldgAmt(g.bank_charges, g.currency)] : null,
      g.variance ? ['Over / short', `<span class="color-danger">${this._ldgAmt(g.variance, g.currency)}</span> — ${esc(g.variance_reason || 'no reason given yet')}`] : null,
      ['Prepared by', who(g.prepared_by_name, g.created_at)], g.lodged_by && g.lodged_by !== g.prepared_by ? ['Recorded by', who(g.lodged_by_name, g.lodged_at)] : null,
      g.verified_by ? ['Verified by', `${who(g.verified_by_name, g.verified_at)} — on the statement ${this.fmtDate(g.statement_date)}`] : null,
      g.gl_status || g.status === 'verified' ? ['RetailPOS Books', this._ldgBooks(g)] : null,
      g.voided_by ? ['Voided by', `${who(g.voided_by_name, g.voided_at)}${g.void_reason ? ` — ${esc(g.void_reason)}` : ''}`] : null, g.remarks ? ['Remarks', esc(g.remarks)] : null,
    ].filter(Boolean);
    this.showModal(`
      <div class="modal" style="max-width:900px">
        <div class="modal-header"><span class="modal-title">${g.kind === 'card_settlement' ? 'Card Settlement' : 'Lodgment'} ${esc(g.lodgment_number)}</span><button class="modal-close">✕</button></div>
        <div class="modal-body" style="max-height:72vh;overflow-y:auto">
          <style>#ldg-print .data-table th,#ldg-print .data-table td{padding:7px 8px;font-size:12px}#ldg-print .data-table th{font-size:11px}#ldg-print .data-table td[style*=right]{white-space:nowrap}#ldg-print>table td{border:0}</style>
          <div id="ldg-print">
            <table style="font-size:13px;margin-bottom:12px">${info.map(([k, v]) => `<tr><td style="color:var(--text-muted);padding:2px 14px 2px 0;white-space:nowrap;vertical-align:top">${k}</td><td>${v}</td></tr>`).join('')}</table>
            <div class="table-wrap"><table class="data-table"><thead><tr><th>Date</th><th>Branch</th><th>Where It Was Taken</th><th>Cashier / From</th><th>Method</th><th ${r}>Collected</th><th ${r}>On This Lodgment</th></tr></thead><tbody>
              ${g.lines.map(l => `<tr><td>${this.fmtDate(l.collection_date)}</td><td>${esc(l.branch_name || '—')}</td><td><a href="#" onclick="App._ldgToggleDetail(this, '${esc(l.source_type)}', ${l.source_id}, '${esc(l.method)}');return false">${esc(l.source_ref)}</a><div style="font-size:11px;color:var(--text-muted)">${esc(l.source_label)}</div></td><td>${esc([l.cashier, l.received_from].filter(Boolean).join(' · ') || '—')}</td><td>${esc(l.method_label)}</td><td ${r}>${this._ldgAmt(l.fund_amount)}</td><td ${r} class="fw-600">${this._ldgAmt(l.amount)}</td></tr>`).join('')}
            </tbody></table></div>
          </div>
          <h3 style="font-size:13px;margin:16px 0 6px">Lodgment slip &amp; documents</h3>
          ${g.attachments.map(a => `<div style="font-size:13px;margin-bottom:4px">📎 <a href="/api/lodgments/${g.id}/attachments/${a.id}/download">${esc(a.original_name)}</a> <span style="color:var(--text-muted);font-size:11px">${esc(a.uploaded_by_name)} · ${this.fmtDateTime(a.uploaded_at)}</span>${this.can('lodgments_prepare') && ['draft', 'lodged'].includes(g.status) ? ` <a href="#" onclick="App._ldgRemoveFile(${a.id});return false">Remove</a>` : ''}</div>`).join('') || '<div style="font-size:13px;color:var(--text-muted)">None attached.</div>'}
          ${live && (this.can('lodgments_prepare') || this.can('lodgments_verify')) ? '<input type="file" id="ldg-add-files" multiple style="margin-top:6px" onchange="App._ldgAddFiles(this)" accept=".pdf,image/*,.doc,.docx,.xls,.xlsx,.csv,.txt">' : ''}
          <h3 style="font-size:13px;margin:16px 0 6px">History</h3>
          ${g.history.map(h => `<div style="font-size:12px;margin-bottom:3px">${this.fmtDateTime(h.created_at)} · <strong>${esc(h.action)}</strong> by ${esc(h.employee_name || '—')}${h.detail ? ` — ${esc(h.detail)}` : ''}</div>`).join('')}
        </div>
        <div class="modal-footer" style="flex-wrap:wrap;gap:6px">
          <button class="btn btn-secondary" onclick="App._ldgPrint()">Print</button>
          ${live && (g.status === 'draft' ? this.can('lodgments_prepare') : this.can('lodgments_void')) ? `<button class="btn btn-danger" onclick="App._ldgVoid()">${g.status === 'draft' ? 'Discard Draft' : 'Void'}</button>` : ''}
          ${g.status === 'draft' && this.can('lodgments_prepare') ? '<button class="btn btn-primary" onclick="App._ldgEditDraft()">Change or Lodge</button>' : ''}
          ${g.status === 'lodged' && this.can('lodgments_verify') ? (mine ? '<span style="font-size:12px;color:var(--text-muted);align-self:center">Someone else has to verify it — you prepared it</span>' : '<button class="btn btn-primary" onclick="App._ldgShowVerify()">Verify Against Statement</button>') : ''}
          <button class="btn btn-secondary" onclick="App.closeModal()">Close</button>
        </div>
      </div>`);
  },

  async _ldgAddFiles(input) {
    try { await this._ldgUpload(this._ldgOpen.id, [...input.files]); } catch (e) { this.alert(e.message, 'error'); }
    this.viewLodgment(this._ldgOpen.id);
  },
  async _ldgRemoveFile(aid) {
    if (!confirm('Remove this document?')) return;
    try { await this.api('DELETE', `/lodgments/${this._ldgOpen.id}/attachments/${aid}`); this.viewLodgment(this._ldgOpen.id); } catch (e) { this.alert(e.message, 'error'); }
  },

  _ldgEditDraft() {
    this._ldgEdit = this._ldgOpen;
    this._ldgSel = Object.fromEntries(this._ldgOpen.lines.map(l => [l.key, l.amount]));
    this._ldgFilter = {};
    this.closeModal();
    this.renderLodgments('funds').then(() => { if (this._ldgEdit && this._ldgFunds) this.showLodgmentForm(); });
  },

  async _ldgVoid() {
    const g = this._ldgOpen, draft = g.status === 'draft';
    const reason = draft ? (confirm('Discard this draft? Its money can be lodged again.') ? '' : null) : prompt(`Void ${g.lodgment_number}? Its money goes back to To Lodge.\n\nReason:`, '');
    if (reason === null) return;
    try { await this.api('POST', `/lodgments/${g.id}/void`, { reason }); this.closeModal(); this._ldgRefresh(); this.alert(`${g.lodgment_number} ${draft ? 'discarded' : 'voided'}`); } catch (e) { this.alert(e.message, 'error'); }
  },
  _ldgRefresh() { if (this.section === 'lodgments') this.renderLodgments(); },

  _ldgShowVerify() {
    const g = this._ldgOpen, today = this._storeDay(new Date());
    this.showModal(`
      <div class="modal" style="max-width:460px">
        <div class="modal-header"><span class="modal-title">Verify ${this.escapeAttr(g.lodgment_number)}</span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          <p style="font-size:13px;margin-top:0">Find it on the ${this._ldgBank(g)} statement: <strong>${this._ldgAmt(g.actual_amount, g.currency)}</strong>, reference ${this.escapeAttr(g.reference)}. If the statement differs, enter what it shows.</p>
          <div class="form-group"><label for="ldv-date">Date on the Statement *</label><input type="date" id="ldv-date" value="${this.escapeAttr(g.lodgment_date)}" min="${this.escapeAttr(g.lodgment_date)}" max="${today}"></div>
          <div class="form-group"><label for="ldv-amount">Amount on the Statement *</label><input type="number" id="ldv-amount" min="0" step="0.01" placeholder="0.00" oninput="App._ldgVerifyCalc()"></div>
          <div class="form-group"><label for="ldv-charges">Bank Charges Taken Off</label><input type="number" id="ldv-charges" min="0" step="0.01" value="${Number(g.bank_charges).toFixed(2)}" oninput="App._ldgVerifyCalc()"></div>
          <div id="ldv-diff" style="font-size:13px;margin-bottom:10px"></div>
          <div class="form-group" id="ldv-reason-box" style="display:none"><label for="ldv-reason">Reason for the Difference *</label><input id="ldv-reason" value="${this.escapeAttr(g.variance_reason || '')}"></div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="App.viewLodgment(${g.id})">Back</button>
          <button class="btn btn-primary" onclick="App._ldgVerify()">Verify</button>
        </div>
      </div>`);
  },
  _ldgVerifyCalc() {
    const g = this._ldgOpen, c = id => Math.round((parseFloat(document.getElementById(id).value) || 0) * 100), typed = document.getElementById('ldv-amount').value !== '';
    const diff = typed ? (c('ldv-amount') + c('ldv-charges') - Math.round(g.expected_amount * 100)) / 100 : 0;
    document.getElementById('ldv-diff').innerHTML = !typed ? '' : diff ? `<span class="color-danger">${this._n2(Math.abs(diff))} ${diff < 0 ? 'short of' : 'over'} the ${this._ldgAmt(g.expected_amount, g.currency)} expected</span>` : '<span style="color:var(--success)">Agrees with what was expected</span>';
    document.getElementById('ldv-reason-box').style.display = diff ? '' : 'none';
  },
  async _ldgVerify() {
    const g = this._ldgOpen, v = id => document.getElementById(id).value.trim();
    try {
      await this.api('POST', `/lodgments/${g.id}/verify`, { statement_date: v('ldv-date'), statement_amount: v('ldv-amount'), bank_charges: v('ldv-charges'), variance_reason: v('ldv-reason') });
      this.alert(`${g.lodgment_number} verified`);
      this._ldgRefresh();
      this.viewLodgment(g.id);
    } catch (e) { this.alert(e.message, 'error'); }
  },

  _ldgPrint() {
    const g = this._ldgOpen, win = window.open('', '_blank', 'width=900,height=900');
    if (!win) { this.alert('Allow pop-ups to print', 'error'); return; }
    const copy = document.getElementById('ldg-print').cloneNode(true);
    copy.querySelectorAll('.ldg-detail').forEach(x => x.remove());
    win.document.write(`<!DOCTYPE html><html><head><title>${this.escapeAttr(g.lodgment_number)}</title>
      <style>body{font-family:Arial,sans-serif;font-size:12px;margin:24px;color:#111}h1{font-size:18px;margin:0 0 10px}a{color:inherit;text-decoration:none}.data-table{border-collapse:collapse;width:100%}.data-table th,.data-table td{border:1px solid #ccc;padding:5px 7px;text-align:left}.sig{display:flex;gap:40px;margin-top:50px}.sig div{flex:1;border-top:1px solid #333;padding-top:4px}</style></head><body>
      ${this._printLogoTag(40)}<h1>${this.escapeAttr(this.settings?.store_name || '')} — ${g.kind === 'card_settlement' ? 'Card Settlement' : 'Lodgment'} ${this.escapeAttr(g.lodgment_number)}</h1>
      ${copy.innerHTML}<div class="sig"><div>Prepared by</div><div>Lodged at bank by</div><div>Verified by</div></div>
      <script>window.onload=()=>window.print()<\/script></body></html>`);
    win.document.close();
  },

  // ─── Money received outside the POS ───────────────────────────────────────
  async _ldgLoadReceipts() {
    const list = await this.api('GET', '/lodgments/receipts'), esc = v => this.escapeAttr(v ?? ''), body = document.getElementById('ldg-body');
    if (!body) return;
    body.innerHTML = `<p style="font-size:13px;color:var(--text-muted);margin-top:0">Money that isn't recorded anywhere else in the POS, so it can be lodged and followed to the bank. If it's already entered in RetailPOS Books, add that entry number so it isn't posted twice.</p>
      ${list.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>Receipt #</th><th>Date</th><th>Type</th><th>Branch</th><th>Received From</th><th>Method</th><th>Reference</th><th>Books Entry</th><th style="text-align:right">Amount</th><th>Lodgment</th><th></th></tr></thead><tbody>
        ${list.map(x => `<tr${x.voided_at ? ' style="opacity:.55"' : ''}><td><strong>${esc(x.receipt_number)}</strong></td><td>${this.fmtDate(x.received_date)}</td><td>${esc(x.category_label)}</td><td>${esc(x.branch_name)}</td><td>${esc(x.received_from)}${x.description ? `<div style="font-size:11px;color:var(--text-muted)">${esc(x.description)}</div>` : ''}</td><td>${esc(x.method_label)}</td><td>${esc(x.reference || '—')}</td><td>${esc(x.books_reference || '—')}</td><td style="text-align:right">${this._ldgAmt(x.amount, x.currency)}</td><td>${esc(x.lodgments || '—')}</td>
          <td>${x.voided_at ? `<span class="badge-pill badge-danger" title="${esc(`${x.voided_by_name}: ${x.void_reason}`)}">Void</span>` : !x.lodgments && this.can('lodgments_receipts') ? `<button class="btn btn-sm btn-secondary" onclick="App._ldgVoidReceipt(${x.id}, '${esc(x.receipt_number)}')">Void</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div>` : '<div class="empty-state"><p>None recorded.</p></div>'}`;
  },

  async showLodgmentReceiptForm() {
    const s = this._ldgSetup || (this._ldgSetup = await this.api('GET', '/lodgments/setup')), today = this._storeDay(new Date());
    this.showModal(`
      <div class="modal" style="max-width:560px">
        <div class="modal-header"><span class="modal-title">Money Received Outside the POS</span><button class="modal-close">✕</button></div>
        <div class="modal-body">
          <p style="font-size:13px;color:var(--text-muted);margin-top:0">Only for money with no sale, rental or customer payment in the POS — those are already listed under To Lodge.</p>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:0 14px">
            <div class="form-group"><label for="lrc-cat">Type *</label><select id="lrc-cat">${this._ldgOpts(s.receipt_categories.map(k => [k, s.sources[k]]), '', '— Choose —')}</select></div>
            <div class="form-group"><label for="lrc-branch">Branch *</label><select id="lrc-branch">${this._ldgOpts(s.branches.map(b => [b.id, b.name]), this.currentBranch?.id, '— Choose —')}</select></div>
            <div class="form-group"><label for="lrc-from">Received From *</label><input id="lrc-from" maxlength="200"></div>
            <div class="form-group"><label for="lrc-date">Date Received *</label><input type="date" id="lrc-date" value="${today}" min="${s.start_date}" max="${today}"></div>
            <div class="form-group"><label for="lrc-method">Payment Method *</label><select id="lrc-method"><option value="cash">Cash</option><option value="check">Cheque</option><option value="debit_card">Debit Card</option><option value="credit_card">Credit Card</option></select></div>
            <div class="form-group"><label for="lrc-amount">Amount *</label><div style="display:flex;gap:6px"><select id="lrc-cur" style="width:80px" aria-label="Currency">${s.currencies.map(c => `<option>${this.escapeAttr(c)}</option>`).join('')}</select><input type="number" id="lrc-amount" min="0.01" step="0.01"></div></div>
            <div class="form-group"><label for="lrc-ref">Receipt / Cheque No.</label><input id="lrc-ref" maxlength="100"></div>
            <div class="form-group"><label for="lrc-books">Entry No. in Books, If Posted</label><input id="lrc-books" maxlength="100"></div>
          </div>
          <div class="form-group" style="margin-bottom:0"><label for="lrc-desc">What It's For</label><input id="lrc-desc" maxlength="500"></div>
        </div>
        <div class="modal-footer"><button class="btn btn-secondary" onclick="App.closeModal()">Cancel</button><button class="btn btn-primary" id="lrc-save" onclick="App._ldgSaveReceipt()">Save</button></div>
      </div>`);
  },

  async _ldgSaveReceipt() {
    const v = id => document.getElementById(id).value.trim(), btn = document.getElementById('lrc-save');
    btn.disabled = true;
    try {
      const r = await this.api('POST', '/lodgments/receipts', { category: v('lrc-cat'), branch_id: v('lrc-branch'), received_from: v('lrc-from'), received_date: v('lrc-date'), method: v('lrc-method'), currency: v('lrc-cur'), amount: v('lrc-amount'), reference: v('lrc-ref'), books_reference: v('lrc-books'), description: v('lrc-desc') });
      this.closeModal();
      this.alert(`${r.receipt_number} recorded — it's ready to lodge`);
      this._ldgRefresh();
    } catch (e) { btn.disabled = false; this.alert(e.message, 'error'); }
  },

  async _ldgVoidReceipt(id, number) {
    const reason = prompt(`Void ${number}?\n\nReason:`, '');
    if (reason === null) return;
    try { await this.api('POST', `/lodgments/receipts/${id}/void`, { reason }); this._ldgRefresh(); } catch (e) { this.alert(e.message, 'error'); }
  },

  // ─── Lodgment Report (GET /reports/lodgments) ─────────────────────────────
  async showLodgmentReport() {
    let s;
    try { s = this._ldgSetup = await this.api('GET', '/lodgments/setup'); } catch (e) { this.alert(e.message, 'error'); return; }
    const sel = (id, list, all, w = 160) => `<select id="${id}" style="width:${w}px">${this._ldgOpts(list, '', all)}</select>`;
    this._showReportModal('Lodgment Report', `
      <select id="ldr-by" style="width:150px" aria-label="Dates are"><option value="collection">Collected</option><option value="lodgment">Lodged</option></select>
      ${this._reportDateRangeFilters('ldr-start', 'ldr-end')}
      ${sel('ldr-branch', s.branches.map(b => [b.id, b.name]), 'All branches')}
      ${sel('ldr-bank', s.banks.map(b => [b.id, `${b.name} (${b.currency})`]), 'All bank accounts', 190)}
      ${sel('ldr-currency', s.currencies.map(c => [c, c]), 'All currencies', 140)}
      ${sel('ldr-method', Object.entries(s.methods), 'All payment methods', 170)}
      ${sel('ldr-source', Object.entries(s.sources), 'All sources', 190)}
      ${sel('ldr-status', ['available', 'draft', 'lodged', 'verified'].map(k => [k, this._ldgStatus[k][0]]), 'Any status', 180)}`, 'loadLodgmentReport');
    const c = document.getElementById('rpt-modal-content');
    if (c) { c.dataset.reportLandscape = '1'; c.closest('.modal').style.maxWidth = '1400px'; c.closest('.modal').style.width = '97vw'; }
  },

  async loadLodgmentReport() {
    const val = id => document.getElementById(id)?.value || '', content = document.getElementById('rpt-modal-content');
    if (!content) return;
    const q = new URLSearchParams();
    for (const [k, id] of [['date_by', 'by'], ['start', 'start'], ['end', 'end'], ['branch_id', 'branch'], ['bank_account_id', 'bank'], ['currency', 'currency'], ['method', 'method'], ['source', 'source'], ['status', 'status']]) if (val(`ldr-${id}`)) q.set(k, val(`ldr-${id}`));
    content.innerHTML = '<div class="empty-state"><p>Loading...</p></div>';
    let d;
    try { d = await this.api('GET', `/reports/lodgments?${q}`); }
    catch (e) { content.innerHTML = `<div class="empty-state"><p>${this.escapeAttr(e.message)}</p></div>`; return; }
    const esc = v => this.escapeAttr(v ?? ''), r = 'style="text-align:right"', dash = v => v ? esc(v) : '—';
    const stat = (cls, label, value, sub) => `<div class="stat-card ${cls}" style="min-width:0;padding:14px"><div class="stat-label">${label}</div><div class="stat-value" style="font-size:18px;overflow-wrap:anywhere">${value}</div><div class="stat-sub">${sub}</div></div>`;
    const card = (title, inner, note) => `<div class="card" style="margin-bottom:16px"><div class="card-header"><span class="card-title">${title}</span>${note ? `<span style="font-size:11px;color:var(--text-muted)">${note}</span>` : ''}</div><div class="table-wrap">${inner}</div></div>`;
    const base = this._ldgSetup?.base, multi = d.summary.length > 1;
    const sum = k => d.rows.reduce((t, x) => t + Math.round((x[k] || 0) * 100), 0) / 100;
    content.innerHTML = `
      <style>.ldr-table th,.ldr-table td{white-space:nowrap;font-size:12px;padding:7px 8px;font-variant-numeric:tabular-nums}</style>
      ${d.summary.map(s => { const m = n => this._ldgAmt(n, s.currency); return `${multi ? `<h3 style="font-size:14px;margin:4px 0 8px">${esc(s.currency)}</h3>` : ''}
        <div class="stats-grid" style="grid-template-columns:repeat(auto-fit,minmax(165px,1fr));margin-bottom:18px">
          ${stat('blue', 'Total Collections', m(s.collections), 'net of refunds from the office till')}
          ${stat('orange', 'Available to Lodge', m(s.available), 'not on any lodgment')}
          ${stat('green', 'Total Lodged', m(s.lodged), s.charges ? `after ${m(s.charges)} bank charges` : `${m(s.verified)} of it verified`)}
          ${stat('orange', 'Outstanding Lodgments', m(s.outstanding), s.draft ? `includes ${m(s.draft)} on drafts` : 'still to reach the bank')}
          ${stat('purple', 'Outstanding Card Settlements', m(s.outstanding_cards), 'part of outstanding')}
          ${stat('red', 'Discrepancies', m(s.over - s.short), `${m(s.short)} short · ${m(s.over)} over`)}
          ${stat('purple', 'Unverified Lodgments', m(s.unverified), 'not yet checked to a statement')}
        </div>`; }).join('')}
      ${d.awaiting.length ? card('Awaiting Count', `<table class="ldr-table"><thead><tr><th>Date</th><th>Branch</th><th>Drawer</th><th>Cashier</th><th>Status</th><th ${r}>Recorded Takings (${esc(base)})</th></tr></thead><tbody>${d.awaiting.map(a => `<tr><td>${this.fmtDate(a.collection_date)}</td><td>${dash(a.branch_name)}</td><td>${esc(a.drawer_name || 'Drawer')} #${a.id}</td><td>${esc(a.cashier)}</td><td>${a.status === 'open' ? 'Still open' : 'Closed, not counted'}</td><td ${r}>${this._ldgAmt(a.recorded)}</td></tr>`).join('')}</tbody></table>`, 'not in the totals above until the drawer is reconciled') : ''}
      ${d.rows.length ? card('Collections', `<table class="ldr-table" id="ldr-rows"><thead><tr><th>Collected</th><th>Lodged On</th><th>Branch</th><th>Source</th><th>Drawer / Reference</th><th>Cashier</th><th>Received From</th><th>Method</th><th>Currency</th><th>Bank</th><th>Bank Account</th><th ${r}>Expected</th><th ${r}>Bank Charges</th><th ${r}>Lodged</th><th ${r}>Outstanding</th><th ${r}>Variance</th><th>Lodgment Ref.</th><th>Lodgment #</th><th>Prepared By</th><th>Verified By</th><th>Status</th><th>Remarks</th></tr></thead><tbody>
        ${d.rows.map(x => `<tr><td>${this.fmtDate(x.collection_date)}</td><td>${x.lodgment_date ? this.fmtDate(x.lodgment_date) : '—'}</td><td>${dash(x.branch_name)}</td><td>${esc(x.source_label)}</td>
          <td><a href="#" title="Show the payments behind it" onclick="App._ldgToggleDetail(this, '${esc(x.source_type)}', ${x.source_id}, '${esc(x.method)}');return false">${esc(x.source_ref)}</a></td><td>${dash(x.cashier)}</td><td>${dash(x.received_from)}</td><td>${esc(x.method_label)}</td><td>${esc(x.currency)}</td><td>${dash(x.bank_name)}</td><td>${x.bank_account_id ? this._ldgBank(x) : '—'}</td>
          <td ${r}>${this._ldgAmt(x.expected)}</td><td ${r}>${x.charges ? this._ldgAmt(x.charges) : '—'}</td><td ${r}>${x.lodgment_id && x.status !== 'draft' ? this._ldgAmt(x.actual) : '—'}</td><td ${r}>${x.outstanding ? this._ldgAmt(x.outstanding) : '—'}</td><td ${r}>${x.variance ? `<span class="color-danger">${this._ldgAmt(x.variance)}</span>` : '—'}</td>
          <td>${dash(x.reference)}</td><td>${x.lodgment_id && (this.can('lodgments') || this.can('lodgments_verify')) ? `<a href="#" onclick="App.viewLodgment(${x.lodgment_id});return false">${esc(x.lodgment_number)}</a>` : dash(x.lodgment_number)}</td><td>${dash(x.prepared_by)}</td><td>${dash(x.verified_by)}</td><td>${x.part ? '<span class="badge-pill badge-warning">Rest not lodged</span>' : this._ldgBadge(x.status)}</td><td style="white-space:normal;min-width:160px">${dash([x.remarks, x.note].filter(Boolean).join(' · '))}</td></tr>`).join('')}
        </tbody>${multi ? '' : `<tfoot><tr class="fw-600"><td colspan="11">Total</td><td ${r}>${this._ldgAmt(sum('expected'))}</td><td ${r}>${this._ldgAmt(sum('charges'))}</td><td ${r}>${this._ldgAmt(sum('actual'))}</td><td ${r}>${this._ldgAmt(sum('outstanding'))}</td><td ${r}>${this._ldgAmt(sum('variance'))}</td><td colspan="6"></td></tr></tfoot>`}</table>`, "a lodgment's charges and variance are shared over the money on it, by size") : '<div class="empty-state"><p>Nothing collected matches.</p></div>'}
      ${d.lodgments.length ? card('Lodgments', `<table class="ldr-table"><thead><tr><th>Lodgment #</th><th>Date</th><th>Bank Account</th><th>Reference</th><th ${r}>Expected</th><th ${r}>Bank Charges</th><th ${r}>Lodged</th><th ${r}>Variance</th><th>Reason</th><th>Status</th><th>On Statement</th></tr></thead><tbody>
        ${d.lodgments.map(g => `<tr><td>${esc(g.lodgment_number)}</td><td>${this.fmtDate(g.lodgment_date)}</td><td>${this._ldgBank(g)}</td><td>${dash(g.reference)}</td><td ${r}>${this._ldgAmt(g.expected_amount, g.currency)}</td><td ${r}>${this._ldgAmt(g.bank_charges)}</td><td ${r}>${g.status === 'draft' ? '—' : this._ldgAmt(g.actual_amount)}</td><td ${r}>${g.status !== 'draft' && g.variance ? `<span class="color-danger">${this._ldgAmt(g.variance)}</span>` : '—'}</td><td style="white-space:normal">${dash(g.variance_reason)}</td><td>${this._ldgBadge(g.status)}</td><td>${g.statement_date ? this.fmtDate(g.statement_date) : '—'}</td></tr>`).join('')}</tbody></table>`, 'whole lodgments, even when only part of their money matches the filters') : ''}`;
  },
});
