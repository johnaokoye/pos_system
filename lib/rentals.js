const { getOutstandingQty, getOutOfServiceQty } = require('./rentalAvailability');
const { calculateRentalFee } = require('./rentalPricing');
const { allocateTicketDiscount } = require('./ticketDiscount');

// A buildRentalLines/revalidateQuoteLines line in the shape
// lib/rentalPricing.js's ratePlanError checks.
const rateLineOf = l => ({ name: l.product.name, classification: l.product.rental_classification || 'tool', weeklyRate: l.product.rental_weekly_rate, monthlyRate: l.product.rental_monthly_rate });

// New rental agreements require the customer to be set up as a rental
// customer with compliance info on file (photo ID + scan, proof of address,
// a reference) — confirmed with the business after the rental-customer
// fields were added to the customer form. This is intentionally a gate on
// CREATING new agreements only (POST /agreements below, and quote-to-rental
// conversion in routes/quotations.js) — existing agreements created before
// this rule keep working normally through checkout/issue/return/cancel,
// regardless of what's on the customer's record now.
// Single source of truth for what a rental customer record needs — used both
// by the create-agreement gate below (assertRentalCustomerEligible) and by
// GET /customers/rental-incomplete (routes/customers.js), which surfaces the
// same gaps as a reviewable list instead of a per-rental error.
const RENTAL_REQUIREMENTS = [
  { key: 'id', label: 'Photo ID (type & number)', sentence: 'a photo ID type and number', test: c => !!(c.rental_id_type && c.rental_id_number) },
  { key: 'id_scan', label: 'ID scan', sentence: 'a scanned copy of the ID', test: c => !!c.rental_id_scan_path },
  { key: 'address_proof', label: 'Proof of address', sentence: 'an uploaded proof of address document', test: c => !!c.rental_address_proof_path },
  { key: 'reference1', label: 'Reference 1 (name & phone)', sentence: 'the main reference (name and phone)', test: c => !!(c.rental_reference_name && c.rental_reference_phone) },
  { key: 'reference1_id_scan', label: 'Reference 1 ID scan', sentence: 'a scanned ID for the main reference', test: c => !!c.rental_reference_id_path },
  { key: 'reference2', label: 'Reference 2 (name & phone)', sentence: 'a second reference (name and phone)', test: c => !!(c.rental_reference2_name && c.rental_reference2_phone) },
  { key: 'reference3', label: 'Reference 3 (name & phone)', sentence: 'a third reference (name and phone)', test: c => !!(c.rental_reference3_name && c.rental_reference3_phone) },
];

function getMissingRentalFields(customer) {
  return RENTAL_REQUIREMENTS.filter(r => !r.test(customer));
}

// The same test in SQL over `customers` (alias c): can rent today — a rental
// customer who's preapproved or has every RENTAL_REQUIREMENTS field. Keep in
// step with the list above.
const filled = col => `COALESCE(c.${col}, '') != ''`;
const RENTAL_APPROVED_SQL = `(COALESCE(c.is_rental_customer, 0) = 1 AND (COALESCE(c.rental_preapproved, 0) = 1 OR (${[
  'rental_id_type', 'rental_id_number', 'rental_id_scan_path', 'rental_address_proof_path', 'rental_reference_name', 'rental_reference_phone',
  'rental_reference_id_path', 'rental_reference2_name', 'rental_reference2_phone', 'rental_reference3_name', 'rental_reference3_phone',
].map(filled).join(' AND ')})))`;

