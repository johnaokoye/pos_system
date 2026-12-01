// Rental deposits are held money, not sales (owner's rule, 2026-12-01).
//
// A rental's checkout ticket carries the refundable deposit and its
// settlement ticket nets it back out ('Refundable Deposit' / 'Deposit
// Applied' / 'Deposit Refunded' lines, sku DEPOSIT); transactions.rental_deposit
// holds that signed amount (+ at checkout, − at settlement). So a ticket's
// sale is total − rental_deposit: the checkout counts only the rental fees,
// and the settlement counts the charges taken from the deposit (extra time,
// damage, pickup changes) as that day's sales.
//
// The till still counts the deposit cash taken at checkout (it's in the
// drawer). A settlement that leaves a refund due (payment_method 'refund') is
// left off the drawer: the refund is paid out later.
//
// Refund rules (Finance, 2026-12-01):
// - The customer may take all or part of the refund as store credit (POST
//   /rentals/agreements/:id/credit-note), spendable on anything at the POS.
// - The rest is money. A deposit paid by cash or debit card (every tender, on
//   a split) gets cash from the office till when what's left is J$10,000 or
//   less (PATCH .../deposit-return; Paid From = the office till by default, or
//   another open till, which comes off that till's expected cash).
// - Everything else is a bank transfer, paid only through a Payables customer
//   refund request (routes/customer-refunds.js): approved, then paid, which
//   records the refund on the agreement.

const saleTotalSql = (alias = 't') => `(${alias}.total - COALESCE(${alias}.rental_deposit, 0))`;
const SALE_TOTAL_SQL = saleTotalSql('t');

const CASH_REFUND_MAX = 10000;
const MONEY_METHODS = ['cash', 'bank_transfer', 'original_card'];
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

// 1 when the checkout ticket (alias) was paid wholly by cash / debit card.
const checkoutCashOnlySql = (co = 'co') => `(CASE WHEN ${co}.payment_method IN ('cash', 'debit_card') THEN 1
  WHEN ${co}.payment_method = 'split' AND EXISTS (SELECT 1 FROM transaction_payments tp WHERE tp.transaction_id = ${co}.id)
    AND NOT EXISTS (SELECT 1 FROM transaction_payments tp WHERE tp.transaction_id = ${co}.id AND tp.payment_method NOT IN ('cash', 'debit_card')) THEN 1
  ELSE 0 END)`;

const fmtJ = n => `J$${r2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// How the money part of a refund must be paid.
function refundMethodFor({ cashOnly, amount }) {
  if (cashOnly && r2(amount) <= CASH_REFUND_MAX) {
    return { method: 'cash', reason: `Deposit paid by cash or debit card and the refund is ${fmtJ(CASH_REFUND_MAX)} or less — cash from the office till` };
  }
  return {
    method: 'bank_transfer',
    reason: cashOnly
      ? `The refund is over ${fmtJ(CASH_REFUND_MAX)} — paid by bank transfer through a Payables customer refund request`
      : 'The deposit wasn\'t paid by cash or debit card — refunded by bank transfer through a Payables customer refund request',
  };
}

// Where an agreement's deposit refund stands: refund due at return, taken as
// store credit, paid in money, what's left, how the rest must be paid, and
// any live Payables request for it.
async function depositRefundState(executor, agreementId) {
  const { rows: [a] } = await executor.execute({ sql: `SELECT ra.*, se.total AS settlement_total, co.payment_method AS checkout_payment_method,
      co.transaction_number AS checkout_transaction_number, ${checkoutCashOnlySql('co')} AS checkout_cash_only
    FROM rental_agreements ra
    LEFT JOIN transactions se ON se.id = ra.settlement_transaction_id
    LEFT JOIN transactions co ON co.id = ra.checkout_transaction_id
    WHERE ra.id = ?`, args: [agreementId] });
  if (!a) return null;
  const refundDue = a.settlement_total != null && a.settlement_total < 0 ? r2(-a.settlement_total) : 0;
  const storeCredit = r2(a.credit_note_amount);
  const paid = MONEY_METHODS.includes(a.deposit_return_method) ? r2(a.deposit_return_amount) : 0;
  const creditCheckout = a.checkout_payment_method === 'credit';
  const settledOtherwise = ['store_credit', 'account_credit', 'not_applicable'].includes(a.deposit_return_method) && !paid;
  const remaining = creditCheckout || settledOtherwise ? 0 : Math.max(0, r2(refundDue - storeCredit - paid));
  let request = null;
  try {
    ({ rows: [request] } = await executor.execute({ sql: "SELECT * FROM customer_refund_requests WHERE rental_agreement_id = ? AND status IN ('submitted', 'approved') ORDER BY id DESC LIMIT 1", args: [agreementId] }));
  } catch (e) { /* table not there yet */ }
  return {
    agreement: a, refund_due: refundDue, store_credit: storeCredit, paid, remaining,
    credit_checkout: creditCheckout, cash_only: !!a.checkout_cash_only,
    ...refundMethodFor({ cashOnly: !!a.checkout_cash_only, amount: remaining }),
    request: request || null,
  };
}

module.exports = { saleTotalSql, SALE_TOTAL_SQL, CASH_REFUND_MAX, MONEY_METHODS, checkoutCashOnlySql, refundMethodFor, depositRefundState };
