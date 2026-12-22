// Refundable deposit on a Special Project's rental lines (owner's request,
// 2026-12-22): a cash customer leaves the same deposit as on a normal rental —
// each rental line's fee plus its tax, before any discount — taken with the
// project invoice as one DEPOSIT line and kept on each rental's agreement
// (deposit_total). Credit-account customers leave none (depositWaiver).
//
// rental_agreements.project_deposit = 1 marks agreements made since then
// (holdSpecialProjectRentals); a project approved before stays without one.
// An agreement holding a deposit settles its own late time and damage at
// return like a normal rental; one without puts them on the project's charges
// (lib/spRentalCharges.js).
const { depositWaiver } = require('./rentals');
const docCurrency = require('./docCurrency');

const money = n => Math.round((Number(n) || 0) * 100) / 100;

// The till works this out too (App._projectDeposit): keep them the same.
function depositOf(line, fx, exempt = false) {
  const fee = docCurrency.amount(line.fee, fx);
  return money(fee + (exempt ? 0 : docCurrency.amount(fee * (Number(line.tax_rate) || 0) / 100, fx)));
}
const depositTotal = (lines, fx, exempt) => money(lines.reduce((s, l) => s + depositOf(l, fx, exempt), 0));

// Agreement items a deposit is still to be taken on, for a project about to be paid.
async function pendingDepositLines(executor, quoteId) {
  const { rows } = await executor.execute({ sql: `SELECT i.id AS item_id, i.agreement_id, i.rental_fee AS fee, i.tax_rate, ra.operator_required, c.customer_type
    FROM rental_agreement_items i
    JOIN rental_agreements ra ON ra.id = i.agreement_id
    LEFT JOIN customers c ON c.id = ra.customer_id
    WHERE ra.quotation_id = ? AND ra.status = 'pending' AND ra.project_deposit = 1 AND i.is_mandatory = 0 AND i.rental_fee > 0
    ORDER BY i.id`, args: [quoteId] });
  return rows.filter(r => !depositWaiver(r)).map(({ item_id, agreement_id, fee, tax_rate }) => ({ item_id, agreement_id, fee, tax_rate }));
}

// Sets quote.rental_deposit on a Special Project (0 = none) for its view and
// documents: what was taken once it's paid, else what will be.
async function attachProjectDeposit(executor, quote) {
  quote.rental_deposit = 0;
  if (quote.quote_type !== 'special_project') return;
  if (quote.status === 'converted') {
    if (!quote.converted_to_tx) return;
    const { rows: [t] } = await executor.execute({ sql: 'SELECT rental_deposit FROM transactions WHERE id = ?', args: [quote.converted_to_tx] });
    quote.rental_deposit = money(t && t.rental_deposit);
    return;
  }
  let lines;
  if (['approved', 'sent', 'accepted'].includes(quote.status)) lines = await pendingDepositLines(executor, quote.id);
  else {
    if (depositWaiver({ customer_type: quote.customer_type })) return;
    ({ rows: lines } = await executor.execute({ sql: `SELECT qi.total AS fee, p.tax_rate FROM quotation_items qi JOIN products p ON p.id = qi.product_id
      WHERE qi.quote_id = ? AND qi.is_rental_line = 1 AND COALESCE(qi.is_mandatory, 0) = 0`, args: [quote.id] }));
  }
  quote.rental_deposit_lines = lines.map(({ fee, tax_rate }) => ({ fee, tax_rate }));
  quote.rental_deposit = depositTotal(lines, docCurrency.docFx(quote));
}

// The deposits a project sale takes: { total, agreements: Map(id -> { total, items: [{ id, amount }] }) }.
async function depositsForSale(executor, quoteId, { fx = null, exempt = false } = {}) {
  const agreements = new Map();
  let total = 0;
  for (const l of await pendingDepositLines(executor, quoteId)) {
    const amount = depositOf(l, fx, exempt);
    const a = agreements.get(l.agreement_id) || { total: 0, items: [] };
    a.items.push({ id: l.item_id, amount });
    a.total = money(a.total + amount);
    agreements.set(l.agreement_id, a);
    total = money(total + amount);
  }
  return { total, agreements };
}

module.exports = { attachProjectDeposit, pendingDepositLines, depositsForSale };
