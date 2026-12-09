// The layaway behind a transaction, for its receipt/invoice: a layaway
// deposit, installment or cancellation refund is posted as one money line
// ("Layaway Deposit — 2 item(s)"), so the printout adds the plan's items and
// where the plan stood after this payment.
const { db } = require('../database');

async function layawayForTransaction(txId) {
  const { rows: [pay] } = await db.execute({ sql: 'SELECT id, plan_id, is_deposit FROM layaway_payments WHERE transaction_id = ? ORDER BY id LIMIT 1', args: [txId] });
  let planId = pay?.plan_id;
  let kind = pay ? (pay.is_deposit ? 'deposit' : 'payment') : null;
  // The refund of the payment that completed a plan later reopened
  // (PATCH /layaway/plans/:id/reopen).
  const { rows: [reopen] } = planId ? { rows: [] } : await db.execute({ sql: 'SELECT plan_id, amount, amount_paid_after FROM layaway_reopenings WHERE refund_transaction_id = ?', args: [txId] });
  if (reopen) { planId = reopen.plan_id; kind = 'reopen_refund'; }
  if (!planId) {
    // A cancellation refund isn't a layaway_payments row: its note names the plan.
    const { rows: [t] } = await db.execute({ sql: 'SELECT notes FROM transactions WHERE id = ?', args: [txId] });
    const m = String(t?.notes || '').match(/^Layaway cancellation refund (\S+)$/);
    if (!m) return null;
    const { rows: [p] } = await db.execute({ sql: 'SELECT id FROM layaway_plans WHERE plan_number = ?', args: [m[1]] });
    if (!p) return null;
    planId = p.id;
    kind = 'refund';
  }
  const { rows: [plan] } = await db.execute({ sql: 'SELECT id, plan_number, status, total, amount_paid, completion_transaction_id, refunded_amount, forfeited_amount FROM layaway_plans WHERE id = ?', args: [planId] });
  if (!plan) return null;
  const { rows: items } = await db.execute({ sql: 'SELECT sku, product_name, quantity, unit_price, line_total FROM layaway_plan_items WHERE plan_id = ? ORDER BY id', args: [planId] });
  // Paid as of this payment, not today — a reprint of the deposit shows the balance then.
  // A payment reversed by a reopening stops counting after it, but a reprint
  // of that payment itself still shows the plan as it was then.
  const paid = pay
    ? (await db.execute({ sql: 'SELECT COALESCE(SUM(amount), 0) AS paid FROM layaway_payments WHERE plan_id = ? AND id <= ? AND (reversed_at IS NULL OR id = ?)', args: [planId, pay.id, pay.id] })).rows[0].paid
    : reopen ? reopen.amount_paid_after : plan.amount_paid;
  const total = Number(plan.total) || 0;
  return {
    plan_id: plan.id,
    plan_number: plan.plan_number,
    kind,
    total,
    paid_to_date: Number(paid) || 0,
    balance: kind === 'refund' ? 0 : Math.max(0, Math.round((total - paid) * 100) / 100),
    completed: plan.completion_transaction_id === Number(txId),
    refund_amount: reopen ? Number(reopen.amount) || 0 : null,
    refunded_amount: plan.refunded_amount,
    forfeited_amount: plan.forfeited_amount,
    items,
  };
}

module.exports = { layawayForTransaction };
