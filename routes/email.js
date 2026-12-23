const express = require('express');
const router = express.Router();
// Dates on emails/PDFs are on the store clock (lib/storeTime.js); make sure
// the Store Time Zone setting is fresh before any document is built.
router.use((req, res, next) => { refreshStoreTz().then(() => next(), () => next()); });
const nodemailer = require('nodemailer');
const { db } = require('../database');
const { requireAuth, requirePermission, requireAnyPermission, can, drawerScope } = require('../lib/permissions');
const { customerArDetail, customerStatement } = require('../lib/arDetail');
const { layawayForTransaction } = require('../lib/layawayReceipt');
const { inlineProtectedImages } = require('../lib/protectedUploads');
const { orderLineUnit } = require('../lib/units');
const { rentalQuoteSummary, attachRentalRates, attachRateBasis, rentalWindow, rateBasisLabel } = require('../lib/rentals');
const { attachProjectDeposit } = require('../lib/projectDeposits');
const docCurrency = require('../lib/docCurrency');
const { shipToOf } = require('../lib/shipTo');
const { lineExtended, rentPeriodLabel, lineDiscountLabel, quoteDocTotals } = require('../lib/quoteLines');
const { renderDocumentPdf } = require('../lib/documentPdf');
const { loadDrawerSession } = require('../lib/drawerReport');
const { paymentReceipt } = require('../lib/customerPayments');
const { fmtDate, fmtDateTime, refreshStoreTz } = require('../lib/storeTime');

// Brand palette for every email sent out (receipts, quotes, invoices,
// statements, notices): green header with a yellow accent stripe, black
// text. Red is kept only for warning figures (voided amounts, balances
// owed, damage, deadlines) where it signals a problem.
const BRAND = { green: '#007e37', yellow: '#ffd800', black: '#000000' };
const BRAND_HEADER_STYLE = `background:${BRAND.green};border-bottom:5px solid ${BRAND.yellow};padding:24px;text-align:center`;

async function getSettings() {
  const { rows } = await db.execute({ sql: 'SELECT * FROM settings', args: [] });
  const s = {};
  rows.forEach(r => { s[r.key] = r.value; });
  baseCurrencySymbol = s.currency === 'JMD' ? 'J$' : s.currency ? `${s.currency} ` : '$';
  return s;
}

function createTransporter(s) {
  if (!s.email_smtp_host) throw new Error('Email SMTP not configured. Please set up email in Settings.');
  return nodemailer.createTransport({
    host: s.email_smtp_host,
    port: parseInt(s.email_smtp_port || 587),
    secure: s.email_smtp_secure === 'true',
    auth: s.email_smtp_user ? { user: s.email_smtp_user, pass: s.email_smtp_pass || '' } : undefined,
  });
}

