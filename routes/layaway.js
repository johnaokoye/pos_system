const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { CUSTOMER_SALESPERSON_SQL } = require('../lib/salesCredit');
const { resolveUnit, lineName, parseQty, stockUnits } = require('../lib/units');
const { syncBinQty } = require('../lib/binSync');
const { takeFromLots, recordLayawayAllocation, qualifyLayaway, releaseLayawayItem } = require('../lib/stockLots');
const { requirePermission } = require('../lib/permissions');
const { nextNumber } = require('../lib/nextNumber');
const { storeToday, storeTodaySql } = require('../lib/storeTime');
const { branchStockQty, warehouseSaleError, homeBranchError } = require('../lib/branchStock');
const { layawayRules, layawayIneligibleReason } = require('../lib/layawayEligibility');

async function getSetting(key, fallback) {
  const { rows: [row] } = await db.execute({ sql: 'SELECT value FROM settings WHERE key = ?', args: [key] });
  return row?.value ?? fallback;
}

function addInterval(dateStr, frequency) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (frequency === 'weekly') d.setUTCDate(d.getUTCDate() + 7);
  else if (frequency === 'biweekly') d.setUTCDate(d.getUTCDate() + 14);
  else d.setUTCMonth(d.getUTCMonth() + 1); // monthly (default)
  return d.toISOString().slice(0, 10);
}

const detailJoin = () => `SELECT lp.*, c.first_name || ' ' || c.last_name as customer_name, c.phone as customer_phone, c.email as customer_email,
  e.first_name || ' ' || e.last_name as employee_name, ce.first_name || ' ' || ce.last_name as cancelled_by_name,
  b.name as branch_name,
  CASE WHEN lp.status = 'active' AND lp.next_due_date IS NOT NULL AND lp.next_due_date < ${storeTodaySql()} THEN 1 ELSE 0 END as is_overdue
  FROM layaway_plans lp
  LEFT JOIN customers c ON lp.customer_id = c.id
  LEFT JOIN employees e ON lp.employee_id = e.id
  LEFT JOIN employees ce ON lp.cancelled_by = ce.id
  LEFT JOIN branches b ON lp.branch_id = b.id`;

async function attachItemsAndPayments(plan) {
  const { rows: items } = await db.execute({ sql: 'SELECT * FROM layaway_plan_items WHERE plan_id = ?', args: [plan.id] });
  plan.items = items;
  const { rows: payments } = await db.execute({ sql: 'SELECT lpay.*, e.first_name || \' \' || e.last_name as employee_name FROM layaway_payments lpay LEFT JOIN employees e ON lpay.employee_id = e.id WHERE lpay.plan_id = ? ORDER BY lpay.created_at ASC', args: [plan.id] });
  plan.payments = payments;
  const { rows: reopenings } = await db.execute({ sql: `SELECT r.*, lp.payment_number, t.transaction_number AS refund_transaction_number,
      a.first_name || ' ' || a.last_name AS authorized_by_name, e.first_name || ' ' || e.last_name AS employee_name
    FROM layaway_reopenings r LEFT JOIN layaway_payments lp ON lp.id = r.payment_id LEFT JOIN transactions t ON t.id = r.refund_transaction_id
    LEFT JOIN employees a ON a.id = r.authorized_by LEFT JOIN employees e ON e.id = r.employee_id
    WHERE r.plan_id = ? ORDER BY r.id`, args: [plan.id] });
  plan.reopenings = reopenings;
  return plan;
}

// ─── List / detail ──────────────────────────────────────────────────────────