// `rental_preapproved` (set via PUT /customers/:id or a CSV import — see
// routes/customers.js) lets a customer through despite missing fields below,
// for exactly the legacy-migration case this whole gate doesn't fit: an
// existing rental customer imported from a previous system whose old export
// never carried the ID/reference/document fields this store now requires.
// It does NOT skip the is_rental_customer check above — preapproval only
// waives the compliance PAPERWORK, not the "is this actually a rental
// customer" flag itself. The gaps stay visible regardless (Missing Rental
// Info report, New Rental customer picker) so staff still know to collect
// them; this only stops those gaps from blocking a transaction today.
function assertRentalCustomerEligible(customer) {
  if (!customer) throw new Error('Customer not found');
  const name = `${customer.first_name} ${customer.last_name}`;
  if (!customer.is_rental_customer) {
    throw new Error(`${name} is not set up as a rental customer. Edit the customer, check "Rental Customer," and add their photo ID, an uploaded proof of address, and three references before creating a new rental.`);
  }
  if (customer.rental_preapproved) return;
  const missing = getMissingRentalFields(customer);
  if (missing.length) {
    throw new Error(`${name}'s rental customer record is missing ${missing.map(m => m.sentence).join(', ')}. Edit the customer to add it before creating a new rental, or mark them Preapproved if they were migrated from a previous system.`);
  }
}

// A cash (non-credit) rental returned with a balance still owed — typically
// a bearer dropped the item off but the customer wasn't there to pay — sits
// at status='returned' with settlement_transaction_id NULL until a cashier
// collects it via PATCH /agreements/:id/collect-balance (the "Returned —
// Not Paid" list). Until every one of those is settled, the customer can't
// start another rental. Derived rather than stored, so the block lifts the
// moment the last balance is collected. Credit-account rentals never land
// here: their settlement posts to account_balance at return time.
const UNPAID_RETURN_WHERE = `status = 'returned' AND settlement_transaction_id IS NULL AND charges_to_project = 0 AND (damage_fee_total + duration_adjustment_total - deposit_total + tax_adjustment_total + service_adjustment_total) > 0`;

async function getUnpaidRentalReturns(executor, customerId) {
  const { rows } = await executor.execute({ sql: `SELECT id, agreement_number, (damage_fee_total + duration_adjustment_total - deposit_total + tax_adjustment_total + service_adjustment_total) as balance_due FROM rental_agreements WHERE customer_id = ? AND ${UNPAID_RETURN_WHERE} ORDER BY returned_at`, args: [customerId] });
  return rows;
}

async function assertNoUnpaidRentalReturns(executor, customer) {
  // A Special Project's rental charges billed and still to be paid at the
  // register (lib/spRentalCharges.js) hold the customer back the same way.
  const { rows: bills } = await executor.execute({ sql: "SELECT bill_number, total FROM sp_rental_charge_bills WHERE customer_id = ? AND status = 'awaiting_payment' ORDER BY id", args: [customer.id] });
  if (bills.length) {
    const owed = bills.reduce((sum, b) => sum + b.total, 0);
    throw new Error(`${customer.first_name} ${customer.last_name} has Special Project rental charges not yet paid (${bills.map(b => b.bill_number).join(', ')} — ${owed.toFixed(2)} owed). Collect them at the register (Hold Recall) before starting a new rental.`);
  }
  const unpaid = await getUnpaidRentalReturns(executor, customer.id);
  if (!unpaid.length) return;
  const total = unpaid.reduce((sum, r) => sum + r.balance_due, 0);
  throw new Error(`${customer.first_name} ${customer.last_name} has ${unpaid.length === 1 ? 'a returned rental' : `${unpaid.length} returned rentals`} not yet paid for (${unpaid.map(r => r.agreement_number).join(', ')} — ${total.toFixed(2)} owed). Collect the balance at the register before starting a new rental.`);
}

// A rental item's "stock" is location-scoped once a branch is given — falls
// back to the global products.stock_qty when no branch is specified,
// matching how branch_inventory works everywhere else.
async function getBranchStock(executor, productId, branchId, globalStockQty) {
  if (!branchId) return globalStockQty;
  const { rows: [bi] } = await executor.execute({ sql: 'SELECT stock_qty FROM branch_inventory WHERE product_id = ? AND branch_id = ?', args: [productId, branchId] });
  return bi ? bi.stock_qty : 0;
}

// due_date is a plain DATE column — the actual return-by moment (used for fee
// calculation at checkout/return, and now for the pickup reminder/auto-pause
// window) is that date combined with the time-of-day the rental was checked
// out at, mirroring the dueDateTime construction in routes/rentals.js's
// checkout/issue handlers. Returns null if the agreement has no checkout
// time yet (nothing to be due against).
function dueDateTime(agreement) {
  if (!agreement.due_date || !agreement.checkout_datetime) return null;
  const timeOfDay = new Date(agreement.checkout_datetime).toISOString().slice(11, 19);
  return new Date(`${agreement.due_date}T${timeOfDay}.000Z`);
}