// $1,234.50 — every amount on an emailed/printed/PDF document goes through here.
function num2(n) {
  return (parseFloat(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmt(n) {
  if (docFxNow) return docCurrency.format(n, docFxNow);
  return fmtBase(n);
}
function fmtBase(n) {
  const v = parseFloat(n) || 0;
  return (v < 0 ? '-$' : '$') + num2(Math.abs(v));
}

// A quote, invoice or rental made out in another currency (lib/docCurrency.js):
// while its document is being built, fmt() shows every amount in that currency.
// Wraps a synchronous builder whose first argument is the document's row.
let docFxNow = null;
let baseCurrencySymbol = '$';
function inDocCurrency(build) {
  return function (doc, ...rest) {
    const before = docFxNow;
    docFxNow = docCurrency.docFx(doc);
    try { return build(doc, ...rest); } finally { docFxNow = before; }
  };
}
// "Amounts are in USD. 1 USD = J$155.00. Total: J$1,234.50", '' in base.
function currencyNote(total) {
  if (!docFxNow) return '';
  const base = n => `${baseCurrencySymbol}${num2(n)}`;
  return `Amounts are in ${docFxNow.currency}. 1 ${docFxNow.currency} = ${base(docFxNow.exchange_rate)}.${total != null ? ` Total: ${base(total)}` : ''}`;
}
const currencyNoteHtml = total => docFxNow ? `<div class="doc-currency-note" style="margin-top:10px;font-size:12px;color:#666;text-align:right">${currencyNote(total)}</div>` : '';

// Statement is the only document built here that's also used for actual
// printing (routes/email.js's statement-preview endpoint, opened directly in
// a browser tab), so it needs an absolute logo URL either way — a relative
// /uploads/... path won't resolve in an email client, and origin isn't
// reliably known once the HTML leaves this request. `origin` is derived by
// each caller from its own req (`${req.protocol}://${req.get('host')}`).
// Settings → Receipt Footer Message for an HTML document: escaped, with
// its line breaks kept (opening hours, contact details, refund policy on
// their own lines) — plain newlines would otherwise run together. The PDF
// models pass the raw text, which keeps its breaks on its own.
function footerHtml(s) {
  return String(s.receipt_footer || 'Thank you for your business!')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\r?\n/g, '<br>');
}

// A "C" (comment) line on a quote or sale — free text with no price, shown
// in italics across the item columns, its line breaks kept.
function commentRowHtml(text, colspan) {
  const safe = String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, '<br>');
  return `
    <tr><td colspan="${colspan}" style="padding:6px 8px;border-bottom:1px solid #f0f0f0;font-style:italic;color:#555">${safe}</td></tr>`;
}

// A serial-number (SN) line: a plain "Serial: X" note under the item it
// belongs to, rather than a $0.00 item.
function serialRowHtml(serial, colspan) {
  const safe = String(serial || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `
    <tr><td colspan="${colspan}" style="padding:2px 8px 6px 18px;border-bottom:1px solid #f0f0f0;font-size:12px;color:#555">Serial: ${safe}</td></tr>`;
}

// The PDF version: the text in the item column, the other cells blank.
function commentRowPdf(text, columnCount, mainCol = 0) {
  const cells = Array(columnCount).fill('');
  cells[mainCol] = String(text || '');
  return { cells };
}

function logoImgTag(s, origin, maxHeight = 40) {
  if (!s.company_logo_url) return '';
  const src = /^https?:\/\//.test(s.company_logo_url) ? s.company_logo_url : `${origin}${s.company_logo_url}`;
  const alt = (s.store_name || 'Logo').replace(/"/g, '&quot;');
  return `<img src="${src}" alt="${alt}" style="display:block;max-height:${maxHeight}px;max-width:200px;object-fit:contain;margin-bottom:8px">`;
}

// A retail sale goes out as a Retail Tax Invoice (email subject, body and
// PDF attachment) — same rule as App._txDocTitle() in public/js/pos.js for
// the letter-size printed copy.
function receiptDocTitle(tx) {
  // A rental's checkout sale is the Rental Agreement (unless it's a Special
  // Project's own invoice), the sale settling its return the Rental Settlement.
  if (tx.rental_role === 'settlement') return 'Rental Settlement';
  if (tx.rental_role === 'checkout' && !tx.rental_quotation_id) return 'Rental Agreement';
  return 'Retail Tax Invoice';
}

// The invoice's "Bill To" lines after the (bold) customer name — account
// code, then address. Mirrors App._billToLines() in public/js/documents.js.
function billToLines(tx) {
  const cityLine = [tx.customer_city, [tx.customer_state, tx.customer_zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return [tx.customer_number ? `Account #: ${tx.customer_number}` : '', tx.customer_address, cityLine].filter(Boolean);
}

function esc(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Customer P.O. # — the sale's own, else a credit rental's.
function txPoNumber(tx) {
  return tx.po_number || tx.rental_po_number || '';
}

// Customer columns every invoice's Bill To box reads (alias c = customers).
const BILL_TO_COLS = `c.customer_number, c.address as customer_address, c.city as customer_city, c.state as customer_state, c.zip as customer_zip`;

// Retail sales carry Customer / Manager signature lines; a rental's copies
// have their own signatures.
function wantsInvoiceSignatures(tx) {
  return receiptDocTitle(tx) === 'Retail Tax Invoice';
}

// Blank signature lines on an invoice: the customer's and the manager's,
// unless they already signed digitally.
function blankSignatureLabels(customerSigned = false, managerSigned = false) {
  return [customerSigned ? null : 'Customer Signature', managerSigned ? null : 'Manager Signature'].filter(Boolean);
}

// "Bill To" box (email layout): bold name, account #, address, then any
// extra lines (e.g. a work order's phone and email).
function billToBoxHtml(x, extra = []) {
  return `<div style="font-size:11px;font-weight:700;color:#666;text-transform:uppercase;margin-bottom:4px">Bill To</div>
            <div style="font-weight:700;font-size:14px;color:${BRAND.black}">${esc(x.customer_name || 'Cash Customer')}</div>
            ${[...billToLines(x), ...extra.filter(Boolean)].map(l => `<div>${esc(l)}</div>`).join('')}`;
}

// P.O. # value, or a blank line to write one in.
function poValueHtml(po) {
  return po ? esc(po) : '<span style="display:inline-block;width:90px;border-bottom:1px solid #999">&nbsp;</span>';
}

// "Ship To" of a document with a delivery (lib/shipTo.js), under its Bill To.
function shipToHtml(x, style = 'border-top:1px solid #e8e8e8;margin-top:8px;padding-top:8px') {
  const to = shipToOf(x);
  return to ? `<div class="ship-to" style="${style}">
            <div style="font-size:11px;font-weight:700;color:#666;text-transform:uppercase;margin-bottom:4px">Ship To</div>
            ${to.split('\n').map(l => `<div>${esc(l)}</div>`).join('')}</div>` : '';
}
const shipToParty = x => shipToOf(x) ? { label: 'Ship To', lines: shipToOf(x).split('\n') } : null;

// Bill To box on the left, the document's reference lines ([label, html])
// on the right.
function billToRowHtml(x, refs, extra = []) {
  return `<table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444;margin-bottom:12px">
        <tr>
          <td valign="top" width="55%" style="border:1px solid #e8e8e8;border-radius:6px;padding:8px 10px">
            ${billToBoxHtml(x, extra)}
            ${shipToHtml(x)}
          </td>
          <td valign="top" style="padding:2px 0 2px 12px;text-align:right">
            ${refs.filter(([, v]) => v != null && v !== '').map(([l, v]) => `<div><strong>${l}:</strong> ${v}</div>`).join('')}
          </td>
        </tr>
      </table>`;
}

function signatureLinesHtml(labels) {
  if (!labels.length) return '';
  return `<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:48px;font-size:11px;color:#555">
        <tr>
          ${labels.map((l, i) => `${i ? '<td width="8%"></td>' : ''}<td style="border-top:1px solid #333;padding-top:6px;text-align:center">${l}</td>`).join('')}
        </tr>
      </table>`;
}

// A sale's line discounts summed: receipts show them above Subtotal, which is
// already net of them (frontend twin App._lineDiscountTotal).
function lineDiscountTotal(tx) {
  return Math.round((tx?.items || []).reduce((sum, i) => sum + (i.is_comment ? 0 : parseFloat(i.discount_amount) || 0), 0) * 100) / 100;
}

// The items on layaway behind a layaway deposit/payment/refund receipt
// (tx.layaway from lib/layawayReceipt.js), with where the plan stands.
function layawaySummaryRows(l) {
  if (l.kind === 'reopen_refund') return [
    ['Layaway Total', fmt(l.total)],
    ['Payment Refunded', fmt(l.refund_amount)],
    ['Paid to Date', fmt(l.paid_to_date)],
    ['Balance Remaining', fmt(l.balance)],
  ];
  return [
    ['Layaway Total', fmt(l.total)],
    l.kind === 'refund' ? null : ['Paid to Date', fmt(l.paid_to_date)],
    l.kind === 'refund' ? ['Refunded', fmt(l.refunded_amount)] : ['Balance Remaining', fmt(l.balance)],
    l.kind === 'refund' && parseFloat(l.forfeited_amount) > 0 ? ['Forfeited (cancellation fee)', fmt(l.forfeited_amount)] : null,
  ].filter(Boolean);
}
function layawayItemsHtml(tx) {
  const l = tx.layaway;
  if (!l) return '';
  const note = l.kind === 'reopen_refund' ? 'Payment refunded — layaway reopened. Items are still held until it is paid in full.' : l.kind === 'refund' ? 'Layaway cancelled — items returned to stock.' : l.completed ? 'Paid in full — ready for pickup.' : 'Items are held for you until the layaway is paid in full.';
  return `
      <div style="margin-top:16px;font-size:13px;font-weight:700;color:${BRAND.black}">Items on Layaway ${l.plan_number}</div>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px;margin-top:6px">
        <thead><tr style="background:#f9fafb"><th style="padding:8px;text-align:left;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Item</th><th style="padding:8px;text-align:right;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Amount</th></tr></thead>
        <tbody>${l.items.map(i => `<tr><td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${i.product_name}<br><span style="color:#888;font-size:11px">${i.sku || ''} × ${i.quantity} @ ${fmt(i.unit_price)}</span></td><td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right">${fmt(i.line_total)}</td></tr>`).join('')}</tbody>
      </table>
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444;margin-top:8px">
        ${layawaySummaryRows(l).map(([k, v]) => `<tr><td style="padding:2px 0">${k}</td><td style="text-align:right">${v}</td></tr>`).join('')}
      </table>
      <div style="font-size:12px;color:#666;margin-top:4px">${note}</div>`;
}

// The refundable deposit on a Special Project's invoice (lib/projectDeposits.js),
// shown on its own row under the sale; stored inside subtotal and total.
const projectDepositOf = tx => (tx.source_quote_id && Number(tx.rental_deposit) > 0 ? Number(tx.rental_deposit) : 0);

function buildReceiptHtml(tx, s) {
  const storeName = s.store_name || 'My Store';
  const storeAddr = tx.branch_address
    ? `${tx.branch_address}${tx.branch_city ? ', ' + tx.branch_city : ''}${tx.branch_state ? ' ' + tx.branch_state : ''}${tx.branch_zip ? ' ' + tx.branch_zip : ''}`
    : s.store_address || '';
  const storePhone = tx.branch_phone || s.store_phone || '';
  const footer = footerHtml(s);

  const rows = (tx.items || []).map(i => {
    if (i.is_comment) return commentRowHtml(i.product_name, 2);
    if (i.serial_number) return serialRowHtml(i.serial_number, 2);
    // Manual line-item discount (POS "%" button), shown between the unit
    // price and the line total — e.g. "× 2 @ $10.00 less 5% (-$1.00)".
    const gross = (parseFloat(i.unit_price) || 0) * (parseFloat(i.quantity) || 0);
    const pct = parseFloat(i.discount_percent) || (parseFloat(i.discount_amount) > 0 && gross > 0 ? parseFloat((i.discount_amount / gross * 100).toFixed(2)) : 0);
    // A "$" discount (discount_fixed) shows just the amount — "less $5.00".
    const disc = pct > 0 ? ` <span style="color:${BRAND.green}">less ${i.discount_fixed > 0 ? fmt(i.discount_amount) : `${pct}% (-${fmt(i.discount_amount)})`}</span>` : '';
    return `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${i.product_name}<br><span style="color:#888;font-size:11px">${i.sku || ''}${i.quantity > 1 || pct > 0 ? ` × ${i.quantity} @ ${fmt(i.unit_price)}` : ''}${disc}</span></td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right;font-weight:600">${fmt(i.total)}</td>
    </tr>`;
  }).join('');

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>${receiptDocTitle(tx)} ${tx.transaction_number}</title></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table width="480" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${storeName}</div>
      ${tx.branch_name ? `<div style="color:#ffffff;font-size:13px;margin-top:4px">${tx.branch_name}</div>` : ''}
      ${storeAddr ? `<div style="color:#ffffff;font-size:12px;margin-top:2px">${storeAddr}</div>` : ''}
      ${storePhone ? `<div style="color:#ffffff;font-size:12px">${storePhone}</div>` : ''}
    </td></tr>
    <tr><td style="padding:20px 24px">
      <div style="font-size:18px;font-weight:700;color:${BRAND.black};margin-bottom:12px">${receiptDocTitle(tx)}</div>
      ${billToRowHtml(tx, [['Invoice #', tx.transaction_number], ['Date', fmtDateTime(tx.created_at)], ['P.O. #', poValueHtml(txPoNumber(tx))], ['Quotation', tx.source_quote_number]])}
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444;margin-bottom:16px">
        ${tx.created_by_name ? `<tr><td colspan="2" style="padding:2px 0"><strong>Created By:</strong> ${tx.created_by_name}</td></tr>` : ''}
        ${tx.employee_name ? `<tr><td colspan="2" style="padding:2px 0"><strong>Cashier:</strong> ${tx.employee_name}</td></tr>` : ''}
        <tr><td colspan="2" style="padding:2px 0"><strong>Payment:</strong> ${(tx.payment_method || '').replace(/_/g, ' ').toUpperCase()}</td></tr>
      </table>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb"><th style="padding:8px;text-align:left;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Item</th><th style="padding:8px;text-align:right;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Amount</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444;margin-top:12px">
        ${(ld => ld > 0 ? `<tr><td style="padding:3px 0">Before Discounts</td><td style="text-align:right">${fmt(parseFloat(tx.subtotal) - projectDepositOf(tx) + ld)}</td></tr><tr><td style="padding:3px 0;color:${BRAND.green}">Line Discounts</td><td style="text-align:right;color:${BRAND.green}">-${fmt(ld)}</td></tr>` : '')(lineDiscountTotal(tx))}
        <tr><td style="padding:3px 0">Subtotal</td><td style="text-align:right">${fmt(tx.subtotal - projectDepositOf(tx))}</td></tr>
        ${parseFloat(tx.discount_amount) > 0 && tx.discount_pre_tax ? `<tr><td style="padding:3px 0;color:${BRAND.green}">Discount</td><td style="text-align:right;color:${BRAND.green}">-${fmt(tx.discount_amount)}</td></tr>` : ''}
        <tr><td style="padding:3px 0">Tax</td><td style="text-align:right">${fmt(tx.tax_amount)}</td></tr>
        ${parseFloat(tx.discount_amount) > 0 && !tx.discount_pre_tax ? `<tr><td style="padding:3px 0;color:${BRAND.green}">Discount</td><td style="text-align:right;color:${BRAND.green}">-${fmt(tx.discount_amount)}</td></tr>` : ''}
        ${projectDepositOf(tx) ? `<tr><td style="padding:3px 0">Refundable Deposit</td><td style="text-align:right">${fmt(projectDepositOf(tx))}</td></tr>` : ''}
        <tr><td colspan="2"><hr style="border:none;border-top:2px solid #111;margin:8px 0"></td></tr>
        <tr><td style="font-size:16px;font-weight:700;color:${BRAND.black}">TOTAL</td><td style="font-size:16px;font-weight:700;color:${BRAND.black};text-align:right">${fmt(tx.total)}</td></tr>
        ${parseFloat(tx.change_amount) > 0 ? `<tr><td style="padding:3px 0;color:${BRAND.green}">Change</td><td style="text-align:right;color:${BRAND.green}">${fmt(tx.change_amount)}</td></tr>` : ''}
      </table>
      ${currencyNoteHtml(tx.total)}
      ${layawayItemsHtml(tx)}
      ${wantsInvoiceSignatures(tx) ? signatureLinesHtml(blankSignatureLabels()) : ''}
      <div style="text-align:center;margin-top:20px;font-size:13px;color:#666;font-style:italic">${footer}</div>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

// Shared header block for the three "negative money event" receipts below —
// same store-branding shape as buildReceiptHtml, but a red/orange header
// instead of blue so it reads as distinct from a sales receipt at a glance.
function docHeader(storeName, branchLine, addrLine, phoneLine, docTitle, docNumber) {
  return `<tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${storeName}</div>
      ${branchLine ? `<div style="color:#ffffff;font-size:13px;margin-top:4px">${branchLine}</div>` : ''}
      ${addrLine ? `<div style="color:#ffffff;font-size:12px;margin-top:2px">${addrLine}</div>` : ''}
      ${phoneLine ? `<div style="color:#ffffff;font-size:12px">${phoneLine}</div>` : ''}
    </td></tr>
    <tr><td style="padding:20px 24px 0">
      <div style="font-size:18px;font-weight:700;color:${BRAND.black};margin-bottom:2px">${docTitle}</div>
      <div style="font-size:13px;color:#888;margin-bottom:14px">${docNumber}</div>
    </td></tr>`;
}

// A block, not a <tr>: every caller drops these straight into a padded
// <td>, where a bare <tr> is invalid and gets hoisted out of the card.
function docRow(label, value, color) {
  return `<div style="padding:2px 0;font-size:13px;color:${color||'#444'}"><strong>${label}:</strong> ${value}</div>`;
}

function buildVoidReceiptHtml(tx, s) {
  const storeName = s.store_name || 'My Store';
  const storeAddr = tx.branch_address
    ? `${tx.branch_address}${tx.branch_city ? ', ' + tx.branch_city : ''}${tx.branch_state ? ' ' + tx.branch_state : ''}${tx.branch_zip ? ' ' + tx.branch_zip : ''}`
    : s.store_address || '';
  const rows = (tx.items || []).filter(i => i.product_id).map(i => `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${i.product_name}<br><span style="color:#888;font-size:11px">${i.sku || ''}${i.quantity > 1 ? ` × ${i.quantity} @ ${fmt(i.unit_price)}` : ''}</span></td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right;font-weight:600">${fmt(i.total)}</td>
    </tr>`).join('');

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Void Receipt ${tx.transaction_number}</title></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table width="480" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    ${docHeader(storeName, tx.branch_name, storeAddr, tx.branch_phone || s.store_phone, 'Void Receipt', `Ref: ${tx.transaction_number}`)}
    <tr><td style="padding:0 24px 20px">
      ${docRow('Voided', fmtDateTime(tx.voided_at))}
      ${tx.customer_name ? docRow('Customer', tx.customer_name) : ''}
      ${docRow('Original Payment Method', (tx.payment_method || '').replace(/_/g, ' ').toUpperCase())}
      ${tx.voided_by_name ? docRow('Authorized By', tx.voided_by_name) : ''}
      ${tx.void_reason ? docRow('Reason', tx.void_reason) : ''}
      <div style="height:12px"></div>
      ${rows ? `<table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb"><th style="padding:8px;text-align:left;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Item</th><th style="padding:8px;text-align:right;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Amount</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>` : ''}
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444;margin-top:12px">
        <tr><td colspan="2"><hr style="border:none;border-top:2px solid #111;margin:8px 0"></td></tr>
        <tr><td style="font-size:16px;font-weight:700;color:${BRAND.black}">AMOUNT VOIDED</td><td style="font-size:16px;font-weight:700;color:#dc2626;text-align:right">${fmt(tx.total)}</td></tr>
      </table>
      <div style="text-align:center;margin-top:20px;font-size:12px;color:#999">This document confirms transaction ${tx.transaction_number} was voided and no charge stands.</div>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

function buildReturnReceiptHtml(ret, s) {
  const storeName = s.store_name || 'My Store';
  const storeAddr = ret.branch_address
    ? `${ret.branch_address}${ret.branch_city ? ', ' + ret.branch_city : ''}${ret.branch_state ? ' ' + ret.branch_state : ''}${ret.branch_zip ? ' ' + ret.branch_zip : ''}`
    : s.store_address || '';
  const resolutionLabel = { refund: 'Refund', credit_note: 'Credit Note', replacement: 'Replacement / Exchange' }[ret.resolution] || ret.resolution;
  const rows = (ret.items || []).map(i => `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${i.product_name}<br><span style="color:#888;font-size:11px">${i.sku || ''}${i.quantity > 1 ? ` × ${i.quantity} @ ${fmt(i.unit_price)}` : ''}</span></td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right;font-weight:600">${fmt(i.total)}</td>
    </tr>`).join('');

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Return Receipt ${ret.return_number}</title></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table width="480" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    ${docHeader(storeName, ret.branch_name, storeAddr, ret.branch_phone || s.store_phone, 'Return Receipt', `Ref: ${ret.return_number}`)}
    <tr><td style="padding:0 24px 20px">
      ${docRow('Date', fmtDateTime(ret.created_at))}
      ${ret.original_transaction_number ? docRow('Original Transaction', ret.original_transaction_number) : ''}
      ${ret.customer_name ? docRow('Customer', ret.customer_name) : ''}
      ${docRow('Resolution', resolutionLabel)}
      ${ret.employee_name ? docRow('Processed By', ret.employee_name) : ''}
      ${ret.override_by_name ? docRow('Authorized By', ret.override_by_name) : ''}
      ${ret.converted_at ? docRow('Converted From Exchange', fmtDateTime(ret.converted_at)) : ''}
      ${ret.converted_at ? docRow('Conversion Reason', esc(ret.converted_reason)) : ''}
      ${ret.cn_refunded_at ? docRow('Credit Note Refunded Instead', `${esc(ret.cn_refunded_number)} · ${fmtDateTime(ret.cn_refunded_at)}`) : ''}
      ${ret.cn_refunded_at ? docRow('Refund Reason', esc(ret.cn_refunded_reason)) : ''}
      ${ret.converted_authorized_by ? docRow('Conversion Authorized By', esc(ret.converted_authorized_by)) : ''}
      ${ret.notes ? docRow('Reason', ret.notes) : ''}
      <div style="height:12px"></div>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb"><th style="padding:8px;text-align:left;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Item Returned</th><th style="padding:8px;text-align:right;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Amount</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444;margin-top:12px">
        <tr><td style="padding:3px 0">Subtotal</td><td style="text-align:right">${fmt(ret.subtotal)}</td></tr>
        <tr><td style="padding:3px 0">Tax</td><td style="text-align:right">${fmt(ret.tax_amount)}</td></tr>
        <tr><td colspan="2"><hr style="border:none;border-top:2px solid #111;margin:8px 0"></td></tr>
        <tr><td style="font-size:16px;font-weight:700;color:${BRAND.black}">${resolutionLabel.toUpperCase()} TOTAL</td><td style="font-size:16px;font-weight:700;color:#dc2626;text-align:right">${fmt(ret.total)}</td></tr>
      </table>
      ${currencyNoteHtml(ret.total)}
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

// Customer account payment receipt (lib/customerPayments.js paymentReceipt).
function paymentMethodLabel(m) {
  return String(m || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function buildPaymentReceiptHtml(p, s) {
  const storeName = s.store_name || 'My Store';
  const storeAddr = p.branch_address
    ? `${p.branch_address}${p.branch_city ? ', ' + p.branch_city : ''}${p.branch_state ? ' ' + p.branch_state : ''}${p.branch_zip ? ' ' + p.branch_zip : ''}`
    : s.store_address || '';
  const rows = (p.applied || []).map(a => `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${esc(a.invoice_number)}<br><span style="color:#888;font-size:11px">${a.invoice_date ? fmtDate(a.invoice_date) : ''}</span></td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right;font-weight:600">${fmt(a.amount)}</td>
    </tr>`).join('');

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Payment Receipt ${esc(p.payment_number)}</title></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table width="480" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    ${docHeader(storeName, p.branch_name, storeAddr, p.branch_phone || s.store_phone, 'Payment Receipt', `Ref: ${esc(p.payment_number)}`)}
    <tr><td style="padding:0 24px 20px">
      ${docRow('Date', fmtDateTime(p.created_at))}
      ${docRow('Customer', esc(p.customer_name))}
      ${p.customer_number ? docRow('Account #', esc(p.customer_number)) : ''}
      ${docRow('Payment Method', esc(paymentMethodLabel(p.payment_method)))}
      ${p.reference ? docRow('Reference', esc(p.reference)) : ''}
      ${p.employee_name ? docRow('Received By', esc(p.employee_name)) : ''}
      ${p.notes ? docRow('Notes', esc(p.notes)) : ''}
      <div style="height:12px"></div>
      ${rows ? `<table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb"><th style="padding:8px;text-align:left;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Applied To Invoice</th><th style="padding:8px;text-align:right;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Amount</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>` : ''}
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444;margin-top:12px">
        ${p.unapplied > 0.005 ? `<tr><td style="padding:3px 0">Held on account (not yet applied to an invoice)</td><td style="text-align:right">${fmt(p.unapplied)}</td></tr>` : ''}
        <tr><td colspan="2"><hr style="border:none;border-top:2px solid #111;margin:8px 0"></td></tr>
        <tr><td style="font-size:16px;font-weight:700;color:${BRAND.black}">AMOUNT RECEIVED</td><td style="font-size:16px;font-weight:700;color:#16a34a;text-align:right">${fmt(p.amount)}</td></tr>
        <tr><td style="padding:8px 0 0">Account balance as of ${fmtDate(new Date())}</td><td style="padding:8px 0 0;text-align:right;font-weight:600">${fmt(p.account_balance)}</td></tr>
      </table>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

// A cash customer's credit left on account (customerCredits in
// routes/customers.js): each credit note, what was used and on which sale,
// and what's left — the emailed twin of App._printCustomerCredits.
function buildCreditStatementHtml(c, data, s) {
  const storeName = s.store_name || 'My Store';
  const td = 'padding:6px 8px;border-bottom:1px solid #f0f0f0;vertical-align:top';
  const notes = data.notes.filter(n => n.remaining > 0.005).concat(data.notes.filter(n => !(n.remaining > 0.005)));
  const issued = notes.reduce((t, n) => t + Number(n.amount), 0);
  const left = notes.reduce((t, n) => t + Number(n.remaining), 0);
  const kind = n => n.return_id ? 'Return' : n.entered_in_pos ? 'Old system' : 'RetailPOS Books';
  const rows = notes.map(n => {
    const oldNo = n.return_id ? '' : String(n.reference || '').replace(/^Legacy CN /, '');
    return `<tr>
      <td style="${td}"><strong>${esc(n.payment_number)}</strong><br><span style="color:#888;font-size:11px">${fmtDate(n.legacy_credit_date || n.created_at)} · ${kind(n)}${oldNo ? ` · Old # ${esc(oldNo)}` : ''}</span>
        ${(n.spent || []).map(u => `<br><span style="color:#888;font-size:11px">${fmt(u.amount)} used on ${esc(u.transaction_number)}, ${fmtDate(u.created_at)}</span>`).join('')}</td>
      <td style="${td};text-align:right">${fmt(n.amount)}</td>
      <td style="${td};text-align:right;font-weight:600">${n.remaining > 0.005 ? fmt(n.remaining) : 'Used'}</td>
    </tr>`;
  }).join('');
  const name = `${c.first_name || ''} ${c.last_name || ''}`.trim();
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Credit Statement ${esc(name)}</title></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table width="520" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    ${docHeader(storeName, null, s.store_address || '', s.store_phone, 'Credit Statement', `As of ${fmtDate(new Date())}`)}
    <tr><td style="padding:0 24px 20px">
      ${docRow('Customer', esc(name))}
      ${c.customer_number ? docRow('Account #', esc(c.customer_number)) : ''}
      <table width="100%" cellpadding="0" cellspacing="0" style="margin:14px 0;border:2px solid #16a34a;border-radius:8px">
        <tr><td style="padding:12px 14px;font-size:12px;color:#555;font-weight:700;text-transform:uppercase">Credit available<br><span style="font-weight:400;text-transform:none">Can be used on purchases at any of our branches</span></td>
        <td style="padding:12px 14px;text-align:right;font-size:22px;font-weight:700;color:#16a34a">${fmt(data.available)}</td></tr>
      </table>
      ${rows ? `<table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb"><th style="padding:8px;text-align:left;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Credit Note</th><th style="padding:8px;text-align:right;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Amount</th><th style="padding:8px;text-align:right;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Left</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>` : ''}
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444;margin-top:12px">
        <tr><td style="padding:3px 0">Total credit issued</td><td style="text-align:right">${fmt(issued)}</td></tr>
        <tr><td style="padding:3px 0">Used</td><td style="text-align:right">${fmt(issued - left)}</td></tr>
        <tr><td colspan="2"><hr style="border:none;border-top:2px solid #111;margin:8px 0"></td></tr>
        <tr><td style="font-size:16px;font-weight:700;color:${BRAND.black}">CREDIT AVAILABLE</td><td style="font-size:16px;font-weight:700;color:#16a34a;text-align:right">${fmt(data.available)}</td></tr>
      </table>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

function buildCancellationReceiptHtml(agreement, s) {
  const storeName = s.store_name || 'My Store';
  const wasBilled = agreement.checkout_transaction_number != null;
  const items = (agreement.items || []).filter(i => !i.parent_item_id);
  const rows = items.map(i => `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${i.product_name}<br><span style="color:#888;font-size:11px">${i.sku ? `${i.sku} ` : ''}× ${i.quantity}</span></td>
    </tr>`).join('');

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Rental Cancellation ${agreement.agreement_number}</title></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table width="480" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    ${docHeader(storeName, agreement.branch_name, s.store_address, s.store_phone, 'Rental Cancellation Receipt', `Ref: ${agreement.agreement_number}`)}
    <tr><td style="padding:0 24px 20px">
      ${docRow('Cancelled', agreement.cancelled_at ? fmtDateTime(agreement.cancelled_at) : '—')}
      ${agreement.customer_name ? docRow('Customer', agreement.customer_name) : ''}
      ${agreement.cancelled_by_name ? docRow('Cancelled By', agreement.cancelled_by_name) : ''}
      ${agreement.cancellation_reason ? docRow('Reason', agreement.cancellation_reason) : ''}
      <div style="height:12px"></div>
      ${rows ? `<table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb"><th style="padding:8px;text-align:left;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Item</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>` : ''}
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444;margin-top:12px">
        <tr><td colspan="2"><hr style="border:none;border-top:2px solid #111;margin:8px 0"></td></tr>
        ${wasBilled ? `
        <tr><td style="padding:3px 0">Original Charge (${(agreement.checkout_payment_method||'').replace(/_/g, ' ').toUpperCase()})</td><td style="text-align:right">${fmt(agreement.checkout_total)}</td></tr>
        <tr><td style="font-size:16px;font-weight:700;color:${BRAND.black}">AMOUNT VOIDED</td><td style="font-size:16px;font-weight:700;color:#dc2626;text-align:right">${fmt(agreement.checkout_total)}</td></tr>
        ` : `<tr><td style="font-size:13px;color:#666" colspan="2">This rental was on hold — no payment had been collected, so nothing was charged or refunded.</td></tr>`}
      </table>
      <div style="text-align:center;margin-top:20px;font-size:12px;color:#999">This document confirms rental agreement ${agreement.agreement_number} was cancelled${wasBilled ? ' and the original charge was voided' : ''}.</div>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

// Mirrors printReceiptLetter's rental invoice in public/js/pos.js — item(s)
// rented pulled from the agreement (not just this transaction's line items,
// which for a settlement are duration-adjustment/deposit lines with no
// product name), plus both Issue and Return signature checkpoints whenever
// they're on file, so the emailed copy matches what printing it produces.
function daysBetweenDates(a, b) {
  const da = new Date(a), dbb = new Date(b);
  const utcA = Date.UTC(da.getUTCFullYear(), da.getUTCMonth(), da.getUTCDate());
  const utcB = Date.UTC(dbb.getUTCFullYear(), dbb.getUTCMonth(), dbb.getUTCDate());
  return Math.round((utcB - utcA) / 86400000);
}

function rentalDurationText(checkout, dueDate, returnedAt) {
  if (!checkout || !dueDate) return '—';
  const planned = daysBetweenDates(checkout, dueDate);
  const plannedLabel = `${planned} day${planned === 1 ? '' : 's'}`;
  if (!returnedAt) return plannedLabel;
  const actual = daysBetweenDates(checkout, returnedAt);
  if (actual === planned) return `${plannedLabel} (returned on time)`;
  const diff = actual - planned;
  return `${actual} day${actual === 1 ? '' : 's'} (planned ${plannedLabel}, ${diff > 0 ? '+' : ''}${diff}d)`;
}

function buildRentalInvoiceHtml(agreement, tx, s, origin) {
  const storeName = s.store_name || 'My Store';
  const storeAddr = tx.branch_address
    ? `${tx.branch_address}${tx.branch_city ? ', ' + tx.branch_city : ''}${tx.branch_state ? ' ' + tx.branch_state : ''}${tx.branch_zip ? ' ' + tx.branch_zip : ''}`
    : s.store_address || '';
  const storePhone = tx.branch_phone || s.store_phone || '';
  const footer = footerHtml(s);
  const absUrl = (path) => !path ? null : (/^https?:\/\//.test(path) ? path : `${origin}${path}`);
  const rentedItemsLabel = (agreement.items || []).filter(i => !i.parent_item_id).map(i => `${i.product_name} x${i.quantity}`).join(', ');
  const rentedLabel = agreement.checkout_datetime ? fmtDateTime(agreement.checkout_datetime) : '—';
  const returnedLabel = agreement.returned_at ? fmtDateTime(agreement.returned_at) : 'Not yet returned';
  const durationLabel = rentalDurationText(agreement.checkout_datetime, agreement.due_date, agreement.returned_at);

  const rows = (tx.items || []).map(i => i.is_comment ? commentRowHtml(i.product_name, 2) : `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${i.product_name}<br><span style="color:#888;font-size:11px">${i.sku || ''}${i.quantity > 1 ? ` × ${i.quantity} @ ${fmt(i.unit_price)}` : ''}</span></td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right;font-weight:600">${fmt(i.total)}</td>
    </tr>`).join('');

  // Mirrors printReceiptLetter's rental breakdown in public/js/pos.js — a
  // CHECKOUT transaction (positive DEPOSIT line, not a settlement's reversed
  // one) shows Sub-Total Amount / Sales Tax / Sales Total / Rental Deposit /
  // Grand Total, since the deposit equals Sales Total (fee + tax) under the
  // double-charge model in PATCH .../checkout in routes/rentals.js.
  let rentalBreakdown = null;
  const depositLine = (tx.items || []).find(i => i.sku === 'DEPOSIT' && i.total > 0);
  if (depositLine) {
    const serviceTotal = (tx.items || []).filter(i => ['DELIVERY', 'PICKUP', 'OPERATOR'].includes(i.sku)).reduce((sum, i) => sum + i.total, 0);
    const subTotalAmount = parseFloat((tx.subtotal - depositLine.total - serviceTotal).toFixed(2));
    rentalBreakdown = { subTotalAmount, salesTotal: parseFloat((subTotalAmount + tx.tax_amount).toFixed(2)), depositAmt: depositLine.total };
  }

  const issueSignatures = [];
  if (agreement.issue_customer_signature) issueSignatures.push(['Customer Signature', agreement.customer_name, agreement.issue_customer_signature, agreement.issued_at]);
  if (agreement.issue_security_signature) issueSignatures.push(['Security Signature', agreement.issue_security_employee_name, agreement.issue_security_signature, agreement.issue_security_confirmed_at]);
  if (agreement.issue_manager_signature) issueSignatures.push(['Manager Signature', agreement.issue_manager_name, agreement.issue_manager_signature, agreement.issue_manager_confirmed_at]);
  const returnSignatures = [];
  if (agreement.return_security_signature) returnSignatures.push(['Security Signature', agreement.return_security_employee_name, agreement.return_security_signature, agreement.return_security_confirmed_at]);
  if (agreement.return_driver_signature) returnSignatures.push(['Driver Signature', agreement.return_driver_employee_name, agreement.return_driver_signature, agreement.return_driver_confirmed_at]);

  // All Issue and Return signature checkpoints in one row (up to 5 columns)
  // instead of two stacked rows — each label carries which checkpoint it
  // belongs to, so the grouping stays clear while taking a fraction of the
  // vertical space.
  const sigBlock = (issueSigs, returnSigs) => {
    const sigs = [
      ...issueSigs.map(([label, name, src, signedAt]) => [`Issued — ${label}`, name, src, signedAt]),
      ...returnSigs.map(([label, name, src, signedAt]) => [`Returned — ${label}`, name, src, signedAt]),
    ];
    if (!sigs.length) return '';
    return `<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px"><tr>
      ${sigs.map(([label, name, src, signedAt]) => `<td style="text-align:center;padding:4px 8px">
        <img src="${absUrl(src)}" style="max-height:44px;max-width:${sigs.length > 4 ? 92 : 120}px;border-bottom:1px solid #333;padding-bottom:4px" />
        <div style="font-size:10px;color:#555;margin-top:4px">${label}${name ? ` — ${name}` : ''}</div>
        ${signedAt ? `<div style="font-size:9px;color:#888">${fmtDateTime(signedAt)}</div>` : ''}
      </td>`).join('')}
    </tr></table>`;
  };

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Rental Agreement ${tx.transaction_number}</title></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table width="520" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${storeName}</div>
      ${agreement.branch_name ? `<div style="color:#ffffff;font-size:13px;margin-top:4px">${agreement.branch_name}</div>` : ''}
      ${storeAddr ? `<div style="color:#ffffff;font-size:12px;margin-top:2px">${storeAddr}</div>` : ''}
      ${storePhone ? `<div style="color:#ffffff;font-size:12px">${storePhone}</div>` : ''}
    </td></tr>
    <tr><td style="padding:20px 24px">
      <div style="font-size:18px;font-weight:700;color:${BRAND.black};margin-bottom:12px">Rental Agreement</div>
      ${billToRowHtml(agreement, [['Invoice #', tx.transaction_number], ['Date', fmtDateTime(tx.created_at)], ['P.O. #', poValueHtml(agreement.customer_po_number)], ['Rental Agreement', agreement.agreement_number]])}
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444;margin-bottom:16px">
        ${tx.created_by_name || tx.employee_name ? `<tr><td colspan="2" style="padding:2px 0"><strong>Created By:</strong> ${tx.created_by_name || tx.employee_name}</td></tr>` : ''}
        ${tx.employee_name ? `<tr><td colspan="2" style="padding:2px 0"><strong>Cashier:</strong> ${tx.employee_name}</td></tr>` : ''}
        <tr><td colspan="2" style="padding:2px 0"><strong>Item(s) Rented:</strong> ${rentedItemsLabel || '—'}</td></tr>
        ${agreement.quotation_id && agreement.deposit_total > 0 ? `<tr><td colspan="2" style="padding:2px 0"><strong>Deposit on This Rental:</strong> ${fmt(agreement.deposit_total)}</td></tr>` : ''}
        <tr><td style="padding:2px 0"><strong>Rented:</strong> ${rentedLabel}</td><td style="text-align:right;padding:2px 0"><strong>Returned:</strong> ${returnedLabel}</td></tr>
        <tr><td colspan="2" style="padding:2px 0"><strong>Duration:</strong> ${durationLabel}</td></tr>
      </table>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb"><th style="padding:8px;text-align:left;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Item</th><th style="padding:8px;text-align:right;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Amount</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444;margin-top:12px">
        ${rentalBreakdown ? `
        <tr><td style="padding:3px 0">Sub-Total Amount</td><td style="text-align:right">${fmt(rentalBreakdown.subTotalAmount)}</td></tr>
        <tr><td style="padding:3px 0">Sales Tax</td><td style="text-align:right">${fmt(tx.tax_amount)}</td></tr>
        <tr><td style="padding:3px 0">Sales Total</td><td style="text-align:right">${fmt(rentalBreakdown.salesTotal)}</td></tr>
        <tr><td style="padding:3px 0">Rental Deposit</td><td style="text-align:right">${fmt(rentalBreakdown.depositAmt)}</td></tr>
        ${parseFloat(tx.discount_amount) > 0 ? `<tr><td style="padding:3px 0;color:${BRAND.green}">Discount</td><td style="text-align:right;color:${BRAND.green}">-${fmt(tx.discount_amount)}</td></tr>` : ''}` : `
        <tr><td style="padding:3px 0">Subtotal</td><td style="text-align:right">${fmt(tx.subtotal)}</td></tr>
        <tr><td style="padding:3px 0">Tax</td><td style="text-align:right">${fmt(tx.tax_amount)}</td></tr>`}
        <tr><td colspan="2"><hr style="border:none;border-top:2px solid #111;margin:8px 0"></td></tr>
        <tr><td style="font-size:16px;font-weight:700;color:${BRAND.black}">${rentalBreakdown ? 'GRAND TOTAL' : 'TOTAL'}</td><td style="font-size:16px;font-weight:700;color:${BRAND.black};text-align:right">${fmt(tx.total)}</td></tr>
        <tr><td style="padding:3px 0;color:#666">Payment</td><td style="text-align:right;color:#666">${(tx.payment_method || '').replace(/_/g, ' ').toUpperCase()}</td></tr>
      </table>
      ${currencyNoteHtml(tx.total)}
      ${sigBlock(issueSignatures, returnSignatures)}
      ${signatureLinesHtml(blankSignatureLabels(!!agreement.issue_customer_signature, !!agreement.issue_manager_signature))}
      <div style="text-align:center;margin-top:20px;font-size:13px;color:#666;font-style:italic">${footer}</div>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

// The single comprehensive "final rental agreement" document — checkout
// through return through however the deposit was ultimately settled. Mirrors
// printRentalAgreementSummary in public/js/rentals.js section-for-section so
// the emailed copy matches what printing it produces; replaces what used to
// be three separate narrower documents (tax invoice extras aside, the
// deposit-only credit-note/refund receipts) with one.
// Everything the Rental Agreement Summary shows, computed once — shared by
// the HTML email (buildRentalSummaryHtml) and its PDF (rentalSummaryPdfModel)
// so the two can't drift apart.
function rentalSummaryFigures(agreement) {
  const isReturned = agreement.status === 'returned';
  const items = (agreement.items || []).map(i => {
    const tag = i.parent_item_id ? (i.is_mandatory ? ' (included)' : ' (accessory)') : '';
    const rateParts = i.is_mandatory ? [] : [`${fmt(i.daily_rate)}/day`];
    if (!i.is_mandatory) {
      if (i.weekly_rate) rateParts.push(`${fmt(i.weekly_rate)}/wk`);
      if (i.monthly_rate) rateParts.push(`${fmt(i.monthly_rate)}/mo`);
    }
    // The blocks the fee is actually billed in over the rental period, when known.
    if (i.rate_basis && i.rate_basis.length) rateParts.splice(0, rateParts.length, rateBasisLabel(i.rate_basis, fmt));
    return {
      name: `${i.product_name}${tag}`, sku: i.sku || '', child: !!i.parent_item_id, quantity: i.quantity,
      rate: i.is_mandatory ? 'No charge' : rateParts.join(' · '),
      originalFee: fmt(i.rental_fee),
      finalFee: i.quantity_returned > 0 ? fmt(i.final_rental_fee) : '—',
      damageFee: i.damage_fee > 0 ? fmt(i.damage_fee) : '—',
    };
  });

  const serviceFeesTotal = (agreement.delivery_required ? agreement.delivery_cost||0 : 0) + (agreement.pickup_cost_charged != null ? agreement.pickup_cost_charged : (agreement.pickup_required ? agreement.pickup_cost||0 : 0)) + (agreement.operator_required ? agreement.operator_fee||0 : 0);
  const rentalFeeSubtotal = parseFloat(((agreement.checkout_subtotal||0) - agreement.deposit_total - serviceFeesTotal).toFixed(2));
  // A Special Project rental holding a deposit: its own fee and deposit — the
  // checkout figures are the whole project's invoice.
  const projectFee = agreement.quotation_id && agreement.deposit_total > 0 ? (agreement.items || []).reduce((sum, i) => sum + (i.rental_fee || 0), 0) : null;
  const checkoutRows = projectFee != null ? [
    ['Rental Fee', fmt(projectFee)],
    ['Tax', fmt(agreement.deposit_total - projectFee)],
    ['Deposit Collected', fmt(agreement.deposit_total)],
    ['Paid On', `Special Project invoice ${agreement.checkout_transaction_number || ''}`],
    ['Payment Method', (agreement.checkout_payment_method||'').replace(/_/g, ' ').toUpperCase()],
  ] : agreement.checkout_transaction_id ? [
    ['Rental Fee Subtotal', fmt(rentalFeeSubtotal)],
    serviceFeesTotal > 0 ? ['Delivery / Pickup / Operator Fees', fmt(serviceFeesTotal)] : null,
    ['Tax', fmt(agreement.checkout_tax_amount)],
    ['Deposit Collected', fmt(agreement.deposit_total)],
    agreement.checkout_discount_amount > 0 ? ['Discount', `-${fmt(agreement.checkout_discount_amount)}`] : null,
    ['Total Charged at Checkout', fmt(agreement.checkout_total)],
    ['Payment Method', (agreement.checkout_payment_method||'').replace(/_/g, ' ').toUpperCase()],
  ].filter(Boolean) : [];

  const durationAdjLabel = agreement.duration_adjustment_total > 0 ? 'Additional Rental Time' : agreement.duration_adjustment_total < 0 ? 'Rental Fee Credit (returned early)' : 'Duration Adjustment';
  const settlementRows = isReturned ? [
    agreement.damage_fee_total ? ['Damage Fees', fmt(agreement.damage_fee_total)] : null,
    agreement.duration_adjustment_total ? [durationAdjLabel, fmt(agreement.duration_adjustment_total)] : null,
    agreement.tax_adjustment_total ? ['Tax Adjustment', fmt(agreement.tax_adjustment_total)] : null,
    agreement.service_adjustment_total ? [agreement.service_adjustment_total > 0 ? 'Pickup Fee (added after checkout)' : 'Pickup Fee Credit (pickup cancelled or reduced)', fmt(agreement.service_adjustment_total)] : null,
    ['Less: Deposit Applied', `-${fmt(agreement.deposit_total)}`],
  ].filter(Boolean) : [];
  const balanceLabel = agreement.balance_due > 0.004 ? 'BALANCE DUE' : agreement.balance_due < -0.004 ? 'REFUND DUE' : 'SETTLED IN FULL';
  const balanceDisplay = fmt(Math.abs(agreement.balance_due));

  let dispositionLine = null;
  if (isReturned && agreement.balance_due > 0.004) {
    dispositionLine = agreement.settlement_transaction_id
      ? `Collected ${fmt(agreement.balance_due)} via ${(agreement.settlement_payment_method||'').replace(/_/g, ' ').toUpperCase()} on ${fmtDateTime(agreement.settlement_created_at)}${agreement.settlement_amount_tendered > agreement.balance_due ? ` — Tendered ${fmt(agreement.settlement_amount_tendered)}, Change ${fmt(agreement.settlement_change_amount)}` : ''}.`
      : 'Balance due has not yet been collected — see POS Hold Recall.';
  } else if (isReturned && agreement.balance_due < -0.004) {
    // A refund can be split: store credit first, then cash or a bank transfer.
    const lines = [];
    if (agreement.credit_note_amount > 0) lines.push(`Issued as store credit on the customer's account: ${fmt(agreement.credit_note_amount)} on ${fmtDateTime(agreement.credit_note_issued_at)}${agreement.credit_note_issued_by_name ? ` by ${agreement.credit_note_issued_by_name}` : ''}.`);
    if (agreement.checkout_payment_method === 'credit') {
      lines.push(`Applied automatically to the customer's account balance: ${fmt(-agreement.settlement_total)}.`);
    } else if (['cash','bank_transfer','original_card'].includes(agreement.deposit_return_method)) {
      const methodLabels = { cash: 'Cash', bank_transfer: 'Bank Transfer', original_card: 'Refund to Original Card' };
      lines.push(`Refunded ${fmt(agreement.deposit_return_amount)} via ${methodLabels[agreement.deposit_return_method]} on ${fmtDateTime(agreement.deposit_return_recorded_at)}${agreement.deposit_return_reference ? ` — Ref: ${agreement.deposit_return_reference}` : ''}${agreement.deposit_return_recorded_by_name ? ` (recorded by ${agreement.deposit_return_recorded_by_name})` : ''}.`);
    } else if (agreement.deposit_return_method !== 'store_credit') {
      lines.push('Refund due — not yet paid.');
    }
    dispositionLine = lines.join(' ');
  }

  const signatures = [];
  if (agreement.issue_customer_signature) signatures.push(['Customer', agreement.customer_name, agreement.issue_customer_signature, agreement.issued_at]);
  if (agreement.issue_security_signature) signatures.push(['Security (Issue)', agreement.issue_security_employee_name, agreement.issue_security_signature, agreement.issue_security_confirmed_at]);
  if (agreement.issue_manager_signature) signatures.push(['Manager (Issue)', agreement.issue_manager_name, agreement.issue_manager_signature, agreement.issue_manager_confirmed_at]);
  if (agreement.return_security_signature) signatures.push(['Security (Return)', agreement.return_security_employee_name, agreement.return_security_signature, agreement.return_security_confirmed_at]);
  if (agreement.return_driver_signature) signatures.push(['Driver (Return)', agreement.return_driver_employee_name, agreement.return_driver_signature, agreement.return_driver_confirmed_at]);

  return { items, checkoutRows, settlementRows, balanceLabel, balanceDisplay, dispositionLine, signatures };
}

function buildRentalSummaryHtml(agreement, s) {
  const storeName = s.store_name || 'My Store';
  const storeAddr = agreement.branch_address
    ? `${agreement.branch_address}${agreement.branch_city ? ', ' + agreement.branch_city : ''}${agreement.branch_state ? ' ' + agreement.branch_state : ''}${agreement.branch_zip ? ' ' + agreement.branch_zip : ''}`
    : s.store_address || '';

  const { items, checkoutRows, settlementRows, balanceLabel, balanceDisplay, dispositionLine, signatures: issueSignatures } = rentalSummaryFigures(agreement);
  const itemRows = items.map(i => `<tr>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${i.name}${i.sku ? `<br><span style="color:#888;font-size:11px">${i.sku}</span>` : ''}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:center">${i.quantity}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:center;font-size:11px;color:#666">${i.rate}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right">${i.originalFee}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right">${i.finalFee}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right">${i.damageFee}</td>
    </tr>`).join('');

  const sigRow = !issueSignatures.length ? '' : `<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px"><tr>
    ${issueSignatures.map(([label, name, src, signedAt]) => `<td style="text-align:center;padding:4px 8px">
      <img src="${src}" style="max-height:44px;max-width:110px;border-bottom:1px solid #333;padding-bottom:4px" />
      <div style="font-size:10px;color:#555;margin-top:4px">${label}${name ? ` — ${name}` : ''}</div>
      ${signedAt ? `<div style="font-size:9px;color:#888">${fmtDateTime(signedAt)}</div>` : ''}
    </td>`).join('')}
  </tr></table>`;

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Rental Tax Invoice ${agreement.agreement_number}</title></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${storeName}</div>
      ${agreement.branch_name ? `<div style="color:#ffffff;font-size:13px;margin-top:4px">${agreement.branch_name}</div>` : ''}
      ${storeAddr ? `<div style="color:#ffffff;font-size:12px;margin-top:2px">${storeAddr}</div>` : ''}
      ${agreement.branch_phone || s.store_phone ? `<div style="color:#ffffff;font-size:12px">${agreement.branch_phone || s.store_phone}</div>` : ''}
    </td></tr>
    <tr><td style="padding:20px 24px">
      <div style="font-size:18px;font-weight:700;color:${BRAND.black};margin-bottom:12px">Rental Tax Invoice</div>
      ${billToRowHtml(agreement, [['Agreement #', agreement.agreement_number], ['P.O. #', poValueHtml(agreement.customer_po_number)], ['Checked Out', agreement.checkout_datetime ? fmtDateTime(agreement.checkout_datetime) : '—'], ['Due Date', agreement.due_date], ['Returned', agreement.returned_at ? fmtDateTime(agreement.returned_at) : 'Not yet returned']])}
      <div style="font-size:12px;font-weight:700;text-transform:uppercase;color:#666;border-bottom:1px solid #e8e8e8;padding-bottom:4px;margin-bottom:6px">Items Rented</div>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:12px">
        <thead><tr style="background:#f9fafb"><th style="padding:6px 8px;text-align:left;font-size:11px;color:#666;border-bottom:1px solid #e8e8e8">Item</th><th style="padding:6px 8px;text-align:center;font-size:11px;color:#666;border-bottom:1px solid #e8e8e8">Qty</th><th style="padding:6px 8px;text-align:center;font-size:11px;color:#666;border-bottom:1px solid #e8e8e8">Rate</th><th style="padding:6px 8px;text-align:right;font-size:11px;color:#666;border-bottom:1px solid #e8e8e8">Original Fee</th><th style="padding:6px 8px;text-align:right;font-size:11px;color:#666;border-bottom:1px solid #e8e8e8">Final Fee</th><th style="padding:6px 8px;text-align:right;font-size:11px;color:#666;border-bottom:1px solid #e8e8e8">Damage Fee</th></tr></thead>
        <tbody>${itemRows}</tbody>
      </table>
      ${checkoutRows.length ? `<div style="font-size:12px;font-weight:700;text-transform:uppercase;color:#666;border-bottom:1px solid #e8e8e8;padding-bottom:4px;margin:16px 0 6px">Checkout Charges</div>
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444">
        ${checkoutRows.map(([l,v]) => `<tr><td style="padding:3px 0">${l}</td><td style="text-align:right">${v}</td></tr>`).join('')}
      </table>` : ''}
      ${settlementRows.length ? `<div style="font-size:12px;font-weight:700;text-transform:uppercase;color:#666;border-bottom:1px solid #e8e8e8;padding-bottom:4px;margin:16px 0 6px">Return Settlement</div>
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444">
        ${settlementRows.map(([l,v]) => `<tr><td style="padding:3px 0">${l}</td><td style="text-align:right">${v}</td></tr>`).join('')}
        <tr><td colspan="2"><hr style="border:none;border-top:2px solid #111;margin:8px 0"></td></tr>
        <tr><td style="font-size:15px;font-weight:700;color:${BRAND.black}">${balanceLabel}</td><td style="font-size:15px;font-weight:700;color:${BRAND.black};text-align:right">${balanceDisplay}</td></tr>
      </table>
      ${dispositionLine ? `<div style="margin-top:8px;padding:8px 12px;background:#f5f5f5;border-left:3px solid #555;font-size:12px;border-radius:4px">${dispositionLine}</div>` : ''}` : ''}
      ${currencyNoteHtml()}
      ${sigRow}
      ${signatureLinesHtml(blankSignatureLabels(!!agreement.issue_customer_signature, !!agreement.issue_manager_signature))}
      <div style="text-align:center;margin-top:20px;font-size:13px;color:#666;font-style:italic">${footerHtml(s)}</div>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

// Letter-page overrides for the printable templates' print mode (quotes,
// work order invoices): drops the email's grey backdrop, fixed card width
// and shadow.
const PRINT_PAGE_STYLE = `<style>
  @page { size: letter; margin: 0.5in; }
  body { background:#fff !important; -webkit-print-color-adjust:exact; print-color-adjust:exact; }
  .page-wrap { background:#fff !important; padding:0 !important; }
  .page { width:100% !important; max-width:7.5in; box-shadow:none !important; border-radius:0 !important; }
  tr { page-break-inside: avoid; }
</style>`;

// A line on a Special Project's quotation: Extended Price is before the line's
// discount, which shows under the description.
function spQuoteRowHtml(i) {
  const td = (content, style = '') => `<td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;${style}">${content}</td>`;
  const discount = lineDiscountLabel(i, docFxNow);
  const note = discount || (parseFloat(i.discount_amount) > 0 ? `Price includes ${fmt(i.discount_amount)} discount` : '');
  return `
    <tr>
      ${td(esc(i.sku || ''), 'color:#555')}
      ${td(`${esc(i.product_name)}${note ? `<br><span style="color:${BRAND.green};font-size:11px">${note}</span>` : ''}`)}
      ${td(num2(i.quantity), 'text-align:right;white-space:nowrap')}
      ${td(esc(i.sell_unit || ''))}
      ${td(esc(rentPeriodLabel(i)), 'white-space:nowrap')}
      ${td(fmt(i.unit_price), 'text-align:right')}
      ${td(fmt(i.is_temp_item ? lineExtended(i) : i.total), 'text-align:right;font-weight:600;white-space:nowrap')}
    </tr>`;
}

// `print` lays the same document out for a US Letter page — used by GET
// /quote-preview/:id (Print Quotation on retail and Special Project quotes).
function buildQuoteHtml(q, s, { print = false } = {}) {
  const storeName = s.store_name || 'My Store';
  // The quote's branch address and phone, like an invoice; the company's
  // (Settings) when the branch has none.
  const { address: storeAddr, phone: storePhone } = pdfStore(s, q);
  const footer = footerHtml(s);
  const isSP = q.quote_type === 'special_project';
  const totals = quoteDocTotals(q);
  const deposit = Number(q.rental_deposit) || 0; // a Special Project's rental items
  const th = (label, align) => `<th style="padding:8px;text-align:${align};font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">${label}</th>`;
  const head = isSP
    ? th('Item No.', 'left') + th('Item Description', 'left') + th('Quantity', 'right') + th('U.O.M', 'left') + th('Rent Period', 'left') + th('Unit Price', 'right') + th('Extended Price', 'right')
    : th('SKU', 'left') + th('Item', 'left') + th('Qty', 'center') + th('Unit Price', 'right') + th('Total', 'right');
  const cols = isSP ? 7 : 5;

  const rows = (q.items || []).map(i => i.is_comment ? commentRowHtml(i.product_name, cols) : i.serial_number ? serialRowHtml(i.serial_number, cols) : isSP ? spQuoteRowHtml(i) : `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;white-space:nowrap;color:#555">${i.sku || ''}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${i.product_name}${parseFloat(i.discount_amount) > 0 ? `<br><span style="color:${BRAND.green};font-size:11px">Price includes ${fmt(i.discount_amount)} discount</span>` : ''}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:center">${i.quantity}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right">${fmt(i.unit_price)}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right;font-weight:600">${fmt(i.total)}</td>
    </tr>`).join('');

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Quotation ${q.quote_number}</title>
${print ? PRINT_PAGE_STYLE : ''}
</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table class="page-wrap" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table class="page" width="${isSP ? 700 : 560}" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${storeName}</div>
      ${storeAddr ? `<div style="color:#ffffff;font-size:12px;margin-top:4px">${storeAddr}</div>` : ''}
      ${storePhone ? `<div style="color:#ffffff;font-size:12px">${storePhone}</div>` : ''}
    </td></tr>
    <tr><td style="padding:20px 24px">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:16px">
        <div>
          <div style="font-size:20px;font-weight:700;color:${BRAND.black}">QUOTATION</div>
          <div style="font-size:13px;color:#888;margin-top:2px">${q.quote_number}</div>
        </div>
        <div style="text-align:right;font-size:13px;color:#444">
          <div><strong>Date:</strong> ${fmtDate(q.created_at)}</div>
          ${q.valid_until ? `<div><strong>Valid Until:</strong> ${fmtDate(String(q.valid_until).slice(0, 10))}</div>` : ''}
          ${q.branch_name ? `<div><strong>Branch:</strong> ${q.branch_name}</div>` : ''}
          ${q.created_by_name ? `<div><strong>Prepared By:</strong> ${esc(q.created_by_name)}</div>` : ''}
        </div>
      </div>
      ${q.customer_name ? `<div style="background:#f9fafb;border:1px solid #e8e8e8;border-radius:6px;padding:12px;margin-bottom:16px;font-size:13px">
        <strong>Bill To:</strong><br>${q.customer_name}${q.customer_phone ? `<br>${q.customer_phone}` : ''}${q.customer_email ? `<br>${q.customer_email}` : ''}
      </div>` : ''}
      ${shipToHtml(q, 'background:#f9fafb;border:1px solid #e8e8e8;border-radius:6px;padding:12px;margin-bottom:16px;font-size:13px')}
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb">${head}</tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444;margin-top:12px">
        <tr><td style="padding:3px 0">Subtotal</td><td style="text-align:right">${fmt(totals.subtotal)}</td></tr>
        ${totals.discount > 0 ? `<tr><td style="padding:3px 0;color:${BRAND.green}">Discount</td><td style="text-align:right;color:${BRAND.green}">-${fmt(totals.discount)}</td></tr>` : ''}
        <tr><td style="padding:3px 0">Tax</td><td style="text-align:right">${fmt(q.tax_amount)}</td></tr>
        ${deposit ? `<tr><td style="padding:3px 0;font-weight:700">Project Total</td><td style="text-align:right;font-weight:700">${fmt(q.total)}</td></tr><tr><td style="padding:3px 0">Refundable Deposit (rental items)</td><td style="text-align:right">${fmt(deposit)}</td></tr>` : ''}
        <tr><td colspan="2"><hr style="border:none;border-top:2px solid #111;margin:8px 0"></td></tr>
        <tr><td style="font-size:16px;font-weight:700;color:${BRAND.black}">${deposit ? 'TOTAL DUE' : 'TOTAL'}</td><td style="font-size:16px;font-weight:700;color:${BRAND.black};text-align:right">${fmt(q.total + deposit)}</td></tr>
      </table>
      ${currencyNoteHtml(q.total + deposit)}
      ${q.notes ? `<div style="margin-top:16px;font-size:13px;color:#444"><strong>Notes:</strong> ${q.notes}</div>` : ''}
      ${approvalSignatureHtml(q)}
      <div style="text-align:center;margin-top:20px;font-size:13px;color:#666;font-style:italic">${footer}</div>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

// "Approved By" signature block for an approved Special Project. The image is
// a login-only upload — send-quote wraps the HTML in inlineProtectedImages so
// the email carries it, and the print preview is opened by a signed-in user.
function approvalSignatureHtml(q) {
  if (!q.approval_signature) return '';
  return `<div style="margin-top:24px;padding-top:16px;border-top:1px solid #e8e8e8">
        <div style="font-size:10px;font-weight:bold;text-transform:uppercase;color:#888;margin-bottom:6px">Approved By</div>
        <img src="${q.approval_signature}" style="max-height:60px;max-width:220px;border-bottom:1px solid #333;padding-bottom:4px;display:block" />
        <div style="font-size:12px;color:#555;margin-top:4px">${q.approved_by_name || ''}</div>
        ${q.approved_at ? `<div style="font-size:11px;color:#888">${fmtDateTime(q.approved_at)}</div>` : ''}
      </div>`;
}

// Rate card shown under each rental line. Tools bill on the daily rate only
// (with automatic long-rental discounts); equipment has its own hourly/
// weekly/monthly tiers — see lib/rentalPricing.js.
function rentalRateCard(i) {
  if (i.rate_basis && i.rate_basis.length) return rateBasisLabel(i.rate_basis, fmt);
  const parts = i.rental_classification === 'equipment'
    ? [['Hourly', i.hourly_rate], ['Daily', i.daily_rate], ['Weekly', i.weekly_rate], ['Monthly', i.monthly_rate]]
    : [['Daily', i.daily_rate]];
  return parts.filter(([, v]) => parseFloat(v) > 0).map(([l, v]) => `${l} ${fmt(v)}`).join(' · ');
}

function rentalQuotePeriod(q) {
  const start = new Date(`${String(q.created_at).slice(0, 10)}T00:00:00Z`);
  const due = new Date(`${String(q.due_date).slice(0, 10)}T00:00:00Z`);
  const days = Math.max(1, Math.round((due - start) / 86400000));
  return { start, due, days };
}

// `print` swaps the email's fixed-width card for a full-width US Letter
// page — used by GET /quote-preview/:id (Print on the quote view).
function buildRentalQuoteHtml(q, s, { print = false } = {}) {
  const storeName = s.store_name || 'My Store';
  // The quote's branch address and phone, like an invoice; the company's
  // (Settings) when the branch has none.
  const { address: storeAddr, phone: storePhone } = pdfStore(s, q);
  const footer = footerHtml(s);
  const sum = rentalQuoteSummary(q);
  const period = q.due_date ? rentalQuotePeriod(q) : null;
  const cell = 'padding:6px 8px;border-bottom:1px solid #f0f0f0';
  const th = 'padding:8px;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8';
  const section = title => `<div style="font-size:12px;font-weight:700;text-transform:uppercase;color:#666;border-bottom:1px solid #e8e8e8;padding-bottom:4px;margin:18px 0 6px">${title}</div>`;
  const customerAddr = [q.customer_address, q.customer_city, q.customer_state, q.customer_zip].filter(Boolean).join(', ');
  // Where it's issued and returned, when that isn't the quote's branch.
  const equipmentAt = (q.items || [])[0]?.rental_branch_name;

  const rows = (q.items || []).map(i => {
    const isChild = !!i.parent_item_id;
    const tag = isChild ? (i.is_mandatory ? 'Included accessory' : 'Optional accessory') : '';
    const rates = rentalRateCard(i);
    const meta = [rates, i.condition_out ? `Condition out: ${i.condition_out}` : ''].filter(Boolean).join(' · ');
    return `
    <tr>
      <td style="${cell};white-space:nowrap;color:#555">${i.sku || ''}</td>
      <td style="${cell}${isChild ? ';padding-left:22px' : ''}">${isChild ? '↳ ' : ''}${i.product_name}${tag ? ` <span style="font-size:10px;color:${BRAND.green};font-weight:700">${tag.toUpperCase()}</span>` : ''}${meta ? `<br><span style="color:#888;font-size:11px">${meta}</span>` : ''}</td>
      <td style="${cell};text-align:center">${i.quantity}</td>
      <td style="${cell};text-align:right">${i.is_mandatory ? 'Included' : fmt(i.total)}</td>
    </tr>`;
  }).join('');

  const services = [
    q.delivery_required ? ['Delivery', q.delivery_address || (customerAddr ? `To: ${customerAddr}` : 'To the customer’s address on file'), sum.delivery] : null,
    q.pickup_required ? ['Pickup', 'Collection of the equipment from the customer at the end of the rental', sum.pickup] : null,
    q.operator_required ? ['Operator', 'Trained operator provided to run the equipment', sum.operator] : null,
  ].filter(Boolean);
  const servicesTable = services.length ? `${section('Additional Services')}
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        ${services.map(([name, desc, amt]) => `<tr><td style="${cell}"><strong>${name}</strong><br><span style="color:#888;font-size:11px">${desc}</span></td><td style="${cell};text-align:right;font-weight:600">${fmt(amt)}</td></tr>`).join('')}
      </table>` : '';

  const line = (label, value, style = '') => `<tr><td style="padding:3px 0;${style}">${label}</td><td style="text-align:right;${style}">${value}</td></tr>`;
  const summaryRows = [
    line('Rental Fees (estimated)', fmt(sum.rental_fees)),
    sum.discount > 0 ? line('Discount', `-${fmt(sum.discount)}`, `color:${BRAND.green}`) : '',
    line('Sales Tax', fmt(sum.tax)),
    q.delivery_required ? line('Delivery', fmt(sum.delivery)) : '',
    q.pickup_required ? line('Pickup', fmt(sum.pickup)) : '',
    q.operator_required ? line('Operator', fmt(sum.operator)) : '',
    sum.deposit_waived
      ? line('Refundable Deposit', sum.deposit_waived_reason === 'credit' ? 'Not required — credit account' : 'Waived — operator provided')
      : line('Refundable Deposit', fmt(sum.deposit)),
  ].join('');

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Rental Quotation ${q.quote_number}</title>
${print ? PRINT_PAGE_STYLE : ''}
</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table class="page-wrap" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table class="page" width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${storeName}</div>
      ${storeAddr ? `<div style="color:#ffffff;font-size:12px;margin-top:4px">${storeAddr}</div>` : ''}
      ${storePhone ? `<div style="color:#ffffff;font-size:12px">${storePhone}</div>` : ''}
    </td></tr>
    <tr><td style="padding:20px 24px">
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:16px">
        <tr>
          <td style="vertical-align:top">
            <div style="font-size:20px;font-weight:700;color:${BRAND.black}">RENTAL QUOTATION</div>
            <div style="font-size:13px;color:#888;margin-top:2px">${q.quote_number}</div>
          </td>
          <td style="vertical-align:top;text-align:right;font-size:13px;color:#444">
            <div><strong>Date:</strong> ${fmtDate(q.created_at)}</div>
            ${q.branch_name ? `<div><strong>Branch:</strong> ${q.branch_name}</div>` : ''}
            ${q.created_by_name ? `<div><strong>Prepared By:</strong> ${esc(q.created_by_name)}</div>` : ''}
          </td>
        </tr>
      </table>
      ${q.customer_name ? `<div style="background:#f9fafb;border:1px solid #e8e8e8;border-radius:6px;padding:12px;margin-bottom:12px;font-size:13px">
        <strong>Customer:</strong><br>${q.customer_name}${q.customer_number ? ` (${q.customer_number})` : ''}${customerAddr ? `<br>${customerAddr}` : ''}${q.customer_phone ? `<br>${q.customer_phone}` : ''}${q.customer_email ? `<br>${q.customer_email}` : ''}
      </div>` : ''}
      ${shipToHtml(q, 'background:#f9fafb;border:1px solid #e8e8e8;border-radius:6px;padding:12px;margin-bottom:16px;font-size:13px')}
      ${period ? `<div style="background:#f9fafb;border:1px solid #e8e8e8;border-left:4px solid ${BRAND.green};border-radius:6px;padding:12px;font-size:13px">
        <strong>Rental Period:</strong> ${period.start.toLocaleDateString(undefined, { timeZone: 'UTC' })} – ${period.due.toLocaleDateString(undefined, { timeZone: 'UTC' })} (${period.days} day${period.days === 1 ? '' : 's'})<br>
        <strong>Return Due:</strong> ${period.due.toLocaleDateString(undefined, { timeZone: 'UTC' })}${equipmentAt ? `<br>
        <strong>Equipment At:</strong> ${esc(equipmentAt)}` : ''}
      </div>` : ''}
      ${section('Rental Items')}
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb">
          <th style="${th};text-align:left">SKU</th>
          <th style="${th};text-align:left">Item</th>
          <th style="${th};text-align:center">Qty</th>
          <th style="${th};text-align:right">Est. Rental Fee</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${servicesTable}
      ${section('Quote Summary')}
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444">
        ${summaryRows}
        <tr><td colspan="2"><hr style="border:none;border-top:2px solid #111;margin:8px 0"></td></tr>
        <tr><td style="font-size:16px;font-weight:700;color:${BRAND.black}">TOTAL DUE AT CHECKOUT</td><td style="font-size:16px;font-weight:700;color:${BRAND.black};text-align:right">${fmt(sum.total)}</td></tr>
      </table>
      ${currencyNoteHtml(sum.total)}
      <div style="margin-top:16px;padding:10px 12px;background:#f9fafb;border:1px solid #e8e8e8;border-radius:6px;font-size:12px;color:#555;line-height:1.5">
        ${sum.deposit_waived ? '' : `The refundable deposit (${fmt(sum.deposit)}) is returned when the equipment comes back on time and in the condition it went out; late return or damage charges are deducted from it.<br>`}
        Rental fees are estimated for the period shown and are finalized at checkout based on the actual checkout time and return due date.
      </div>
      ${q.notes ? `<div style="margin-top:12px;font-size:13px;color:#444"><strong>Notes:</strong> ${q.notes}</div>` : ''}
      <div style="text-align:center;margin-top:20px;font-size:13px;color:#666;font-style:italic">${footer}</div>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

// Send transaction receipt
router.post('/send-receipt/:id', requireAuth, async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });

  try {
    const { rows: [tx] } = await db.execute({ sql: `SELECT t.*, c.first_name || ' ' || c.last_name as customer_name, ${BILL_TO_COLS},
      e.first_name || ' ' || e.last_name as employee_name, cbe.first_name || ' ' || cbe.last_name as created_by_name,
      b.name as branch_name, b.address as branch_address, b.city as branch_city,
      b.state as branch_state, b.zip as branch_zip, b.phone as branch_phone,
      q.id as source_quote_id, q.quote_number as source_quote_number,
      CASE WHEN ra.checkout_transaction_id = t.id THEN 'checkout' WHEN ra.settlement_transaction_id = t.id THEN 'settlement' END as rental_role,
      ra.quotation_id as rental_quotation_id, ra.customer_po_number as rental_po_number, CASE WHEN ra.delivery_required = 1 THEN ra.delivery_address END as rental_ship_to
      FROM transactions t
      LEFT JOIN customers c ON t.customer_id = c.id
      LEFT JOIN employees e ON t.employee_id = e.id
      LEFT JOIN employees cbe ON cbe.id = COALESCE(t.created_by, t.employee_id)
      LEFT JOIN branches b ON t.branch_id = b.id
      LEFT JOIN quotations q ON q.converted_to_tx = t.id
      LEFT JOIN rental_agreements ra ON ra.checkout_transaction_id = t.id OR ra.settlement_transaction_id = t.id
      WHERE t.id = ?`, args: [req.params.id] });
    if (!tx) return res.status(404).json({ error: 'Transaction not found' });
    const { rows: items } = await db.execute({ sql: 'SELECT * FROM transaction_items WHERE transaction_id = ?', args: [req.params.id] });
    tx.items = items;
    if ((items[0]?.sku || '').startsWith('LAYAWAY-')) tx.layaway = await layawayForTransaction(tx.id);

    const s = await getSettings();
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `${receiptDocTitle(tx)} - ${tx.transaction_number} from ${s.store_name || 'Our Store'}`,
        ...(await documentEmailContent(req.body.as_pdf, s, receiptPdfModel(tx, s), buildReceiptHtml(tx, s))),
      });
      res.json({ success: true, message: `${receiptDocTitle(tx)} sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Send a void receipt for a voided transaction
router.post('/send-void-receipt/:id', requireAuth, async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });
  try {
    const { rows: [tx] } = await db.execute({ sql: `SELECT t.*, c.first_name || ' ' || c.last_name as customer_name,
      ve.first_name || ' ' || ve.last_name as voided_by_name,
      b.name as branch_name, b.address as branch_address, b.city as branch_city,
      b.state as branch_state, b.zip as branch_zip, b.phone as branch_phone
      FROM transactions t
      LEFT JOIN customers c ON t.customer_id = c.id
      LEFT JOIN branches b ON t.branch_id = b.id
      LEFT JOIN employees ve ON t.voided_by = ve.id
      WHERE t.id = ?`, args: [req.params.id] });
    if (!tx) return res.status(404).json({ error: 'Transaction not found' });
    if (tx.status !== 'voided') return res.status(400).json({ error: 'Transaction is not voided' });
    const { rows: items } = await db.execute({ sql: 'SELECT * FROM transaction_items WHERE transaction_id = ?', args: [req.params.id] });
    tx.items = items;

    const s = await getSettings();
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `Void Receipt - ${tx.transaction_number} from ${s.store_name || 'Our Store'}`,
        html: buildVoidReceiptHtml(tx, s),
      });
      res.json({ success: true, message: `Void receipt sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Send a return receipt
router.post('/send-return-receipt/:id', requireAuth, async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });
  try {
    const { rows: [ret] } = await db.execute({ sql: `SELECT r.*, t.currency, t.exchange_rate, t.transaction_number as original_transaction_number,
      (SELECT created_at FROM exchange_conversions ec WHERE ec.return_id = r.id) as converted_at,
      (SELECT reason FROM exchange_conversions ec WHERE ec.return_id = r.id) as converted_reason,
      (SELECT e2.first_name || ' ' || e2.last_name FROM exchange_conversions ec JOIN employees e2 ON e2.id = ec.override_by WHERE ec.return_id = r.id) as converted_authorized_by,
      (SELECT created_at FROM credit_note_refunds cnr WHERE cnr.return_id = r.id) as cn_refunded_at,
      (SELECT payment_number FROM credit_note_refunds cnr WHERE cnr.return_id = r.id) as cn_refunded_number,
      (SELECT reason FROM credit_note_refunds cnr WHERE cnr.return_id = r.id) as cn_refunded_reason,
      c.first_name || ' ' || c.last_name as customer_name,
      e.first_name || ' ' || e.last_name as employee_name,
      oe.first_name || ' ' || oe.last_name as override_by_name,
      b.name as branch_name, b.address as branch_address, b.city as branch_city, b.state as branch_state, b.zip as branch_zip, b.phone as branch_phone
      FROM returns r
      LEFT JOIN transactions t ON r.original_transaction_id = t.id
      LEFT JOIN customers c ON r.customer_id = c.id
      LEFT JOIN employees e ON r.employee_id = e.id
      LEFT JOIN employees oe ON r.override_by = oe.id
      LEFT JOIN branches b ON r.branch_id = b.id
      WHERE r.id = ?`, args: [req.params.id] });
    if (!ret) return res.status(404).json({ error: 'Return not found' });
    const { rows: items } = await db.execute({ sql: 'SELECT * FROM return_items WHERE return_id = ?', args: [req.params.id] });
    ret.items = items;

    const s = await getSettings();
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `Return Receipt - ${ret.return_number} from ${s.store_name || 'Our Store'}`,
        html: buildReturnReceiptHtml(ret, s),
      });
      res.json({ success: true, message: `Return receipt sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Email a cash customer's Credit Statement (the Available Credit box's Email).
router.post('/send-credit-statement/:id', requireAuth, async (req, res) => {
  const to = String(req.body.to || '').trim();
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });
  try {
    const { customerCredits } = require('./customers');
    const { rows: [c] } = await db.execute({ sql: 'SELECT id, first_name, last_name, customer_number FROM customers WHERE id = ?', args: [req.params.id] });
    const data = c && await customerCredits(c.id);
    if (!data) return res.status(404).json({ error: 'Customer not found' });
    if (data.is_credit_account) return res.status(400).json({ error: 'Credit accounts get a statement from Accounts, not a credit statement' });
    if (!data.notes.length) return res.status(400).json({ error: 'This customer has no credit notes' });
    const s = await getSettings();
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `Credit Statement from ${s.store_name || 'Our Store'} — ${fmt(data.available)} available`,
        html: buildCreditStatementHtml(c, data, s),
      });
      res.json({ success: true, message: `Credit statement sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Email a customer account payment receipt.
router.post('/send-payment-receipt/:id', requireAnyPermission('transactions', 'pos_receive_payment'), async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });
  try {
    const p = await paymentReceipt(req.params.id);
    if (!p || (req.employee?.is_salesperson && p.employee_id !== req.employee.id)) return res.status(404).json({ error: 'Payment not found' });
    const s = await getSettings();
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `Payment Receipt - ${p.payment_number} from ${s.store_name || 'Our Store'}`,
        html: buildPaymentReceiptHtml(p, s),
      });
      res.json({ success: true, message: `Payment receipt sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Send a rental cancellation receipt
router.post('/send-cancellation-receipt/:id', requireAuth, async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });
  try {
    const { rows: [agreement] } = await db.execute({ sql: `SELECT ra.*, c.first_name || ' ' || c.last_name as customer_name,
      b.name as branch_name,
      ce.first_name || ' ' || ce.last_name as cancelled_by_name,
      co.transaction_number as checkout_transaction_number, co.payment_method as checkout_payment_method, co.total as checkout_total
      FROM rental_agreements ra
      LEFT JOIN customers c ON ra.customer_id = c.id
      LEFT JOIN branches b ON ra.branch_id = b.id
      LEFT JOIN employees ce ON ra.cancelled_by = ce.id
      LEFT JOIN transactions co ON ra.checkout_transaction_id = co.id
      WHERE ra.id = ?`, args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Rental agreement not found' });
    if (agreement.status !== 'cancelled') return res.status(400).json({ error: 'Rental agreement is not cancelled' });
    const { rows: items } = await db.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE agreement_id = ?', args: [req.params.id] });
    agreement.items = items;

    const s = await getSettings();
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `Rental Cancellation - ${agreement.agreement_number} from ${s.store_name || 'Our Store'}`,
        html: buildCancellationReceiptHtml(agreement, s),
      });
      res.json({ success: true, message: `Cancellation receipt sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Send the comprehensive rental agreement summary — checkout through return
// through however the deposit was settled. Mirrors GET
// /rentals/agreements/:id's joins (routes/rentals.js) so the emailed copy
// carries the same fields the in-app print view reads.
router.post('/send-rental-summary/:id', requireAuth, async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });
  try {
    const { rows: [agreement] } = await db.execute({ sql: `SELECT ra.*, c.first_name || ' ' || c.last_name as customer_name, ${BILL_TO_COLS},
      b.name as branch_name, b.address as branch_address, b.city as branch_city, b.state as branch_state, b.zip as branch_zip, b.phone as branch_phone,
      co.payment_method as checkout_payment_method, co.subtotal as checkout_subtotal, co.tax_amount as checkout_tax_amount, co.discount_amount as checkout_discount_amount, co.total as checkout_total, co.created_at as checkout_created_at,
      se.total as settlement_total, se.payment_method as settlement_payment_method, se.amount_tendered as settlement_amount_tendered, se.change_amount as settlement_change_amount, se.created_at as settlement_created_at,
      (ra.damage_fee_total + ra.duration_adjustment_total - ra.deposit_total + ra.tax_adjustment_total + ra.service_adjustment_total) as balance_due,
      ise.first_name || ' ' || ise.last_name as issue_security_employee_name,
      ime.first_name || ' ' || ime.last_name as issue_manager_name,
      rse.first_name || ' ' || rse.last_name as return_security_employee_name,
      rde.first_name || ' ' || rde.last_name as return_driver_employee_name,
      cne.first_name || ' ' || cne.last_name as credit_note_issued_by_name,
      dre.first_name || ' ' || dre.last_name as deposit_return_recorded_by_name
      FROM rental_agreements ra
      LEFT JOIN customers c ON ra.customer_id = c.id
      LEFT JOIN branches b ON ra.branch_id = b.id
      LEFT JOIN transactions co ON ra.checkout_transaction_id = co.id
      LEFT JOIN transactions se ON ra.settlement_transaction_id = se.id
      LEFT JOIN employees ise ON ra.issue_security_employee_id = ise.id
      LEFT JOIN employees ime ON ra.issue_manager_id = ime.id
      LEFT JOIN employees rse ON ra.return_security_employee_id = rse.id
      LEFT JOIN employees rde ON ra.return_driver_employee_id = rde.id
      LEFT JOIN employees cne ON ra.credit_note_issued_by = cne.id
      LEFT JOIN employees dre ON ra.deposit_return_recorded_by = dre.id
      WHERE ra.id = ?`, args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Rental agreement not found' });
    const { rows: items } = await db.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE agreement_id = ?', args: [req.params.id] });
    agreement.items = attachRateBasis(items, rentalWindow(agreement.checkout_created_at || new Date(), agreement.due_date));

    const s = await getSettings();
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `Rental Tax Invoice - ${agreement.agreement_number} from ${s.store_name || 'Our Store'}`,
        // Signatures are login-only on this server — embed them in the email
        // (or, as a PDF, read straight from disk by lib/documentPdf.js).
        ...(await documentEmailContent(req.body.as_pdf, s, rentalSummaryPdfModel(agreement, s), inlineProtectedImages(buildRentalSummaryHtml(agreement, s)))),
      });
      res.json({ success: true, message: `Rental tax invoice sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Send the rental tax invoice — always the checkout transaction, same as
// printRentalInvoice() in public/js/rentals.js, so the item(s) rented and
// pricing come from a real product line rather than a settlement's
// duration-adjustment/deposit lines. Issue and Return signatures (whichever
// are on file) are pulled from the agreement itself either way.
router.post('/send-rental-invoice/:id', requireAuth, async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });
  try {
    const { rows: [agreement] } = await db.execute({ sql: `SELECT ra.*, c.first_name || ' ' || c.last_name as customer_name, c.email as customer_email, ${BILL_TO_COLS},
      b.name as branch_name,
      ise.first_name || ' ' || ise.last_name as issue_security_employee_name,
      ime.first_name || ' ' || ime.last_name as issue_manager_name,
      rse.first_name || ' ' || rse.last_name as return_security_employee_name,
      rde.first_name || ' ' || rde.last_name as return_driver_employee_name
      FROM rental_agreements ra
      LEFT JOIN customers c ON ra.customer_id = c.id
      LEFT JOIN branches b ON ra.branch_id = b.id
      LEFT JOIN employees ise ON ra.issue_security_employee_id = ise.id
      LEFT JOIN employees ime ON ra.issue_manager_id = ime.id
      LEFT JOIN employees rse ON ra.return_security_employee_id = rse.id
      LEFT JOIN employees rde ON ra.return_driver_employee_id = rde.id
      WHERE ra.id = ?`, args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Rental agreement not found' });
    if (!agreement.checkout_transaction_id) return res.status(400).json({ error: 'This rental has not been checked out yet' });
    const { rows: items } = await db.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE agreement_id = ?', args: [req.params.id] });
    agreement.items = items;

    const { rows: [tx] } = await db.execute({ sql: `SELECT t.*, b.address as branch_address, b.city as branch_city, b.state as branch_state, b.zip as branch_zip, b.phone as branch_phone, e.first_name || ' ' || e.last_name as employee_name, cbe.first_name || ' ' || cbe.last_name as created_by_name
      FROM transactions t LEFT JOIN branches b ON t.branch_id = b.id LEFT JOIN employees e ON t.employee_id = e.id LEFT JOIN employees cbe ON cbe.id = COALESCE(t.created_by, t.employee_id) WHERE t.id = ?`, args: [agreement.checkout_transaction_id] });
    if (!tx) return res.status(404).json({ error: 'Checkout transaction not found' });
    const { rows: txItems } = await db.execute({ sql: 'SELECT * FROM transaction_items WHERE transaction_id = ?', args: [agreement.checkout_transaction_id] });
    tx.items = txItems;

    const s = await getSettings();
    const origin = `${req.protocol}://${req.get('host')}`;
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `Rental Agreement - ${agreement.agreement_number} from ${s.store_name || 'Our Store'}`,
        // Signatures are login-only on this server — embed them in the email
        // (or, as a PDF, read straight from disk by lib/documentPdf.js).
        ...(await documentEmailContent(req.body.as_pdf, s, rentalInvoicePdfModel(agreement, tx, s), inlineProtectedImages(buildRentalInvoiceHtml(agreement, tx, s, origin)))),
      });
      res.json({ success: true, message: `Rental agreement sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

async function loadQuoteForDocument(id) {
  const { rows: [q] } = await db.execute({ sql: `SELECT q.*, c.first_name || ' ' || c.last_name as customer_name,
    c.customer_number, c.customer_type, c.email as customer_email, c.phone as customer_phone,
    c.address as customer_address, c.city as customer_city, c.state as customer_state, c.zip as customer_zip,
    b.name as branch_name, b.address as branch_address, b.city as branch_city, b.state as branch_state, b.zip as branch_zip, b.phone as branch_phone,
    e.first_name || ' ' || e.last_name as employee_name,
    ce.first_name || ' ' || ce.last_name as created_by_name,
    ae.first_name || ' ' || ae.last_name as approved_by_name
    FROM quotations q
    LEFT JOIN customers c ON q.customer_id = c.id
    LEFT JOIN branches b ON q.branch_id = b.id
    LEFT JOIN employees e ON q.employee_id = e.id
    LEFT JOIN employees ce ON ce.id = COALESCE(q.original_employee_id, q.employee_id)
    LEFT JOIN employees ae ON q.approved_by = ae.id
    WHERE q.id = ?`, args: [id] });
  if (!q) return null;
  const { rows: items } = await db.execute({ sql: 'SELECT qi.*, rb.name AS rental_branch_name FROM quotation_items qi LEFT JOIN branches rb ON rb.id = qi.rental_branch_id WHERE qi.quote_id = ? ORDER BY qi.id', args: [id] });
  q.items = items;
  await attachProjectDeposit(db, q);
  if (q.quote_type === 'rental') {
    await attachRentalRates(db, q.items);
    for (const i of q.items) i.rate_plan = q.rate_plan;
    attachRateBasis(q.items, rentalWindow(q.created_at, q.due_date));
  }
  return q;
}

// Quotation print preview — opened directly in a browser tab (Print on the
// quote view), same shared-template pattern as work-order-preview, so the
// printed letter-size copy matches the emailed one.
router.get('/quote-preview/:id', requireAuth, async (req, res) => {
  try {
    const q = await loadQuoteForDocument(req.params.id);
    if (!q) return res.status(404).send('<p>Quotation not found</p>');
    if (q.quote_type === 'special_project') {
      const perms = req.employee && req.employee.permissions;
      if (!req.apiKey && !can(perms, 'special_projects') && !can(perms, 'special_projects_approve')) return res.status(403).send('<p>Missing permission: special_projects</p>');
    }
    const s = await getSettings();
    res.setHeader('Content-Type', 'text/html');
    // Lets App.printQuoteLetter tell the real document apart from any other
    // HTML (e.g. the SPA shell an outdated server returns for this path).
    res.setHeader('X-Pos-Document', 'quotation');
    res.send(q.quote_type === 'rental' ? buildRentalQuoteHtml(q, s, { print: true }) : buildQuoteHtml(q, s, { print: true }));
  } catch(e) { res.status(500).send(`<p>Error: ${e.message}</p>`); }
});

// Send quotation
router.post('/send-quote/:id', requireAuth, async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });

  try {
    const q = await loadQuoteForDocument(req.params.id);
    if (!q) return res.status(404).json({ error: 'Quotation not found' });
    const isRental = q.quote_type === 'rental';

    const s = await getSettings();
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `${isRental ? 'Rental Quotation' : 'Quotation'} ${q.quote_number} from ${s.store_name || 'Our Store'}`,
        // An approved Special Project's signature is a login-only image — embed it.
        ...(await documentEmailContent(req.body.as_pdf, s, isRental ? rentalQuotePdfModel(q, s) : quotePdfModel(q, s), isRental ? buildRentalQuoteHtml(q, s) : inlineProtectedImages(buildQuoteHtml(q, s)))),
      });

      // Auto-mark as sent if still in draft. A Special Project draft stays a
      // draft: it still needs approving before it can be sent or converted.
      if (q.status === 'draft' && q.quote_type !== 'special_project') {
        await db.execute({ sql: "UPDATE quotations SET status = 'sent' WHERE id = ?", args: [q.id] });
      }

      res.json({ success: true, message: `Quotation sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

function buildGrnHtml(po, s) {
  const storeName = s.store_name || 'My Store';
  const storeAddr = s.store_address || '';
  const storePhone = s.store_phone || '';

  const rows = (po.items || []).map(i => {
    const damaged = i.quantity_damaged || 0;
    const good = (i.quantity_received || 0) - damaged;
    return `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${orderLineUnit(i).name}${i.item_type === 'service' ? ' <span style="color:#888;font-size:11px">(service)</span>' : ''}<br><span style="color:#888;font-size:11px">${i.sku || ''}</span>${i.notes ? `<div style="color:#555;font-size:11px;margin-top:2px">${i.notes}</div>` : ''}${poLineChangeNote(i, po.items) ? `<div style="color:#b45309;font-size:11px;margin-top:2px">${esc(poLineChangeNote(i, po.items))}</div>` : ''}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:center">${i.quantity_ordered}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:center">${orderLineUnit(i).unit}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:center">${i.quantity_received || 0}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:center;${damaged > 0 ? 'color:#dc2626;font-weight:600' : ''}">${damaged}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:center;font-weight:600">${good}</td>
    </tr>`;
  }).join('');

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Goods Received Note ${po.po_number}</title></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${storeName}</div>
      ${storeAddr ? `<div style="color:#ffffff;font-size:12px;margin-top:4px">${storeAddr}</div>` : ''}
      ${storePhone ? `<div style="color:#ffffff;font-size:12px">${storePhone}</div>` : ''}
    </td></tr>
    <tr><td style="padding:20px 24px">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:16px">
        <div>
          <div style="font-size:20px;font-weight:700;color:${BRAND.black}">GOODS RECEIVED NOTE</div>
          <div style="font-size:13px;color:#888;margin-top:2px">${po.po_number}</div>
        </div>
        <div style="text-align:right;font-size:13px;color:#444">
          <div><strong>Date:</strong> ${fmtDate(new Date())}</div>
          ${po.branch_name ? `<div><strong>Branch:</strong> ${po.branch_name}</div>` : ''}
        </div>
      </div>
      ${po.supplier_name ? `<div style="background:#f9fafb;border:1px solid #e8e8e8;border-radius:6px;padding:12px;margin-bottom:16px;font-size:13px">
        <strong>Supplier:</strong><br>${po.supplier_name}${po.supplier_contact ? `<br>${po.supplier_contact}` : ''}${po.supplier_email ? `<br>${po.supplier_email}` : ''}
      </div>` : ''}
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb">
          <th style="padding:8px;text-align:left;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Item</th>
          <th style="padding:8px;text-align:center;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Ordered</th>
          <th style="padding:8px;text-align:center;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Unit</th>
          <th style="padding:8px;text-align:center;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Received</th>
          <th style="padding:8px;text-align:center;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Damaged</th>
          <th style="padding:8px;text-align:center;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Good</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${po.notes ? `<div style="margin-top:16px;font-size:13px;color:#444"><strong>Notes:</strong> ${po.notes}</div>` : ''}
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

// Shared by the approved-PO print preview and the email-it action below —
// same absolute-URL-for-the-signature reasoning as buildRentalInvoiceHtml: a
// locally-stored (non-Cloudinary) /uploads/... signature path only resolves
// against this server's own origin, which an email client can't infer on
// its own, so both callers pass the request's real origin.
function buildApprovedPoHtml(po, s, origin, { print = false } = {}) {
  const storeName = s.store_name || 'My Store';
  const storeAddr = s.store_address || '';
  const storePhone = s.store_phone || '';
  // A PO in another currency shows its amounts in that currency
  const pfmt = n => (po.currency ? `${po.currency} ` : '') + fmt(n);
  const absUrl = (path) => !path ? null : (/^https?:\/\//.test(path) ? path : (origin ? `${origin}${path}` : path));

  const rows = (po.items || []).map(i => `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${orderLineUnit(i).name}${i.item_type === 'service' ? ' <span style="color:#888;font-size:11px">(service)</span>' : ''}<br><span style="color:#888;font-size:11px">${i.sku || ''}</span>${i.notes ? `<div style="color:#555;font-size:11px;margin-top:2px">${i.notes}</div>` : ''}${i.product_url ? `<div style="font-size:11px;margin-top:2px;word-break:break-all"><a href="${i.product_url}" style="color:#2563eb">${i.product_url}</a></div>` : ''}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:center">${i.quantity_ordered}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:center">${orderLineUnit(i).unit}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right">${pfmt(i.unit_cost)}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right">${i.vendor_discount > 0 ? `−${pfmt(i.vendor_discount)}${i.vendor_discount_percent != null ? ` (${i.vendor_discount_percent}%)` : ''}` : '—'}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right">${i.tax_option === 'local' ? `GCT ${i.tax_rate}%` : 'No tax'}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right;font-weight:600">${pfmt(i.total)}</td>
    </tr>`).join('');
  const discounts = (po.items || []).reduce((sum, i) => sum + (Number(i.vendor_discount) || 0), 0);

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Purchase Order ${po.po_number}</title>
${print ? PRINT_PAGE_STYLE : ''}
</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table class="page-wrap" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table class="page" width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${storeName}</div>
      ${storeAddr ? `<div style="color:#ffffff;font-size:12px;margin-top:4px">${storeAddr}</div>` : ''}
      ${storePhone ? `<div style="color:#ffffff;font-size:12px">${storePhone}</div>` : ''}
    </td></tr>
    <tr><td style="padding:20px 24px">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:16px">
        <div>
          <div style="font-size:20px;font-weight:700;color:${BRAND.black}">PURCHASE ORDER</div>
          <div style="font-size:13px;color:#888;margin-top:2px">${po.po_number}</div>
          ${poUnapprovedLabel(po) ? `<div style="display:inline-block;margin-top:6px;padding:3px 8px;border:2px solid #dc2626;color:#dc2626;font-size:12px;font-weight:700;letter-spacing:.5px">${poUnapprovedLabel(po)}</div>` : ''}
        </div>
        <div style="text-align:right;font-size:13px;color:#444">
          <div><strong>Approved:</strong> ${po.approved_at ? fmtDate(po.approved_at) : '—'}</div>
          ${po.branch_name ? `<div><strong>Branch:</strong> ${po.branch_name}</div>` : ''}
          ${po.vendor_order_number ? `<div><strong>Vendor Order #:</strong> ${po.vendor_order_number}</div>` : ''}
          ${po.currency ? `<div><strong>Currency:</strong> ${po.currency}</div>` : ''}
        </div>
      </div>
      ${po.supplier_name ? `<div style="background:#f9fafb;border:1px solid #e8e8e8;border-radius:6px;padding:12px;margin-bottom:16px;font-size:13px">
        <strong>Supplier:</strong><br>${po.supplier_name}${po.supplier_contact ? `<br>${po.supplier_contact}` : ''}${po.supplier_email ? `<br>${po.supplier_email}` : ''}
      </div>` : ''}
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb">
          <th style="padding:8px;text-align:left;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Item</th>
          <th style="padding:8px;text-align:center;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Qty</th>
          <th style="padding:8px;text-align:center;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Unit</th>
          <th style="padding:8px;text-align:right;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Unit Cost</th>
          <th style="padding:8px;text-align:right;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Discount</th>
          <th style="padding:8px;text-align:right;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Tax</th>
          <th style="padding:8px;text-align:right;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Total</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div style="text-align:right;margin-top:10px;font-size:13px;color:#444;line-height:1.7">
        ${discounts > 0 ? `<div>Vendor discounts: −${pfmt(discounts)}</div>` : ''}
        <div>Subtotal: ${pfmt(po.subtotal)}</div>
        <div>GCT: ${pfmt(po.tax_amount)}</div>
      </div>
      <div style="text-align:right;font-size:15px;font-weight:700;color:${BRAND.black}">Total: ${pfmt(po.total)}</div>
      ${po.notes ? `<div style="margin-top:16px;font-size:13px;color:#444"><strong>Notes:</strong> ${po.notes}</div>` : ''}
      ${po.approval_signature ? `
      <!-- Approver's signature, bottom right. Nested tables (not flex/float) so
           email clients keep it on the right. -->
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:24px;border-top:1px solid #e8e8e8">
        <tr><td align="right" style="padding-top:16px">
          <table cellpadding="0" cellspacing="0" style="width:240px"><tr><td style="text-align:left">
            <div style="font-size:10px;font-weight:bold;text-transform:uppercase;color:#888;margin-bottom:6px">Approved By</div>
            <img src="${absUrl(po.approval_signature)}" style="max-height:60px;max-width:220px;display:block" />
            <div style="border-top:1px solid #333;margin-top:4px;padding-top:4px;font-size:12px;color:#555">${po.approved_by_name || ''}</div>
            ${po.approved_at ? `<div style="font-size:11px;color:#888">${fmtDateTime(po.approved_at)}</div>` : ''}
          </td></tr></table>
        </td></tr>
      </table>` : ''}
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

// Purchase order print preview — opened directly in a browser tab (Print
// button on the PO detail view), same shared-template pattern as
// statement-preview below. Requires the PO to already be approved (the
// document's whole point is showing that signature).
async function loadPoDocument(id) {
  const { rows: [po] } = await db.execute({ sql: `SELECT po.*, s.name as supplier_name, s.contact_name as supplier_contact, s.email as supplier_email,
    b.name as branch_name, ea.first_name || ' ' || ea.last_name as approved_by_name
    FROM purchase_orders po
    LEFT JOIN suppliers s ON po.supplier_id = s.id
    LEFT JOIN branches b ON po.branch_id = b.id
    LEFT JOIN employees ea ON po.approved_by = ea.id
    WHERE po.id = ?`, args: [id] });
  if (!po) return null;
  po.items = (await db.execute({ sql: 'SELECT * FROM purchase_order_items WHERE po_id = ? AND NOT (substitute_for_item_id IS NOT NULL AND quantity_ordered = 0 AND COALESCE(quantity_received, 0) = 0)', args: [id] })).rows;
  return po;
}

// A PO prints at any stage, but a copy that isn't an approved order says so
// across the top so it can't pass for one.
function poUnapprovedLabel(po) {
  if (po.status === 'cancelled') return 'CANCELLED';
  if (!po.approved_at) return `NOT APPROVED — ${po.status === 'sent' ? 'AWAITING APPROVAL' : String(po.status || 'draft').toUpperCase()}`;
  return null;
}

// ── Payment request (Payables > Payment Request > Print) ──────────────
// Vendor, what's being paid, total requested, who asked for it and where
// it stands in approval (with the approver's signature once approved).
const PAYMENT_REQUEST_STATUS = { draft: 'DRAFT — NOT SUBMITTED', submitted: 'AWAITING APPROVAL', approved: 'APPROVED — NOT YET PAID', rejected: 'REJECTED', paid: 'APPROVED & PAID', cancelled: 'CANCELLED' };
const PAYMENT_REQUEST_TYPE = { invoice: 'Invoice payment', quick: 'Quick payment (no invoice)', advance: 'Advance payment' };
const AP_METHODS = { cheque: 'Cheque', bank_transfer: 'Bank Transfer', cash: 'Cash', card: 'Card', other: 'Other', contra: 'Contra (offset)' };

function buildPaymentRequestHtml(r, s, origin) {
  const storeName = s.store_name || 'My Store';
  const absUrl = (p) => !p ? null : (/^https?:\/\//.test(p) ? p : `${origin}${p}`);
  const day = v => v ? fmtDate(v) : '—';
  const th = (label, align = 'left') => `<th style="padding:8px;text-align:${align};font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">${label}</th>`;
  const td = (v, align = 'left', extra = '') => `<td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:${align};${extra}">${v}</td>`;
  // Paid in a foreign currency: amounts in that currency, base value alongside.
  const reqAmt = (amount, fx) => r.currency ? `${esc(r.currency)} ${num2(fx)}<div style="font-size:11px;color:#888;font-weight:400">≈ ${fmt(amount)}</div>` : fmt(amount);
  let head, rows;
  if (r.request_type === 'invoice') {
    head = th('Bill #') + th('Vendor Invoice #') + th('Due') + th('Balance Owed', 'right') + th('Amount Requested', 'right');
    rows = r.lines.map(l => `<tr>${td(esc(l.bill_number || ''))}${td(esc(l.vendor_invoice_number || '—'))}${td(day(l.due_date))}${td(r.status === 'paid' ? '—' : `${fmt(l.bill_balance)}${l.bill_currency && Number(l.bill_rate) > 0 ? `<div style="font-size:11px;color:#888">${esc(l.bill_currency)} ${num2(l.bill_balance / l.bill_rate)}</div>` : ''}`, 'right')}${td(reqAmt(l.amount, l.amount_fx), 'right', 'font-weight:600')}</tr>`).join('');
  } else {
    head = th('Description') + th('Amount Requested', 'right');
    rows = r.lines.map(l => `<tr>${td(esc(l.description || ''))}${td(reqAmt(l.amount, l.amount_fx), 'right', 'font-weight:600')}</tr>`).join('');
  }
  const statusColor = { paid: '#15803d', approved: '#15803d', rejected: '#dc2626', cancelled: '#6b7280' }[r.status] || '#b45309';
  const vendorAddr = [r.supplier_address, [r.supplier_city, r.supplier_state, r.supplier_zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  const sigBox = (label, name, when, img) => `<td style="width:50%;vertical-align:bottom;padding:0 8px">
      ${img ? `<img src="${esc(absUrl(img))}" alt="Signature" style="max-height:56px;max-width:200px;display:block;margin-bottom:2px">` : '<div style="height:40px"></div>'}
      <div style="border-top:1px solid #111;padding-top:4px;font-size:12px;color:#444"><strong>${label}:</strong> ${name ? esc(name) : ''}${when ? ` · ${day(when)}` : ''}</div>
    </td>`;
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Payment Request ${esc(r.request_number)}</title>
${PRINT_PAGE_STYLE}
</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table class="page-wrap" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table class="page" width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${esc(storeName)}</div>
      ${s.store_address ? `<div style="color:#ffffff;font-size:12px;margin-top:4px">${esc(s.store_address)}</div>` : ''}
      ${s.store_phone ? `<div style="color:#ffffff;font-size:12px">${esc(s.store_phone)}</div>` : ''}
    </td></tr>
    <tr><td style="padding:20px 24px">
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:16px"><tr>
        <td style="vertical-align:top">
          <div style="font-size:20px;font-weight:700;color:${BRAND.black}">PAYMENT REQUEST</div>
          <div style="font-size:13px;color:#888;margin-top:2px">${esc(r.request_number)}</div>
          <div style="display:inline-block;margin-top:6px;padding:3px 8px;border:2px solid ${statusColor};color:${statusColor};font-size:12px;font-weight:700;letter-spacing:.5px">${PAYMENT_REQUEST_STATUS[r.status] || esc(r.status)}</div>
        </td>
        <td style="vertical-align:top;text-align:right;font-size:13px;color:#444;line-height:1.6">
          <div><strong>Requested:</strong> ${day(r.created_at)}</div>
          <div><strong>Type:</strong> ${PAYMENT_REQUEST_TYPE[r.request_type] || esc(r.request_type)}</div>
          <div><strong>Requested Payment Date:</strong> ${r.required_date ? day(r.required_date) : '—'}</div>
          <div><strong>Scheduled Payment Date:</strong> ${r.scheduled_date ? `${day(r.scheduled_date)}${r.scheduled_by_name ? ` <span style="color:#888">(${esc(r.scheduled_by_name)})</span>` : ''}` : '—'}</div>
          ${r.po_number ? `<div><strong>Purchase Order:</strong> ${esc(r.po_number)}</div>` : ''}
        </td>
      </tr></table>
      <div style="background:#f9fafb;border:1px solid #e8e8e8;border-radius:6px;padding:12px;margin-bottom:16px;font-size:13px;line-height:1.5">
        <strong>Vendor:</strong><br>${esc(r.supplier_name)}${r.supplier_number ? ` <span style="color:#888">(${esc(r.supplier_number)})</span>` : ''}
        ${vendorAddr ? `<br>${esc(vendorAddr)}` : ''}${r.supplier_phone ? `<br>${esc(r.supplier_phone)}` : ''}${r.supplier_email ? `<br>${esc(r.supplier_email)}` : ''}
        ${r.supplier_terms ? `<br><span style="color:#666">Terms: ${esc(r.supplier_terms)}</span>` : ''}
      </div>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb">${head}</tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div style="text-align:right;margin-top:10px;font-size:16px;font-weight:700;color:${BRAND.black}">Total Requested: ${r.currency ? `${esc(r.currency)} ${num2(r.amount_fx)}` : fmt(r.amount)}</div>
      ${r.currency ? `<div style="text-align:right;font-size:12px;color:#666">To be paid in ${esc(r.currency)} · ≈ ${fmt(r.amount)} at ${r.exchange_rate} per ${esc(r.currency)}</div>` : ''}
      ${r.notes ? `<div style="margin-top:14px;font-size:13px;color:#444"><strong>Purpose / Notes:</strong> ${esc(r.notes)}</div>` : ''}
      ${r.attachment_count ? `<div style="margin-top:6px;font-size:12px;color:#666">${r.attachment_count} supporting document${r.attachment_count === 1 ? '' : 's'} on file.</div>` : ''}
      ${r.status === 'rejected' ? `<div style="margin-top:14px;padding:10px 12px;border:1px solid #fecaca;background:#fef2f2;border-radius:6px;font-size:13px;color:#991b1b"><strong>Rejected</strong> by ${esc(r.rejected_by_name || '—')} on ${day(r.rejected_at)}: ${esc(r.rejection_reason || '')}</div>` : ''}
      ${r.status === 'cancelled' ? `<div style="margin-top:14px;padding:10px 12px;border:1px solid #e5e7eb;background:#f9fafb;border-radius:6px;font-size:13px;color:#444"><strong>Cancelled</strong> by ${esc(r.cancelled_by_name || '—')} on ${day(r.cancelled_at)}: ${esc(r.cancel_reason || '')}</div>` : ''}
      ${r.payment_id ? `<div style="margin-top:14px;padding:10px 12px;border:1px solid #bbf7d0;background:#f0fdf4;border-radius:6px;font-size:13px;color:#166534">
        <strong>Paid:</strong> ${esc(r.payment_number)} on ${day(r.payment_date)} by ${AP_METHODS[r.payment_method] || esc(r.payment_method)}${r.payment_reference ? ` · Ref ${esc(r.payment_reference)}` : ''}${r.paid_by_name ? ` · processed by ${esc(r.paid_by_name)}` : ''}${r.payment_status === 'void' ? ' <strong style="color:#dc2626">(payment since voided)</strong>' : ''}
      </div>` : ''}
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:36px"><tr>
        ${sigBox('Requested by', r.requested_by_name, r.created_at, null)}
        ${sigBox('Approved by', r.approved_by_name, r.approved_at, r.approval_signature)}
      </tr></table>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

router.get('/payment-request-preview/:id', requireAnyPermission('payables', 'payables_approve'), async (req, res) => {
  try {
    const { loadRequest } = require('./payment-requests');
    const r = await loadRequest(req.params.id);
    if (!r) return res.status(404).send('<p>Payment request not found</p>');
    const { rows: [sup] } = await db.execute({ sql: 'SELECT address, city, state, zip, phone, email, payment_terms FROM suppliers WHERE id = ?', args: [r.supplier_id] });
    Object.assign(r, { supplier_address: sup?.address, supplier_city: sup?.city, supplier_state: sup?.state, supplier_zip: sup?.zip, supplier_phone: sup?.phone, supplier_email: sup?.email, supplier_terms: sup?.payment_terms });
    const s = await getSettings();
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('X-Pos-Document', 'payment-request');
    res.send(buildPaymentRequestHtml(r, s, `${req.protocol}://${req.get('host')}`));
  } catch(e) { res.status(500).send(`<p>Error: ${esc(e.message)}</p>`); }
});

// ── Payment advice ─────────────────────────────────────────────────────
// What a vendor is told about a payment (Payables → payment → Payment
// Advice): when it was paid, how much and in what currency, the bank
// reference, and the invoices it paid — or, for a COD / advance payment still
// waiting for its invoice, the purchase order it's held against. One set of
// figures (paymentAdviceFigures) feeds the HTML preview and the PDF.
function paymentAdviceFigures(p) {
  const fx = !!p.currency;
  const money = (base, amtFx) => fx ? `${p.currency} ${num2(amtFx)}` : fmt(base);
  const rows = (p.allocations || []).map(a => ({
    invoice: a.vendor_invoice_number || a.bill_number,
    ourRef: a.bill_number,
    date: a.bill_date ? fmtDate(a.bill_date) : '',
    po: a.bill_po_number || '',
    amount: money(a.amount, a.amount_fx != null ? a.amount_fx : (Number(p.amount) > 0 ? a.amount * Number(p.amount_fx) / Number(p.amount) : 0)),
  }));
  const unapplied = p.status === 'posted' && Number(p.unapplied) > 0.005;
  const held = unapplied ? {
    label: p.po_number ? `Payment on purchase order ${p.po_number} — invoice to follow` : 'Payment on account — to be applied to your invoices',
    amount: money(p.unapplied, p.unapplied_fx),
  } : null;
  return { fx, paid: fx ? `${p.currency} ${num2(p.amount_fx)}` : fmt(p.amount), currency: p.currency || null, rows, held };
}

function buildPaymentAdviceHtml(p, s) {
  const f = paymentAdviceFigures(p);
  const storeName = s.store_name || 'My Store';
  const th = (label, align = 'left') => `<th style="padding:8px;text-align:${align};font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">${label}</th>`;
  const td = (v, align = 'left', extra = '') => `<td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:${align};${extra}">${v}</td>`;
  const vendorAddr = [p.supplier_address, [p.supplier_city, p.supplier_state, p.supplier_zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  const rows = f.rows.map(r => `<tr>${td(esc(r.invoice))}${td(esc(r.ourRef), 'left', 'color:#666')}${td(esc(r.date))}${td(esc(r.po || '—'))}${td(r.amount, 'right', 'font-weight:600')}</tr>`).join('')
    + (f.held ? `<tr>${td(esc(f.held.label), 'left', 'font-style:italic')}${td('')}${td('')}${td(esc(p.po_number || '—'))}${td(f.held.amount, 'right', 'font-weight:600')}</tr>` : '');
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Payment Advice ${esc(p.payment_number)}</title>
${PRINT_PAGE_STYLE}
</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table class="page-wrap" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table class="page" width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${esc(storeName)}</div>
      ${s.store_address ? `<div style="color:#ffffff;font-size:12px;margin-top:4px">${esc(s.store_address)}</div>` : ''}
      ${s.store_phone ? `<div style="color:#ffffff;font-size:12px">${esc(s.store_phone)}</div>` : ''}
    </td></tr>
    <tr><td style="padding:20px 24px">
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:16px"><tr>
        <td style="vertical-align:top">
          <div style="font-size:20px;font-weight:700;color:${BRAND.black}">PAYMENT ADVICE</div>
          <div style="font-size:13px;color:#888;margin-top:2px">${esc(p.payment_number)}</div>
          ${p.status === 'void' ? `<div style="display:inline-block;margin-top:6px;padding:3px 8px;border:2px solid #dc2626;color:#dc2626;font-size:12px;font-weight:700">VOID</div>` : ''}
        </td>
        <td style="vertical-align:top;text-align:right;font-size:13px;color:#444;line-height:1.6">
          <div><strong>Payment Date:</strong> ${fmtDate(p.payment_date)}</div>
          <div><strong>Method:</strong> ${AP_METHODS[p.method] || esc(p.method)}</div>
          ${p.reference ? `<div><strong>${p.method === 'cheque' ? 'Cheque #' : 'Bank Reference'}:</strong> ${esc(p.reference)}</div>` : ''}
          ${p.request_number ? `<div><strong>Our Ref:</strong> ${esc(p.request_number)}</div>` : ''}
        </td>
      </tr></table>
      <div style="background:#f9fafb;border:1px solid #e8e8e8;border-radius:6px;padding:12px;margin-bottom:16px;font-size:13px;line-height:1.5">
        <strong>Paid to:</strong><br>${esc(p.supplier_name)}${p.supplier_number ? ` <span style="color:#888">(${esc(p.supplier_number)})</span>` : ''}
        ${vendorAddr ? `<br>${esc(vendorAddr)}` : ''}
      </div>
      <div style="font-size:16px;margin-bottom:14px">Amount paid: <strong>${f.paid}</strong>${f.currency ? ` <span style="font-size:12px;color:#666">(${esc(f.currency)})</span>` : ''}</div>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb">${th('Your Invoice #')}${th('Our Ref')}${th('Invoice Date')}${th('PO #')}${th('Amount Paid', 'right')}</tr></thead>
        <tbody>${rows || `<tr>${td('—')}${td('')}${td('')}${td('')}${td('')}</tr>`}</tbody>
      </table>
      <div style="text-align:right;margin-top:10px;font-size:16px;font-weight:700;color:${BRAND.black}">Total Paid: ${f.paid}</div>
      <div style="margin-top:18px;font-size:12px;color:#666">Please contact us quoting ${esc(p.payment_number)} with any questions about this payment.</div>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

function paymentAdvicePdfModel(p, s) {
  const f = paymentAdviceFigures(p);
  const vendorAddr = [p.supplier_address, [p.supplier_city, p.supplier_state, p.supplier_zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return {
    store: pdfStore(s),
    title: p.status === 'void' ? 'PAYMENT ADVICE - VOID' : 'PAYMENT ADVICE', number: p.payment_number,
    meta: [['Payment Date', pdfDate(p.payment_date)], ['Method', AP_METHODS[p.method] || p.method], [p.method === 'cheque' ? 'Cheque #' : 'Bank Reference', p.reference], ['Our Ref', p.request_number], ['Currency', f.currency]],
    party: { label: 'Paid To', lines: [p.supplier_name, vendorAddr], boldFirst: true },
    tables: [{
      columns: [{ label: 'Your Invoice #', width: 1.6 }, { label: 'Our Ref', width: 1.2 }, { label: 'Invoice Date', width: 1.2 }, { label: 'PO #', width: 1.2 }, { label: 'Amount Paid', width: 1.4, align: 'right' }],
      rows: [
        ...f.rows.map(r => ({ cells: [r.invoice, r.ourRef, r.date, r.po || '-', r.amount] })),
        ...(f.held ? [{ cells: [f.held.label, '', '', p.po_number || '-', f.held.amount] }] : []),
      ],
    }],
    totals: [{ label: 'TOTAL PAID', value: f.paid, style: 'grand' }],
    notes: [`Please contact us quoting ${p.payment_number} with any questions about this payment.`],
    signatures: [],
  };
}

async function loadAdvicePayment(id) {
  const { loadPayment } = require('./payables');
  return loadPayment(id);
}

router.get('/payment-advice-preview/:id', requirePermission('payables'), async (req, res) => {
  try {
    const p = await loadAdvicePayment(req.params.id);
    if (!p) return res.status(404).send('<p>Payment not found</p>');
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('X-Pos-Document', 'payment-advice');
    res.send(buildPaymentAdviceHtml(p, await getSettings()));
  } catch(e) { res.status(500).send(`<p>Error: ${esc(e.message)}</p>`); }
});

router.get('/payment-advice-pdf/:id', requirePermission('payables'), async (req, res) => {
  try {
    const p = await loadAdvicePayment(req.params.id);
    if (!p) return res.status(404).json({ error: 'Payment not found' });
    const pdf = await renderDocumentPdf(paymentAdvicePdfModel(p, await getSettings()));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.inline ? 'inline' : 'attachment'}; filename="payment-advice-${p.payment_number}.pdf"`);
    res.send(pdf);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Emails the advice as a PDF to the vendor (address confirmed by the sender),
// keeps the PDF exactly as sent (uploads/payment-advices) and logs who it
// went to and when (payment_advice_sends).
router.post('/send-payment-advice/:id', requirePermission('payables_payments'), async (req, res) => {
  const to = parseRecipients(req.body.to);
  if (to.error) return res.status(400).json({ error: to.error });
  if (!to.list.length) return res.status(400).json({ error: "Enter the vendor's email address" });
  const cc = parseRecipients(req.body.cc);
  if (cc.error) return res.status(400).json({ error: `CC: ${cc.error}` });
  try {
    const p = await loadAdvicePayment(req.params.id);
    if (!p) return res.status(404).json({ error: 'Payment not found' });
    if (p.status === 'void') return res.status(400).json({ error: 'This payment is void — there is no advice to send' });
    const s = await getSettings();
    const model = paymentAdvicePdfModel(p, s);
    const pdf = await renderDocumentPdf(model);
    const subject = String(req.body.subject || '').trim() || `Payment Advice ${p.payment_number} from ${s.store_name || 'Our Store'}`;
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to: to.list,
        ...(cc.list.length ? { cc: cc.list } : {}),
        subject,
        html: withMessage(buildPdfCoverHtml(model, s), req.body.message),
        attachments: [{ filename: `payment-advice-${p.payment_number}.pdf`, content: pdf, contentType: 'application/pdf' }],
      });
    } catch (e) {
      return res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
    const fs = require('fs');
    const path = require('path');
    const dir = path.join(__dirname, '../uploads/payment-advices');
    let stored = null;
    try {
      fs.mkdirSync(dir, { recursive: true });
      stored = `payment-advice-${p.id}-${Date.now()}.pdf`;
      fs.writeFileSync(path.join(dir, stored), pdf);
    } catch (e) { stored = null; }
    await db.execute({
      sql: 'INSERT INTO payment_advice_sends (payment_id, sent_to, cc, subject, stored_name, sent_by) VALUES (?,?,?,?,?,?)',
      args: [p.id, to.list.join(', '), cc.list.join(', ') || null, subject, stored, req.employee?.id || null],
    });
    res.json({ success: true, message: `Payment advice sent to ${[...to.list, ...cc.list].join(', ')}` });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Contra statement (routes/contras.js): both sides of the offset — our
// invoices to the customer and their bills to us — with each document's
// balance before, the amount offset and what's left, plus who raised,
// approved and posted it.
function buildContraHtml(k, s, origin, balances) {
  const storeName = s.store_name || 'My Store';
  const absUrl = (p) => !p ? null : (/^https?:\/\//.test(p) ? p : `${origin}${p}`);
  const day = v => v ? fmtDate(v) : '—';
  const th = (label, align = 'left') => `<th style="padding:7px 8px;text-align:${align};font-size:11px;color:#666;border-bottom:1px solid #e8e8e8;text-transform:uppercase">${label}</th>`;
  const td = (v, align = 'left', extra = '') => `<td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:${align};${extra}">${v}</td>`;
  const money = v => v == null ? '—' : fmt(v);
  const sum = (lines, f) => lines.reduce((t, l) => t + (Number(l[f]) || 0), 0);
  const side = (title, lines, isBill) => `
      <div style="font-weight:700;font-size:14px;margin:18px 0 6px;color:${BRAND.black}">${title}</div>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;font-size:12px">
        <thead><tr style="background:#f9fafb">${th(isBill ? 'Bill #' : 'Invoice #')}${isBill ? th('Their Inv #') : ''}${th('Date')}${th('Total', 'right')}${th('Balance Before', 'right')}${th('Offset', 'right')}${th('Remaining', 'right')}</tr></thead>
        <tbody>${lines.map(l => `<tr>${td(`${esc(l.number || '')}${l.is_legacy ? ' <span style="color:#888;font-size:10px">LEGACY</span>' : ''}`)}${isBill ? td(esc(l.vendor_invoice_number || '—')) : ''}${td(day(l.doc_date))}${td(money(l.doc_total), 'right')}${td(money(l.balance_before), 'right')}${td(fmt(l.amount), 'right', 'font-weight:700')}${td(money(l.balance_after), 'right')}</tr>`).join('')}
          <tr style="background:#f9fafb;font-weight:700">${td('Total', 'left', `font-weight:700`)}${isBill ? td('') : ''}${td('')}${td('')}${td(fmt(sum(lines, 'balance_before')), 'right')}${td(fmt(sum(lines, 'amount')), 'right')}${td(fmt(sum(lines, 'balance_after')), 'right')}</tr>
        </tbody>
      </table>`;
  const statusColor = { posted: '#15803d', approved: '#15803d', rejected: '#dc2626', cancelled: '#6b7280' }[k.status] || '#b45309';
  const statusLabel = { draft: 'DRAFT', submitted: 'AWAITING APPROVAL', approved: 'APPROVED — NOT YET POSTED', posted: 'POSTED', rejected: 'REJECTED', cancelled: 'CANCELLED' }[k.status] || esc(k.status);
  const sigBox = (label, name, when, img) => `<td style="width:25%;vertical-align:bottom;padding:0 6px">
      ${img ? `<img src="${esc(absUrl(img))}" alt="Signature" style="max-height:48px;max-width:150px;display:block;margin-bottom:2px">` : '<div style="height:36px"></div>'}
      <div style="border-top:1px solid #111;padding-top:4px;font-size:11px;color:#444"><strong>${label}</strong><br>${name ? esc(name) : '&nbsp;'}${when ? `<br>${fmtDateTime(when)}` : ''}</div>
    </td>`;
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Contra Statement ${esc(k.contra_number)}</title>
${PRINT_PAGE_STYLE}
</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table class="page-wrap" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table class="page" width="720" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${esc(storeName)}</div>
    </td></tr>
    <tr><td style="padding:20px 24px">
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:14px"><tr>
        <td style="vertical-align:top">
          <div style="font-size:20px;font-weight:700;color:${BRAND.black}">CONTRA STATEMENT</div>
          <div style="font-size:13px;color:#888;margin-top:2px">${esc(k.contra_number)}</div>
          <div style="display:inline-block;margin-top:6px;padding:3px 8px;border:2px solid ${statusColor};color:${statusColor};font-size:12px;font-weight:700;letter-spacing:.5px">${statusLabel}</div>
        </td>
        <td style="vertical-align:top;text-align:right;font-size:13px;color:#444;line-height:1.6">
          <div><strong>Contra date:</strong> ${day(k.contra_date)}</div>
          <div><strong>Amount offset:</strong> ${fmt(k.amount)}</div>
          ${k.ar_payment_number ? `<div><strong>A/R ref:</strong> ${esc(k.ar_payment_number)} · <strong>A/P ref:</strong> ${esc(k.ap_payment_number || '')}</div>` : ''}
        </td>
      </tr></table>
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px"><tr>
        <td style="width:50%;vertical-align:top;padding-right:8px"><div style="background:#f9fafb;border:1px solid #e8e8e8;border-radius:6px;padding:10px 12px;line-height:1.5">
          <strong>As our customer</strong><br>${esc(k.customer_name)}${k.customer_number ? ` <span style="color:#888">(${esc(k.customer_number)})</span>` : ''}
          ${balances ? `<br><span style="color:#666">Owes us now: ${fmt(balances.customer)}</span>` : ''}</div></td>
        <td style="width:50%;vertical-align:top;padding-left:8px"><div style="background:#f9fafb;border:1px solid #e8e8e8;border-radius:6px;padding:10px 12px;line-height:1.5">
          <strong>As our supplier</strong><br>${esc(k.supplier_name)}${k.supplier_number ? ` <span style="color:#888">(${esc(k.supplier_number)})</span>` : ''}
          ${balances ? `<br><span style="color:#666">We owe them now: ${fmt(balances.supplier)}</span>` : ''}</div></td>
      </tr></table>
      ${side(`Our invoices to ${esc(k.customer_name)} (Accounts Receivable)`, k.ar_lines, false)}
      ${side(`${esc(k.supplier_name)} bills to us (Accounts Payable)`, k.ap_lines, true)}
      <div style="margin-top:14px;padding:10px 12px;border:1px solid #e8e8e8;border-radius:6px;font-size:13px;line-height:1.6">
        <strong>${fmt(k.amount)}</strong> owed to ${esc(k.supplier_name)} is set off against ${fmt(k.amount)} owed by ${esc(k.customer_name)}. No cash or bank payment is made; any amounts remaining above stay outstanding on each side.
      </div>
      ${k.notes ? `<div style="margin-top:10px;font-size:13px;color:#444"><strong>Notes:</strong> ${esc(k.notes)}</div>` : ''}
      ${k.status === 'rejected' ? `<div style="margin-top:12px;padding:10px 12px;border:1px solid #fecaca;background:#fef2f2;border-radius:6px;font-size:13px;color:#991b1b"><strong>Rejected</strong> by ${esc(k.rejected_by_name || '—')} on ${day(k.rejected_at)}: ${esc(k.rejection_reason || '')}</div>` : ''}
      ${k.status === 'cancelled' ? `<div style="margin-top:12px;padding:10px 12px;border:1px solid #e5e7eb;background:#f9fafb;border-radius:6px;font-size:13px;color:#444"><strong>Cancelled</strong> by ${esc(k.cancelled_by_name || '—')} on ${day(k.cancelled_at)}: ${esc(k.cancel_reason || '')}</div>` : ''}
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:34px"><tr>
        ${sigBox('Prepared by', k.created_by_name, k.created_at, null)}
        ${sigBox('Submitted by', k.submitted_by_name, k.submitted_at, null)}
        ${sigBox('Approved by', k.approved_by_name, k.approved_at, k.approval_signature)}
        ${sigBox('Posted by', k.posted_by_name, k.posted_at, null)}
      </tr></table>
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:30px"><tr>
        <td style="width:50%;padding:0 6px"><div style="height:36px"></div><div style="border-top:1px solid #111;padding-top:4px;font-size:11px;color:#444"><strong>Acknowledged for ${esc(k.supplier_name)}</strong><br>Name / Date</div></td>
        <td style="width:50%;padding:0 6px"></td>
      </tr></table>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

router.get('/contra-preview/:id', requireAnyPermission('payables', 'payables_approve', 'payables_contra'), async (req, res) => {
  try {
    const { loadContra } = require('./contras');
    const k = await loadContra(req.params.id);
    if (!k) return res.status(404).send('<p>Contra not found</p>');
    const { rows: [c] } = await db.execute({ sql: 'SELECT account_balance FROM customers WHERE id = ?', args: [k.customer_id] });
    const { rows: [o] } = await db.execute({ sql: `SELECT COALESCE(SUM(b.amount - (SELECT COALESCE(SUM(a.amount), 0) FROM ap_payment_allocations a JOIN ap_payments p ON p.id = a.payment_id AND p.status = 'posted' WHERE a.bill_id = b.id)), 0) AS owed
      FROM ap_bills b WHERE b.supplier_id = ? AND b.status = 'open'`, args: [k.supplier_id] });
    const s = await getSettings();
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('X-Pos-Document', 'contra');
    res.send(buildContraHtml(k, s, `${req.protocol}://${req.get('host')}`, { customer: Number(c?.account_balance) || 0, supplier: Number(o?.owed) || 0 }));
  } catch(e) { res.status(500).send(`<p>Error: ${esc(e.message)}</p>`); }
});

router.get('/po-preview/:id', requireAuth, async (req, res) => {
  try {
    const po = await loadPoDocument(req.params.id);
    if (!po) return res.status(404).send('<p>Purchase order not found</p>');
    const s = await getSettings();
    const origin = `${req.protocol}://${req.get('host')}`;
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('X-Pos-Document', 'purchase-order');
    res.send(buildApprovedPoHtml(po, s, origin, { print: true }));
  } catch(e) { res.status(500).send(`<p>Error: ${e.message}</p>`); }
});

// The same document as a PDF file, downloaded from the PO view.
router.get('/po-pdf/:id', requireAuth, async (req, res) => {
  try {
    const po = await loadPoDocument(req.params.id);
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    const pdf = await renderDocumentPdf(poPdfModel(po, await getSettings()));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${po.po_number}.pdf"`);
    res.send(pdf);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Email the approved PO document (with the approver's signature) to the
// supplier or anyone else who needs it.
// Several addresses, as an array or one string split on commas/semicolons/
// whitespace. Returns { list } or { error } naming the first bad address.
function parseRecipients(value) {
  const list = [...new Set((Array.isArray(value) ? value : String(value || '').split(/[,;\s]+/))
    .map(a => String(a).trim()).filter(Boolean))];
  const bad = list.find(a => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a));
  return bad ? { error: `"${bad}" isn't a valid email address` } : { list };
}

// The sender's own note (details/instructions) shown above the document in
// the email body — or above the "attached as PDF" line.
function emailMessageHtml(message) {
  const text = String(message || '').trim();
  if (!text) return '';
  const safe = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
  return `<div style="max-width:760px;margin:16px auto;padding:14px 18px;background:#fffbe6;border:1px solid #f0d878;border-radius:6px;font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#333">${safe}</div>`;
}
const withMessage = (html, message) => {
  const note = emailMessageHtml(message);
  return note ? html.replace(/(<body[^>]*>)/i, `$1${note}`) : html;
};

router.post('/send-po/:id', requireAuth, async (req, res) => {
  const to = parseRecipients(req.body.to);
  if (to.error) return res.status(400).json({ error: to.error });
  if (!to.list.length) return res.status(400).json({ error: 'Recipient email is required' });
  const cc = parseRecipients(req.body.cc);
  if (cc.error) return res.status(400).json({ error: `CC: ${cc.error}` });
  try {
    const po = await loadPoDocument(req.params.id);
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    if (po.status !== 'approved') return res.status(400).json({ error: 'This purchase order has not been approved yet' });

    const s = await getSettings();
    const origin = `${req.protocol}://${req.get('host')}`;
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to: to.list,
        ...(cc.list.length ? { cc: cc.list } : {}),
        subject: String(req.body.subject || '').trim() || `Purchase Order ${po.po_number} from ${s.store_name || 'Our Store'}`,
        // Signatures are login-only on this server — embed them in the email.
        ...(await documentEmailContent(req.body.as_pdf, s, poPdfModel(po, s), inlineProtectedImages(withMessage(buildApprovedPoHtml(po, s, origin), req.body.message)), { message: req.body.message })),
      });
      res.json({ success: true, message: `Purchase order sent to ${[...to.list, ...cc.list].join(', ')}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Consignment order (CON-) ───────────────────────────────────────────
// The supplier-facing copy of a consignment order: what to deliver, to
// which branch, at the agreed cost in effect today. It's not a purchase —
// the stock stays the supplier's until sold, as the agreement says.
async function loadConsignmentOrderDocument(id) {
  const { loadOrder } = require('./consignment');
  const o = await loadOrder(db, id);
  if (!o) return null;
  const { rows: [sup] } = await db.execute({ sql: 'SELECT contact_name, email, email2, phone, address FROM suppliers WHERE id = ?', args: [o.supplier_id] });
  const { rows: [br] } = await db.execute({ sql: 'SELECT address, city, phone FROM branches WHERE id = ?', args: [o.branch_id] });
  Object.assign(o, { supplier_contact: sup?.contact_name, supplier_email: sup?.email, supplier_email2: sup?.email2, supplier_phone: sup?.phone, supplier_address: sup?.address,
    branch_address: [br?.address, br?.city].filter(Boolean).join(', '), branch_phone: br?.phone });
  o.anyReceived = o.items.some(i => Number(i.quantity_received) > 0);
  return o;
}

const CONS_ORDER_STATUS = { open: null, partial: 'PART DELIVERED', received: 'COMPLETED', cancelled: 'CANCELLED', pending_approval: 'NOT APPROVED - AWAITING APPROVAL', rejected: 'REJECTED - NOT AN ORDER' };
const CONS_ORDER_WARN = ['cancelled', 'pending_approval', 'rejected'];
const consToCome = (o, i) => ['open', 'partial'].includes(o.status) ? Math.max(0, round3c(i.left_units + i.pending_units)) : 0;
const round3c = n => Math.round(n * 1000) / 1000;
const consLineValue = i => i.agreed_unit_cost == null ? null : Math.round(i.agreed_unit_cost * (Number(i.ordered_units) || 0) * 100) / 100;
const consLineNote = i => [i.sku, i.substitute_for_name ? `Sent instead of ${i.substitute_for_name}` : '', i.substituted_units > 0 ? `${i.substituted_units} substituted with another item` : ''].filter(Boolean).join(' · ');
const consOrderTotal = o => o.items.reduce((s, i) => s + (consLineValue(i) || 0), 0);

function buildConsignmentOrderHtml(o, s, { print = false, origin = '' } = {}) {
  const absUrl = p => !p ? null : (/^https?:\/\//.test(p) || /^data:/.test(p) ? p : `${origin}${p}`);
  const sigBox = (label, name, when, img) => `<td style="width:50%;vertical-align:bottom;padding:0 8px">
      ${img ? `<img src="${esc(absUrl(img))}" alt="Signature" style="max-height:56px;max-width:200px;display:block;margin-bottom:2px">` : '<div style="height:40px"></div>'}
      <div style="border-top:1px solid #111;padding-top:4px;font-size:12px;color:#444"><strong>${label}:</strong> ${name ? esc(name) : ''}${when ? ` · ${fmtDate(when)}` : ''}</div>
    </td>`;
  const th = (label, align = 'left') => `<th style="padding:8px;text-align:${align};font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">${label}</th>`;
  const td = (v, align = 'left', extra = '') => `<td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:${align};${extra}">${v}</td>`;
  const label = CONS_ORDER_STATUS[o.status];
  const rows = o.items.map(i => {
    const note = consLineNote(i);
    return `<tr>${td(`${esc(i.product_name)}${note ? `<br><span style="color:#888;font-size:11px">${esc(note)}</span>` : ''}`)}${td(i.ordered_units, 'center')}${td(esc(i.unit_label || 'Each'), 'center')}${o.anyReceived ? td(i.received_units, 'center') + td(consToCome(o, i), 'center') : ''}${td(i.agreed_unit_cost == null ? '—' : fmt(i.agreed_unit_cost), 'right')}${td(consLineValue(i) == null ? '—' : fmt(consLineValue(i)), 'right', 'font-weight:600')}</tr>`;
  }).join('');
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Consignment Order ${esc(o.order_number)}</title>
${print ? PRINT_PAGE_STYLE : ''}
</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table class="page-wrap" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table class="page" width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${esc(s.store_name || 'My Store')}</div>
      ${s.store_address ? `<div style="color:#ffffff;font-size:12px;margin-top:4px">${esc(s.store_address)}</div>` : ''}
      ${s.store_phone ? `<div style="color:#ffffff;font-size:12px">${esc(s.store_phone)}</div>` : ''}
    </td></tr>
    <tr><td style="padding:20px 24px">
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:16px"><tr>
        <td style="vertical-align:top">
          <div style="font-size:20px;font-weight:700;color:${BRAND.black}">CONSIGNMENT ORDER</div>
          <div style="font-size:13px;color:#888;margin-top:2px">${esc(o.order_number)}</div>
          ${label ? `<div style="display:inline-block;margin-top:6px;padding:3px 8px;border:2px solid ${CONS_ORDER_WARN.includes(o.status) ? '#dc2626' : '#6b7280'};color:${CONS_ORDER_WARN.includes(o.status) ? '#dc2626' : '#6b7280'};font-size:12px;font-weight:700;letter-spacing:.5px">${label}</div>` : ''}
        </td>
        <td style="vertical-align:top;text-align:right;font-size:13px;color:#444;line-height:1.6">
          <div><strong>Date:</strong> ${fmtDate(o.created_at)}</div>
          ${o.expected_date ? `<div><strong>Expected:</strong> ${fmtDate(o.expected_date)}</div>` : ''}
          <div><strong>Agreement:</strong> ${esc(o.agreement_number)}</div>
          ${o.source_po_number ? `<div><strong>Replaces PO:</strong> ${esc(o.source_po_number)}</div>` : ''}
          ${o.created_by_name ? `<div><strong>Ordered by:</strong> ${esc(o.created_by_name)}</div>` : ''}
        </td>
      </tr></table>
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:16px;font-size:13px"><tr>
        <td style="width:50%;vertical-align:top;padding-right:6px"><div style="background:#f9fafb;border:1px solid #e8e8e8;border-radius:6px;padding:12px;line-height:1.5">
          <strong>Supplier:</strong><br>${esc(o.supplier_name)}${o.supplier_contact ? `<br>${esc(o.supplier_contact)}` : ''}${o.supplier_phone ? `<br>${esc(o.supplier_phone)}` : ''}${o.supplier_email ? `<br>${esc(o.supplier_email)}` : ''}
        </div></td>
        <td style="width:50%;vertical-align:top;padding-left:6px"><div style="background:#f9fafb;border:1px solid #e8e8e8;border-radius:6px;padding:12px;line-height:1.5">
          <strong>Deliver to:</strong><br>${esc(o.branch_name)}${o.branch_address ? `<br>${esc(o.branch_address)}` : ''}${o.branch_phone ? `<br>${esc(o.branch_phone)}` : ''}
        </div></td>
      </tr></table>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb">${th('Item')}${th('Qty', 'center')}${th('Unit', 'center')}${o.anyReceived ? th('Delivered', 'center') + th('Still to come', 'center') : ''}${th('Agreed Cost', 'right')}${th('Value', 'right')}</tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div style="text-align:right;margin-top:10px;font-size:16px;font-weight:700;color:${BRAND.black}">Total at agreed cost: ${fmt(consOrderTotal(o))}</div>
      <div style="margin-top:14px;padding:10px 12px;border:1px solid #e8e8e8;background:#f9fafb;border-radius:6px;font-size:12px;color:#444;line-height:1.5">
        Supplied on consignment under agreement ${esc(o.agreement_number)}: the goods remain the supplier's until sold and are paid for as the agreement sets out — this is not a purchase order and no invoice is due on delivery. Please quote ${esc(o.order_number)} on your delivery note.
      </div>
      ${o.notes ? `<div style="margin-top:14px;font-size:13px;color:#444"><strong>Notes:</strong> ${esc(o.notes)}</div>` : ''}
      ${o.status === 'rejected' ? `<div style="margin-top:14px;padding:10px 12px;border:1px solid #fecaca;background:#fef2f2;border-radius:6px;font-size:13px;color:#991b1b"><strong>Rejected</strong>${o.rejected_by_name ? ` by ${esc(o.rejected_by_name)}` : ''}${o.rejected_at ? ` on ${fmtDate(o.rejected_at)}` : ''}: ${esc(o.rejection_reason || '')}</div>` : ''}
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:36px"><tr>
        ${sigBox('Ordered by', o.created_by_name, o.created_at, null)}
        ${sigBox('Approved by', o.approved_by_name, o.approved_at, o.approval_signature)}
      </tr></table>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

function consignmentOrderPdfModel(o, s) {
  const label = CONS_ORDER_STATUS[o.status];
  const extra = o.anyReceived ? [{ label: 'Delivered', width: 1, align: 'center' }, { label: 'To come', width: 1, align: 'center' }] : [];
  return {
    store: pdfStore(s),
    title: label ? `CONSIGNMENT ORDER - ${label}` : 'CONSIGNMENT ORDER', number: o.order_number,
    meta: [['Date', pdfDate(o.created_at)], ['Expected', o.expected_date ? pdfDate(o.expected_date) : ''], ['Agreement', o.agreement_number], ['Replaces PO', o.source_po_number], ['Ordered By', o.created_by_name]],
    party: { label: 'Supplier', lines: [o.supplier_name, o.supplier_contact, o.supplier_phone, o.supplier_email] },
    info: [['Deliver To', [o.branch_name, o.branch_address, o.branch_phone].filter(Boolean).join(', ')]],
    tables: [{ columns: [{ label: 'Item', width: 3.4 }, { label: 'Qty', width: 0.8, align: 'center' }, { label: 'Unit', width: 1.1, align: 'center' }, ...extra, { label: 'Agreed Cost', width: 1.2, align: 'right' }, { label: 'Value', width: 1.3, align: 'right' }],
      rows: o.items.map(i => ({
        cells: [i.product_name, i.ordered_units, i.unit_label || 'Each', ...(o.anyReceived ? [i.received_units, consToCome(o, i)] : []), i.agreed_unit_cost == null ? '-' : fmt(i.agreed_unit_cost), consLineValue(i) == null ? '-' : fmt(consLineValue(i))],
        sub: consLineNote(i),
      })) }],
    totals: [{ label: 'TOTAL AT AGREED COST', value: fmt(consOrderTotal(o)), style: 'grand' }],
    notes: [`Supplied on consignment under agreement ${o.agreement_number}: the goods remain the supplier's until sold and are paid for as the agreement sets out - this is not a purchase order and no invoice is due on delivery. Please quote ${o.order_number} on your delivery note.`, o.notes ? `Notes: ${o.notes}` : '',
      o.status === 'rejected' ? `Rejected${o.rejected_by_name ? ` by ${o.rejected_by_name}` : ''}: ${o.rejection_reason || ''}` : ''],
    signatures: o.approved_at ? [{ label: 'Approved By', name: o.approved_by_name || '', signedAt: pdfDateTime(o.approved_at), image: o.approval_signature }] : [],
    signatureAlign: 'right',
  };
}

const canViewConsignment = requireAnyPermission('consignment', 'consignment_finance');

router.get('/consignment-order-preview/:id', canViewConsignment, async (req, res) => {
  try {
    const o = await loadConsignmentOrderDocument(req.params.id);
    if (!o) return res.status(404).send('<p>Consignment order not found</p>');
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('X-Pos-Document', 'consignment-order');
    res.send(buildConsignmentOrderHtml(o, await getSettings(), { print: true, origin: `${req.protocol}://${req.get('host')}` }));
  } catch (e) { res.status(500).send(`<p>Error: ${esc(e.message)}</p>`); }
});

router.get('/consignment-order-pdf/:id', canViewConsignment, async (req, res) => {
  try {
    const o = await loadConsignmentOrderDocument(req.params.id);
    if (!o) return res.status(404).json({ error: 'Consignment order not found' });
    const pdf = await renderDocumentPdf(consignmentOrderPdfModel(o, await getSettings()));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${o.order_number}.pdf"`);
    res.send(pdf);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// { to, cc, subject, message, as_pdf } — like send-po.
router.post('/send-consignment-order/:id', requireAnyPermission('consignment_agreements', 'consignment_receive'), async (req, res) => {
  const to = parseRecipients(req.body.to);
  if (to.error) return res.status(400).json({ error: to.error });
  if (!to.list.length) return res.status(400).json({ error: 'Recipient email is required' });
  const cc = parseRecipients(req.body.cc);
  if (cc.error) return res.status(400).json({ error: `CC: ${cc.error}` });
  try {
    const o = await loadConsignmentOrderDocument(req.params.id);
    if (!o) return res.status(404).json({ error: 'Consignment order not found' });
    if (o.status === 'cancelled') return res.status(400).json({ error: 'This consignment order was cancelled' });
    if (o.status === 'pending_approval') return res.status(400).json({ error: 'This consignment order is waiting for approval — it can be sent to the supplier once approved' });
    if (o.status === 'rejected') return res.status(400).json({ error: 'This consignment order was rejected' });
    const s = await getSettings();
    try {
      const transporter = createTransporter(s);
      await transporter.sendMail({
        from: `"${s.email_from_name || s.store_name || 'POS System'}" <${s.email_smtp_user || s.store_email || ''}>`,
        to: to.list,
        ...(cc.list.length ? { cc: cc.list } : {}),
        subject: String(req.body.subject || '').trim() || `Consignment Order ${o.order_number} from ${s.store_name || 'Our Store'}`,
        ...(await documentEmailContent(req.body.as_pdf, s, consignmentOrderPdfModel(o, s), inlineProtectedImages(withMessage(buildConsignmentOrderHtml(o, s, { origin: `${req.protocol}://${req.get('host')}` }), req.body.message)), { message: req.body.message })),
      });
      res.json({ success: true, message: `Consignment order sent to ${[...to.list, ...cc.list].join(', ')}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Consignment GRN (CGRN-) ────────────────────────────────────────────
// The supplier's copy of what came in against their delivery note: item,
// unit and quantity received (no selling prices — those are ours). A GRN
// not yet approved or rejected says so across the top.
async function loadConsignmentGrnDocument(id) {
  const { loadGrn } = require('./consignment');
  const g = await loadGrn(db, id);
  if (!g) return null;
  const { rows: [sup] } = await db.execute({ sql: 'SELECT contact_name, phone FROM suppliers WHERE id = ?', args: [g.supplier_id] });
  g.supplier_contact = sup?.contact_name; g.supplier_phone = sup?.phone;
  return g;
}
const CONS_GRN_STATUS = { pending: 'AWAITING APPROVAL - NOT CONFIRMED', rejected: 'REJECTED' };
const consGrnNote = i => [i.sku, i.substitute_for_name ? `Sent instead of ${i.substitute_for_name}` : ''].filter(Boolean).join(' · ');

function buildConsignmentGrnHtml(g, s, { print = false } = {}) {
  const th = (label, align = 'left') => `<th style="padding:8px;text-align:${align};font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">${label}</th>`;
  const td = (v, align = 'left', extra = '') => `<td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:${align};${extra}">${v}</td>`;
  const label = CONS_GRN_STATUS[g.status];
  const rows = g.items.map(i => {
    const note = consGrnNote(i);
    return `<tr>${td(`${esc(i.product_name)}${note ? `<br><span style="color:#888;font-size:11px">${esc(note)}</span>` : ''}`)}${td(esc(i.unit_label || 'Each'), 'center')}${td(i.unit_quantity ?? i.quantity, 'center', 'font-weight:600')}</tr>`;
  }).join('');
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Consignment GRN ${esc(g.grn_number)}</title>
${print ? PRINT_PAGE_STYLE : ''}
</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table class="page-wrap" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table class="page" width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${esc(s.store_name || 'My Store')}</div>
      ${s.store_address ? `<div style="color:#ffffff;font-size:12px;margin-top:4px">${esc(s.store_address)}</div>` : ''}
      ${s.store_phone ? `<div style="color:#ffffff;font-size:12px">${esc(s.store_phone)}</div>` : ''}
    </td></tr>
    <tr><td style="padding:20px 24px">
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:16px"><tr>
        <td style="vertical-align:top">
          <div style="font-size:20px;font-weight:700;color:${BRAND.black}">GOODS RECEIVED NOTE</div>
          <div style="font-size:13px;color:#888;margin-top:2px">${esc(g.grn_number)} · Consignment</div>
          ${label ? `<div style="display:inline-block;margin-top:6px;padding:3px 8px;border:2px solid #dc2626;color:#dc2626;font-size:12px;font-weight:700;letter-spacing:.5px">${label}</div>` : ''}
        </td>
        <td style="vertical-align:top;text-align:right;font-size:13px;color:#444;line-height:1.6">
          <div><strong>Received:</strong> ${fmtDate(g.received_at)}</div>
          <div><strong>Your delivery note:</strong> ${esc(g.delivery_note_number)}</div>
          <div><strong>Consignment order:</strong> ${esc(g.order_number)}</div>
          <div><strong>Agreement:</strong> ${esc(g.agreement_number)}</div>
          <div><strong>Branch:</strong> ${esc(g.branch_name)}</div>
        </td>
      </tr></table>
      <div style="background:#f9fafb;border:1px solid #e8e8e8;border-radius:6px;padding:12px;margin-bottom:16px;font-size:13px;line-height:1.5">
        <strong>Supplier:</strong><br>${esc(g.supplier_name)}${g.supplier_contact ? `<br>${esc(g.supplier_contact)}` : ''}${g.supplier_phone ? `<br>${esc(g.supplier_phone)}` : ''}${g.supplier_email ? `<br>${esc(g.supplier_email)}` : ''}
      </div>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb">${th('Item')}${th('Unit', 'center')}${th('Received', 'center')}</tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${g.status === 'rejected' ? `<div style="margin-top:14px;padding:10px 12px;border:1px solid #fecaca;background:#fef2f2;border-radius:6px;font-size:13px;color:#991b1b"><strong>Rejected</strong>${g.rejected_by_name ? ` by ${esc(g.rejected_by_name)}` : ''}${g.rejected_at ? ` on ${fmtDate(g.rejected_at)}` : ''}: ${esc(g.rejection_reason || '')}</div>` : ''}
      <div style="margin-top:14px;padding:10px 12px;border:1px solid #e8e8e8;background:#f9fafb;border-radius:6px;font-size:12px;color:#444;line-height:1.5">
        Received on consignment under agreement ${esc(g.agreement_number)}: the goods remain the supplier's until sold and are paid for as the agreement sets out.
      </div>
      ${g.notes ? `<div style="margin-top:14px;font-size:13px;color:#444"><strong>Notes:</strong> ${esc(g.notes)}</div>` : ''}
      <div style="margin-top:14px;font-size:13px;color:#444;line-height:1.6">
        <div><strong>Received by:</strong> ${esc(g.received_by_name || '—')} · ${fmtDateTime(g.received_at)}</div>
        ${g.approved_at ? `<div><strong>Approved by:</strong> ${esc(g.approved_by_name || '—')} · ${fmtDateTime(g.approved_at)}</div>` : ''}
      </div>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

function consignmentGrnPdfModel(g, s) {
  const label = CONS_GRN_STATUS[g.status];
  return {
    store: pdfStore(s),
    title: label ? `CONSIGNMENT GRN - ${label}` : 'CONSIGNMENT GRN', number: g.grn_number,
    meta: [['Received', pdfDate(g.received_at)], ['Delivery Note', g.delivery_note_number], ['Order', g.order_number], ['Agreement', g.agreement_number], ['Branch', g.branch_name]],
    party: { label: 'Supplier', lines: [g.supplier_name, g.supplier_contact, g.supplier_phone, g.supplier_email] },
    info: [['Received By', [g.received_by_name, pdfDateTime(g.received_at)].filter(Boolean).join(' - ')], ['Approved By', g.approved_at ? [g.approved_by_name, pdfDateTime(g.approved_at)].filter(Boolean).join(' - ') : ''],
      ['Rejected', g.status === 'rejected' ? `${g.rejected_by_name || ''}: ${g.rejection_reason || ''}` : '']],
    tables: [{ columns: [{ label: 'Item', width: 4.5 }, { label: 'Unit', width: 1.3, align: 'center' }, { label: 'Received', width: 1.2, align: 'center' }],
      rows: g.items.map(i => ({ cells: [i.product_name, i.unit_label || 'Each', i.unit_quantity ?? i.quantity], sub: consGrnNote(i) })) }],
    notes: [`Received on consignment under agreement ${g.agreement_number}: the goods remain the supplier's until sold and are paid for as the agreement sets out.`, g.notes ? `Notes: ${g.notes}` : ''],
  };
}

router.get('/consignment-grn-preview/:id', canViewConsignment, async (req, res) => {
  try {
    const g = await loadConsignmentGrnDocument(req.params.id);
    if (!g) return res.status(404).send('<p>GRN not found</p>');
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('X-Pos-Document', 'consignment-grn');
    res.send(buildConsignmentGrnHtml(g, await getSettings(), { print: true }));
  } catch (e) { res.status(500).send(`<p>Error: ${esc(e.message)}</p>`); }
});

router.get('/consignment-grn-pdf/:id', canViewConsignment, async (req, res) => {
  try {
    const g = await loadConsignmentGrnDocument(req.params.id);
    if (!g) return res.status(404).json({ error: 'GRN not found' });
    const pdf = await renderDocumentPdf(consignmentGrnPdfModel(g, await getSettings()));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${g.grn_number}.pdf"`);
    res.send(pdf);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// { to, cc, subject, message, as_pdf } — once approved or rejected (a
// pending GRN isn't confirmed yet).
router.post('/send-consignment-grn/:id', requireAnyPermission('consignment_receive', 'consignment_grn_approve', 'consignment_agreements'), async (req, res) => {
  const to = parseRecipients(req.body.to);
  if (to.error) return res.status(400).json({ error: to.error });
  if (!to.list.length) return res.status(400).json({ error: 'Recipient email is required' });
  const cc = parseRecipients(req.body.cc);
  if (cc.error) return res.status(400).json({ error: `CC: ${cc.error}` });
  try {
    const g = await loadConsignmentGrnDocument(req.params.id);
    if (!g) return res.status(404).json({ error: 'GRN not found' });
    if (g.status === 'pending') return res.status(400).json({ error: 'This GRN is waiting for approval — approve it before sending it to the supplier' });
    const s = await getSettings();
    try {
      const transporter = createTransporter(s);
      await transporter.sendMail({
        from: `"${s.email_from_name || s.store_name || 'POS System'}" <${s.email_smtp_user || s.store_email || ''}>`,
        to: to.list,
        ...(cc.list.length ? { cc: cc.list } : {}),
        subject: String(req.body.subject || '').trim() || `Goods Received Note ${g.grn_number} (your delivery note ${g.delivery_note_number}) from ${s.store_name || 'Our Store'}`,
        ...(await documentEmailContent(req.body.as_pdf, s, consignmentGrnPdfModel(g, s), withMessage(buildConsignmentGrnHtml(g, s), req.body.message), { message: req.body.message })),
      });
      res.json({ success: true, message: `GRN sent to ${[...to.list, ...cc.list].join(', ')}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Authorization to Pump ──────────────────────────────────────────────
// The supplier-facing copy of an approved supplier-priced (fuel) purchase
// request: what may be supplied, the maximum quantity, and the approver's
// signature. No prices — the supplier's invoice sets the cost on the PO.
async function loadPumpAuthorization(id) {
  const { rows: [pr] } = await db.execute({ sql: `SELECT pr.*, s.name as supplier_name, s.contact_name as supplier_contact, s.email as supplier_email,
    b.name as branch_name, e.first_name || ' ' || e.last_name as employee_name, a.first_name || ' ' || a.last_name as approved_by_name
    FROM purchase_requests pr
    LEFT JOIN suppliers s ON pr.supplier_id = s.id
    LEFT JOIN branches b ON pr.branch_id = b.id
    LEFT JOIN employees e ON pr.employee_id = e.id
    LEFT JOIN employees a ON pr.approved_by = a.id
    WHERE pr.id = ?`, args: [id] });
  if (!pr) return { status: 404, error: 'Purchase request not found' };
  if (pr.request_type !== 'supplier_priced') return { status: 400, error: 'Only fuel/supplier-priced requests have an authorization to pump' };
  // Stays available after approval — converted to a PO, and on to received
  if (!pr.approved_at || ['draft', 'submitted', 'rejected'].includes(pr.status)) return { status: 400, error: 'This request has not been approved yet' };
  const { rows: items } = await db.execute({ sql: 'SELECT * FROM purchase_request_items WHERE pr_id = ? ORDER BY id', args: [id] });
  pr.items = items;
  return { pr };
}

function buildPumpAuthorizationHtml(pr, s, origin) {
  const storeName = s.store_name || 'My Store';
  const absUrl = (path) => !path ? null : (/^https?:\/\//.test(path) ? path : (origin ? `${origin}${path}` : path));
  const rows = (pr.items || []).map(i => `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${orderLineUnit(i).name}<br><span style="color:#888;font-size:11px">${i.sku || ''}</span></td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:center;font-weight:600">${i.quantity}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:center">${orderLineUnit(i).unit}</td>
    </tr>`).join('');
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Authorization to Pump ${pr.pr_number}</title></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${storeName}</div>
      ${s.store_address ? `<div style="color:#ffffff;font-size:12px;margin-top:4px">${s.store_address}</div>` : ''}
      ${s.store_phone ? `<div style="color:#ffffff;font-size:12px">${s.store_phone}</div>` : ''}
    </td></tr>
    <tr><td style="padding:20px 24px">
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:16px"><tr>
        <td style="vertical-align:top">
          <div style="font-size:20px;font-weight:700;color:${BRAND.black}">AUTHORIZATION TO PUMP</div>
          <div style="font-size:13px;color:#888;margin-top:2px">${pr.pr_number}</div>
        </td>
        <td style="vertical-align:top;text-align:right;font-size:13px;color:#444">
          <div><strong>Approved:</strong> ${fmtDate(pr.approved_at)}</div>
          ${pr.branch_name ? `<div><strong>Branch:</strong> ${pr.branch_name}</div>` : ''}
          ${pr.department ? `<div><strong>Department:</strong> ${pr.department}</div>` : ''}
          ${pr.employee_name ? `<div><strong>Requested by:</strong> ${pr.employee_name}</div>` : ''}
        </td>
      </tr></table>
      ${pr.supplier_name ? `<div style="background:#f9fafb;border:1px solid #e8e8e8;border-radius:6px;padding:12px;margin-bottom:16px;font-size:13px">
        <strong>Supplier:</strong><br>${pr.supplier_name}${pr.supplier_contact ? `<br>${pr.supplier_contact}` : ''}${pr.supplier_email ? `<br>${pr.supplier_email}` : ''}
      </div>` : ''}
      <div style="font-size:13px;color:#444;margin-bottom:12px">You are authorized to supply the items below, up to the maximum quantity shown. Please return your invoice showing the quantity supplied and the amount, quoting <strong>${pr.pr_number}</strong>.</div>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px">
        <thead><tr style="background:#f9fafb">
          <th style="padding:8px;text-align:left;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Item</th>
          <th style="padding:8px;text-align:center;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Maximum Qty</th>
          <th style="padding:8px;text-align:center;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Unit</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${pr.notes ? `<div style="margin-top:16px;font-size:13px;color:#444"><strong>Notes:</strong> ${pr.notes}</div>` : ''}
      ${pr.approval_signature ? `
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:24px;border-top:1px solid #e8e8e8">
        <tr><td align="right" style="padding-top:16px">
          <table cellpadding="0" cellspacing="0" style="width:240px"><tr><td style="text-align:left">
            <div style="font-size:10px;font-weight:bold;text-transform:uppercase;color:#888;margin-bottom:6px">Authorized By</div>
            <img src="${absUrl(pr.approval_signature)}" style="max-height:60px;max-width:220px;display:block" />
            <div style="border-top:1px solid #333;margin-top:4px;padding-top:4px;font-size:12px;color:#555">${pr.approved_by_name || ''}</div>
            <div style="font-size:11px;color:#888">${fmtDateTime(pr.approved_at)}</div>
          </td></tr></table>
        </td></tr>
      </table>` : ''}
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

function pumpAuthorizationPdfModel(pr, s) {
  return {
    store: pdfStore(s),
    title: 'AUTHORIZATION TO PUMP', number: pr.pr_number,
    meta: [['Approved', pdfDate(pr.approved_at)], ['Branch', pr.branch_name], ['Department', pr.department], ['Requested by', pr.employee_name]],
    party: { label: 'Supplier', lines: [pr.supplier_name, pr.supplier_contact, pr.supplier_email] },
    tables: [{ columns: [{ label: 'Item', width: 4 }, { label: 'Maximum Qty', width: 1.4, align: 'center' }, { label: 'Unit', width: 1.2, align: 'center' }],
      rows: (pr.items || []).map(i => ({ cells: [orderLineUnit(i).name, i.quantity, orderLineUnit(i).unit], sub: i.sku || '' })) }],
    totals: [],
    notes: [`You are authorized to supply the items above, up to the maximum quantity shown. Please return your invoice showing the quantity supplied and the amount, quoting ${pr.pr_number}.`, pr.notes ? `Notes: ${pr.notes}` : ''],
    signatures: pr.approval_signature ? [{ label: 'Authorized By', name: pr.approved_by_name || '', signedAt: pdfDateTime(pr.approved_at), image: pr.approval_signature }] : [],
    signatureAlign: 'right',
  };
}

router.get('/pump-authorization-preview/:id', requirePermission('purchase_requests'), async (req, res) => {
  try {
    const { pr, status, error } = await loadPumpAuthorization(req.params.id);
    if (!pr) return res.status(status).send(`<p>${error}</p>`);
    const s = await getSettings();
    res.setHeader('Content-Type', 'text/html');
    res.send(buildPumpAuthorizationHtml(pr, s, `${req.protocol}://${req.get('host')}`));
  } catch(e) { res.status(500).send(`<p>Error: ${e.message}</p>`); }
});

router.post('/send-pump-authorization/:id', requirePermission('purchase_requests'), async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });
  try {
    const { pr, status, error } = await loadPumpAuthorization(req.params.id);
    if (!pr) return res.status(status).json({ error });
    const s = await getSettings();
    const origin = `${req.protocol}://${req.get('host')}`;
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `Authorization to Pump ${pr.pr_number} from ${s.store_name || 'Our Store'}`,
        // Signatures are login-only on this server — embed them in the email.
        ...(await documentEmailContent(req.body.as_pdf, s, pumpAuthorizationPdfModel(pr, s), inlineProtectedImages(buildPumpAuthorizationHtml(pr, s, origin)))),
      });
      res.json({ success: true, message: `Authorization sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Send goods received note
router.post('/send-grn/:id', requireAuth, async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });

  try {
    const { rows: [po] } = await db.execute({ sql: `SELECT po.*, s.name as supplier_name, s.contact_name as supplier_contact, s.email as supplier_email,
      b.name as branch_name
      FROM purchase_orders po
      LEFT JOIN suppliers s ON po.supplier_id = s.id
      LEFT JOIN branches b ON po.branch_id = b.id
      WHERE po.id = ?`, args: [req.params.id] });
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    if (po.status !== 'received' && po.status !== 'partial') return res.status(400).json({ error: 'No items have been received on this order yet' });
    const { rows: items } = await db.execute({ sql: 'SELECT * FROM purchase_order_items WHERE po_id = ? AND NOT (substitute_for_item_id IS NOT NULL AND quantity_ordered = 0 AND COALESCE(quantity_received, 0) = 0)', args: [req.params.id] });
    po.items = items;

    const s = await getSettings();
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `Goods Received Note - ${po.po_number} from ${s.store_name || 'Our Store'}`,
        ...(await documentEmailContent(req.body.as_pdf, s, grnPdfModel(po, s), buildGrnHtml(po, s))),
      });

      await db.execute({ sql: 'UPDATE purchase_orders SET grn_sent_at = CURRENT_TIMESTAMP WHERE id = ?', args: [po.id] });

      res.json({ success: true, message: `Goods received note sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});


// ── Customer account statement ─────────────────────────────────────
// lib/arDetail.js customerStatement: opening balance, the period's invoices
// (new and old-system), payments, credit notes (with the invoice each was
// applied to) and write-offs with a running balance, closing balance, then
// the aged open items. One statement per page; the batch print strings
// several together.
function statementSectionHtml(st, s, origin) {
  const c = st.customer;
  const name = `${c.first_name || ''} ${c.last_name || ''}`.trim();
  const dt = v => (v ? fmtDate(v, { month: '2-digit', day: '2-digit', year: 'numeric' }) : '');
  const money = n => (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const td = (v, extra = '') => `<td style="padding:4px 6px;border-bottom:1px solid #eee;vertical-align:top;${extra}">${v}</td>`;
  const th = (v, align = 'left') => `<th style="padding:5px 6px;border-bottom:2px solid #333;text-align:${align};font-size:10.5px;text-transform:uppercase">${v}</th>`;
  const rows = st.lines.map(l => `<tr>
      ${td(dt(l.date))}${td(`<strong>${esc(l.number)}</strong>`)}${td(esc(l.description))}
      ${td(esc(l.reference || ''))}${td(l.applied_to ? `<span style="font-size:10.5px">${esc(l.applied_to)}</span>` : (l.due_date ? `<span style="font-size:10.5px;color:#666">Due ${dt(l.due_date)}</span>` : ''))}
      ${td(l.debit ? money(l.debit) : '', 'text-align:right')}${td(l.credit ? money(l.credit) : '', 'text-align:right')}${td(money(l.balance), 'text-align:right;font-weight:600')}</tr>`).join('');
  const a = st.aging;
  const pct = n => (a && a.open_invoices > 0 ? `${Math.round((n / a.open_invoices) * 100)}%` : '');
  const box = (label, value, sub = '', strong) => `<td style="padding:6px 10px;border:1px solid #ddd;text-align:right"><div style="font-size:9.5px;color:#666;text-transform:uppercase">${label}</div><div style="font-weight:700;${strong ? 'font-size:15px' : ''}">${value}</div>${sub ? `<div style="font-size:9.5px;color:#666">${sub}</div>` : ''}</td>`;
  const openItems = a ? `
    <div style="font-weight:700;margin:16px 0 6px">Open items as of ${dt(a.as_of)}</div>
    <table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-bottom:8px"><tr>
      ${box('Current', money(a.aging.current), pct(a.aging.current))}${box('31 - 60 days', money(a.aging.d31_60), pct(a.aging.d31_60))}
      ${box('61 - 90 days', money(a.aging.d61_90), pct(a.aging.d61_90))}${box('Over 90 days', money(a.aging.over_90), pct(a.aging.over_90))}
      ${box('Unapplied credits', a.unapplied > 0 ? `-${money(a.unapplied)}` : '0.00')}${box('Balance due', money(a.balance), '', true)}
    </tr></table>
    <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:11px">
      <thead><tr>${th('Invoice #')}${th('Date')}${th('Due')}${th('P.O. # / Ref')}${th('Amount', 'right')}${th('Paid / credited', 'right')}${th('Age', 'right')}${th('Balance', 'right')}</tr></thead>
      <tbody>${a.invoices.map(i => `<tr>${td(`<strong>${esc(i.number)}</strong>`)}${td(dt(i.date))}${td(dt(i.due_date))}${td(esc(i.reference || ''))}
        ${td(money(i.amount), 'text-align:right')}${td(i.amount - i.balance_due > 0.005 ? `-${money(i.amount - i.balance_due)}` : '', 'text-align:right')}${td(`${i.age_days}d`, 'text-align:right')}${td(money(i.balance_due), 'text-align:right;font-weight:600')}</tr>
        ${i.applied.map(x => `<tr style="color:#555;font-size:10.5px">${td(`&nbsp;&nbsp;↳ ${esc(x.number)}`)}${td(dt(x.date))}${td({ P: 'Payment', C: 'Credit note', W: 'Write-off' }[x.type])}${td(esc(x.reference || ''))}${td('')}${td(`-${money(x.amount)}`, 'text-align:right')}${td('')}${td('')}</tr>`).join('')}`).join('')
        || `<tr><td colspan="8" style="padding:8px;color:#888">No open invoices</td></tr>`}
      ${a.unapplied_items.map(u => `<tr>${td(`<strong>${esc(u.number)}</strong>`)}${td(dt(u.date))}${td({ P: 'Payment', C: 'Credit note' }[u.type] || '')}${td(esc(u.reference || ''))}${td(money(u.amount), 'text-align:right')}${td('<em>On account</em>', 'text-align:right')}${td('')}${td(`-${money(u.unapplied)}`, 'text-align:right;font-weight:600')}</tr>`).join('')}
      </tbody>
    </table>` : '';
  return `<div style="page-break-after:always">
  <table width="100%" cellpadding="0" cellspacing="0"><tr>
    <td style="vertical-align:top">${origin ? `<div style="margin-bottom:4px">${logoImgTag(s, origin)}</div>` : ''}
      <div style="font-size:16px;font-weight:700">${esc(s.store_name || 'My Store')}</div>
      ${s.store_address ? `<div style="font-size:11px;color:#444">${esc(s.store_address)}</div>` : ''}${s.store_phone ? `<div style="font-size:11px;color:#444">${esc(s.store_phone)}</div>` : ''}</td>
    <td style="vertical-align:top;text-align:right"><div style="font-size:20px;font-weight:700;letter-spacing:2px">STATEMENT</div>
      <div style="font-size:11px;color:#444;margin-top:2px">Statement date: ${dt(st.period.end)}</div>
      <div style="font-size:11px;color:#444">Period: ${st.period.start ? dt(st.period.start) : 'All activity'} – ${dt(st.period.end)}</div></td>
  </tr></table>
  <table width="100%" cellpadding="0" cellspacing="0" style="margin:14px 0 10px;font-size:12px"><tr>
    <td style="vertical-align:top;width:55%;border:1px solid #ddd;padding:8px 10px">
      <div style="font-size:9.5px;color:#666;text-transform:uppercase">Bill to</div>
      <div style="font-size:14px;font-weight:700">${esc(name)}</div>
      ${c.business_name ? `<div>${esc(c.business_name)}</div>` : ''}
      ${[c.address, [c.city, c.state, c.zip].filter(Boolean).join(', ')].filter(Boolean).map(l => `<div>${esc(l)}</div>`).join('')}
      ${c.phone ? `<div>${esc(c.phone)}</div>` : ''}${c.email ? `<div>${esc(c.email)}</div>` : ''}
    </td>
    <td style="vertical-align:top;text-align:right;font-size:11.5px">
      <div><strong>Account #</strong> ${esc(c.customer_number || '')}</div>
      <div><strong>Terms:</strong> ${c.terms_days} days</div>
      <div><strong>Credit limit:</strong> ${money(c.credit_limit)}</div>
      <div><strong>Last payment:</strong> ${st.last_payment ? `${money(st.last_payment.amount)} on ${dt(st.last_payment.date)}` : 'none'}</div>
    </td>
  </tr></table>
  <table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 12px auto"><tr>
    ${box('Opening balance', money(st.opening))}${box('Charges', money(st.totals.debits))}${box('Payments & credits', `-${money(st.totals.credits)}`)}${box('Closing balance', money(st.totals.closing), '', true)}
  </tr></table>
  <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:11px">
    <thead><tr>${th('Date')}${th('Doc #')}${th('Description')}${th('P.O. # / Ref')}${th('Applied to / Due')}${th('Charges', 'right')}${th('Credits', 'right')}${th('Balance', 'right')}</tr></thead>
    <tbody>
      <tr style="background:#fafafa">${td(st.period.start ? dt(st.period.start) : '')}${td('')}${td('<em>Opening balance</em>')}${td('')}${td('')}${td('')}${td('')}${td(money(st.opening), 'text-align:right;font-weight:600')}</tr>
      ${rows || `<tr><td colspan="8" style="padding:8px;color:#888">No activity in this period</td></tr>`}
      <tr style="background:#fafafa">${td(dt(st.period.end))}${td('')}${td('<strong>Closing balance</strong>')}${td('')}${td('')}${td(money(st.totals.debits), 'text-align:right')}${td(money(st.totals.credits), 'text-align:right')}${td(`<strong>${money(st.totals.closing)}</strong>`, 'text-align:right')}</tr>
    </tbody>
  </table>
  ${openItems}
  <div style="margin-top:12px;font-size:10px;color:#666">Credit notes and payments list the invoices they were applied to. Please quote your account number with payment. Questions about this statement: ${esc(s.store_phone || s.store_email || '')}</div>
</div>`;
}

function statementDocHtml(title, sections) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>@page{size:letter;margin:12mm}@media print{body{background:#fff!important}}div[style*="page-break-after"]:last-child{page-break-after:auto!important}</style></head>
<body style="margin:0;padding:16px;font-family:Arial,sans-serif;font-size:12px;color:#111;background:#fff">${sections}</body></html>`;
}

// ── Customer Aging Detail ─────────────────────────────────────────
// Every open invoice with its due date, age and P.O. #, and under it each
// payment (P), credit note (C) and write-off (W) applied to it — so a customer
// can see which invoice a credit note went against — then credits not yet
// applied, and the aged balances. Data from lib/arDetail.js.
function buildArDetailHtml(d, s, origin) {
  const c = d.customer;
  const name = `${c.first_name || ''} ${c.last_name || ''}`.trim();
  const dt = v => fmtDate(v, { month: '2-digit', day: '2-digit', year: 'numeric' });
  const money = num2;
  const t = d.totals;
  const pct = n => (t.open_invoices > 0 ? `${((n / t.open_invoices) * 100).toFixed(2)}%` : '0.00%');
  const td = (v, extra = '') => `<td style="padding:4px 6px;border-bottom:1px solid #eee;${extra}">${v}</td>`;
  const typeName = { T: 'Invoice', P: 'Payment', C: 'Credit note', W: 'Write-off' };
  const rows = d.invoices.map(inv => {
    const invRow = `<tr style="background:#fafafa">
      ${td(`<strong>${esc(inv.number)}</strong>`)}${td(esc(inv.number))}${td(inv.kind === 'store_credit' ? 'S <span style="color:#888;font-size:10px">store credit used</span>' : `T${inv.kind === 'legacy' ? ' <span style="color:#888;font-size:10px">legacy</span>' : ''}`)}
      ${td(dt(inv.date))}${td(dt(inv.due_date))}${td(esc(inv.reference || ''))}
      ${td(money(inv.amount), 'text-align:right')}${td(inv.age_days, 'text-align:right')}
      ${td(`<strong>${money(inv.balance_due)}</strong>`, 'text-align:right')}</tr>`;
    const applied = inv.applied.map(a => `<tr style="color:#444">
      ${td(`&nbsp;&nbsp;↳ ${esc(a.number)}`)}${td(esc(inv.number))}${td(`<span title="${typeName[a.type]}">${a.type}</span>`)}
      ${td(dt(a.date))}${td('')}${td(esc(a.reference || ''))}
      ${td(`-${money(a.amount)}`, `text-align:right;color:${a.type === 'C' ? '#7c3aed' : BRAND.green}`)}${td('')}${td('')}</tr>`).join('');
    return invRow + applied;
  }).join('');
  const credits = d.unapplied.map(u => `<tr style="color:#444">
      ${td(`<strong>${esc(u.number)}</strong>`)}${td('<em>On account</em>')}${td(u.type)}${td(dt(u.date))}${td('')}${td(esc(u.reference || ''))}
      ${td(`-${money(u.amount)}`, 'text-align:right')}${td(u.age_days, 'text-align:right')}
      ${td(`<strong>-${money(u.unapplied)}</strong>`, 'text-align:right;color:#7c3aed')}</tr>`).join('');
  const th = (v, align = 'left') => `<th style="padding:6px;border-bottom:2px solid #333;text-align:${align};font-size:11px;text-transform:uppercase">${v}</th>`;
  const box = (label, value, sub = '') => `<td style="padding:6px 10px;border:1px solid #ddd;text-align:right"><div style="font-size:10px;color:#666;text-transform:uppercase">${label}</div><div style="font-weight:700">${value}</div>${sub ? `<div style="font-size:10px;color:#666">${sub}</div>` : ''}</td>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Customer Aging Detail – ${esc(name)}</title>
<style>@page{size:letter landscape;margin:12mm}@media print{body{background:#fff!important}}</style></head>
<body style="margin:0;padding:16px;font-family:Arial,sans-serif;font-size:12px;color:#111;background:#fff">
  <table width="100%" cellpadding="0" cellspacing="0"><tr>
    <td style="vertical-align:top;font-size:11px;color:#555">Date ${fmtDate(new Date())} &nbsp;Time ${fmtDateTime(new Date(), { hour: 'numeric', minute: '2-digit' })}</td>
    <td style="text-align:center">${origin ? `<div>${logoImgTag(s, origin)}</div>` : ''}<div style="font-size:16px;font-weight:700">${esc(s.store_name || 'My Store')}</div>
      <div style="font-size:13px;font-weight:700;letter-spacing:3px;margin-top:2px">CUSTOMER AGING DETAIL</div>
      <div style="font-size:11px;color:#555">As of ${dt(d.as_of)}</div></td>
    <td style="text-align:right;vertical-align:top;font-size:11px;color:#555">${esc(s.store_phone || '')}</td>
  </tr></table>
  <table width="100%" cellpadding="0" cellspacing="0" style="margin:14px 0 10px;font-size:12px"><tr>
    <td style="vertical-align:top;width:50%">
      <div><strong>Customer #</strong> ${esc(c.customer_number || '')}</div>
      <div style="font-size:14px;font-weight:700;margin-top:2px">${esc(name)}</div>
      ${c.business_name ? `<div>${esc(c.business_name)}</div>` : ''}
      ${[c.address, [c.city, c.state, c.zip].filter(Boolean).join(', ')].filter(Boolean).map(l => `<div>${esc(l)}</div>`).join('')}
      ${c.phone ? `<div>Phone: ${esc(c.phone)}</div>` : ''}${c.email ? `<div>${esc(c.email)}</div>` : ''}
    </td>
    <td style="vertical-align:top;text-align:right">
      <div><strong>Credit limit:</strong> ${money(c.credit_limit)}</div>
      <div><strong>Last payment:</strong> ${d.last_payment ? `${money(d.last_payment.amount)} on ${dt(d.last_payment.date)}` : 'none'}</div>
      <div><strong>Terms:</strong> ${c.terms_days} days</div>
    </td>
  </tr></table>
  <table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-bottom:14px;margin-left:auto"><tr>
    ${box('Balance', money(t.balance))}${box('Open invoices', money(t.open_invoices))}
    ${box('Current', money(t.aging.current), pct(t.aging.current))}${box('31 - 60 days', money(t.aging.d31_60), pct(t.aging.d31_60))}
    ${box('61 - 90 days', money(t.aging.d61_90), pct(t.aging.d61_90))}${box('Over 90 days', money(t.aging.over_90), pct(t.aging.over_90))}
    ${box('Unapplied credits', t.unapplied > 0 ? `-${money(t.unapplied)}` : '0.00')}
  </tr></table>
  <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:11.5px">
    <thead><tr>${th('Doc #')}${th('Apply to doc #')}${th('Type')}${th('Doc date')}${th('Due date')}${th('P.O. # / Reference')}${th('Amount', 'right')}${th('Age', 'right')}${th('Balance due', 'right')}</tr></thead>
    <tbody>${rows || `<tr><td colspan="9" style="padding:10px;color:#888;text-align:center">No open invoices</td></tr>`}${credits}</tbody>
  </table>
  <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:10px"><tr>
    <td style="font-size:10px;color:#666">Type: T = invoice, S = sale paid with store credit, P = payment, C = credit note, W = write-off. Age = days since the document date. Payments and credit notes are shown under the invoice they were applied to.</td>
    <td style="text-align:right;font-size:13px;white-space:nowrap"><strong>Customer open document balance: ${money(t.balance)}</strong></td>
  </tr></table>
</body></html>`;
}

router.get('/aging-detail-preview/:customer_id', requireAnyPermission('accounts', 'customers'), async (req, res) => {
  try {
    const detail = await customerArDetail(db, req.params.customer_id, { all: req.query.all === '1' });
    if (!detail) return res.status(404).send('<p>Customer not found</p>');
    res.setHeader('Content-Type', 'text/html');
    res.send(buildArDetailHtml(detail, await getSettings(), `${req.protocol}://${req.get('host')}`));
  } catch(e) { res.status(500).send(`<p>Error: ${esc(e.message)}</p>`); }
});

router.post('/send-aging-detail/:customer_id', requireAnyPermission('accounts', 'customers'), async (req, res) => {
  const to = String(req.body.to || '').trim();
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });
  try {
    const detail = await customerArDetail(db, req.params.customer_id, { all: req.body.all === true || req.body.all === '1' });
    if (!detail) return res.status(404).json({ error: 'Customer not found' });
    const s = await getSettings();
    const html = buildArDetailHtml(detail, s, `${req.protocol}://${req.get('host')}`);
    const name = `${detail.customer.first_name || ''} ${detail.customer.last_name || ''}`.trim();
    try {
      await createTransporter(s).sendMail({
        from: `"${s.email_from_name || s.store_name || 'POS System'}" <${s.email_smtp_user || s.store_email || ''}>`,
        to, subject: `Account Detail – ${name} | ${s.store_name || 'Our Store'}`, html,
      });
      res.json({ success: true, message: `Account detail sent to ${to}` });
    } catch(e) { res.status(500).json({ error: `Failed to send email: ${e.message}` }); }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

const stmtRange = q => ({ start: /^\d{4}-\d{2}-\d{2}$/.test(q.start || '') ? q.start : null, end: /^\d{4}-\d{2}-\d{2}$/.test(q.end || '') ? q.end : null });

router.get('/statement-preview/:customer_id', requireAnyPermission('accounts', 'customers'), async (req, res) => {
  try {
    const st = await customerStatement(db, req.params.customer_id, stmtRange(req.query));
    if (!st) return res.status(404).send('<p>Customer not found</p>');
    res.setHeader('Content-Type', 'text/html');
    res.send(statementDocHtml(`Statement – ${st.customer.first_name} ${st.customer.last_name}`, statementSectionHtml(st, await getSettings(), `${req.protocol}://${req.get('host')}`)));
  } catch(e) { res.status(500).send(`<p>Error: ${esc(e.message)}</p>`); }
});

// The statement's lines as a spreadsheet (CSV).
router.get('/statement-csv/:customer_id', requireAnyPermission('accounts', 'customers'), async (req, res) => {
  try {
    const st = await customerStatement(db, req.params.customer_id, stmtRange(req.query));
    if (!st) return res.status(404).json({ error: 'Customer not found' });
    const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const out = [['Date', 'Doc #', 'Type', 'Description', 'P.O. # / Ref', 'Applied to', 'Due', 'Charges', 'Credits', 'Balance'].map(q).join(',')];
    out.push(['', '', '', 'Opening balance', '', '', '', '', '', st.opening.toFixed(2)].map(q).join(','));
    for (const l of st.lines) out.push([l.date, l.number, l.type, l.description, l.reference, l.applied_to, l.due_date, l.debit ? l.debit.toFixed(2) : '', l.credit ? l.credit.toFixed(2) : '', l.balance.toFixed(2)].map(q).join(','));
    out.push(['', '', '', 'Closing balance', '', '', '', st.totals.debits.toFixed(2), st.totals.credits.toFixed(2), st.totals.closing.toFixed(2)].map(q).join(','));
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="statement-${st.customer.customer_number || st.customer.id}-${st.period.end}.csv"`);
    res.send(out.join('\r\n'));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Several statements in one printable document: ?ids=1,2,3, or every active
// credit customer with a balance (?scope=balance, the default) or all of them
// (?scope=all).
router.get('/statements-batch', requirePermission('accounts'), async (req, res) => {
  try {
    let ids = String(req.query.ids || '').split(',').map(Number).filter(Boolean);
    if (!ids.length) {
      const { rows } = await db.execute(`SELECT id FROM customers WHERE credit_enabled = 1 AND active = 1${req.query.scope === 'all' ? '' : ' AND ABS(account_balance) > 0.005'} ORDER BY last_name, first_name`);
      ids = rows.map(r => r.id);
    }
    if (ids.length > 1000) return res.status(400).send('<p>That is more than 1,000 statements — narrow the list.</p>');
    const s = await getSettings();
    const origin = `${req.protocol}://${req.get('host')}`;
    const sections = [];
    for (const id of ids) {
      const st = await customerStatement(db, id, stmtRange(req.query));
      if (st) sections.push(statementSectionHtml(st, s, origin));
    }
    res.setHeader('Content-Type', 'text/html');
    res.send(statementDocHtml(`Statements (${sections.length})`, sections.join('') || '<p>No customers to print.</p>'));
  } catch(e) { res.status(500).send(`<p>Error: ${esc(e.message)}</p>`); }
});

// Email a customer their statement
router.post('/send-statement/:customer_id', requireAnyPermission('accounts', 'customers'), async (req, res) => {
  const to = String(req.body.to || '').trim();
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });
  try {
    const st = await customerStatement(db, req.params.customer_id, stmtRange(req.body));
    if (!st) return res.status(404).json({ error: 'Customer not found' });
    const s = await getSettings();
    const customerName = `${st.customer.first_name} ${st.customer.last_name}`;
    const html = statementDocHtml(`Statement – ${customerName}`, statementSectionHtml(st, s, `${req.protocol}://${req.get('host')}`));
    try {
      await createTransporter(s).sendMail({
        from: `"${s.email_from_name || s.store_name || 'POS System'}" <${s.email_smtp_user || s.store_email || ''}>`,
        to, subject: `Account Statement – ${customerName} | ${s.store_name || 'Our Store'}`, html,
      });
      res.json({ success: true, message: `Statement sent to ${to}` });
    } catch(e) { res.status(500).json({ error: `Failed to send email: ${e.message}` }); }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Test SMTP connection
router.post('/test', requirePermission('settings'), async (req, res) => {
  try {
    const s = await getSettings();
    const host = req.body.host || s.email_smtp_host;
    const port = parseInt(req.body.port || s.email_smtp_port || 587);
    const user = req.body.user || s.email_smtp_user;
    const pass = req.body.pass !== undefined ? req.body.pass : (s.email_smtp_pass || '');
    const secure = req.body.secure !== undefined ? req.body.secure === true || req.body.secure === 'true' : s.email_smtp_secure === 'true';

    if (!host) return res.status(400).json({ error: 'SMTP host is required' });

    try {
      const transporter = nodemailer.createTransport({
        host, port, secure,
        auth: user ? { user, pass } : undefined,
      });
      await transporter.verify();
      res.json({ success: true, message: 'SMTP connection successful' });
    } catch (e) {
      res.status(500).json({ error: `SMTP connection failed: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

function buildWorkOrderReadyHtml(wo, s) {
  const storeName = s.store_name || 'My Store';

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Work Order ${wo.wo_number} Ready</title></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table width="480" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    ${docHeader(storeName, wo.branch_name, s.store_address, s.store_phone, 'Ready for Pickup', `Ref: ${wo.wo_number}`)}
    <tr><td style="padding:0 24px 20px">
      ${wo.customer_name ? docRow('Customer', wo.customer_name) : ''}
      ${wo.item_label ? docRow('Item', wo.item_label) : ''}
      ${wo.item_serial ? docRow('Item #', wo.item_serial) : ''}
      ${(wo.accessories || []).length ? docRow('Accessories', wo.accessories.map(a => `A${a.line_no} ${a.name}`).join(', ')) : ''}
      ${docRow('Completed', wo.completed_at ? fmtDateTime(wo.completed_at) : '—')}
      ${docRow('Pickup By', wo.pickup_due_date ? fmtDate(wo.pickup_due_date) : '—', '#dc2626')}
      <div style="text-align:center;margin-top:20px;font-size:14px;color:#333">Your item is ready for pickup. Please bring this reference number with you.</div>
      <div style="text-align:center;margin-top:16px;font-size:11px;color:#999">Pickup must happen by the date above.</div>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

// Mirrors send-cancellation-receipt exactly — same getSettings/
// createTransporter/sendMail sequence every other doc-email route uses.
router.post('/send-work-order-ready/:id', requireAuth, async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });
  try {
    const { rows: [wo] } = await db.execute({ sql: `SELECT wo.*, c.first_name || ' ' || c.last_name as customer_name, b.name as branch_name
      FROM work_orders wo LEFT JOIN customers c ON wo.customer_id = c.id LEFT JOIN branches b ON wo.branch_id = b.id WHERE wo.id = ?`, args: [req.params.id] });
    if (!wo) return res.status(404).json({ error: 'Work order not found' });
    wo.accessories = (await db.execute({ sql: 'SELECT * FROM work_order_accessories WHERE work_order_id = ? ORDER BY line_no', args: [wo.id] })).rows;

    const s = await getSettings();
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `Ready for Pickup - ${wo.wo_number} from ${s.store_name || 'Our Store'}`,
        html: buildWorkOrderReadyHtml(wo, s),
      });
      res.json({ success: true, message: `Notification sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Full work-order invoice (print / email) ────────────────────────────────
// Distinct from buildWorkOrderReadyHtml above (a short "ready for pickup"
// notice) — this is the itemized document: assessment fee, estimate, parts,
// deposit, balance due, everything a customer or cashier needs to see what's
// owed. routes/work-orders.js has its own richer GET /:id (tasks, status log,
// item sourcing) for the management UI; this only needs items, so it re-queries
// directly rather than importing that route's private helpers.
async function loadWorkOrderForInvoice(id) {
  const { rows: [wo] } = await db.execute({ sql: `SELECT wo.*, c.first_name || ' ' || c.last_name as customer_name, c.phone as customer_phone, c.email as customer_email, ${BILL_TO_COLS}, b.name as branch_name,
    (SELECT first_name || ' ' || last_name FROM employees WHERE id = wo.employee_id) as intake_by_name
    FROM work_orders wo
    LEFT JOIN customers c ON wo.customer_id = c.id
    LEFT JOIN branches b ON wo.branch_id = b.id
    WHERE wo.id = ?`, args: [id] });
  if (!wo) return null;
  const { rows: items } = await db.execute({ sql: 'SELECT * FROM work_order_items WHERE work_order_id = ? ORDER BY id', args: [id] });
  wo.items = items;
  wo.accessories = (await db.execute({ sql: 'SELECT * FROM work_order_accessories WHERE work_order_id = ? ORDER BY line_no', args: [id] })).rows;
  return wo;
}

const WO_STATUS_LABELS = {
  intake: 'Intake', assessed: 'Assessed', pending_deposit: 'Pending Deposit', in_progress: 'In Progress',
  awaiting_signoff: 'Awaiting Sign-Off', awaiting_parts: 'Awaiting Parts', complete: 'Complete',
  awaiting_pickup: 'Awaiting Pickup', picked_up: 'Picked Up', cancelled: 'Cancelled', not_worth_fixing: 'Not Worth Fixing',
};

// The invoice's figures, shared by the HTML and PDF versions: service lines
// (assessment fee, labour, consumables), then each part, with GCT per line —
// labour/consumables at the snapshotted estimate_tax_rate, each part at its
// own tax_rate, the assessment fee at assessment_fee_tax_rate. The
// assessment fee is a non-refundable deposit: charged as a line and, once
// paid, taken off as a deposit, so the balance due matches PATCH
// /work-orders/:id/final-payment (estimate + parts + their GCT − deposit).
function workOrderInvoiceFigures(wo) {
  const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const est = (parseFloat(wo.estimate_tax_rate) || 0) / 100;
  const services = [];
  const fee = parseFloat(wo.assessment_fee) || 0;
  if (fee > 0) services.push({ name: 'Assessment Fee (non-refundable deposit)', sub: wo.assessment_fee_name || '', qty: 1, unit: fee, gct: r2(fee * (parseFloat(wo.assessment_fee_tax_rate) || 0) / 100), total: fee });
  if (wo.status !== 'intake') {
    const labour = parseFloat(wo.estimate_labor) || 0, consumables = parseFloat(wo.estimate_consumables) || 0;
    services.push({ name: 'Labour', sub: wo.is_express ? 'Express same-day service, +25%' : '', qty: 1, unit: labour, gct: r2(labour * est), total: labour });
    if (consumables > 0) services.push({ name: 'Consumables', sub: wo.is_express ? 'Express same-day service, +25%' : '', qty: 1, unit: consumables, gct: r2(consumables * est), total: consumables });
  }
  const parts = (wo.items || []).map(i => ({ name: i.product_name, sub: [i.sku, i.is_customer_supplied ? 'Supplied by customer' : ''].filter(Boolean).join(' · '),
    qty: i.quantity, unit: parseFloat(i.unit_price) || 0, gct: r2((parseFloat(i.total) || 0) * (parseFloat(i.tax_rate) || 0) / 100), total: parseFloat(i.total) || 0 }));
  const sum = (list, k) => r2(list.reduce((t, l) => t + l[k], 0));
  const servicesTotal = sum(services, 'total'), partsTotal = sum(parts, 'total');
  const partsGct = sum(parts, 'gct');
  const gct = r2(sum(services, 'gct') + partsGct);
  const total = r2(servicesTotal + partsTotal + gct);
  const assessmentPaid = fee > 0 && wo.assessment_transaction_id ? r2(fee + (services[0]?.gct || 0)) : 0;
  const deposit = parseFloat(wo.deposit_amount) || 0;
  const balanceDue = Math.max(0, r2(total - assessmentPaid - deposit));
  return { services, parts, servicesTotal, partsTotal, partsGct, gct, total, assessmentPaid, deposit, balanceDue };
}

function buildWorkOrderInvoiceHtml(wo, s, { print = false } = {}) {
  const storeName = s.store_name || 'My Store';
  const storeAddr = s.store_address || '';
  const storePhone = s.store_phone || '';
  const footer = footerHtml(s);
  const f = workOrderInvoiceFigures(wo);
  const th = (label, align = 'left') => `<th style="padding:8px;text-align:${align};font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">${label}</th>`;
  const lineRow = l => `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${l.name}${l.sub ? `<br><span style="color:#888;font-size:11px">${l.sub}</span>` : ''}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:center">${l.qty}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right">${fmt(l.unit)}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right">${l.gct > 0 ? fmt(l.gct) : '—'}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;text-align:right;font-weight:600">${fmt(l.total)}</td>
    </tr>`;
  const lineTable = (title, lines, footRows) => `<table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px;margin-bottom:12px">
        <thead><tr style="background:#f9fafb">${th(title)}${th('Qty', 'center')}${th('Unit Price', 'right')}${th('GCT', 'right')}${th('Total', 'right')}</tr></thead>
        <tbody>${lines.map(lineRow).join('')}${footRows || ''}</tbody>
      </table>`;
  const servicesTable = f.services.length ? lineTable('Service', f.services) : '';
  const partsTable = f.parts.length ? lineTable('Part', f.parts, `
    <tr style="background:#f9fafb">
      <td colspan="3" style="padding:8px;font-weight:700">Parts Total</td>
      <td style="padding:8px;text-align:right;font-weight:600">${f.partsGct > 0 ? fmt(f.partsGct) : '—'}</td>
      <td style="padding:8px;text-align:right;font-weight:700">${fmt(f.partsTotal)}</td>
    </tr>`) : '';

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Service and Repair Tax Invoice ${wo.wo_number}</title>
${print ? PRINT_PAGE_STYLE : ''}
</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table class="page-wrap" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table class="page" width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${storeName}</div>
      ${wo.branch_name ? `<div style="color:#ffffff;font-size:13px;margin-top:4px">${wo.branch_name}</div>` : ''}
      ${storeAddr ? `<div style="color:#ffffff;font-size:12px;margin-top:2px">${storeAddr}</div>` : ''}
      ${storePhone ? `<div style="color:#ffffff;font-size:12px">${storePhone}</div>` : ''}
    </td></tr>
    <tr><td style="padding:20px 24px">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:16px">
        <div>
          <div style="font-size:20px;font-weight:700;color:${BRAND.black}">SERVICE AND REPAIR TAX INVOICE</div>
          <div style="font-size:13px;color:#888;margin-top:2px">${wo.wo_number}</div>
        </div>
      </div>
      ${billToRowHtml(wo, [['Invoice #', wo.wo_number], ['P.O. #', poValueHtml(wo.po_number)], ['Status', `${WO_STATUS_LABELS[wo.status] || wo.status}${wo.is_express ? ' (Express)' : ''}`], ['Opened', fmtDate(wo.created_at)], ['Taken In By', esc(wo.intake_by_name || '')], ['Pickup Due', wo.pickup_due_date ? new Date(wo.pickup_due_date + 'T00:00:00').toLocaleDateString() : '']], [wo.customer_phone, wo.customer_email])}
      <div style="font-size:13px;color:#444;margin-bottom:16px">
        <strong>Description:</strong> ${wo.description}
        ${wo.item_label ? `<br><strong>Item:</strong> ${wo.item_label}` : ''}
        ${wo.item_serial ? `<br><strong>Item #:</strong> ${wo.item_serial}` : ''}
      </div>
      ${(wo.accessories || []).length ? `<table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;font-size:13px;margin-bottom:16px">
        <thead><tr style="background:#f9fafb">
          <th style="padding:8px;text-align:left;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">#</th>
          <th style="padding:8px;text-align:left;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Accessory Handed In</th>
          <th style="padding:8px;text-align:left;font-size:12px;color:#666;border-bottom:1px solid #e8e8e8">Item #</th>
        </tr></thead>
        <tbody>${wo.accessories.map(a => `<tr>
          <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;font-weight:600">A${a.line_no}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${a.name}<br><span style="color:#888;font-size:11px">${a.description}</span></td>
          <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${a.serial_number || '—'}</td>
        </tr>`).join('')}</tbody>
      </table>` : ''}
      ${servicesTable}
      ${partsTable}
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#444;margin-top:12px">
        ${f.services.length ? `<tr><td style="padding:3px 0">Services</td><td style="text-align:right">${fmt(f.servicesTotal)}</td></tr>` : ''}
        ${f.parts.length ? `<tr><td style="padding:3px 0">Parts</td><td style="text-align:right">${fmt(f.partsTotal)}</td></tr>` : ''}
        <tr><td style="padding:3px 0">GCT</td><td style="text-align:right">${fmt(f.gct)}</td></tr>
        <tr><td style="padding:3px 0;font-weight:700">Total</td><td style="text-align:right;font-weight:700">${fmt(f.total)}</td></tr>
        ${f.assessmentPaid > 0 ? `<tr><td style="padding:3px 0">Less Non-Refundable Deposit Paid (assessment fee)</td><td style="text-align:right">-${fmt(f.assessmentPaid)}</td></tr>` : ''}
        ${f.deposit > 0 ? `<tr><td style="padding:3px 0">Less Deposit${wo.deposit_transaction_id ? ' Paid' : ''}</td><td style="text-align:right">-${fmt(f.deposit)}</td></tr>` : ''}
        <tr><td colspan="2"><hr style="border:none;border-top:2px solid #111;margin:8px 0"></td></tr>
        <tr><td style="font-size:16px;font-weight:700;color:${BRAND.black}">BALANCE DUE</td><td style="font-size:16px;font-weight:700;color:${BRAND.black};text-align:right">${fmt(f.balanceDue)}${wo.final_transaction_id ? ' <span style="color:${BRAND.green};font-size:11px;font-weight:400">(paid)</span>' : ''}</td></tr>
      </table>
      ${f.assessmentPaid > 0 || (wo.status === 'intake' && parseFloat(wo.assessment_fee) > 0) ? `<div style="margin-top:10px;font-size:11px;color:#666">The assessment fee is a non-refundable deposit.</div>` : ''}
      ${wo.estimate_notes ? `<div style="margin-top:16px;font-size:13px;color:#444"><strong>Estimate Notes:</strong> ${wo.estimate_notes}</div>` : ''}
      ${signatureLinesHtml(blankSignatureLabels())}
      <div style="text-align:center;margin-top:20px;font-size:13px;color:#666;font-style:italic">${footer}</div>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

// Work order invoice print preview — opened directly in a browser tab
// (Print button on the WO detail view and the cashier's final-payment
// modal), same shared-template pattern as po-preview/statement-preview.
router.get('/work-order-preview/:id', requireAuth, async (req, res) => {
  try {
    const wo = await loadWorkOrderForInvoice(req.params.id);
    if (!wo) return res.status(404).send('<p>Work order not found</p>');
    const s = await getSettings();
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('X-Pos-Document', 'work-order-invoice');
    res.send(buildWorkOrderInvoiceHtml(wo, s, { print: true }));
  } catch(e) { res.status(500).send(`<p>Error: ${e.message}</p>`); }
});

router.post('/send-work-order-invoice/:id', requireAuth, async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });
  try {
    const wo = await loadWorkOrderForInvoice(req.params.id);
    if (!wo) return res.status(404).json({ error: 'Work order not found' });
    const s = await getSettings();
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `Service and Repair Tax Invoice ${wo.wo_number} from ${s.store_name || 'Our Store'}`,
        ...(await documentEmailContent(req.body.as_pdf, s, workOrderInvoicePdfModel(wo, s), buildWorkOrderInvoiceHtml(wo, s))),
      });
      res.json({ success: true, message: `Service and Repair Tax Invoice sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Missed pickup: outreach + decision confirmation ───────────────────────
// Two distinct emails for the missed-pickup workflow (see routes/rentals.js):
// one to actually reach the customer when dispatch can't get to them, one to
// document — to the customer, in writing — what was agreed once staff has
// logged their decision. Neither expects or parses a reply; the customer's
// decision itself is recorded by staff via PATCH .../missed-pickup-confirm,
// not by anything in this email.

function buildMissedPickupContactHtml(agreement, message, s) {
  const storeName = s.store_name || 'My Store';
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Rental Pickup Follow-Up ${agreement.agreement_number}</title></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table width="480" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    ${docHeader(storeName, agreement.branch_name, s.store_address, s.store_phone, 'Rental Pickup Follow-Up', `Ref: ${agreement.agreement_number}`)}
    <tr><td style="padding:0 24px 20px">
      ${agreement.customer_name ? docRow('Customer', agreement.customer_name) : ''}
      <div style="margin-top:14px;font-size:14px;color:#333;white-space:pre-wrap">${message}</div>
      <div style="text-align:center;margin-top:20px;font-size:11px;color:#999">Please get in touch with us at your earliest convenience to arrange the pickup.</div>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

router.post('/send-missed-pickup-contact/:id', requireAuth, async (req, res) => {
  const { to, message } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });
  try {
    const { rows: [agreement] } = await db.execute({ sql: `SELECT ra.*, c.first_name || ' ' || c.last_name as customer_name, b.name as branch_name
      FROM rental_agreements ra LEFT JOIN customers c ON ra.customer_id = c.id LEFT JOIN branches b ON ra.branch_id = b.id WHERE ra.id = ?`, args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Rental agreement not found' });
    const s = await getSettings();
    const body = (message && message.trim()) || `We tried to pick up the item(s) on rental agreement ${agreement.agreement_number} as scheduled but weren't able to reach you. Please contact us so we can arrange the pickup.`;
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `Rental Pickup Follow-Up - ${agreement.agreement_number} from ${s.store_name || 'Our Store'}`,
        html: buildMissedPickupContactHtml(agreement, body, s),
      });
      res.json({ success: true, message: `Follow-up email sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

function buildMissedPickupConfirmationHtml(agreement, pause, s) {
  const storeName = s.store_name || 'My Store';
  const isContinue = pause.customer_confirmation === 'continue';
  const summary = isContinue
    ? `This confirms your rental (agreement ${agreement.agreement_number}) will continue. The new pickup date is <strong>${fmtDate(pause.due_date_after)}</strong>.`
    : `This confirms your rental (agreement ${agreement.agreement_number}) will be closed out. Our team will follow up to finalize the return.`;
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Rental Confirmation ${agreement.agreement_number}</title></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0">
<tr><td align="center">
  <table width="480" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}">
      <div style="color:#fff;font-size:22px;font-weight:700">${storeName}</div>
    </td></tr>
    <tr><td style="padding:20px 24px">
      <div style="font-size:18px;font-weight:700;color:${BRAND.black};margin-bottom:2px">Rental ${isContinue ? 'Continuation' : 'Stop'} Confirmation</div>
      <div style="font-size:13px;color:#888;margin-bottom:14px">Ref: ${agreement.agreement_number}</div>
      ${agreement.customer_name ? `<div style="font-size:13px;color:#444;margin-bottom:10px"><strong>Customer:</strong> ${agreement.customer_name}</div>` : ''}
      <div style="font-size:14px;color:#333">${summary}</div>
      <div style="text-align:center;margin-top:20px;font-size:11px;color:#999">If this doesn't match what you agreed to with our team, please contact us right away.</div>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

router.post('/send-missed-pickup-confirmation/:id', requireAuth, async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });
  try {
    const { rows: [agreement] } = await db.execute({ sql: `SELECT ra.*, c.first_name || ' ' || c.last_name as customer_name, b.name as branch_name
      FROM rental_agreements ra LEFT JOIN customers c ON ra.customer_id = c.id LEFT JOIN branches b ON ra.branch_id = b.id WHERE ra.id = ?`, args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Rental agreement not found' });
    const { rows: [pause] } = await db.execute({ sql: "SELECT * FROM rental_agreement_pauses WHERE agreement_id = ? AND reason = 'missed_pickup' AND customer_confirmation IS NOT NULL ORDER BY id DESC LIMIT 1", args: [req.params.id] });
    if (!pause) return res.status(400).json({ error: 'No recorded customer decision found for this agreement yet' });

    const s = await getSettings();
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `Rental ${pause.customer_confirmation === 'continue' ? 'Continuation' : 'Stop'} Confirmation - ${agreement.agreement_number} from ${s.store_name || 'Our Store'}`,
        html: buildMissedPickupConfirmationHtml(agreement, pause, s),
      });
      res.json({ success: true, message: `Confirmation email sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── "Attach as PDF" ─────────────────────────────────────────────────────────
// Quotations, invoices, purchase orders and GRNs can go out as a PDF attachment instead of an HTML
// email (the email dialog's "Attach as PDF" option — `as_pdf` in the request
// body). Each *PdfModel below maps the same data its HTML builder above uses
// onto lib/documentPdf.js's generic layout, so the PDF carries the same
// content; the email body becomes a short cover note.

const pdfDate = d => d ? fmtDate(d) : '';
const pdfDateTime = d => d ? fmtDateTime(d) : '';

function pdfStore(s, src = {}) {
  const addr = src.branch_address
    ? `${src.branch_address}${src.branch_city ? ', ' + src.branch_city : ''}${src.branch_state ? ' ' + src.branch_state : ''}${src.branch_zip ? ' ' + src.branch_zip : ''}`
    : s.store_address || '';
  return { name: s.store_name || 'My Store', branch: src.branch_name || '', address: addr, phone: src.branch_phone || s.store_phone || '', logo: s.company_logo_url || null };
}

const ITEM_COLUMNS = [{ label: 'Item', width: 4 }, { label: 'Qty', width: 0.8, align: 'center' }, { label: 'Unit Price', width: 1.4, align: 'right' }, { label: 'Total', width: 1.4, align: 'right' }];

function quotePdfModel(q, s) {
  const isSP = q.quote_type === 'special_project';
  const totals = quoteDocTotals(q);
  const deposit = Number(q.rental_deposit) || 0; // a Special Project's rental items
  const cols = isSP ? 7 : 5;
  const columns = isSP
    ? [{ label: 'Item No.', width: 1.2 }, { label: 'Item Description', width: 2.7 }, { label: 'Quantity', width: 1.3, align: 'right' }, { label: 'U.O.M', width: 0.8 }, { label: 'Rent Period', width: 1.3 }, { label: 'Unit Price', width: 1.2, align: 'right' }, { label: 'Extended Price', width: 1.5, align: 'right' }]
    : [{ label: 'SKU', width: 1.4 }, { label: 'Item', width: 3.4 }, ...ITEM_COLUMNS.slice(1)];
  const cells = i => isSP
    ? [i.sku || '', i.product_name, num2(i.quantity), i.sell_unit || '', rentPeriodLabel(i), fmt(i.unit_price), fmt(i.is_temp_item ? lineExtended(i) : i.total)]
    : [i.sku || '', i.product_name, i.quantity, fmt(i.unit_price), fmt(i.total)];
  return {
    store: pdfStore(s, q),
    title: 'QUOTATION', number: q.quote_number,
    meta: [['Date', pdfDate(q.created_at)], ['Valid Until', q.valid_until ? pdfDate(String(q.valid_until).slice(0, 10)) : ''], ['Branch', q.branch_name], ['Prepared By', q.created_by_name || '']],
    party: { label: 'Bill To', lines: [q.customer_name, q.customer_phone, q.customer_email] }, shipTo: shipToParty(q),
    tables: [{ mainCol: 1, columns, rows: (q.items || []).map(i => i.is_comment ? commentRowPdf(i.product_name, cols, 1) : i.serial_number ? commentRowPdf(`Serial: ${i.serial_number}`, cols, 1) : ({
      cells: cells(i),
      sub: lineDiscountLabel(i, docFxNow) || (parseFloat(i.discount_amount) > 0 ? `Price includes ${fmt(i.discount_amount)} discount` : ''),
    })) }],
    totals: [
      { label: 'Subtotal', value: fmt(totals.subtotal) },
      totals.discount > 0 ? { label: 'Discount', value: `-${fmt(totals.discount)}`, style: 'green' } : null,
      { label: 'Tax', value: fmt(q.tax_amount) },
      ...(deposit ? [{ label: 'Project Total', value: fmt(q.total) }, { label: 'Refundable Deposit', value: fmt(deposit) }] : []),
      { label: deposit ? 'TOTAL DUE' : 'TOTAL', value: fmt(q.total + deposit), style: 'grand' },
    ],
    notes: [currencyNote(q.total + deposit), q.notes ? `Notes: ${q.notes}` : ''],
    signatures: q.approval_signature ? [{ label: 'Approved By', name: q.approved_by_name || '', signedAt: pdfDateTime(q.approved_at), image: q.approval_signature }] : [],
    footer: s.receipt_footer || 'Thank you for your business!',
  };
}

// Same content as buildApprovedPoHtml — the supplier-facing approved PO.
function poPdfModel(po, s) {
  const pfmt = n => (po.currency ? `${po.currency} ` : '') + fmt(n);
  const discounts = (po.items || []).reduce((sum, i) => sum + (Number(i.vendor_discount) || 0), 0);
  return {
    store: pdfStore(s),
    title: poUnapprovedLabel(po) ? `PURCHASE ORDER - ${poUnapprovedLabel(po).replace('—', '-')}` : 'PURCHASE ORDER', number: po.po_number,
    meta: [['Approved', pdfDate(po.approved_at)], ['Branch', po.branch_name], ['Vendor Order #', po.vendor_order_number], ['Currency', po.currency]],
    party: { label: 'Supplier', lines: [po.supplier_name, po.supplier_contact, po.supplier_email] },
    tables: [{ columns: [{ label: 'Item', width: 3 }, { label: 'Qty', width: 0.7, align: 'center' }, { label: 'Unit', width: 1.1, align: 'center' }, { label: 'Unit Cost', width: 1.1, align: 'right' }, { label: 'Discount', width: 1.3, align: 'right' }, { label: 'Tax', width: 1.1, align: 'right' }, { label: 'Total', width: 1.3, align: 'right' }],
      rows: (po.items || []).map(i => ({
        cells: [orderLineUnit(i).name, i.quantity_ordered, orderLineUnit(i).unit, pfmt(i.unit_cost),
          i.vendor_discount > 0 ? `-${pfmt(i.vendor_discount)}${i.vendor_discount_percent != null ? ` (${i.vendor_discount_percent}%)` : ''}` : '-',
          i.tax_option === 'local' ? `GCT ${i.tax_rate}%` : 'No tax', pfmt(i.total)],
        sub: [i.item_type === 'service' ? 'Service' : '', i.sku, i.notes, i.product_url].filter(Boolean).join(' · '),
      })) }],
    totals: [
      discounts > 0 ? { label: 'Vendor discounts', value: `-${pfmt(discounts)}`, style: 'green' } : null,
      { label: 'Subtotal', value: pfmt(po.subtotal) },
      { label: 'GCT', value: pfmt(po.tax_amount) },
      { label: 'TOTAL', value: pfmt(po.total), style: 'grand' },
    ],
    notes: [po.notes ? `Notes: ${po.notes}` : ''],
    signatures: po.approval_signature ? [{ label: 'Approved By', name: po.approved_by_name || '', signedAt: pdfDateTime(po.approved_at), image: po.approval_signature }] : [],
    signatureAlign: 'right',
  };
}

// Same content as buildGrnHtml — ordered / received / damaged / good per line.
// What happened to a PO line at receiving, for the GRN: a substitute sent in
// its place, part of it substituted, or the rest closed short.
function poLineChangeNote(i, items) {
  const parts = [];
  if (i.substitute_for_item_id) {
    const o = (items || []).find(x => x.id === i.substitute_for_item_id);
    parts.push(`Substitute for ${o ? orderLineUnit(o).name : 'another item'}`);
  }
  if (Number(i.quantity_substituted) > 0) parts.push(`${Number(i.quantity_substituted)} substituted with another item`);
  if (Number(i.quantity_closed_short) > 0) parts.push(`${Number(i.quantity_closed_short)} closed short${i.closed_short_reason ? ` (${i.closed_short_reason})` : ''}`);
  return parts.join(' · ');
}

function grnPdfModel(po, s) {
  return {
    store: pdfStore(s),
    title: 'GOODS RECEIVED NOTE', number: po.po_number,
    meta: [['Date', fmtDate(new Date())], ['Branch', po.branch_name]],
    party: { label: 'Supplier', lines: [po.supplier_name, po.supplier_contact, po.supplier_email] },
    tables: [{ columns: [{ label: 'Item', width: 3.4 }, { label: 'Ordered', width: 1, align: 'center' }, { label: 'Unit', width: 1.1, align: 'center' }, { label: 'Received', width: 1, align: 'center' }, { label: 'Damaged', width: 1, align: 'center' }, { label: 'Good', width: 1, align: 'center' }],
      rows: (po.items || []).map(i => {
        const damaged = i.quantity_damaged || 0;
        return { cells: [orderLineUnit(i).name, i.quantity_ordered, orderLineUnit(i).unit, i.quantity_received || 0, damaged, (i.quantity_received || 0) - damaged], sub: [i.sku || '', poLineChangeNote(i, po.items)].filter(Boolean).join(' · ') };
      }) }],
    notes: [po.notes ? `Notes: ${po.notes}` : ''],
  };
}

function rentalQuotePdfModel(q, s) {
  const sum = rentalQuoteSummary(q);
  const period = q.due_date ? rentalQuotePeriod(q) : null;
  const utc = d => d.toLocaleDateString(undefined, { timeZone: 'UTC' });
  const customerAddr = [q.customer_address, q.customer_city, q.customer_state, q.customer_zip].filter(Boolean).join(', ');
  const services = [
    q.delivery_required ? { cells: ['Delivery', fmt(sum.delivery)], sub: q.delivery_address || (customerAddr ? `To: ${customerAddr}` : 'To the customer’s address on file') } : null,
    q.pickup_required ? { cells: ['Pickup', fmt(sum.pickup)], sub: 'Collection of the equipment from the customer at the end of the rental' } : null,
    q.operator_required ? { cells: ['Operator', fmt(sum.operator)], sub: 'Trained operator provided to run the equipment' } : null,
  ].filter(Boolean);
  return {
    store: pdfStore(s, q),
    title: 'RENTAL QUOTATION', number: q.quote_number,
    meta: [['Date', pdfDate(q.created_at)], ['Branch', q.branch_name], ['Prepared By', q.created_by_name]],
    party: { label: 'Customer', lines: [q.customer_name ? `${q.customer_name}${q.customer_number ? ` (${q.customer_number})` : ''}` : '', customerAddr, q.customer_phone, q.customer_email] }, shipTo: shipToParty(q),
    info: period ? [['Rental Period', `${utc(period.start)} - ${utc(period.due)} (${period.days} day${period.days === 1 ? '' : 's'})`], ['Return Due', utc(period.due)], ...((q.items || [])[0]?.rental_branch_name ? [['Equipment At', q.items[0].rental_branch_name]] : [])] : [],
    tables: [
      { heading: 'Rental Items', mainCol: 1, columns: [{ label: 'SKU', width: 1.4 }, { label: 'Item', width: 4 }, { label: 'Qty', width: 0.8, align: 'center' }, { label: 'Est. Rental Fee', width: 1.8, align: 'right' }],
        rows: (q.items || []).map(i => {
          const tag = i.parent_item_id ? (i.is_mandatory ? 'Included accessory' : 'Optional accessory') : '';
          return { indent: !!i.parent_item_id, cells: [i.sku || '', i.product_name, i.quantity, i.is_mandatory ? 'Included' : fmt(i.total)],
            sub: [tag, rentalRateCard(i), i.condition_out ? `Condition out: ${i.condition_out}` : ''].filter(Boolean).join(' · ') };
        }) },
      { heading: 'Additional Services', columns: [{ label: 'Service', width: 6 }, { label: 'Amount', width: 1.8, align: 'right' }], rows: services },
    ],
    totals: [
      { label: 'Rental Fees (estimated)', value: fmt(sum.rental_fees) },
      sum.discount > 0 ? { label: 'Discount', value: `-${fmt(sum.discount)}`, style: 'green' } : null,
      { label: 'Sales Tax', value: fmt(sum.tax) },
      q.delivery_required ? { label: 'Delivery', value: fmt(sum.delivery) } : null,
      q.pickup_required ? { label: 'Pickup', value: fmt(sum.pickup) } : null,
      q.operator_required ? { label: 'Operator', value: fmt(sum.operator) } : null,
      { label: 'Refundable Deposit', value: sum.deposit_waived ? (sum.deposit_waived_reason === 'credit' ? 'Not required (credit)' : 'Waived (operator)') : fmt(sum.deposit) },
      { label: 'TOTAL DUE AT CHECKOUT', value: fmt(sum.total), style: 'grand' },
    ],
    notes: [
      currencyNote(sum.total),
      sum.deposit_waived ? '' : `The refundable deposit (${fmt(sum.deposit)}) is returned when the equipment comes back on time and in the condition it went out; late return or damage charges are deducted from it.`,
      'Rental fees are estimated for the period shown and are finalized at checkout based on the actual checkout time and return due date.',
      q.notes ? `Notes: ${q.notes}` : '',
    ],
    footer: s.receipt_footer || 'Thank you for your business!',
  };
}

function receiptPdfModel(tx, s) {
  return {
    store: pdfStore(s, tx),
    title: receiptDocTitle(tx).toUpperCase(), number: tx.transaction_number,
    meta: [['Date', pdfDateTime(tx.created_at)], ['P.O. #', txPoNumber(tx) || '________________'], ['Quotation', tx.source_quote_number]],
    party: { label: 'Bill To', boldFirst: true, lines: [tx.customer_name || 'Cash Customer', ...billToLines(tx)] }, shipTo: shipToParty(tx),
    info: [['Created By', tx.created_by_name], ['Cashier', tx.employee_name], ['Payment', (tx.payment_method || '').replace(/_/g, ' ').toUpperCase()]],
    tables: [{ columns: ITEM_COLUMNS, rows: (tx.items || []).map(i => {
      if (i.is_comment) return commentRowPdf(i.product_name, ITEM_COLUMNS.length);
      if (i.serial_number) return commentRowPdf(`Serial: ${i.serial_number}`, ITEM_COLUMNS.length);
      const gross = (parseFloat(i.unit_price) || 0) * (parseFloat(i.quantity) || 0);
      const pct = parseFloat(i.discount_percent) || (parseFloat(i.discount_amount) > 0 && gross > 0 ? parseFloat((i.discount_amount / gross * 100).toFixed(2)) : 0);
      return { cells: [i.product_name, i.quantity, fmt(i.unit_price), fmt(i.total)], sub: [i.sku, pct > 0 ? `less ${i.discount_fixed > 0 ? fmt(i.discount_amount) : `${pct}% (-${fmt(i.discount_amount)})`}` : ''].filter(Boolean).join(' · ') };
    }) },
      ...(tx.layaway ? [{ heading: `Items on Layaway ${tx.layaway.plan_number}`, columns: ITEM_COLUMNS, rows: [
        ...tx.layaway.items.map(i => ({ cells: [i.product_name, i.quantity, fmt(i.unit_price), fmt(i.line_total)], sub: i.sku || '' })),
      ] }] : []),
    ],
    notes: docFxNow ? [currencyNote(tx.total)] : tx.layaway ? [`Layaway ${tx.layaway.plan_number}: ${layawaySummaryRows(tx.layaway).map(([k, v]) => `${k} ${v}`).join(', ')}`] : [],
    totals: [
      ...(ld => ld > 0 ? [{ label: 'Before Discounts', value: fmt(parseFloat(tx.subtotal) - projectDepositOf(tx) + ld) }, { label: 'Line Discounts', value: `-${fmt(ld)}`, style: 'green' }] : [])(lineDiscountTotal(tx)),
      { label: 'Subtotal', value: fmt(tx.subtotal - projectDepositOf(tx)) },
      parseFloat(tx.discount_amount) > 0 && tx.discount_pre_tax ? { label: 'Discount', value: `-${fmt(tx.discount_amount)}`, style: 'green' } : null,
      tx.tax_exempt ? { label: `Tax Exempt${tx.tax_exemption_number ? ` (Ref: ${tx.tax_exemption_number})` : ''}`, value: '-' } : { label: 'Tax', value: fmt(tx.tax_amount) },
      parseFloat(tx.discount_amount) > 0 && !tx.discount_pre_tax ? { label: 'Discount', value: `-${fmt(tx.discount_amount)}`, style: 'green' } : null,
      projectDepositOf(tx) ? { label: 'Refundable Deposit', value: fmt(projectDepositOf(tx)) } : null,
      { label: 'TOTAL', value: fmt(tx.total), style: 'grand' },
      parseFloat(tx.change_amount) > 0 ? { label: 'Change', value: fmt(tx.change_amount), style: 'muted' } : null,
    ],
    signatures: wantsInvoiceSignatures(tx) ? blankSignatureLabels().map(label => ({ label })) : [],
    footer: s.receipt_footer || 'Thank you for your business!',
  };
}

function rentalInvoicePdfModel(agreement, tx, s) {
  const depositLine = (tx.items || []).find(i => i.sku === 'DEPOSIT' && i.total > 0);
  let breakdown = null;
  if (depositLine) {
    const serviceTotal = (tx.items || []).filter(i => ['DELIVERY', 'PICKUP', 'OPERATOR'].includes(i.sku)).reduce((sum, i) => sum + i.total, 0);
    const subTotalAmount = parseFloat((tx.subtotal - depositLine.total - serviceTotal).toFixed(2));
    breakdown = { subTotalAmount, salesTotal: parseFloat((subTotalAmount + tx.tax_amount).toFixed(2)), depositAmt: depositLine.total };
  }
  const sig = (label, name, image, at) => image ? { label, name, image, signedAt: pdfDateTime(at) } : null;
  return {
    store: pdfStore(s, { ...tx, branch_name: agreement.branch_name }),
    title: 'RENTAL AGREEMENT', number: tx.transaction_number,
    meta: [['Date', pdfDateTime(tx.created_at)], ['P.O. #', agreement.customer_po_number || '________________'], ['Agreement', agreement.agreement_number]],
    party: { label: 'Bill To', boldFirst: true, lines: [agreement.customer_name || 'Cash Customer', ...billToLines(agreement)] }, shipTo: shipToParty(agreement),
    info: [
      ['Created By', tx.created_by_name || tx.employee_name], ['Cashier', tx.employee_name],
      ['Item(s) Rented', (agreement.items || []).filter(i => !i.parent_item_id).map(i => `${i.product_name} x${i.quantity}`).join(', ') || '-'],
      ...(agreement.quotation_id && agreement.deposit_total > 0 ? [['Deposit on This Rental', fmt(agreement.deposit_total)]] : []),
      ['Rented', agreement.checkout_datetime ? pdfDateTime(agreement.checkout_datetime) : '-'],
      ['Returned', agreement.returned_at ? pdfDateTime(agreement.returned_at) : 'Not yet returned'],
      ['Duration', rentalDurationText(agreement.checkout_datetime, agreement.due_date, agreement.returned_at)],
    ],
    tables: [{ columns: [{ label: 'Item', width: 6 }, { label: 'Amount', width: 1.8, align: 'right' }], rows: (tx.items || []).map(i => i.is_comment ? commentRowPdf(i.product_name, 2) : ({
      cells: [i.product_name, fmt(i.total)], sub: `${i.sku || ''}${i.quantity > 1 ? ` x ${i.quantity} @ ${fmt(i.unit_price)}` : ''}`,
    })) }],
    totals: breakdown ? [
      { label: 'Sub-Total Amount', value: fmt(breakdown.subTotalAmount) },
      { label: 'Sales Tax', value: fmt(tx.tax_amount) },
      { label: 'Sales Total', value: fmt(breakdown.salesTotal) },
      { label: 'Rental Deposit', value: fmt(breakdown.depositAmt) },
      parseFloat(tx.discount_amount) > 0 ? { label: 'Discount', value: `-${fmt(tx.discount_amount)}`, style: 'green' } : null,
      { label: 'GRAND TOTAL', value: fmt(tx.total), style: 'grand' },
      { label: 'Payment', value: (tx.payment_method || '').replace(/_/g, ' ').toUpperCase(), style: 'muted' },
    ] : [
      { label: 'Subtotal', value: fmt(tx.subtotal) },
      { label: 'Tax', value: fmt(tx.tax_amount) },
      { label: 'TOTAL', value: fmt(tx.total), style: 'grand' },
      { label: 'Payment', value: (tx.payment_method || '').replace(/_/g, ' ').toUpperCase(), style: 'muted' },
    ],
    notes: [currencyNote(tx.total)],
    signatures: [
      sig('Issued - Customer', agreement.customer_name, agreement.issue_customer_signature, agreement.issued_at),
      sig('Issued - Security', agreement.issue_security_employee_name, agreement.issue_security_signature, agreement.issue_security_confirmed_at),
      sig('Issued - Manager', agreement.issue_manager_name, agreement.issue_manager_signature, agreement.issue_manager_confirmed_at),
      sig('Returned - Security', agreement.return_security_employee_name, agreement.return_security_signature, agreement.return_security_confirmed_at),
      sig('Returned - Driver', agreement.return_driver_employee_name, agreement.return_driver_signature, agreement.return_driver_confirmed_at),
      ...blankSignatureLabels(!!agreement.issue_customer_signature, !!agreement.issue_manager_signature).map(label => ({ label })),
    ].filter(Boolean),
    footer: s.receipt_footer || 'Thank you for your business!',
  };
}

function workOrderInvoicePdfModel(wo, s) {
  // Same figures as buildWorkOrderInvoiceHtml (workOrderInvoiceFigures).
  const f = workOrderInvoiceFigures(wo);
  const cols = title => [{ label: title, width: 3.6 }, { label: 'Qty', width: 0.7, align: 'center' }, { label: 'Unit Price', width: 1.3, align: 'right' }, { label: 'GCT', width: 1.1, align: 'right' }, { label: 'Total', width: 1.3, align: 'right' }];
  const row = l => ({ cells: [l.name, l.qty, fmt(l.unit), l.gct > 0 ? fmt(l.gct) : '-', fmt(l.total)], sub: l.sub || '' });
  return {
    store: pdfStore(s, { branch_name: wo.branch_name }),
    title: 'SERVICE AND REPAIR TAX INVOICE', number: wo.wo_number,
    meta: [['P.O. #', wo.po_number || '________________'], ['Status', `${WO_STATUS_LABELS[wo.status] || wo.status}${wo.is_express ? ' (Express)' : ''}`], ['Opened', pdfDate(wo.created_at)], ['Taken In By', wo.intake_by_name || '-'], ['Pickup Due', wo.pickup_due_date ? pdfDate(wo.pickup_due_date) : '']],
    party: { label: 'Bill To', boldFirst: true, lines: [wo.customer_name || 'Cash Customer', ...billToLines(wo), wo.customer_phone, wo.customer_email] },
    info: [['Description', wo.description], ['Item', wo.item_label], ['Item #', wo.item_serial]],
    tables: [
      { heading: 'Accessories Handed In', columns: [{ label: 'Accessory', width: 4 }, { label: 'Item #', width: 1.8 }],
        rows: (wo.accessories || []).map(a => ({ cells: [`A${a.line_no}  ${a.name}`, a.serial_number || '-'], sub: a.description })) },
      { heading: 'Services', columns: cols('Service'), rows: f.services.map(row) },
      { heading: 'Parts', columns: cols('Part'), rows: f.parts.length ? [...f.parts.map(row), { cells: ['Parts Total', '', '', f.partsGct > 0 ? fmt(f.partsGct) : '-', fmt(f.partsTotal)] }] : [] },
    ],
    totals: [
      f.services.length ? { label: 'Services', value: fmt(f.servicesTotal) } : null,
      f.parts.length ? { label: 'Parts', value: fmt(f.partsTotal) } : null,
      { label: 'GCT', value: fmt(f.gct) },
      { label: 'Total', value: fmt(f.total) },
      f.assessmentPaid > 0 ? { label: 'Less Non-Refundable Deposit Paid (assessment fee)', value: `-${fmt(f.assessmentPaid)}` } : null,
      f.deposit > 0 ? { label: `Less Deposit${wo.deposit_transaction_id ? ' Paid' : ''}`, value: `-${fmt(f.deposit)}` } : null,
      { label: `BALANCE DUE${wo.final_transaction_id ? ' (paid)' : ''}`, value: fmt(f.balanceDue), style: 'grand' },
    ],
    notes: [parseFloat(wo.assessment_fee) > 0 ? 'The assessment fee is a non-refundable deposit.' : '', wo.estimate_notes ? `Estimate Notes: ${wo.estimate_notes}` : ''],
    signatures: blankSignatureLabels().map(label => ({ label })),
    footer: s.receipt_footer || 'Thank you for your business!',
  };
}

function rentalSummaryPdfModel(agreement, s) {
  const f = rentalSummaryFigures(agreement);
  return {
    store: pdfStore(s, agreement),
    title: 'RENTAL TAX INVOICE', number: agreement.agreement_number,
    meta: [['P.O. #', agreement.customer_po_number || '________________'], ['Checked Out', agreement.checkout_datetime ? pdfDateTime(agreement.checkout_datetime) : '-'], ['Due Date', pdfDate(agreement.due_date)], ['Returned', agreement.returned_at ? pdfDateTime(agreement.returned_at) : 'Not yet returned']],
    party: { label: 'Bill To', boldFirst: true, lines: [agreement.customer_name || 'Cash Customer', ...billToLines(agreement)] }, shipTo: shipToParty(agreement),
    tables: [{ heading: 'Items Rented',
      columns: [{ label: 'Item', width: 3 }, { label: 'Qty', width: 0.6, align: 'center' }, { label: 'Rate', width: 2, align: 'center' }, { label: 'Original Fee', width: 1.2, align: 'right' }, { label: 'Final Fee', width: 1.2, align: 'right' }, { label: 'Damage Fee', width: 1.2, align: 'right' }],
      rows: f.items.map(i => ({ indent: i.child, cells: [i.name, i.quantity, i.rate, i.originalFee, i.finalFee, i.damageFee], sub: i.sku })) }],
    totals: [
      ...(f.checkoutRows.length ? [{ label: 'Checkout Charges', style: 'heading' }, ...f.checkoutRows.map(([label, value]) => ({ label, value }))] : []),
      ...(f.settlementRows.length ? [{ label: 'Return Settlement', style: 'heading' }, ...f.settlementRows.map(([label, value]) => ({ label, value })), { label: f.balanceLabel, value: f.balanceDisplay, style: 'grand' }] : []),
    ],
    notes: [f.dispositionLine, currencyNote()],
    signatures: [...f.signatures.map(([label, name, image, at]) => ({ label, name, image, signedAt: at ? pdfDateTime(at) : '' })), ...blankSignatureLabels(!!agreement.issue_customer_signature, !!agreement.issue_manager_signature).map(label => ({ label }))],
    footer: s.receipt_footer || 'Thank you for your business!',
  };
}

function buildPdfCoverHtml(model, s) {
  const docName = model.title.toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${docName} ${model.number}</title></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0"><tr><td align="center">
  <table width="480" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <tr><td style="${BRAND_HEADER_STYLE}"><div style="color:#fff;font-size:22px;font-weight:700">${s.store_name || 'My Store'}</div></td></tr>
    <tr><td style="padding:20px 24px;font-size:14px;color:#333;line-height:1.5">
      <p style="margin:0 0 12px">Please find your <strong>${docName} ${model.number}</strong> attached as a PDF.</p>
      <p style="margin:0;color:#666">${footerHtml(s)}</p>
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;
}

// Drawer report (lib/drawerReport.js) as a PDF model: float handed back,
// takings by tender, petty cash paid out, account payments and the cash
// count by denomination (foreign notes with their base value).
function drawerReportPdfModel(sess, s) {
  const r = sess.report, rec = sess.reconciliation;
  const money = n => n == null ? '-' : fmt(n);
  const signed = n => n == null ? '-' : `${n >= 0 ? '+' : '-'}${fmt(Math.abs(n))}`;
  const tables = [];
  tables.push({ heading: 'Float', columns: [{ label: 'Opening Float', width: 2 }, { label: 'Returned', width: 2, align: 'right' }, { label: 'Variance', width: 2, align: 'right' }],
    rows: [{ cells: [money(r.float.opening), r.float.included_in_cash ? 'Counted with cash' : money(r.float.returned), signed(r.float.variance)] }] });
  tables.push({ heading: 'Takings by Tender', mainCol: 0, columns: [{ label: 'Tender', width: 2.2 }, { label: 'Txns', width: 0.7, align: 'center' }, { label: 'Sales', width: 1.3, align: 'right' }, { label: 'Expected', width: 1.3, align: 'right' }, { label: 'Counted', width: 1.3, align: 'right' }, { label: 'Variance', width: 1.2, align: 'right' }],
    rows: r.tenders.filter(t => t.sales || t.counted || t.key === 'cash').map(t => ({
      cells: [t.label, t.tx_count, money(t.sales), t.uncounted ? '-' : money(t.expected), t.uncounted ? 'n/a' : money(t.counted), signed(t.variance)],
      sub: t.key === 'cash' ? [r.payouts_total ? `less petty cash ${fmt(r.payouts_total)}` : '', t.refunds ? `less refunds ${fmt(t.refunds)}` : '', r.float.included_in_cash ? `incl. ${fmt(r.float.opening)} float` : 'float returned separately'].filter(Boolean).join(' · ')
        : t.key === 'available_credit' ? 'store credit from customer accounts - no money in the drawer' : t.refunds ? `less refunds ${fmt(t.refunds)}` : '',
    })).concat(r.summary ? [{
      cells: ['All Tenders', r.summary.tx_count ?? '', money(r.summary.sales), money(r.summary.expected), money(r.summary.counted), signed(r.summary.takings_variance)],
      sub: 'every tender as one (store credit has nothing to count)',
    }] : []) });
  if ((sess.payouts || []).length) {
    tables.push({ heading: 'Petty Cash Paid Out', mainCol: 2, columns: [{ label: 'Voucher #', width: 1.3 }, { label: 'Paid To', width: 1.8 }, { label: 'Reason', width: 2.6 }, { label: 'Amount', width: 1.2, align: 'right' }],
      rows: sess.payouts.map(p => ({ cells: [p.voucher_number, p.paid_to || '', `${p.category_name ? `${p.category_name}: ` : ''}${p.reason || ''}`, p.voided_at ? 'VOID' : fmt(p.amount)],
        sub: [pdfDateTime(p.created_at), p.employee_name, p.voided_at ? `voided by ${p.voided_by_name || '-'}: ${p.void_reason || ''}` : ''].filter(Boolean).join(' · ') })) });
  }
  if ((r.refunds || []).length) {
    const paidBy = { cash: 'Cash', card: 'Card', check: 'Cheque', direct_deposit: 'Bank transfer' };
    tables.push({ heading: 'Refunds Paid', mainCol: 2, columns: [{ label: 'Return #', width: 1.4 }, { label: 'Sale', width: 1.4 }, { label: 'Customer', width: 2.4 }, { label: 'Paid By', width: 1.3 }, { label: 'Amount', width: 1.2, align: 'right' }],
      rows: r.refunds.map(x => ({ cells: [x.return_number, x.transaction_number || (x.kind === 'rental_deposit' ? 'Rental deposit refund' : ''), x.customer_name || 'Walk-in', paidBy[x.refund_method] || x.refund_method, fmt(x.total)],
        sub: [pdfDateTime(x.refunded_at), x.employee_name].filter(Boolean).join(' · ') })) });
  }
  if ((sess.account_payments || []).length) {
    tables.push({ heading: 'Customer Account Payments', mainCol: 1, columns: [{ label: 'Payment #', width: 1.4 }, { label: 'Customer', width: 3 }, { label: 'Tender', width: 1.3 }, { label: 'Amount', width: 1.3, align: 'right' }],
      rows: sess.account_payments.map(p => ({ cells: [p.payment_number, p.customer_name || '', String(p.payment_method || '').replace(/_/g, ' '), fmt(p.amount)] })) });
  }
  for (const g of r.denominations) {
    const foreign = g.currency !== r.base_currency;
    const cur = n => foreign ? `${g.currency} ${num2(n)}` : fmt(n);
    tables.push({ heading: `Cash Count - ${g.currency}${foreign && g.base_per_unit ? ` (1 ${g.currency} = ${g.base_per_unit} ${r.base_currency})` : ''}`, columns: [{ label: 'Denomination', width: 3 }, { label: 'Qty', width: 1, align: 'center' }, { label: 'Amount', width: 2, align: 'right' }],
      rows: [...g.lines.map(l => ({ cells: [l.label, l.quantity, cur(l.amount)] })),
        { cells: [`Total ${g.currency}`, '', cur(g.total)], sub: foreign && g.base_equivalent != null ? `= ${fmt(g.base_equivalent)} ${r.base_currency}` : '' }] });
  }
  const cash = r.tenders.find(t => t.key === 'cash');
  return {
    store: pdfStore(s, {}),
    title: 'DRAWER REPORT', number: String(sess.id),
    meta: [['Drawer', sess.drawer_name], ['Opened', pdfDateTime(sess.opened_at)], ['Closed', pdfDateTime(sess.closed_at)], ['Status', sess.status]],
    party: { label: 'Cashier', lines: [sess.employee_name || '-'] },
    info: [['Branch', sess.branch_name], ['Reconciled by', rec ? `${rec.reconciled_by_name || '-'} ${pdfDateTime(rec.reconciled_at)}` : 'Not reconciled yet']],
    tables,
    totals: [
      { label: 'Float', style: 'heading' },
      { label: 'Opening float', value: fmt(r.float.opening) },
      ...(r.float.included_in_cash ? [] : [{ label: 'Float returned', value: money(r.float.returned) }, { label: 'Float variance', value: signed(r.float.variance), style: 'muted' }]),
      { label: 'Cash takings', style: 'heading' },
      { label: 'Cash sales & payments', value: fmt(r.cash_sales) },
      r.payouts_total ? { label: `Petty cash (${r.payouts_count})`, value: `-${fmt(r.payouts_total)}` } : null,
      r.cash_refunds ? { label: 'Cash refunds', value: `-${fmt(r.cash_refunds)}` } : null,
      r.deposits_taken ? { label: 'Rental deposits taken (in the tenders, not sales)', value: fmt(r.deposits_taken), style: 'muted' } : null,
      { label: 'Expected cash', value: fmt(cash.expected) },
      { label: 'Cash counted', value: money(cash.counted) },
      { label: 'Cash variance', value: signed(cash.variance) },
      ...(r.summary ? [
        { label: 'All tenders', style: 'heading' },
        { label: 'Expected', value: fmt(r.summary.expected) },
        { label: 'Counted', value: money(r.summary.counted) },
        { label: 'Tenders variance', value: signed(r.summary.takings_variance) },
        ...(r.summary.float_variance != null ? [{ label: 'Float variance', value: signed(r.summary.float_variance) }] : []),
        { label: 'Overall variance', value: signed(r.summary.overall_variance), style: 'grand' },
      ] : []),
    ].filter(Boolean),
    notes: rec?.notes ? [rec.notes] : [],
    footer: `Printed ${fmtDateTime(new Date())}`,
  };
}

// Email a drawer report as a PDF attachment.
router.post('/send-drawer-report/:id', requirePermission('drawers'), async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Recipient email is required' });
  try {
    const sess = await loadDrawerSession(db, req.params.id);
    if (!sess) return res.status(404).json({ error: 'Drawer session not found' });
    if (drawerScope(req) !== 'all' && sess.employee_id !== req.employee?.id) return res.status(403).json({ error: 'You can only email the report for your own drawer' });
    const s = await getSettings();
    const model = drawerReportPdfModel(sess, s);
    try {
      const transporter = createTransporter(s);
      const fromName = s.email_from_name || s.store_name || 'POS System';
      const fromAddr = s.email_smtp_user || s.store_email || '';
      await transporter.sendMail({
        from: `"${fromName}" <${fromAddr}>`,
        to,
        subject: `Drawer Report #${sess.id} - ${sess.drawer_name || 'Drawer'}${sess.branch_name ? ` (${sess.branch_name})` : ''} - ${s.store_name || 'Our Store'}`,
        ...(await documentEmailContent(true, s, model, '')),
      });
      res.json({ success: true, message: `Drawer report sent to ${to}` });
    } catch (e) {
      res.status(500).json({ error: `Failed to send email: ${e.message}` });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Mail content for one document: the PDF + cover note when `asPdf`, else
// the regular HTML email (`htmlContent` — a string, or the {html,
// attachments} object inlineProtectedImages returns).
async function documentEmailContent(asPdf, s, model, htmlContent, { message } = {}) {
  if (!asPdf) return typeof htmlContent === 'string' ? { html: htmlContent } : htmlContent;
  const pdf = await renderDocumentPdf(model);
  const filename = `${model.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${model.number}.pdf`;
  return { html: withMessage(buildPdfCoverHtml(model, s), message), attachments: [{ filename, content: pdf, contentType: 'application/pdf' }] };
}

// Website rental application outcome (routes/customers.js POST
// /:id/rental-application/review). action: 'approve' | 'request_changes' |
// 'decline'. Uses Settings → Email (SMTP) like every other document email;
// the storefront's address (for the "browse rentals" / "update your
// application" links) is Settings → Website → Website URL (website_url).
// Throws if SMTP isn't configured or the send fails — the caller records the
// decision first and only reports the email failure.
async function sendRentalApplicationEmail(customer, action, note) {
  if (!customer.email) throw new Error('Customer has no email address on file');
  const s = await getSettings();
  const transporter = createTransporter(s);
  const store = s.store_name || 'Our Store';
  const site = String(s.website_url || '').replace(/\/+$/, '');
  const name = esc(customer.first_name || 'there');
  const button = (href, label) => site
    ? `<p><a href="${esc(site + href)}" style="display:inline-block;background:#008038;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:700">${esc(label)}</a></p>`
    : '';
  const noteHtml = note ? `<p style="background:#fff8e1;border-left:4px solid #ffd800;padding:10px 14px;margin:16px 0;white-space:pre-line">${esc(note)}</p>` : '';
  const contact = [s.store_phone, s.store_email].filter(Boolean).map(esc).join(' · ');

  const content = {
    approve: {
      subject: `You're approved for rentals at ${store}`,
      body: `<p>Hi ${name},</p>
        <p>Good news — we've checked your details and your account is now <strong>approved for rentals</strong>.</p>
        <p>You can request any rental item on our website and our team will confirm your booking. Bring your photo ID when you collect.</p>
        ${button('/rentals', 'Browse Rentals')}`,
    },
    request_changes: {
      subject: `Action needed on your rental application — ${store}`,
      body: `<p>Hi ${name},</p>
        <p>Thanks for applying for rental approval. We need a little more from you before we can approve it:</p>
        ${noteHtml}
        <p>Please sign in and update your application.</p>
        ${button('/rentals/apply', 'Update My Application')}`,
    },
    decline: {
      subject: `Your rental application — ${store}`,
      body: `<p>Hi ${name},</p>
        <p>Thank you for applying for rental approval. Unfortunately we're unable to approve your application at this time.</p>
        ${noteHtml}
        <p>If you have any questions, please get in touch with us${contact ? ` (${contact})` : ''}.</p>`,
    },
  }[action];
  if (!content) throw new Error(`Unknown rental application action: ${action}`);

  const fromName = s.email_from_name || store;
  const fromAddr = s.email_smtp_user || s.store_email || '';
  await transporter.sendMail({
    from: `"${fromName}" <${fromAddr}>`,
    to: customer.email,
    subject: content.subject,
    html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a;font-size:14px;line-height:1.5">
      <div style="background:#008038;color:#fff;padding:16px 20px;font-weight:900;font-size:16px">${esc(store)}</div>
      <div style="padding:20px">${content.body}</div>
      <div style="padding:12px 20px;font-size:12px;color:#777;border-top:1px solid #eee">${contact || esc(store)}</div>
    </div>`,
  });
}

// Rental reminder (lib/rentalReminders.js): kind due_soon | due_today |
// overdue. Lists what's still out (with SKUs), when it's due back, the branch
// to return it to (or that we'll collect it, when pickup is booked), and a
// Track My Rental link to the website (website_url + /account/rentals/:id).
async function sendRentalReminderEmail({ agreement: a, items, kind, daysOverdue }) {
  if (!a.customer_email) throw new Error('Customer has no email address on file');
  const s = await getSettings();
  await refreshStoreTz();
  const transporter = createTransporter(s);
  const store = s.store_name || 'Our Store';
  const site = String(s.website_url || '').replace(/\/+$/, '');
  const { dueDateTime } = require('../lib/rentals');
  const due = dueDateTime(a);
  const dueText = due ? fmtDateTime(due) : fmtDate(a.due_date);
  const pickup = !!a.pickup_required;
  const where = pickup
    ? 'Our team will collect it from you — please have it ready.'
    : `Please return it to <strong>${esc(a.branch_name || store)}</strong>${a.branch_address ? ` (${esc(a.branch_address)})` : ''}.`;
  const subject = {
    due_soon: `Reminder: rental ${a.agreement_number} is due back tomorrow`,
    due_today: `Reminder: rental ${a.agreement_number} is due back today`,
    overdue: `Overdue: rental ${a.agreement_number} was due back ${fmtDate(a.due_date)}`,
  }[kind];
  const lead = {
    due_soon: `Your rental is due back <strong>tomorrow, ${esc(dueText)}</strong>.`,
    due_today: `Your rental is due back <strong>today, ${esc(dueText)}</strong>.`,
    overdue: `Your rental was due back on <strong>${esc(dueText)}</strong> and is now <strong>${daysOverdue} day${daysOverdue === 1 ? '' : 's'} overdue</strong>. Rental charges continue until it's back.`,
  }[kind];
  const phone = a.branch_phone || s.store_phone;
  const rows = items.map(i => `<tr><td style="padding:6px 8px;border-bottom:1px solid #eee">${i.parent_item_id ? '&nbsp;&nbsp;↳ ' : ''}${esc(i.product_name)}${i.sku ? ` <span style="color:#777;font-family:monospace;font-size:12px">${esc(i.sku)}</span>` : ''}</td><td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:center">${i.quantity - i.quantity_returned}</td></tr>`).join('');
  const button = site ? `<p><a href="${esc(`${site}/account/rentals/${a.id}`)}" style="display:inline-block;background:#008038;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:700">Track My Rental</a></p>` : '';
  const body = `<p>Hi ${esc(a.first_name || 'there')},</p>
    <p>${lead}</p>
    <table style="border-collapse:collapse;width:100%;margin:12px 0;font-size:14px"><thead><tr><th style="text-align:left;padding:6px 8px;border-bottom:2px solid #ddd">Item</th><th style="padding:6px 8px;border-bottom:2px solid #ddd">Qty out</th></tr></thead><tbody>${rows}</tbody></table>
    <p>${where}</p>
    <p>Need it longer? Call us${phone ? ` on <strong>${esc(phone)}</strong>` : ''} before the due time to extend.</p>
    <p style="color:#777;font-size:12px">Agreement ${esc(a.agreement_number)}</p>
    ${button}`;
  const contact = [phone, s.store_email].filter(Boolean).map(esc).join(' · ');
  await transporter.sendMail({
    from: `"${s.email_from_name || store}" <${s.email_smtp_user || s.store_email || ''}>`,
    to: a.customer_email,
    subject,
    html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a;font-size:14px;line-height:1.5">
      <div style="background:${kind === 'overdue' ? '#b91c1c' : '#008038'};color:#fff;padding:16px 20px;font-weight:900;font-size:16px">${esc(store)}</div>
      <div style="padding:20px">${body}</div>
      <div style="padding:12px 20px;font-size:12px;color:#777;border-top:1px solid #eee">${contact || esc(store)}</div>
    </div>`,
  });
}

// To Payables: rental deposit refunds to request by bank transfer
// (lib/refundDueEmails.js). Amounts are in the base currency.
async function sendRefundsDueEmail({ to, refunds }) {
  const s = await getSettings();
  await refreshStoreTz();
  const transporter = createTransporter(s);
  const store = s.store_name || 'Our Store';
  const one = refunds.length === 1 ? refunds[0] : null;
  const total = refunds.reduce((t, d) => t + d.remaining, 0);
  const th = (t, right) => `<th style="text-align:${right ? 'right' : 'left'};padding:6px 8px;border-bottom:2px solid #ddd">${t}</th>`;
  const td = (t, right) => `<td style="text-align:${right ? 'right' : 'left'};padding:6px 8px;border-bottom:1px solid #eee;vertical-align:top">${t}</td>`;
  const rows = refunds.map(d => `<tr>
    ${td(`<strong>${esc(d.agreement_number)}</strong>${d.branch_name ? `<br><span style="color:#777;font-size:12px">${esc(d.branch_name)}</span>` : ''}`)}
    ${td(`${esc(d.customer_name || '—')}${[d.customer_number, d.customer_phone].filter(Boolean).length ? `<br><span style="color:#777;font-size:12px">${[d.customer_number, d.customer_phone].filter(Boolean).map(esc).join(' · ')}</span>` : ''}${d.last_request_number ? `<br><span style="color:#b91c1c;font-size:12px">Request ${esc(d.last_request_number)} was ${esc(d.last_request_status)} — a new one is needed</span>` : ''}`)}
    ${td(d.returned_at ? esc(fmtDate(d.returned_at)) : '—')}
    ${td(`<strong>${fmtBase(d.remaining)}</strong>${d.store_credit > 0 ? `<br><span style="color:#777;font-size:12px">after ${fmtBase(d.store_credit)} store credit</span>` : ''}`, true)}</tr>`).join('');
  await transporter.sendMail({
    from: `"${s.email_from_name || store}" <${s.email_smtp_user || s.store_email || ''}>`,
    to,
    subject: one ? `Rental deposit refund to request: ${one.agreement_number} ${one.customer_name || ''} ${fmtBase(one.remaining)}`.replace(/\s+/g, ' ')
      : `${refunds.length} rental deposit refunds to request`,
    html: `<div style="font-family:Arial,sans-serif;max-width:640px;margin:0 auto;color:#1a1a1a;font-size:14px;line-height:1.5">
      <div style="background:${BRAND.green};border-bottom:5px solid ${BRAND.yellow};color:#fff;padding:16px 20px;font-weight:900;font-size:16px">${esc(store)} — Payables</div>
      <div style="padding:20px">
        <p>${one ? 'A returned rental\'s deposit has' : 'These returned rentals\' deposits have'} to be refunded by bank transfer, and no refund request has been raised yet.</p>
        <table style="border-collapse:collapse;width:100%;margin:12px 0;font-size:14px"><thead><tr>${th('Rental')}${th('Customer')}${th('Returned')}${th('To transfer', true)}</tr></thead><tbody>${rows}</tbody>
          ${one ? '' : `<tfoot><tr><td colspan="3" style="padding:8px;font-weight:700">Total</td><td style="padding:8px;text-align:right;font-weight:700">${fmtBase(total)}</td></tr></tfoot>`}</table>
        <p>Confirm with the customer that they don't want store credit instead, get their bank details, then raise the request in the POS: <strong>Accounts Payable → Customer Refunds → Raise Request</strong>.</p>
      </div>
    </div>`,
  });
}

// CRM: a lead was assigned to a salesperson (lib/crmFollowUps.js). `lead`
// carries the salesperson's sp_first/sp_email and assigned_by_name.
async function sendLeadAssignedEmail(lead) {
  if (!lead.sp_email) throw new Error('The salesperson has no email address on file');
  const s = await getSettings();
  await refreshStoreTz();
  const transporter = createTransporter(s);
  const store = s.store_name || 'Our Store';
  const name = `${lead.first_name || ''} ${lead.last_name || ''}`.trim();
  const sourceLabel = { website: 'Website', referral: 'Referral', cold_call: 'Cold call', trade_show: 'Trade show', social_media: 'Social media', email_campaign: 'Email campaign', walk_in: 'Walk-in', bid: 'Bid', other: 'Other' }[lead.source] || lead.source || '';
  const row = (k, v) => v ? `<tr><td style="padding:4px 12px 4px 0;color:#777;vertical-align:top">${k}</td><td style="padding:4px 0">${v}</td></tr>` : '';
  const amount = Number(lead.estimated_value) > 0 ? fmt(lead.estimated_value) : '';
  const notes = lead.notes ? esc(String(lead.notes).slice(0, 1500)).replace(/\n/g, '<br>') : '';
  await transporter.sendMail({
    from: `"${s.email_from_name || store}" <${s.email_smtp_user || s.store_email || ''}>`,
    to: lead.sp_email,
    subject: `New lead assigned to you: ${lead.lead_number} ${name}${lead.company ? ` (${lead.company})` : ''}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a;font-size:14px;line-height:1.5">
      <div style="background:#7e57c2;color:#fff;padding:16px 20px;font-weight:900;font-size:16px">${esc(store)} — CRM</div>
      <div style="padding:20px">
        <p>Hi ${esc(lead.sp_first || 'there')},</p>
        <p>${lead.assigned_by_name ? `${esc(lead.assigned_by_name)} assigned` : 'You have been assigned'} a new lead${lead.assigned_by_name ? ' to you' : ''}: <strong>${esc(lead.lead_number)} — ${esc(name)}</strong>.</p>
        <table style="border-collapse:collapse;font-size:14px;margin:8px 0 12px">
          ${row('Company', esc(lead.company || ''))}${row('Phone', esc(lead.phone || ''))}${row('Email', esc(lead.email || ''))}
          ${row('Source', esc(sourceLabel))}${row('Est. value', amount)}${row('Received', esc(fmtDateTime(lead.created_at)))}
        </table>
        ${notes ? `<div style="background:#f6f6f6;padding:10px 12px;border-radius:6px;font-size:13px">${notes}</div>` : ''}
        <p>Please contact them and log the call on the lead in <strong>CRM / Sales</strong>. A lead still at New with nothing logged is flagged to the Sales Manager.</p>
      </div>
    </div>`,
  });
}

// Documents made out in the currency of the quote / sale / rental they're for.
buildReceiptHtml = inDocCurrency(buildReceiptHtml);
buildVoidReceiptHtml = inDocCurrency(buildVoidReceiptHtml);
buildReturnReceiptHtml = inDocCurrency(buildReturnReceiptHtml);
buildCancellationReceiptHtml = inDocCurrency(buildCancellationReceiptHtml);
buildRentalInvoiceHtml = inDocCurrency(buildRentalInvoiceHtml);
buildRentalSummaryHtml = inDocCurrency(buildRentalSummaryHtml);
buildQuoteHtml = inDocCurrency(buildQuoteHtml);
buildRentalQuoteHtml = inDocCurrency(buildRentalQuoteHtml);
quotePdfModel = inDocCurrency(quotePdfModel);
rentalQuotePdfModel = inDocCurrency(rentalQuotePdfModel);
receiptPdfModel = inDocCurrency(receiptPdfModel);
rentalInvoicePdfModel = inDocCurrency(rentalInvoicePdfModel);
rentalSummaryPdfModel = inDocCurrency(rentalSummaryPdfModel);

module.exports = router;
module.exports.sendRentalApplicationEmail = sendRentalApplicationEmail;
module.exports.sendRentalReminderEmail = sendRentalReminderEmail;
module.exports.sendLeadAssignedEmail = sendLeadAssignedEmail;
module.exports.sendRefundsDueEmail = sendRefundsDueEmail;