router.get('/plans', requirePermission('layaway'), async (req, res) => {
  try {
    const { view } = req.query;
    let sql = detailJoin() + ' WHERE 1=1';
    if (view === 'active') sql += ` AND lp.status = 'active' AND (lp.next_due_date IS NULL OR lp.next_due_date >= ${storeTodaySql()})`;
    else if (view === 'overdue') sql += ` AND lp.status = 'active' AND lp.next_due_date IS NOT NULL AND lp.next_due_date < ${storeTodaySql()}`;
    else if (view === 'completed') sql += " AND lp.status = 'completed'";
    else if (view === 'cancelled') sql += " AND lp.status = 'cancelled'";
    sql += ' ORDER BY lp.created_at DESC';
    const { rows } = await db.execute({ sql, args: [] });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/plans/:id', requirePermission('layaway'), async (req, res) => {
  try {
    const { rows: [plan] } = await db.execute({ sql: detailJoin() + ' WHERE lp.id = ?', args: [req.params.id] });
    if (!plan) return res.status(404).json({ error: 'Not found' });
    await attachItemsAndPayments(plan);
    res.json(plan);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Create plan + take deposit ─────────────────────────────────────────────

router.post('/plans', requirePermission('layaway_create'), async (req, res) => {
  try {
    const { customer_id, branch_id, employee_id, items, payment_method, amount_tendered, drawer_session_id, payment_frequency, notes } = req.body;
    if (!customer_id) return res.status(400).json({ error: 'A customer is required' });
    if (!branch_id) return res.status(400).json({ error: 'A branch/location is required' });
    const whErr = await warehouseSaleError(db, branch_id);
    if (whErr) return res.status(400).json({ error: whErr });
    const homeErr = await homeBranchError(db, req, branch_id);
    if (homeErr) return res.status(400).json({ error: homeErr, code: 'home_branch' });
    if (!items || !items.length) return res.status(400).json({ error: 'At least one item is required' });
    // Staff purchases are paid at the till (cash or card) only (lib/staffPurchases.js).
    if (await require('../lib/staffPurchases').staffAccountFor(db, customer_id)) {
      return res.status(400).json({ error: 'Staff purchases are paid at the till by cash or card — a staff account can\'t take a layaway', code: 'staff_tender' });
    }
    const frequency = ['weekly', 'biweekly', 'monthly'].includes(payment_frequency) ? payment_frequency : 'monthly';

    // Layaway-eligible items sell at their shelf price plus this store-wide
    // markup when put on layaway (Settings → Layaway). Applied per unit and
    // rounded, same as _layawayUnitPrice() on the frontend, so the totals
    // shown in New Layaway match what's charged here.
    const markupPercent = Math.max(0, parseFloat(await getSetting('layaway_markup_percent', 0)) || 0);

    const rules = await layawayRules(db);
    const lines = [];
    let subtotal = 0, taxAmount = 0;
    for (const item of items) {
      const { rows: [product] } = await db.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [item.product_id] });
      if (!product) return res.status(400).json({ error: `Product ${item.product_id} not found` });
      const ineligible = layawayIneligibleReason(product, rules);
      if (ineligible) return res.status(400).json({ error: ineligible });
      // Unit of measure (lib/units.js): the unit's price, and stock checked/held in stock units.
      let unit;
      try { unit = await resolveUnit(db, product, item.uom_id ?? item.sell_unit); } catch (e) { return res.status(400).json({ error: e.message }); }
      const qty = parseQty(item.quantity, unit.allow_decimal);
      if (Number.isNaN(qty)) return res.status(400).json({ error: `Enter a valid quantity for ${product.name}` });
      // No record at this branch = none there (lib/branchStock.js).
      const availableQty = await branchStockQty(db, product, branch_id);
      if (availableQty < stockUnits(qty, unit.units_per)) {
        return res.status(400).json({ error: unit.units_per !== 1 ? `Not enough stock for ${qty} × ${unit.label} of ${product.name} — ${availableQty} in stock` : `Not enough stock for ${product.name} — ${availableQty} available` });
      }
      const unitPrice = parseFloat((unit.price * (1 + markupPercent / 100)).toFixed(2));
      const lineTotal = parseFloat((unitPrice * qty).toFixed(2));
      const lineTax = parseFloat((lineTotal * (product.tax_rate || 0) / 100).toFixed(2));
      subtotal += lineTotal;
      taxAmount += lineTax;
      lines.push({ product, unit, quantity: qty, unit_price: unitPrice, base_unit_price: unit.price, tax_rate: product.tax_rate || 0, lineTotal });
    }
    subtotal = parseFloat(subtotal.toFixed(2));
    taxAmount = parseFloat(taxAmount.toFixed(2));
    const total = parseFloat((subtotal + taxAmount).toFixed(2));

    const depositPercent = parseFloat(await getSetting('layaway_deposit_percent', 20)) || 0;
    const depositRequired = parseFloat((total * depositPercent / 100).toFixed(2));
    const tendered = parseFloat(amount_tendered || depositRequired);
    if (tendered < depositRequired) return res.status(400).json({ error: `A minimum deposit of ${depositRequired.toFixed(2)} (${depositPercent}%) is required` });

    const plan_number = await nextNumber(db, 'layaway_plans', 'plan_number', 'LAY-', 6);
    const transaction_number = await nextNumber(db, 'transactions', 'transaction_number', 'TXN-', 6);
    const payment_number = await nextNumber(db, 'layaway_payments', 'payment_number', 'LWP-', 6);
    const today = new Date().toISOString().slice(0, 10);
    const nextDue = addInterval(today, frequency);

    const tx = await db.transaction('write');
    let committed = false;
    try {
      const txResult = await tx.execute({ sql: `INSERT INTO transactions (transaction_number,customer_id,employee_id,salesperson_id,branch_id,drawer_session_id,subtotal,tax_amount,total,payment_method,amount_tendered,change_amount,notes,source) VALUES (?,?,?,${CUSTOMER_SALESPERSON_SQL},?,?,?,?,?,?,?,?,?,?)`, args: [transaction_number, customer_id, employee_id || null, customer_id, branch_id, drawer_session_id || null, tendered, 0, tendered, payment_method || 'cash', tendered, 0, `Layaway deposit ${plan_number}`, 'pos'] });
      const depositTxId = Number(txResult.lastInsertRowid);
      await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?,?)`, args: [depositTxId, null, `Layaway Deposit — ${lines.length} item(s)`, 'LAYAWAY-DEPOSIT', 1, tendered, 0, tendered] });

      const planResult = await tx.execute({ sql: `INSERT INTO layaway_plans (plan_number,customer_id,employee_id,branch_id,status,subtotal,tax_amount,total,deposit_required,deposit_percent,amount_paid,payment_frequency,next_due_date,deposit_transaction_id,notes,markup_percent) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, args: [plan_number, customer_id, employee_id || null, branch_id, 'active', subtotal, taxAmount, total, depositRequired, depositPercent, tendered, frequency, nextDue, depositTxId, notes || null, markupPercent] });
      const planId = Number(planResult.lastInsertRowid);

      for (const line of lines) {
        const itemInsert = await tx.execute({ sql: `INSERT INTO layaway_plan_items (plan_id,product_id,product_name,sku,quantity,unit_price,tax_rate,line_total,base_unit_price,sell_unit,units_per,uom_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, args: [planId, line.product.id, lineName(line.product.name, line.unit), line.product.sku, line.quantity, line.unit_price, line.tax_rate, line.lineTotal, line.base_unit_price, line.unit.sell_unit, line.unit.units_per, line.unit.uom_id ?? null] });

        const singles = stockUnits(line.quantity, line.unit.units_per); // in stock units
        await tx.execute({ sql: 'UPDATE products SET stock_qty = stock_qty - ? WHERE id = ?', args: [singles, line.product.id] });
        await tx.execute({ sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = MAX(0, stock_qty - ?), updated_at = CURRENT_TIMESTAMP`, args: [line.product.id, branch_id, Math.max(0, line.product.stock_qty - singles), line.product.min_stock, singles] });
        await syncBinQty(tx, line.product.id, branch_id, -singles);
        // Set aside for the customer from the oldest receipts (A1) — reserved,
        // billable to a supplier only once it's paid off (A4).
        const parts = await takeFromLots(tx, { product_id: line.product.id, branch_id, qty: singles, kind: 'layaway', reference: plan_number, employee_id: employee_id || null });
        if (parts.length) await recordLayawayAllocation(tx, { plan_id: planId, plan_item_id: Number(itemInsert.lastInsertRowid), product_id: line.product.id, branch_id, parts });
      }

      await tx.execute({ sql: `INSERT INTO layaway_payments (plan_id,payment_number,employee_id,branch_id,amount,payment_method,transaction_id,is_deposit) VALUES (?,?,?,?,?,?,?,1)`, args: [planId, payment_number, employee_id || null, branch_id, tendered, payment_method || 'cash', depositTxId] });

      await tx.commit();
      committed = true;

      const { rows: [plan] } = await db.execute({ sql: detailJoin() + ' WHERE lp.id = ?', args: [planId] });
      await attachItemsAndPayments(plan);
      res.status(201).json(plan);
    } catch(e) {
      // Once committed, the plan is saved — rolling back a closed transaction
      // throws and would crash the process (unhandled rejection), so only
      // roll back if the commit itself never happened.
      if (!committed) await tx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Record an installment payment ─────────────────────────────────────────

router.patch('/plans/:id/payments', requirePermission('layaway_payments'), async (req, res) => {
  try {
    const { amount, payment_method, drawer_session_id, employee_id, notes } = req.body;
    const { rows: [plan] } = await db.execute({ sql: 'SELECT * FROM layaway_plans WHERE id = ?', args: [req.params.id] });
    if (!plan) return res.status(404).json({ error: 'Not found' });
    if (plan.status !== 'active') return res.status(400).json({ error: `This plan is ${plan.status}, not active` });

    const amt = parseFloat(parseFloat(amount).toFixed(2));
    if (!amt || amt <= 0) return res.status(400).json({ error: 'A positive amount is required' });
    const remaining = parseFloat((plan.total - plan.amount_paid).toFixed(2));
    if (amt > remaining + 0.001) return res.status(400).json({ error: `Amount exceeds remaining balance of ${remaining.toFixed(2)}` });

    const transaction_number = await nextNumber(db, 'transactions', 'transaction_number', 'TXN-', 6);
    const payment_number = await nextNumber(db, 'layaway_payments', 'payment_number', 'LWP-', 6);
    const newAmountPaid = parseFloat((plan.amount_paid + amt).toFixed(2));
    const willComplete = newAmountPaid >= plan.total - 0.001;
    const today = new Date().toISOString().slice(0, 10);

    const tx = await db.transaction('write');
    let committed = false;
    try {
      const txResult = await tx.execute({ sql: `INSERT INTO transactions (transaction_number,customer_id,employee_id,salesperson_id,branch_id,drawer_session_id,subtotal,tax_amount,total,payment_method,amount_tendered,change_amount,notes,source) VALUES (?,?,?,${CUSTOMER_SALESPERSON_SQL},?,?,?,?,?,?,?,?,?,?)`, args: [transaction_number, plan.customer_id, employee_id || null, plan.customer_id, plan.branch_id, drawer_session_id || null, amt, 0, amt, payment_method || 'cash', amt, 0, `Layaway payment ${plan.plan_number}`, 'pos'] });
      const payTxId = Number(txResult.lastInsertRowid);
      await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?,?)`, args: [payTxId, null, `Layaway Payment — ${plan.plan_number}`, 'LAYAWAY-PAYMENT', 1, amt, 0, amt] });

      await tx.execute({ sql: `INSERT INTO layaway_payments (plan_id,payment_number,employee_id,branch_id,amount,payment_method,transaction_id,is_deposit,notes) VALUES (?,?,?,?,?,?,?,0,?)`, args: [plan.id, payment_number, employee_id || null, plan.branch_id, amt, payment_method || 'cash', payTxId, notes || null] });

      if (willComplete) {
        const loyaltyPts = Math.floor(plan.total * 0.5);
        await tx.execute({ sql: 'UPDATE customers SET loyalty_points = loyalty_points + ?, total_spent = total_spent + ? WHERE id = ?', args: [loyaltyPts, plan.total, plan.customer_id] });
        await tx.execute({ sql: `UPDATE layaway_plans SET amount_paid = ?, status = 'completed', completed_at = CURRENT_TIMESTAMP, completion_transaction_id = ?, next_due_date = NULL WHERE id = ?`, args: [newAmountPaid, payTxId, plan.id] });
        // Paid off: the sale qualifies — supplier-owned goods become billable now (A4).
        await qualifyLayaway(tx, { plan_id: plan.id, transaction_id: payTxId, day: storeToday() });
      } else {
        const nextDue = addInterval(today, plan.payment_frequency);
        await tx.execute({ sql: `UPDATE layaway_plans SET amount_paid = ?, next_due_date = ? WHERE id = ?`, args: [newAmountPaid, nextDue, plan.id] });
      }

      await tx.commit();
      committed = true;

      const { rows: [updated] } = await db.execute({ sql: detailJoin() + ' WHERE lp.id = ?', args: [plan.id] });
      await attachItemsAndPayments(updated);
      res.json(updated);
    } catch(e) {
      // Once committed, the payment is saved — rolling back a closed transaction
      // throws and would crash the process (unhandled rejection), so only
      // roll back if the commit itself never happened.
      if (!committed) await tx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Cancel ─────────────────────────────────────────────────────────────────

router.patch('/plans/:id/cancel', requirePermission('layaway_cancel'), async (req, res) => {
  try {
    const { reason, employee_id } = req.body;
    const { rows: [plan] } = await db.execute({ sql: 'SELECT * FROM layaway_plans WHERE id = ?', args: [req.params.id] });
    if (!plan) return res.status(404).json({ error: 'Not found' });
    if (plan.status !== 'active') return res.status(400).json({ error: `Cannot cancel a ${plan.status} plan` });

    const { rows: items } = await db.execute({ sql: 'SELECT * FROM layaway_plan_items WHERE plan_id = ?', args: [req.params.id] });

    const feeType = await getSetting('layaway_cancellation_fee_type', 'percent');
    const feeValue = parseFloat(await getSetting('layaway_cancellation_fee_value', 0)) || 0;
    const rawFee = feeType === 'fixed' ? feeValue : parseFloat((plan.amount_paid * feeValue / 100).toFixed(2));
    const forfeited = Math.min(plan.amount_paid, Math.max(0, rawFee));
    const refunded = parseFloat((plan.amount_paid - forfeited).toFixed(2));
    const refundTxNumber = refunded > 0 ? await nextNumber(db, 'transactions', 'transaction_number', 'TXN-', 6) : null;

    const tx = await db.transaction('write');
    let committed = false;
    try {
      for (const item of items) {
        const singles = stockUnits(item.quantity, item.units_per); // a case line returns its singles
        await tx.execute({ sql: 'UPDATE products SET stock_qty = stock_qty + ? WHERE id = ?', args: [singles, item.product_id] });
        if (plan.branch_id) {
          await tx.execute({ sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock, updated_at) VALUES (?, ?, ?, (SELECT min_stock FROM products WHERE id = ?), CURRENT_TIMESTAMP) ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = stock_qty + ?, updated_at = CURRENT_TIMESTAMP`, args: [item.product_id, plan.branch_id, singles, item.product_id, singles] });
          await syncBinQty(tx, item.product_id, plan.branch_id, singles);
          await releaseLayawayItem(tx, { plan_item_id: item.id, product_id: item.product_id, branch_id: plan.branch_id, qty: singles, reference: plan.plan_number, employee_id: employee_id || null });
        }
      }

      if (refunded > 0) {
        const refundResult = await tx.execute({ sql: `INSERT INTO transactions (transaction_number,customer_id,employee_id,salesperson_id,branch_id,subtotal,tax_amount,total,payment_method,amount_tendered,change_amount,notes,source) VALUES (?,?,?,${CUSTOMER_SALESPERSON_SQL},?,?,?,?,?,?,?,?,?)`, args: [refundTxNumber, plan.customer_id, employee_id || null, plan.customer_id, plan.branch_id, -refunded, 0, -refunded, 'refund', 0, 0, `Layaway cancellation refund ${plan.plan_number}`, 'pos'] });
        const refundTxId = Number(refundResult.lastInsertRowid);
        await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?,?)`, args: [refundTxId, null, `Layaway Refund — ${plan.plan_number}`, 'LAYAWAY-REFUND', 1, -refunded, 0, -refunded] });
      }

      await tx.execute({ sql: `UPDATE layaway_plans SET status = 'cancelled', cancellation_reason = ?, cancelled_by = ?, cancelled_at = CURRENT_TIMESTAMP, forfeited_amount = ?, refunded_amount = ? WHERE id = ?`, args: [reason || null, employee_id || null, forfeited, refunded, plan.id] });

      await tx.commit();
      committed = true;

      const { rows: [updated] } = await db.execute({ sql: detailJoin() + ' WHERE lp.id = ?', args: [plan.id] });
      await attachItemsAndPayments(updated);
      res.json(updated);
    } catch(e) {
      // Once committed, the cancellation is saved — rolling back a closed transaction
      // throws and would crash the process (unhandled rejection), so only
      // roll back if the commit itself never happened.
      if (!committed) await tx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Reopen a completed plan ───────────────────────────────────────────────
// A plan completed by mistake (owner's request, 2026-12-09): the payment that
// completed it is refunded from the till and marked reversed, and the plan
// goes back to Active with that amount owing again. The items stay held
// (they were set aside when the plan was made), so nothing moves in stock;
// Cancel Plan works on it afterwards as usual. Anyone who can open Layaway
// can start it; a reason and the PIN of someone with the standalone
// `layaway_reverse` permission are required.

const REOPEN_REFUND_METHODS = ['cash', 'credit_card', 'debit_card', 'check'];

async function layawayReverseAuthorizer(pinValue) {
  const pin = String(pinValue || '').trim();
  if (!pin) return { error: 'A manager must enter their PIN to reopen a completed layaway', code: 'override_required' };
  const { rows } = await db.execute({ sql: 'SELECT e.id, e.first_name, e.last_name, sg.permissions FROM employees e LEFT JOIN security_groups sg ON e.security_group_id = sg.id WHERE e.active = 1 AND e.pin = ?', args: [pin] });
  const who = rows.find(r => { try { return JSON.parse(r.permissions || '{}').layaway_reverse === true; } catch { return false; } });
  return who ? { id: who.id, name: `${who.first_name} ${who.last_name}` } : { error: "That PIN isn't someone who can reopen completed layaways", code: 'override_invalid' };
}

// The till the refund comes out of: the one sent if still open, else the
// person's own open one. Cash needs one, and no more than it holds; other
// methods take the person's drawer if they have one open (so it comes off
// that tender on the drawer report), else none.
async function reopenRefundDrawer({ method, drawerSessionId, employeeId, amount }) {
  let session = null;
  if (drawerSessionId) ({ rows: [session] } = await db.execute({ sql: "SELECT id FROM drawer_sessions WHERE id = ? AND status = 'open'", args: [drawerSessionId] }));
  if (!session && employeeId) {
    const { rows } = await db.execute({ sql: "SELECT id FROM drawer_sessions WHERE employee_id = ? AND status = 'open' ORDER BY opened_at DESC", args: [employeeId] });
    if (rows.length > 1 && method === 'cash') return { error: 'You have more than one cash drawer open. Refund the cash from the POS, on the drawer it comes out of.', code: 'drawer_ambiguous' };
    session = rows[0] || null;
  }
  if (method === 'cash') {
    if (!session) return { error: 'A cash refund comes out of a cash drawer. Open one first, or refund by card or cheque.', code: 'drawer_required' };
    const { loadDrawerSession } = require('../lib/drawerReport');
    const r = (await loadDrawerSession(db, session.id)).report;
    const inDrawer = Math.round((r.float.opening + r.cash_sales - r.payouts_total - r.cash_refunds) * 100) / 100;
    if (amount > inDrawer + 0.001) return { error: `Only ${inDrawer.toFixed(2)} cash is in this drawer — refund by card or cheque instead`, code: 'drawer_short' };
  }
  return { sessionId: session ? session.id : null };
}

// Supplier-owned goods on a paid-off layaway became billable when it was paid
// off; once that's been queued for Books or the month's reconciliation is
// approved, it can't quietly stop being a sale.
async function consignmentReopenBlock(planId) {
  const { rows } = await db.execute({ sql: "SELECT id, agreement_id, qualified_on FROM layaway_lot_allocations WHERE plan_id = ? AND owner = 'consignment' AND qualified_on IS NOT NULL", args: [planId] });
  if (!rows.length) return null;
  const { rows: posted } = await db.execute({ sql: `SELECT 1 FROM consignment_postings WHERE source_key IN (${rows.map(() => '?').join(',')}) LIMIT 1`, args: rows.map(r => `layaway:${r.id}`) });
  if (posted.length) return 'Supplier-owned items on this layaway have already been sent to the accounts as sold, so it can\'t be reopened. Cancel it with a return instead, or ask Finance.';
  const { periodBounds } = require('../lib/consignmentRecon');
  for (const a of rows) {
    const { rows: recons } = await db.execute({ sql: "SELECT recon_number, period FROM consignment_reconciliations WHERE agreement_id = ? AND status = 'approved'", args: [a.agreement_id] });
    const locked = recons.find(r => a.qualified_on <= periodBounds(r.period).last);
    if (locked) return `Supplier-owned items on this layaway were billed on consignment reconciliation ${locked.recon_number}, which is approved, so it can't be reopened.`;
  }
  return null;
}

