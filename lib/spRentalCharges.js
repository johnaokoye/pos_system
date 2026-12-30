// Charges on Special Project rentals (owner's choice, 2026-12-08).
//
// A project's rental items are paid for on the project invoice. This is for
// rentals holding no deposit (credit customers, and projects approved before
// 2026-12-22); one with a deposit settles on its own agreement, the deposit
// first (lib/projectDeposits.js). What comes up when one is returned — extra time past the due date,
// damage, a pickup added after it went out — isn't settled on the rental's
// own agreement: each return records the charges against the project
// (sp_rental_charges, status pending), a manager with special_projects_approve
// can adjust or waive a pending charge (with a reason), and the project's
// charges are billed as one invoice (sp_rental_charge_bills, SPC-):
//   - automatically when the last of the project's rentals is back (nothing
//     left pending, awaiting issue or out), or
//   - earlier with Bill Now on the project.
// A credit-account customer's bill goes straight on their account (a credit
// sale, so it's in A/R, aging, statements and Books); anyone else's waits on
// POS Hold Recall until a cashier takes the payment (collectBill).
//
// Extra time on a project rental is the rate-card fee for the time past its
// due date/time only (projectExtraTimePerUnit). The quoted project price is
// what was agreed for the booked period, so an early return earns no credit
// and a discounted quote isn't trued up to the rate card.
const { nextNumber } = require('./nextNumber');
const { CUSTOMER_SALESPERSON_SQL } = require('./salesCredit');
const { isCreditCustomerType, blendedFeePerUnit } = require('./rentals');

const money = n => Math.round((Number(n) || 0) * 100) / 100;
const taxOf = (amount, rate) => money(amount * (Number(rate) || 0) / 100);

const { docFx, amount: docAmount } = require('./docCurrency');

const KIND_SKU = { extra_time: 'DURATION-ADJ', damage: 'DAMAGE-FEE', pickup: 'PICKUP-ADJ' };

// Agreements still to come back: nothing is auto-billed while any is here.
const OPEN_STATUSES = "('pending','awaiting_issue','active')";

function projectExtraTimePerUnit(item, checkoutAt, dueAt, effectiveNow) {
  if (item.is_mandatory || !dueAt || !(effectiveNow > dueAt)) return 0;
  const toNow = blendedFeePerUnit(item, checkoutAt, effectiveNow);
  const toDue = dueAt > new Date(checkoutAt) ? blendedFeePerUnit(item, checkoutAt, dueAt) : 0;
  return money(Math.max(0, toNow - toDue));
}

// lines: [{ agreement_item_id, kind, description, amount, tax_rate }]
async function recordCharges(tx, { agreement, lines, employeeId }) {
  let added = 0;
  const fx = docFx(agreement); // the project's currency and locked rate
  for (const l of lines) {
    const amount = docAmount(l.amount, fx);
    if (Math.abs(amount) < 0.005) continue;
    const tax = fx ? docAmount(amount * (Number(l.tax_rate) || 0) / 100, fx) : taxOf(amount, l.tax_rate);
    await tx.execute({
      sql: `INSERT INTO sp_rental_charges (quotation_id, agreement_id, agreement_item_id, kind, description, amount, tax_rate, tax_amount, original_amount, created_by)
            VALUES (?,?,?,?,?,?,?,?,?,?)`,
      args: [agreement.quotation_id, agreement.id, l.agreement_item_id || null, l.kind, l.description, amount, Number(l.tax_rate) || 0, tax, amount, employeeId || null],
    });
    added = money(added + amount + tax);
  }
  return added;
}

async function projectOf(executor, quoteId) {
  const { rows: [q] } = await executor.execute({
    sql: `SELECT q.*, t.branch_id AS sale_branch_id, t.salesperson_id AS sale_salesperson_id
          FROM quotations q LEFT JOIN transactions t ON t.id = q.converted_to_tx WHERE q.id = ?`,
    args: [quoteId],
  });
  return q || null;
}

async function pendingCharges(executor, quoteId) {
  const { rows } = await executor.execute({ sql: "SELECT * FROM sp_rental_charges WHERE quotation_id = ? AND status = 'pending' ORDER BY id", args: [quoteId] });
  return rows;
}

async function rentalsStillOut(executor, quoteId) {
  const { rows: [r] } = await executor.execute({ sql: `SELECT COUNT(*) AS n FROM rental_agreements WHERE quotation_id = ? AND status IN ${OPEN_STATUSES}`, args: [quoteId] });
  return Number(r.n) || 0;
}

