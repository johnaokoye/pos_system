// Customer refund requests — rental deposit refunds paid by bank transfer
// (Finance's rule, 2026-12-01; lib/rentalDeposits.js). Cash refunds of
// J$10,000 or less on a cash / debit card deposit are paid from the office
// till at the rental desk; every other refund is a bank transfer, and that
// goes only through here: Payables raises a request against the customer and
// the rental agreement (with the checkout that took the deposit), someone
// else approves it, and once the transfer is made it's marked paid — which
// records the refund on the agreement (deposit_return_method 'bank_transfer')
// for RetailPOS Books (GET /transactions/rental-deposit-refunds carries the
// Books bank account it came from).
//
// Keys: raise / cancel `payables_requests`, approve / reject standalone
// `payables_approve` (never your own), pay `payables_payments`.
const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { requirePermission, requireAnyPermission, can } = require('../lib/permissions');
const { nextNumber } = require('../lib/nextNumber');
const { resolveApprovalSignature } = require('../lib/signatures');
const { storeToday } = require('../lib/storeTime');
const { depositRefundState, refundMethodFor, checkoutCashOnlySql } = require('../lib/rentalDeposits');

const canView = requireAnyPermission('payables', 'payables_approve');
const LIVE = "('submitted', 'approved')";
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

const SELECT = `SELECT r.*, ra.agreement_number, ra.status AS agreement_status, ra.deposit_total,
    TRIM(COALESCE(NULLIF(c.business_name, ''), COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, ''))) AS customer_name,
    c.customer_number, c.phone AS customer_phone, c.email AS customer_email,
    co.transaction_number AS checkout_transaction_number, co.created_at AS checkout_at, co.payment_method AS checkout_payment_method,
    rq.first_name || ' ' || rq.last_name AS requested_by_name,
    ap.first_name || ' ' || ap.last_name AS approved_by_name,
    rj.first_name || ' ' || rj.last_name AS rejected_by_name,
    cn.first_name || ' ' || cn.last_name AS cancelled_by_name,
    pd.first_name || ' ' || pd.last_name AS paid_by_name,
    ba.name AS bank_account_name, ba.bank_name AS bank_account_bank, ba.last4 AS bank_account_last4
  FROM customer_refund_requests r
  JOIN rental_agreements ra ON ra.id = r.rental_agreement_id
  LEFT JOIN customers c ON c.id = r.customer_id
  LEFT JOIN transactions co ON co.id = r.checkout_transaction_id
  LEFT JOIN employees rq ON rq.id = r.requested_by
  LEFT JOIN employees ap ON ap.id = r.approved_by
  LEFT JOIN employees rj ON rj.id = r.rejected_by
  LEFT JOIN employees cn ON cn.id = r.cancelled_by
  LEFT JOIN employees pd ON pd.id = r.paid_by
  LEFT JOIN ap_bank_accounts ba ON ba.id = r.bank_account_id`;

async function load(id) {
  const { rows: [r] } = await db.execute({ sql: `${SELECT} WHERE r.id = ?`, args: [id] });
  return r || null;
}

// Why a bank transfer refund can't be requested / paid for this agreement now.
function refundProblem(st, { requestId } = {}) {
  if (!st) return 'Rental agreement not found';
  const a = st.agreement;
  if (a.status !== 'returned' || !a.settlement_transaction_id) return 'The rental hasn\'t been returned and settled yet';
  if (st.credit_checkout) return 'This rental was billed to a credit account — its refund went onto the account at return';
  if (!(st.remaining > 0)) return 'Nothing is left to refund on this agreement';
  if (st.method !== 'bank_transfer') return `This refund is paid in cash at the rental desk: ${st.reason}`;
  if (st.request && Number(st.request.id) !== Number(requestId)) return `Request ${st.request.request_number} is already open for this refund`;
  return null;
}

