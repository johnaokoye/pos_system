const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { calcCommission } = require('./commissions');
const { customerSalesperson } = require('../lib/salesCredit');
const { layawayForTransaction } = require('../lib/layawayReceipt');
const { getWcSettings, wcRequest } = require('./woocommerce');
const { syncBinQty } = require('../lib/binSync');
const saleTransfers = require('../lib/saleTransfers');
const { warehouseSaleError, homeBranchError } = require('../lib/branchStock');
const { takeFromLots, recordSaleAllocation, returnSaleAllocation, releaseTransferReservations } = require('../lib/stockLots');
const { requireAuth, requirePermission, requireAnyPermission, can } = require('../lib/permissions');

// Whoever authorizes a line or Ticket Discount past the store limit needs
// pos_discount_override set on their group itself — a standalone key, as
// POST /employees/validate-pin (the PIN the POS asks for) and returns_override
// check it. Not can(): that falls back to the `pos` module when the key is
// absent, which would let any cashier's id authorize an override.
function canOverrideDiscount(employeeRow) {
  if (!employeeRow) return false;
  try { return JSON.parse(employeeRow.permissions || '{}').pos_discount_override === true; } catch { return false; }
}
// Owner's rule: a discount past the store limit is approved by another
// manager — never the person ringing the ticket up or the one who created it.
function selfOverrideError(overrideId, ticketPeople) {
  if (!overrideId || !ticketPeople.some(id => id && Number(id) === Number(overrideId))) return null;
  return 'A discount over the store limit must be approved by another manager — not the person who created or is ringing up this ticket';
}
const { nextNumber } = require('../lib/nextNumber');
const { refreshStoreTz, storeToday, storeOffsetModifier } = require('../lib/storeTime');
const { blockedMessage, creditLimitError, quoteCreditReleased } = require('../lib/creditBlock');
const { resolveUnit, lineName, parseQty, stockUnits } = require('../lib/units');
const { isSerialNumberProduct, serialNumberLabel, serialNumberOf, serialClashError } = require('../lib/serialNumber');
const { checkDiscountEligibility } = require('./promotions');
const { depositsForSale, pendingDepositLines } = require('../lib/projectDeposits');
const docCurrency = require('../lib/docCurrency');
const { shipToFor } = require('../lib/shipTo');
const { allocateTicketDiscount, returnedDiscountShare, promoLineFlags } = require('../lib/ticketDiscount');
const { staffAccountFor, staffSettings, staffSaleError } = require('../lib/staffPurchases');
const { UNAPPLIED_SQL, paymentReceipt } = require('../lib/customerPayments');
const { recordReturnCreditNote, useStoreCredit } = require('../lib/returnCreditNotes');
const { GIFT_ME_METHOD, giftMeLegs, maskCard, recordGiftMeTenders } = require('../lib/giftMe');

// Mirrors availableCashBack() in public/js/pos.js — the frontend uses this
// same formula to decide whether to show the Cash Back bar; this copy is the
// server-side clamp applied below so a stale/tampered client value can never
// apply more than the customer is actually entitled to.
function computeAvailableCashBack(row) {
  if (!row || !row.active || !row.points_threshold || !row.reward_amount) return 0;
  const accrued = Math.floor((row.loyalty_points || 0) / row.points_threshold) * row.reward_amount;
  if (accrued <= 0) return 0;
  if (row.min_redeem_amount > 0 && accrued < row.min_redeem_amount) return 0;
  if (row.min_redeem_days > 0 && row.cash_back_last_redeemed_at) {
    const daysSince = (Date.now() - new Date(row.cash_back_last_redeemed_at).getTime()) / 86400000;
    if (daysSince < row.min_redeem_days) return 0;
  }
  return accrued;
}

// The POS ticket's Salesperson pick: must be an active employee flagged
// Salesperson; empty means the cashier. Throws a 400-worthy message otherwise.
async function resolveSalesperson(salespersonId) {
  if (salespersonId == null || salespersonId === '') return null;
  const { rows: [sp] } = await db.execute({ sql: 'SELECT id FROM employees WHERE id = ? AND active = 1 AND is_salesperson = 1', args: [salespersonId] });
  if (!sp) throw Object.assign(new Error('The selected salesperson is not an active Salesperson'), { status: 400 });
  return sp.id;
}

// Who a sale is credited to for sales targets: the customer's assigned
// salesperson (lib/salesCredit.js) above all; then the person who started the
// ticket when they're a Salesperson (a hold they put up, their quote, a sale
// they rang up themselves) — not the cashier who finishes it or whoever the
// cashier picks; otherwise the Salesperson picked on the ticket. Stored in
// salesperson_id; reads use CREDITED_SQL so a sale with none falls back to
// whoever started it, then the cashier. A sales manager can change it after
// the sale (PATCH /salesperson).
async function ticketSalesperson(initiatorId, pickedId, customerId) {
  const owner = await customerSalesperson(db, customerId);
  if (owner) return owner;
  if (initiatorId) {
    const { rows: [sp] } = await db.execute({ sql: 'SELECT id FROM employees WHERE id = ? AND is_salesperson = 1 AND active = 1', args: [initiatorId] });
    if (sp) return sp.id;
  }
  return resolveSalesperson(pickedId);
}
const CREDITED_SQL = 'COALESCE(t.salesperson_id, t.created_by, t.employee_id)';

// Commission follows a sale to its new salesperson (PATCH /salesperson):
// the old person's unpaid commission on it (pending or approved) is removed
// and worked out again for the new one — their plan as of the sale date,
// counted in the sale's month, as a new pending record. Paid commission is
// never touched — the sale is listed back so it can be settled by hand —
// the same rule a void follows. A rental's commission (source_type 'rental', on
// its checkout) moves the same way, in the month it was earned; one not earned
// yet is left to calcRentalCommission, and a settlement never earns its own.
async function moveSaleCommissions(moved) {
  const result = { commissions_moved: 0, commissions_paid: [] };
  if (!moved.length) return result;
  const ids = moved.map(m => m.id);
  const { rows: recs } = await db.execute({ sql: `SELECT source_type, source_id, source_ref, status, sale_amount, created_at FROM commission_records WHERE source_type IN ('transaction', 'rental') AND source_id IN (${ids.map(() => '?').join(',')})`, args: ids });
  // A Special Project's rentals are on its invoice, an ordinary sale.
  const { rows: agreements } = await db.execute({ sql: `SELECT checkout_transaction_id, settlement_transaction_id, quotation_id FROM rental_agreements WHERE checkout_transaction_id IN (${ids.map(() => '?').join(',')}) OR settlement_transaction_id IN (${ids.map(() => '?').join(',')})`, args: [...ids, ...ids] });
  const checkouts = new Set(agreements.filter(a => !a.quotation_id).map(a => Number(a.checkout_transaction_id)));
  const settlements = new Set(agreements.map(a => Number(a.settlement_transaction_id)));
  const { rows: txs } = await db.execute({ sql: `SELECT id, total, created_at FROM transactions WHERE id IN (${ids.map(() => '?').join(',')})`, args: ids });
  const txById = Object.fromEntries(txs.map(t => [Number(t.id), t]));
  // Only employees with a commission plan can earn one — skip the rest.
  const { rows: planned } = await db.execute({ sql: 'SELECT DISTINCT employee_id FROM employee_commission_plans', args: [] });
  const hasPlan = new Set(planned.map(p => Number(p.employee_id)));
  for (const m of moved) {
    if (settlements.has(Number(m.id))) continue;
    const kind = checkouts.has(Number(m.id)) ? 'rental' : 'transaction';
    const own = recs.filter(r => r.source_type === kind && Number(r.source_id) === Number(m.id));
    if (kind === 'rental' && !own.length) continue;
    if (own.some(r => r.status === 'paid')) { result.commissions_paid.push(m.transaction_number); continue; }
    try {
      if (own.length) await db.execute({ sql: "DELETE FROM commission_records WHERE source_type = ? AND source_id = ? AND status != 'paid'", args: [kind, m.id] });
      const tx = txById[Number(m.id)];
      const amount = own.length ? Number(own[0].sale_amount) : Number(tx?.total) || 0;
      const rec = hasPlan.has(Number(m.after)) ? await calcCommission(m.after, amount, kind, m.id, kind === 'rental' ? own[0].source_ref : m.transaction_number, kind === 'rental' ? own[0].created_at : tx?.created_at) : null;
      if (own.length || rec) result.commissions_moved++;
    } catch (e) { console.error('[salesperson] commission move failed for', m.transaction_number, e.message); }
  }
  return result;
}