function feeFor(product, qty, startDateTime, endDateTime) {
  const { fee } = calculateRentalFee({
    classification: product.rental_classification || 'tool',
    dailyRate: product.rental_rate,
    weeklyRate: product.rental_weekly_rate,
    monthlyRate: product.rental_monthly_rate,
    hourlyRate: product.rental_hourly_rate,
    ratePlan: product.rate_plan,
    startDateTime, endDateTime,
  });
  return parseFloat((fee * qty).toFixed(2));
}

// Per-unit fee for an agreement line over [start, end], honouring any
// replacement swaps on it (POST /rentals/agreements/:id/replace-item). Each
// swap appends the line's rates-at-the-time to item.rate_segments (JSON) with
// until_ms = billable ms from checkout up to the swap; the line's own rate
// columns are the replacement's and apply after the last swap.
//
// Each rate period is billed as its share of the whole rental, not as its
// own little rental: feeFor(rates, full window) x (period ms / total ms).
// That keeps the customer on whatever weekly/monthly tier the full rental
// length earns — a mid-rental swap shouldn't knock a month-long rental down
// to two partial-month daily-rate stretches. With no swaps this is exactly
// feeFor() over the window.
function blendedFeePerUnit(item, start, end) {
  const ratesOf = r => ({
    rental_classification: r.rental_classification,
    rental_rate: r.daily_rate,
    rental_weekly_rate: r.weekly_rate,
    rental_monthly_rate: r.monthly_rate,
    rental_hourly_rate: r.hourly_rate,
    rate_plan: r.rate_plan !== undefined ? r.rate_plan : item.rate_plan,
  });
  let segments = [];
  try { segments = item.rate_segments ? JSON.parse(item.rate_segments) : []; } catch { segments = []; }
  const totalMs = new Date(end) - new Date(start);
  if (!segments.length || totalMs <= 0) return feeFor(ratesOf(item), 1, start, end);
  let fee = 0, prevUntil = 0;
  for (const seg of [...segments, { ...item, until_ms: Infinity }]) {
    const segMs = Math.max(0, Math.min(seg.until_ms, totalMs) - prevUntil);
    if (segMs > 0) fee += feeFor(ratesOf(seg), 1, start, end) * segMs / totalMs;
    prevUntil = Math.max(prevUntil, Math.min(seg.until_ms, totalMs));
  }
  return parseFloat(fee.toFixed(2));
}

async function checkAvailability(executor, product, qty, branchId, { asAccessory = false } = {}) {
  const branchStock = await getBranchStock(executor, product.id, branchId, product.stock_qty);
  const outstanding = await getOutstandingQty(executor, product.id, branchId);
  const outOfService = await getOutOfServiceQty(executor, product.id, branchId);
  const available = branchStock - outstanding - outOfService;
  if (qty > available) {
    throw new Error(asAccessory
      ? `Cannot include accessory "${product.name}" — only ${available} available at this location`
      : `Cannot check out ${qty} of "${product.name}" at this location — only ${available} available`);
  }
  return available;
}