// The sale that carries a bill's charges: on account at billing, or when a
// cashier collects it. Lines are the charges, without product_id so they
// never count as item sales.
async function insertChargesTransaction(tx, { bill, charges, project, employeeId, method, tendered = 0, change = 0, drawerSessionId = null, approvalCode = null, tenderLegs = null }) {
  const isCredit = method === 'credit';
  const transaction_number = await nextNumber(tx, 'transactions', 'transaction_number', 'TXN-', 6);
  const r = await tx.execute({
    sql: `INSERT INTO transactions (transaction_number, customer_id, employee_id, created_by, salesperson_id, branch_id, drawer_session_id, subtotal, tax_amount, total, payment_method, amount_tendered, change_amount, is_credit, notes, source, po_number, approval_code, rental_deposit, currency, exchange_rate)
          VALUES (?,?,?,?,COALESCE(?, ${CUSTOMER_SALESPERSON_SQL}),?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
    args: [transaction_number, bill.customer_id, employeeId || null, project.original_employee_id || project.employee_id || employeeId || null, project.sale_salesperson_id || null, bill.customer_id,
      bill.branch_id, drawerSessionId, bill.subtotal, bill.tax_amount, bill.total, method, tendered, change, isCredit ? 1 : 0,
      `Special Project ${project.quote_number} rental charges ${bill.bill_number}`, 'pos', project.po_number || null, approvalCode, docFx(bill)?.currency ?? null, docFx(bill)?.exchange_rate ?? null],
  });
  const txId = Number(r.lastInsertRowid);
  const agNums = await agreementNumbers(tx, charges);
  for (const c of charges) {
    await tx.execute({
      sql: 'INSERT INTO transaction_items (transaction_id, product_name, sku, quantity, unit_price, tax_amount, total) VALUES (?,?,?,?,?,?,?)',
      args: [txId, `${c.description} (${agNums[c.agreement_id] || 'rental'})`, KIND_SKU[c.kind] || 'RENTAL-CHARGE', 1, c.amount, c.tax_amount, c.amount],
    });
  }
  if (tenderLegs) {
    for (const leg of tenderLegs) {
      await tx.execute({ sql: 'INSERT INTO transaction_payments (transaction_id, payment_method, amount, approval_code) VALUES (?,?,?,?)', args: [txId, leg.payment_method, leg.amount, leg.approval_code || null] });
    }
  }
  if (isCredit) await tx.execute({ sql: 'UPDATE customers SET account_balance = account_balance + ? WHERE id = ?', args: [bill.total, bill.customer_id] });
  return txId;
}

async function agreementNumbers(executor, charges) {
  const ids = [...new Set(charges.map(c => c.agreement_id))];
  if (!ids.length) return {};
  const { rows } = await executor.execute({ sql: `SELECT id, agreement_number FROM rental_agreements WHERE id IN (${ids.map(() => '?').join(',')})`, args: ids });
  return Object.fromEntries(rows.map(r => [r.id, r.agreement_number]));
}

// Bills the project's pending charges as one invoice. `how` = 'auto' (the
// last rental came back) or 'manual' (Bill Now). Returns the bill, or null
// when there's nothing to bill (auto only — Bill Now throws instead).
async function billProject(tx, quoteId, { employeeId, how = 'auto' }) {
  const manual = how === 'manual';
  const charges = await pendingCharges(tx, quoteId);
  const subtotal = money(charges.reduce((t, c) => t + c.amount, 0));
  const tax = money(charges.reduce((t, c) => t + c.tax_amount, 0));
  const total = money(subtotal + tax);
  if (!charges.length || total <= 0.005) {
    if (!manual) return null;
    throw new Error(charges.length ? 'The pending charges come to nothing or a credit — adjust them before billing' : 'There are no pending rental charges on this project to bill');
  }
  const project = await projectOf(tx, quoteId);
  if (!project) throw new Error('Project not found');
  const { rows: [customer] } = await tx.execute({ sql: 'SELECT id, customer_type FROM customers WHERE id = ?', args: [project.customer_id] });
  if (!customer) throw new Error('This project has no customer to bill');
  let branchId = project.sale_branch_id;
  if (!branchId) {
    const { rows: [ag] } = await tx.execute({ sql: 'SELECT COALESCE(sales_branch_id, branch_id) AS b FROM rental_agreements WHERE id = ?', args: [charges[0].agreement_id] });
    branchId = (ag && ag.b) || project.branch_id || null;
  }
  // Billed in the currency the rentals were taken out in.
  const { rows: [held] } = await tx.execute({ sql: 'SELECT currency, exchange_rate FROM rental_agreements WHERE id = ?', args: [charges[0].agreement_id] });
  const fx = docFx(held);
  const onAccount = isCreditCustomerType(customer.customer_type);
  const bill_number = await nextNumber(tx, 'sp_rental_charge_bills', 'bill_number', 'SPC-', 6);
  const ins = await tx.execute({
    sql: `INSERT INTO sp_rental_charge_bills (bill_number, quotation_id, customer_id, branch_id, subtotal, tax_amount, total, status, on_account, billed_by, billed_how, currency, exchange_rate)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    args: [bill_number, quoteId, customer.id, branchId, subtotal, tax, total, onAccount ? 'on_account' : 'awaiting_payment', onAccount ? 1 : 0, employeeId || null, manual ? 'manual' : 'auto', fx?.currency ?? null, fx?.exchange_rate ?? null],
  });
  const bill = { currency: fx?.currency ?? null, exchange_rate: fx?.exchange_rate ?? null, id: Number(ins.lastInsertRowid), bill_number, quotation_id: quoteId, customer_id: customer.id, branch_id: branchId, subtotal, tax_amount: tax, total, on_account: onAccount ? 1 : 0, status: onAccount ? 'on_account' : 'awaiting_payment' };
  await tx.execute({ sql: `UPDATE sp_rental_charges SET status = 'billed', bill_id = ? WHERE id IN (${charges.map(() => '?').join(',')})`, args: [bill.id, ...charges.map(c => c.id)] });
  if (onAccount) {
    bill.transaction_id = await insertChargesTransaction(tx, { bill, charges, project, employeeId, method: 'credit' });
    await tx.execute({ sql: 'UPDATE sp_rental_charge_bills SET transaction_id = ?, paid_at = CURRENT_TIMESTAMP WHERE id = ?', args: [bill.transaction_id, bill.id] });
  }
  return bill;
}