router.patch('/plans/:id/reopen', requirePermission('layaway'), async (req, res) => {
  try {
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Enter the reason for reopening this layaway', code: 'reason_required' });
    const { rows: [plan] } = await db.execute({ sql: 'SELECT * FROM layaway_plans WHERE id = ?', args: [req.params.id] });
    if (!plan) return res.status(404).json({ error: 'Not found' });
    if (plan.status !== 'completed') return res.status(400).json({ error: `Only a completed layaway can be reopened — this one is ${plan.status}` });

    const authorizer = await layawayReverseAuthorizer(req.body.pin);
    if (authorizer.error) return res.status(403).json({ error: authorizer.error, code: authorizer.code });

    // The payment that completed it: the one on its completion transaction,
    // else (older data) the latest one not reversed.
    const { rows: [payment] } = await db.execute({
      sql: `SELECT * FROM layaway_payments WHERE plan_id = ? AND reversed_at IS NULL
            ORDER BY CASE WHEN transaction_id = ? THEN 0 ELSE 1 END, id DESC LIMIT 1`,
      args: [plan.id, plan.completion_transaction_id || 0],
    });
    if (!payment) return res.status(400).json({ error: 'No payment on this layaway to reverse' });
    if (payment.is_deposit) return res.status(400).json({ error: 'This layaway was paid off with its deposit — cancel it instead of reopening it' });

    const blocked = await consignmentReopenBlock(plan.id);
    if (blocked) return res.status(400).json({ error: blocked, code: 'consignment_billed' });

    const amount = Math.round(Number(payment.amount) * 100) / 100;
    // A payment whose sale was already voided has had its money taken back
    // there — nothing to refund again.
    const { rows: [payTx] } = payment.transaction_id
      ? await db.execute({ sql: 'SELECT id, status FROM transactions WHERE id = ?', args: [payment.transaction_id] })
      : { rows: [] };
    const alreadyVoided = payTx?.status === 'voided';

    const employeeId = req.employee?.id || req.body.employee_id || null;
    let method = null, drawerSessionId = null, refundTxNumber = null;
    if (!alreadyVoided && amount > 0) {
      method = String(req.body.refund_method || '');
      if (!REOPEN_REFUND_METHODS.includes(method)) return res.status(400).json({ error: 'Choose how the payment is refunded: cash, card or cheque', code: 'refund_method_required' });
      const drawer = await reopenRefundDrawer({ method, drawerSessionId: req.body.drawer_session_id, employeeId, amount });
      if (drawer.error) return res.status(400).json({ error: drawer.error, code: drawer.code });
      drawerSessionId = drawer.sessionId;
      refundTxNumber = await nextNumber(db, 'transactions', 'transaction_number', 'TXN-', 6);
    }

    const amountPaidAfter = Math.max(0, Math.round((Number(plan.amount_paid) - amount) * 100) / 100);
    const nextDue = addInterval(storeToday(), plan.payment_frequency);

    const tx = await db.transaction('write');
    let committed = false;
    try {
      let refundTxId = null;
      if (refundTxNumber) {
        const r = await tx.execute({ sql: `INSERT INTO transactions (transaction_number,customer_id,employee_id,salesperson_id,branch_id,drawer_session_id,subtotal,tax_amount,total,payment_method,amount_tendered,change_amount,notes,source) VALUES (?,?,?,${CUSTOMER_SALESPERSON_SQL},?,?,?,?,?,?,?,?,?,?)`, args: [refundTxNumber, plan.customer_id, employeeId, plan.customer_id, plan.branch_id, drawerSessionId, -amount, 0, -amount, method, 0, 0, `Layaway reopened ${plan.plan_number} — refund of ${payment.payment_number}`, 'pos'] });
        refundTxId = Number(r.lastInsertRowid);
        await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?,?)`, args: [refundTxId, null, `Layaway Payment Refund — ${plan.plan_number}`, 'LAYAWAY-REFUND', 1, -amount, 0, -amount] });
      }
      const ins = await tx.execute({ sql: `INSERT INTO layaway_reopenings (plan_id, payment_id, completion_transaction_id, amount, refund_method, refund_transaction_id, drawer_session_id, amount_paid_after, reason, authorized_by, employee_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, args: [plan.id, payment.id, plan.completion_transaction_id || null, amount, method, refundTxId, drawerSessionId, amountPaidAfter, reason, authorizer.id, employeeId] });
      const reopeningId = Number(ins.lastInsertRowid);
      await tx.execute({ sql: 'UPDATE layaway_payments SET reversed_at = CURRENT_TIMESTAMP, reversed_by = ?, reopening_id = ? WHERE id = ?', args: [authorizer.id, reopeningId, payment.id] });
      await tx.execute({ sql: "UPDATE layaway_plans SET status = 'active', amount_paid = ?, completed_at = NULL, completion_transaction_id = NULL, next_due_date = ? WHERE id = ?", args: [amountPaidAfter, nextDue, plan.id] });
      // Take back what completing it added to the customer.
      await tx.execute({ sql: 'UPDATE customers SET loyalty_points = MAX(0, loyalty_points - ?), total_spent = total_spent - ? WHERE id = ?', args: [Math.floor(plan.total * 0.5), plan.total, plan.customer_id] });
      // Not paid off any more: nothing on it is billable to a supplier until it is again.
      await tx.execute({ sql: 'UPDATE layaway_lot_allocations SET qualified_on = NULL, unit_cost = NULL, transaction_id = NULL WHERE plan_id = ?', args: [plan.id] });
      await tx.commit();
      committed = true;

      const { rows: [updated] } = await db.execute({ sql: detailJoin() + ' WHERE lp.id = ?', args: [plan.id] });
      await attachItemsAndPayments(updated);
      res.json({ ...updated, reopened: { amount, refund_method: method, refund_transaction_id: refundTxId, already_voided: alreadyVoided, authorized_by_name: authorizer.name } });
    } catch(e) {
      if (!committed) await tx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
