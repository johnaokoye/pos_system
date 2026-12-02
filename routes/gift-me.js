// Gift Me reimbursement (lib/giftMe.js has the tender side): what Gift Me owes
// us for the Gift Me amounts taken at the POS, gathered into claims.
//
//   unclaimed tenders ──POST /claims──▶ draft ──submit──▶ submitted ──settle──▶ settled
//                                         │  (remove a tender)    │
//                                         └──────── cancel ◀───────┘  (tenders back to unclaimed)
//
// A tender whose sale is voided isn't owed: it's never put on a claim, a draft
// leaves it out when submitted, and on a submitted claim it's shown as voided
// after it was claimed and comes off what's expected. Settling records what
// Gift Me paid, when, its reference and (optionally) the Books bank account it
// went into; anything short of what's expected is their fee / short-pay and
// needs a note. All of it needs accounts_gift_me (an Accounts sub-key).
const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { requirePermission } = require('../lib/permissions');
const { nextNumber } = require('../lib/nextNumber');
const { storeOffsetModifier, storeToday } = require('../lib/storeTime');

const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const canGiftMe = requirePermission('accounts_gift_me');

const TENDER_SELECT = `SELECT g.id, g.transaction_id, g.card_number, g.reference, g.amount, g.branch_id, g.employee_id, g.drawer_session_id, g.claim_id, g.created_at,
    date(g.created_at, ?) as sale_day,
    t.transaction_number, t.status as sale_status, t.voided_at, (t.status = 'voided') as voided,
    b.name as branch_name, e.first_name || ' ' || e.last_name as cashier_name,
    cu.first_name || ' ' || cu.last_name as customer_name,
    c.claim_number, c.status as claim_status
  FROM gift_me_tenders g
  JOIN transactions t ON t.id = g.transaction_id
  LEFT JOIN branches b ON b.id = g.branch_id
  LEFT JOIN employees e ON e.id = g.employee_id
  LEFT JOIN customers cu ON cu.id = t.customer_id
  LEFT JOIN gift_me_claims c ON c.id = g.claim_id`;

function badRequest(message) { return Object.assign(new Error(message), { status: 400 }); }