// Validates raw picks ({product_id, quantity, condition_out, accessory_ids})
// against is_rental + branch-scoped availability, and expands mandatory +
// selected-optional accessories into a flat lines array: {product, quantity,
// isMandatory, parentIndex (index into this same array, or null), condition_out}.
// Throws a user-facing Error on any validation failure.
async function buildRentalLines(executor, { branch_id, items }) {
  const lines = [];
  for (const item of items) {
    const { rows: [product] } = await executor.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [item.product_id] });
    if (!product) throw new Error(`Product ${item.product_id} not found`);
    if (!product.is_rental) throw new Error(`"${product.name}" is not a rental item`);
    const qty = parseInt(item.quantity) || 1;
    await checkAvailability(executor, product, qty, branch_id);

    const parentIndex = lines.length;
    lines.push({ product, quantity: qty, isMandatory: false, parentIndex: null, condition_out: item.condition_out || null });

    const { rows: accessories } = await executor.execute({ sql: 'SELECT * FROM product_accessories WHERE product_id = ?', args: [item.product_id] });
    const selectedOptionalIds = (item.accessory_ids || []).map(Number);
    for (const acc of accessories) {
      const isMandatory = !!acc.is_mandatory;
      if (!isMandatory && !selectedOptionalIds.includes(acc.accessory_product_id)) continue;
      const { rows: [accProduct] } = await executor.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [acc.accessory_product_id] });
      if (!accProduct || !accProduct.is_rental) continue;
      await checkAvailability(executor, accProduct, qty, branch_id, { asAccessory: true });
      lines.push({ product: accProduct, quantity: qty, isMandatory, parentIndex, condition_out: null });
    }
  }
  return lines;
}

// Re-validates an already-expanded item list (quotation_items rows from a
// rental quote, fetched in insertion order so parents precede their
// accessory children) against CURRENT stock at convert time — stock may
// have shifted since the quote was drafted. Remaps
// quotation_items.parent_item_id (a row id) to a lines-array index, since
// insertPendingAgreement expects the same {product, quantity, isMandatory,
// parentIndex, condition_out} shape buildRentalLines produces. Every
// quotationItems entry produces exactly one lines entry (no filtering), so
// array indices line up 1:1.
async function revalidateQuoteLines(executor, { branch_id, quotationItems }) {
  const idToIndex = {};
  quotationItems.forEach((qi, i) => { idToIndex[qi.id] = i; });

  const lines = [];
  for (const qi of quotationItems) {
    if (!qi.product_id) throw new Error(`Rental quote item "${qi.product_name}" has no linked product`);
    const { rows: [product] } = await executor.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [qi.product_id] });
    if (!product) throw new Error(`Product "${qi.product_name}" no longer exists`);
    if (!product.is_rental) throw new Error(`"${product.name}" is no longer a rental item`);
    const parentIndex = qi.parent_item_id != null ? idToIndex[qi.parent_item_id] : null;
    await checkAvailability(executor, product, qi.quantity, branch_id, { asAccessory: parentIndex != null });
    lines.push({ product, quantity: qi.quantity, isMandatory: !!qi.is_mandatory, parentIndex, condition_out: qi.condition_out || null });
  }
  return lines;
}