// Put order on hold (no stock updates, no payment processing)
router.post('/hold', requirePermission('pos_hold'), async (req, res) => {
  try {
    const { customer_id, employee_id, created_by, branch_id, items, notes, promotion_code, promotion_name } = req.body;
    let { discount_amount } = req.body;
    if (!items || items.length === 0) return res.status(400).json({ error: 'No items in cart' });
    // An exchange's replacement ticket is held with its return credit (as the
    // ticket discount, off after tax, capped at the return total) — it isn't
    // a discount, so no discount source.
    const sourceReturnId = Number(req.body.source_return_id) || null;
    if (sourceReturnId) {
      const { error, ret } = await exchangeCreditError(db, sourceReturnId, customer_id);
      if (error) return res.status(400).json({ error });
      discount_amount = Math.min(Math.max(0, parseFloat(discount_amount) || 0), parseFloat(ret.total));
      req.body.discount_source = null;
    }
    if (!req.apiKey) { const whErr = await warehouseSaleError(db, branch_id); if (whErr) return res.status(400).json({ error: whErr }); }
    { const homeErr = await homeBranchError(db, req, branch_id); if (homeErr) return res.status(400).json({ error: homeErr, code: 'home_branch' }); }
    if (!req.apiKey && items.some(i => i.is_q_item && !i.product_id) && !can(req.employee?.permissions, 'pos_q_item')) {
      return res.status(403).json({ error: 'Missing permission: pos_q_item (Q items)' });
    }
    const discountSource = ['manual', 'promo_code', 'auto_promo', 'card'].includes(req.body.discount_source) ? req.body.discount_source : null;
    const ticketPct = discountSource === 'manual' ? Math.min(100, Math.max(0, parseFloat(req.body.ticket_discount_percent) || 0)) || null : null;
    let salespersonId;
    try { salespersonId = await ticketSalesperson(created_by || employee_id, req.body.salesperson_id, customer_id); } catch (e) { return res.status(400).json({ error: e.message }); }

    // A ticket in another currency (lib/docCurrency.js), at today's rate.
    let fx;
    try { fx = await docCurrency.currentFx(db, req.body.currency); } catch(e) { return res.status(400).json({ error: e.message }); }
    const unitPrices = items.map(item => docCurrency.unitPrice(parseFloat(item.unit_price) || 0, fx));

    const hold_number = 'HOLD-' + Date.now();
    // A line's manual % discount (and who overrode the store limit) is kept
    // so Hold Recall restores it; checkout re-validates it as usual. Line
    // totals are net of it, then the same before-tax ticket discount as
    // checkout (lib/ticketDiscount.js).
    // A "$" line discount (discount_fixed) is held as the amount, with its
    // equivalent % alongside.
    const lineGross = items.map((item, i) => docCurrency.amount(unitPrices[i] * (Number(item.quantity) || 0), fx));
    const lineFixed = items.map((item, i) => Math.min(lineGross[i], Math.max(0, parseFloat(item.discount_fixed) || 0)) || null);
    const linePct = items.map((item, i) => lineFixed[i] ? (lineGross[i] > 0 ? parseFloat((lineFixed[i] / lineGross[i] * 100).toFixed(4)) : 0) : Math.min(100, Math.max(0, parseFloat(item.discount_percent) || 0)));
    const lineDisc = lineGross.map((g, i) => docCurrency.discountAmount(lineFixed[i] || g * linePct[i] / 100, fx));
    const lineTotals = lineGross.map((g, i) => docCurrency.amount(g - lineDisc[i], fx));
    // A promotion's discount goes on the lines it covers only (promo_line).
    const { discount: disc, shares: ticketShares } = allocateTicketDiscount(lineTotals, sourceReturnId ? discount_amount : docCurrency.discountAmount(discount_amount, fx), sourceReturnId ? null : promoLineFlags(items));
    const shares = sourceReturnId ? ticketShares.map(() => 0) : ticketShares;
    // A tax-exempt ticket (the POS Tax Exempt button, or an exempt customer)
    // is held without tax and comes back exempt on recall.
    const taxExempt = req.body.tax_exempt ? 1 : 0;
    const taxExemptionNumber = taxExempt ? (String(req.body.tax_exemption_number || '').trim() || null) : null;
    const lineTaxes = items.map((item, i) => taxExempt ? 0 : docCurrency.amount((lineTotals[i] - shares[i]) * (parseFloat(item.tax_rate) || 0) / 100, fx));
    const subtotal = parseFloat(lineTotals.reduce((s, t) => s + t, 0).toFixed(2));
    const tax_amount = parseFloat(lineTaxes.reduce((s, t) => s + t, 0).toFixed(2));
    const total = parseFloat((subtotal - disc + tax_amount).toFixed(2));

    const txn = await db.transaction('write');
    let committed = false;
    try {
      const result = await txn.execute({
        sql: `INSERT INTO transactions (transaction_number,customer_id,employee_id,created_by,salesperson_id,branch_id,subtotal,tax_amount,discount_amount,total,payment_method,status,notes,amount_tendered,change_amount,promotion_code,promotion_name,discount_source,ticket_discount_percent,po_number,discount_override_by,tax_exempt,tax_exemption_number,source_return_id,currency,exchange_rate,ship_to) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [hold_number, customer_id || null, employee_id || 1, created_by || employee_id || 1, salespersonId, branch_id || null, subtotal, tax_amount, disc, total, 'hold', 'hold', notes || null, promotion_code || null, promotion_name || null, disc > 0 ? discountSource : null, disc > 0 ? ticketPct : null, String(req.body.po_number || '').trim() || null, disc > 0 && discountSource === 'manual' ? (Number(req.body.discount_override_employee_id) || null) : null, taxExempt, taxExemptionNumber, sourceReturnId, fx ? fx.currency : null, fx ? fx.exchange_rate : null, shipToFor(items, req.body.ship_to, { required: false })]
      });
      const txId = Number(result.lastInsertRowid);
      for (const [i, item] of items.entries()) {
        const lineTotal = lineTotals[i], lineTax = lineTaxes[i];
        const serial = item.serial_number ? String(item.serial_number).trim() : null;
        // A held line keeps its unit of measure (and its size at hold time).
        let sellUnit = null, unitsPer = 1, uomId = null;
        const requested = item.uom_id ?? item.sell_unit;
        if (requested != null && requested !== '' && item.product_id && !item.variation_id) {
          const { rows: [prod] } = await txn.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [item.product_id] });
          if (prod) ({ sell_unit: sellUnit, units_per: unitsPer, uom_id: uomId } = await resolveUnit(txn, prod, requested));
        }
        // A line getting part from another branch (Get from here) is held with
        // it, checked as at the sale. Nothing is requested or reserved until
        // the recalled ticket is paid — the sale re-checks the other branch then.
        let transfer = null;
        if (item.transfer_from_branch_id) {
          if (!req.apiKey && !can(req.employee?.permissions, 'pos_request_transfer')) throw new Error('Missing permission: pos_request_transfer (get items from another branch)');
          const { rows: [prod] } = item.product_id ? await txn.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [item.product_id] }) : { rows: [] };
          transfer = await saleTransfers.transferLine(txn, { item, product: prod, variation: item.variation_id || null, unit: { sell_unit: sellUnit, units_per: unitsPer }, stockUnits: stockUnits(item.quantity, unitsPer), branchId: branch_id, serialNumber: serial });
        }
        await txn.execute({
          sql: `INSERT INTO transaction_items (transaction_id,product_id,product_name,sku,quantity,unit_price,discount_amount,tax_amount,total,variation_id,variation_name,serial_number,sell_unit,units_per,uom_id,is_comment,is_delivery,discount_percent,discount_override_by,discount_fixed,is_q_item,transfer_from_branch_id,transfer_qty,ticket_discount) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [txId, item.product_id || null, serial ? serialNumberLabel(serial) : item.product_name, item.sku || '', item.is_comment && !item.product_id ? 1 : item.quantity, unitPrices[i], lineDisc[i], lineTax, lineTotal, item.variation_id || null, item.variation_name || null, serial || null, sellUnit, unitsPer, uomId, item.is_comment && !item.product_id ? 1 : 0, item.is_delivery && !item.product_id ? 1 : 0, linePct[i], linePct[i] > 0 ? (item.discount_override_employee_id || null) : null, lineFixed[i] && linePct[i] > 0 ? lineFixed[i] : null, item.is_q_item && !item.product_id ? 1 : 0, transfer?.from ?? null, transfer?.qty ?? null, shares[i]]
        });
      }
      await txn.commit();
      committed = true;
      const { rows: [savedTx] } = await db.execute({ sql: `SELECT t.*, c.first_name || ' ' || c.last_name as customer_name FROM transactions t LEFT JOIN customers c ON t.customer_id = c.id WHERE t.id = ?`, args: [txId] });
      const { rows: savedItems } = await db.execute({ sql: 'SELECT * FROM transaction_items WHERE transaction_id = ?', args: [txId] });
      savedTx.items = savedItems;
      res.status(201).json(savedTx);
    } catch(e) {
      // Once committed, the hold is saved — rolling back a closed transaction
      // throws and would crash the process (unhandled rejection), so only
      // roll back if the commit itself never happened.
      if (!committed) await txn.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Removes a held ticket; false when it's no longer on hold. A hold created by
// converting a quotation points quotations.converted_to_tx back at it, so the
// quote is reverted rather than left pointing at a deleted transaction (a
// sale from the quote then converts it again).
async function deleteHold(executor, id) {
  const { rows: [held] } = await executor.execute({ sql: `SELECT id FROM transactions WHERE id = ? AND status = 'hold'`, args: [id] });
  if (!held) return false;
  await executor.execute({ sql: `UPDATE quotations SET status = 'accepted', converted_to_tx = NULL WHERE converted_to_tx = ?`, args: [id] });
  await executor.execute({ sql: 'DELETE FROM transaction_items WHERE transaction_id = ?', args: [id] });
  await executor.execute({ sql: 'DELETE FROM transactions WHERE id = ?', args: [id] });
  return true;
}

// Cancel / delete a held order (Cancel Ticket or re-holding a recalled one)
router.delete('/:id/hold', requirePermission('pos_hold'), async (req, res) => {
  try {
    const tx = await db.transaction('write');
    let found;
    try { found = await deleteHold(tx, req.params.id); await tx.commit(); } catch (e) { await tx.rollback(); throw e; }
    if (!found) return res.status(404).json({ error: 'Held order not found' });
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Hold Recall opened this ticket at a till. It stays on hold until it's sold
// (POST / with hold_id), so a failed sale or a frozen screen can't lose it;
// this only records who has it open, for the Recall list.
router.patch('/:id/hold/recall', requirePermission('pos_hold'), async (req, res) => {
  try {
    const result = await db.execute({ sql: `UPDATE transactions SET recalled_by = ?, recalled_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'hold'`, args: [req.employee?.id || null, req.params.id] });
    if (!result.rowsAffected) return res.status(404).json({ error: 'That held order is no longer on hold — it may have been completed at another till' });
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Listing held tickets (?status=hold) is POS Hold Recall and its badge, so
// Hold & Recall (pos_hold) is enough for that; any other listing needs the
// Transactions module.
const requireTransactionsList = (req, res, next) => req.query.status === 'hold'
  ? requireAnyPermission('transactions', 'pos_hold')(req, res, next)
  : requirePermission('transactions')(req, res, next);

router.get('/', requireTransactionsList, async (req, res) => {
  try {
    const { start, end, customer_id, customer_name, status, branch_id, payment_method, transaction_number, source, fulfillment_status, employee_id, credited_id, discounted, limit = 100 } = req.query;
    let sql = `SELECT t.*, c.first_name || ' ' || c.last_name as customer_name, e.first_name || ' ' || e.last_name as employee_name, b.name as branch_name,
      ${CREDITED_SQL} as credited_id, ce.first_name || ' ' || ce.last_name as credited_name,
      ra.agreement_number as rental_agreement_number, q.quote_number as source_quote_number,
      CASE WHEN ra.checkout_transaction_id = t.id THEN 'checkout' WHEN ra.settlement_transaction_id = t.id THEN 'settlement' END as rental_role,
      CASE WHEN ra.settlement_transaction_id = t.id THEN ra.checkout_transaction_id END as rental_checkout_transaction_id,
      wo.wo_number as work_order_number,
      CASE WHEN wo.assessment_transaction_id = t.id THEN 'assessment' WHEN wo.deposit_transaction_id = t.id THEN 'deposit' WHEN wo.final_transaction_id = t.id THEN 'final' END as wo_role,
      (SELECT COUNT(*) FROM returns rt WHERE rt.original_transaction_id = t.id) as return_count,
      (SELECT GROUP_CONCAT(DISTINCT CASE rt.resolution WHEN 'replacement' THEN 'exchange' WHEN 'refund' THEN 'refund:' || COALESCE(rt.refund_method, '') ELSE rt.resolution END) FROM returns rt WHERE rt.original_transaction_id = t.id AND rt.status != 'cancelled') as return_types,
      (SELECT sr.return_number FROM returns sr WHERE sr.id = t.source_return_id) as source_return_number,
      (SELECT sr.total FROM returns sr WHERE sr.id = t.source_return_id) as source_return_total,
      (SELECT ot.transaction_number FROM returns sr JOIN transactions ot ON ot.id = sr.original_transaction_id WHERE sr.id = t.source_return_id) as source_return_original_number,
      (SELECT GROUP_CONCAT(ri.product_name, ', ') FROM return_items ri WHERE ri.return_id = t.source_return_id) as source_return_items,
      rce.first_name || ' ' || rce.last_name as recalled_by_name,
      (SELECT COALESCE(SUM(ti.discount_amount), 0) FROM transaction_items ti WHERE ti.transaction_id = t.id) as line_discount,
      (SELECT COALESCE(MAX(ti.discount_percent), 0) FROM transaction_items ti WHERE ti.transaction_id = t.id AND ti.discount_amount > 0) as max_line_discount_pct,
      (SELECT GROUP_CONCAT(DISTINCT oe.first_name || ' ' || oe.last_name) FROM employees oe WHERE oe.id = t.discount_override_by OR oe.id IN (SELECT ti.discount_override_by FROM transaction_items ti WHERE ti.transaction_id = t.id)) as discount_approved_by
      FROM transactions t LEFT JOIN customers c ON t.customer_id = c.id LEFT JOIN employees e ON t.employee_id = e.id LEFT JOIN branches b ON t.branch_id = b.id
      LEFT JOIN employees ce ON ce.id = ${CREDITED_SQL}
      LEFT JOIN employees rce ON rce.id = t.recalled_by
      LEFT JOIN rental_agreements ra ON ra.checkout_transaction_id = t.id OR ra.settlement_transaction_id = t.id
      LEFT JOIN quotations q ON q.converted_to_tx = t.id
      LEFT JOIN work_orders wo ON wo.assessment_transaction_id = t.id OR wo.deposit_transaction_id = t.id OR wo.final_transaction_id = t.id
      WHERE 1=1`;
    const params = [];
    if (transaction_number) { sql += ' AND t.transaction_number LIKE ?'; params.push(`%${transaction_number}%`); }
    if (start) { sql += ' AND date(t.created_at, ?) >= date(?)'; params.push(storeOffsetModifier(), start); }
    if (end) { sql += ' AND date(t.created_at, ?) <= date(?)'; params.push(storeOffsetModifier(), end); }
    if (customer_id) { sql += ' AND t.customer_id = ?'; params.push(customer_id); }
    if (customer_name) { sql += " AND (c.first_name || ' ' || c.last_name) LIKE ?"; params.push(`%${customer_name}%`); }
    if (status) { sql += ' AND t.status = ?'; params.push(status); }
    if (branch_id) { sql += ' AND t.branch_id = ?'; params.push(branch_id); }
    if (payment_method) { sql += ' AND t.payment_method = ?'; params.push(payment_method); }
    if (fulfillment_status) { sql += ' AND t.fulfillment_status = ?'; params.push(fulfillment_status); }
    if (employee_id) { sql += ' AND t.employee_id = ?'; params.push(Number(employee_id)); }
    if (credited_id) { sql += ` AND ${CREDITED_SQL} = ?`; params.push(Number(credited_id)); }
    // discounted=1: a line or ticket discount (an exchange's return credit
    // also sits in discount_amount, but it isn't a discount — see
    // lib/ticketDiscount.js). discounted=approved: a line discount past the
    // store limit that a manager authorized (discount_override_by on the
    // line, or on the sale for a Ticket Discount).
    if (discounted === 'approved') { sql += ' AND (t.discount_override_by IS NOT NULL OR EXISTS (SELECT 1 FROM transaction_items ti WHERE ti.transaction_id = t.id AND ti.discount_override_by IS NOT NULL))'; }
    else if (discounted) { sql += ` AND ((t.source_return_id IS NULL AND t.discount_amount > 0) OR EXISTS (SELECT 1 FROM transaction_items ti WHERE ti.transaction_id = t.id AND ti.discount_amount > 0))`; }
    if (source === 'online') { sql += " AND t.source IN ('online','woocommerce')"; }
    else if (source) { sql += ' AND t.source = ?'; params.push(source); }
    // A salesperson-flagged employee only ever sees their own sales here,
    // regardless of what filters the client sent — see is_salesperson
    // migration note in database.js. That includes sales credited to them
    // that someone else rang up.
    if (req.employee?.is_salesperson) { sql += ` AND (t.employee_id = ? OR ${CREDITED_SQL} = ?)`; params.push(req.employee.id, req.employee.id); }
    sql += ' ORDER BY t.created_at DESC LIMIT ?';
    params.push(parseInt(limit));
    const { rows } = await db.execute({ sql, args: params });
    // Discount summary for the list: line + ticket discounts, as a % of the
    // goods before any discount (subtotal is after line discounts). One
    // decimal, so cent rounding (20% of $25.98 = $5.20) still reads 20%.
    for (const r of rows) {
      const line = Number(r.line_discount) || 0;
      const ticket = r.source_return_id ? 0 : Number(r.discount_amount) || 0;
      const total = Math.round((line + ticket) * 100) / 100;
      const gross = (Number(r.subtotal) || 0) + line;
      r.ticket_discount = ticket;
      r.total_discount = total;
      // Under 1% keeps two decimals, so a small discount doesn't read 0%.
      const pct = total > 0 && gross > 0 ? total / gross * 100 : 0;
      r.discount_pct = pct > 0 && pct < 1 ? Math.round(pct * 100) / 100 : Math.round(pct * 10) / 10;
      // Goods before any line discount: Subtotal − Discount + Tax = Total.
      r.gross_subtotal = Math.round(gross * 100) / 100;
      // The store's Maximum Discount caps each line and the ticket discount
      // separately, so the Transactions screen flags on these, not the total.
      // A ticket discount is measured against the ticket after line
      // discounts (subtotal), as checkout enforces it.
      const sub = Number(r.subtotal) || 0;
      r.ticket_discount_pct = ticket > 0 && sub > 0 ? Math.round(ticket / sub * 1000) / 10 : 0;
      r.max_line_discount_pct = Math.round((Number(r.max_line_discount_pct) || 0) * 10) / 10;
    }
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Returns list for the Transactions screen's "Returns" view — each opens its
// Exchange (resolution 'replacement') returns whose credit hasn't been spent
// yet — the credit is spent by the one non-voided sale carrying the return as
// source_return_id. Until then it waits in POS Hold Recall for any cashier,
// so a return processed by someone without POS access (or a browser that
// closed before the replacement was rung up) isn't lost. Must stay above
// GET /:id, like /returns below.
// A held ticket carrying the credit hasn't spent it (it's spent when that
// ticket is paid); EXCHANGE_HELD_SQL finds such a hold.
const EXCHANGE_SPENT_SQL = `EXISTS (SELECT 1 FROM transactions st WHERE st.source_return_id = r.id AND st.status NOT IN ('voided', 'hold'))`;
const EXCHANGE_HELD_SQL = `EXISTS (SELECT 1 FROM transactions ht WHERE ht.source_return_id = r.id AND ht.status = 'hold')`;
// The transfers raised for sales (lib/saleTransfers.js): transaction id ->
// [{ id, transfer_number, status, from_branch_name, items }].
async function saleTransfersFor(ids) {
  const out = new Map();
  if (!ids.length) return out;
  const { rows } = await db.execute({
    sql: `SELECT bt.id, bt.transaction_id, bt.transfer_number, bt.status, bt.from_branch_id, fb.name AS from_branch_name, bt.sent_at, bt.dispatched_at, bt.received_at,
            (SELECT json_group_array(json_object('product_id', i.product_id, 'product_name', i.product_name, 'asked', i.quantity_asked, 'sent', i.quantity_requested, 'received', i.quantity_received))
               FROM branch_transfer_items i WHERE i.transfer_id = bt.id) AS items
          FROM branch_transfers bt LEFT JOIN branches fb ON fb.id = bt.from_branch_id
          WHERE bt.transaction_id IN (${ids.map(() => '?').join(',')}) ORDER BY bt.id`,
    args: ids,
  });
  for (const r of rows) {
    const list = out.get(r.transaction_id) || [];
    list.push({ ...r, items: JSON.parse(r.items || '[]') });
    out.set(r.transaction_id, list);
  }
  return out;
}

// Sales waiting on goods from other branches, for the POS Collections list:
// awaiting_transfer and ready (add ?include=collected for the last 30 days
// handed over too), at branch_id if given. Each with the customer's contact
// details, the lines still owed and the transfers.
const canCollections = requireAnyPermission('pos', 'transactions');
router.get('/collections', canCollections, async (req, res) => {
  try {
    const where = ["t.status = 'completed'", req.query.include === 'collected'
      ? "(t.collection_status IN ('awaiting_transfer', 'ready') OR (t.collection_status = 'collected' AND t.collected_at >= datetime('now', '-30 days')))"
      : "t.collection_status IN ('awaiting_transfer', 'ready')"];
    const args = [];
    if (req.query.branch_id) { where.push('t.branch_id = ?'); args.push(Number(req.query.branch_id)); }
    const { rows } = await db.execute({
      sql: `SELECT t.id, t.transaction_number, t.created_at, t.total, t.payment_method, t.branch_id, b.name AS branch_name, t.collection_status, t.ready_at,
              t.contacted_at, t.contact_note, ct.first_name || ' ' || ct.last_name AS contacted_by_name, t.collected_at, cl.first_name || ' ' || cl.last_name AS collected_by_name,
              t.customer_id, c.first_name || ' ' || c.last_name AS customer_name, c.business_name, c.phone AS customer_phone, c.email AS customer_email, c.customer_number,
              sp.first_name || ' ' || sp.last_name AS salesperson_name, ${CREDITED_SQL} AS credited_id, t.employee_id
            FROM transactions t LEFT JOIN customers c ON c.id = t.customer_id LEFT JOIN branches b ON b.id = t.branch_id
            LEFT JOIN employees ct ON ct.id = t.contacted_by LEFT JOIN employees cl ON cl.id = t.collected_by
            LEFT JOIN employees sp ON sp.id = ${CREDITED_SQL}
            WHERE ${where.join(' AND ')}
            ORDER BY CASE t.collection_status WHEN 'ready' THEN 0 WHEN 'awaiting_transfer' THEN 1 ELSE 2 END, t.created_at`,
      args,
    });
    const ids = rows.map(r => r.id);
    const transfers = await saleTransfersFor(ids);
    const { rows: lines } = ids.length ? await db.execute({
      sql: `SELECT id, transaction_id, product_id, product_name, quantity, units_per, transfer_qty, transfer_received_qty, transfer_from_branch_id
            FROM transaction_items WHERE transaction_id IN (${ids.map(() => '?').join(',')}) AND product_id IS NOT NULL AND COALESCE(is_comment, 0) = 0 ORDER BY id`,
      args: ids }) : { rows: [] };
    for (const r of rows) {
      r.transfers = transfers.get(r.id) || [];
      r.lines = lines.filter(l => l.transaction_id === r.id);
      // Lines that won't get everything from the transfers raised (fewer
      // sent than asked, or a request cancelled) — Short — refund the rest.
      const short = new Map(saleTransfers.shortfalls(r.lines, r.transfers).map(x => [x.id, x.short]));
      for (const l of r.lines) l.short = short.get(l.id) || 0;
      r.short = r.lines.some(l => l.short > 0);
      // Handed over so far, still due, and what can go now (each handover recorded once).
      const state = new Map((await saleTransfers.collectionState(db, r.id)).map(x => [x.id, x]));
      for (const l of r.lines) Object.assign(l, (({ sold, issued, due, available_now }) => ({ sold, issued, due, available_now }))(state.get(l.id) || {}));
      r.can_hand_over_now = r.lines.some(l => l.available_now > 0);
    }
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Staff told the customer their goods are in (or tried to): who, when, note.
router.patch('/:id/collection-contacted', canCollections, async (req, res) => {
  try {
    const note = String(req.body?.note || '').trim() || null;
    const r = await db.execute({ sql: "UPDATE transactions SET contacted_at = CURRENT_TIMESTAMP, contacted_by = ?, contact_note = ? WHERE id = ? AND status = 'completed' AND collection_status IN ('awaiting_transfer', 'ready')", args: [req.employee?.id || null, note, req.params.id] });
    if (!Number(r.rowsAffected)) return res.status(400).json({ error: "That sale isn't waiting to be collected" });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// The customer collected: only once everything has arrived.
router.patch('/:id/collected', canCollections, async (req, res) => {
  try {
    const { rows: [t] } = await db.execute({ sql: 'SELECT status, collection_status FROM transactions WHERE id = ?', args: [req.params.id] });
    if (!t || t.status !== 'completed' || !t.collection_status) return res.status(400).json({ error: "That sale isn't waiting to be collected" });
    if (t.collection_status === 'collected') return res.status(400).json({ error: 'Already handed over' });
    if (await saleTransfers.refreshFulfillment(db, req.params.id) !== 'ready') return res.status(400).json({ error: "Not everything has arrived from the other branch yet — it can be handed over once the transfer is received here" });
    // Everything still due, recorded as one handover.
    const state = await saleTransfers.collectionState(db, req.params.id);
    const items = state.filter(l => l.due > 0).map(l => ({ transaction_item_id: l.id, quantity: l.due }));
    if (items.length) {
      const tx = await db.transaction('write');
      let committed = false;
      try {
        await saleTransfers.issueCollection(tx, { transactionId: Number(req.params.id), items, issueKey: req.body?.issue_key || null, employeeId: req.employee?.id || null });
        await tx.commit();
        committed = true;
      } catch (e) { if (!committed) await tx.rollback().catch(() => {}); throw e; }
    } else {
      await db.execute({ sql: "UPDATE transactions SET collection_status = 'collected', collected_at = CURRENT_TIMESTAMP, collected_by = ? WHERE id = ?", args: [req.employee?.id || null, req.params.id] });
    }
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Part of a collect-later sale handed over now — what's here, while the rest
// is still on its way: { items: [{ transaction_item_id, quantity }] } in stock
// units, issue_key from the screen so a double-click records it once.
router.post('/:id/collection-issues', canCollections, async (req, res) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const out = await saleTransfers.issueCollection(tx, { transactionId: Number(req.params.id), items: req.body.items, issueKey: req.body.issue_key || null, note: String(req.body.note || '').trim() || null, employeeId: req.employee?.id || null });
    await tx.commit();
    committed = true;
    res.json(out);
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.get('/pending-exchanges', requirePermission('pos'), async (req, res) => {
  try {
    // An exchange whose replacement ticket is on hold shows as that hold in
    // Hold Recall, not as its own card (include_held=1 lists it anyway).
    const { customer_id, include_held } = req.query;
    let sql = `SELECT r.id, r.return_number, r.created_at, r.total, r.customer_id, r.branch_id, r.notes,
      t.transaction_number as original_transaction_number, t.payment_method as original_payment_method, (COALESCE(t.is_credit, 0) = 1 OR t.payment_method = 'credit') as charged_to_account,
      c.first_name || ' ' || c.last_name as customer_name, e.first_name || ' ' || e.last_name as employee_name, b.name as branch_name,
      (SELECT GROUP_CONCAT(ri.product_name, ', ') FROM return_items ri WHERE ri.return_id = r.id) as item_names
      FROM returns r
      LEFT JOIN transactions t ON r.original_transaction_id = t.id
      LEFT JOIN customers c ON r.customer_id = c.id
      LEFT JOIN employees e ON r.employee_id = e.id
      LEFT JOIN branches b ON r.branch_id = b.id
      WHERE r.resolution = 'replacement' AND r.status != 'cancelled' AND NOT ${EXCHANGE_SPENT_SQL}`;
    const args = [];
    if (!include_held) sql += ` AND NOT ${EXCHANGE_HELD_SQL}`;
    if (customer_id) { sql += ' AND r.customer_id = ?'; args.push(customer_id); }
    sql += ' ORDER BY r.created_at DESC LIMIT 100';
    const { rows } = await db.execute({ sql, args });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Converted exchanges for RetailPOS Books (orders:read), which clears its
// Exchange Credits Outstanding for a refund from this. A credit note comes
// through /accounts/payments-feed, marked converted_exchange.
router.get('/exchange-conversions', requirePermission('transactions'), async (req, res) => {
  try {
    const { rows } = await db.execute({ sql: `SELECT ec.id, ec.return_id, r.return_number, ec.to_resolution, ec.amount, ec.created_at, t.transaction_number as original_transaction_number
      FROM exchange_conversions ec JOIN returns r ON r.id = ec.return_id LEFT JOIN transactions t ON t.id = r.original_transaction_id ORDER BY ec.id`, args: [] });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Credit-note returns refunded instead (credit_note_refunds) for RetailPOS
// Books (orders:read): it books the refund once — Dr A/R / Cr cash if it had
// posted the credit note, else the whole refund under the return's own key.
router.get('/credit-note-refunds', requirePermission('transactions'), async (req, res) => {
  try {
    const { rows } = await db.execute({ sql: `SELECT cr.id, cr.return_id, r.return_number, r.created_at AS return_created_at, r.tax_amount AS return_tax,
        cr.payment_id, cr.payment_number, cr.customer_id, cr.amount, cr.refund_method, cr.created_at, t.transaction_number AS original_transaction_number
      FROM credit_note_refunds cr JOIN returns r ON r.id = cr.return_id LEFT JOIN transactions t ON t.id = r.original_transaction_id ORDER BY cr.id`, args: [] });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// The exchange credit a sale may use from source_return_id, or an error
// message: the return must be an uncancelled exchange whose credit no other
// sale has spent, for the same customer. Checked before the sale and again
// inside its write transaction so two tills can't spend it twice.
async function exchangeCreditError(conn, returnId, customerId) {
  const { rows: [ret] } = await conn.execute({
    sql: `SELECT r.id, r.return_number, r.resolution, r.status, r.customer_id, r.total, ${EXCHANGE_SPENT_SQL} as spent FROM returns r WHERE r.id = ?`,
    args: [returnId],
  });
  if (!ret) return { error: 'That return credit no longer exists' };
  if (ret.resolution !== 'replacement') return { error: `Return ${ret.return_number} wasn't processed as an exchange, so it has no credit to apply` };
  if (ret.status === 'cancelled') return { error: `Return ${ret.return_number} was cancelled` };
  if (ret.spent) return { error: `The credit from return ${ret.return_number} has already been used on another sale` };
  if (ret.customer_id && Number(ret.customer_id) !== Number(customerId)) return { error: `The credit from return ${ret.return_number} belongs to another customer — select that customer on the ticket` };
  return { ret };
}

// return receipt (GET /returns/:id) to reprint or email. Same date/branch/
// customer filters as the sales list, plus the return or original sale
// number; a salesperson only sees returns of sales that are theirs. Must
// stay above GET /:id, which would otherwise take "returns" as an id.
// Rental deposit refunds paid out (or given as store credit) on the store
// days start..end, by when they were recorded — RetailPOS Books takes them off
// its Customer Rental Deposits liability (Dr liability / Cr cash, bank or
// A/R). Each with the checkout ticket that took the deposit, so Books only
// moves deposits it booked to the liability. Not sales (lib/rentalDeposits.js).
router.get('/rental-deposit-refunds', requirePermission('transactions'), async (req, res) => {
  try {
    const s = req.query.start || storeToday();
    const e = req.query.end || s;
    // One row per part of a refund: store credit (kind 'store_credit', by
    // when the credit note was issued) and money (kind 'refund': cash from a
    // till, or a bank transfer paid through a Payables customer refund
    // request — with the Books bank account it came from).
    const { rows } = await db.execute({ sql: `SELECT * FROM (
        SELECT 'store_credit' AS kind, ra.id AS agreement_id, ra.agreement_number, ra.customer_id, ra.branch_id,
          'store_credit' AS method, ra.credit_note_amount AS amount, NULL AS reference, NULL AS drawer_session_id,
          ra.credit_note_issued_at AS recorded_at, NULL AS paid_date, ra.checkout_transaction_id, ra.settlement_transaction_id,
          NULL AS request_number, NULL AS bank_gl_code
        FROM rental_agreements ra
        WHERE ra.credit_note_amount > 0 AND date(ra.credit_note_issued_at, ?) BETWEEN date(?) AND date(?)
        UNION ALL
        SELECT 'refund', ra.id, ra.agreement_number, ra.customer_id, ra.branch_id,
          ra.deposit_return_method, ra.deposit_return_amount, ra.deposit_return_reference, ra.deposit_return_drawer_session_id,
          ra.deposit_return_recorded_at, crr.payment_date, ra.checkout_transaction_id, ra.settlement_transaction_id,
          crr.request_number, ba.gl_code
        FROM rental_agreements ra
        LEFT JOIN customer_refund_requests crr ON crr.rental_agreement_id = ra.id AND crr.status = 'paid'
        LEFT JOIN ap_bank_accounts ba ON ba.id = crr.bank_account_id
        WHERE ra.deposit_return_amount > 0 AND ra.deposit_return_method IN ('cash','bank_transfer','original_card')
          AND date(ra.deposit_return_recorded_at, ?) BETWEEN date(?) AND date(?)
      ) ORDER BY recorded_at, agreement_id`, args: [storeOffsetModifier(), s, e, storeOffsetModifier(), s, e] });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Every rental deposit the store is holding right now, per agreement — for
// Finance to bring into RetailPOS Books' Customer Rental Deposits liability
// at go-live and to reconcile it after: `held` = the whole deposit while the
// rental is out (or returned awaiting payment), else what's still owed back
// after the charges, store credit and money already paid. Credit-account
// rentals hold no deposit money.
router.get('/rental-deposits-held', requirePermission('transactions'), async (req, res) => {
  try {
    const { rows } = await db.execute({ sql: `SELECT ra.id AS agreement_id, ra.agreement_number, ra.status, ra.customer_id, ra.branch_id, b.name AS branch_name,
        TRIM(COALESCE(NULLIF(c.business_name, ''), COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, ''))) AS customer_name, c.customer_number,
        ra.checkout_transaction_id, co.transaction_number AS checkout_transaction_number, co.created_at AS checkout_at,
        ra.deposit_total, ra.settlement_transaction_id, se.total AS settlement_total,
        COALESCE(ra.credit_note_amount, 0) AS store_credit, ra.deposit_return_method, ra.deposit_return_amount
      FROM rental_agreements ra
      JOIN transactions co ON co.id = ra.checkout_transaction_id
      LEFT JOIN transactions se ON se.id = ra.settlement_transaction_id
      LEFT JOIN customers c ON c.id = ra.customer_id
      LEFT JOIN branches b ON b.id = ra.branch_id
      WHERE ra.deposit_total > 0 AND co.payment_method != 'credit' AND ra.status IN ('awaiting_issue', 'active', 'returned')
      ORDER BY ra.id`, args: [] });
    const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
    const out = [];
    for (const a of rows) {
      let held, state;
      if (a.status !== 'returned' || !a.settlement_transaction_id) { held = r2(a.deposit_total); state = a.status === 'returned' ? 'awaiting_payment' : 'out'; }
      else {
        const due = a.settlement_total < 0 ? r2(-a.settlement_total) : 0;
        const money = ['cash', 'bank_transfer', 'original_card'].includes(a.deposit_return_method) ? r2(a.deposit_return_amount) : 0;
        held = a.deposit_return_method === 'store_credit' || a.deposit_return_method === 'account_credit' ? 0 : Math.max(0, r2(due - a.store_credit - money));
        state = 'refund_due';
      }
      if (held > 0) out.push({ ...a, held, state });
    }
    res.json({ as_of: new Date().toISOString(), total: r2(out.reduce((t, a) => t + a.held, 0)), deposits: out });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/returns', requirePermission('transactions'), async (req, res) => {
  try {
    const { start, end, branch_id, customer_name, number, resolution, limit = 200 } = req.query;
    let sql = `SELECT r.id, r.return_number, r.created_at, r.resolution, r.status, r.customer_id, r.subtotal, r.tax_amount, r.total, r.notes,
      t.id as original_transaction_id, t.transaction_number as original_transaction_number,
      c.first_name || ' ' || c.last_name as customer_name, e.first_name || ' ' || e.last_name as employee_name, b.name as branch_name,
      oe.first_name || ' ' || oe.last_name as override_by_name,
      (SELECT COALESCE(SUM(ri.quantity), 0) FROM return_items ri WHERE ri.return_id = r.id) as item_count
      FROM returns r
      LEFT JOIN transactions t ON r.original_transaction_id = t.id
      LEFT JOIN customers c ON r.customer_id = c.id
      LEFT JOIN employees e ON r.employee_id = e.id
      LEFT JOIN employees oe ON r.override_by = oe.id
      LEFT JOIN branches b ON r.branch_id = b.id
      WHERE 1=1`;
    const args = [];
    if (start) { sql += ' AND date(r.created_at, ?) >= date(?)'; args.push(storeOffsetModifier(), start); }
    if (end) { sql += ' AND date(r.created_at, ?) <= date(?)'; args.push(storeOffsetModifier(), end); }
    if (branch_id) { sql += ' AND r.branch_id = ?'; args.push(branch_id); }
    if (resolution) { sql += ' AND r.resolution = ?'; args.push(resolution); }
    if (customer_name) { sql += " AND (c.first_name || ' ' || c.last_name) LIKE ?"; args.push(`%${customer_name}%`); }
    if (number) { sql += ' AND (r.return_number LIKE ? OR t.transaction_number LIKE ?)'; args.push(`%${number}%`, `%${number}%`); }
    if (req.employee?.is_salesperson) { sql += ` AND (t.employee_id = ? OR ${CREDITED_SQL} = ?)`; args.push(req.employee.id, req.employee.id); }
    sql += ' ORDER BY r.created_at DESC LIMIT ?';
    args.push(parseInt(limit) || 200);
    const { rows } = await db.execute({ sql, args });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Customer account payments received (POS Receive Payment) for the
// Transactions screen's "Customer Payments" view — money taken in, so
// write-offs and legacy credit notes (also account_payments rows) are left
// out. applied_to lists the invoices each payment went to (credit sales and
// legacy invoices); unapplied is what's still on account. Same date/branch/
// customer filters as the sales list; a salesperson only sees payments they
// took. Must stay above GET /:id.
router.get('/customer-payments', requirePermission('transactions'), async (req, res) => {
  try {
    const { start, end, branch_id, customer_name, number, payment_method, limit = 200 } = req.query;
    let sql = `SELECT p.id, p.payment_number, p.created_at, p.amount, p.payment_method, p.payment_mode, p.reference, p.notes, p.customer_id,
      ${UNAPPLIED_SQL.replace(/\bap\./g, 'p.')} AS unapplied,
      c.first_name || ' ' || c.last_name as customer_name, c.customer_number,
      e.first_name || ' ' || e.last_name as employee_name, b.name as branch_name,
      (SELECT GROUP_CONCAT(x.num, ', ') FROM (
        SELECT t.transaction_number AS num FROM payment_allocations pa JOIN transactions t ON t.id = pa.transaction_id WHERE pa.payment_id = p.id
        UNION ALL
        SELECT li.invoice_number FROM legacy_invoice_allocations lia JOIN ar_legacy_invoices li ON li.id = lia.legacy_invoice_id WHERE lia.payment_id = p.id
      ) x) AS applied_to
      FROM account_payments p
      LEFT JOIN customers c ON p.customer_id = c.id
      LEFT JOIN employees e ON p.employee_id = e.id
      LEFT JOIN branches b ON p.branch_id = b.id
      WHERE p.payment_method NOT IN ('writeoff', 'credit_note', 'tax_exempt', 'contra')`;
    const args = [];
    if (start) { sql += ' AND date(p.created_at, ?) >= date(?)'; args.push(storeOffsetModifier(), start); }
    if (end) { sql += ' AND date(p.created_at, ?) <= date(?)'; args.push(storeOffsetModifier(), end); }
    if (branch_id) { sql += ' AND p.branch_id = ?'; args.push(branch_id); }
    if (payment_method) { sql += ' AND p.payment_method = ?'; args.push(payment_method); }
    if (customer_name) { sql += " AND ((c.first_name || ' ' || c.last_name) LIKE ? OR c.customer_number LIKE ?)"; args.push(`%${customer_name}%`, `%${customer_name}%`); }
    if (number) { sql += ' AND (p.payment_number LIKE ? OR p.reference LIKE ?)'; args.push(`%${number}%`, `%${number}%`); }
    if (req.employee?.is_salesperson) { sql += ' AND p.employee_id = ?'; args.push(req.employee.id); }
    sql += ' ORDER BY p.created_at DESC LIMIT ?';
    args.push(parseInt(limit) || 200);
    const { rows } = await db.execute({ sql, args });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// One payment's receipt (lib/customerPayments.js paymentReceipt) — from the
// Customer Payments view, or the POS right after Receive Payment.
router.get('/customer-payments/:id', requireAnyPermission('transactions', 'pos_receive_payment'), async (req, res) => {
  try {
    const receipt = await paymentReceipt(req.params.id);
    if (!receipt || (req.employee?.is_salesperson && receipt.employee_id !== req.employee.id)) return res.status(404).json({ error: 'Payment not found' });
    res.json(receipt);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// requireAuth only — used broadly (POS hold-recall, receipt printing,
// returns flow, online orders), not just the Transactions detail view.
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const { rows: [tx] } = await db.execute({ sql: `SELECT t.*, c.first_name || ' ' || c.last_name as customer_name, c.customer_number, c.email as customer_email, c.phone as customer_phone, c.address as customer_address, c.city as customer_city, c.state as customer_state, c.zip as customer_zip, e.first_name || ' ' || e.last_name as employee_name, cbe.first_name || ' ' || cbe.last_name as created_by_name, spe.first_name || ' ' || spe.last_name as salesperson_name, (SELECT doe.first_name || ' ' || doe.last_name FROM employees doe WHERE doe.id = t.discount_override_by) as discount_override_name, ${CREDITED_SQL} as credited_id, ce.first_name || ' ' || ce.last_name as credited_name, b.name as branch_name, b.address as branch_address, b.city as branch_city, b.state as branch_state, b.zip as branch_zip, b.phone as branch_phone, q.id as source_quote_id, q.quote_number as source_quote_number, q.valid_until as source_quote_valid_until, qe.first_name || ' ' || qe.last_name as quote_created_by, r.return_number as source_return_number, r.total as source_return_total, sh.carrier as shipment_carrier, sh.tracking_number as shipment_tracking_number, sh.status as shipment_status, sh.ship_date as shipment_ship_date, sh.estimated_delivery as shipment_estimated_delivery,
      ve.first_name || ' ' || ve.last_name as voided_by_name,
      ra.id as rental_agreement_id, ra.agreement_number as rental_agreement_number, ra.status as rental_status, ra.quotation_id as rental_quotation_id,
      ra.checkout_datetime as rental_checkout_datetime, ra.due_date as rental_due_date, ra.returned_at as rental_returned_at,
      ra.deposit_total as rental_deposit_total, ra.deposit_refunded as rental_deposit_refunded,
      ra.duration_adjustment_total as rental_duration_adjustment_total, ra.damage_fee_total as rental_damage_fee_total,
      ra.customer_po_number as rental_po_number, CASE WHEN ra.delivery_required = 1 THEN ra.delivery_address END as rental_ship_to,
      CASE WHEN ra.checkout_transaction_id = t.id THEN 'checkout' WHEN ra.settlement_transaction_id = t.id THEN 'settlement' END as rental_role,
      wo.id as work_order_id, wo.wo_number as work_order_number, wo.status as work_order_status,
      CASE WHEN wo.assessment_transaction_id = t.id THEN 'assessment' WHEN wo.deposit_transaction_id = t.id THEN 'deposit' WHEN wo.final_transaction_id = t.id THEN 'final' END as wo_role
      FROM transactions t LEFT JOIN customers c ON t.customer_id = c.id LEFT JOIN employees e ON t.employee_id = e.id LEFT JOIN branches b ON t.branch_id = b.id LEFT JOIN quotations q ON q.converted_to_tx = t.id LEFT JOIN employees qe ON q.employee_id = qe.id LEFT JOIN returns r ON t.source_return_id = r.id LEFT JOIN shipments sh ON sh.transaction_id = t.id
      LEFT JOIN employees ve ON t.voided_by = ve.id
      LEFT JOIN employees cbe ON cbe.id = COALESCE(t.created_by, t.employee_id) LEFT JOIN employees spe ON spe.id = t.salesperson_id
      LEFT JOIN employees ce ON ce.id = ${CREDITED_SQL}
      LEFT JOIN rental_agreements ra ON ra.checkout_transaction_id = t.id OR ra.settlement_transaction_id = t.id
      LEFT JOIN work_orders wo ON wo.assessment_transaction_id = t.id OR wo.deposit_transaction_id = t.id OR wo.final_transaction_id = t.id
      WHERE t.id = ?`, args: [req.params.id] });
    if (!tx) return res.status(404).json({ error: 'Transaction not found' });
    const { rows: items } = await db.execute({ sql: `SELECT ti.*, oe.first_name || ' ' || oe.last_name AS discount_override_name, tfb.name AS transfer_from_name FROM transaction_items ti LEFT JOIN employees oe ON oe.id = ti.discount_override_by LEFT JOIN branches tfb ON tfb.id = ti.transfer_from_branch_id WHERE ti.transaction_id = ? ORDER BY ti.id`, args: [req.params.id] });
    tx.items = items;
    const { rows: payments } = await db.execute({ sql: 'SELECT * FROM transaction_payments WHERE transaction_id = ? ORDER BY id', args: [req.params.id] });
    tx.payments = payments;
    // Goods coming from other branches for this sale (lib/saleTransfers.js).
    if (tx.collection_status) tx.sale_transfers = await saleTransfersFor([tx.id]).then(m => m.get(tx.id) || []);
    // A project's held invoice: the deposit the till adds to it.
    if (tx.status === 'hold' && tx.source_quote_id) tx.quote_deposit_lines = await pendingDepositLines(db, tx.source_quote_id);
    const isSpRentalLine = await spRentalLineMatcher(req.params.id);
    for (const item of items) if (isSpRentalLine(item)) item.is_sp_rental = 1;
    // Each line's share of the ticket discount — the return screen takes it
    // off the refund the same way POST /:id/return does.
    for (const item of items) item.discount_share = returnedDiscountShare(tx, item, items, 1);
    // Returns made against this sale, for the detail window's "Returns on
    // this sale" list (each opens its return receipt).
    const { rows: returns } = await db.execute({ sql: 'SELECT id, return_number, created_at, resolution, total FROM returns WHERE original_transaction_id = ? ORDER BY created_at', args: [req.params.id] });
    tx.returns = returns;
    // Pause history is agreement-level, not tied to which transaction (checkout
    // vs settlement) this is — shown on either printed invoice for the same rental.
    if (tx.rental_agreement_id) {
      const { rows: pauses } = await db.execute({ sql: 'SELECT reason, notes, started_at, ended_at FROM rental_agreement_pauses WHERE agreement_id = ? ORDER BY id', args: [tx.rental_agreement_id] });
      tx.rental_pauses = pauses;
    }
    const { rows: spChanges } = await db.execute({ sql: `SELECT sc.*, o.first_name || ' ' || o.last_name AS old_name, n.first_name || ' ' || n.last_name AS new_name, cb.first_name || ' ' || cb.last_name AS changed_by_name
      FROM salesperson_changes sc LEFT JOIN employees o ON o.id = sc.old_salesperson_id LEFT JOIN employees n ON n.id = sc.new_salesperson_id LEFT JOIN employees cb ON cb.id = sc.changed_by
      WHERE sc.transaction_id = ? ORDER BY sc.changed_at, sc.id`, args: [req.params.id] });
    tx.salesperson_changes = spChanges;
    // A layaway deposit/payment/refund: the plan's items for the receipt.
    if ((items[0]?.sku || '').startsWith('LAYAWAY-')) tx.layaway = await layawayForTransaction(tx.id);
    res.json(tx);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Change who one or more past sales are credited to (sales targets) — the
// Transactions "Change Salesperson" action and its bulk version. salesperson_id
// null clears the pick, so the sale goes back to whoever started it, else the
// cashier. Every sale changed is logged in salesperson_changes.
router.patch('/salesperson', requirePermission('sales_manager'), async (req, res) => {
  try {
    const ids = [...new Set((Array.isArray(req.body.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger))];
    if (!ids.length) return res.status(400).json({ error: 'Choose at least one sale' });
    if (ids.length > 500) return res.status(400).json({ error: 'Change at most 500 sales at a time' });
    let newId;
    try { newId = await resolveSalesperson(req.body.salesperson_id); } catch (e) { return res.status(400).json({ error: e.message }); }
    const reason = String(req.body.reason || '').trim().slice(0, 500) || null;
    const { rows } = await db.execute({ sql: `SELECT t.id, t.transaction_number, t.status, t.salesperson_id, ${CREDITED_SQL} AS credited_id, COALESCE(t.created_by, t.employee_id) AS fallback_id FROM transactions t WHERE t.id IN (${ids.map(() => '?').join(',')})`, args: ids });
    if (rows.length !== ids.length) return res.status(404).json({ error: 'Some of those sales were not found — reload and try again' });
    const notSales = rows.filter(r => r.status === 'hold' || r.status === 'voided');
    if (notSales.length) return res.status(400).json({ error: `Only completed sales can be credited — ${notSales.map(r => r.transaction_number).join(', ')} ${notSales.length === 1 ? 'is' : 'are'} held or voided` });
    const stmts = [];
    let changed = 0;
    const moved = [];
    for (const r of rows) {
      const after = newId || r.fallback_id;
      if ((r.salesperson_id ?? null) === newId) continue;
      stmts.push({ sql: 'UPDATE transactions SET salesperson_id = ? WHERE id = ?', args: [newId, r.id] });
      stmts.push({ sql: 'INSERT INTO salesperson_changes (transaction_id, old_salesperson_id, new_salesperson_id, changed_by, reason) VALUES (?,?,?,?,?)', args: [r.id, r.credited_id, after, req.employee?.id || null, reason] });
      if (Number(after) !== Number(r.credited_id)) moved.push({ ...r, after });
      changed++;
    }
    if (stmts.length) await db.batch(stmts, 'write');
    const commission = await moveSaleCommissions(moved);
    res.json({ success: true, changed, unchanged: rows.length - changed, ...commission });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/', requirePermission('pos'), async (req, res) => {
  try {
    const { customer_id, employee_id, created_by, drawer_session_id, items, discount_amount, promotion_code, promotion_name, payment_method, amount_tendered, notes, source_return_id, store_credit_applied, cash_back_applied, quote_id, tax_exempt, tax_exemption_number, approval_code, tenders, hold_id, gift_me } = req.body;
    let { branch_id } = req.body;
    if (!items || items.length === 0) return res.status(400).json({ error: 'No items in transaction' });
    // A POS Q item (not in inventory) can't be sold at the till — it has to
    // wait on Purchasing, so the ticket goes to a quotation instead (Create
    // Quote); accepting the quote raises the Purchase Request.
    if (items.some(i => i.is_q_item && !i.product_id)) {
      return res.status(400).json({ error: 'This ticket has a Q item (not in inventory) — it can\'t be paid for at the till. Use Create Quote; the item is ordered once the customer accepts the quote.' });
    }
    let salespersonId;

    // API-key (online) orders with no branch: the website's Online Retail Store
    // (else the Ecommerce Sync branch) — lib/websiteBranch.js.
    if (!branch_id && req.apiKey) {
      branch_id = (await require('../lib/websiteBranch').onlineRetailBranchId(db)) || branch_id;
    }
    // A till can still remember a drawer that was closed elsewhere (Cash
    // Drawers screen, another device): book the sale to the cashier's one open
    // drawer instead, so cash never lands on a drawer that's been counted.
    let saleDrawerId = drawer_session_id || null;
    if (saleDrawerId && !req.apiKey) {
      const { rows: [open] } = await db.execute({ sql: "SELECT id FROM drawer_sessions WHERE id = ? AND status = 'open'", args: [saleDrawerId] });
      if (!open && req.employee) {
        const { rows: mine } = await db.execute({ sql: "SELECT id FROM drawer_sessions WHERE employee_id = ? AND status = 'open'", args: [req.employee.id] });
        if (mine.length === 1) saleDrawerId = mine[0].id;
      }
    }
    // Online orders may be filled from a warehouse (woo_sync_branch_id); till sales never are.
    if (!req.apiKey) { const whErr = await warehouseSaleError(db, branch_id); if (whErr) return res.status(400).json({ error: whErr }); }
    { const homeErr = await homeBranchError(db, req, branch_id); if (homeErr) return res.status(400).json({ error: homeErr, code: 'home_branch' }); }

    const transaction_number = await nextNumber(db, 'transactions', 'transaction_number', 'TXN-', 6);

    // Ticket creator for the receipt: whoever started a recalled hold (sent by
    // the POS), else the quote's original salesperson, else the cashier.
    let createdBy = created_by || null;
    // Customer P.O. # for the invoice — the cashier's, else the quote's.
    let poNumber = String(req.body.po_number || '').trim() || null;
    if ((!createdBy || !poNumber) && quote_id) {
      const { rows: [q] } = await db.execute({ sql: 'SELECT employee_id, original_employee_id, po_number FROM quotations WHERE id = ?', args: [quote_id] });
      if (!createdBy) createdBy = q?.original_employee_id || q?.employee_id || null;
      if (!poNumber) poNumber = q?.po_number || null;
    }
    // A Delivery line needs a ship-to — the ticket's, else the quote's.
    let shipTo;
    try {
      const raw = req.body.ship_to || (quote_id ? (await db.execute({ sql: 'SELECT ship_to FROM quotations WHERE id = ?', args: [quote_id] })).rows[0]?.ship_to : null);
      shipTo = shipToFor(items, raw, { required: !req.apiKey });
    } catch(e) { return res.status(400).json({ error: e.message, code: e.code }); }
    createdBy = createdBy || employee_id || 1;
    try { salespersonId = await ticketSalesperson(createdBy, req.body.salesperson_id, customer_id); } catch (e) { return res.status(400).json({ error: e.message }); }

    // Store-wide cap for a manual per-line discount (see the POS "Discount"
    // action on a cart line) — the same Maximum Discount (max_discount_pct)
    // setting that caps the whole-ticket discount; 0/unset means no limit.
    const { rows: [maxDiscSetting] } = await db.execute({ sql: "SELECT value FROM settings WHERE key = 'max_discount_pct'", args: [] });
    const maxLineDiscountPercent = parseFloat(maxDiscSetting?.value) || 0;

    const isTaxExempt = tax_exempt ? 1 : 0;
    const { rows: [taxRateSetting] } = await db.execute({ sql: "SELECT value FROM settings WHERE key = 'tax_rate'", args: [] });
    const storeTaxRate = parseFloat(taxRateSetting?.value) || 0;
    // Retail vs rental: a rental quote becomes a rental agreement (Convert on
    // the quote), never a POS sale. A Special Project's rental lines are paid
    // for here, but they stay rentals — charged at the quoted rental price and
    // never taken off stock (the rental agreement holds the unit; rentals
    // don't change stock_qty). Matched to the quote's rental lines by product,
    // in order.
    const spRentalPool = new Map();
    // Quoted prices: a catalog line rung up from a quote is charged the
    // quoted unit price while the quote is still valid (valid_until on or
    // after today on the store clock; none = no expiry), for up to the quoted
    // quantity of that product in that unit — past expiry, or beyond the
    // quoted quantity, it's today's catalog price. A quote already turned
    // into a completed sale isn't honoured again.
    const quotedPool = [];
    // A blocked credit customer's quote goes on account only once accounting
    // releases it (POST /quotations/:id/credit-release); other tenders are fine.
    const creditReleasedQuote = !!(quote_id && customer_id) && await quoteCreditReleased(db, quote_id, customer_id);
    if (quote_id) {
      const { rows: [srcQuote] } = await db.execute({
        sql: `SELECT q.quote_type, q.quote_number, q.valid_until, q.status, ct.status AS converted_tx_status
              FROM quotations q LEFT JOIN transactions ct ON ct.id = q.converted_to_tx WHERE q.id = ?`,
        args: [quote_id],
      });
      if (srcQuote?.quote_type === 'rental') {
        return res.status(400).json({ error: `${srcQuote.quote_number} is a rental quote — convert it to a rental agreement from Quotations (Convert), not at the POS` });
      }
      if (srcQuote?.quote_type === 'special_project' && ['draft', 'pending_approval'].includes(srcQuote.status)) {
        return res.status(400).json({ error: `${srcQuote.quote_number} hasn't been approved yet, so it can't be sold` });
      }
      await refreshStoreTz();
      const usable = srcQuote && !['declined', 'cancelled'].includes(srcQuote.status)
        && !(srcQuote.status === 'converted' && srcQuote.converted_tx_status && srcQuote.converted_tx_status !== 'hold');
      const unexpired = usable && (!srcQuote.valid_until || String(srcQuote.valid_until).slice(0, 10) >= storeToday());
      if (unexpired) {
        const { rows: quotedLines } = await db.execute({ sql: 'SELECT product_id, uom_id, quantity, unit_price FROM quotation_items WHERE quote_id = ? AND product_id IS NOT NULL AND COALESCE(is_rental_line, 0) = 0 AND serial_number IS NULL ORDER BY id', args: [quote_id] });
        for (const l of quotedLines) quotedPool.push({ product_id: l.product_id, uom_id: l.uom_id ?? null, remaining: Number(l.quantity) || 0, unit_price: parseFloat(l.unit_price) || 0 });
      }
      const { rows: rentalLines } = await db.execute({ sql: 'SELECT product_id, unit_price FROM quotation_items WHERE quote_id = ? AND is_rental_line = 1 ORDER BY id', args: [quote_id] });
      for (const l of rentalLines) {
        if (!spRentalPool.has(l.product_id)) spRentalPool.set(l.product_id, []);
        spRentalPool.get(l.product_id).push(l);
      }
    }
    // Made out in another currency (lib/docCurrency.js): a quote's own currency
    // and locked rate while it's valid, else today's rate. The till says which
    // rate it showed the customer — one changed since then is refused.
    let fx = null;
    if (!req.apiKey) {
      try {
        const { rows: [q] } = quote_id ? await db.execute({ sql: 'SELECT currency, exchange_rate, valid_until FROM quotations WHERE id = ?', args: [quote_id] }) : { rows: [] };
        fx = q ? await docCurrency.quoteFx(db, q) : await docCurrency.currentFx(db, req.body.currency);
      } catch(e) { return res.status(400).json({ error: e.message }); }
      const shown = Number(req.body.exchange_rate) || null;
      if (shown && (!fx || Math.abs(shown - fx.exchange_rate) > 1e-6)) {
        return res.status(400).json({ code: 'exchange_rate_changed', error: 'The exchange rate has changed since this ticket was opened. Reload the POS, then check the new total with the customer' });
      }
    }
    const cents = n => docCurrency.amount(n, fx);
    let subtotal = 0, tax_amount = 0;
    const processedItems = [];
    for (const item of items) {
      // Custom/temp line item — no catalog product backs it (e.g. a Special
      // Project's free-typed labour/equipment line, carried through from a
      // converted quotation's is_temp_item row — see processQuoteItems() in
      // routes/quotations.js, which trusts a temp item's price the same
      // way). No stock to deduct and no discount-eligibility to check;
      // price/tax are exactly what was already negotiated/approved, so
      // they're trusted from the client instead of re-derived from a
      // product row that doesn't exist.
      // "C" (comment) line — free text that prints on the receipt/invoice,
      // nothing else: no price, tax, stock or discount share.
      if (!item.product_id && item.is_comment) {
        const text = String(item.product_name || '').trim();
        if (!text) continue;
        processedItems.push({ product: null, variation: null, customName: text, isComment: 1, quantity: 1, unit_price: 0, lineTotal: 0, lineTax: 0, taxRate: 0, discount: 0, discountPercent: 0, discountOverrideBy: null });
        continue;
      }
      // Delivery line (POS Delivery button, or a quote's delivery line):
      // description + pre-tax price, always taxed at the store rate.
      if (!item.product_id && item.is_delivery) {
        const product_name = String(item.product_name || '').trim() || 'Delivery';
        const unit_price = parseFloat(item.unit_price);
        if (!(unit_price >= 0)) throw new Error(`Enter a price for the delivery line "${product_name}"`);
        const lineTotal = cents(unit_price);
        const lineTax = isTaxExempt ? 0 : cents(lineTotal * storeTaxRate / 100);
        subtotal += lineTotal;
        tax_amount += lineTax;
        processedItems.push({ product: null, variation: null, customName: product_name, isDelivery: 1, quantity: 1, unit_price: lineTotal, lineTotal, lineTax, taxRate: storeTaxRate, discount: 0, discountPercent: 0, discountOverrideBy: null });
        continue;
      }
      if (!item.product_id) {
        const product_name = (item.product_name || '').trim();
        if (!product_name) throw new Error('A custom line item needs a name');
        const quantity = parseInt(item.quantity) || 1;
        const unit_price = docCurrency.unitPrice(parseFloat(item.unit_price) || 0, fx);
        const grossLineTotal = cents(unit_price * quantity);
        const lineTax = isTaxExempt ? 0 : cents(grossLineTotal * (parseFloat(item.tax_rate) || 0) / 100);
        subtotal += grossLineTotal;
        tax_amount += lineTax;
        processedItems.push({ product: null, variation: null, customName: product_name, quantity, unit_price, lineTotal: grossLineTotal, lineTax, taxRate: parseFloat(item.tax_rate) || 0, discount: 0, discountPercent: 0, discountOverrideBy: null });
        continue;
      }
      const { rows: [product] } = await db.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [item.product_id] });
      if (!product) throw new Error(`Product ${item.product_id} not found`);
      const spRentalLine = product.is_rental ? (spRentalPool.get(product.id) || []).shift() : null;
      if (product.is_rental && !product.rental_allow_sale && !spRentalLine) {
        throw new Error(`${product.name} is a rental item and isn't for sale — rent it from the Rentals screen`);
      }
      // SN line: always its own qty-1 row carrying the serial, no stock.
      // Blank serial → dropped, not refused (serials are optional).
      if (isSerialNumberProduct(product)) {
        const serialNumber = serialNumberOf(item);
        if (!serialNumber) continue;
        const clash = await serialClashError(db, serialNumber);
        if (clash) throw new Error(clash);
        const unit_price = fx ? cents(product.price) : product.price || 0;
        const lineTax = isTaxExempt ? 0 : cents(unit_price * product.tax_rate / 100);
        subtotal += unit_price;
        tax_amount += lineTax;
        processedItems.push({ product, variation: null, serialNumber, quantity: 1, unit_price, lineTotal: unit_price, lineTax, taxRate: product.tax_rate || 0, discount: 0, discountPercent: 0, discountOverrideBy: null, promoLine: item.promo_line });
        continue;
      }
      // Unit of measure (lib/units.js): the unit's price, and quantity × its
      // size in stock units off stock. Never on a variation.
      const unit = await resolveUnit(db, product, item.variation_id ? null : (item.uom_id ?? item.sell_unit));
      let variation = null, unit_price = spRentalLine ? (parseFloat(spRentalLine.unit_price) || 0) : unit.price;
      const lineQty = parseQty(item.quantity, unit.allow_decimal);
      if (Number.isNaN(lineQty)) throw new Error(unit.allow_decimal ? `Enter a quantity above 0 for ${product.name}` : `${product.name} is sold in whole ${unit.sell_unit || 'unit'}s — the quantity can't be ${item.quantity}`);
      item.quantity = lineQty;
      if (!spRentalLine && !item.variation_id && quotedPool.length) {
        const q = quotedPool.find(e => e.product_id === product.id && e.uom_id === (unit.uom_id ?? null) && e.remaining + 1e-9 >= lineQty);
        if (q) { unit_price = q.unit_price; q.remaining -= lineQty; }
      }
      if (item.variation_id) {
        const { rows: [v] } = await db.execute({ sql: 'SELECT * FROM product_variations WHERE id = ? AND product_id = ?', args: [item.variation_id, item.product_id] });
        if (!v) throw new Error(`Variation ${item.variation_id} not found`);
        variation = v;
        unit_price = v.price != null ? v.price : parseFloat((product.price + (v.price_modifier || 0)).toFixed(2));
      }
      unit_price = docCurrency.unitPrice(unit_price, fx);
      const grossLineTotal = cents(unit_price * item.quantity);

      // Manual per-line discount — re-validated here (not just trusted from
      // the POS UI's own check) so a bypassed client can't apply one to an
      // ineligible item or skip the manager override past the store limit.
      // A "$" discount (discount_fixed, off the whole line) goes through the
      // same checks as its equivalent percentage.
      const discountFixed = Math.min(grossLineTotal, Math.max(0, parseFloat(item.discount_fixed) || 0)) || null;
      const discountPercent = discountFixed ? (grossLineTotal > 0 ? parseFloat((discountFixed / grossLineTotal * 100).toFixed(4)) : 0) : parseFloat(item.discount_percent) || 0;
      let discountAmount = 0, discountOverrideBy = null;
      if (discountPercent > 0) {
        if (discountPercent > 100) throw new Error(`Invalid discount percentage for ${product.name}`);
        const eligibility = await checkDiscountEligibility(product);
        if (!eligibility.eligible) {
          throw new Error(eligibility.reason === 'brand_excluded'
            ? `${product.name} (${product.brand}) is on the discount-exclusion list and can't be manually discounted`
            : `${product.name} is already on a promotion and can't also get a manual discount`);
        }
        if (maxLineDiscountPercent > 0 && discountPercent > maxLineDiscountPercent) {
          if (!item.discount_override_employee_id) {
            throw new Error(`A ${discountFixed ? `$${discountFixed.toFixed(2)} (${discountPercent.toFixed(2)}%)` : `${discountPercent}%`} discount on ${product.name} exceeds the store limit of ${maxLineDiscountPercent}% — manager override required`);
          }
          const { rows: [overrider] } = await db.execute({ sql: 'SELECT sg.permissions FROM employees e LEFT JOIN security_groups sg ON e.security_group_id = sg.id WHERE e.id = ? AND e.active = 1', args: [item.discount_override_employee_id] });
          let authorized = false;
          authorized = canOverrideDiscount(overrider);
          if (!authorized) throw new Error(`The employee authorizing the discount override on ${product.name} doesn't have override privileges`);
          { const selfErr = selfOverrideError(item.discount_override_employee_id, [req.employee?.id, employee_id, createdBy]); if (selfErr) throw new Error(`${product.name}: ${selfErr}`); }
          discountOverrideBy = item.discount_override_employee_id;
        }
        discountAmount = docCurrency.discountAmount(discountFixed || grossLineTotal * discountPercent / 100, fx);
      }

      const lineTotal = cents(grossLineTotal - discountAmount);
      const lineTax = isTaxExempt ? 0 : cents(lineTotal * product.tax_rate / 100);
      subtotal += lineTotal;
      tax_amount += lineTax;
      // Part of the line coming from another branch (lib/saleTransfers.js).
      let transfer = null;
      if (item.transfer_from_branch_id) {
        if (!req.apiKey && !can(req.employee?.permissions, 'pos_request_transfer')) return res.status(403).json({ error: 'Missing permission: pos_request_transfer (get items from another branch)' });
        transfer = await saleTransfers.transferLine(db, { item, product, variation, unit, stockUnits: stockUnits(item.quantity, unit?.units_per || 1), branchId: branch_id, spRental: !!spRentalLine });
      }
      processedItems.push({ product, variation, unit, quantity: item.quantity, unit_price, lineTotal, lineTax, taxRate: product.tax_rate || 0, discount: discountAmount, discountPercent, discountOverrideBy, discountFixed: discountPercent > 0 ? discountFixed : null, spRental: !!spRentalLine, transfer, promoLine: item.promo_line });
    }

    if (!processedItems.some(p => !p.isComment)) return res.status(400).json({ error: 'No items in transaction' });
    subtotal = parseFloat(subtotal.toFixed(2));
    // The ticket discount comes off before tax (lib/ticketDiscount.js) —
    // each line is re-taxed on its net less its share. A return credit on an
    // exchange is money already paid, tax included, so it stays after tax.
    const discountPreTax = source_return_id ? 0 : 1;
    let disc = parseFloat(discount_amount || 0);
    // A staff account's sale (lib/staffPurchases.js) gets the staff discount
    // as its ticket discount, worked out here — not the till's figure.
    const staff = !req.apiKey && customer_id ? await staffAccountFor(db, customer_id) : null;
    const staffDiscount = staff && !source_return_id;
    if (staffDiscount) {
      // Only from the minimum ticket (subtotal before tax); below it, full price.
      const { discount_pct, discount_min } = await staffSettings(db);
      disc = subtotal + 0.005 >= discount_min ? parseFloat((subtotal * discount_pct / 100).toFixed(2)) : 0;
    }
    const salePromoCode = staffDiscount ? null : (promotion_code || null);
    const salePromoName = staffDiscount ? (disc > 0 ? 'Staff Discount' : null) : (promotion_name || null);
    if (discountPreTax) {
      if (fx) disc = docCurrency.discountAmount(disc, fx);
      // A promotion's discount is spread over the lines it covers only
      // (items[].promo_line from the till) — not a staff discount.
      const split = allocateTicketDiscount(processedItems.map(p => p.lineTotal), disc, promoLineFlags(processedItems.map(p => ({ promo_line: p.promoLine })), { staff: staffDiscount }));
      disc = split.discount;
      tax_amount = 0;
      processedItems.forEach((p, i) => {
        p.ticketDiscount = split.shares[i];
        p.lineTax = isTaxExempt ? 0 : cents((p.lineTotal - p.ticketDiscount) * p.taxRate / 100);
        tax_amount += p.lineTax;
      });
    }
    tax_amount = parseFloat(tax_amount.toFixed(2));
    // An exchange's return credit rides in as the (after-tax) discount —
    // only from a pending exchange return, and never more than it's worth.
    if (source_return_id) {
      const { error, ret } = await exchangeCreditError(db, source_return_id, customer_id);
      if (error) return res.status(400).json({ error });
      disc = Math.min(disc, parseFloat(ret.total));
    }
    // A manual Ticket Discount past the store's Maximum Discount needs a
    // manager override, like a line discount (pos_discount_override). It's
    // measured against the ticket after line discounts. Not a discount set up
    // elsewhere: a promotion / discount card (promotion_name), a quote's
    // Discount (quote_id), an exchange's return credit, or an online order's
    // coupon (API key — there's no cashier or manager at the till).
    let ticketDiscountOverrideBy = null;
    if (disc > 0 && maxLineDiscountPercent > 0 && !source_return_id && !salePromoName && !quote_id && !req.apiKey) {
      const ticketPct = subtotal > 0 ? disc / subtotal * 100 : 100;
      if (disc > subtotal * maxLineDiscountPercent / 100 + (fx ? 0.02 : 0.005)) {
        const overrideId = Number(req.body.discount_override_employee_id) || null;
        if (!overrideId) return res.status(400).json({ code: 'ticket_discount_override_required', error: `A ${ticketPct.toFixed(2).replace(/\.?0+$/, '')}% ticket discount (${disc.toFixed(2)}) exceeds the store limit of ${maxLineDiscountPercent}% — manager override required` });
        const { rows: [overrider] } = await db.execute({ sql: 'SELECT sg.permissions FROM employees e LEFT JOIN security_groups sg ON e.security_group_id = sg.id WHERE e.id = ? AND e.active = 1', args: [overrideId] });
        let authorized = false;
        authorized = canOverrideDiscount(overrider);
        if (!authorized) return res.status(400).json({ code: 'ticket_discount_override_required', error: "The employee authorizing the ticket discount override doesn't have override privileges" });
        { const selfErr = selfOverrideError(overrideId, [req.employee?.id, employee_id, createdBy]); if (selfErr) return res.status(400).json({ code: 'self_discount_override', error: selfErr }); }
        ticketDiscountOverrideBy = overrideId;
      }
    }
    // Minimum purchase for a manual discount (Settings → Discounts,
    // discount_min_purchase; 0 = any): a line or Ticket Discount only on a
    // ticket worth at least that before discounts and tax. Not a promotion /
    // discount card / staff discount (promotion_name), a quote's prices, an
    // exchange's return credit, or an online order.
    if (!req.apiKey && !quote_id && !source_return_id) {
      const minPurchase = parseFloat((await db.execute({ sql: "SELECT value FROM settings WHERE key = 'discount_min_purchase'", args: [] })).rows[0]?.value) || 0;
      const lineDiscounts = processedItems.reduce((s, p) => s + (Number(p.discount) || 0), 0);
      const manualTicket = disc > 0 && !salePromoName;
      const gross = subtotal + lineDiscounts;
      if (minPurchase > 0 && (lineDiscounts > 0.005 || manualTicket) && gross + 0.005 < minPurchase) {
        return res.status(400).json({ code: 'discount_min_purchase', error: `A discount needs a purchase of at least ${minPurchase.toFixed(2)} before tax — this ticket is ${gross.toFixed(2)}. Remove the discount or add to the ticket.` });
      }
    }
    const storeCredit = parseFloat(store_credit_applied || 0);
    // Store credit can't be more than the customer's credit balance (old
    // credit notes, return credit notes) — the POS caps it, this enforces it.
    if (storeCredit > 0) {
      if (!customer_id) return res.status(400).json({ error: 'Store credit needs a customer on the ticket' });
      const { rows: [sc] } = await db.execute({ sql: 'SELECT account_balance FROM customers WHERE id = ?', args: [customer_id] });
      const availableCredit = Math.max(0, -(Number(sc?.account_balance) || 0));
      if (storeCredit > availableCredit + 0.005) return res.status(400).json({ error: `Only ${availableCredit.toFixed(2)} of credit is available on this customer's account` });
    }

    // Server-side clamp against the customer's actual eligibility right now
    // — see computeAvailableCashBack() above.
    let cashBack = parseFloat(cash_back_applied || 0);
    let cashBackCard = null;
    if (cashBack > 0 && customer_id) {
      const { rows: [row] } = await db.execute({
        sql: `SELECT c.loyalty_points, c.cash_back_last_redeemed_at, cbct.points_threshold, cbct.reward_amount, cbct.min_redeem_amount, cbct.min_redeem_days, cbct.active
              FROM customers c LEFT JOIN cash_back_card_types cbct ON c.cash_back_card_type_id = cbct.id WHERE c.id = ?`,
        args: [customer_id],
      });
      cashBackCard = row;
      cashBack = Math.min(cashBack, computeAvailableCashBack(row));
    } else {
      cashBack = 0;
    }

    // A Special Project's rental items: a cash customer's refundable deposit is
    // taken with the invoice (lib/projectDeposits.js). It isn't part of the
    // sale — no discount, store credit, cash back, points or commission on it.
    const projectDeposits = quote_id ? await depositsForSale(db, quote_id, { fx, exempt: !!isTaxExempt }) : { total: 0, agreements: new Map() };
    const rentalDeposit = projectDeposits.total;
    const saleTotal = parseFloat((subtotal - disc + tax_amount - storeCredit - cashBack).toFixed(2));
    if (rentalDeposit > 0) {
      if (saleTotal < -0.01) return res.status(400).json({ error: "Store credit and cash back can't pay the refundable deposit — reduce what's applied to the ticket" });
      const methods = tenders && tenders.length ? tenders.map(l => l.method) : [payment_method];
      if (methods.some(m => m === 'gift_card' || m === GIFT_ME_METHOD)) return res.status(400).json({ code: 'deposit_no_gift_card', error: "This ticket includes a refundable rental deposit, so it can't be paid with a gift card or Gift Me" });
    }
    const total = parseFloat((saleTotal + rentalDeposit).toFixed(2));

    // Split tender: an optional array of {method, amount, approval_code} legs
    // that together cover the total, instead of a single payment_method.
    // Charge Account is deliberately not allowed as a leg — it has its own
    // AR side effects (account_balance, credit checks) that assume the whole
    // transaction total, not a partial amount.
    let tenderLegs = null;
    if (tenders && tenders.length) {
      if (tenders.some(leg => leg.method === 'credit')) return res.status(400).json({ error: 'Charge Account cannot be combined with other payment methods in a split payment' });
      const legSum = parseFloat(tenders.reduce((sum, leg) => sum + parseFloat(leg.amount || 0), 0).toFixed(2));
      if (Math.abs(legSum - total) > 0.01) return res.status(400).json({ error: `Split tender amounts (${legSum.toFixed(2)}) don't match the total (${total.toFixed(2)})` });
      tenderLegs = tenders.map(leg => ({ payment_method: leg.method, amount: parseFloat(leg.amount || 0), approval_code: leg.approval_code || null, card_number: leg.card_number || null, reference: leg.reference || null }));
    }

    const method = tenderLegs ? (tenderLegs.length > 1 ? 'split' : tenderLegs[0].payment_method) : (payment_method || 'cash');

    // Gift Me (lib/giftMe.js): the card number goes with each Gift Me
    // amount; the receipt keeps only its last 4. Never gives change.
    const giftMe = giftMeLegs({ legs: tenderLegs, method, total, single: gift_me || { card_number: approval_code } });
    if (giftMe.error) return res.status(400).json({ error: giftMe.error });
    if (!tenderLegs && method === GIFT_ME_METHOD && parseFloat(amount_tendered || total) - total > 0.005) return res.status(400).json({ error: "Gift Me doesn't give change — take the rest with another tender (Split Tender)" });
    for (const g of giftMe.legs) {
      if (tenderLegs) tenderLegs[g.index].approval_code = maskCard(g.card_number);
    }
    const isCredit = method === 'credit';

    if (isCredit && customer_id) {
      const { rows: [cust] } = await db.execute({ sql: 'SELECT customer_type, account_blocked, block_override, block_override_reason, credit_limit, account_balance FROM customers WHERE id = ?', args: [customer_id] });
      if (!cust) return res.status(400).json({ error: 'Customer not found' });
      if (cust.customer_type !== 'credit') return res.status(400).json({ error: 'Customer does not have a credit account' });
      if (cust.account_blocked && !creditReleasedQuote) return res.status(400).json({ error: blockedMessage(cust), code: 'credit_blocked' });
      const limitError = creditReleasedQuote ? null : creditLimitError(cust, total);
      if (limitError) return res.status(400).json({ error: limitError });
    }

    // A discounted sale can't be paid by credit card, alone or as a split leg
    // (owner's rule, 2026-12-05). Every discount counts — line discounts and
    // the ticket discount (cashier, promotion, discount card / customer
    // category, staff, a quote's) — but not an exchange's return credit, which
    // is money already paid. Website orders (API key) are paid online.
    if (!req.apiKey) {
      const discounted = processedItems.some(p => p.discount > 0) || (!source_return_id && disc > 0.004);
      const methods = tenderLegs ? tenderLegs.map(l => l.payment_method) : [method];
      if (discounted && methods.includes('credit_card')) {
        return res.status(400).json({ code: 'discount_no_credit_card', error: "A discounted sale can't be paid by credit card. Take another payment method, or remove the discount." });
      }
    }

    // Staff purchases: cash only, never rung up by the employee themselves,
    // staff discount only, and within their limit for the period.
    if (staff) {
      const err = await staffSaleError(db, {
        staff, customerId: customer_id, cashierId: req.employee?.id,
        methods: tenderLegs ? tenderLegs.map(l => l.payment_method) : [method],
        lineDiscount: processedItems.some(p => p.discount > 0),
        // Limits are before tax: the goods after the staff discount.
        value: subtotal - (source_return_id ? 0 : disc),
      });
      if (err) return res.status(400).json(err);
    }

    const tendered = tenderLegs ? total : method === GIFT_ME_METHOD ? total : parseFloat(amount_tendered || (isCredit ? 0 : total));
    const change = tenderLegs ? 0 : (isCredit ? 0 : parseFloat((tendered - total).toFixed(2)));
    const finalApprovalCode = tenderLegs ? (tenderLegs.length === 1 ? tenderLegs[0].approval_code : null) : method === GIFT_ME_METHOD ? maskCard(giftMe.legs[0].card_number) : (approval_code || null);

    const tx = await db.transaction('write');
    let committed = false;
    try {
      if (source_return_id) {
        const { error } = await exchangeCreditError(tx, source_return_id, customer_id);
        if (error) throw new Error(error);
      }
      // A recalled held ticket is removed with the sale, in the same
      // transaction — kept until now so a failed sale doesn't lose it. Gone
      // already means it was sold (or cancelled) at another till.
      if (hold_id && !(await deleteHold(tx, hold_id))) {
        throw Object.assign(new Error('This held ticket is no longer on hold — it may already have been completed at another till. Check Transactions before taking payment again.'), { status: 409, holdGone: true });
      }
      const txSource = req.apiKey ? 'online' : 'pos';
      const txResult = await tx.execute({ sql: `INSERT INTO transactions (transaction_number,customer_id,employee_id,created_by,salesperson_id,branch_id,drawer_session_id,subtotal,tax_amount,discount_amount,promotion_code,promotion_name,total,payment_method,amount_tendered,change_amount,is_credit,notes,source_return_id,store_credit_applied,cash_back_applied,tax_exempt,tax_exemption_number,approval_code,source,discount_pre_tax,po_number,discount_override_by,currency,exchange_rate,ship_to,rental_deposit) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, args: [transaction_number, customer_id || null, employee_id || 1, createdBy, salespersonId, branch_id || null, saleDrawerId, parseFloat((subtotal + rentalDeposit).toFixed(2)), tax_amount, disc, salePromoCode, salePromoName, total, method, tendered, change > 0 ? change : 0, isCredit ? 1 : 0, notes || null, source_return_id || null, storeCredit > 0 ? storeCredit : 0, cashBack > 0 ? cashBack : 0, isTaxExempt, tax_exemption_number || null, finalApprovalCode, txSource, discountPreTax, poNumber, ticketDiscountOverrideBy, fx ? fx.currency : null, fx ? fx.exchange_rate : null, shipTo, rentalDeposit] });
      const txId = Number(txResult.lastInsertRowid);

      const paymentLegs = tenderLegs || [{ payment_method: method, amount: total, approval_code: finalApprovalCode }];
      const paymentIds = [];
      for (const leg of paymentLegs) {
        const r = await tx.execute({ sql: 'INSERT INTO transaction_payments (transaction_id, payment_method, amount, approval_code) VALUES (?,?,?,?)', args: [txId, leg.payment_method, leg.amount, leg.approval_code || null] });
        paymentIds.push(Number(r.lastInsertRowid));
      }
      if (giftMe.legs.length) await recordGiftMeTenders(tx, { transactionId: txId, paymentIds, legs: giftMe.legs, branchId: branch_id, employeeId: employee_id || req.employee?.id, drawerSessionId: saleDrawerId });

      const saleTransferLines = [];
      for (const { product, variation, unit, customName, isComment, isDelivery, spRental, serialNumber, quantity: lineQty, unit_price, lineTotal, lineTax, ticketDiscount, discount, discountPercent, discountOverrideBy, discountFixed, transfer } of processedItems) {
        const itemName = customName || (serialNumber ? serialNumberLabel(serialNumber) : variation ? `${product.name} — ${variation.name}` : lineName(product.name, unit));
        const itemSku = customName ? '' : (variation ? variation.sku : product.sku);
        const unitsPer = unit?.units_per || 1;
        const lineInsert = await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_id,product_name,sku,quantity,unit_price,discount_amount,tax_amount,total,variation_id,variation_name,discount_percent,discount_override_by,serial_number,sell_unit,units_per,uom_id,ticket_discount,is_comment,is_delivery,discount_fixed) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, args: [txId, product ? product.id : null, itemName, itemSku, lineQty, unit_price, discount, lineTax, lineTotal, variation?.id||null, variation?.name||null, discountPercent || 0, discountOverrideBy || null, serialNumber || null, variation ? null : unit?.sell_unit || null, variation ? 1 : unitsPer, variation ? null : unit?.uom_id ?? null, ticketDiscount ?? null, isComment ? 1 : 0, isDelivery ? 1 : 0, discountFixed || null] });
        if (transfer) {
          await tx.execute({ sql: 'UPDATE transaction_items SET transfer_from_branch_id = ?, transfer_qty = ? WHERE id = ?', args: [transfer.from, transfer.qty, Number(lineInsert.lastInsertRowid)] });
          saleTransferLines.push({ product_id: product.id, from: transfer.from, qty: transfer.qty });
        }
        // A custom/temp line has no catalog product — nothing to deduct; an
        // SN line is a stockless placeholder for the serial; a Special
        // Project rental line is rented, not sold (the agreement holds it).
        if (!product || serialNumber || spRental) continue;
        // Stock is in the stock unit: a line moves quantity × its unit's size.
        const quantity = stockUnits(lineQty, unitsPer);
        // The part coming from another branch isn't here: it comes off (this
        // branch and overall) when it arrives (saleTransfers.arrive), so the
        // overall figure always matches the branches added up.
        const branchQty = transfer ? Math.max(0, quantity - transfer.qty) : quantity;
        if (variation) {
          await tx.execute({ sql: 'UPDATE product_variations SET stock_qty = stock_qty - ? WHERE id = ?', args: [quantity, variation.id] });
        } else {
          await tx.execute({ sql: 'UPDATE products SET stock_qty = stock_qty - ? WHERE id = ?', args: [branchQty, product.id] });
        }
        if (branch_id && branchQty > 0) {
          const quantity = branchQty;
          if (req.apiKey) {
            // Online order: only touch the selected branch's existing stock record — no INSERT
            // to avoid creating a record with a wrong initial value from global stock
            await tx.execute({ sql: 'UPDATE branch_inventory SET stock_qty = MAX(0, stock_qty - ?), updated_at = CURRENT_TIMESTAMP WHERE product_id = ? AND branch_id = ?', args: [quantity, product.id, branch_id] });
          } else {
            await tx.execute({ sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = MAX(0, stock_qty - ?), updated_at = CURRENT_TIMESTAMP`, args: [product.id, branch_id, Math.max(0, product.stock_qty - quantity), product.min_stock, quantity] });
          }
          await syncBinQty(tx, product.id, branch_id, -quantity);
          // Which stock receipts it came from — oldest first across Total
          // Tools-owned and supplier-owned stock (lib/stockLots.js) — with
          // the supplier, agreement and cost, once tracking has started.
          if (!variation) {
            const parts = await takeFromLots(tx, { product_id: product.id, branch_id, qty: quantity, kind: 'sale', reference: transaction_number, employee_id: employee_id || null });
            if (parts.length) await recordSaleAllocation(tx, { transaction_id: txId, transaction_item_id: Number(lineInsert.lastInsertRowid), product_id: product.id, branch_id, parts, day: storeToday(), owned_cost: product.cost });
          }
        }
      }

      // Lines coming from other branches: a transfer request per branch, and
      // the sale waits for them before the customer collects.
      let saleTransfersMade = [];
      if (saleTransferLines.length) {
        saleTransfersMade = await saleTransfers.raiseSaleTransfers(tx, { transactionId: txId, transactionNumber: transaction_number, branchId: branch_id, employeeId: req.employee?.id || employee_id || null, lines: saleTransferLines });
        await tx.execute({ sql: "UPDATE transactions SET collection_status = 'awaiting_transfer' WHERE id = ?", args: [txId] });
      }

      if (customer_id) {
        const loyaltyPts = Math.floor(saleTotal * 0.5);
        await tx.execute({ sql: 'UPDATE customers SET loyalty_points = loyalty_points + ?, total_spent = total_spent + ? WHERE id = ?', args: [loyaltyPts, saleTotal, customer_id] });
        if (isCredit) {
          await tx.execute({ sql: 'UPDATE customers SET account_balance = account_balance + ? WHERE id = ?', args: [total, customer_id] });
        }
        if (storeCredit > 0) {
          // account_balance is a receivable (positive = customer owes the
          // store); a credit note decrements it negative (store owes them —
          // see the return-resolution handling below). Applying that credit
          // here moves the balance back toward zero, clamped so it can't
          // cross into positive (the frontend already caps storeCredit at
          // the available |balance|, this is defense-in-depth only).
          // Only a credit (negative) balance is drawn on — one the customer
          // owes on is left alone rather than clamped to zero.
          await tx.execute({ sql: 'UPDATE customers SET account_balance = CASE WHEN account_balance < 0 THEN MIN(0, account_balance + ?) ELSE account_balance END WHERE id = ?', args: [storeCredit, customer_id] });
          await useStoreCredit(tx, { customerId: customer_id, transactionId: txId, amount: storeCredit });
        }
        if (cashBack > 0 && cashBackCard) {
          // Consume points proportionally to the dollar amount actually
          // applied (which may be less than a full reward chunk if the cart
          // total was smaller) — e.g. redeeming $3 of a "500 pts = $5" reward
          // deducts 300 points, leaving 200 still accruing toward the next one.
          const pointsToDeduct = Math.round((cashBack / cashBackCard.reward_amount) * cashBackCard.points_threshold);
          await tx.execute({ sql: 'UPDATE customers SET loyalty_points = MAX(0, loyalty_points - ?), cash_back_last_redeemed_at = CURRENT_TIMESTAMP WHERE id = ?', args: [pointsToDeduct, customer_id] });
        }
      }

      if (quote_id) {
        await tx.execute({ sql: `UPDATE quotations SET status = 'converted', converted_to_tx = ? WHERE id = ? AND status NOT IN ('converted','declined','cancelled')`, args: [txId, quote_id] });
        // A Special Project's held rental items are paid for by this sale —
        // they're now ready to issue through the Rentals screen, exactly
        // like a rental paid at its own checkout (see holdSpecialProjectRentals
        // in routes/quotations.js).
        await tx.execute({ sql: `UPDATE rental_agreements SET status = 'awaiting_issue', checkout_transaction_id = ?, deposit_total = 0 WHERE quotation_id = ? AND status = 'pending'`, args: [txId, quote_id] });
        for (const [agreementId, d] of projectDeposits.agreements) {
          await tx.execute({ sql: 'UPDATE rental_agreements SET deposit_total = ? WHERE id = ? AND checkout_transaction_id = ?', args: [d.total, agreementId, txId] });
          for (const i of d.items) await tx.execute({ sql: 'UPDATE rental_agreement_items SET deposit_amount = ? WHERE id = ?', args: [i.amount, i.id] });
        }
        if (rentalDeposit > 0) await tx.execute({ sql: 'INSERT INTO transaction_items (transaction_id,product_name,sku,quantity,unit_price,tax_amount,total,ticket_discount) VALUES (?,?,?,?,?,?,?,?)', args: [txId, 'Refundable Deposit', 'DEPOSIT', 1, rentalDeposit, 0, rentalDeposit, 0] });
      }

      await tx.commit();
      committed = true;

      const { rows: [savedTx] } = await db.execute({ sql: `SELECT t.*, c.first_name || ' ' || c.last_name as customer_name, c.customer_number, c.address as customer_address, c.city as customer_city, c.state as customer_state, c.zip as customer_zip, e.first_name || ' ' || e.last_name as employee_name, cbe.first_name || ' ' || cbe.last_name as created_by_name, spe.first_name || ' ' || spe.last_name as salesperson_name, b.name as branch_name, b.address as branch_address, b.city as branch_city, b.state as branch_state, b.zip as branch_zip, b.phone as branch_phone, q.id as source_quote_id, q.quote_number as source_quote_number FROM transactions t LEFT JOIN customers c ON t.customer_id = c.id LEFT JOIN employees e ON t.employee_id = e.id LEFT JOIN employees cbe ON cbe.id = COALESCE(t.created_by, t.employee_id) LEFT JOIN employees spe ON spe.id = t.salesperson_id LEFT JOIN branches b ON t.branch_id = b.id LEFT JOIN quotations q ON q.converted_to_tx = t.id WHERE t.id = ?`, args: [txId] });
      const { rows: txItems } = await db.execute({ sql: 'SELECT * FROM transaction_items WHERE transaction_id = ?', args: [txId] });
      savedTx.items = txItems;
      const { rows: txPayments } = await db.execute({ sql: 'SELECT * FROM transaction_payments WHERE transaction_id = ? ORDER BY id', args: [txId] });
      savedTx.payments = txPayments;
      // Commission goes to whoever the sale is credited to (CREDITED_SQL):
      // the ticket's salesperson, else whoever started it, else the cashier.
      // A sale completed from a quote was started by the quote's
      // original_employee_id, so a quote reassigned to another salesperson
      // for completion (see PATCH /quotations/:id/reassign) still pays the
      // salesperson who originally brought in the deal.
      const commissionEmployeeId = salespersonId || createdBy || savedTx.employee_id;
      // Auto-calculate commission (non-blocking, best-effort)
      try { await calcCommission(commissionEmployeeId, savedTx.total - (savedTx.rental_deposit || 0), 'transaction', txId, savedTx.transaction_number); } catch(e) {}
      // A credit sale can take the account over its limit — re-check so the
      // Block box (lib/creditBlock.js) reflects it straight away, as rental
      // credit checkouts already do. Required lazily: customers.js loads after.
      if (isCredit && customer_id) { try { await require('./customers').runCreditCheck(customer_id); } catch(e) {} }
      if (saleTransfersMade.length) savedTx.sale_transfers = saleTransfersMade;
      res.status(201).json(savedTx);
    } catch(e) {
      // Once committed, the sale is saved — rolling back a closed transaction
      // throws and would crash the process (unhandled rejection), so only
      // roll back if the commit itself never happened.
      if (!committed) await tx.rollback();
      res.status(committed ? 500 : (e.status || 400)).json({ error: e.message, ...(e.holdGone ? { code: 'hold_gone' } : {}) });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Get returns for a transaction
router.get('/:id/returns', requireAuth, async (req, res) => {
  try {
    const { rows: returns } = await db.execute({ sql: 'SELECT * FROM returns WHERE original_transaction_id = ?', args: [req.params.id] });
    for (const r of returns) {
      const { rows: items } = await db.execute({ sql: 'SELECT * FROM return_items WHERE return_id = ?', args: [r.id] });
      r.items = items;
    }
    res.json(returns);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Single return by its own id, fully joined — used to build/reprint/email the
// return receipt (routes/email.js's buildReturnReceiptHtml needs these joins).
router.get('/returns/:id', requireAuth, async (req, res) => {
  try {
    const { rows: [ret] } = await db.execute({ sql: `SELECT r.*, t.currency, t.exchange_rate, t.transaction_number as original_transaction_number,
      c.first_name || ' ' || c.last_name as customer_name, c.email as customer_email,
      c.customer_number, c.address as customer_address, c.city as customer_city, c.state as customer_state, c.zip as customer_zip,
      (SELECT ap.payment_number FROM account_payments ap WHERE ap.return_id = r.id AND ap.payment_method = 'credit_note' ORDER BY ap.id LIMIT 1) as credit_note_number,
      e.first_name || ' ' || e.last_name as employee_name,
      oe.first_name || ' ' || oe.last_name as override_by_name,
      b.name as branch_name, b.address as branch_address, b.city as branch_city, b.state as branch_state, b.zip as branch_zip, b.phone as branch_phone,
      ec.created_at as converted_at, ec.reason as converted_reason, ca.first_name || ' ' || ca.last_name as converted_authorized_by,
      cnr.created_at as cn_refunded_at, cnr.payment_number as cn_refunded_number, cnr.reason as cn_refunded_reason, cra.first_name || ' ' || cra.last_name as cn_refunded_authorized_by
      FROM returns r
      LEFT JOIN transactions t ON r.original_transaction_id = t.id
      LEFT JOIN customers c ON r.customer_id = c.id
      LEFT JOIN employees e ON r.employee_id = e.id
      LEFT JOIN employees oe ON r.override_by = oe.id
      LEFT JOIN branches b ON r.branch_id = b.id
      LEFT JOIN exchange_conversions ec ON ec.return_id = r.id
      LEFT JOIN employees ca ON ca.id = ec.override_by
      LEFT JOIN credit_note_refunds cnr ON cnr.return_id = r.id
      LEFT JOIN employees cra ON cra.id = cnr.override_by
      WHERE r.id = ?`, args: [req.params.id] });
    if (!ret) return res.status(404).json({ error: 'Return not found' });
    const { rows: items } = await db.execute({ sql: 'SELECT * FROM return_items WHERE return_id = ?', args: [req.params.id] });
    ret.items = items;
    res.json(ret);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Shared by the fulfillment route below and by routes/warehouse.js, which calls
// this when a shipment linked to an online order changes status (ship/deliver/cancel).
async function updateFulfillmentStatus(txId, fulfillment_status) {
  const valid = ['pending', 'processing', 'shipped', 'delivered', 'cancelled'];
  if (!valid.includes(fulfillment_status)) {
    const e = new Error(`Invalid status. Must be one of: ${valid.join(', ')}`);
    e.status = 400;
    throw e;
  }
  await db.execute({ sql: 'UPDATE transactions SET fulfillment_status = ? WHERE id = ?', args: [fulfillment_status, txId] });
  const { rows: [tx] } = await db.execute({ sql: 'SELECT * FROM transactions WHERE id = ?', args: [txId] });
  if (!tx) {
    const e = new Error('Transaction not found');
    e.status = 404;
    throw e;
  }

  // Push status to WooCommerce if this order was imported from WC
  if (tx.source === 'woocommerce') {
    const wcStatusMap = { pending: 'pending', processing: 'processing', shipped: 'on-hold', delivered: 'completed', cancelled: 'cancelled' };
    try {
      const { rows: [map] } = await db.execute({ sql: "SELECT woo_id FROM woo_sync_map WHERE entity_type='order' AND local_id=?", args: [tx.id] });
      if (map?.woo_id) {
        const s = await getWcSettings();
        await wcRequest(s, 'PUT', `/orders/${map.woo_id}`, { status: wcStatusMap[fulfillment_status] });
      }
    } catch(e) { /* non-fatal — POS update already saved */ }
  }

  return tx;
}

// Update fulfillment status (online orders)
router.patch('/:id/fulfillment', requirePermission('transactions'), async (req, res) => {
  try {
    const tx = await updateFulfillmentStatus(req.params.id, req.body.fulfillment_status);
    res.json(tx);
  } catch(e) { res.status(e.status || 500).json({ error: e.message }); }
});

// A Special Project invoice paid at the POS can include rental lines — custom
// (no-product) lines named after the project's rental lines (see POST
// /quotations/:id/convert). They're checked back in from the Rentals screen,
// never returned here. Returns a predicate for this sale's items.
async function spRentalLineMatcher(txId) {
  const { rows } = await db.execute({ sql: `SELECT qi.product_name FROM quotation_items qi
    WHERE qi.is_rental_line = 1 AND qi.quote_id IN (SELECT quotation_id FROM rental_agreements WHERE checkout_transaction_id = ? AND quotation_id IS NOT NULL)`, args: [txId] });
  const names = rows.map(r => r.product_name);
  return txItem => !txItem.product_id && (txItem.sku === 'RENTAL' || txItem.sku === 'DEPOSIT' || names.some(n => String(txItem.product_name || '').startsWith(n)));
}

// Credit card refunds are only allowed this many days after the sale (the
// card processor won't reverse an older charge). Past that, a return paid
// even partly by credit card can still go out as a credit note or exchange.
const CARD_REFUND_WINDOW_DAYS = 90;

// The SQLite CURRENT_TIMESTAMP default is UTC without a zone marker.
function daysSinceSale(createdAt) {
  const t = Date.parse(String(createdAt).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(createdAt) ? '' : 'Z'));
  return (Date.now() - t) / 86400000;
}

async function paidByCreditCard(tx) {
  const { rows } = await db.execute({ sql: "SELECT 1 FROM transaction_payments WHERE transaction_id = ? AND payment_method = 'credit_card' LIMIT 1", args: [tx.id] });
  return rows.length > 0 || tx.payment_method === 'credit_card';
}

// Process a return
// The manager whose PIN authorizes a return or its conversion: an active
// employee whose group has returns_override (standalone key). Checked here,
// not trusted from the till. Returns { id }, or { error, code } for a 403.
async function returnAuthorizer(pinValue) {
  const pin = String(pinValue || '').trim();
  if (!pin) return { error: 'A manager must enter their PIN to authorize this return', code: 'override_required' };
  const { rows: candidates } = await db.execute({ sql: 'SELECT e.id, e.pin, sg.permissions FROM employees e LEFT JOIN security_groups sg ON e.security_group_id = sg.id WHERE e.active = 1 AND e.pin = ?', args: [pin] });
  const authorizer = candidates.find(c => { try { return JSON.parse(c.permissions || '{}').returns_override === true; } catch { return false; } });
  return authorizer ? { id: authorizer.id } : { error: "That PIN isn't a manager who can authorize returns", code: 'override_invalid' };
}

// Why this sale can't be refunded, or null. A charge-account sale was never
// paid — refunding it would hand over money while the customer still owes
// the full amount. Its return goes back on the account as a credit note instead.
// How a refund is paid out (returns.refund_method) and the drawer session it
// comes out of (returns.drawer_session_id), so the drawer report takes it off
// what that drawer should hold. Cash has to come out of an open drawer: the
// one sent, else the person's own open one. Card, check and direct deposit
// go on the drawer when there is one (its card / check / direct deposit
// line) and need none — a manager can refund those from Transactions.
// Returns { method, sessionId } or { error, code }.
const REFUND_METHODS = ['cash', 'card', 'check', 'direct_deposit'];
async function refundTender({ method, drawerSessionId, employeeId, amount }) {
  if (!REFUND_METHODS.includes(method)) return { error: 'Choose how the refund is paid: cash, card, cheque or bank transfer', code: 'refund_method_required' };
  let session = null;
  if (drawerSessionId) {
    // A till can still remember a drawer closed elsewhere (Cash Drawers
    // screen, another device): fall through to the person's own open one.
    ({ rows: [session] } = await db.execute({ sql: "SELECT id FROM drawer_sessions WHERE id = ? AND status = 'open'", args: [drawerSessionId] }));
  }
  if (!session && employeeId) {
    const { rows } = await db.execute({ sql: "SELECT id FROM drawer_sessions WHERE employee_id = ? AND status = 'open' ORDER BY opened_at DESC", args: [employeeId] });
    if (rows.length > 1 && method === 'cash') return { error: 'You have more than one cash drawer open. Refund cash from the POS, on the drawer the cash comes out of.', code: 'drawer_ambiguous' };
    session = rows[0] || null;
  }
  if (method === 'cash' && !session) return { error: drawerSessionId
    ? "That cash drawer isn't open any more and you have no other drawer open. Open a drawer to refund cash, or refund by card, cheque or bank transfer."
    : 'A cash refund comes out of a cash drawer. Open one first, or refund by card, cheque or bank transfer.', code: 'drawer_required' };
  // Same limit as petty cash: no more cash out than the drawer holds.
  if (method === 'cash' && amount != null) {
    const { loadDrawerSession } = require('../lib/drawerReport');
    const r = (await loadDrawerSession(db, session.id)).report;
    const inDrawer = Math.round((r.float.opening + r.cash_sales - r.payouts_total - r.cash_refunds) * 100) / 100;
    if (amount > inDrawer + 0.001) return { error: `Only ${inDrawer.toFixed(2)} cash is in this drawer — refund the rest by card, cheque or bank transfer`, code: 'drawer_short' };
  }
  return { method, sessionId: session ? session.id : null };
}

async function refundRefusal(tx) {
  if (tx.is_credit || tx.payment_method === 'credit') return "This sale was charged to the customer's account, so it can't be refunded. Issue a credit note to take the return off their balance.";
  if (daysSinceSale(tx.created_at) > CARD_REFUND_WINDOW_DAYS && await paidByCreditCard(tx)) return `This sale was paid by credit card more than ${CARD_REFUND_WINDOW_DAYS} days ago, so it can't be refunded. Issue a credit note or an exchange instead.`;
  return null;
}

// Turns a waiting exchange into a refund or credit note, when the customer
// isn't taking a replacement. The goods are already back and the sale's figures
// already adjusted, so this only settles the credit. Same manager PIN and
// permissions as a return settled that way in the first place.
router.post('/returns/:id/convert', requirePermission('transactions_returns'), async (req, res) => {
  try {
    const { to } = req.body;
    if (!['refund', 'credit_note'].includes(to)) return res.status(400).json({ error: 'Choose a refund or a credit note' });
    if (to === 'refund' && !can(req.employee?.permissions, 'transactions_refund')) return res.status(403).json({ error: 'Missing permission: transactions_refund' });
    if (to === 'credit_note' && !can(req.employee?.permissions, 'transactions_credit_note')) return res.status(403).json({ error: 'Missing permission: transactions_credit_note' });
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Enter the reason for converting this exchange', code: 'reason_required' });
    const authorizer = await returnAuthorizer(req.body.override_pin);
    if (authorizer.error) return res.status(403).json({ error: authorizer.error, code: authorizer.code });

    const { rows: [current] } = await db.execute({ sql: 'SELECT customer_id, original_transaction_id FROM returns WHERE id = ?', args: [req.params.id] });
    if (!current) return res.status(404).json({ error: 'Return not found' });
    const { error, ret } = await exchangeCreditError(db, req.params.id, current.customer_id);
    if (error) return res.status(400).json({ error });
    const { rows: [sale] } = await db.execute({ sql: 'SELECT * FROM transactions WHERE id = ?', args: [current.original_transaction_id] });
    if (!sale || sale.status !== 'completed') return res.status(400).json({ error: "The original sale isn't a completed sale any more, so this exchange can't be converted" });
    if (to === 'credit_note' && !current.customer_id) return res.status(400).json({ error: 'Credit note requires a customer on the original transaction' });
    let refundPaid = null;
    if (to === 'refund') {
      const refused = await refundRefusal(sale);
      if (refused) return res.status(400).json({ error: refused });
      refundPaid = await refundTender({ method: req.body.refund_method, drawerSessionId: req.body.drawer_session_id, employeeId: req.employee?.id, amount: parseFloat(ret.total) });
      if (refundPaid.error) return res.status(400).json({ error: refundPaid.error, code: refundPaid.code });
    }
    const amount = parseFloat(ret.total);
    const creditNoteNumber = to === 'credit_note' ? await nextNumber(db, 'account_payments', 'payment_number', 'CN-', 6) : null;

    const conv = await db.transaction('write');
    let committed = false;
    let heldNumbers = [];
    try {
      // Again inside the write transaction: a till may be selling on this credit.
      const again = await exchangeCreditError(conv, req.params.id, current.customer_id);
      if (again.error) { await conv.rollback(); committed = true; return res.status(400).json({ error: again.error }); }
      let creditNoteId = null;
      if (to === 'credit_note') {
        await conv.execute({ sql: 'UPDATE customers SET account_balance = account_balance - ? WHERE id = ?', args: [amount, current.customer_id] });
        creditNoteId = await recordReturnCreditNote(conv, { returnId: ret.id, returnNumber: ret.return_number, transaction: sale, customerId: current.customer_id,
          employeeId: req.employee?.id, branchId: sale.branch_id, amount, number: creditNoteNumber });
      }
      // A held replacement ticket loses the credit (it goes back to full price).
      const { rows: heldTickets } = await conv.execute({ sql: "SELECT transaction_number FROM transactions WHERE source_return_id = ? AND status = 'hold'", args: [ret.id] });
      await conv.execute({ sql: "UPDATE transactions SET total = ROUND(total + discount_amount, 2), discount_amount = 0, source_return_id = NULL WHERE source_return_id = ? AND status = 'hold'", args: [ret.id] });
      heldNumbers = heldTickets.map(h => h.transaction_number);
      await conv.execute({ sql: 'UPDATE returns SET resolution = ? WHERE id = ?', args: [to, ret.id] });
      if (refundPaid) await conv.execute({ sql: 'UPDATE returns SET refund_method = ?, drawer_session_id = ?, refunded_at = CURRENT_TIMESTAMP WHERE id = ?', args: [refundPaid.method, refundPaid.sessionId, ret.id] });
      await conv.execute({ sql: 'INSERT INTO exchange_conversions (return_id, to_resolution, amount, credit_note_payment_id, reason, employee_id, override_by) VALUES (?,?,?,?,?,?,?)',
        args: [ret.id, to, amount, creditNoteId, reason, req.employee?.id || null, authorizer.id] });
      await conv.commit();
      committed = true;
    } catch (e) {
      if (!committed) await conv.rollback();
      throw e;
    }
    res.json({ id: ret.id, return_number: ret.return_number, resolution: to, total: amount, held_tickets: heldNumbers });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Credit note → refund: a return on a PAID sale was settled by credit note
// but the customer wanted their money back (and was handed it from the till).
// The credit note is removed while it's still untouched — not applied to an
// invoice, spent at the POS or ever reallocated — and the return becomes a
// refund paid from a drawer, so that drawer expects the cash that went out.
// A sale charged to the account can't be refunded (refundRefusal): its credit
// note is the right answer. Returns { ret, sale, cn } or { error }.
async function creditNoteRefundCheck(executor, returnId) {
  const { rows: [ret] } = await executor.execute({ sql: 'SELECT * FROM returns WHERE id = ?', args: [returnId] });
  if (!ret) return { error: 'Return not found', status: 404 };
  if (ret.status === 'cancelled') return { error: 'This return was cancelled' };
  if (ret.resolution !== 'credit_note') return { error: `${ret.return_number} wasn't settled by credit note` };
  const { rows: [sale] } = await executor.execute({ sql: 'SELECT * FROM transactions WHERE id = ?', args: [ret.original_transaction_id] });
  if (!sale || sale.status !== 'completed') return { error: "The original sale isn't a completed sale any more, so this credit note can't be refunded" };
  const refused = await refundRefusal(sale);
  if (refused) return { error: refused };
  const { rows: cns } = await executor.execute({ sql: "SELECT * FROM account_payments WHERE return_id = ? AND payment_method = 'credit_note'", args: [ret.id] });
  if (cns.length !== 1) return { error: `No credit note was found for ${ret.return_number}` };
  const cn = cns[0];
  const { rows: [u] } = await executor.execute({
    sql: `SELECT (SELECT COUNT(*) FROM payment_allocations WHERE payment_id = ?) + (SELECT COUNT(*) FROM legacy_invoice_allocations WHERE payment_id = ?)
            + (SELECT COUNT(*) FROM store_credit_uses WHERE payment_id = ?) + (SELECT COUNT(*) FROM payment_allocation_changes WHERE payment_id = ?) AS n`,
    args: [cn.id, cn.id, cn.id, cn.id],
  });
  if (Number(u.n) > 0) return { error: `Credit note ${cn.payment_number} has already been used or applied to an invoice, so it can't be turned into a refund` };
  return { ret, sale, cn };
}

// What the Refund Instead dialog needs: whether it's allowed, and the open
// drawers at the return's branch (the cash may have come out of another
// cashier's till).
router.get('/returns/:id/credit-note-refund', requirePermission('transactions_returns'), async (req, res) => {
  try {
    const check = await creditNoteRefundCheck(db, req.params.id);
    if (check.status === 404) return res.status(404).json({ error: check.error });
    let drawers = [];
    if (check.ret) {
      ({ rows: drawers } = await db.execute({
        sql: `SELECT ds.id, cd.name AS drawer_name, TRIM(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '')) AS employee_name, ds.opened_at
              FROM drawer_sessions ds LEFT JOIN cash_drawers cd ON cd.id = ds.drawer_id LEFT JOIN employees e ON e.id = ds.employee_id
              WHERE ds.status = 'open' AND (ds.branch_id = ? OR ? IS NULL) ORDER BY cd.name, ds.opened_at`,
        args: [check.ret.branch_id, check.ret.branch_id],
      }));
    }
    res.json({
      allowed: !check.error, error: check.error || null,
      credit_note: check.cn ? { id: check.cn.id, payment_number: check.cn.payment_number, amount: check.cn.amount } : null,
      original_payment_method: check.sale?.payment_method || null,
      drawers,
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/returns/:id/credit-note-refund', requirePermission('transactions_returns'), async (req, res) => {
  try {
    if (!can(req.employee?.permissions, 'transactions_refund')) return res.status(403).json({ error: 'Missing permission: transactions_refund' });
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Enter the reason for refunding this credit note', code: 'reason_required' });
    const authorizer = await returnAuthorizer(req.body.override_pin);
    if (authorizer.error) return res.status(403).json({ error: authorizer.error, code: authorizer.code });
    const check = await creditNoteRefundCheck(db, req.params.id);
    if (check.error) return res.status(check.status || 400).json({ error: check.error });
    const amount = Math.round(Number(check.cn.amount) * 100) / 100;
    const paid = await refundTender({ method: req.body.refund_method, drawerSessionId: req.body.drawer_session_id, employeeId: req.employee?.id, amount });
    if (paid.error) return res.status(400).json({ error: paid.error, code: paid.code });

    const wtx = await db.transaction('write');
    let committed = false;
    try {
      // Again inside the write transaction: a till may be spending this credit.
      const again = await creditNoteRefundCheck(wtx, req.params.id);
      if (again.error || again.cn.id !== check.cn.id) { await wtx.rollback(); committed = true; return res.status(400).json({ error: again.error || 'The credit note changed — try again' }); }
      const { ret, cn } = again;
      // Kept in deleted_documents too, so its CN- number is never reissued.
      await wtx.execute({ sql: 'INSERT INTO deleted_documents (doc_table, doc_id, doc_number, snapshot, deleted_by) VALUES (?, ?, ?, ?, ?)',
        args: ['account_payments', cn.id, cn.payment_number, JSON.stringify({ ...cn, refunded_instead: ret.return_number, reason }), req.employee?.id ?? null] });
      await wtx.execute({ sql: 'DELETE FROM account_payments WHERE id = ?', args: [cn.id] });
      await wtx.execute({ sql: 'UPDATE customers SET account_balance = account_balance + ? WHERE id = ?', args: [amount, cn.customer_id] });
      await wtx.execute({ sql: "UPDATE returns SET resolution = 'refund', refund_method = ?, drawer_session_id = ?, refunded_at = CURRENT_TIMESTAMP WHERE id = ?",
        args: [paid.method, paid.sessionId, ret.id] });
      await wtx.execute({
        sql: `INSERT INTO credit_note_refunds (return_id, payment_id, payment_number, customer_id, amount, refund_method, drawer_session_id, reason, employee_id, override_by)
              VALUES (?,?,?,?,?,?,?,?,?,?)`,
        args: [ret.id, cn.id, cn.payment_number, cn.customer_id, amount, paid.method, paid.sessionId, reason, req.employee?.id || null, authorizer.id],
      });
      await wtx.commit();
      committed = true;
    } catch (e) {
      if (!committed) await wtx.rollback();
      throw e;
    }
    try { await require('./customers').runCreditCheck(check.cn.customer_id); } catch (e) {}
    res.json({ id: check.ret.id, return_number: check.ret.return_number, resolution: 'refund', credit_note_number: check.cn.payment_number, total: amount });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/:id/return', requirePermission('transactions_returns'), async (req, res) => {
  try {
    const { items, resolution, notes, employee_id } = req.body;
    // The condition the goods came back in (decision A3): good, or damaged.
    const goodsCondition = req.body.goods_condition === 'damaged' ? 'damaged' : 'good';
    if (!items || items.length === 0) return res.status(400).json({ error: 'No items selected for return' });
    if (!['refund', 'replacement', 'credit_note'].includes(resolution)) return res.status(400).json({ error: 'Invalid resolution type' });
    // Every return needs a manager's override: the PIN of an active employee
    // whose group has returns_override (standalone key). Checked here, not
    // trusted from the till, and recorded on the return.
    let overrideBy = null;
    if (!req.apiKey) {
      // The reason goes with the manager's authorization (returns.notes —
      // printed as Reason on the return receipt).
      if (!String(notes || '').trim()) return res.status(400).json({ error: 'Enter the reason for the return', code: 'reason_required' });
      const authorizer = await returnAuthorizer(req.body.override_pin);
      if (authorizer.error) return res.status(403).json({ error: authorizer.error, code: authorizer.code });
      overrideBy = authorizer.id;
    }
    if (!req.apiKey) {
      if (resolution === 'refund' && !can(req.employee?.permissions, 'transactions_refund')) return res.status(403).json({ error: 'Missing permission: transactions_refund' });
      if (resolution === 'credit_note' && !can(req.employee?.permissions, 'transactions_credit_note')) return res.status(403).json({ error: 'Missing permission: transactions_credit_note' });
    }

    const { rows: [tx] } = await db.execute({ sql: 'SELECT * FROM transactions WHERE id = ?', args: [req.params.id] });
    if (!tx) return res.status(404).json({ error: 'Transaction not found' });
    if (tx.status !== 'completed') return res.status(400).json({ error: 'Only completed transactions can be returned' });
    if (resolution === 'credit_note' && !tx.customer_id) return res.status(400).json({ error: 'Credit note requires a customer on the original transaction' });
    if (resolution === 'refund') {
      const refused = await refundRefusal(tx);
      if (refused) return res.status(400).json({ error: refused });
    }

    // Same reasoning as the void guard below: a rental's checkout/settlement
    // transaction never decremented stock, so "returning" it here would
    // incorrectly inflate stock — use the Rentals screen's Process Return
    // instead, which correctly handles duration/damage/deposit accounting.
    const { rows: [linkedAgreement] } = await db.execute({ sql: 'SELECT agreement_number, quotation_id FROM rental_agreements WHERE checkout_transaction_id = ? OR settlement_transaction_id = ?', args: [req.params.id, req.params.id] });
    // A Special Project invoice can carry rental lines alongside ordinary
    // ones — its other lines can still be returned here, just not the rental.
    if (linkedAgreement && !linkedAgreement.quotation_id) {
      return res.status(400).json({ error: `This transaction belongs to rental agreement ${linkedAgreement.agreement_number} — process the return from the Rentals screen instead.` });
    }
    const isSpRentalLine = await spRentalLineMatcher(req.params.id);

    // Same reasoning — an assessment fee/deposit/final-payment transaction
    // never decremented stock either, so it has nothing a return could
    // sensibly reverse the way a retail sale's line items can.
    const { rows: [linkedWorkOrder] } = await db.execute({ sql: 'SELECT wo_number FROM work_orders WHERE assessment_transaction_id = ? OR deposit_transaction_id = ? OR final_transaction_id = ?', args: [req.params.id, req.params.id, req.params.id] });
    if (linkedWorkOrder) {
      return res.status(400).json({ error: `This transaction belongs to work order ${linkedWorkOrder.wo_number} — it has no line items to return.` });
    }

    const { rows: txItems } = await db.execute({ sql: 'SELECT * FROM transaction_items WHERE transaction_id = ?', args: [req.params.id] });

    const { rows: alreadyReturned } = await db.execute({ sql: `SELECT ri.transaction_item_id, SUM(ri.quantity) as returned_qty FROM return_items ri JOIN returns r ON ri.return_id = r.id WHERE r.original_transaction_id = ? AND r.status != 'cancelled' GROUP BY ri.transaction_item_id`, args: [req.params.id] });
    const returnedMap = {};
    alreadyReturned.forEach(r => { returnedMap[r.transaction_item_id] = r.returned_qty; });

    let returnSubtotal = 0, returnTax = 0;
    const processedItems = [];

    for (const item of items) {
      const txItem = txItems.find(i => i.id === item.transaction_item_id);
      if (!txItem) return res.status(400).json({ error: `Item ${item.transaction_item_id} not found in transaction` });
      if (txItem.is_comment) return res.status(400).json({ error: 'A comment line has nothing to return' });
      if (txItem.sku === 'DEPOSIT' && isSpRentalLine(txItem)) return res.status(400).json({ error: "The refundable deposit is settled when the rental comes back, from the Rentals screen — it can't be returned here." });
      if (isSpRentalLine(txItem)) return res.status(400).json({ error: `"${txItem.product_name}" is a rental — it's checked back in from the Rentals screen, not returned here.` });
      const alreadyRet = returnedMap[item.transaction_item_id] || 0;
      // Lines in a decimal unit (lib/units.js) can be part-returned, e.g. 1.5 of 2.5 yd.
      const maxQty = Math.round((txItem.quantity - alreadyRet) * 1000) / 1000;
      item.quantity = Math.round(Number(item.quantity) * 1000) / 1000;
      if (!(item.quantity > 0) || item.quantity > maxQty) return res.status(400).json({ error: `Invalid quantity for "${txItem.product_name}". Max returnable: ${maxQty}` });
      const proportion = item.quantity / txItem.quantity;
      // Refund what was paid for the line: its net less its share of the
      // ticket discount (lib/ticketDiscount.js), plus the tax charged on it.
      const lineTotal = parseFloat((txItem.total * proportion - returnedDiscountShare(tx, txItem, txItems, proportion)).toFixed(2));
      const lineTax = parseFloat((txItem.tax_amount * proportion).toFixed(2));
      returnSubtotal += lineTotal;
      returnTax += lineTax;
      processedItems.push({ txItem, quantity: item.quantity, lineTotal, lineTax });
    }

    returnSubtotal = parseFloat(returnSubtotal.toFixed(2));
    returnTax = parseFloat(returnTax.toFixed(2));
    const returnTotal = parseFloat((returnSubtotal + returnTax).toFixed(2));

    // How the refund is paid and the drawer it comes out of. An API caller
    // that doesn't say keeps the old behaviour (no drawer); from the screens
    // it's required.
    let refundPaid = null;
    if (resolution === 'refund' && (!req.apiKey || req.body.refund_method)) {
      refundPaid = await refundTender({ method: req.body.refund_method, drawerSessionId: req.body.drawer_session_id, employeeId: req.employee?.id, amount: returnTotal });
      if (refundPaid.error) return res.status(400).json({ error: refundPaid.error, code: refundPaid.code });
    }

    const return_number = await nextNumber(db, 'returns', 'return_number', 'RET-', 6);
    const creditNoteNumber = resolution === 'credit_note' ? await nextNumber(db, 'account_payments', 'payment_number', 'CN-', 6) : null;

    const retTx = await db.transaction('write');
    let committed = false;
    try {
      const retResult = await retTx.execute({ sql: `INSERT INTO returns (return_number,original_transaction_id,customer_id,employee_id,branch_id,resolution,subtotal,tax_amount,total,notes,override_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, args: [return_number, tx.id, tx.customer_id, employee_id || tx.employee_id, tx.branch_id, resolution, returnSubtotal, returnTax, returnTotal, notes || null, overrideBy] });
      const retId = Number(retResult.lastInsertRowid);
      if (refundPaid) await retTx.execute({ sql: 'UPDATE returns SET refund_method = ?, drawer_session_id = ?, refunded_at = CURRENT_TIMESTAMP WHERE id = ?', args: [refundPaid.method, refundPaid.sessionId, retId] });
      await retTx.execute({ sql: 'UPDATE returns SET goods_condition = ? WHERE id = ?', args: [goodsCondition, retId] });

      for (const { txItem, quantity, lineTotal, lineTax } of processedItems) {
        await retTx.execute({ sql: `INSERT INTO return_items (return_id,transaction_item_id,product_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?,?,?)`, args: [retId, txItem.id, txItem.product_id, txItem.product_name, txItem.sku, quantity, txItem.unit_price, lineTax, lineTotal] });
        // Delivery and other lines with no product have no stock to put back.
        if (!txItem.product_id) continue;
        // Returned quantity is in the line's unit; stock is in singles.
        const restock = stockUnits(quantity, txItem.units_per);
        // Returning goods still to come on a transfer: the customer no longer
        // wants them, so they stop being owed (they'll arrive as ordinary
        // stock) and, never having been taken off, aren't put back.
        const notHere = Math.min(restock, saleTransfers.stillOwed(txItem));
        if (notHere > 0) await retTx.execute({ sql: 'UPDATE transaction_items SET transfer_qty = transfer_qty - ? WHERE id = ?', args: [notHere, txItem.id] });
        const branchRestock = restock - notHere;
        if (branchRestock > 0) await retTx.execute({ sql: 'UPDATE products SET stock_qty = stock_qty + ? WHERE id = ?', args: [branchRestock, txItem.product_id] });
        if (tx.branch_id && branchRestock > 0) {
          await retTx.execute({ sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock, updated_at) VALUES (?, ?, ?, (SELECT min_stock FROM products WHERE id = ?), CURRENT_TIMESTAMP) ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = stock_qty + ?, updated_at = CURRENT_TIMESTAMP`, args: [txItem.product_id, tx.branch_id, branchRestock, txItem.product_id, branchRestock] });
          await syncBinQty(retTx, txItem.product_id, tx.branch_id, branchRestock);
          // Back on the receipt it was sold from, credited to that supplier's
          // settlement (decision A3), with the goods' condition.
          await returnSaleAllocation(retTx, { transaction_item_id: txItem.id, product_id: txItem.product_id, branch_id: tx.branch_id, qty: branchRestock, kind: 'return', reference: return_number, return_id: retId, goods_condition: goodsCondition, employee_id: employee_id || null });
        }
      }

      if (tx.collection_status) await saleTransfers.refreshFulfillment(retTx, tx.id);
      if (tx.customer_id) {
        const loyaltyPts = Math.floor(returnTotal * 0.5);
        await retTx.execute({ sql: 'UPDATE customers SET loyalty_points = MAX(0, loyalty_points - ?), total_spent = MAX(0, total_spent - ?) WHERE id = ?', args: [loyaltyPts, returnTotal, tx.customer_id] });
        if (resolution === 'credit_note') {
          // account_balance is a receivable (what the customer owes — see
          // the Accounts Receivable page). A credit note reduces that,
          // going negative if there's nothing owed, to represent store
          // credit the business now owes the customer — not increases it.
          await retTx.execute({ sql: 'UPDATE customers SET account_balance = account_balance - ? WHERE id = ?', args: [returnTotal, tx.customer_id] });
          // ...and the credit note itself, applied to this sale's invoice.
          await recordReturnCreditNote(retTx, { returnId: retId, returnNumber: return_number, transaction: tx, customerId: tx.customer_id,
            employeeId: employee_id || tx.employee_id, branchId: tx.branch_id, amount: returnTotal, number: creditNoteNumber });
        }
      }

      await retTx.commit();
      committed = true;
      const { rows: [ret] } = await db.execute({ sql: 'SELECT * FROM returns WHERE id = ?', args: [retId] });
      const { rows: retItems } = await db.execute({ sql: 'SELECT * FROM return_items WHERE return_id = ?', args: [retId] });
      ret.items = retItems;
      res.status(201).json(ret);
    } catch(e) {
      // Once committed, the return is saved — rolling back a closed transaction
      // throws and would crash the process (unhandled rejection), so only
      // roll back if the commit itself never happened.
      if (!committed) await retTx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Void transaction
// requireAuth as an outer gate only — the actual authorization for a void is
// the existing inline PIN + void_transactions permission check just below,
// which is preserved exactly as-is (a second, elevated re-auth factor, not
// replaced by session auth).
router.patch('/:id/void', requireAuth, async (req, res) => {
  try {
    const { pin, reason } = req.body;
    if (!pin) return res.status(400).json({ error: 'Override PIN required' });

    const { rows: employees } = await db.execute({ sql: 'SELECT e.id, e.first_name, e.last_name, e.pin, sg.permissions FROM employees e LEFT JOIN security_groups sg ON e.security_group_id = sg.id WHERE e.active = 1', args: [] });
    const authorizer = employees.find(e => {
      if (e.pin !== String(pin)) return false;
      try { const p = JSON.parse(e.permissions || '{}'); return p.void_transactions === true; } catch { return false; }
    });
    if (!authorizer) return res.status(403).json({ error: 'Invalid PIN or insufficient privilege' });

    const { rows: [tx] } = await db.execute({ sql: 'SELECT * FROM transactions WHERE id = ?', args: [req.params.id] });
    if (!tx) return res.status(404).json({ error: 'Not found' });
    if (tx.status === 'voided') return res.status(400).json({ error: 'Already voided' });

    // Rental checkout/settlement transactions don't fit this endpoint's
    // assumptions: their transaction_items include synthetic lines with no
    // product_id (deposit, duration adjustment, damage fee — would crash the
    // branch_inventory restore below), and rental checkout never decremented
    // stock to begin with (see routes/rentals.js), so "restoring" it here
    // would inflate stock that was never actually removed. Cancelling a
    // rental agreement already correctly voids its checkout transaction and
    // reverses loyalty/credit without touching stock — use that instead.
    const { rows: [linkedAgreement] } = await db.execute({ sql: 'SELECT agreement_number FROM rental_agreements WHERE checkout_transaction_id = ? OR settlement_transaction_id = ?', args: [req.params.id, req.params.id] });
    if (linkedAgreement) {
      return res.status(400).json({ error: `This transaction belongs to rental agreement ${linkedAgreement.agreement_number} — cancel it from the Rentals screen instead (View agreement → Cancel Agreement), which correctly reverses the rental's own records.` });
    }

    const voidTxn = await db.transaction('write');
    try {
      await voidTxn.execute({ sql: "UPDATE transactions SET status='voided', voided_by=?, voided_at=CURRENT_TIMESTAMP, void_reason=? WHERE id=?", args: [authorizer.id, reason || null, req.params.id] });
      // Its transfer requests not sent yet aren't needed any more; one already
      // sent carries on (the goods are moving) and is just no longer owed.
      const { rows: unsent } = await voidTxn.execute({ sql: "SELECT id FROM branch_transfers WHERE transaction_id = ? AND status = 'requested'", args: [req.params.id] });
      await voidTxn.execute({ sql: "UPDATE branch_transfers SET status = 'cancelled' WHERE transaction_id = ? AND status = 'requested'", args: [req.params.id] });
      for (const t of unsent) await releaseTransferReservations(voidTxn, t.id);
      const { rows: items } = await voidTxn.execute({ sql: 'SELECT * FROM transaction_items WHERE transaction_id = ?', args: [req.params.id] });
      for (const item of items) {
        if (!item.product_id) continue; // delivery/comment lines carry no stock
        const restock = stockUnits(item.quantity, item.units_per); // in stock units
        // What's still to come on a transfer was never taken off (lib/saleTransfers.js).
        const branchRestock = Math.max(0, restock - saleTransfers.stillOwed(item));
        await voidTxn.execute({ sql: 'UPDATE products SET stock_qty = stock_qty + ? WHERE id = ?', args: [branchRestock, item.product_id] });
        if (tx.branch_id && branchRestock > 0) {
          await voidTxn.execute({ sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock, updated_at) VALUES (?, ?, ?, (SELECT min_stock FROM products WHERE id = ?), CURRENT_TIMESTAMP) ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = stock_qty + ?, updated_at = CURRENT_TIMESTAMP`, args: [item.product_id, tx.branch_id, branchRestock, item.product_id, branchRestock] });
          await syncBinQty(voidTxn, item.product_id, tx.branch_id, branchRestock);
          await returnSaleAllocation(voidTxn, { transaction_item_id: item.id, product_id: item.product_id, branch_id: tx.branch_id, qty: branchRestock, kind: 'void', reference: tx.transaction_number, employee_id: authorizer.id });
        }
      }
      // Nothing is owed on a voided sale: goods still on their way arrive as
      // ordinary stock.
      await voidTxn.execute({ sql: 'UPDATE transaction_items SET transfer_qty = transfer_received_qty WHERE transaction_id = ? AND transfer_qty IS NOT NULL', args: [req.params.id] });
      if (tx.customer_id) {
        const loyaltyPts = Math.floor(tx.total * 0.5);
        await voidTxn.execute({ sql: 'UPDATE customers SET loyalty_points = loyalty_points - ?, total_spent = total_spent - ? WHERE id = ?', args: [loyaltyPts, tx.total, tx.customer_id] });
        if (tx.is_credit) {
          await voidTxn.execute({ sql: 'UPDATE customers SET account_balance = MAX(0, account_balance - ?) WHERE id = ?', args: [tx.total, tx.customer_id] });
        }
      }
      await voidTxn.commit();
    } catch(e) {
      await voidTxn.rollback();
      throw e;
    }

    try { await db.execute({ sql: "DELETE FROM commission_records WHERE source_type='transaction' AND source_id=? AND status!='paid'", args: [req.params.id] }); } catch(e) {}
    res.json({ success: true, voided_by: `${authorizer.first_name} ${authorizer.last_name}` });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
module.exports.updateFulfillmentStatus = updateFulfillmentStatus;
