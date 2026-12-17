// Special Project rental charges (lib/spRentalCharges.js): what returns put
// on a project, adjusting/waiving them, billing them and collecting a bill.
const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { requireAnyPermission, requirePermission, can, canManageRentals } = require('../lib/permissions');
const { runCreditCheck } = require('./customers');
const { docFx, amount: docAmount } = require('../lib/docCurrency');
const sp = require('../lib/spRentalCharges');

const VIEW_KEYS = ['special_projects', 'special_projects_approve', 'rentals_view_agreements', 'pos'];
const NOT_AT_COLLECT = ['credit', 'gift_me', 'store_credit', 'refund'];

const requireCollect = (req, res, next) => {
  if (req.apiKey) return res.status(403).json({ error: 'Not available to API keys' });
  if (!req.employee) return res.status(401).json({ error: 'Authentication required' });
  if (can(req.employee.permissions, 'pos') || canManageRentals(req.employee.permissions)) return next();
  return res.status(403).json({ error: 'Missing permission: pos or rentals' });
};

async function billWithLines(id) {
  const { rows: [bill] } = await db.execute({ sql: `${sp.BILL_SELECT} WHERE b.id = ?`, args: [id] });
  if (!bill) return null;
  const { rows: charges } = await db.execute({
    sql: `SELECT c.*, ra.agreement_number FROM sp_rental_charges c JOIN rental_agreements ra ON ra.id = c.agreement_id WHERE c.bill_id = ? ORDER BY c.id`,
    args: [id],
  });
  bill.charges = charges;
  return bill;
}