// Inserts the rental_agreements row (status='pending') + rental_agreement_items,
// `branch_id` = where the equipment is (issue, return, dispatch, servicing),
// `sales_branch_id` = where its sales are credited and paid (rentalSalesBranch
// in lib/branchStock.js; defaults to branch_id).
// then a second pass wiring up parent_item_id (needs real row ids post-insert).
// Rates/classification/tax are snapshotted now; rental_fee/deposit_amount are
// computed at finalize time instead (PATCH .../checkout), since they depend
// on the actual checkout instant, which isn't known yet. Caller owns
// tx.commit()/rollback() — this does not create or close the transaction.
async function insertPendingAgreement(tx, {
  agreement_number, customer_id, employee_id, branch_id, sales_branch_id = null, due_date, notes, lines,
  delivery_required = 0, delivery_cost = 0, delivery_address = null, pickup_required = 0, pickup_cost = 0, pickup_address = null,
  operator_required = 0, operator_fee = 0, customer_pickup = 0, discount_amount = 0, rate_plan = null, fx = null,
}) {
  const agResult = await tx.execute({ sql: `INSERT INTO rental_agreements
    (agreement_number,customer_id,employee_id,branch_id,sales_branch_id,status,due_date,deposit_total,notes,
     delivery_required,delivery_cost,delivery_address,pickup_required,pickup_cost,operator_required,operator_fee,customer_pickup,discount_amount,pickup_address,rate_plan,currency,exchange_rate)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    args: [agreement_number, customer_id, employee_id || null, branch_id || null, sales_branch_id || branch_id || null, 'pending', due_date, 0, notes || null,
      delivery_required ? 1 : 0, delivery_cost || 0, delivery_address || null, pickup_required ? 1 : 0, pickup_cost || 0, operator_required ? 1 : 0, operator_fee || 0, customer_pickup ? 1 : 0,
      Math.max(0, parseFloat(discount_amount) || 0), pickup_required ? (pickup_address || null) : null, rate_plan || null, fx ? fx.currency : null, fx ? fx.exchange_rate : null] });
  const agreementId = Number(agResult.lastInsertRowid);

  for (const line of lines) {
    const p = line.product;
    await tx.execute({ sql: `INSERT INTO rental_agreement_items
      (agreement_id,parent_item_id,product_id,product_name,sku,quantity,rate_type,rate_amount,rental_classification,daily_rate,weekly_rate,monthly_rate,hourly_rate,tax_rate,is_mandatory,rental_fee,deposit_amount,replacement_value,condition_out,rate_plan)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [agreementId, null, p.id, p.name, p.sku, line.quantity, 'daily', p.rental_rate || 0, p.rental_classification || 'tool', p.rental_rate || 0, p.rental_weekly_rate || 0, p.rental_monthly_rate || 0, p.rental_hourly_rate || 0, p.tax_rate || 0, line.isMandatory ? 1 : 0, 0, 0, p.replacement_value || 0, line.condition_out, rate_plan || null] });
  }
  // parent_item_id needs the real row ids, which only exist after the
  // insert above — set them in a second pass rather than threading
  // lastInsertRowid through the accessory-grouping logic.
  const { rows: insertedItems } = await tx.execute({ sql: 'SELECT id FROM rental_agreement_items WHERE agreement_id = ? ORDER BY id', args: [agreementId] });
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].parentIndex != null) {
      await tx.execute({ sql: 'UPDATE rental_agreement_items SET parent_item_id = ? WHERE id = ?', args: [insertedItems[lines[i].parentIndex].id, insertedItems[i].id] });
    }
  }
  return agreementId;
}

// Deposit refund method policy (confirmed with the business):
// - Cash/Debit Card deposits of J$10,000 or less -> Cash Refund; over that -> Bank Transfer
// - Credit Card deposits refunded within 90 days of the original charge -> back
//   to the original card; past 90 days -> Bank Transfer (card processors won't
//   reverse a charge that old)
// - Direct Deposit, Bank Transfer, and Cheque deposits -> Bank Transfer only
// Gift Card and Charge Account (credit) originals have no rule here — Gift
// Card is blocked outright at deposit checkout (PATCH .../checkout), so this
// should never see one going forward; a pre-existing record with one is left
// for staff judgment. Charge Account rentals never reach this either — their
// refund auto-applies to account_balance, see routes/rentals.js's
// checkoutIsCredit branch. Store Credit is always available as an
// alternative regardless of this policy (the customer's own choice, not a
// disbursement-channel rule), via POST .../credit-note.
function requiredDepositReturnMethod({ originalPaymentMethod, depositAmount, daysSinceCheckout }) {
  const amt = parseFloat(depositAmount) || 0;
  if (originalPaymentMethod === 'cash' || originalPaymentMethod === 'debit_card') {
    const label = originalPaymentMethod === 'cash' ? 'Cash' : 'Debit card';
    return amt <= 10000
      ? { method: 'cash', reason: `${label} deposit of ${amt.toFixed(2)} is J$10,000 or less — cash refund per policy` }
      : { method: 'bank_transfer', reason: `${label} deposit of ${amt.toFixed(2)} is over J$10,000 — bank transfer per policy` };
  }
  if (originalPaymentMethod === 'credit_card') {
    const days = daysSinceCheckout == null ? 0 : Math.floor(daysSinceCheckout);
    return days <= 90
      ? { method: 'original_card', reason: `Credit card deposit, ${days} day(s) old (within 90) — refund to original card per policy` }
      : { method: 'bank_transfer', reason: `Credit card deposit, ${days} day(s) old (over 90) — bank transfer per policy` };
  }
  if (originalPaymentMethod === 'direct_deposit') {
    return { method: 'bank_transfer', reason: 'Direct deposit originals are refunded via bank transfer only, per policy' };
  }
  if (originalPaymentMethod === 'check') {
    return { method: 'bank_transfer', reason: 'Cheque originals are refunded via bank transfer only, per policy' };
  }
  return { method: null, reason: null };
}

