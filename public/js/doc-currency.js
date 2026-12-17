// Quotes, sales and rentals in a foreign currency (USD): the document's
// currency and rate, rounding that matches lib/docCurrency.js, amounts shown
// and typed in that currency. Everything is stored in the base currency.
Object.assign(App, {
  // Currency App.fmt shows while _inCurrencyOf runs; null = base currency.
  _docFx: null,

  // { currency, exchange_rate } of a quote/sale/rental row; null for base.
  _docFxOf(row) {
    const rate = Number(row?.exchange_rate);
    return row?.currency && rate > 0 ? { currency: row.currency, exchange_rate: rate } : null;
  },

  // Today's Settings rate for a currency code; null for the base currency.
  _currencyFx(code) {
    const c = code && (this.altCurrencies || []).find(x => x.code === code);
    const per = c ? this._altBasePerUnit(c) : 0;
    return per > 0 ? { currency: c.code, exchange_rate: Math.round(per * 10000) / 10000 } : null;
  },

  // Runs a synchronous render with App.fmt in the document's currency.
  _inCurrencyOf(doc, fn) {
    const before = this._docFx;
    this._docFx = this._docFxOf(doc);
    try { return fn(); } finally { this._docFx = before; }
  },

  _fmtIn(n, fx) {
    return `${fx.currency} ${this._n2(this._fxIn(n, fx))}`;
  },

  // One amount in a document's currency, e.g. a list row.
  _docMoney(n, doc) {
    const fx = this._docFxOf(doc);
    return fx ? this._fmtIn(n, fx) : this._inCurrencyOf(null, () => this.fmt(n));
  },

  // Base amount → the number shown or typed in the document's currency.
  _fxIn(n, fx) {
    return fx ? this._fxCents(n, fx) / 100 : Number(n) || 0;
  },

  // A typed amount → the base amount stored.
  _fxOut(v, fx) {
    const n = parseFloat(v) || 0;
    return fx ? parseFloat((n * fx.exchange_rate).toFixed(6)) : n;
  },

  // Rounding, the same as lib/docCurrency.js: the till's total has to be the
  // server's to the cent.
  _fxCents(n, fx) {
    return Math.round((Number(n) || 0) / fx.exchange_rate * 100 * (1 + Number.EPSILON));
  },

  _fxAmount(n, fx) {
    return parseFloat((fx ? this._fxCents(n, fx) / 100 * fx.exchange_rate : Number(n) || 0).toFixed(2));
  },

  _fxUnitPrice(n, fx) {
    return fx ? parseFloat((this._fxCents(n, fx) / 100 * fx.exchange_rate).toFixed(6)) : Number(n) || 0;
  },

  _fxDiscount(n, fx) {
    const v = Number(n) || 0;
    return parseFloat((fx ? Math.floor(v / fx.exchange_rate * 100 + 0.6 / fx.exchange_rate) / 100 * fx.exchange_rate : v).toFixed(2));
  },

  // Settings' alternate currencies that have a rate.
  _foreignCurrencies() {
    return (this.altCurrencies || []).filter(c => c.code !== this._baseCurrency() && this._altBasePerUnit(c) > 0);
  },

  _currencyOptions(selected) {
    const base = this._baseCurrency();
    const codes = this._foreignCurrencies().map(c => c.code);
    if (selected && !codes.includes(selected)) codes.push(selected);
    return `<option value="">${this.escapeAttr(base)}</option>${codes.map(c => `<option value="${this.escapeAttr(c)}" ${c === selected ? 'selected' : ''}>${this.escapeAttr(c)}</option>`).join('')}`;
  },

  _hasAltCurrency() {
    return this._foreignCurrencies().length > 0;
  },

  _rateText(fx) {
    if (!fx) return '';
    const base = this._baseCurrency();
    return `1 ${fx.currency} = ${base === 'JMD' ? 'J$' : `${base} `}${this._n2(fx.exchange_rate)}`;
  },

  // ─── Quote form ───
  // _quoteFx is the currency the form's money inputs are typed in.
  _fxCost(n, fx) { return fx ? Math.round(n / fx.exchange_rate * 10000) / 10000 : n; },
  _qIn(v) { return v == null || v === '' ? '' : this._quoteFx ? this._fxIn(v, this._quoteFx) : v; },
  _qCostIn(v) { return v == null || v === '' ? '' : this._fxCost(v, this._quoteFx); },
  _qFmt(n) { return this._docMoney(n, this._quoteFx); },

  // An input's base amount. One converted by a currency switch and not touched
  // since gives back exactly what it was converted from.
  _qOut(input) {
    if (!input) return 0;
    if (input.dataset.fxShown != null && input.dataset.fxShown === input.value) return parseFloat(input.dataset.fxBase) || 0;
    return this._fxOut(input.value, this._quoteFx);
  },

  _quoteRateNote() {
    return this._quoteFx ? `${this._rateText(this._quoteFx)}, kept until the quote expires` : '';
  },

  _setQuoteCurrency(code) {
    const next = code && code === this._quoteOwnFx?.currency ? this._quoteOwnFx : this._currencyFx(code);
    const inputs = [...document.querySelectorAll('#qt-items input[id^="qti-price-"], #qt-items input[id^="qti-cost-"], #qt-items input[id^="qti-disc-"], #qt-disc, #qt-delivery-cost, #qt-pickup-cost, #qt-operator-fee')]
      .filter(el => el.value !== '' && document.getElementById(el.id.replace('qti-disc-', 'qti-disc-type-'))?.value !== 'percent');
    const bases = inputs.map(el => this._qOut(el));
    this._quoteFx = next;
    inputs.forEach((el, i) => {
      el.value = el.id.startsWith('qti-cost-') ? this._qCostIn(bases[i]) : this._qIn(bases[i]);
      el.dataset.fxBase = bases[i];
      el.dataset.fxShown = el.value;
    });
    const sel = document.getElementById('qt-currency');
    if (sel) sel.value = next?.currency || '';
    const note = document.getElementById('qt-rate-note');
    if (note) note.textContent = this._quoteRateNote();
    this.calcQuoteTotal();
  },

  // "Amounts are in USD" line under a document, with the base total.
  _docCurrencyNote(doc, total) {
    const fx = this._docFxOf(doc);
    if (!fx) return '';
    const base = this._inCurrencyOf(null, () => this.fmt(total));
    return `<div class="doc-currency-note" style="font-size:11px;margin-top:6px">Amounts are in ${this.escapeAttr(fx.currency)}. ${this._rateText(fx)}. Total: ${base}</div>`;
  },

  // A base amount with the document's own figure after it: J$1,550.00 (USD 10.00).
  _baseAndDoc(n, doc) {
    const fx = this._docFxOf(doc);
    return `${this._docMoney(n, null)}${fx ? ` (${this._fmtIn(n, fx)})` : ''}`;
  },

  // ─── Amount Tendered on rental and project charge payments ───
  // _payFx is what's being paid's currency; the customer may still hand over
  // the base currency.
  _payCurrencyHtml(onchange) {
    const fx = this._payFx;
    return fx ? `<select id="pay-currency" onchange="${onchange}" style="width:auto;margin-left:6px"><option value="${this.escapeAttr(fx.currency)}">${this.escapeAttr(fx.currency)}</option><option value="">${this.escapeAttr(this._baseCurrency())}</option></select>` : '';
  },

  _payTenderFx() {
    return this._payFx && document.getElementById('pay-currency')?.value !== '' ? this._payFx : null;
  },

  // The typed amount in base; within half a foreign cent of the total is the total.
  _payTendered(value, total) {
    const fx = this._payTenderFx();
    const base = parseFloat(this._fxOut(value, fx).toFixed(2));
    return fx && Math.abs(base - total) <= fx.exchange_rate * 0.005 + 0.005 ? total : base;
  },

  _payTotalText(total) {
    return this._fxIn(total, this._payTenderFx()).toFixed(2);
  },

  // Synchronous screens that are handed the document, so every caller shows
  // it in its own currency. Called once from boot.js.
  _wrapDocCurrency() {
    const wrap = (names, docOf) => {
      for (const name of names) {
        const original = this[name];
        if (typeof original !== 'function') throw new Error(`doc-currency: App.${name} is missing`);
        this[name] = function (...args) { return this._inCurrencyOf(docOf.call(this, args), () => original.apply(this, args)); };
      }
    };
    wrap(['showReceipt', 'showReturnReceipt', 'showCancellationReceipt', 'renderRentalDepositRow', '_spChargesRecallCardHtml', '_spRentalDetailsHtml'], args => args[0]);
    wrap(['_retCalcTotal'], function () { return this._retTx; });
    wrap(['printReturnReceiptLetter'], function () { return this._returnReceipt; });
    wrap(['_changePickupPreview'], function () { return this._pickupFx; });
    wrap(['_updateRentalTenderChange', '_updateRentalBalanceTenderChange'], function () { return this._payTenderFx(); });
    wrap(['_recalcRentalCheckoutEstimate'], function () { return this._currencyFx(document.getElementById('rc-currency')?.value); });
    wrap(['renderCart', 'showTicketDiscountModal', 'showPOSPaymentModal'], function () { return this._ticketCurrency; });
  },
});