// Owed = on no claim and not voided.
router.get('/tenders', canGiftMe, async (req, res) => {
  try {
    const { status = 'unclaimed', start, end, branch_id, q, claim_id, summary_only } = req.query;
    const mod = storeOffsetModifier();
    let sql = `${TENDER_SELECT} WHERE 1=1`;
    const args = [mod];
    if (claim_id) { sql += ' AND g.claim_id = ?'; args.push(claim_id); }
    else if (status === 'unclaimed') sql += " AND g.claim_id IS NULL AND t.status != 'voided'";
    else if (status === 'claimed') sql += ' AND g.claim_id IS NOT NULL';
    else if (status === 'voided') sql += " AND t.status = 'voided'";
    if (start) { sql += ' AND date(g.created_at, ?) >= ?'; args.push(mod, start); }
    if (end) { sql += ' AND date(g.created_at, ?) <= ?'; args.push(mod, end); }
    if (branch_id) { sql += ' AND g.branch_id = ?'; args.push(branch_id); }
    if (q) {
      const like = `%${String(q).trim()}%`;
      sql += " AND (g.card_number LIKE ? OR t.transaction_number LIKE ? OR COALESCE(g.reference, '') LIKE ? OR COALESCE(c.claim_number, '') LIKE ?)";
      args.push(like.replace(/[\s-]/g, '').toUpperCase(), like, like, like);
    }
    sql += ' ORDER BY g.created_at DESC, g.id DESC LIMIT 2000';
    const { rows } = summary_only ? { rows: [] } : await db.execute({ sql, args });
    const { rows: [sum] } = await db.execute({ sql: `SELECT
        COALESCE(SUM(CASE WHEN g.claim_id IS NULL AND t.status != 'voided' THEN g.amount END), 0) as unclaimed_amount,
        COUNT(CASE WHEN g.claim_id IS NULL AND t.status != 'voided' THEN 1 END) as unclaimed_count,
        COALESCE(SUM(CASE WHEN c.status = 'draft' AND t.status != 'voided' THEN g.amount END), 0) as draft_amount,
        COALESCE(SUM(CASE WHEN c.status = 'submitted' AND t.status != 'voided' THEN g.amount END), 0) as submitted_amount
      FROM gift_me_tenders g JOIN transactions t ON t.id = g.transaction_id LEFT JOIN gift_me_claims c ON c.id = g.claim_id`, args: [] });
    res.json({ tenders: rows, summary: { unclaimed_amount: round2(sum.unclaimed_amount), unclaimed_count: Number(sum.unclaimed_count), draft_amount: round2(sum.draft_amount), submitted_amount: round2(sum.submitted_amount) } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const CLAIM_SELECT = `SELECT c.*, b.name as branch_name,
    cb.first_name || ' ' || cb.last_name as created_by_name,
    sb.first_name || ' ' || sb.last_name as submitted_by_name,
    st.first_name || ' ' || st.last_name as settled_by_name,
    xb.first_name || ' ' || xb.last_name as cancelled_by_name,
    ba.name as bank_account_name,
    (SELECT COALESCE(SUM(g.amount), 0) FROM gift_me_tenders g JOIN transactions t ON t.id = g.transaction_id WHERE g.claim_id = c.id AND t.status != 'voided') as live_amount,
    (SELECT COUNT(*) FROM gift_me_tenders g JOIN transactions t ON t.id = g.transaction_id WHERE g.claim_id = c.id AND t.status != 'voided') as live_count,
    (SELECT COALESCE(SUM(g.amount), 0) FROM gift_me_tenders g JOIN transactions t ON t.id = g.transaction_id WHERE g.claim_id = c.id AND t.status = 'voided') as voided_amount
  FROM gift_me_claims c
  LEFT JOIN branches b ON b.id = c.branch_id
  LEFT JOIN employees cb ON cb.id = c.created_by
  LEFT JOIN employees sb ON sb.id = c.submitted_by
  LEFT JOIN employees st ON st.id = c.settled_by
  LEFT JOIN employees xb ON xb.id = c.cancelled_by
  LEFT JOIN ap_bank_accounts ba ON ba.id = c.bank_account_id`;

// What Gift Me should pay: the live (not voided) tenders on it. Once
// submitted that's the claimed figure less any voided since.
function decorateClaim(c) {
  c.live_amount = round2(c.live_amount);
  c.voided_amount = round2(c.voided_amount);
  c.expected_amount = c.live_amount;
  return c;
}

async function loadClaim(executor, id) {
  const { rows: [c] } = await executor.execute({ sql: `${CLAIM_SELECT} WHERE c.id = ?`, args: [id] });
  if (!c) return null;
  decorateClaim(c);
  const { rows } = await executor.execute({ sql: `${TENDER_SELECT} WHERE g.claim_id = ? ORDER BY g.created_at, g.id`, args: [storeOffsetModifier(), id] });
  c.tenders = rows;
  return c;
}

// RetailPOS Books' bank accounts (ap_bank_accounts), for "Paid into".
router.get('/bank-accounts', canGiftMe, async (req, res) => {
  try {
    const { rows } = await db.execute({ sql: 'SELECT id, name, bank_name, last4, currency FROM ap_bank_accounts WHERE active = 1 ORDER BY currency, name', args: [] });
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/claims', canGiftMe, async (req, res) => {
  try {
    const { status } = req.query;
    let sql = `${CLAIM_SELECT} WHERE 1=1`;
    const args = [];
    if (status) { sql += ' AND c.status = ?'; args.push(status); }
    sql += ' ORDER BY c.id DESC LIMIT 500';
    const { rows } = await db.execute({ sql, args });
    res.json(rows.map(decorateClaim));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/claims/:id', canGiftMe, async (req, res) => {
  try {
    const c = await loadClaim(db, req.params.id);
    if (!c) return res.status(404).json({ error: 'Claim not found' });
    res.json(c);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// A draft claim of every unclaimed, unvoided tender taken up to `end` (store
// day, default today), from `start` if given, at `branch_id` if given.
router.post('/claims', canGiftMe, async (req, res) => {
  const { start, end, branch_id, notes } = req.body || {};
  const last = end || storeToday();
  if (!DAY_RE.test(last) || (start && !DAY_RE.test(start))) return res.status(400).json({ error: 'Dates must be YYYY-MM-DD' });
  if (start && start > last) return res.status(400).json({ error: 'The start date is after the end date' });
  if (last > storeToday()) return res.status(400).json({ error: "The claim can't run past today" });
  const tx = await db.transaction('write');
  try {
    const mod = storeOffsetModifier();
    let where = "g.claim_id IS NULL AND date(g.created_at, ?) <= ? AND g.transaction_id IN (SELECT id FROM transactions WHERE status != 'voided')";
    const args = [mod, last];
    if (start) { where += ' AND date(g.created_at, ?) >= ?'; args.push(mod, start); }
    if (branch_id) { where += ' AND g.branch_id = ?'; args.push(branch_id); }
    const { rows: [found] } = await tx.execute({ sql: `SELECT COUNT(*) as n FROM gift_me_tenders g WHERE ${where}`, args });
    if (!Number(found.n)) throw badRequest('No unclaimed Gift Me tenders in that period');
    const claimNumber = await nextNumber(tx, 'gift_me_claims', 'claim_number', 'GMC-', 6);
    const r = await tx.execute({ sql: 'INSERT INTO gift_me_claims (claim_number, period_start, period_end, branch_id, notes, created_by) VALUES (?,?,?,?,?,?)', args: [claimNumber, start || null, last, branch_id || null, notes ? String(notes).trim() : null, req.employee?.id || null] });
    const id = Number(r.lastInsertRowid);
    await tx.execute({ sql: `UPDATE gift_me_tenders SET claim_id = ? WHERE id IN (SELECT g.id FROM gift_me_tenders g WHERE ${where})`, args: [id, ...args] });
    await tx.commit();
    res.status(201).json(await loadClaim(db, id));
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    res.status(e.status || 500).json({ error: e.message });
  }
});

async function claimFor(executor, id, statuses) {
  const { rows: [c] } = await executor.execute({ sql: 'SELECT * FROM gift_me_claims WHERE id = ?', args: [id] });
  if (!c) throw Object.assign(new Error('Claim not found'), { status: 404 });
  if (!statuses.includes(c.status)) throw badRequest(`This claim is ${c.status}`);
  return c;
}

// Take one tender off a draft (e.g. Gift Me disputes it): it's unclaimed again.
router.delete('/claims/:id/tenders/:tenderId', canGiftMe, async (req, res) => {
  try {
    await claimFor(db, req.params.id, ['draft']);
    const r = await db.execute({ sql: 'UPDATE gift_me_tenders SET claim_id = NULL WHERE id = ? AND claim_id = ?', args: [req.params.tenderId, req.params.id] });
    if (!r.rowsAffected) return res.status(404).json({ error: "That tender isn't on this claim" });
    res.json(await loadClaim(db, req.params.id));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Sent to Gift Me: voided sales come off, the amount is fixed. `reference`
// = Gift Me's batch / invoice number, if they give one.
router.post('/claims/:id/submit', canGiftMe, async (req, res) => {
  const tx = await db.transaction('write');
  try {
    await claimFor(tx, req.params.id, ['draft']);
    await tx.execute({ sql: "UPDATE gift_me_tenders SET claim_id = NULL WHERE claim_id = ? AND transaction_id IN (SELECT id FROM transactions WHERE status = 'voided')", args: [req.params.id] });
    const { rows: [t] } = await tx.execute({ sql: 'SELECT COUNT(*) as n, COALESCE(SUM(amount), 0) as amount FROM gift_me_tenders WHERE claim_id = ?', args: [req.params.id] });
    if (!Number(t.n)) throw badRequest('Nothing is left on this claim to submit — cancel it');
    const reference = req.body?.reference ? String(req.body.reference).trim() : null;
    await tx.execute({ sql: "UPDATE gift_me_claims SET status = 'submitted', claimed_amount = ?, tender_count = ?, submitted_by = ?, submitted_at = CURRENT_TIMESTAMP, submitted_reference = ? WHERE id = ?", args: [round2(t.amount), Number(t.n), req.employee?.id || null, reference, req.params.id] });
    await tx.commit();
    res.json(await loadClaim(db, req.params.id));
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Gift Me paid: `received_amount`, `received_date` (store day, not future),
// `reference` (their payment / bank reference), optional `bank_account_id`
// (a RetailPOS Books bank account). Less than expected = fee / short-pay,
// which needs a `note`; more than expected is refused.
router.post('/claims/:id/settle', canGiftMe, async (req, res) => {
  const { received_amount, received_date, reference, bank_account_id, note } = req.body || {};
  const tx = await db.transaction('write');
  try {
    await claimFor(tx, req.params.id, ['submitted']);
    const claim = await loadClaim(tx, req.params.id);
    const received = round2(received_amount);
    if (!(received >= 0) || received_amount === '' || received_amount == null) throw badRequest('Enter the amount Gift Me paid');
    const day = received_date || storeToday();
    if (!DAY_RE.test(day)) throw badRequest('The date received must be YYYY-MM-DD');
    if (day > storeToday()) throw badRequest("The date received can't be in the future");
    if (received - claim.expected_amount > 0.005) throw badRequest(`Gift Me paid more than this claim is owed (${claim.expected_amount.toFixed(2)}) — check the amount`);
    const fee = round2(claim.expected_amount - received);
    const settleNote = note ? String(note).trim() : '';
    if (fee > 0.005 && !settleNote) throw badRequest(`Gift Me paid ${fee.toFixed(2)} less than owed — add a note (e.g. their commission)`);
    if (bank_account_id) {
      const { rows: [bank] } = await tx.execute({ sql: 'SELECT id FROM ap_bank_accounts WHERE id = ? AND active = 1', args: [bank_account_id] });
      if (!bank) throw badRequest('Pick an active bank account');
    }
    await tx.execute({ sql: "UPDATE gift_me_claims SET status = 'settled', received_amount = ?, fee_amount = ?, received_date = ?, received_reference = ?, bank_account_id = ?, settle_note = ?, settled_by = ?, settled_at = CURRENT_TIMESTAMP WHERE id = ?", args: [received, fee, day, reference ? String(reference).trim() : null, bank_account_id || null, settleNote || null, req.employee?.id || null, req.params.id] });
    await tx.commit();
    res.json(await loadClaim(db, req.params.id));
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Draft or submitted (e.g. Gift Me rejected the batch): its tenders are
// unclaimed again. Reason required.
router.post('/claims/:id/cancel', canGiftMe, async (req, res) => {
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'Give a reason for cancelling the claim' });
  const tx = await db.transaction('write');
  try {
    await claimFor(tx, req.params.id, ['draft', 'submitted']);
    await tx.execute({ sql: 'UPDATE gift_me_tenders SET claim_id = NULL WHERE claim_id = ?', args: [req.params.id] });
    await tx.execute({ sql: "UPDATE gift_me_claims SET status = 'cancelled', cancelled_by = ?, cancelled_at = CURRENT_TIMESTAMP, cancel_reason = ? WHERE id = ?", args: [req.employee?.id || null, reason, req.params.id] });
    await tx.commit();
    res.json(await loadClaim(db, req.params.id));
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    res.status(e.status || 500).json({ error: e.message });
  }
});

module.exports = router;