// A project's charges: pending, waived and billed, plus its bills.
router.get('/projects/:quoteId', requireAnyPermission(...VIEW_KEYS), async (req, res) => {
  try {
    const { rows: [q] } = await db.execute({ sql: 'SELECT id, quote_number, quote_type, currency, exchange_rate FROM quotations WHERE id = ?', args: [req.params.quoteId] });
    if (!q) return res.status(404).json({ error: 'Project not found' });
    res.json({ project_id: q.id, project_number: q.quote_number, currency: q.currency, exchange_rate: q.exchange_rate, ...(await sp.projectChargesSummary(db, q.id)) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Adjust or waive (amount 0) a charge not yet billed — the project's approvers.
router.patch('/charges/:id', requirePermission('special_projects_approve'), async (req, res) => {
  try {
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Give a reason for the change' });
    let amount = sp.money(req.body.amount);
    if (!(amount >= 0) || !Number.isFinite(Number(req.body.amount))) return res.status(400).json({ error: 'Enter the amount to charge (0 to waive it)' });
    const { rows: [c] } = await db.execute({ sql: 'SELECT * FROM sp_rental_charges WHERE id = ?', args: [req.params.id] });
    if (!c) return res.status(404).json({ error: 'Charge not found' });
    const { rows: [ag] } = await db.execute({ sql: 'SELECT currency, exchange_rate FROM rental_agreements WHERE id = ?', args: [c.agreement_id] });
    const fx = docFx(ag);
    amount = docAmount(amount, fx);
    if (c.status === 'billed') return res.status(400).json({ error: 'This charge is already billed — it can no longer be changed' });
    if (c.original_amount > 0 && amount > c.original_amount + 0.005) return res.status(400).json({ error: `A charge can only be reduced or waived here (it was ${c.original_amount.toFixed(2)})` });
    const status = amount < 0.005 ? 'waived' : 'pending';
    await db.execute({
      sql: 'UPDATE sp_rental_charges SET amount = ?, tax_amount = ?, status = ?, adjusted_by = ?, adjusted_at = CURRENT_TIMESTAMP, adjust_reason = ? WHERE id = ?',
      args: [amount, fx ? docAmount(amount * (Number(c.tax_rate) || 0) / 100, fx) : sp.taxOf(amount, c.tax_rate), status, req.employee.id, reason, c.id],
    });
    res.json({ ok: true, ...(await sp.projectChargesSummary(db, c.quotation_id)) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Bill Now: the pending charges as one invoice, before every item is back.
router.post('/projects/:quoteId/bill', requireAnyPermission('special_projects', 'special_projects_approve'), async (req, res) => {
  let bill;
  const tx = await db.transaction('write');
  try {
    bill = await sp.billProject(tx, Number(req.params.quoteId), { employeeId: req.employee ? req.employee.id : null, how: 'manual' });
    await tx.commit();
  } catch (e) {
    await tx.rollback();
    return res.status(400).json({ error: e.message });
  }
  try {
    if (bill.on_account) { try { await runCreditCheck(bill.customer_id); } catch (e) {} }
    res.json(await billWithLines(bill.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Bills — POS Hold Recall reads status=awaiting_payment.
router.get('/bills', requireAnyPermission(...VIEW_KEYS, 'rentals'), async (req, res) => {
  try {
    const { status, customer_id, quotation_id } = req.query;
    let sql = `${sp.BILL_SELECT} WHERE 1=1`;
    const args = [];
    if (status) { sql += ' AND b.status = ?'; args.push(status); }
    if (customer_id) { sql += ' AND b.customer_id = ?'; args.push(customer_id); }
    if (quotation_id) { sql += ' AND b.quotation_id = ?'; args.push(quotation_id); }
    sql += ' ORDER BY b.billed_at DESC, b.id DESC LIMIT ?';
    args.push(Math.min(500, parseInt(req.query.limit) || 100));
    const { rows } = await db.execute({ sql, args });
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/bills/:id', requireAnyPermission(...VIEW_KEYS, 'rentals'), async (req, res) => {
  try {
    const bill = await billWithLines(req.params.id);
    if (!bill) return res.status(404).json({ error: 'Bill not found' });
    res.json(bill);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// A cashier takes the payment for a bill awaiting payment.
router.post('/bills/:id/collect', requireCollect, async (req, res) => {
  try {
    const { payment_method, amount_tendered, drawer_session_id, tenders } = req.body;
    const bill = await billWithLines(req.params.id);
    if (!bill) return res.status(404).json({ error: 'Bill not found' });
    if (bill.status !== 'awaiting_payment') return res.status(400).json({ error: `${bill.bill_number} is ${bill.status === 'paid' ? 'already paid' : 'on the customer\'s account'} — nothing to collect` });
    const total = sp.money(bill.total);

    if (drawer_session_id && bill.branch_id) {
      const { rows: [ds] } = await db.execute({ sql: `SELECT COALESCE(ds.branch_id, cd.branch_id) AS branch_id, b.name AS branch_name
        FROM drawer_sessions ds LEFT JOIN cash_drawers cd ON cd.id = ds.drawer_id LEFT JOIN branches b ON b.id = COALESCE(ds.branch_id, cd.branch_id) WHERE ds.id = ?`, args: [drawer_session_id] });
      if (ds && ds.branch_id && Number(ds.branch_id) !== Number(bill.branch_id)) {
        return res.status(400).json({ error: `${bill.bill_number} is billed at ${bill.branch_name || 'the project\'s location'} — take the payment at a till there, not ${ds.branch_name || 'this one'}.`, code: 'billing_location' });
      }
    }

    let tenderLegs = null;
    if (Array.isArray(tenders) && tenders.length) {
      if (tenders.some(l => NOT_AT_COLLECT.includes(l.method))) return res.status(400).json({ error: 'Charge Account, Gift Me and store credit can\'t be used for these charges' });
      if (tenders.some(l => !l.method || !(parseFloat(l.amount) > 0))) return res.status(400).json({ error: 'Each split tender needs a payment method and an amount' });
      tenderLegs = tenders.map(l => ({ payment_method: l.method, amount: sp.money(l.amount), approval_code: l.approval_code || null }));
      const legSum = sp.money(tenderLegs.reduce((t, l) => t + l.amount, 0));
      if (Math.abs(legSum - total) > 0.01) return res.status(400).json({ error: `Split tender amounts (${legSum.toFixed(2)}) don't match the amount due (${total.toFixed(2)})` });
    } else if (NOT_AT_COLLECT.includes(payment_method)) {
      return res.status(400).json({ error: 'Charge Account, Gift Me and store credit can\'t be used for these charges' });
    }
    const method = tenderLegs ? (tenderLegs.length > 1 ? 'split' : tenderLegs[0].payment_method) : (payment_method || 'cash');
    const tendered = tenderLegs ? total : sp.money(amount_tendered || total);
    if (!tenderLegs && ['cash', 'check'].includes(method) && tendered + 0.005 < total) return res.status(400).json({ error: `Amount tendered is less than the ${total.toFixed(2)} due` });
    const change = tenderLegs ? 0 : Math.max(0, sp.money(tendered - total));

    let txId;
    const tx = await db.transaction('write');
    try {
      const { rows: [fresh] } = await tx.execute({ sql: 'SELECT status FROM sp_rental_charge_bills WHERE id = ?', args: [bill.id] });
      if (!fresh || fresh.status !== 'awaiting_payment') throw new Error(`${bill.bill_number} was just paid at another till`);
      const project = await sp.projectOf(tx, bill.quotation_id);
      txId = await sp.insertChargesTransaction(tx, {
        bill, charges: bill.charges, project, employeeId: req.employee.id, method, tendered, change,
        drawerSessionId: drawer_session_id || null, approvalCode: tenderLegs && tenderLegs.length === 1 ? tenderLegs[0].approval_code : null,
        tenderLegs,
      });
      await tx.execute({ sql: "UPDATE sp_rental_charge_bills SET status = 'paid', transaction_id = ?, paid_at = CURRENT_TIMESTAMP WHERE id = ?", args: [txId, bill.id] });
      await tx.commit();
    } catch (e) {
      await tx.rollback();
      return res.status(400).json({ error: e.message });
    }
    const { rows: [saved] } = await db.execute({ sql: 'SELECT * FROM transactions WHERE id = ?', args: [txId] });
    res.json(saved);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