// customers.customer_type is stored with mixed case ('Credit'/'credit',
// 'Cash'/'cash'), so compare case-insensitively.
function isCreditCustomerType(customerType) {
  return String(customerType || '').trim().toLowerCase() === 'credit';
}

// Why a rental's refundable deposit is waived, or null when it's charged:
// - 'operator' — our own staff runs the equipment, so there's nothing a
//   deposit needs to protect against;
// - 'credit'   — a credit (account) customer doesn't pay a deposit; the
//   rental is covered by their account.
// Shared by the quote summary, the pending-agreement estimate and PATCH
// /rentals/agreements/:id/checkout so all three agree.
function depositWaiver({ operator_required, customer_type }) {
  if (operator_required) return 'operator';
  if (isCreditCustomerType(customer_type)) return 'credit';
  return null;
}

// The discount actually applied to a rental charge: never negative, and
// capped at the chargeable amount before tax (rental fees + service fees) —
// it comes off before tax (lib/ticketDiscount.js) and never eats into the
// refundable deposit. Shared by the quote summary below and PATCH
// /rentals/agreements/:id/checkout so both land on the same figure.
function rentalDiscount(discount, rentalFees, tax, serviceFees) {
  return allocateTicketDiscount([rentalFees, serviceFees], discount).discount;
}

// Tax on the rental fees once the discount's share of them is taken off —
// the discount is spread over the (taxed) rental fees and the (untaxed)
// service fees by amount, and the fees' tax shrinks in proportion. Checkout
// does the same split line by line; this is the read-time figure from a
// quote row's totals.
function rentalTaxAfterDiscount(discount, rentalFees, tax, serviceFees) {
  const { shares } = allocateTicketDiscount([rentalFees, serviceFees], discount);
  if (!(rentalFees > 0) || !(shares[0] > 0)) return parseFloat((tax || 0).toFixed(2));
  return parseFloat(((tax || 0) * (rentalFees - shares[0]) / rentalFees).toFixed(2));
}

// Customer-facing totals for a rental quote — mirrors exactly what PATCH
// /rentals/agreements/:id/checkout will charge once the quote is converted:
// rental fees + tax, the refundable deposit (fee + tax, waived when an
// operator is provided or the customer is a credit customer — pass
// q.customer_type) and the delivery/pickup/operator service fees.
// Works off the quotation row alone, so quotes saved before service fees
// and the deposit were totalled still get a correct figure at read time.
function rentalQuoteSummary(q) {
  const r2 = n => parseFloat((parseFloat(n) || 0).toFixed(2));
  const rental_fees = r2(q.subtotal);
  const tax = r2(q.tax_amount);
  const delivery = q.delivery_required ? r2(q.delivery_cost) : 0;
  const pickup = q.pickup_required ? r2(q.pickup_cost) : 0;
  const operator = q.operator_required ? r2(q.operator_fee) : 0;
  const services_total = r2(delivery + pickup + operator);
  const deposit_waived_reason = depositWaiver(q);
  const deposit_waived = !!deposit_waived_reason;
  const deposit = deposit_waived ? 0 : r2(rental_fees + tax);
  // Deposit is fee + full tax, as before; the discount only lowers the
  // charge, and the tax on it (see rentalTaxAfterDiscount).
  const discount = rentalDiscount(q.discount_amount, rental_fees, tax, services_total);
  const tax_after_discount = rentalTaxAfterDiscount(discount, rental_fees, tax, services_total);
  const total = r2(rental_fees - discount + tax_after_discount + services_total + deposit);
  return { rental_fees, tax: tax_after_discount, tax_before_discount: tax, delivery, pickup, operator, services_total, deposit, deposit_waived, deposit_waived_reason, discount, total };
}