// After a project rental's return: bill the project once nothing is left out.
async function autoBillIfAllBack(tx, quoteId, employeeId) {
  if (await rentalsStillOut(tx, quoteId)) return null;
  return billProject(tx, quoteId, { employeeId, how: 'auto' });
}

const BILL_SELECT = `SELECT b.*, q.quote_number, q.po_number, c.first_name || ' ' || c.last_name AS customer_name, c.business_name AS customer_business,
    br.name AS branch_name, e.first_name || ' ' || e.last_name AS billed_by_name, t.transaction_number
  FROM sp_rental_charge_bills b
  JOIN quotations q ON q.id = b.quotation_id
  LEFT JOIN customers c ON c.id = b.customer_id
  LEFT JOIN branches br ON br.id = b.branch_id
  LEFT JOIN employees e ON e.id = b.billed_by
  LEFT JOIN transactions t ON t.id = b.transaction_id`;

// Everything about a project's rental charges, for its view.
async function projectChargesSummary(executor, quoteId) {
  const { rows: charges } = await executor.execute({
    sql: `SELECT c.*, ra.agreement_number, ri.product_name, ri.sku, ae.first_name || ' ' || ae.last_name AS adjusted_by_name, ce.first_name || ' ' || ce.last_name AS created_by_name
          FROM sp_rental_charges c
          JOIN rental_agreements ra ON ra.id = c.agreement_id
          LEFT JOIN rental_agreement_items ri ON ri.id = c.agreement_item_id
          LEFT JOIN employees ae ON ae.id = c.adjusted_by
          LEFT JOIN employees ce ON ce.id = c.created_by
          WHERE c.quotation_id = ? ORDER BY c.id`,
    args: [quoteId],
  });
  const { rows: bills } = await executor.execute({ sql: `${BILL_SELECT} WHERE b.quotation_id = ? ORDER BY b.id`, args: [quoteId] });
  const pending = charges.filter(c => c.status === 'pending');
  const pendingSubtotal = money(pending.reduce((t, c) => t + c.amount, 0));
  const pendingTax = money(pending.reduce((t, c) => t + c.tax_amount, 0));
  return {
    charges, bills,
    pending_subtotal: pendingSubtotal, pending_tax: pendingTax, pending_total: money(pendingSubtotal + pendingTax),
    rentals_still_out: await rentalsStillOut(executor, quoteId),
  };
}

module.exports = {
  projectExtraTimePerUnit, recordCharges, billProject, autoBillIfAllBack, insertChargesTransaction,
  projectChargesSummary, pendingCharges, projectOf, BILL_SELECT, taxOf, money,
};
