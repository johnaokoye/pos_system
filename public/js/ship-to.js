// Ship-to address: quotes and tickets with a Delivery line must say where it's going (lib/shipTo.js).
Object.assign(App, {
  _customerAddressText(c) {
    if (!c) return '';
    const cityLine = [c.city, [c.state, c.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    return [c.address, cityLine].map(v => String(v || '').trim()).filter(Boolean).join('\n');
  },

  // The choice: the customer's address, or a different one typed in. Nothing
  // is picked until someone picks it. `value` = the address chosen before.
  _shipToFieldsHtml(id, customer, value) {
    const own = this._customerAddressText(customer);
    const same = !!value && value === own;
    const note = own ? this.escapeAttr(own.replace(/\n/g, ', ')) : customer ? 'No address on file for this customer' : 'No customer selected';
    return `<div id="${id}" data-own="${this.escapeAttr(own)}" style="border:1px solid var(--border);border-radius:6px;padding:10px 12px">
      <div style="font-size:11px;font-weight:700;text-transform:uppercase;color:var(--text-muted);margin-bottom:6px">Ship To *</div>
      <label style="display:flex;gap:8px;align-items:flex-start;font-weight:400;text-transform:none;font-size:13px;margin-bottom:6px;cursor:pointer${own ? '' : ';opacity:.6'}">
        <input type="radio" name="${id}-mode" value="same" style="width:auto;margin-top:2px" ${same ? 'checked' : ''} ${own ? '' : 'disabled'} onchange="App._shipToModeChanged('${id}')">
        <span>Same as customer's address<span style="display:block;font-size:12px;color:var(--text-muted)">${note}</span></span></label>
      <label style="display:flex;gap:8px;align-items:center;font-weight:400;text-transform:none;font-size:13px;margin:0;cursor:pointer">
        <input type="radio" name="${id}-mode" value="other" style="width:auto" ${value && !same ? 'checked' : ''} onchange="App._shipToModeChanged('${id}')"> A different address</label>
      <textarea id="${id}-text" rows="3" maxlength="500" placeholder="Where it's going — name or site, street, town, parish" style="margin-top:6px;width:100%;display:${value && !same ? 'block' : 'none'}">${value && !same ? this.escapeAttr(value) : ''}</textarea>
    </div>`;
  },

  _shipToModeChanged(id) {
    const other = document.querySelector(`input[name="${id}-mode"]:checked`)?.value === 'other';
    const box = document.getElementById(`${id}-text`);
    box.style.display = other ? 'block' : 'none';
    if (other) box.focus();
  },

  // The address chosen, or '' when nothing is.
  _readShipTo(id) {
    const mode = document.querySelector(`input[name="${id}-mode"]:checked`)?.value;
    if (mode === 'same') return document.getElementById(id).dataset.own;
    return mode === 'other' ? document.getElementById(`${id}-text`).value.trim() : '';
  },

  _shipToMissing(id) {
    this.alert("Choose the ship-to address — the customer's address or a different one", 'error');
    const el = document.getElementById(`${id}-text`);
    if (el && el.style.display !== 'none') el.focus();
    else document.getElementById(id)?.scrollIntoView({ block: 'center' });
  },

  // ─── POS ticket ───────────────────────────────────────────────────────
  // _ticketShipTo = { text, customerId }: chosen for that customer, so
  // changing to another customer asks again.
  _setTicketShipTo(text, customerId = this.cartCustomer?.id) {
    this._ticketShipTo = text ? { text, customerId: customerId || null } : null;
  },

  _ticketShipToText() {
    const s = this._ticketShipTo;
    if (!s || !this.cart.some(i => i.is_delivery)) return '';
    return s.customerId && s.customerId !== this.cartCustomer?.id ? '' : s.text;
  },

  _renderShipToNote() {
    const text = this._ticketShipToText();
    document.querySelectorAll('.pos-ship-to').forEach(el => {
      el.textContent = text ? `Ship to: ${text.replace(/\n/g, ', ')}` : 'Ship-to address needed';
      el.style.color = text ? 'var(--text-muted)' : 'var(--danger)';
    });
  },

  // Before payment: a ticket with a Delivery line and no address (the customer
  // changed, or an older hold or quote) asks for it. Resolves false if cancelled.
  _ensureTicketShipTo() {
    if (!this.cart.some(i => i.is_delivery) || this._ticketShipToText()) return Promise.resolve(true);
    return new Promise(resolve => {
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      overlay.innerHTML = `
        <div class="modal" style="max-width:460px">
          <div class="modal-header"><span class="modal-title">Where is the delivery going?</span><button class="modal-close" id="psa-back">✕</button></div>
          <div class="modal-body">${this._shipToFieldsHtml('psa-ship', this.cartCustomer, '')}</div>
          <div class="modal-footer"><button class="btn btn-secondary" id="psa-cancel">Cancel</button><button class="btn btn-primary" id="psa-use">Continue</button></div>
        </div>`;
      document.body.appendChild(overlay);
      const finish = ok => { overlay.remove(); resolve(ok); };
      for (const b of ['#psa-back', '#psa-cancel']) overlay.querySelector(b).addEventListener('click', () => finish(false));
      overlay.querySelector('#psa-use').addEventListener('click', () => {
        const text = this._readShipTo('psa-ship');
        if (!text) return this._shipToMissing('psa-ship');
        this._setTicketShipTo(text);
        this._renderShipToNote();
        finish(true);
      });
    });
  },

  // ─── Quote form ───────────────────────────────────────────────────────
  // Shown while the quote has a Delivery line; redrawn for another customer:
  // "same as customer" follows them, an address typed in is kept.
  _quoteCustomer() {
    const id = document.getElementById('qt-cust')?.value;
    return id ? (this._custPickerLists?.['qt-cust']?.customers || []).find(c => String(c.id) === String(id)) : null;
  },

  _drawQuoteShipTo(value = null) {
    const box = document.getElementById('qt-ship-to-box');
    if (!box) return;
    if (value == null) {
      const mode = document.querySelector('input[name="qt-ship-mode"]:checked')?.value;
      value = mode === 'same' ? this._customerAddressText(this._quoteCustomer()) : mode === 'other' ? this._readShipTo('qt-ship') : '';
    }
    box.innerHTML = this._shipToFieldsHtml('qt-ship', this._quoteCustomer(), value);
    this._toggleQuoteShipTo();
  },

  _quoteHasDelivery() {
    return !!document.querySelector('#qt-items > [data-delivery="1"]');
  },

  _toggleQuoteShipTo() {
    const box = document.getElementById('qt-ship-to-box');
    if (box) box.style.display = this._quoteHasDelivery() ? 'block' : 'none';
  },

  // Rentals: "same as customer's address" next to a Delivery Address box.
  async _fillCustomerAddress(customerInputId, textareaId) {
    const id = document.getElementById(customerInputId)?.value;
    if (!id) { this.alert('Select the customer first', 'warning'); return; }
    let c;
    try { c = await this.api('GET', `/customers/${id}`); } catch (e) { this.alert(e.message, 'error'); return; }
    const text = this._customerAddressText(c);
    if (!text) { this.alert('This customer has no address on file', 'warning'); return; }
    const box = document.getElementById(textareaId);
    if (box) box.value = text;
  },

  // ─── Documents ────────────────────────────────────────────────────────
  // A sale's or quote's ship-to, else a rental's delivery address (lib/shipTo.js shipToOf).
  _shipToOf(x) {
    return x.ship_to || x.rental_ship_to || (x.delivery_required && x.delivery_address) || '';
  },
});