// Adds each rental quote line's rate card (daily/weekly/monthly/hourly +
// classification) for the itemized customer view. The daily rate comes from
// the line's own unit_price — snapshotted when the quote was priced — so a
// later rate change on the product doesn't contradict the quoted fee; the
// other tiers aren't snapshotted, so they're read from the product.
async function attachRentalRates(executor, items) {
  const ids = [...new Set(items.map(i => i.product_id).filter(Boolean))];
  if (!ids.length) return items;
  const { rows } = await executor.execute({ sql: `SELECT id, rental_classification, rental_rate, rental_weekly_rate, rental_monthly_rate, rental_hourly_rate FROM products WHERE id IN (${ids.map(() => '?').join(',')})`, args: ids });
  const byId = Object.fromEntries(rows.map(r => [r.id, r]));
  for (const item of items) {
    const p = byId[item.product_id];
    if (!p) continue;
    item.rental_classification = p.rental_classification || 'tool';
    item.daily_rate = item.unit_price != null ? item.unit_price : (p.rental_rate || 0);
    item.weekly_rate = p.rental_weekly_rate || 0;
    item.monthly_rate = p.rental_monthly_rate || 0;
    item.hourly_rate = p.rental_hourly_rate || 0;
  }
  return items;
}

// SQLite CURRENT_TIMESTAMP values ('YYYY-MM-DD HH:MM:SS') are UTC but carry
// no zone marker — parse them as UTC, not local time.
function parseDbTime(v) {
  if (!v) return null;
  const str = String(v);
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(str) ? str : `${str.replace(' ', 'T')}Z`);
}

// The billing window a rental document's fee was priced over: `start` to the
// due date at the same time of day — the same window checkout bills.
function rentalWindow(start, due_date) {
  if (!start || !due_date) return null;
  const s = start instanceof Date ? start : parseDbTime(start);
  return { start: s, end: new Date(`${String(due_date).slice(0, 10)}T${s.toISOString().slice(11, 19)}.000Z`) };
}

// Sets `rate_basis` on each chargeable rental line — the blocks its fee is
// billed in over `window` (e.g. 1 month @ monthly + 3 days @ daily), from
// lib/rentalPricing.js — so documents show the rate that actually applies to
// the rental period instead of always the daily rate. Items need the
// snapshotted rate fields (daily_rate/weekly_rate/monthly_rate/hourly_rate/
// rental_classification) that agreement items carry and attachRentalRates
// adds to quote items.
function attachRateBasis(items, window) {
  if (!window) return items;
  for (const item of items) {
    if (item.is_mandatory) continue;
    item.rate_basis = calculateRentalFee({
      classification: item.rental_classification || 'tool',
      dailyRate: item.daily_rate, weeklyRate: item.weekly_rate,
      monthlyRate: item.monthly_rate, hourlyRate: item.hourly_rate,
      ratePlan: item.rate_plan,
      startDateTime: window.start, endDateTime: window.end,
    }).lines;
  }
  return items;
}

// Human-readable rate_basis, e.g. "1 month @ $4,000.00/mo + 3 days @
// $250.00/day". `fmt` is the caller's currency formatter.
const RATE_UNITS = { month: ['month', 'mo'], week: ['week', 'wk'], day: ['day', 'day'], hour: ['hr', 'hr'] };
function rateBasisLabel(lines, fmt) {
  if (!lines || !lines.length) return '';
  return lines.map(l => {
    const [name, per] = RATE_UNITS[l.unit];
    const count = Math.round(l.count * 100) / 100;
    const tier = l.tier ? ` (${l.tier} rate)` : '';
    return `${count} ${name}${count === 1 ? '' : 's'} @ ${fmt(l.rate)}/${per}${tier}`;
  }).join(' + ');
}

module.exports = { getUnpaidRentalReturns, assertNoUnpaidRentalReturns, isCreditCustomerType, depositWaiver, getBranchStock, feeFor, blendedFeePerUnit, checkAvailability, buildRentalLines, revalidateQuoteLines, insertPendingAgreement, assertRentalCustomerEligible, getMissingRentalFields, RENTAL_APPROVED_SQL, dueDateTime, requiredDepositReturnMethod, rentalQuoteSummary, attachRentalRates, rentalDiscount, rentalTaxAfterDiscount, parseDbTime, rentalWindow, attachRateBasis, rateBasisLabel, rateLineOf };