// Refunds owed by bank transfer that have no live request yet. Also polled
// every minute for whoever raises requests (App._notifyRefundsDue):
// last_request_* is the latest rejected / cancelled request, so a refund that
// comes back needing a new one is announced again.
router.get('/due', canView, async (req, res) => {
  try {
    const { rows } = await db.execute({ sql: `SELECT ra.id AS agreement_id, ra.agreement_number, ra.customer_id, ra.deposit_total, ra.returned_at,
        COALESCE(ra.credit_note_amount, 0) AS store_credit, se.total AS settlement_total,
        TRIM(COALESCE(NULLIF(c.business_name, ''), COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, ''))) AS customer_name,
        c.customer_number, c.phone AS customer_phone, b.name AS branch_name,
        ra.checkout_transaction_id, co.transaction_number AS checkout_transaction_number, co.payment_method AS checkout_payment_method,
        ${checkoutCashOnlySql('co')} AS cash_only,
        lr.id AS last_request_id, lr.request_number AS last_request_number, lr.status AS last_request_status
      FROM rental_agreements ra
      JOIN transactions se ON se.id = ra.settlement_transaction_id
      LEFT JOIN transactions co ON co.id = ra.checkout_transaction_id
      LEFT JOIN customers c ON c.id = ra.customer_id
      LEFT JOIN branches b ON b.id = ra.branch_id
      LEFT JOIN customer_refund_requests lr ON lr.id = (SELECT MAX(x.id) FROM customer_refund_requests x WHERE x.rental_agreement_id = ra.id)
      WHERE ra.status = 'returned' AND se.total < 0 AND COALESCE(co.payment_method, '') != 'credit'
        AND (ra.deposit_return_method IS NULL OR ra.deposit_return_method = 'not_applicable')
        AND NOT EXISTS (SELECT 1 FROM customer_refund_requests x WHERE x.rental_agreement_id = ra.id AND x.status IN ${LIVE})
      ORDER BY ra.returned_at, ra.id`, args: [] });
    const out = [];
    for (const a of rows) {
      const remaining = Math.max(0, r2(-a.settlement_total - a.store_credit));
      if (!(remaining > 0)) continue;
      const rule = refundMethodFor({ cashOnly: !!a.cash_only, amount: remaining });
      if (rule.method !== 'bank_transfer') continue;
      out.push({ ...a, refund_due: r2(-a.settlement_total), remaining, reason: rule.reason });
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/inbox', canView, async (req, res) => {
  try {
    const perms = req.employee?.permissions;
    const parts = [];
    const args = [];
    if (can(perms, 'payables_approve')) { parts.push("(r.status = 'submitted' AND COALESCE(r.requested_by, 0) != ?)"); args.push(req.employee?.id || 0); }
    if (can(perms, 'payables_payments')) parts.push("r.status = 'approved'");
    if (!parts.length) return res.json({ count: 0, requests: [] });
    const { rows } = await db.execute({ sql: `${SELECT} WHERE ${parts.join(' OR ')} ORDER BY r.id LIMIT 100`, args });
    res.json({ count: rows.length, requests: rows.map(r => ({ ...r, stage: r.status === 'submitted' ? 'approve' : 'pay' })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/', canView, async (req, res) => {
  try {
    const { status, q } = req.query;
    const where = [];
    const args = [];
    if (status === 'open') where.push(`r.status IN ${LIVE}`);
    else if (status) { where.push('r.status = ?'); args.push(status); }
    if (q) {
      where.push(`(r.request_number LIKE ? OR ra.agreement_number LIKE ? OR c.first_name || ' ' || c.last_name LIKE ? OR c.business_name LIKE ? OR c.customer_number LIKE ? OR r.payee_name LIKE ?)`);
      for (let i = 0; i < 6; i++) args.push(`%${q}%`);
    }
    const { rows } = await db.execute({ sql: `${SELECT}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY r.id DESC LIMIT 500`, args });
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/:id', canView, async (req, res) => {
  try {
    const r = await load(req.params.id);
    if (!r) return res.status(404).json({ error: 'Customer refund request not found' });
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Raise a request: the customer's bank details; the amount is what's left of
// the refund (refund due − store credit), worked out here.
router.post('/', requirePermission('payables_requests'), async (req, res) => {
  try {
    const b = req.body || {};
    const st = await depositRefundState(db, b.rental_agreement_id);
    const problem = refundProblem(st);
    if (problem) return res.status(400).json({ error: problem });
    const clean = k => String(b[k] || '').trim();
    if (!clean('payee_name')) return res.status(400).json({ error: 'Enter the name on the customer\'s bank account' });
    if (!clean('bank_name')) return res.status(400).json({ error: 'Enter the customer\'s bank' });
    if (!clean('account_number')) return res.status(400).json({ error: 'Enter the customer\'s bank account number' });
    const a = st.agreement;
    const tx = await db.transaction('write');
    let id;
    try {
      const { rows: [live] } = await tx.execute({ sql: `SELECT request_number FROM customer_refund_requests WHERE rental_agreement_id = ? AND status IN ${LIVE}`, args: [a.id] });
      if (live) { await tx.rollback(); return res.status(409).json({ error: `Request ${live.request_number} is already open for this refund` }); }
      const number = await nextNumber(tx, 'customer_refund_requests', 'request_number', 'CRR-', 6);
      const r = await tx.execute({ sql: `INSERT INTO customer_refund_requests (request_number, customer_id, rental_agreement_id, checkout_transaction_id, amount,
          payee_name, bank_name, bank_branch, account_number, account_type, notes, status, requested_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?, 'submitted', ?)`,
        args: [number, a.customer_id || null, a.id, a.checkout_transaction_id || null, st.remaining,
          clean('payee_name'), clean('bank_name'), clean('bank_branch') || null, clean('account_number'), clean('account_type') || null, clean('notes') || null,
          req.employee?.id || null] });
      id = Number(r.lastInsertRowid);
      await tx.commit();
    } catch (e) { try { await tx.rollback(); } catch (_) {} throw e; }
    res.json(await load(id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/:id/approve', requirePermission('payables_approve'), async (req, res) => {
  try {
    const r = await load(req.params.id);
    if (!r) return res.status(404).json({ error: 'Customer refund request not found' });
    if (r.status !== 'submitted') return res.status(400).json({ error: `Only a request awaiting approval can be approved (this one is ${r.status})` });
    const me = req.employee?.id || null;
    if (me && Number(r.requested_by) === Number(me)) return res.status(403).json({ error: 'You raised this request, so someone else has to approve it' });
    const st = await depositRefundState(db, r.rental_agreement_id);
    const problem = refundProblem(st, { requestId: r.id });
    if (problem) return res.status(400).json({ error: `${problem} — reject or cancel the request instead` });
    if (Math.abs(st.remaining - r.amount) > 0.005) return res.status(400).json({ error: `The refund left is now ${st.remaining.toFixed(2)}, not ${r.amount.toFixed(2)} — cancel this request and raise a new one` });
    let sig;
    try { sig = await resolveApprovalSignature(db, me, req.body.signature); }
    catch (e) { return res.status(e.status || 500).json({ error: e.message, code: e.code }); }
    const u = await db.execute({ sql: "UPDATE customer_refund_requests SET status = 'approved', approved_by = ?, approved_at = CURRENT_TIMESTAMP, approval_signature = ? WHERE id = ? AND status = 'submitted'", args: [me, sig, r.id] });
    if (!u.rowsAffected) return res.status(409).json({ error: 'This request changed while you were approving it — reopen it and try again' });
    res.json(await load(r.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/:id/reject', requirePermission('payables_approve'), async (req, res) => {
  try {
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Give a reason for rejecting it' });
    const u = await db.execute({ sql: "UPDATE customer_refund_requests SET status = 'rejected', rejected_by = ?, rejected_at = CURRENT_TIMESTAMP, rejection_reason = ? WHERE id = ? AND status = 'submitted'", args: [req.employee?.id || null, reason, req.params.id] });
    if (!u.rowsAffected) return res.status(400).json({ error: 'Only a request awaiting approval can be rejected' });
    res.json(await load(req.params.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/:id/cancel', requirePermission('payables_requests'), async (req, res) => {
  try {
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Give a reason for cancelling it' });
    const u = await db.execute({ sql: `UPDATE customer_refund_requests SET status = 'cancelled', cancelled_by = ?, cancelled_at = CURRENT_TIMESTAMP, cancel_reason = ? WHERE id = ? AND status IN ${LIVE}`, args: [req.employee?.id || null, reason, req.params.id] });
    if (!u.rowsAffected) return res.status(400).json({ error: 'Only a request that hasn\'t been paid can be cancelled' });
    res.json(await load(req.params.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// The transfer was made: which Books bank account it came from, the date and
// the bank's reference. Records the refund on the rental agreement.
router.post('/:id/pay', requirePermission('payables_payments'), async (req, res) => {
  try {
    const r = await load(req.params.id);
    if (!r) return res.status(404).json({ error: 'Customer refund request not found' });
    if (r.status !== 'approved') return res.status(400).json({ error: `Only an approved request can be paid (this one is ${r.status})` });
    const { bank_account_id } = req.body;
    const reference = String(req.body.reference || '').trim();
    const date = String(req.body.payment_date || '').trim() || storeToday();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return res.status(400).json({ error: 'The payment date is not a valid date' });
    if (date > storeToday()) return res.status(400).json({ error: 'The payment date can\'t be in the future' });
    if (!reference) return res.status(400).json({ error: 'Enter the bank transfer reference' });
    const { rows: [bank] } = await db.execute({ sql: 'SELECT * FROM ap_bank_accounts WHERE id = ? AND active = 1', args: [bank_account_id || 0] });
    if (!bank) return res.status(400).json({ error: 'Choose the bank account the transfer was paid from' });
    const st = await depositRefundState(db, r.rental_agreement_id);
    const problem = refundProblem(st, { requestId: r.id });
    if (problem) return res.status(400).json({ error: problem });
    if (Math.abs(st.remaining - r.amount) > 0.005) return res.status(400).json({ error: `The refund left is now ${st.remaining.toFixed(2)}, not ${r.amount.toFixed(2)} — cancel this request and raise a new one` });

    const me = req.employee?.id || null;
    const tx = await db.transaction('write');
    let committed = false;
    try {
      const u = await tx.execute({ sql: `UPDATE customer_refund_requests SET status = 'paid', paid_by = ?, paid_at = CURRENT_TIMESTAMP, payment_date = ?, bank_account_id = ?, payment_reference = ?
        WHERE id = ? AND status = 'approved'`, args: [me, date, bank.id, reference, r.id] });
      if (!u.rowsAffected) { await tx.rollback(); return res.status(409).json({ error: 'This request changed while you were paying it — reopen it and try again' }); }
      const a = await tx.execute({ sql: `UPDATE rental_agreements SET deposit_return_method = 'bank_transfer', deposit_return_amount = ?, deposit_return_reference = ?,
          deposit_return_notes = ?, deposit_return_drawer_session_id = NULL, deposit_return_recorded_by = ?, deposit_return_recorded_at = CURRENT_TIMESTAMP
        WHERE id = ? AND (deposit_return_method IS NULL OR deposit_return_method = 'not_applicable') AND COALESCE(credit_note_amount, 0) = ?`,
        args: [r.amount, reference, `Paid by bank transfer — Payables request ${r.request_number}`, me, r.rental_agreement_id, Number(st.agreement.credit_note_amount) || 0] });
      if (!a.rowsAffected) { await tx.rollback(); return res.status(409).json({ error: 'The refund on this rental changed while you were paying it — reopen it and try again' }); }
      await tx.commit();
      committed = true;
    } catch (e) { if (!committed) { try { await tx.rollback(); } catch (_) {} } throw e; }
    res.json(await load(r.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
