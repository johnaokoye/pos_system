// Emails Payables when a rental deposit refund has to be requested by bank
// transfer (owner's request, 2026-12-23) — the email side of the POS notice
// (App._notifyRefundsDue). Goes to settings.payables_refund_email (Settings →
// Email; blank = off), one email listing every refund not emailed yet, so
// turning it on sends what's already outstanding once.
//
// refund_due_emails keeps one row per refund and the request that last fell
// through (after_request_id, 0 = none yet): a rejected or cancelled request
// is emailed again. A failed send is tried again after RETRY_MINUTES.
const { checkoutCashOnlySql, refundMethodFor } = require('./rentalDeposits');

const RETRY_MINUTES = 30;
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
let running = false;

// Refunds owed by bank transfer that have no live request (GET
// /payables/customer-refunds/due). last_request_* is the latest rejected /
// cancelled request, so a refund that needs a new one is announced again.
async function dueRefunds(db) {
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
      AND NOT EXISTS (SELECT 1 FROM customer_refund_requests x WHERE x.rental_agreement_id = ra.id AND x.status IN ('submitted', 'approved'))
    ORDER BY ra.returned_at, ra.id`, args: [] });
  const out = [];
  for (const a of rows) {
    const remaining = Math.max(0, r2(-a.settlement_total - a.store_credit));
    if (!(remaining > 0)) continue;
    const rule = refundMethodFor({ cashOnly: !!a.cash_only, amount: remaining });
    if (rule.method !== 'bank_transfer') continue;
    out.push({ ...a, refund_due: r2(-a.settlement_total), remaining, reason: rule.reason });
  }
  return out;
}

// One pass (server.js, every 5 minutes; POST .../email-due with force, which
// doesn't wait to retry a failed one). Returns { sent, to } | { skipped } | { error }.
async function runRefundDueEmails(db, { force = false } = {}) {
  if (running) return { skipped: 'running', sent: 0 };
  running = true;
  try {
    const { rows: [setting] } = await db.execute({ sql: "SELECT value FROM settings WHERE key = 'payables_refund_email'", args: [] });
    const to = String(setting?.value || '').split(/[,;]/).map(x => x.trim()).filter(Boolean).join(', ');
    if (!to) return { skipped: 'disabled', sent: 0 };
    const due = await dueRefunds(db);
    if (!due.length) return { sent: 0, to };
    const { rows: log } = await db.execute({ sql: `SELECT agreement_id, after_request_id, status, last_attempt_at > datetime('now', '-${RETRY_MINUTES} minutes') AS recent FROM refund_due_emails`, args: [] });
    const done = new Set(log.filter(l => l.status === 'sent' || (l.recent && !force)).map(l => `${l.agreement_id}:${l.after_request_id}`));
    const fresh = due.filter(d => !done.has(`${d.agreement_id}:${d.last_request_id || 0}`));
    if (!fresh.length) return { sent: 0, to };
    let error = null;
    try { await require('../routes/email').sendRefundsDueEmail({ to, refunds: fresh }); }
    catch (e) { error = e.message || 'Email failed'; }
    for (const d of fresh) {
      await db.execute({ sql: `INSERT INTO refund_due_emails (agreement_id, after_request_id, status, sent_to, error) VALUES (?,?,?,?,?)
          ON CONFLICT(agreement_id, after_request_id) DO UPDATE SET status = excluded.status, sent_to = excluded.sent_to, error = excluded.error,
            attempts = attempts + 1, last_attempt_at = CURRENT_TIMESTAMP`,
        args: [d.agreement_id, d.last_request_id || 0, error ? 'failed' : 'sent', to, error] });
    }
    return error ? { error, sent: 0, to } : { sent: fresh.length, to };
  } finally { running = false; }
}

module.exports = { dueRefunds, runRefundDueEmails };
