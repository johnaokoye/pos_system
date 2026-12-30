const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { storeTodaySql } = require('../lib/storeTime');
const { CUSTOMER_SALESPERSON_SQL, RENTAL_ARRANGER_SQL } = require('../lib/salesCredit');
const { getOutstandingQty, getOutOfServiceQty } = require('../lib/rentalAvailability');
const { onlineRentalAvailability, parseRange } = require('../lib/rentalOnlineAvailability');
const { blockedMessage, creditLimitError } = require('../lib/creditBlock');
const { depositWaiver, isCreditCustomerType, getBranchStock, feeFor, blendedFeePerUnit, checkAvailability, parseDbTime, buildRentalLines, insertPendingAgreement, assertRentalCustomerEligible, assertNoUnpaidRentalReturns, dueDateTime, rentalDiscount, rentalTaxAfterDiscount, attachRateBasis, rentalWindow, rateLineOf } = require('../lib/rentals');
const { checkoutCashOnlySql, refundMethodFor, depositRefundState } = require('../lib/rentalDeposits');
// The live Payables bank-transfer request for an agreement's deposit refund.
const REFUND_REQUEST_COLS = `(SELECT crr.request_number FROM customer_refund_requests crr WHERE crr.rental_agreement_id = ra.id AND crr.status IN ('submitted','approved') ORDER BY crr.id DESC LIMIT 1) as refund_request_number,
      (SELECT crr.status FROM customer_refund_requests crr WHERE crr.rental_agreement_id = ra.id AND crr.status IN ('submitted','approved') ORDER BY crr.id DESC LIMIT 1) as refund_request_status`;
const docCurrency = require('../lib/docCurrency');
const { allocateTicketDiscount } = require('../lib/ticketDiscount');
const { ratePlanError } = require('../lib/rentalPricing');
const { requirePermission, requireAnyPermission, requireAuth, can, canManageRentals, requireRentalsManage, requireRentalDeposits } = require('../lib/permissions');
const { runCreditCheck } = require('./customers');
const { nextNumber } = require('../lib/nextNumber');
const { calcRentalCommission } = require('./commissions');
const { logActivity } = require('./crm');
const fleethub = require('../lib/fleethub');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { cloudUpload } = require('../lib/cloudinary');
const { loadClosedDaySettings, closedDayGrace, zonedTimeToUtc } = require('../lib/closedDays');
const { rentalBookingBranch, rentalIssueBranchError } = require('../lib/branchStock');
const spCharges = require('../lib/spRentalCharges');

// Where a rental's sales are recorded and paid: its sales location, which
// differs from branch_id when the equipment is at another location, e.g. the
// rental yard (rentalBookingBranch in lib/branchStock.js).
const salesBranchOf = agreement => agreement.sales_branch_id || agreement.branch_id || null;

// A yard rental is paid at a till at its sales location: refuses a drawer
// session anywhere else. Nothing to check for a store rental or no till.
async function billingDrawerError(agreement, drawerSessionId) {
  const salesBranch = salesBranchOf(agreement);
  if (!drawerSessionId || !salesBranch || Number(salesBranch) === Number(agreement.branch_id)) return null;
  const { rows: [ds] } = await db.execute({ sql: `SELECT COALESCE(ds.branch_id, cd.branch_id) AS branch_id, b.name AS branch_name
    FROM drawer_sessions ds LEFT JOIN cash_drawers cd ON cd.id = ds.drawer_id LEFT JOIN branches b ON b.id = COALESCE(ds.branch_id, cd.branch_id) WHERE ds.id = ?`, args: [drawerSessionId] });
  if (!ds || !ds.branch_id || Number(ds.branch_id) === Number(salesBranch)) return null;
  const { rows: [sb] } = await db.execute({ sql: 'SELECT name FROM branches WHERE id = ?', args: [salesBranch] });
  return `${agreement.agreement_number} is billed at ${sb ? sb.name : 'its sales location'} — take the payment at a till there, not ${ds.branch_name || 'this one'}.`;
}

const localPoAttachmentDir = path.join(__dirname, '../uploads/rental-po-attachments');

const uploadPoAttachment = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['application/pdf','image/jpeg','image/png','image/gif','image/webp'];
    cb(null, allowed.includes(file.mimetype));
  },
});

// A canvas signature pad already gives us a base64 PNG client-side, so this
// skips multer/multipart entirely — same cloudUpload-or-local-disk fallback
// routes/customers.js's ID-scan upload uses, just fed a decoded Buffer
// instead of req.file.buffer. Shared by three call sites here (customer's
// signature at issue, the guard's at issue, the guard's at return), and now
// also by purchase order approvals — see lib/signatures.js.
const { uploadSignature: uploadSignatureTo, resolveApprovalSignature } = require('../lib/signatures');
const uploadSignature = (dataUrl, filenamePrefix) => uploadSignatureTo(dataUrl, filenamePrefix, 'rental-signatures');

// Attaches the deposit refund rule (lib/rentalDeposits.js refundMethodFor)
// to a joined agreement row while a refund is still owed: returned, the
// settlement left a refund due, not billed to a credit account (that refund
// went onto the account at return), and not fully given back yet.
// `deposit_refund_remaining` = refund due − store credit − money paid;
// `required_deposit_return_method` = cash (office till) or bank_transfer
// (Payables request); `refund_request_*` = a live Payables request for it.
function attachDepositReturnPolicy(agreement) {
  const refundDue = agreement.settlement_total != null && agreement.settlement_total < 0 ? Math.round(-agreement.settlement_total * 100) / 100 : 0;
  const open = !agreement.deposit_return_method || agreement.deposit_return_method === 'not_applicable';
  if (agreement.status === 'returned' && refundDue > 0 && agreement.checkout_payment_method !== 'credit' && open) {
    const remaining = Math.max(0, Math.round((refundDue - (Number(agreement.credit_note_amount) || 0)) * 100) / 100);
    if (remaining > 0) {
      const { method, reason } = refundMethodFor({ cashOnly: !!agreement.checkout_cash_only, amount: remaining });
      agreement.deposit_refund_remaining = remaining;
      agreement.required_deposit_return_method = method;
      agreement.required_deposit_return_reason = reason;
    }
  }
  return agreement;
}

// ─── Agreements list/detail ───────────────────────────────────────────────

// Attaches `closed_day_grace` (see lib/closedDays.js) to an active rental due
// on a closed day, and while it's still inside that grace window it isn't
// shown as overdue.
function attachClosedDayGrace(agreement, settings) {
  if (agreement.status !== 'active') return agreement;
  const grace = closedDayGrace(agreement, settings);
  if (!grace) return agreement;
  agreement.closed_day_grace = { ...grace, returnByAt: grace.returnByAt.toISOString() };
  if (agreement.display_status === 'overdue' && Date.now() <= grace.returnByAt.getTime()) {
    agreement.display_status = 'active';
    agreement.closed_day_grace.in_grace_window = true;
  }
  return agreement;
}

router.get('/agreements', requireRentalsManage, async (req, res) => {
  try {
    const { customer_id, branch_id, view, special_project, q: search } = req.query;
    await runScheduledPauses();
    let sql = `SELECT ra.*, c.first_name || ' ' || c.last_name as customer_name,
      c.address as customer_address, c.city as customer_city, c.state as customer_state, c.zip as customer_zip,
      b.name as branch_name, b.address as branch_address, b.city as branch_city, b.state as branch_state, b.zip as branch_zip,
      e.first_name || ' ' || e.last_name as employee_name,
      q.quote_number as source_quote_number, spq.quote_number as special_project_number, b.closed_day_grace as branch_closed_day_grace, COALESCE(b.is_rental_yard, 0) as branch_is_rental_yard,
      COALESCE(ra.sales_branch_id, ra.branch_id) as billing_branch_id, sb.name as sales_branch_name, sb.address as sales_branch_address, sb.city as sales_branch_city, sb.state as sales_branch_state, sb.zip as sales_branch_zip, sb.phone as sales_branch_phone,
      co.payment_method as checkout_payment_method, co.created_at as checkout_transaction_created_at,
      se.total as settlement_total, ${checkoutCashOnlySql('co')} as checkout_cash_only, ${REFUND_REQUEST_COLS},
      dd.first_name || ' ' || dd.last_name as delivery_driver_name,
      pd.first_name || ' ' || pd.last_name as pickup_driver_name,
      op.first_name || ' ' || op.last_name as operator_name,
      ise.first_name || ' ' || ise.last_name as issue_security_employee_name,
      ime.first_name || ' ' || ime.last_name as issue_manager_name,
      rse.first_name || ' ' || rse.last_name as return_security_employee_name,
      rce.first_name || ' ' || rce.last_name as return_checkin_by_name,
      rde.first_name || ' ' || rde.last_name as return_driver_employee_name,
      (SELECT COUNT(*) FROM rental_agreement_items WHERE agreement_id = ra.id AND parent_item_id IS NULL) as item_count,
      (SELECT GROUP_CONCAT(product_name || COALESCE(' [' || NULLIF(sku, '') || ']', '') || ' x' || quantity, ', ') FROM rental_agreement_items WHERE agreement_id = ra.id AND parent_item_id IS NULL) as item_summary,
      (SELECT started_at FROM rental_agreement_pauses WHERE agreement_id = ra.id AND ended_at IS NULL LIMIT 1) as current_pause_started_at,
      (SELECT reason FROM rental_agreement_pauses WHERE agreement_id = ra.id AND ended_at IS NULL LIMIT 1) as current_pause_reason,
      (SELECT scheduled_resume_at FROM rental_agreement_pauses WHERE agreement_id = ra.id AND ended_at IS NULL LIMIT 1) as current_pause_resume_at,
      (SELECT starts_at FROM rental_scheduled_pauses WHERE agreement_id = ra.id AND status = 'scheduled' ORDER BY starts_at LIMIT 1) as next_scheduled_pause_at,
      CASE WHEN ra.status = 'awaiting_issue' AND ra.delivery_driver_confirmed_at IS NOT NULL THEN 'out_for_delivery' WHEN ra.status = 'active' AND ra.is_paused = 1 THEN 'paused' WHEN ra.status = 'active' AND ra.due_date < ${storeTodaySql()} THEN 'overdue' WHEN ra.status = 'returned' AND ra.settlement_transaction_id IS NULL AND ra.charges_to_project = 0 AND (ra.damage_fee_total + ra.duration_adjustment_total - ra.deposit_total + ra.tax_adjustment_total + ra.service_adjustment_total) > 0 THEN 'returned_unpaid' ELSE ra.status END as display_status,
      (ra.damage_fee_total + ra.duration_adjustment_total - ra.deposit_total + ra.tax_adjustment_total + ra.service_adjustment_total) as balance_due
      FROM rental_agreements ra
      LEFT JOIN customers c ON ra.customer_id = c.id
      LEFT JOIN branches b ON ra.branch_id = b.id
      LEFT JOIN branches sb ON sb.id = COALESCE(ra.sales_branch_id, ra.branch_id)
      LEFT JOIN employees e ON ra.employee_id = e.id
      LEFT JOIN quotations q ON q.converted_to_agreement_id = ra.id
      LEFT JOIN quotations spq ON ra.quotation_id = spq.id
      LEFT JOIN transactions co ON ra.checkout_transaction_id = co.id
      LEFT JOIN transactions se ON ra.settlement_transaction_id = se.id
      LEFT JOIN employees dd ON ra.delivery_driver_id = dd.id
      LEFT JOIN employees pd ON ra.pickup_driver_id = pd.id
      LEFT JOIN employees op ON ra.operator_id = op.id
      LEFT JOIN employees ise ON ra.issue_security_employee_id = ise.id
      LEFT JOIN employees ime ON ra.issue_manager_id = ime.id
      LEFT JOIN employees rse ON ra.return_security_employee_id = rse.id
      LEFT JOIN employees rce ON ra.return_checkin_by = rce.id
      LEFT JOIN employees rde ON ra.return_driver_employee_id = rde.id
      WHERE 1=1`;
    const params = [];
    if (customer_id) { sql += ' AND ra.customer_id = ?'; params.push(customer_id); }
    // Rentals on Special Projects only (1) or none of them (0).
    if (special_project === '1') sql += ' AND ra.quotation_id IS NOT NULL';
    else if (special_project === '0') sql += ' AND ra.quotation_id IS NULL';
    // Search every agreement (before the 200 limit): RA #, Special Project
    // or quote #, customer (name, business, account #, phone), P.O. #, item, SKU.
    if (search && String(search).trim()) {
      const like = `%${String(search).trim()}%`;
      sql += ` AND (ra.agreement_number LIKE ? OR spq.quote_number LIKE ? OR q.quote_number LIKE ? OR ra.customer_po_number LIKE ?
        OR (c.first_name || ' ' || c.last_name) LIKE ? OR c.business_name LIKE ? OR c.customer_number LIKE ? OR c.phone LIKE ?
        OR EXISTS (SELECT 1 FROM rental_agreement_items si WHERE si.agreement_id = ra.id AND (si.product_name LIKE ? OR si.sku LIKE ?)))`;
      params.push(like, like, like, like, like, like, like, like, like, like);
    }
    // A location sees the rentals its equipment is on and the ones it sold
    // (a store's rentals of rental-yard equipment).
    if (branch_id) { sql += ' AND (ra.branch_id = ? OR ra.sales_branch_id = ?)'; params.push(branch_id, branch_id); }
    if (view === 'overdue') { sql += " AND ra.status = 'active' AND ra.due_date < " + storeTodaySql(); }
    else if (view === 'active') { sql += " AND ra.status = 'active'"; }
    // Physically returned (item's back in stock) but the balance owed on a
    // non-credit checkout hasn't been collected yet — see needsCashierHold
    // in the /return handler. settlement_transaction_id stays NULL until a
    // cashier collects it via /collect-balance, same pending-until-paid shape
    // Work Orders use for 'awaiting_pickup'.
    else if (view === 'awaiting_payment') { sql += ' AND ra.status = ? AND ra.settlement_transaction_id IS NULL AND ra.charges_to_project = 0 AND (ra.damage_fee_total + ra.duration_adjustment_total - ra.deposit_total + ra.tax_adjustment_total + ra.service_adjustment_total) > 0'; params.push('returned'); }
    else if (view === 'returned' || view === 'cancelled' || view === 'pending' || view === 'awaiting_issue') { sql += ' AND ra.status = ?'; params.push(view); }
    sql += ' ORDER BY ra.created_at DESC LIMIT 200';
    const { rows } = await db.execute({ sql, args: params });
    const closedDays = await loadClosedDaySettings(db);
    let out = rows.map(attachDepositReturnPolicy).map(a => attachClosedDayGrace(a, closedDays));
    if (view === 'overdue') out = out.filter(a => a.display_status === 'overdue');
    res.json(out);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Rentals due back — the staff notice (App._startRentalReturnsInbox, polled
// every 5 minutes): active, unpaused agreements at the signed-in person's
// branches (none = every branch) due back tomorrow, today or already overdue,
// by the store-clock calendar date. Who handles returns (rentals_returns,
// or full rentals) gets it. No amounts.
router.get('/agreements/returns-due', requirePermission('rentals_returns'), async (req, res) => {
  try {
    const empId = req.employee?.id;
    const { rows: mine } = empId ? await db.execute({ sql: `SELECT branch_id FROM employee_branches WHERE employee_id = ?
      UNION SELECT default_branch_id FROM employees WHERE id = ? AND default_branch_id IS NOT NULL`, args: [empId, empId] }) : { rows: [] };
    const branchIds = mine.map(r => r.branch_id).filter(Boolean);
    const scope = branchIds.length ? ` AND ra.branch_id IN (${branchIds.map(() => '?').join(',')})` : '';
    const today = storeTodaySql();
    const { rows } = await db.execute({ sql: `SELECT ra.id, ra.agreement_number, ra.due_date, ra.branch_id, ra.pickup_required, b.name AS branch_name,
        TRIM(COALESCE(NULLIF(c.business_name, ''), COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, ''))) AS customer_name, c.phone AS customer_phone,
        CASE WHEN ra.due_date < ${today} THEN 'overdue' WHEN ra.due_date = ${today} THEN 'today' ELSE 'tomorrow' END AS bucket,
        CAST(julianday(${today}) - julianday(ra.due_date) AS INTEGER) AS days_overdue,
        (SELECT GROUP_CONCAT(product_name || ' x' || quantity, ', ') FROM rental_agreement_items WHERE agreement_id = ra.id AND parent_item_id IS NULL) AS item_summary
      FROM rental_agreements ra LEFT JOIN customers c ON c.id = ra.customer_id LEFT JOIN branches b ON b.id = ra.branch_id
      WHERE ra.status = 'active' AND COALESCE(ra.is_paused, 0) = 0 AND ra.due_date <= date(${today}, '+1 day')${scope}
      ORDER BY ra.due_date, ra.id LIMIT 200`, args: branchIds });
    const count = b => rows.filter(r => r.bucket === b).length;
    res.json({ overdue: count('overdue'), today: count('today'), tomorrow: count('tomorrow'), rentals: rows });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Dispatch's "about to miss a pickup" queue — every active, pickup-required,
// not-yet-paused agreement whose due date/time (see lib/rentals.js's
// dueDateTime — the due_date column combined with the checkout time-of-day)
// falls within the next 24 hours, bucketed into due_24h / due_8h / overdue
// so the UI can highlight the urgent ones. This is a live view, not a stored
// notification — nothing here is persisted, it's recomputed on every load.
// An 'overdue' entry should only be momentarily visible: server.js's
// missed-pickup check auto-pauses it shortly after, which drops it out of
// this list (is_paused=1) and into the pause-history/contact workflow below.
router.get('/agreements/pickup-reminders', requireRentalsManage, async (req, res) => {
  try {
    const { rows } = await db.execute({ sql: `SELECT ra.*, c.first_name || ' ' || c.last_name as customer_name,
      c.phone as customer_phone, c.email as customer_email,
      b.name as branch_name,
      (SELECT GROUP_CONCAT(product_name || COALESCE(' [' || NULLIF(sku, '') || ']', '') || ' x' || quantity, ', ') FROM rental_agreement_items WHERE agreement_id = ra.id AND parent_item_id IS NULL) as item_summary
      FROM rental_agreements ra
      LEFT JOIN customers c ON ra.customer_id = c.id
      LEFT JOIN branches b ON ra.branch_id = b.id
      WHERE ra.status = 'active' AND ra.pickup_required = 1 AND ra.is_paused = 0`, args: [] });
    const now = Date.now();
    const HOUR = 3600000;
    const reminders = rows.map(a => {
      const due = dueDateTime(a);
      if (!due) return null;
      const msUntilDue = due.getTime() - now;
      let bucket;
      if (msUntilDue <= 0) bucket = 'overdue';
      else if (msUntilDue <= 8 * HOUR) bucket = 'due_8h';
      else if (msUntilDue <= 24 * HOUR) bucket = 'due_24h';
      else return null;
      return { ...a, due_datetime: due.toISOString(), hours_remaining: parseFloat((msUntilDue / HOUR).toFixed(1)), bucket };
    }).filter(Boolean).sort((x, y) => new Date(x.due_datetime) - new Date(y.due_datetime));
    res.json(reminders);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Restricted, driver-facing queue — deliberately NOT gated by
// requireRentalsManage (the broad, all-financial-fields check the other
// agreement routes use), so a driver's security group never needs that
// module-wide permission just for their own dashboard to load. Explicit
// column list, no `ra.*` — no deposit/damage/tax/checkout/settlement figures
// anywhere in this response, only what a driver actually needs: which job,
// what item, where to take it, and who to ask for. See renderDriverDashboard
// in public/js/dashboards.js, the only consumer of this endpoint. Note that
// canManageRentals()/requireRentalsManage() in lib/permissions.js also
// carve out rentals_confirm_pickup/rentals_confirm_delivery — the two subs a
// driver-only group would actually have — from unlocking the full routes
// below, so a driver stuck at this endpoint can't just be granted broader
// access by accident.
// Security's own list (My Verifications): what's waiting to go out and
// what's due back — items, customer and dates only, never any amounts.
router.get('/agreements/guard-queue', requireAuth, async (req, res) => {
  try {
    if (!req.employee.is_security) return res.status(403).json({ error: 'Only security employees can view this' });
    const { rows } = await db.execute({ sql: `SELECT ra.id, ra.agreement_number, ra.status, ra.due_date, ra.returned_at, ra.checkout_datetime, ra.created_at, ra.branch_id, b.name as branch_name,
      ra.delivery_required, ra.delivery_driver_confirmed_at, ra.pickup_required,
      ra.issue_security_employee_id, ra.issue_security_confirmed_at, ra.issue_manager_confirmed_at, ime.first_name || ' ' || ime.last_name as issue_manager_name, ra.return_security_employee_id, ra.return_security_confirmed_at,
      ra.is_paused, ra.pickup_confirmed_at, ra.return_checkin_at, ra.return_checkin_by, ce.first_name || ' ' || ce.last_name as return_checkin_by_name,
      c.first_name || ' ' || c.last_name as customer_name,
      (SELECT GROUP_CONCAT(product_name || COALESCE(' [' || NULLIF(sku, '') || ']', '') || ' x' || quantity, ', ') FROM rental_agreement_items WHERE agreement_id = ra.id AND parent_item_id IS NULL) as item_summary,
      (SELECT GROUP_CONCAT(product_name || COALESCE(' [' || NULLIF(sku, '') || ']', ''), ', ') FROM rental_agreement_items WHERE agreement_id = ra.id AND parent_item_id IS NOT NULL) as accessory_summary,
      (SELECT json_group_array(json_object('id', i.id, 'product_name', i.product_name, 'sku', i.sku, 'quantity', i.quantity, 'quantity_returned', i.quantity_returned, 'parent_item_id', i.parent_item_id))
         FROM rental_agreement_items i WHERE i.agreement_id = ra.id) as items_json,
      CASE WHEN ra.status = 'awaiting_issue' AND ra.delivery_driver_confirmed_at IS NOT NULL THEN 'out_for_delivery'
           WHEN ra.status = 'active' AND ra.is_paused = 1 THEN 'paused'
           WHEN ra.status = 'active' AND ra.due_date < ${storeTodaySql()} THEN 'overdue' ELSE ra.status END as display_status
      FROM rental_agreements ra LEFT JOIN customers c ON ra.customer_id = c.id LEFT JOIN branches b ON b.id = ra.branch_id
      LEFT JOIN employees ce ON ce.id = ra.return_checkin_by
      LEFT JOIN employees ime ON ime.id = ra.issue_manager_id
      WHERE ra.status IN ('awaiting_issue','active') OR (ra.status = 'returned' AND (ra.issue_security_employee_id = ? OR ra.return_security_employee_id = ?) AND ra.returned_at >= datetime('now', '-30 days'))
      ORDER BY ra.created_at DESC LIMIT 300`, args: [req.employee.id, req.employee.id] });
    for (const r of rows) { r.items = JSON.parse(r.items_json || '[]'); delete r.items_json; }
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/agreements/driver-queue', requireAuth, async (req, res) => {
  try {
    if (!req.employee.is_driver) return res.status(403).json({ error: 'Only drivers can view this' });
    const { rows } = await db.execute({ sql: `SELECT ra.id, ra.agreement_number, ra.status, ra.due_date, ra.returned_at, ra.checkout_datetime, ra.created_at,
      ra.delivery_required, ra.delivery_driver_id, ra.delivery_driver_confirmed_at, ra.delivery_address,
      ra.pickup_required, ra.pickup_driver_id, ra.pickup_confirmed_at, ra.pickup_customer_name, ra.pickup_address,
      ra.delivery_scheduled_start, ra.delivery_scheduled_end, ra.delivery_schedule_notes,
      ra.pickup_scheduled_start, ra.pickup_scheduled_end, ra.pickup_schedule_notes,
      ra.issue_security_employee_id, ra.issue_security_confirmed_at, ra.issue_manager_confirmed_at,
      ra.return_driver_employee_id,
      c.first_name || ' ' || c.last_name as customer_name, c.phone as customer_phone,
      c.address as customer_address, c.city as customer_city, c.state as customer_state, c.zip as customer_zip,
      (SELECT GROUP_CONCAT(product_name || COALESCE(' [' || NULLIF(sku, '') || ']', '') || ' x' || quantity, ', ') FROM rental_agreement_items WHERE agreement_id = ra.id AND parent_item_id IS NULL) as item_summary,
      CASE WHEN ra.status = 'awaiting_issue' AND ra.delivery_driver_confirmed_at IS NOT NULL THEN 'out_for_delivery'
           WHEN ra.status = 'active' AND ra.is_paused = 1 THEN 'paused'
           WHEN ra.status = 'active' AND ra.due_date < ${storeTodaySql()} THEN 'overdue' ELSE ra.status END as display_status
      FROM rental_agreements ra
      LEFT JOIN customers c ON ra.customer_id = c.id
      WHERE (ra.delivery_required = 1 OR ra.pickup_required = 1) AND ra.status IN ('awaiting_issue','active','returned')
      ORDER BY ra.created_at DESC LIMIT 200`, args: [] });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/agreements/:id', requireRentalsManage, async (req, res) => {
  try {
    await runScheduledPauses(req.params.id);
    const { rows: [agreement] } = await db.execute({ sql: `SELECT ra.*, c.first_name || ' ' || c.last_name as customer_name,
      c.phone as customer_phone, c.email as customer_email, c.customer_type, c.customer_number,
      c.address as customer_address, c.city as customer_city, c.state as customer_state, c.zip as customer_zip,
      b.name as branch_name, b.address as branch_address, b.city as branch_city, b.state as branch_state, b.zip as branch_zip, b.phone as branch_phone,
      e.first_name || ' ' || e.last_name as employee_name,
      co.transaction_number as checkout_transaction_number, co.payment_method as checkout_payment_method, co.created_at as checkout_transaction_created_at,
      co.subtotal as checkout_subtotal, co.tax_amount as checkout_tax_amount, co.discount_amount as checkout_discount_amount, co.total as checkout_total, co.created_at as checkout_created_at, co.amount_tendered as checkout_amount_tendered, co.change_amount as checkout_change_amount,
      se.transaction_number as settlement_transaction_number, se.total as settlement_total, ${checkoutCashOnlySql('co')} as checkout_cash_only, ${REFUND_REQUEST_COLS},
      se.subtotal as settlement_subtotal, se.tax_amount as settlement_tax_amount, se.payment_method as settlement_payment_method, se.amount_tendered as settlement_amount_tendered, se.change_amount as settlement_change_amount, se.created_at as settlement_created_at,
      q.id as source_quote_id, q.quote_number as source_quote_number, qe.first_name || ' ' || qe.last_name as quote_created_by,
      spq.quote_number as special_project_number, b.closed_day_grace as branch_closed_day_grace, COALESCE(b.is_rental_yard, 0) as branch_is_rental_yard,
      COALESCE(ra.sales_branch_id, ra.branch_id) as billing_branch_id, sb.name as sales_branch_name, sb.address as sales_branch_address, sb.city as sales_branch_city, sb.state as sales_branch_state, sb.zip as sales_branch_zip, sb.phone as sales_branch_phone,
      dd.first_name || ' ' || dd.last_name as delivery_driver_name,
      pd.first_name || ' ' || pd.last_name as pickup_driver_name,
      op.first_name || ' ' || op.last_name as operator_name,
      ise.first_name || ' ' || ise.last_name as issue_security_employee_name,
      ime.first_name || ' ' || ime.last_name as issue_manager_name,
      rse.first_name || ' ' || rse.last_name as return_security_employee_name,
      rce.first_name || ' ' || rce.last_name as return_checkin_by_name,
      rde.first_name || ' ' || rde.last_name as return_driver_employee_name,
      cne.first_name || ' ' || cne.last_name as credit_note_issued_by_name,
      dre.first_name || ' ' || dre.last_name as deposit_return_recorded_by_name,
      (SELECT x.first_name || ' ' || x.last_name FROM employees x WHERE x.id = ra.cancelled_by) as cancelled_by_name,
      (SELECT x.first_name || ' ' || x.last_name FROM employees x WHERE x.id = ra.cancel_authorized_by) as cancel_authorized_by_name,
      q.credit_released_at as quote_credit_released_at,
      CASE WHEN ra.status = 'awaiting_issue' AND ra.delivery_driver_confirmed_at IS NOT NULL THEN 'out_for_delivery' WHEN ra.status = 'active' AND ra.is_paused = 1 THEN 'paused' WHEN ra.status = 'active' AND ra.due_date < ${storeTodaySql()} THEN 'overdue' WHEN ra.status = 'returned' AND ra.settlement_transaction_id IS NULL AND ra.charges_to_project = 0 AND (ra.damage_fee_total + ra.duration_adjustment_total - ra.deposit_total + ra.tax_adjustment_total + ra.service_adjustment_total) > 0 THEN 'returned_unpaid' ELSE ra.status END as display_status,
      (ra.damage_fee_total + ra.duration_adjustment_total - ra.deposit_total + ra.tax_adjustment_total + ra.service_adjustment_total) as balance_due
      FROM rental_agreements ra
      LEFT JOIN customers c ON ra.customer_id = c.id
      LEFT JOIN branches b ON ra.branch_id = b.id
      LEFT JOIN branches sb ON sb.id = COALESCE(ra.sales_branch_id, ra.branch_id)
      LEFT JOIN employees e ON ra.employee_id = e.id
      LEFT JOIN transactions co ON ra.checkout_transaction_id = co.id
      LEFT JOIN transactions se ON ra.settlement_transaction_id = se.id
      LEFT JOIN quotations q ON q.converted_to_agreement_id = ra.id
      LEFT JOIN quotations spq ON ra.quotation_id = spq.id
      LEFT JOIN employees qe ON q.employee_id = qe.id
      LEFT JOIN employees dd ON ra.delivery_driver_id = dd.id
      LEFT JOIN employees pd ON ra.pickup_driver_id = pd.id
      LEFT JOIN employees op ON ra.operator_id = op.id
      LEFT JOIN employees ise ON ra.issue_security_employee_id = ise.id
      LEFT JOIN employees ime ON ra.issue_manager_id = ime.id
      LEFT JOIN employees rse ON ra.return_security_employee_id = rse.id
      LEFT JOIN employees rce ON ra.return_checkin_by = rce.id
      LEFT JOIN employees rde ON ra.return_driver_employee_id = rde.id
      LEFT JOIN employees cne ON ra.credit_note_issued_by = cne.id
      LEFT JOIN employees dre ON ra.deposit_return_recorded_by = dre.id
      WHERE ra.id = ?`, args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    const { rows: items } = await db.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE agreement_id = ?', args: [req.params.id] });
    agreement.items = items;
    // Rate shown per item = the blocks its fee was billed in: over the
    // checkout window once paid, or from now for a pending hold (matching
    // the estimate below).
    attachRateBasis(items, rentalWindow(agreement.checkout_created_at || new Date(), agreement.due_date));
    // A 'pending' agreement (held, not yet paid) hasn't been charged yet —
    // the real rental_fee/deposit_amount on each item are still 0 (see
    // insertPendingAgreement) because they're only computed for real at
    // PATCH .../checkout, based on the actual checkout instant. Mirror that
    // same math here (checkout instant = now) purely for display, so the
    // Process Payment modal can show an estimated total — this is NOT
    // persisted and will be recomputed for real when checkout completes.
    agreement.deposit_waived_reason = depositWaiver(agreement);
    const noDeposit = agreement.deposit_waived_reason || (agreement.quotation_id && !agreement.project_deposit);
    if (agreement.status === 'pending' && items.length) {
      // Whole seconds, same as checkout below — see the note there.
      const estCheckoutDateTime = new Date(Math.floor(Date.now() / 1000) * 1000);
      const estDueDateTime = new Date(`${agreement.due_date}T${estCheckoutDateTime.toISOString().slice(11, 19)}.000Z`);
      let estRentalSubtotal = 0, estTax = 0;
      for (const item of items) {
        // A Special Project's price is the approved one, not the rate card.
        const estFee = item.is_mandatory ? 0 : agreement.quotation_id ? item.rental_fee : docCurrency.amount(feeFor({
          rental_classification: item.rental_classification,
          rental_rate: item.daily_rate,
          rental_weekly_rate: item.weekly_rate,
          rental_monthly_rate: item.monthly_rate,
          rental_hourly_rate: item.hourly_rate,
          rate_plan: item.rate_plan,
        }, item.quantity, estCheckoutDateTime, estDueDateTime), docCurrency.docFx(agreement));
        const estLineTax = docCurrency.amount(estFee * (item.tax_rate || 0) / 100, docCurrency.docFx(agreement));
        item.estimated_rental_fee = estFee;
        // Deposit mirrors fee + tax (the "Sales Total"), not the fee alone —
        // matches what's actually charged at checkout below. Waived for an
        // operator or a credit customer — see PATCH .../checkout.
        item.estimated_deposit_amount = noDeposit ? 0 : parseFloat((estFee + estLineTax).toFixed(2));
        estRentalSubtotal += estFee;
        estTax += estLineTax;
      }
      const deliveryCost = agreement.delivery_required ? parseFloat(agreement.delivery_cost || 0) : 0;
      const pickupCost = agreement.pickup_required ? parseFloat(agreement.pickup_cost || 0) : 0;
      const operatorFee = agreement.operator_required ? parseFloat(agreement.operator_fee || 0) : 0;
      agreement.estimated_rental_subtotal = parseFloat(estRentalSubtotal.toFixed(2));
      agreement.estimated_tax = parseFloat(estTax.toFixed(2));
      agreement.estimated_deposit_total = noDeposit ? 0 : parseFloat((estRentalSubtotal + estTax).toFixed(2));
      agreement.estimated_discount = rentalDiscount(agreement.discount_amount, agreement.estimated_rental_subtotal, agreement.estimated_tax, deliveryCost + pickupCost + operatorFee);
      // Discount comes off before tax; the deposit above stays fee + full tax.
      agreement.estimated_tax = rentalTaxAfterDiscount(agreement.estimated_discount, agreement.estimated_rental_subtotal, agreement.estimated_tax, deliveryCost + pickupCost + operatorFee);
      agreement.estimated_total = parseFloat((estRentalSubtotal - agreement.estimated_discount + agreement.estimated_tax + agreement.estimated_deposit_total + deliveryCost + pickupCost + operatorFee).toFixed(2));
    }
    const { rows: pauses } = await db.execute({ sql: `SELECT rp.*, pb.first_name || ' ' || pb.last_name as paused_by_name, ab.first_name || ' ' || ab.last_name as authorized_by_name, rb.first_name || ' ' || rb.last_name as resumed_by_name, cb.first_name || ' ' || cb.last_name as confirmed_by_name,
      COALESCE(ssp.customer_signature, ssr.customer_signature) as stop_customer_signature, COALESCE(ssp.customer_signed_name, ssr.customer_signed_name) as stop_customer_signed_name, COALESCE(ssp.manager_signature, ssr.manager_signature) as stop_manager_signature
      FROM rental_agreement_pauses rp
      LEFT JOIN rental_scheduled_pauses ssp ON ssp.pause_id = rp.id
      LEFT JOIN rental_pause_series ssr ON ssr.id = ssp.series_id
      LEFT JOIN employees pb ON rp.paused_by = pb.id
      LEFT JOIN employees ab ON rp.authorized_by = ab.id
      LEFT JOIN employees rb ON rp.resumed_by = rb.id
      LEFT JOIN employees cb ON rp.confirmed_by = cb.id
      WHERE rp.agreement_id = ? ORDER BY rp.id`, args: [req.params.id] });
    agreement.pauses = pauses;
    const { rows: scheduledPauses } = await db.execute({ sql: `SELECT sp.*, e.first_name || ' ' || e.last_name as created_by_name, x.first_name || ' ' || x.last_name as cancelled_by_name, au.first_name || ' ' || au.last_name as authorized_by_name FROM rental_scheduled_pauses sp LEFT JOIN employees e ON sp.created_by = e.id LEFT JOIN employees x ON sp.cancelled_by = x.id LEFT JOIN employees au ON sp.authorized_by = au.id WHERE sp.agreement_id = ? AND (sp.status = 'scheduled' OR (sp.status = 'cancelled' AND sp.series_id IS NULL)) ORDER BY sp.starts_at`, args: [req.params.id] });
    agreement.scheduled_pauses = scheduledPauses;
    const { rows: pickupChanges } = await db.execute({ sql: `SELECT pc.*, e.first_name || ' ' || e.last_name as employee_name FROM rental_pickup_changes pc LEFT JOIN employees e ON pc.employee_id = e.id WHERE pc.agreement_id = ? ORDER BY pc.id`, args: [req.params.id] });
    agreement.pickup_changes = pickupChanges;
    const { rows: series } = await db.execute({ sql: `SELECT sr.*, (SELECT COUNT(*) FROM rental_scheduled_pauses WHERE series_id = sr.id AND status = 'started') as stops_taken, (SELECT au.first_name || ' ' || au.last_name FROM employees au WHERE au.id = sr.authorized_by) as authorized_by_name FROM rental_pause_series sr WHERE sr.agreement_id = ? AND sr.status = 'active' ORDER BY sr.id`, args: [req.params.id] });
    agreement.pause_series = series.map(sr => ({ ...sr, description: describeSeries(sr) }));
    // Repeating stops someone ended, with their reason (shown under Pause History).
    const { rows: endedSeries } = await db.execute({ sql: `SELECT sr.*, x.first_name || ' ' || x.last_name as cancelled_by_name FROM rental_pause_series sr LEFT JOIN employees x ON sr.cancelled_by = x.id WHERE sr.agreement_id = ? AND sr.status = 'cancelled' ORDER BY sr.id`, args: [req.params.id] });
    agreement.cancelled_pause_series = endedSeries.map(sr => ({ ...sr, description: describeSeries(sr) }));
    const { rows: maintenance } = await db.execute({ sql: `${MAINTENANCE_SELECT} WHERE rm.agreement_id = ? ORDER BY rm.id`, args: [req.params.id] });
    agreement.maintenance = maintenance;
    const { rows: replacements } = await db.execute({ sql: `SELECT rr.*, e.first_name || ' ' || e.last_name as replaced_by_name
      FROM rental_item_replacements rr LEFT JOIN employees e ON rr.replaced_by = e.id
      WHERE rr.agreement_id = ? ORDER BY rr.id`, args: [req.params.id] });
    agreement.replacements = replacements;
    attachDepositReturnPolicy(agreement);
    attachClosedDayGrace(agreement, await loadClosedDaySettings(db));
    agreement.photos = await rentalPhotos(agreement.id);
    agreement.reminders = await require('../lib/rentalReminders').remindersFor(db, agreement.id);
    agreement.fleet_units = await fleethub.unitsForAgreement(db, agreement.id);
    res.json(agreement);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Availability ───────────────────────────────────────────────────────────

router.get('/availability', requireRentalsManage, async (req, res) => {
  try {
    const { product_id, branch_id } = req.query;
    if (!product_id) return res.status(400).json({ error: 'product_id is required' });
    const { rows: [product] } = await db.execute({ sql: 'SELECT id, name, stock_qty FROM products WHERE id = ?', args: [product_id] });
    if (!product) return res.status(404).json({ error: 'Product not found' });
    const stockQty = await getBranchStock(db, product_id, branch_id, product.stock_qty);
    const outstanding = await getOutstandingQty(db, product_id, branch_id || null);
    const outOfService = await getOutOfServiceQty(db, product_id, branch_id || null);
    res.json({ product_id: product.id, stock_qty: stockQty, outstanding_qty: outstanding, out_of_service_qty: outOfService, available_qty: Math.max(0, stockQty - outstanding - outOfService) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// New Rental's and a rental quote's item search: every rental item free now, one
// row per location that has some (active stores and the rental yard, never a
// warehouse). all=1 (quotes) adds those a location stocks but has none free of.
// available = the checkout guard's sum: stock − out/held − out of service there.
router.get('/bookable-items', requireAnyPermission('rentals_checkout', 'quotations'), async (req, res) => {
  try {
    const { rows } = await db.execute({ sql: `SELECT * FROM (
      SELECT p.id, p.sku, p.name, p.tax_rate, p.rental_rate, p.rental_classification, p.rental_weekly_rate, p.rental_monthly_rate, p.rental_hourly_rate,
        bi.branch_id, b.name AS branch_name, COALESCE(b.is_rental_yard, 0) AS is_rental_yard, COALESCE(bi.stock_qty, 0) AS on_hand,
        COALESCE(bi.stock_qty, 0) - COALESCE(o.qty, 0) - COALESCE(s.qty, 0) AS available
      FROM branch_inventory bi
      JOIN products p ON p.id = bi.product_id AND p.is_rental = 1 AND p.active = 1
      JOIN branches b ON b.id = bi.branch_id AND COALESCE(b.active, 1) = 1 AND COALESCE(b.is_warehouse, 0) = 0
      LEFT JOIN (SELECT rai.product_id, ra.branch_id, SUM(rai.quantity - rai.quantity_returned) AS qty
        FROM rental_agreement_items rai JOIN rental_agreements ra ON ra.id = rai.agreement_id
        WHERE ra.status IN ('active', 'pending', 'awaiting_issue') GROUP BY rai.product_id, ra.branch_id) o ON o.product_id = p.id AND o.branch_id = bi.branch_id
      LEFT JOIN (SELECT product_id, branch_id, SUM(quantity) AS qty FROM rental_out_of_service
        WHERE returned_to_service_at IS NULL GROUP BY product_id, branch_id) s ON s.product_id = p.id AND s.branch_id = bi.branch_id
    ) WHERE available > 0${req.query.all === '1' ? ' OR on_hand > 0' : ''} ORDER BY name, branch_name`, args: [] });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// For the e-commerce site (API key scope rentals:read): per rentable branch,
// how many are free for start..end (store days, default today), free today,
// and when `quantity` are next free for that many days. product_id or ids
// (comma list, ≤ 200; may include accessories not on the website); neither =
// every rental item flagged for the website. See lib/rentalOnlineAvailability.js.
// Reminder emails now, without waiting for the half-hourly pass (still only
// rentals due from rental_reminders_since; once per kind per due date).
router.post('/reminders/run', requirePermission('settings'), async (req, res) => {
  try {
    if (req.apiKey) return res.status(403).json({ error: 'Not available to API keys' });
    res.json(await require('../lib/rentalReminders').runRentalReminders(db, { force: true }));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/online-availability', requireRentalsManage, async (req, res) => {
  try {
    const raw = req.query.ids ?? req.query.product_id;
    const ids = raw ? String(raw).split(',').map(s => s.trim()).filter(Boolean) : [];
    if (ids.length > 200) return res.status(400).json({ error: 'Ask for at most 200 items at a time' });
    if (ids.some(s => !/^\d+$/.test(s))) return res.status(400).json({ error: 'ids must be item ids' });
    const { storeToday } = require('../lib/storeTime');
    const range = parseRange(req.query, storeToday());
    if (range.error) return res.status(400).json({ error: range.error });
    const quantity = Math.max(1, parseInt(req.query.quantity, 10) || 1);
    // days=1: free units per day (the website's calendar) — a few items at a time.
    const days = req.query.days === '1';
    if (days && (!ids.length || ids.length > 20)) return res.status(400).json({ error: 'days=1 needs 1 to 20 item ids' });
    res.json(await onlineRentalAvailability(db, { productIds: ids, ...range, quantity, days }));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Hold (configure a rental, no payment yet) ─────────────────────────────

// Rental checkout is a two-step flow: this endpoint only sets aside items for
// a customer (status='pending') — no transaction, no charge, no loyalty/credit
// effects yet. A cashier later recalls it (it shows up alongside regular POS
// held orders — see GET /transactions?status=hold on the frontend, merged
// with GET /agreements?view=pending) and finalizes payment via
// PATCH /agreements/:id/checkout below, which is where money actually moves.
router.post('/agreements', requirePermission('rentals_checkout'), async (req, res) => {
  try {
    const {
      customer_id, employee_id, branch_id, due_date, items, notes,
      delivery_required, delivery_cost, delivery_address, pickup_required, pickup_cost, pickup_address,
      operator_required, operator_fee, customer_pickup, delivery_schedule, pickup_schedule,
    } = req.body;
    const rate_plan = req.body.rate_plan || null;
    if (!customer_id) return res.status(400).json({ error: 'A customer is required for rental checkout' });
    // Always asked, never assumed from the customer's address on file.
    if (delivery_required && !String(delivery_address || '').trim()) return res.status(400).json({ error: "Enter the delivery address — ask the customer where it's going, even if it's their own address" });
    if (pickup_required && !String(pickup_address || '').trim()) return res.status(400).json({ error: "Enter the pickup address — ask the customer where it's being collected from, even if it's their own address" });
    // Optional delivery / pickup booking (same as Rental Dispatch →
    // Schedule). Checked up front so a bad time doesn't leave a
    // half-set-up rental behind; a driver is only taken from someone who
    // could schedule it there.
    const schedules = {};
    for (const [leg, required, input] of [['delivery', delivery_required, delivery_schedule], ['pickup', pickup_required, pickup_schedule]]) {
      if (!required || !input || !input.start) continue;
      const sched = { ...input };
      const st = new Date(sched.start), en = sched.end ? new Date(sched.end) : null;
      if (isNaN(st)) return res.status(400).json({ error: `Choose the ${leg} date and time` });
      if (en && (isNaN(en) || en <= st)) return res.status(400).json({ error: `The ${leg} window must end after it starts` });
      if (!can(req.employee && req.employee.permissions, 'rentals_issue')) sched.driver_id = null;
      if (sched.driver_id) {
        const { rows: [driver] } = await db.execute({ sql: 'SELECT id FROM employees WHERE id = ? AND is_driver = 1 AND active = 1', args: [sched.driver_id] });
        if (!driver) return res.status(400).json({ error: `Selected ${leg} driver is not flagged as a driver` });
      }
      schedules[leg] = sched;
    }
    if (!branch_id) return res.status(400).json({ error: 'A branch/location is required for rental checkout' });
    if (!due_date) return res.status(400).json({ error: 'Due date is required' });
    if (!items || !items.length) return res.status(400).json({ error: 'At least one rental item is required' });

    // Only gates the creation of NEW agreements — existing ones are untouched.
    try {
      const { rows: [customer] } = await db.execute({ sql: 'SELECT * FROM customers WHERE id = ?', args: [customer_id] });
      assertRentalCustomerEligible(customer);
      await assertNoUnpaidRentalReturns(db, customer);
    } catch(e) { return res.status(400).json({ error: e.message }); }

    // Wherever the equipment is, the sale is the booker's location's.
    let sales_branch_id;
    try { sales_branch_id = await rentalBookingBranch(db, req, branch_id, req.body.sales_branch_id); }
    catch(e) { return res.status(400).json({ error: e.message, code: 'rental_sales_branch' }); }

    let lines;
    try {
      lines = await buildRentalLines(db, { branch_id, items });
    } catch(e) { return res.status(400).json({ error: e.message }); }
    // Checked over the window the hold would bill if paid now; if payment
    // comes later and the rental is shorter by then, the plan just caps
    // back down to the tier the shorter length earns.
    const window = rentalWindow(new Date(Math.floor(Date.now() / 1000) * 1000), due_date);
    const planError = ratePlanError(rate_plan, window.start, window.end, lines.filter(l => !l.isMandatory).map(rateLineOf));
    if (planError) return res.status(400).json({ error: planError });

    // Made out in another currency: today's rate, kept to the end of the rental.
    let fx;
    try { fx = await docCurrency.currentFx(db, req.body.currency); } catch(e) { return res.status(400).json({ error: e.message }); }
    const agreement_number = await nextNumber(db, 'rental_agreements', 'agreement_number', 'RA-', 6);

    const tx = await db.transaction('write');
    let committed = false;
    try {
      // checkout_date/checkout_datetime are left at their column defaults
      // (today/now) here — meaningless until finalized, and overwritten with
      // the real values at that point (see PATCH .../checkout below). Delivery/
      // pickup/operator requirement + cost are decided now (up front, so the
      // cashier charges for them at checkout) — only WHO does the delivery/
      // operating (driver_id/operator_id) is deferred, to issue/return time.
      const agreementId = await insertPendingAgreement(tx, {
        agreement_number, customer_id, employee_id, branch_id, sales_branch_id, due_date, notes, lines, fx,
        delivery_required: delivery_required ? 1 : 0, delivery_cost: delivery_required ? docCurrency.amount(delivery_cost, fx) : 0,
        delivery_address: delivery_required ? (delivery_address || null) : null,
        pickup_required: pickup_required ? 1 : 0, pickup_cost: pickup_required ? docCurrency.amount(pickup_cost, fx) : 0,
        pickup_address: pickup_required ? String(pickup_address).trim() : null,
        operator_required: operator_required ? 1 : 0, operator_fee: operator_required ? docCurrency.amount(operator_fee, fx) : 0,
        customer_pickup: customer_pickup ? 1 : 0, rate_plan,
      });

      await tx.commit();
      committed = true;
      const scheduleWarnings = [];
      for (const leg of Object.keys(schedules)) {
        const { rows: [row] } = await db.execute({ sql: `${DISPATCH_SELECT} WHERE ra.id = ?`, args: [agreementId] });
        scheduleWarnings.push(...await applyDispatchSchedule(row, leg, schedules[leg]));
      }
      const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [agreementId] });
      const { rows: agItems } = await db.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE agreement_id = ?', args: [agreementId] });
      agreement.items = agItems;
      agreement.schedule_warnings = scheduleWarnings;
      res.status(201).json(agreement);
    } catch(e) {
      // Once committed, the agreement is saved — rolling back a closed transaction
      // throws and would crash the process (unhandled rejection), so only
      // roll back if the commit itself never happened.
      if (!committed) await tx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Finalize checkout (collect payment on a held rental) ─────────────────

// Reachable by whoever is at the register, not just whoever configured the
// hold — a cashier with only `pos` (no `rentals_checkout`) can still finalize
// one, matching how it's surfaced in the POS's Recall list alongside regular
// held orders.
router.patch('/agreements/:id/checkout', requireAnyPermission('rentals_checkout', 'pos'), async (req, res) => {
  try {
    const { payment_method, amount_tendered, drawer_session_id, employee_id, customer_po_number, tenders } = req.body;
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    if (agreement.status !== 'pending') return res.status(400).json({ error: `This agreement is ${agreement.status}, not awaiting checkout` });
    { const drawerErr = await billingDrawerError(agreement, drawer_session_id); if (drawerErr) return res.status(400).json({ error: drawerErr, code: 'billing_location' }); }
    if (agreement.quotation_id) {
      const { rows: [sp] } = await db.execute({ sql: 'SELECT quote_number FROM quotations WHERE id = ?', args: [agreement.quotation_id] });
      return res.status(400).json({ error: `This rental is billed on Special Project ${sp ? sp.quote_number : ''} — it's paid with the project invoice at the POS, not on its own.` });
    }

    // A hold placed before the customer's other rental came back unpaid
    // still can't be finalized — same block as creating a new one.
    try {
      const { rows: [customer] } = await db.execute({ sql: 'SELECT id, first_name, last_name FROM customers WHERE id = ?', args: [agreement.customer_id] });
      if (customer) await assertNoUnpaidRentalReturns(db, customer);
    } catch(e) { return res.status(400).json({ error: e.message }); }

    // Split tender: same {method, amount, approval_code} legs as POST
    // /transactions. Charge Account is excluded for the same reason as there
    // (its AR side effects assume the whole total), and Gift Card for the
    // deposit reason below.
    let tenderLegs = null;
    if (Array.isArray(tenders) && tenders.length) {
      if (tenders.some(leg => leg.method === 'credit')) return res.status(400).json({ error: 'Charge Account cannot be combined with other payment methods in a split payment' });
      if (tenders.some(leg => leg.method === 'gift_card')) return res.status(400).json({ error: 'Gift Card cannot be used to pay a rental deposit — choose another payment method' });
      if (tenders.some(leg => !leg.method || !(parseFloat(leg.amount) > 0))) return res.status(400).json({ error: 'Each split tender needs a payment method and an amount' });
      tenderLegs = tenders.map(leg => ({ payment_method: leg.method, amount: parseFloat(parseFloat(leg.amount).toFixed(2)), approval_code: leg.approval_code || null }));
    }

    const { rows: existingItems } = await db.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE agreement_id = ?', args: [req.params.id] });
    if (!existingItems.length) return res.status(400).json({ error: 'This agreement has no items' });

    const method = tenderLegs ? (tenderLegs.length > 1 ? 'split' : tenderLegs[0].payment_method) : (payment_method || 'cash');
    // Gift cards aren't accepted for a rental deposit — the store's refund
    // policy (see lib/rentals.js's requiredDepositReturnMethod) has no rule
    // for reversing a gift card charge, so this is blocked at the source
    // rather than left as an unhandled case at return time.
    if (method === 'gift_card') return res.status(400).json({ error: 'Gift Card cannot be used to pay a rental deposit — choose another payment method' });
    const isCredit = method === 'credit';
    let creditCustomer = null;
    const { rows: [rentalCustomer] } = await db.execute({ sql: 'SELECT * FROM customers WHERE id = ?', args: [agreement.customer_id] });
    // No deposit for an operator-run rental or a credit customer (whatever
    // they pay with) — see lib/rentals.js's depositWaiver.
    const depositWaived = !!depositWaiver({ operator_required: agreement.operator_required, customer_type: rentalCustomer?.customer_type });
    if (isCredit) {
      const cust = rentalCustomer;
      if (!cust) return res.status(400).json({ error: 'Customer not found' });
      if (!isCreditCustomerType(cust.customer_type)) return res.status(400).json({ error: 'Customer does not have a credit account' });
      // A rental quote accounting released for charge to account (POST
      // /quotations/:id/credit-release) may go on account despite the block.
      const { rows: [releasedQuote] } = cust.account_blocked
        ? await db.execute({ sql: 'SELECT id FROM quotations WHERE converted_to_agreement_id = ? AND customer_id = ? AND credit_released_at IS NOT NULL', args: [agreement.id, cust.id] })
        : { rows: [] };
      if (cust.account_blocked && !releasedQuote) return res.status(400).json({ error: blockedMessage(cust) });
      if (releasedQuote) cust.block_override = 'unblock'; // skips the credit limit too, as for a POS sale from a released quote
      // A credit rental charges straight to the customer's account with no
      // cash/card in hand — the PO is what ties that charge back to the
      // customer's own paperwork, so it's required before the charge posts.
      if (!customer_po_number || !customer_po_number.trim()) return res.status(400).json({ error: 'A customer PO number is required for credit account rentals' });
      if (!agreement.customer_po_attachment_path) return res.status(400).json({ error: 'The customer PO document must be attached before completing this checkout' });
      creditCustomer = cust;
    }

    // The rental clock starts NOW — when the customer actually takes the item
    // and payment is collected — not when the hold was originally configured.
    // Truncated to whole seconds: the due time is built as HH:MM:SS.000, so a start with milliseconds made the window a hair short of N days and the hour-floor in lib/rentalPricing.js dropped a full billed hour.
    const checkoutDateTime = new Date(Math.floor(Date.now() / 1000) * 1000);
    const dueDateTime = new Date(`${agreement.due_date}T${checkoutDateTime.toISOString().slice(11, 19)}.000Z`);

    // In another currency (lib/docCurrency.js): at the agreement's locked rate.
    const fx = docCurrency.docFx(agreement);
    let rentalSubtotal = 0, taxAmount = 0;
    for (const item of existingItems) {
      item.rentalFee = item.is_mandatory ? 0 : docCurrency.amount(feeFor({
        rental_classification: item.rental_classification,
        rental_rate: item.daily_rate,
        rental_weekly_rate: item.weekly_rate,
        rental_monthly_rate: item.monthly_rate,
        rental_hourly_rate: item.hourly_rate,
        rate_plan: item.rate_plan,
      }, item.quantity, checkoutDateTime, dueDateTime), fx);
      item.lineTax = docCurrency.amount(item.rentalFee * (item.tax_rate || 0) / 100, fx);
      // Deposit mirrors fee + tax (the "Sales Total" on the printed invoice),
      // not the fee alone — so what's held as refundable equals what was
      // actually charged as the sale, tax included. Waived entirely when an
      // operator is required — our own staff runs the equipment, not the
      // customer, so there's nothing a deposit needs to protect against —
      // and for a credit customer, whose account covers the rental.
      item.depositAmount = depositWaived ? 0 : parseFloat((item.rentalFee + item.lineTax).toFixed(2));
      rentalSubtotal += item.rentalFee;
      taxAmount += item.lineTax;
    }
    rentalSubtotal = parseFloat(rentalSubtotal.toFixed(2));
    taxAmount = parseFloat(taxAmount.toFixed(2));
    // Computed from the rounded aggregates directly, rather than summed from
    // each item's already-rounded depositAmount, so it exactly equals
    // Sub-Total + Sales Tax with no compounding-rounding drift between the
    // per-item figures and the printed "Sales Total"/"Rental Deposit" lines.
    const depositTotal = depositWaived ? 0 : parseFloat((rentalSubtotal + taxAmount).toFixed(2));

    // Delivery/pickup/operator requirement + cost were decided up front when
    // the rental was created (not here) — charged now, alongside the rental
    // fee and deposit, rather than trued up later at issue/return.
    const deliveryCost = agreement.delivery_required ? parseFloat(agreement.delivery_cost || 0) : 0;
    const pickupCost = agreement.pickup_required ? parseFloat(agreement.pickup_cost || 0) : 0;
    const operatorFee = agreement.operator_required ? parseFloat(agreement.operator_fee || 0) : 0;
    const serviceFeesTotal = parseFloat((deliveryCost + pickupCost + operatorFee).toFixed(2));
    // Discount agreed on the rental quote this agreement was converted from
    // (0 for a direct rental). Comes off the charge before tax, never the
    // deposit (computed above from the undiscounted fee + tax) — the deposit
    // is still refunded in full on a clean return. Spread over the items'
    // fees and the service fees by amount (lib/ticketDiscount.js), and each
    // item re-taxed on its fee less its share.
    const discountSplit = allocateTicketDiscount([...existingItems.map(i => i.rentalFee), serviceFeesTotal], agreement.discount_amount);
    const discountAmount = discountSplit.discount;
    if (discountAmount > 0) {
      taxAmount = 0;
      existingItems.forEach((item, i) => {
        item.ticketDiscount = discountSplit.shares[i];
        item.lineTax = docCurrency.amount((item.rentalFee - item.ticketDiscount) * (item.tax_rate || 0) / 100, fx);
        taxAmount += item.lineTax;
      });
      taxAmount = parseFloat(taxAmount.toFixed(2));
    }

    const total = parseFloat((rentalSubtotal + taxAmount + depositTotal + serviceFeesTotal - discountAmount).toFixed(2));

    const limitError = isCredit ? creditLimitError(creditCustomer, total, 'This rental') : null;
    if (limitError) return res.status(400).json({ error: limitError });

    // The total is recomputed here at the checkout instant, so it can drift
    // slightly from the estimate the cashier split against (e.g. crossing a
    // billed-hour boundary while the modal was open) — reject rather than
    // silently re-weighting a card leg's amount.
    if (tenderLegs) {
      const legSum = parseFloat(tenderLegs.reduce((sum, leg) => sum + leg.amount, 0).toFixed(2));
      if (Math.abs(legSum - total) > 0.01) return res.status(400).json({ error: `Split tender amounts (${legSum.toFixed(2)}) don't match the rental total (${total.toFixed(2)}) — the total may have changed since checkout was opened. Please re-enter the split.` });
    }

    const tendered = isCredit ? 0 : tenderLegs ? total : parseFloat(amount_tendered || total);
    const changeAmt = isCredit || tenderLegs ? 0 : Math.max(0, parseFloat((tendered - total).toFixed(2)));
    const approvalCode = tenderLegs && tenderLegs.length === 1 ? tenderLegs[0].approval_code : null;

    const transaction_number = await nextNumber(db, 'transactions', 'transaction_number', 'TXN-', 6);
    const finalizeEmployeeId = employee_id || agreement.employee_id;

    const tx = await db.transaction('write');
    let committed = false;
    try {
      const txResult = await tx.execute({ sql: `INSERT INTO transactions (transaction_number,customer_id,employee_id,created_by,salesperson_id,branch_id,drawer_session_id,subtotal,tax_amount,discount_amount,total,payment_method,amount_tendered,change_amount,notes,source,approval_code,discount_pre_tax,rental_deposit,currency,exchange_rate) VALUES (?,?,?,${RENTAL_ARRANGER_SQL},${CUSTOMER_SALESPERSON_SQL},?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?)`, args: [transaction_number, agreement.customer_id, finalizeEmployeeId || null, agreement.id, agreement.customer_id, salesBranchOf(agreement), drawer_session_id || null, rentalSubtotal + depositTotal + serviceFeesTotal, taxAmount, discountAmount, total, method, tendered, changeAmt, `Rental checkout ${agreement.agreement_number}`, 'pos', approvalCode, depositTotal, fx ? fx.currency : null, fx ? fx.exchange_rate : null] });
      const checkoutTxId = Number(txResult.lastInsertRowid);
      // Per-leg rows are what drawer reconciliation and the tender reports
      // sum for a split sale (single-method checkouts fall back to
      // transactions.payment_method there, as before).
      if (tenderLegs) {
        for (const leg of tenderLegs) {
          await tx.execute({ sql: 'INSERT INTO transaction_payments (transaction_id, payment_method, amount, approval_code) VALUES (?,?,?,?)', args: [checkoutTxId, leg.payment_method, leg.amount, leg.approval_code] });
        }
      }

      for (const item of existingItems) {
        await tx.execute({ sql: 'UPDATE rental_agreement_items SET rental_fee = ?, deposit_amount = ? WHERE id = ?', args: [item.rentalFee, item.depositAmount, item.id] });
        const itemLabel = item.parent_item_id != null ? `${item.product_name}${item.is_mandatory ? ' (included)' : ' (accessory)'}` : item.product_name;
        await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_id,product_name,sku,quantity,unit_price,tax_amount,total,ticket_discount) VALUES (?,?,?,?,?,?,?,?,?)`, args: [checkoutTxId, item.product_id, itemLabel, item.sku, item.quantity, item.is_mandatory ? 0 : (item.rentalFee / item.quantity), item.lineTax, item.rentalFee, item.ticketDiscount ?? null] });
      }
      if (depositTotal > 0) {
        await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?,?)`, args: [checkoutTxId, null, 'Refundable Deposit', 'DEPOSIT', 1, depositTotal, 0, depositTotal] });
      }
      if (deliveryCost > 0) {
        await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?)`, args: [checkoutTxId, 'Delivery Fee', 'DELIVERY', 1, deliveryCost, 0, deliveryCost] });
      }
      if (pickupCost > 0) {
        await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?)`, args: [checkoutTxId, 'Pickup Fee', 'PICKUP', 1, pickupCost, 0, pickupCost] });
      }
      if (operatorFee > 0) {
        await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?)`, args: [checkoutTxId, 'Operator Fee', 'OPERATOR', 1, operatorFee, 0, operatorFee] });
      }

      const netRentalSpend = Math.max(0, parseFloat((rentalSubtotal - discountAmount).toFixed(2)));
      const loyaltyPts = Math.floor(netRentalSpend * 0.5);
      await tx.execute({ sql: 'UPDATE customers SET loyalty_points = loyalty_points + ?, total_spent = total_spent + ? WHERE id = ?', args: [loyaltyPts, netRentalSpend, agreement.customer_id] });

      if (isCredit) {
        await tx.execute({ sql: 'UPDATE customers SET account_balance = account_balance + ? WHERE id = ?', args: [total, agreement.customer_id] });
      }

      // checkout_date/checkout_datetime are NOT written here anymore — the
      // rental clock only starts once the item is actually issued/dispatched
      // (PATCH .../issue), which writes those same two columns for real.
      await tx.execute({ sql: `UPDATE rental_agreements SET checkout_transaction_id = ?, deposit_total = ?, status = 'awaiting_issue', employee_id = ?, customer_po_number = ?, pickup_cost_charged = ? WHERE id = ?`, args: [checkoutTxId, depositTotal, finalizeEmployeeId || null, String(customer_po_number || '').trim() || null, pickupCost, req.params.id] });
      await tx.commit();
      committed = true;
      if (isCredit) { try { await runCreditCheck(agreement.customer_id); } catch(e) {} }
      try {
        await logActivity({
          customerId: agreement.customer_id, employeeId: finalizeEmployeeId,
          type: 'rental', subject: `Rental ${agreement.agreement_number} checked out — due ${agreement.due_date}`,
          completed: true,
        });
      } catch(e) {}

      const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
      const { rows: agItems } = await db.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE agreement_id = ?', args: [req.params.id] });
      updated.items = agItems;
      res.json(updated);
    } catch(e) {
      // Once committed, the checkout is saved — rolling back a closed transaction
      // throws and would crash the process (unhandled rejection), so only
      // roll back if the commit itself never happened.
      if (!committed) await tx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Customer PO attachment (required before finalizing a credit rental) ──

// Uploadable while the agreement is still 'pending' (it already has a real
// id from the hold step) — decoupled from checkout finalize so the file
// picker can upload immediately rather than being bundled into the JSON
// checkout payload. Same cloudUpload-or-local-disk-fallback pattern as
// routes/purchase-orders.js's PO attachments, but a single slot on the
// agreement itself (not a join table) — a rental only ever has one customer PO.
router.post('/agreements/:id/po-attachment', requireAnyPermission('rentals_checkout', 'pos'), uploadPoAttachment.single('file'), async (req, res) => {
  try {
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT id FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded or file type not allowed' });

    const cloudResult = await cloudUpload(req.file.buffer, {
      folder: 'pos-system/rental-po-attachments',
      public_id: `rental-${req.params.id}-po-${Date.now()}`,
      resource_type: 'auto',
    });

    let storedName;
    if (cloudResult) {
      storedName = cloudResult.secure_url;
    } else {
      fs.mkdirSync(localPoAttachmentDir, { recursive: true });
      storedName = `rental-${req.params.id}-po-${Date.now()}${path.extname(req.file.originalname)}`;
      fs.writeFileSync(path.join(localPoAttachmentDir, storedName), req.file.buffer);
    }

    await db.execute({ sql: 'UPDATE rental_agreements SET customer_po_attachment_path = ?, customer_po_attachment_name = ? WHERE id = ?', args: [storedName, req.file.originalname, req.params.id] });
    res.status(201).json({ customer_po_attachment_path: storedName, customer_po_attachment_name: req.file.originalname });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/agreements/:id/po-attachment/download', async (req, res) => {
  try {
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT customer_po_attachment_path, customer_po_attachment_name FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement || !agreement.customer_po_attachment_path) return res.status(404).json({ error: 'Not found' });
    if (agreement.customer_po_attachment_path.startsWith('https://')) {
      const downloadUrl = agreement.customer_po_attachment_path.replace('/upload/', '/upload/fl_attachment/');
      return res.redirect(downloadUrl);
    }
    const filePath = path.join(localPoAttachmentDir, agreement.customer_po_attachment_path);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File missing on server' });
    res.setHeader('Content-Disposition', `attachment; filename="${agreement.customer_po_attachment_name || 'purchase-order'}"`);
    res.sendFile(filePath);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Issue / dispatch (hand the item to the customer, or send it out) ──────

// This is what actually starts the rental clock — checkout only collects
// payment. Between the two, a paid agreement sits in 'awaiting_issue' as
// something waiting to be collected/delivered (e.g. stock held off-site).
//
// For a delivery, the security guard's sign-off and the driver's own claim
// may already be on file by the time this runs — see PATCH
// .../security-signoff and PATCH .../claim-delivery below, which split the
// old single office-side step into three (security signs, driver claims and
// signs for custody, driver captures the customer's signature in the field).
// This endpoint stays the one call that actually flips status to 'active'
// and starts the clock either way: called directly by office staff with all
// three signatures at once (the original counter-pickup flow, unchanged),
// or called by the delivery driver with just the customer's signature once
// the other two steps are already done. Fields already on file from an
// earlier step fall back to their existing value instead of being required
// again — a driver's request body won't include security_employee_id/
// security_signature/delivery_driver_id at all.
// ─── Check-out / check-in photos ──────────────────────────────────────────
// Photos of the item(s) at each handover: issue (counter or the delivery
// driver at the customer's), pickup (the driver collecting) and return (the
// counter signing it back in). Each of those steps is refused until at least
// one photo for it has been taken (pendingPhotoCount); completing the step
// stamps used_at, after which they stay on the record. Local files live in
// uploads/rental-photos (a PROTECTED_UPLOAD_DIRS folder); Cloudinary when set.
const rentalPhotoDir = path.join(__dirname, '../uploads/rental-photos');
const rentalPhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
});
const RENTAL_PHOTO_STAGES = ['issue', 'pickup', 'return'];
const RENTAL_PHOTO_SELECT = `SELECT p.*, CASE WHEN p.stored_name LIKE 'https://%' THEN p.stored_name ELSE '/uploads/rental-photos/' || p.stored_name END as url,
  e.first_name || ' ' || e.last_name as uploaded_by_name
  FROM rental_agreement_photos p LEFT JOIN employees e ON e.id = p.uploaded_by`;

async function rentalPhotos(agreementId) {
  return (await db.execute({ sql: `${RENTAL_PHOTO_SELECT} WHERE p.agreement_id = ? ORDER BY p.id`, args: [agreementId] })).rows;
}
async function pendingPhotoCount(agreementId, stage) {
  const { rows: [r] } = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM rental_agreement_photos WHERE agreement_id = ? AND stage = ? AND used_at IS NULL', args: [agreementId, stage] });
  return Number(r.n);
}
const photoRequiredError = stage => `Take at least one photo of the item(s) at ${stage} first`;
async function stampPhotos(executor, agreementId, stage, at) {
  await executor.execute({ sql: 'UPDATE rental_agreement_photos SET used_at = ? WHERE agreement_id = ? AND stage = ? AND used_at IS NULL', args: [at, agreementId, stage] });
}

const isGuard = emp => !!emp.is_security && can(emp.permissions, 'rentals_security_signoff');

// Who may add/remove a stage's photos, and whether that stage is open now.
function photoStageError(stage, a, emp) {
  if (!RENTAL_PHOTO_STAGES.includes(stage)) return [400, 'Stage must be issue, pickup or return'];
  const p = emp.permissions;
  if (stage === 'issue') {
    if (a.status !== 'awaiting_issue') return [400, `This rental is ${a.status}, not awaiting issue`];
    if (!can(p, 'rentals_issue') && !(emp.is_driver && can(p, 'rentals_confirm_delivery') && a.delivery_driver_id === emp.id) && !isGuard(emp)) return [403, 'Only staff issuing this rental, its delivery driver or security can add issue photos'];
  } else if (stage === 'pickup') {
    if (a.status !== 'active' || !a.pickup_required) return [400, 'This rental has no pickup to photograph'];
    if (a.pickup_confirmed_at) return [400, 'Pickup has already been confirmed'];
    if (!can(p, 'rentals_issue') && !(emp.is_driver && can(p, 'rentals_confirm_pickup') && a.pickup_driver_id === emp.id)) return [403, 'Only the driver assigned to this pickup can add pickup photos'];
  } else {
    if (a.status !== 'active') return [400, `This rental is ${a.status} — nothing to return`];
    if (!can(p, 'rentals_returns') && !isGuard(emp)) return [403, 'Missing permission: rentals_returns'];
  }
  return null;
}

// ?with_items=1 → { photos, items }: the agreement's items (name, SKU, qty) for
// the photo step's "which item" box — drivers and guards can't open the agreement.
router.get('/agreements/:id/photos', requireAnyPermission('rentals_issue', 'rentals_confirm_delivery', 'rentals_confirm_pickup', 'rentals_returns', 'rentals_security_signoff'), async (req, res) => {
  try {
    const photos = await rentalPhotos(req.params.id);
    if (!req.query.with_items) return res.json(photos);
    const { rows: items } = await db.execute({ sql: 'SELECT id, parent_item_id, product_name, sku, quantity, quantity_returned FROM rental_agreement_items WHERE agreement_id = ? ORDER BY COALESCE(parent_item_id, id), id', args: [req.params.id] });
    res.json({ photos, items });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/agreements/:id/photos', requireAnyPermission('rentals_issue', 'rentals_confirm_delivery', 'rentals_confirm_pickup', 'rentals_returns', 'rentals_security_signoff'), (req, res, next) => {
  rentalPhotoUpload.single('photo')(req, res, err => err ? res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Photo is larger than 15 MB' : err.message }) : next());
}, async (req, res) => {
  try {
    const { rows: [a] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!a) return res.status(404).json({ error: 'Not found' });
    const stage = String(req.body.stage || '');
    const err = photoStageError(stage, a, req.employee);
    if (err) return res.status(err[0]).json({ error: err[1] });
    if (!req.file) return res.status(400).json({ error: 'No photo uploaded, or the file is not an image' });
    let item = null;
    if (req.body.item_id) {
      ({ rows: [item] } = await db.execute({ sql: 'SELECT id, product_name, sku FROM rental_agreement_items WHERE id = ? AND agreement_id = ?', args: [req.body.item_id, a.id] }));
      if (!item) return res.status(400).json({ error: 'That item is not on this rental' });
    } else if (req.body.item_id === '') item = { id: null, sku: null, product_name: 'Several items' };
    const base = `rental${a.id}-${stage}-${Date.now()}-${Math.round(Math.random() * 1e6)}`;
    let storedName;
    const cloud = await cloudUpload(req.file.buffer, { folder: 'pos-system/rental-photos', public_id: base, resource_type: 'image' });
    if (cloud) storedName = cloud.secure_url;
    else {
      fs.mkdirSync(rentalPhotoDir, { recursive: true });
      storedName = `${base}${(path.extname(req.file.originalname) || '.jpg').toLowerCase().replace(/[^.\w]/g, '')}`;
      fs.writeFileSync(path.join(rentalPhotoDir, storedName), req.file.buffer);
    }
    await db.execute({ sql: 'INSERT INTO rental_agreement_photos (agreement_id, stage, stored_name, original_name, mime_type, file_size, uploaded_by, item_id, item_sku, item_name) VALUES (?,?,?,?,?,?,?,?,?,?)',
      args: [a.id, stage, storedName, req.file.originalname, req.file.mimetype, req.file.size, req.employee?.id || null, item?.id || null, item?.sku || null, item?.product_name || null] });
    res.status(201).json(await rentalPhotos(a.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Only while its step hasn't been completed.
router.delete('/agreements/:id/photos/:pid', requireAnyPermission('rentals_issue', 'rentals_confirm_delivery', 'rentals_confirm_pickup', 'rentals_returns', 'rentals_security_signoff'), async (req, res) => {
  try {
    const { rows: [ph] } = await db.execute({ sql: 'SELECT * FROM rental_agreement_photos WHERE id = ? AND agreement_id = ?', args: [req.params.pid, req.params.id] });
    if (!ph) return res.status(404).json({ error: 'Not found' });
    if (ph.used_at) return res.status(400).json({ error: 'This photo is part of a completed handover and stays on the record' });
    const { rows: [a] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    const err = photoStageError(ph.stage, a, req.employee);
    if (err) return res.status(err[0]).json({ error: err[1] });
    if (!/^https:/.test(ph.stored_name)) fs.rmSync(path.join(rentalPhotoDir, path.basename(ph.stored_name)), { force: true });
    await db.execute({ sql: 'DELETE FROM rental_agreement_photos WHERE id = ?', args: [ph.id] });
    res.json(await rentalPhotos(a.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── FleetHub units (lib/fleethub.js) ─────────────────────────────────────
// For the Issue / Hand Over / Security Sign-Off pickers: the fleet-tracked
// lines still to go out with FleetHub's units and their readiness. For Check
// In / Process Return / Replace Item: the units out on each line (local, so
// it works with FleetHub down). No amounts, so guards may read it.
router.get('/agreements/:id/fleet-units', requireAuth, async (req, res) => {
  try {
    const p = req.employee && req.employee.permissions;
    if (!req.apiKey && !(canManageRentals(p) || can(p, 'rentals_issue') || can(p, 'rentals_security_signoff') || can(p, 'rentals_returns'))) return res.status(403).json({ error: 'Missing permission: rentals' });
    const { rows: [a] } = await db.execute({ sql: 'SELECT id, status FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!a) return res.status(404).json({ error: 'Not found' });
    const out = { enabled: fleethub.enabled(), issue: [], issued: await fleethub.issuedUnits(db, a.id) };
    if (a.status === 'awaiting_issue' && out.enabled) {
      try { out.issue = await fleethub.issuePlan(db, a.id); }
      catch (e) { if (e instanceof fleethub.FleetHubError) return res.status(502).json({ error: e.message }); throw e; }
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Ready-now counts per SKU for the booking screens (New Rental, rental and
// Special Project quotes). Shown, never enforced — Issue is the gate.
router.get('/fleet-readiness', requireAuth, async (req, res) => {
  try {
    const p = req.employee && req.employee.permissions;
    if (!req.apiKey && !(canManageRentals(p) || can(p, 'quotations') || can(p, 'special_projects'))) return res.status(403).json({ error: 'Missing permission: rentals' });
    const skus = String(req.query.skus || '').split(',').map(s => s.trim()).filter(Boolean);
    res.json({ enabled: fleethub.enabled(), items: await fleethub.readiness(skus) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// FleetHub's units for a rental item's SKU — Replace Item's replacement picker.
router.get('/fleet-units', requireRentalsManage, async (req, res) => {
  try {
    if (!fleethub.enabled()) return res.json({ enabled: false, units: [] });
    res.json({ enabled: true, units: await fleethub.unitsForSku(String(req.query.sku || '').trim()) });
  } catch (e) { res.status(e instanceof fleethub.FleetHubError ? 502 : 500).json({ error: e.message }); }
});

router.patch('/agreements/:id/issue', requireAnyPermission('rentals_issue', 'rentals_confirm_delivery', 'rentals_security_signoff'), async (req, res) => {
  try {
    // Whether delivery/an operator is needed, and what it costs, was already
    // decided (and charged for) when the rental was created — this step only
    // assigns WHO does it, for whichever of those the agreement already flags
    // as required.
    let { employee_id, delivery_driver_id, operator_id, issued_at, security_employee_id, customer_name, customer_signature, security_signature } = req.body;
    const { manager_pin, manager_signature } = req.body;
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    if (agreement.status !== 'awaiting_issue') return res.status(400).json({ error: `This agreement is ${agreement.status}, not awaiting issue` });

    const securityAlreadyDone = !!agreement.issue_security_employee_id;
    const driverAlreadyDone = !!agreement.delivery_driver_confirmed_at;

    // A caller without rentals_issue is completing their own delivery claim
    // in the field, not running the office counter flow — lock this down to
    // exactly the driver who claimed it, and only once they actually have
    // (claiming is PATCH .../claim-delivery, below).
    //
    // Security can hand over a rental the customer collects at the counter
    // (no delivery) from My Verifications: they sign as the guard
    // themselves, the customer signs, the clock starts now — no back-dating,
    // and nothing financial is involved (it's already paid).
    // It's issued from where the equipment is — except the driver finishing a
    // delivery they already signed out from there.
    const deliveringIt = req.employee.is_driver && driverAlreadyDone && agreement.delivery_driver_id === req.employee.id;
    if (!deliveringIt) {
      const elsewhere = await rentalIssueBranchError(db, req.employee, agreement.branch_id);
      if (elsewhere) return res.status(403).json({ error: elsewhere, code: 'issue_location' });
    }
    if (!can(req.employee.permissions, 'rentals_issue')) {
      const isDriver = req.employee.is_driver && can(req.employee.permissions, 'rentals_confirm_delivery');
      if (isDriver && agreement.delivery_driver_id === req.employee.id && driverAlreadyDone) {
        // the delivery driver completing their own delivery
      } else if (isGuard(req.employee) && !agreement.delivery_required) {
        security_employee_id = req.employee.id;
        employee_id = req.employee.id;
        issued_at = null; delivery_driver_id = null; operator_id = agreement.operator_id || null;
        if (!String(customer_name || '').trim()) return res.status(400).json({ error: "Enter the name of the person collecting it" });
        if (agreement.operator_required && !operator_id) return res.status(400).json({ error: 'This rental needs an operator assigned — the rental desk issues it' });
      } else if (isGuard(req.employee)) {
        return res.status(403).json({ error: 'A delivery is handed over by its driver — sign off from My Verifications instead' });
      } else {
        return res.status(403).json({ error: 'This delivery has not been claimed and signed for by you yet' });
      }
    }

    // Chain-of-custody checkpoints — required, not optional, so an item
    // can't leave the premises without a security guard verifying (and
    // signing for) it and the customer signing for it. See database.js's
    // migration comment for why these live as their own columns rather
    // than reusing employee_id. Security's sign-off may already be on file
    // (self-service, see PATCH .../security-signoff) — don't re-require or
    // overwrite it in that case.
    const securityEmployeeId = security_employee_id || agreement.issue_security_employee_id;
    if (!securityEmployeeId) return res.status(400).json({ error: 'Select the security employee who verified this item leaving' });
    if (!customer_signature) return res.status(400).json({ error: 'Customer signature is required to issue this rental' });
    if (!securityAlreadyDone && !security_signature) return res.status(400).json({ error: "The security employee's signature is required to issue this rental" });
    if (!(await pendingPhotoCount(agreement.id, 'issue'))) return res.status(400).json({ error: photoRequiredError('issue'), code: 'photos_required' });
    // The manager signs too — here with their PIN, or already on file (PATCH
    // .../manager-signoff). A delivery the driver already signed out isn't
    // held up for it: drivers can't take one until it's signed.
    let manager = null;
    if (!agreement.issue_manager_confirmed_at && !deliveringIt) {
      if (!manager_pin) return res.status(400).json({ error: 'A manager must sign off before this rental is issued — enter the manager PIN', code: 'manager_signoff_required' });
      const signer = await validateOverridePin(manager_pin, 'rentals_issue_authorize');
      if (!signer) return res.status(403).json({ error: "That PIN isn't a manager who can sign off rentals", code: 'manager_pin_invalid' });
      manager = { id: signer.id, signature: manager_signature || null };
    }

    // Defaults to the moment this request is processed, but staff can back-date
    // it to when the item actually went out (e.g. it sat ready at the counter
    // for a while first) — same pattern as the return endpoint's returned_at,
    // since this is what the rental clock and all fee calculations run from.
    let issuedAt = new Date();
    if (issued_at) {
      const parsed = new Date(issued_at);
      if (isNaN(parsed.getTime())) return res.status(400).json({ error: 'Invalid start date/time' });
      if (parsed.getTime() > Date.now() + 5 * 60000) return res.status(400).json({ error: 'Start date/time cannot be in the future' });
      issuedAt = parsed;
    }
    const today = issuedAt.toISOString().slice(0, 10);

    const customerSigPath = await uploadSignature(customer_signature, `rental-${req.params.id}-issue-customer`);
    if (!customerSigPath) return res.status(400).json({ error: 'Invalid customer signature image' });
    const guardSigPath = securityAlreadyDone ? agreement.issue_security_signature : await uploadSignature(security_signature, `rental-${req.params.id}-issue-guard`);
    if (!guardSigPath) return res.status(400).json({ error: 'Invalid security signature image' });
    if (manager) {
      try { manager.signature = await resolveApprovalSignature(db, manager.id, manager.signature); }
      catch(e) {
        const none = e.code === 'signature_required';
        return res.status(e.status || 400).json({ error: none ? 'This manager has no saved signature — they need to sign in the Manager Signature box' : e.message, code: none ? 'manager_signature_required' : e.code });
      }
    }
    const securityConfirmedAt = securityAlreadyDone ? agreement.issue_security_confirmed_at : issuedAt.toISOString();
    const deliveryDriverId = agreement.delivery_required ? (delivery_driver_id || agreement.delivery_driver_id || null) : null;

    // FleetHub gate (lib/fleethub.js): each fleet-tracked unit going out is
    // checked out there first — refused unless it passed its pre-rental
    // checklist — and undone if the agreement then can't be issued. A
    // delivery's units were already checked out at security sign-off.
    let fleetOut = [];
    if (fleethub.enabled()) {
      try {
        const plan = await fleethub.issuePlan(db, agreement.id);
        if (plan.some(p => p.need) && !can(req.employee.permissions, 'rentals_issue') && !isGuard(req.employee)) {
          return res.status(409).json({ error: "The fleet units for this delivery weren't picked at security sign-off — the rental desk has to issue it", code: 'fleet_units_required' });
        }
        fleetOut = await fleethub.checkOut(db, agreement, fleethub.chosenUnits(plan, req.body.fleet_units), { employeeId: req.employee.id });
      } catch (e) {
        if (e instanceof fleethub.FleetHubError) return res.status(409).json({ error: e.message, code: 'fleet_unit' });
        throw e;
      }
    }

    try {
    await db.execute({
      sql: `UPDATE rental_agreements SET
        status = 'active',
        checkout_date = ?, checkout_datetime = ?,
        issued_at = ?, issued_by = ?,
        delivery_driver_id = ?, operator_id = ?,
        issue_security_employee_id = ?, issue_security_confirmed_at = ?, issue_customer_name = ?, issue_customer_signature = ?, issue_security_signature = ?,
        issue_manager_id = COALESCE(?, issue_manager_id), issue_manager_signature = COALESCE(?, issue_manager_signature), issue_manager_confirmed_at = COALESCE(?, issue_manager_confirmed_at)
        WHERE id = ?`,
      args: [
        today, issuedAt.toISOString(),
        issuedAt.toISOString(), employee_id || agreement.employee_id || null,
        deliveryDriverId,
        agreement.operator_required ? (operator_id || null) : null,
        securityEmployeeId, securityConfirmedAt, (customer_name || agreement.issue_customer_name || null), customerSigPath, guardSigPath,
        manager ? manager.id : null, manager ? manager.signature : null, manager ? new Date().toISOString() : null,
        req.params.id,
      ],
    });
    } catch (e) {
      await fleethub.undoCheckout(db, fleetOut);
      throw e;
    }
    try { await fleethub.markIssued(db, agreement.id, issuedAt.toISOString()); } catch (e) { console.error('[fleethub] mark issued failed:', e.message); }
    await stampPhotos(db, agreement.id, 'issue', issuedAt.toISOString());

    const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    const { rows: agItems } = await db.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE agreement_id = ?', args: [req.params.id] });
    updated.items = agItems;
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Delivery: security sign-off + driver claim (field confirmation) ──────
// Splits a delivery's issue into three checkpoints instead of one combined
// office-side step (which doesn't work when the customer isn't at the
// counter): security signs off that the item is clear to leave (self-
// service — the logged-in guard IS the signer, no picker needed), then a
// driver claims the job and signs for custody (first-come-first-served, like
// the existing "Deliveries Needed" pool already works — delivery has never
// had a pre-assignment step the way pickup does), then that same driver
// captures the customer's signature in the field via PATCH .../issue above,
// which is what actually starts the rental clock. Neither step here touches
// `status` — a claimed-but-not-yet-signed-for delivery is still
// 'awaiting_issue' underneath, just displayed as 'out_for_delivery' (see the
// display_status CASE expressions below).
// A manager signs a paid rental off to go out, ahead of the handover: as
// themselves, with their saved signature or one drawn now (`signature`).
// Deliveries need it before a driver takes them; a counter handover can take
// it at the Issue screen instead (manager_pin).
router.patch('/agreements/:id/manager-signoff', requirePermission('rentals_issue_authorize'), async (req, res) => {
  try {
    if (!req.employee) return res.status(403).json({ error: 'A signed-in manager has to sign' });
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT id, status, issue_manager_confirmed_at FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    if (agreement.status !== 'awaiting_issue') return res.status(400).json({ error: `This agreement is ${agreement.status}, not awaiting issue` });
    if (agreement.issue_manager_confirmed_at) return res.status(400).json({ error: 'A manager has already signed off on this rental' });
    let signature;
    try { signature = await resolveApprovalSignature(db, req.employee.id, req.body.signature); }
    catch(e) { return res.status(e.status || 400).json({ error: e.message, code: e.code }); }
    const at = new Date().toISOString();
    await db.execute({ sql: 'UPDATE rental_agreements SET issue_manager_id = ?, issue_manager_signature = ?, issue_manager_confirmed_at = ? WHERE id = ? AND issue_manager_confirmed_at IS NULL', args: [req.employee.id, signature, at, agreement.id] });
    res.json({ id: agreement.id, issue_manager_id: req.employee.id, issue_manager_confirmed_at: at });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.patch('/agreements/:id/security-signoff', requirePermission('rentals_security_signoff'), async (req, res) => {
  try {
    if (!req.employee.is_security) return res.status(403).json({ error: 'Only security-flagged employees can sign off on a delivery' });
    const { security_signature } = req.body;
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    if (!agreement.delivery_required) return res.status(400).json({ error: 'This agreement does not require delivery' });
    if (agreement.status !== 'awaiting_issue') return res.status(400).json({ error: `This agreement is ${agreement.status}, not awaiting issue` });
    if (agreement.issue_security_employee_id) return res.status(400).json({ error: 'Security has already signed off on this delivery' });
    const sigPath = await uploadSignature(security_signature, `rental-${req.params.id}-issue-guard`);
    if (!sigPath) return res.status(400).json({ error: 'Signature is required to sign off' });
    // The guard sees what's loaded, so a delivery's fleet units are picked
    // and checked out in FleetHub here (lib/fleethub.js); the driver's issue
    // later just marks them issued.
    let fleetOut = [];
    if (fleethub.enabled()) {
      try {
        const plan = await fleethub.issuePlan(db, agreement.id);
        fleetOut = await fleethub.checkOut(db, agreement, fleethub.chosenUnits(plan, req.body.fleet_units), { employeeId: req.employee.id });
      } catch (e) {
        if (e instanceof fleethub.FleetHubError) return res.status(409).json({ error: e.message, code: 'fleet_unit' });
        throw e;
      }
    }
    try {
      await db.execute({ sql: 'UPDATE rental_agreements SET issue_security_employee_id = ?, issue_security_confirmed_at = ?, issue_security_signature = ? WHERE id = ?', args: [req.employee.id, new Date().toISOString(), sigPath, req.params.id] });
    } catch (e) {
      await fleethub.undoCheckout(db, fleetOut);
      throw e;
    }
    const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.patch('/agreements/:id/claim-delivery', requirePermission('rentals_confirm_delivery'), async (req, res) => {
  try {
    if (!req.employee.is_driver) return res.status(403).json({ error: 'Only drivers can claim a delivery' });
    const { driver_signature } = req.body;
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    if (!agreement.delivery_required) return res.status(400).json({ error: 'This agreement does not require delivery' });
    if (agreement.status !== 'awaiting_issue') return res.status(400).json({ error: `This agreement is ${agreement.status}, not awaiting issue` });
    if (!agreement.issue_security_employee_id) return res.status(400).json({ error: 'Security must verify this item before it can go out for delivery' });
    if (!agreement.issue_manager_confirmed_at) return res.status(400).json({ error: 'A manager must sign off on this rental before it can go out for delivery', code: 'manager_signoff_required' });
    if (agreement.delivery_driver_id && agreement.delivery_driver_id !== req.employee.id) return res.status(403).json({ error: 'This delivery has already been claimed by a different driver' });
    if (agreement.delivery_driver_confirmed_at) return res.status(400).json({ error: 'This delivery has already been claimed and signed for' });
    const sigPath = await uploadSignature(driver_signature, `rental-${req.params.id}-issue-delivery-driver`);
    if (!sigPath) return res.status(400).json({ error: 'Signature is required to claim this delivery' });
    await db.execute({ sql: 'UPDATE rental_agreements SET delivery_driver_id = ?, delivery_driver_confirmed_at = ?, delivery_driver_signature = ? WHERE id = ?', args: [req.employee.id, new Date().toISOString(), sigPath, req.params.id] });
    const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Pickup driver assignment + field confirmation ────────────────────────
// Splits the pickup leg into two steps: a dispatcher assigns a driver ahead
// of the actual pickup (this doesn't touch billing — pickup_cost was already
// charged at checkout), then that driver confirms the physical collection
// themselves from their own login (My Deliveries dashboard), with the
// customer's name and signature as the sign-off. Process Return still does
// the financial settlement afterward — see the /return handler below, which
// picks up pickup_driver_id and skips re-collecting a driver signature once
// pickup_confirmed_at is already set.
// ─── Change the pickup after the fact ─────────────────────────────────────
// Add a pickup to a rental that didn't have one, change its address or fee,
// or cancel it (the customer brings it back themselves). Before payment
// that's just editing what checkout will charge. Once paid, the difference
// from the pickup fee charged at checkout (pickup_cost_charged) is kept in
// service_adjustment_total and settled with the return — owed for a pickup
// added, credited for one cancelled.
const pickupAdjustmentLabel = amt => amt > 0 ? 'Pickup Fee (added after checkout)' : 'Pickup Fee Credit (pickup cancelled or reduced)';

router.patch('/agreements/:id/pickup-service', requirePermission('rentals_issue'), async (req, res) => {
  try {
    const { action, pickup_cost, pickup_address, reason, employee_id } = req.body;
    if (!['add', 'update', 'cancel'].includes(action)) return res.status(400).json({ error: 'Choose add, update or cancel' });
    const { rows: [a] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!a) return res.status(404).json({ error: 'Not found' });
    if (!['pending', 'awaiting_issue', 'active'].includes(a.status)) return res.status(400).json({ error: `This rental is ${a.status} — its pickup can no longer be changed` });
    if (a.pickup_confirmed_at) return res.status(400).json({ error: 'The pickup has already been done' });
    if (action === 'add' && a.pickup_required) return res.status(400).json({ error: 'This rental already has a pickup — change it instead' });
    if (action !== 'add' && !a.pickup_required) return res.status(400).json({ error: 'This rental has no pickup' });

    let newRequired = a.pickup_required ? 1 : 0, newCost = parseFloat(a.pickup_cost || 0), newAddress = a.pickup_address;
    if (action === 'cancel') {
      if (!reason || !String(reason).trim()) return res.status(400).json({ error: 'Give a reason for cancelling the pickup' });
      newRequired = 0;
    } else {
      const cost = parseFloat(pickup_cost);
      if (!(cost >= 0)) return res.status(400).json({ error: 'Enter the pickup fee (0 for no charge)' });
      if (!String(pickup_address || '').trim()) return res.status(400).json({ error: "Enter the pickup address — ask the customer where it's being collected from, even if it's their own address" });
      newRequired = 1; newCost = docCurrency.amount(cost, docCurrency.docFx(a)); newAddress = String(pickup_address).trim();
    }

    // What was charged at checkout — recorded at checkout since this
    // change; for older rentals, it's the pickup as it stood before any change.
    const paid = !!a.checkout_transaction_id;
    const charged = a.pickup_cost_charged != null ? parseFloat(a.pickup_cost_charged) : (a.pickup_required ? parseFloat(a.pickup_cost || 0) : 0);
    const newAdjustment = paid ? parseFloat(((newRequired ? newCost : 0) - charged).toFixed(2)) : 0;
    const feeChange = parseFloat((newAdjustment - (a.service_adjustment_total || 0)).toFixed(2));

    const tx = await db.transaction('write');
    try {
      await tx.execute({ sql: `UPDATE rental_agreements SET pickup_required = ?, pickup_cost = ?, pickup_address = ?, pickup_cost_charged = ?, service_adjustment_total = ?${newRequired ? '' : ', pickup_driver_id = NULL, pickup_driver_assigned_at = NULL, pickup_scheduled_start = NULL, pickup_scheduled_end = NULL, pickup_schedule_notes = NULL'} WHERE id = ?`,
        args: [newRequired, newRequired ? newCost : 0, newRequired ? newAddress : a.pickup_address, paid ? charged : null, newAdjustment, req.params.id] });
      await tx.execute({ sql: 'INSERT INTO rental_pickup_changes (agreement_id, action, old_required, new_required, old_cost, new_cost, old_address, new_address, fee_adjustment, reason, employee_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        args: [req.params.id, action, a.pickup_required ? 1 : 0, newRequired, a.pickup_required ? a.pickup_cost : null, newRequired ? newCost : null, a.pickup_address || null, newRequired ? newAddress : null, feeChange, reason ? String(reason).trim() : null, employee_id || null] });
      await tx.commit();
    } catch(e) { try { await tx.rollback(); } catch(_) {} throw e; }
    try {
      await logActivity({ customerId: a.customer_id, employeeId: employee_id, type: 'rental',
        subject: `Rental ${a.agreement_number} — pickup ${action === 'add' ? 'added' : action === 'cancel' ? 'cancelled' : 'changed'}`,
        description: [reason, paid && feeChange ? `Fee ${feeChange > 0 ? '+' : ''}${feeChange.toFixed(2)} settled at return` : null].filter(Boolean).join(' — '), completed: true });
    } catch(e) {}
    const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    res.json({ ...updated, fee_change: feeChange });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Dispatch schedule ───────────────────────────────────────────────────
// Books when a rental's delivery or pickup happens (a time, or a window with
// an end) and, optionally, which driver does it. A delivery can be booked
// any time before the item goes out; a pickup any time before it's collected.
// A driver already booked for an overlapping job is allowed but warned about.
const DEFAULT_JOB_MS = 60 * 60000;

function dispatchJobs(a) {
  const jobs = [];
  const now = Date.now();
  if (a.delivery_required) {
    const done = a.status === 'active' || a.status === 'returned';
    const start = a.delivery_scheduled_start, end = a.delivery_scheduled_end;
    jobs.push({ leg: 'delivery', start, end, driver_id: a.delivery_driver_id, driver_name: a.delivery_driver_name, notes: a.delivery_schedule_notes,
      state: done ? 'done' : a.delivery_driver_confirmed_at ? 'out' : (start && new Date(end || start).getTime() < now ? 'late' : 'pending'),
      open: !done && ['pending', 'awaiting_issue'].includes(a.status) });
  }
  if (a.pickup_required) {
    const done = !!a.pickup_confirmed_at || a.status === 'returned';
    const start = a.pickup_scheduled_start, end = a.pickup_scheduled_end;
    jobs.push({ leg: 'pickup', start, end, driver_id: a.pickup_driver_id, driver_name: a.pickup_driver_name, notes: a.pickup_schedule_notes,
      state: done ? 'done' : (start && new Date(end || start).getTime() < now ? 'late' : 'pending'),
      open: !done && ['pending', 'awaiting_issue', 'active'].includes(a.status) });
  }
  return jobs;
}

const DISPATCH_SELECT = `SELECT ra.id, ra.agreement_number, ra.status, ra.is_paused, ra.due_date, ra.checkout_datetime, ra.branch_id,
    ra.delivery_required, ra.delivery_address, ra.delivery_driver_id, ra.delivery_driver_confirmed_at, ra.delivery_scheduled_start, ra.delivery_scheduled_end, ra.delivery_schedule_notes,
    ra.pickup_required, ra.pickup_address, ra.pickup_driver_id, ra.pickup_confirmed_at, ra.pickup_scheduled_start, ra.pickup_scheduled_end, ra.pickup_schedule_notes, ra.customer_pickup,
    c.first_name || ' ' || c.last_name as customer_name, c.phone as customer_phone,
    c.address as customer_address, c.city as customer_city, c.state as customer_state, c.zip as customer_zip,
    b.name as branch_name,
    dd.first_name || ' ' || dd.last_name as delivery_driver_name, pd.first_name || ' ' || pd.last_name as pickup_driver_name,
    (SELECT GROUP_CONCAT(product_name || COALESCE(' [' || NULLIF(sku, '') || ']', '') || ' x' || quantity, ', ') FROM rental_agreement_items WHERE agreement_id = ra.id AND parent_item_id IS NULL) as item_summary
  FROM rental_agreements ra
  LEFT JOIN customers c ON ra.customer_id = c.id
  LEFT JOIN branches b ON ra.branch_id = b.id
  LEFT JOIN employees dd ON ra.delivery_driver_id = dd.id
  LEFT JOIN employees pd ON ra.pickup_driver_id = pd.id`;

// Jobs (deliveries + pickups) booked between two store-local dates, plus the
// open ones not booked yet.
router.get('/dispatch-schedule', requireRentalsManage, async (req, res) => {
  try {
    const { from, to, driver_id, branch_id } = req.query;
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    if (!iso.test(from || '') || !iso.test(to || '') || to < from) return res.status(400).json({ error: 'Choose a valid date range' });
    const { timeZone } = await loadClosedDaySettings(db);
    const rangeStart = zonedTimeToUtc(from, '00:00', timeZone);
    const next = new Date(`${to}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
    const rangeEnd = zonedTimeToUtc(next.toISOString().slice(0, 10), '00:00', timeZone);
    let sql = `${DISPATCH_SELECT} WHERE (ra.delivery_required = 1 OR ra.pickup_required = 1) AND ra.status IN ('pending','awaiting_issue','active','returned')
      AND (ra.status != 'returned' OR ra.pickup_scheduled_start >= ? OR ra.delivery_scheduled_start >= ?)`;
    const args = [rangeStart.toISOString(), rangeStart.toISOString()];
    if (branch_id) { sql += ' AND ra.branch_id = ?'; args.push(branch_id); }
    const { rows } = await db.execute({ sql: sql + ' LIMIT 1000', args });
    const scheduled = [], unscheduled = [];
    for (const a of rows) {
      for (const job of dispatchJobs(a)) {
        if (driver_id && String(job.driver_id) !== String(driver_id)) continue;
        const row = { ...job, agreement: a };
        if (job.start) {
          const t = new Date(job.start);
          if (t >= rangeStart && t < rangeEnd) scheduled.push(row);
        } else if (job.open) unscheduled.push(row);
      }
    }
    scheduled.sort((x, y) => new Date(x.start) - new Date(y.start));
    unscheduled.sort((x, y) => String(x.agreement.due_date).localeCompare(String(y.agreement.due_date)));
    res.json({ from, to, time_zone: timeZone, scheduled, unscheduled });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Validates and saves one leg's booking for agreement row `a` (DISPATCH_SELECT
// shape). Throws an error with .userError for bad input; returns warnings
// (driver double-booked, pickup after the due date). Shared by Schedule and
// the New Rental form (POST /agreements).
async function applyDispatchSchedule(a, leg, { start, end, driver_id, notes }) {
  const fail = msg => { const e = new Error(msg); e.userError = true; throw e; };
  const startAt = new Date(start), endAt = end ? new Date(end) : null;
  if (!start || isNaN(startAt)) fail('Choose the date and time');
  if (endAt && (isNaN(endAt) || endAt <= startAt)) fail('The window must end after it starts');

  let driverId = driver_id ? parseInt(driver_id) : null;
  if (driverId) {
    const { rows: [driver] } = await db.execute({ sql: 'SELECT id FROM employees WHERE id = ? AND is_driver = 1 AND active = 1', args: [driverId] });
    if (!driver) fail('Selected employee is not flagged as a driver');
    if (leg === 'delivery' && a.delivery_driver_confirmed_at && a.delivery_driver_id !== driverId) fail('A driver has already signed for this delivery — it can\'t be given to someone else');
  }

  const warnings = [];
  if (driverId) {
    // Other open jobs booked for this driver that overlap this window.
    const mineEnd = endAt || new Date(startAt.getTime() + DEFAULT_JOB_MS);
    const { rows: others } = await db.execute({ sql: `${DISPATCH_SELECT} WHERE ra.id != ? AND ra.status IN ('pending','awaiting_issue','active') AND (ra.delivery_driver_id = ? OR ra.pickup_driver_id = ?)`, args: [a.id, driverId, driverId] });
    for (const o of others) {
      for (const j of dispatchJobs(o)) {
        if (!j.start || !j.open || j.state === 'done' || String(j.driver_id) !== String(driverId)) continue;
        const js = new Date(j.start), je = j.end ? new Date(j.end) : new Date(js.getTime() + DEFAULT_JOB_MS);
        if (js < mineEnd && je > startAt) warnings.push({ type: 'driver_busy', leg: j.leg, agreement_number: o.agreement_number, at: js.toISOString() });
      }
    }
  }
  if (leg === 'pickup') {
    const dueAt = dueDateTime(a);
    if (dueAt ? startAt > dueAt : a.due_date && startAt.toISOString().slice(0, 10) > a.due_date) warnings.push({ type: 'after_due', due_date: a.due_date });
  }

  const driverSql = driverId ? (leg === 'pickup' ? ', pickup_driver_id = ?, pickup_driver_assigned_at = COALESCE(pickup_driver_assigned_at, ?)' : ', delivery_driver_id = ?') : '';
  const driverArgs = driverId ? (leg === 'pickup' ? [driverId, new Date().toISOString()] : [driverId]) : [];
  await db.execute({ sql: `UPDATE rental_agreements SET ${leg}_scheduled_start = ?, ${leg}_scheduled_end = ?, ${leg}_schedule_notes = ?${driverSql} WHERE id = ?`,
    args: [startAt.toISOString(), endAt ? endAt.toISOString() : null, notes && String(notes).trim() ? String(notes).trim() : null, ...driverArgs, a.id] });
  return warnings;
}

router.patch('/agreements/:id/schedule-dispatch', requirePermission('rentals_issue'), async (req, res) => {
  try {
    const { leg, start, end, driver_id, notes, clear } = req.body;
    if (!['delivery', 'pickup'].includes(leg)) return res.status(400).json({ error: 'Choose delivery or pickup' });
    const { rows: [a] } = await db.execute({ sql: `${DISPATCH_SELECT} WHERE ra.id = ?`, args: [req.params.id] });
    if (!a) return res.status(404).json({ error: 'Not found' });
    if (leg === 'delivery') {
      if (!a.delivery_required) return res.status(400).json({ error: 'This rental doesn\'t include delivery' });
      if (!['pending', 'awaiting_issue'].includes(a.status)) return res.status(400).json({ error: 'This rental has already gone out — its delivery can\'t be rescheduled' });
    } else {
      if (!a.pickup_required) return res.status(400).json({ error: 'This rental doesn\'t include pickup' });
      if (a.pickup_confirmed_at || !['pending', 'awaiting_issue', 'active'].includes(a.status)) return res.status(400).json({ error: 'This pickup has already been done' });
    }
    if (clear) {
      await db.execute({ sql: `UPDATE rental_agreements SET ${leg}_scheduled_start = NULL, ${leg}_scheduled_end = NULL, ${leg}_schedule_notes = NULL WHERE id = ?`, args: [req.params.id] });
      return res.json({ ok: true, warnings: [] });
    }
    let warnings;
    try { warnings = await applyDispatchSchedule(a, leg, { start, end, driver_id, notes }); }
    catch(e) { if (e.userError) return res.status(400).json({ error: e.message }); throw e; }
    res.json({ ok: true, warnings });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.patch('/agreements/:id/assign-pickup-driver', requirePermission('rentals_issue'), async (req, res) => {
  try {
    const { driver_id } = req.body;
    if (!driver_id) return res.status(400).json({ error: 'driver_id is required' });
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    if (!agreement.pickup_required) return res.status(400).json({ error: 'This agreement does not require pickup service' });
    if (agreement.status !== 'active') return res.status(400).json({ error: 'Only active rentals can have a pickup driver assigned' });
    if (agreement.pickup_confirmed_at) return res.status(400).json({ error: 'Pickup has already been confirmed — cannot reassign' });
    const { rows: [driver] } = await db.execute({ sql: 'SELECT id FROM employees WHERE id = ? AND is_driver = 1 AND active = 1', args: [driver_id] });
    if (!driver) return res.status(400).json({ error: 'Selected employee is not flagged as a driver' });
    await db.execute({ sql: 'UPDATE rental_agreements SET pickup_driver_id = ?, pickup_driver_assigned_at = ? WHERE id = ?', args: [driver_id, new Date().toISOString(), req.params.id] });
    const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Driver-only — req.employee is whoever is actually logged in on the device
// doing the pickup, so this can't be filed against a different driver's
// assignment or by a non-driver account. Gated on rentals_confirm_pickup (a
// security group can grant this without rentals_returns, so a driver can be
// set up to collect the pickup signature without ever seeing Process
// Return) — is_driver is still checked alongside it since that flag is what
// puts the job on their My Deliveries dashboard in the first place.
router.patch('/agreements/:id/confirm-pickup', requirePermission('rentals_confirm_pickup'), async (req, res) => {
  try {
    if (!req.employee.is_driver) return res.status(403).json({ error: 'Only drivers can confirm a pickup' });
    const { customer_name, customer_signature } = req.body;
    if (!customer_name || !customer_name.trim()) return res.status(400).json({ error: "The customer's name is required to confirm pickup" });
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    if (!agreement.pickup_required) return res.status(400).json({ error: 'This agreement does not require pickup service' });
    if (agreement.status !== 'active') return res.status(400).json({ error: 'Only active rentals can be confirmed for pickup' });
    if (agreement.pickup_driver_id !== req.employee.id) return res.status(403).json({ error: 'This pickup is assigned to a different driver' });
    if (agreement.pickup_confirmed_at) return res.status(400).json({ error: 'Pickup has already been confirmed' });
    if (!(await pendingPhotoCount(agreement.id, 'pickup'))) return res.status(400).json({ error: photoRequiredError('pickup'), code: 'photos_required' });
    const sigPath = await uploadSignature(customer_signature, `rental-${req.params.id}-pickup-customer`);
    if (!sigPath) return res.status(400).json({ error: 'Customer signature is required to confirm pickup' });
    const pickedAt = new Date().toISOString();
    await db.execute({ sql: 'UPDATE rental_agreements SET pickup_confirmed_at = ?, pickup_customer_name = ?, pickup_customer_signature = ? WHERE id = ?', args: [pickedAt, customer_name.trim(), sigPath, req.params.id] });
    await stampPhotos(db, agreement.id, 'pickup', pickedAt);
    const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Pause / Resume (Maintenance, replacement, or other downtime) ─────────

// Same PIN-authorization lookup POST /employees/validate-pin uses (matches
// the frontend's "Void Line" override UX) — duplicated narrowly here rather
// than calling that route, since routes in this app call each other via
// exported functions, not internal HTTP, and no shared helper exists yet.
const PAUSE_REASON_LABELS = {
  replacement: 'Replacement', repair: 'Repair', servicing: 'Servicing', maintenance: 'Maintenance', relocation: 'Relocation',
  operator: 'Operator stop', negotiated: 'Negotiated stop', missed_pickup: 'Missed pickup', other: 'Other',
};
const PAUSE_REASONS = ['replacement', 'repair', 'servicing', 'maintenance', 'relocation', 'operator', 'negotiated'];
// Only these can be booked to start later (and stop/start on a schedule).
const SCHEDULABLE_PAUSE_REASONS = ['operator', 'negotiated'];

// Pause reasons that take items into the shop (and so open a maintenance
// record per item — see /maintenance below).
const MAINTENANCE_PAUSE_REASONS = ['repair', 'servicing', 'maintenance'];

async function validateOverridePin(pin, permission) {
  const { rows: employees } = await db.execute({ sql: 'SELECT e.id, e.first_name, e.last_name, e.pin, sg.permissions FROM employees e LEFT JOIN security_groups sg ON e.security_group_id = sg.id WHERE e.active = 1', args: [] });
  // Uses the same bidirectional can() the rest of the app's permission checks
  // use (see lib/permissions.js) — a group with just the parent `rentals`
  // flag set (e.g. the seeded Administrator group, which predates this
  // sub-key) still authorizes, rather than requiring every group to be
  // re-saved before the override works at all.
  return employees.find(e => {
    if (e.pin !== String(pin)) return false;
    try { return can(JSON.parse(e.permissions || '{}'), permission); } catch { return false; }
  }) || null;
}

// The person doing it: the signed-in employee, never a body field (only a
// request with no session — an API key — falls back to the body's).
function actorId(req) {
  return req.employee?.id || (req.body && req.body.employee_id) || null;
}

// Resuming by hand needs a note (owner's request, 2026-12-08) when the pause
// is ended before its booked resume time ('early'), or ends a pause that
// took items into the shop or swapped one ('work': what was done).
const WORK_PAUSE_REASONS = [...MAINTENANCE_PAUSE_REASONS, 'replacement'];
function resumeNoteNeeded(pause, now = new Date()) {
  if (pause.scheduled_resume_at && new Date(pause.scheduled_resume_at) > now) return 'early';
  if (WORK_PAUSE_REASONS.includes(pause.reason)) return 'work';
  return null;
}

// A stop booked ahead or repeating is signed (owner's request, 2026-12-08):
// the customer agrees to the schedule — it moves their due date and what
// they're billed — and the manager who authorised it with their PIN signs
// too (their saved approval signature, or one drawn now, which is saved).
// stopSignatureError runs before anything is written; stopSignatures stores
// them once the PIN has named the manager.
function stopSignatureError(body) {
  if (!String(body.customer_signed_name || '').trim()) return { error: 'Enter the name of the person signing for the customer', code: 'customer_signature_required' };
  if (!/^data:image\/\w+;base64,/.test(body.customer_signature || '')) return { error: 'The customer must sign to agree to the stop', code: 'customer_signature_required' };
  return null;
}
async function stopSignatures(body, agreementId, authorizerId) {
  const manager = await resolveApprovalSignature(db, authorizerId, body.manager_signature || null);
  const customer = await uploadSignature(body.customer_signature, `rental-${agreementId}-stop-customer`, 'rental-signatures');
  if (!customer) throw Object.assign(new Error("The customer's signature couldn't be read — sign again"), { status: 400, code: 'customer_signature_required' });
  return { customer, name: String(body.customer_signed_name).trim().slice(0, 120), manager };
}

// Pausing is the exceptional, billing-affecting action — it requires a
// manager PIN on the spot (checked against rentals_pause), same UX pattern
// as voiding a cart line. The button to open this is visible to anyone who
// can see the agreement; the PIN is what actually gates it, not a separate
// permission on visibility.
router.post('/agreements/:id/pause', requireRentalsManage, async (req, res) => {
  try {
    const { reason, notes, override_pin, maintenance_item_ids, starts_at, resume_at } = req.body;
    const employee_id = actorId(req);
    // 'other' is no longer offered but older pauses may still carry it.
    if (!PAUSE_REASONS.includes(reason)) return res.status(400).json({ error: 'Choose a valid reason for the pause' });
    if (!notes || !notes.trim()) return res.status(400).json({ error: 'Notes are required to pause a rental' });
    if (!override_pin) return res.status(400).json({ error: 'Manager override PIN is required' });

    // Optional schedule: a start in the future books the pause for later
    // (operator / negotiated stops only); a resume time ends it on its own.
    const now = new Date();
    const startAt = starts_at ? new Date(starts_at) : null;
    const resumeAt = resume_at ? new Date(resume_at) : null;
    if ((startAt && isNaN(startAt)) || (resumeAt && isNaN(resumeAt))) return res.status(400).json({ error: 'Invalid pause or resume date/time' });
    const scheduledStart = startAt && startAt.getTime() > now.getTime() + 60000;
    if (scheduledStart && !SCHEDULABLE_PAUSE_REASONS.includes(reason)) return res.status(400).json({ error: 'Only operator and negotiated stops can be scheduled ahead — other pauses start now' });
    if (scheduledStart) { const sigErr = stopSignatureError(req.body); if (sigErr) return res.status(400).json(sigErr); }
    if (resumeAt && resumeAt <= (scheduledStart ? startAt : now)) return res.status(400).json({ error: 'The resume time must be after the pause starts' });

    await runScheduledPauses(req.params.id);
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    if (agreement.status !== 'active') return res.status(400).json({ error: `Cannot pause a ${agreement.status} agreement — only active (issued) rentals can be paused` });
    if (agreement.is_paused && !scheduledStart) return res.status(400).json({ error: 'This rental is already paused' });
    if (scheduledStart) {
      try { await assertNoPauseOverlap(agreement, startAt, resumeAt); } catch(e) { return res.status(400).json({ error: e.message }); }
    } else {
      // Starting now mustn't run into a stop already booked.
      const { rows: [next] } = await db.execute({ sql: "SELECT starts_at FROM rental_scheduled_pauses WHERE agreement_id = ? AND status = 'scheduled' AND series_id IS NULL ORDER BY starts_at LIMIT 1", args: [req.params.id] });
      if (next && (!resumeAt || resumeAt > new Date(next.starts_at))) return res.status(400).json({ error: `A stop is already scheduled from ${new Date(next.starts_at).toISOString().replace('T', ' ').slice(0, 16)} UTC — set this pause to resume before then, or cancel that one first` });
    }

    // Maintenance/repair/servicing takes specific items into the shop — each
    // gets a maintenance record (rental_maintenance) with its own work log.
    let maintenanceItems = [];
    if (MAINTENANCE_PAUSE_REASONS.includes(reason)) {
      const ids = (Array.isArray(maintenance_item_ids) ? maintenance_item_ids : []).map(Number);
      const { rows: agItems } = await db.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE agreement_id = ? AND quantity > quantity_returned', args: [req.params.id] });
      maintenanceItems = agItems.filter(i => ids.includes(i.id));
      if (!maintenanceItems.length) return res.status(400).json({ error: 'Choose the item(s) going in for ' + reason });
    }

    const authorizer = await validateOverridePin(override_pin, 'rentals_pause');
    if (!authorizer) return res.status(403).json({ error: 'Invalid PIN or insufficient privilege' });

    if (scheduledStart) {
      let sigs;
      try { sigs = await stopSignatures(req.body, req.params.id, authorizer.id); }
      catch(e) { return res.status(e.status || 400).json({ error: e.message, code: e.code === 'signature_required' ? 'manager_signature_required' : e.code }); }
      await db.execute({ sql: 'INSERT INTO rental_scheduled_pauses (agreement_id, reason, notes, starts_at, ends_at, created_by, authorized_by, customer_signature, customer_signed_name, manager_signature) VALUES (?,?,?,?,?,?,?,?,?,?)',
        args: [req.params.id, reason, notes.trim(), startAt.toISOString(), resumeAt ? resumeAt.toISOString() : null, employee_id || null, authorizer.id, sigs.customer, sigs.name, sigs.manager] });
      try {
        await logActivity({ customerId: agreement.customer_id, employeeId: employee_id, type: 'rental', subject: `Rental ${agreement.agreement_number} — ${PAUSE_REASON_LABELS[reason].toLowerCase()} scheduled`, description: notes.trim(), completed: true });
      } catch(e) {}
      const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
      return res.status(201).json({ ...updated, scheduled: true });
    }

    const tx = await db.transaction('write');
    let committed = false;
    try {
      const pauseResult = await tx.execute({ sql: 'INSERT INTO rental_agreement_pauses (agreement_id, reason, notes, paused_by, authorized_by, scheduled_resume_at) VALUES (?,?,?,?,?,?)', args: [req.params.id, reason, notes.trim(), employee_id || null, authorizer.id, resumeAt ? resumeAt.toISOString() : null] });
      const pauseId = Number(pauseResult.lastInsertRowid);
      for (const item of maintenanceItems) {
        const m = await tx.execute({ sql: 'INSERT INTO rental_maintenance (agreement_id, agreement_item_id, pause_id, product_id, branch_id, quantity, reason, opened_by) VALUES (?,?,?,?,?,?,?,?)',
          args: [req.params.id, item.id, pauseId, item.product_id, agreement.branch_id, item.quantity - item.quantity_returned, reason, employee_id || null] });
        await tx.execute({ sql: 'INSERT INTO rental_maintenance_log (maintenance_id, entry_type, notes, employee_id) VALUES (?,?,?,?)', args: [Number(m.lastInsertRowid), 'issue', notes.trim(), employee_id || null] });
      }
      await tx.execute({ sql: 'UPDATE rental_agreements SET is_paused = 1 WHERE id = ?', args: [req.params.id] });
      await tx.commit();
      committed = true;
      try {
        await logActivity({
          customerId: agreement.customer_id, employeeId: employee_id,
          type: 'rental', subject: `Rental ${agreement.agreement_number} paused — ${reason}`,
          description: notes.trim(), completed: true,
        });
      } catch(e) {}
      const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
      res.json(updated);
    } catch(e) {
      if (!committed) await tx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Resuming just closes out the downtime and pushes the due date out by
// however long it lasted — not the exceptional action pausing was, so no
// PIN here. Rounds the extension UP to a whole day, in the customer's favor.
router.patch('/agreements/:id/resume', requireRentalsManage, async (req, res) => {
  try {
    const employee_id = actorId(req);
    const notes = String(req.body.notes || '').trim();
    await runScheduledPauses(req.params.id);
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    if (!agreement.is_paused) return res.status(400).json({ error: 'This rental is not currently paused' });

    const { rows: [openPause] } = await db.execute({ sql: 'SELECT * FROM rental_agreement_pauses WHERE agreement_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', args: [req.params.id] });
    if (!openPause) return res.status(400).json({ error: 'No open pause found on this agreement' });
    // A missed pickup ends only with the customer's decision (missed-pickup-confirm).
    if (openPause.reason === 'missed_pickup') return res.status(400).json({ error: 'This rental was paused for a missed pickup — record the customer\'s decision (continue or stop) instead', code: 'missed_pickup_decision' });
    const needs = resumeNoteNeeded(openPause);
    if (needs && !notes) return res.status(400).json({ error: needs === 'early' ? 'This pause was set to resume later — say why it is being resumed early' : 'Say what was done to the item(s) before resuming', code: 'resume_notes_required', needs });

    try { await resumePause(agreement, openPause, new Date(), employee_id, notes || null); }
    catch(e) { return res.status(400).json({ error: e.message }); }
    const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Repeating operator / negotiated stop — daily (start_time -> end_time, next
// day if end is earlier) or weekly (start_day start_time -> end_day end_time;
// days 0 = Sunday). Times are store-local (Settings → store time zone).
router.post('/agreements/:id/pause-series', requireRentalsManage, async (req, res) => {
  try {
    const { reason, notes, frequency, start_day, start_time, end_day, end_time, from_date, until_date, override_pin, days } = req.body;
    const employee_id = actorId(req);
    if (!SCHEDULABLE_PAUSE_REASONS.includes(reason)) return res.status(400).json({ error: 'Only operator and negotiated stops can repeat' });
    if (!notes || !String(notes).trim()) return res.status(400).json({ error: 'Notes are required to pause a rental' });
    if (!['daily', 'weekly', 'weekdays'].includes(frequency)) return res.status(400).json({ error: 'Choose daily, weekly or specific days' });
    const dayList = frequency === 'weekdays' ? [...new Set((Array.isArray(days) ? days : []).map(Number).filter(d => d >= 0 && d <= 6))].sort((a, b) => a - b) : null;
    if (frequency === 'weekdays' && !dayList.length) return res.status(400).json({ error: 'Tick at least one day' });
    const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (!hhmm.test(start_time || '') || !hhmm.test(end_time || '')) return res.status(400).json({ error: 'Enter the stop and resume times' });
    const sDay = parseInt(start_day), eDay = parseInt(end_day);
    if (frequency === 'weekly' && (!(sDay >= 0 && sDay <= 6) || !(eDay >= 0 && eDay <= 6))) return res.status(400).json({ error: 'Choose the stop and resume days' });
    if (frequency !== 'weekly' && start_time === end_time) return res.status(400).json({ error: 'The stop and resume times can\'t be the same' });
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    if (!iso.test(from_date || '')) return res.status(400).json({ error: 'Choose the date the stops start from' });
    if (until_date && (!iso.test(until_date) || until_date < from_date)) return res.status(400).json({ error: 'The end date must be on or after the start date' });
    if (!override_pin) return res.status(400).json({ error: 'Manager override PIN is required' });
    const sigErr = stopSignatureError(req.body);
    if (sigErr) return res.status(400).json(sigErr);

    await runScheduledPauses(req.params.id);
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    if (agreement.status !== 'active') return res.status(400).json({ error: `Cannot schedule stops on a ${agreement.status} agreement — only active (issued) rentals` });
    const authorizer = await validateOverridePin(override_pin, 'rentals_pause');
    if (!authorizer) return res.status(403).json({ error: 'Invalid PIN or insufficient privilege' });
    let sigs;
    try { sigs = await stopSignatures(req.body, req.params.id, authorizer.id); }
    catch(e) { return res.status(e.status || 400).json({ error: e.message, code: e.code === 'signature_required' ? 'manager_signature_required' : e.code }); }

    const r = await db.execute({ sql: 'INSERT INTO rental_pause_series (agreement_id, reason, notes, frequency, start_day, start_time, end_day, end_time, from_date, until_date, created_by, authorized_by, created_at, days, customer_signature, customer_signed_name, manager_signature) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      args: [req.params.id, reason, String(notes).trim(), frequency, frequency === 'weekly' ? sDay : null, start_time, frequency === 'weekly' ? eDay : null, end_time, from_date, until_date || null, employee_id || null, authorizer.id, new Date().toISOString(), dayList ? dayList.join(',') : null, sigs.customer, sigs.name, sigs.manager] });
    const seriesId = Number(r.lastInsertRowid);
    await runScheduledPauses(req.params.id);
    const { rows: [sr] } = await db.execute({ sql: 'SELECT * FROM rental_pause_series WHERE id = ?', args: [seriesId] });
    const { rows: occ } = await db.execute({ sql: 'SELECT starts_at, ends_at, status, cancel_reason FROM rental_scheduled_pauses WHERE series_id = ? ORDER BY starts_at', args: [seriesId] });
    try {
      await logActivity({ customerId: agreement.customer_id, employeeId: employee_id, type: 'rental', subject: `Rental ${agreement.agreement_number} — recurring ${PAUSE_REASON_LABELS[reason].toLowerCase()}`, description: `${describeSeries(sr)}. ${String(notes).trim()}`, completed: true });
    } catch(e) {}
    res.status(201).json({ ...sr, description: describeSeries(sr), occurrences: occ });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Stops the series: its booked stops that haven't started are cancelled; a
// stop already under way carries on until it resumes.
router.delete('/agreements/:id/pause-series/:sid', requireRentalsManage, async (req, res) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Give a reason for stopping the recurring stop', code: 'reason_required' });
    const by = actorId(req), at = new Date().toISOString();
    const result = await db.execute({ sql: "UPDATE rental_pause_series SET status = 'cancelled', cancel_reason = ?, cancelled_by = ?, cancelled_at = ? WHERE id = ? AND agreement_id = ? AND status = 'active'", args: [reason, by, at, req.params.sid, req.params.id] });
    if (!result.rowsAffected) return res.status(400).json({ error: 'Not found, or already ended' });
    await db.execute({ sql: "UPDATE rental_scheduled_pauses SET status = 'cancelled', cancel_reason = ?, cancelled_by = ?, cancelled_at = ? WHERE series_id = ? AND status = 'scheduled'", args: [`Recurring stop cancelled: ${reason}`, by, at, req.params.sid] });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Set (or clear, with resume_at null) when the current pause ends itself.
router.patch('/agreements/:id/schedule-resume', requireRentalsManage, async (req, res) => {
  try {
    const { resume_at } = req.body;
    await runScheduledPauses(req.params.id);
    const { rows: [openPause] } = await db.execute({ sql: 'SELECT * FROM rental_agreement_pauses WHERE agreement_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', args: [req.params.id] });
    if (!openPause) return res.status(400).json({ error: 'This rental is not currently paused' });
    let at = null;
    if (resume_at) {
      at = new Date(resume_at);
      if (isNaN(at)) return res.status(400).json({ error: 'Invalid resume date/time' });
      if (at <= new Date()) return res.status(400).json({ error: 'The resume time must be in the future — use Resume Rental to resume now' });
      const { rows: [next] } = await db.execute({ sql: "SELECT starts_at FROM rental_scheduled_pauses WHERE agreement_id = ? AND status = 'scheduled' AND series_id IS NULL ORDER BY starts_at LIMIT 1", args: [req.params.id] });
      if (next && at > new Date(next.starts_at)) return res.status(400).json({ error: 'That runs into a stop already scheduled — resume before it starts, or cancel it first' });
    }
    await db.execute({ sql: 'UPDATE rental_agreement_pauses SET scheduled_resume_at = ? WHERE id = ?', args: [at ? at.toISOString() : null, openPause.id] });
    res.json({ ok: true, scheduled_resume_at: at ? at.toISOString() : null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/agreements/:id/scheduled-pauses/:sid', requireRentalsManage, async (req, res) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Give a reason for cancelling the scheduled stop', code: 'reason_required' });
    const result = await db.execute({ sql: "UPDATE rental_scheduled_pauses SET status = 'cancelled', cancel_reason = ?, cancelled_by = ?, cancelled_at = ? WHERE id = ? AND agreement_id = ? AND status = 'scheduled'", args: [reason, actorId(req), new Date().toISOString(), req.params.sid, req.params.id] });
    if (!result.rowsAffected) return res.status(400).json({ error: 'Not found, or it has already started' });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Ends a pause at `endedAt` (now for a manual resume, the booked time for a
// scheduled one): pushes the due date out by the paused time, rounded up to
// whole days in the customer's favour, and closes any maintenance still open.
async function resumePause(agreement, openPause, endedAt, employeeId, resumeNotes = null) {
  const pausedMs = Math.max(0, endedAt - new Date(openPause.started_at));
  let pausedDays = Math.ceil(pausedMs / 86400000);
  // A repeating stop (e.g. every night) would gain a whole day each time if
  // every occurrence rounded up on its own — so the series' stopped time is
  // added up, and the due date only moves when that total crosses another day.
  const { rows: [occ] } = await db.execute({ sql: 'SELECT series_id FROM rental_scheduled_pauses WHERE pause_id = ? AND series_id IS NOT NULL', args: [openPause.id] });
  if (occ) {
    const { rows: prior } = await db.execute({ sql: `SELECT p.started_at, p.ended_at, p.due_date_before, p.due_date_after FROM rental_agreement_pauses p
      JOIN rental_scheduled_pauses sp ON sp.pause_id = p.id WHERE sp.series_id = ? AND p.ended_at IS NOT NULL AND p.id != ?`, args: [occ.series_id, openPause.id] });
    const totalMs = pausedMs + prior.reduce((sum, p) => sum + Math.max(0, new Date(p.ended_at) - new Date(p.started_at)), 0);
    const alreadyExtended = prior.reduce((sum, p) => sum + (p.due_date_before && p.due_date_after ? Math.round((new Date(`${p.due_date_after}T00:00:00Z`) - new Date(`${p.due_date_before}T00:00:00Z`)) / 86400000) : 0), 0);
    pausedDays = Math.max(0, Math.ceil(totalMs / 86400000) - alreadyExtended);
  }
  const dueDateBefore = agreement.due_date;
  const dueDateAfter = new Date(new Date(`${dueDateBefore}T00:00:00.000Z`).getTime() + pausedDays * 86400000).toISOString().slice(0, 10);

  const tx = await db.transaction('write');
  let committed = false;
  try {
    await tx.execute({ sql: 'UPDATE rental_agreement_pauses SET ended_at = ?, resumed_by = ?, due_date_before = ?, due_date_after = ?, resume_notes = ? WHERE id = ?', args: [endedAt.toISOString(), employeeId || null, dueDateBefore, dueDateAfter, resumeNotes, openPause.id] });
    await tx.execute({ sql: 'UPDATE rental_agreements SET is_paused = 0, due_date = ? WHERE id = ?', args: [dueDateAfter, agreement.id] });
    const { rows: openMaint } = await tx.execute({ sql: "SELECT id FROM rental_maintenance WHERE agreement_id = ? AND status = 'open'", args: [agreement.id] });
    for (const m of openMaint) {
      await tx.execute({ sql: 'INSERT INTO rental_maintenance_log (maintenance_id, entry_type, notes, employee_id) VALUES (?,?,?,?)', args: [m.id, 'completed', resumeNotes ? `Rental resumed — item back in use: ${resumeNotes}` : 'Rental resumed — item back in use', employeeId || null] });
      await tx.execute({ sql: "UPDATE rental_maintenance SET status = 'completed', completed_at = ?, completed_by = ? WHERE id = ?", args: [endedAt.toISOString(), employeeId || null, m.id] });
    }
    await tx.commit();
    committed = true;
  } catch(e) {
    if (!committed) { try { await tx.rollback(); } catch(_) {} }
    throw e;
  } finally {
    // Runs unattended from the scheduler — never leave a transaction holding the database.
    try { tx.close(); } catch(_) {}
  }
  try {
    await logActivity({
      customerId: agreement.customer_id, employeeId,
      type: 'rental', subject: `Rental ${agreement.agreement_number} resumed${employeeId ? '' : ' (scheduled)'} — due date extended to ${dueDateAfter}`,
      description: `Paused ${pausedDays} day${pausedDays === 1 ? '' : 's'} for ${PAUSE_REASON_LABELS[openPause.reason] || openPause.reason}`, completed: true,
    });
  } catch(e) {}
  return { dueDateAfter, pausedDays };
}

// ─── Recurring stops ─────────────────────────────────────────────────────
const SERIES_HORIZON_DAYS = 14;
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const addDaysStr = (dateStr, n) => { const d = new Date(`${dateStr}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const storeToday = timeZone => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

const seriesDays = sr => String(sr.days || '').split(',').filter(x => x !== '').map(Number).sort((a, b) => a - b);

function describeSeries(sr) {
  const t = v => { const [h, m] = v.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
  const overnight = sr.end_time <= sr.start_time ? ' next day' : '';
  const days = seriesDays(sr);
  const dayList = days.length === 5 && [1, 2, 3, 4, 5].every(d => days.includes(d)) ? 'Monday to Friday'
    : days.length === 2 && days.includes(0) && days.includes(6) ? 'Saturday and Sunday'
    : days.map(d => DAY_NAMES[d].slice(0, 3)).join(', ');
  const when = sr.frequency === 'daily' ? `Every day ${t(sr.start_time)} to ${t(sr.end_time)}${overnight}`
    : sr.frequency === 'weekdays' ? `${dayList}, ${t(sr.start_time)} to ${t(sr.end_time)}${overnight}`
    : `Every ${DAY_NAMES[sr.start_day]} ${t(sr.start_time)} to ${DAY_NAMES[sr.end_day]} ${t(sr.end_time)}`;
  return `${when}, from ${sr.from_date}${sr.until_date ? ` until ${sr.until_date}` : ' until the rental is returned'}`;
}

// The series' windows (store-local) starting on local dates [fromDate, toDate].
function seriesWindows(sr, fromDate, toDate, timeZone) {
  const out = [];
  for (let d = fromDate; d <= toDate; d = addDaysStr(d, 1)) {
    if (d < sr.from_date || (sr.until_date && d > sr.until_date)) continue;
    let endDate;
    if (sr.frequency === 'daily' || sr.frequency === 'weekdays') {
      if (sr.frequency === 'weekdays' && !seriesDays(sr).includes(new Date(`${d}T00:00:00Z`).getUTCDay())) continue;
      endDate = sr.end_time > sr.start_time ? d : addDaysStr(d, 1);
    } else {
      if (new Date(`${d}T00:00:00Z`).getUTCDay() !== sr.start_day) continue;
      let delta = (sr.end_day - sr.start_day + 7) % 7;
      if (delta === 0 && sr.end_time <= sr.start_time) delta = 7;
      endDate = addDaysStr(d, delta);
    }
    out.push({ date: d, start: zonedTimeToUtc(d, sr.start_time, timeZone), end: zonedTimeToUtc(endDate, sr.end_time, timeZone) });
  }
  return out;
}

// Books each active series' stops over the next SERIES_HORIZON_DAYS as
// rental_scheduled_pauses rows (once each — keyed by occurrence_date). A
// window already under way when the series is created starts straight away.
// A window that would overlap another booked stop is recorded as cancelled.
async function materializePauseSeries(agreementId = null) {
  const { rows: series } = await db.execute({ sql: `SELECT sr.*, ra.status as agreement_status FROM rental_pause_series sr JOIN rental_agreements ra ON ra.id = sr.agreement_id WHERE sr.status = 'active'${agreementId ? ' AND sr.agreement_id = ?' : ''}`, args: agreementId ? [agreementId] : [] });
  if (!series.length) return;
  const { timeZone } = await loadClosedDaySettings(db);
  const now = new Date();
  const today = storeToday(timeZone);
  for (const sr of series) {
    if (sr.agreement_status !== 'active' || (sr.until_date && sr.until_date < addDaysStr(today, -1))) {
      await db.execute({ sql: "UPDATE rental_pause_series SET status = 'ended' WHERE id = ?", args: [sr.id] });
      continue;
    }
    const createdAt = new Date(String(sr.created_at).replace(' ', 'T') + (/Z|[+-]\d\d:?\d\d$/.test(sr.created_at) ? '' : 'Z'));
    const { rows: existing } = await db.execute({ sql: 'SELECT occurrence_date FROM rental_scheduled_pauses WHERE series_id = ?', args: [sr.id] });
    const have = new Set(existing.map(r => r.occurrence_date));
    for (const w of seriesWindows(sr, addDaysStr(today, -7), addDaysStr(today, SERIES_HORIZON_DAYS), timeZone)) {
      if (have.has(w.date) || w.end <= createdAt || w.end <= now) continue;
      const start = w.start < createdAt ? createdAt : w.start;
      const { rows: clash } = await db.execute({ sql: `SELECT id FROM rental_scheduled_pauses WHERE agreement_id = ? AND status IN ('scheduled','started') AND (series_id IS NULL OR series_id != ?)
        AND starts_at < ? AND (ends_at IS NULL OR ends_at > ?)`, args: [sr.agreement_id, sr.id, w.end.toISOString(), start.toISOString()] });
      await db.execute({ sql: 'INSERT INTO rental_scheduled_pauses (agreement_id, reason, notes, starts_at, ends_at, status, cancel_reason, created_by, authorized_by, series_id, occurrence_date) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        args: [sr.agreement_id, sr.reason, sr.notes, start.toISOString(), w.end.toISOString(), clash.length ? 'cancelled' : 'scheduled', clash.length ? 'Overlaps another scheduled stop' : null, sr.created_by, sr.authorized_by, sr.id, w.date] });
    }
  }
}

// A booked stop can't overlap another booked stop, or the current pause
// unless that pause is set to resume before it starts.
async function assertNoPauseOverlap(agreement, startAt, endAt) {
  const { rows: booked } = await db.execute({ sql: "SELECT starts_at, ends_at FROM rental_scheduled_pauses WHERE agreement_id = ? AND status = 'scheduled' AND series_id IS NULL", args: [agreement.id] });
  for (const b of booked) {
    const bStart = new Date(b.starts_at), bEnd = b.ends_at ? new Date(b.ends_at) : null;
    const overlaps = (!bEnd || startAt < bEnd) && (!endAt || endAt > bStart);
    if (overlaps) throw new Error('This overlaps a stop that\'s already scheduled — cancel or change that one first');
  }
  if (agreement.is_paused) {
    const { rows: [open] } = await db.execute({ sql: 'SELECT scheduled_resume_at FROM rental_agreement_pauses WHERE agreement_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', args: [agreement.id] });
    if (!open || !open.scheduled_resume_at || new Date(open.scheduled_resume_at) > startAt) throw new Error('This rental is paused now — set its resume time (before the new stop starts) first');
  }
}

// Starts booked stops whose time has come and resumes pauses whose resume
// time has passed — at their booked times, so billing and the due-date
// extension come out the same however late this runs. Runs every minute
// (server.js) and before any rental read/write that depends on it, which also
// covers serverless deployments with no timer. Pass an agreement id to only
// process that one.
async function runScheduledPauses(agreementId = null) {
  await materializePauseSeries(agreementId);
  const now = new Date();
  const scope = agreementId ? ' AND agreement_id = ?' : '';
  const scopeArgs = agreementId ? [agreementId] : [];
  // One event at a time, earliest first, so a backlog (e.g. several nightly
  // stops missed while the server was down) plays out in the right order.
  for (let step = 0; step < 500; step++) {
    const { rows: [end] } = await db.execute({ sql: `SELECT * FROM rental_agreement_pauses WHERE ended_at IS NULL AND scheduled_resume_at IS NOT NULL AND scheduled_resume_at <= ?${scope} ORDER BY scheduled_resume_at LIMIT 1`, args: [now.toISOString(), ...scopeArgs] });
    const { rows: [start] } = await db.execute({ sql: `SELECT * FROM rental_scheduled_pauses WHERE status = 'scheduled' AND starts_at <= ?${scope} ORDER BY starts_at LIMIT 1`, args: [now.toISOString(), ...scopeArgs] });
    if (!end && !start) break;
    if (end && (!start || new Date(end.scheduled_resume_at) <= new Date(start.starts_at))) {
      const { rows: [ag] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [end.agreement_id] });
      try {
        if (!ag || !ag.is_paused) throw new Error('not paused');
        await resumePause(ag, end, new Date(end.scheduled_resume_at), null);
      } catch(e) {
        // Don't retry a resume that can't happen.
        await db.execute({ sql: 'UPDATE rental_agreement_pauses SET scheduled_resume_at = NULL WHERE id = ?', args: [end.id] });
      }
      continue;
    }
    const sp = start;
    const { rows: [ag] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [sp.agreement_id] });
    const skip = !ag || ag.status !== 'active' ? 'Rental was no longer out when the stop was due' : ag.is_paused ? 'Rental was already paused when the stop was due' : null;
    if (skip) {
      await db.execute({ sql: "UPDATE rental_scheduled_pauses SET status = 'cancelled', cancel_reason = ? WHERE id = ?", args: [skip, sp.id] });
      continue;
    }
    const tx = await db.transaction('write');
    try {
      const r = await tx.execute({ sql: 'INSERT INTO rental_agreement_pauses (agreement_id, reason, notes, started_at, paused_by, authorized_by, scheduled_resume_at) VALUES (?,?,?,?,?,?,?)',
        args: [sp.agreement_id, sp.reason, sp.notes, sp.starts_at, sp.created_by, sp.authorized_by, sp.ends_at] });
      await tx.execute({ sql: 'UPDATE rental_agreements SET is_paused = 1 WHERE id = ?', args: [sp.agreement_id] });
      await tx.execute({ sql: "UPDATE rental_scheduled_pauses SET status = 'started', pause_id = ? WHERE id = ?", args: [Number(r.lastInsertRowid), sp.id] });
      await tx.commit();
    } catch(e) {
      try { await tx.rollback(); } catch(_) {}
      try { tx.close(); } catch(_) {}
      // A busy database is worth retrying on the next run; anything else isn't.
      if (/BUSY|locked/i.test(e.message)) break;
      await db.execute({ sql: "UPDATE rental_scheduled_pauses SET status = 'cancelled', cancel_reason = ? WHERE id = ?", args: ['Could not start: ' + e.message, sp.id] });
      continue;
    }
    try { tx.close(); } catch(_) {}
  }
}

// ─── Item replacement (while paused for replacement) ────────────────────────
// Swaps some or all outstanding units on a line for another rental product
// while the agreement sits paused with reason='replacement' — the pause
// already took a manager PIN, so this doesn't ask for another. The faulty
// unit is held out of service (rental_out_of_service) until someone returns
// it to service; the replacement has to be available at the agreement's
// branch like any checkout.
//
// Billing: the replacement is billed at its own rates from the swap on. The
// line's pre-swap rates are pushed onto rate_segments with until_ms = the
// billable time (checkout -> start of this pause, minus earlier pauses), and
// the return route blends them (lib/rentals.js's blendedFeePerUnit). Nothing
// is charged here — rental_fee (the checkout estimate) and the deposit stay
// as charged, and the return's duration adjustment trues it all up.
// Swapping fewer units than the line holds splits it: the swapped units move
// to a new line with their pro-rata share of rental_fee/deposit_amount.
router.post('/agreements/:id/replace-item', requireRentalsManage, async (req, res) => {
  try {
    const { item_id, product_id, notes, condition_out, employee_id } = req.body;
    const qty = parseInt(req.body.quantity);
    if (!item_id || !product_id) return res.status(400).json({ error: 'Select the item being replaced and its replacement' });
    if (!notes || !notes.trim()) return res.status(400).json({ error: 'Notes are required for a replacement' });

    const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    if (agreement.status !== 'active' || !agreement.is_paused) return res.status(400).json({ error: 'Items can only be replaced on an active rental that is paused for replacement' });
    const { rows: [openPause] } = await db.execute({ sql: 'SELECT * FROM rental_agreement_pauses WHERE agreement_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', args: [req.params.id] });
    if (!openPause || openPause.reason !== 'replacement') return res.status(400).json({ error: 'This rental is not paused for replacement — pause it with reason "Replacement" first' });

    const { rows: [item] } = await db.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE id = ? AND agreement_id = ?', args: [item_id, req.params.id] });
    if (!item) return res.status(404).json({ error: 'Item not found on this agreement' });
    const outstanding = item.quantity - item.quantity_returned;
    if (!qty || qty <= 0 || qty > outstanding) return res.status(400).json({ error: `Quantity must be between 1 and ${outstanding} (units still out on this line)` });

    const { rows: [product] } = await db.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [product_id] });
    if (!product || !product.is_rental || !product.active) return res.status(400).json({ error: 'The replacement must be an active rental item' });

    const checkoutDateTime = agreement.checkout_datetime || `${agreement.checkout_date}T00:00:00.000Z`;
    const { rows: closedPauses } = await db.execute({ sql: 'SELECT started_at, ended_at FROM rental_agreement_pauses WHERE agreement_id = ? AND ended_at IS NOT NULL', args: [req.params.id] });
    const closedMs = closedPauses.reduce((sum, p) => sum + Math.max(0, parseDbTime(p.ended_at) - parseDbTime(p.started_at)), 0);
    const billableMsBefore = Math.max(0, Math.round(parseDbTime(openPause.started_at) - new Date(checkoutDateTime) - closedMs));

    let segments = [];
    try { segments = item.rate_segments ? JSON.parse(item.rate_segments) : []; } catch { segments = []; }
    segments.push({
      product_id: item.product_id, product_name: item.product_name, sku: item.sku,
      rental_classification: item.rental_classification, daily_rate: item.daily_rate, weekly_rate: item.weekly_rate,
      monthly_rate: item.monthly_rate, hourly_rate: item.hourly_rate, until_ms: billableMsBefore,
    });
    const rateSegments = JSON.stringify(segments);
    const newRates = [product.rental_classification || 'tool', product.rental_rate || 0, product.rental_weekly_rate || 0, product.rental_monthly_rate || 0, product.rental_hourly_rate || 0];

    // FleetHub (lib/fleethub.js): the unit(s) swapped out come back — they
    // need a checklist before renting again — and a fleet-tracked
    // replacement is checked out like any unit going out.
    let fleetBack = [], fleetOut = [];
    try {
      fleetBack = await fleethub.unitsComingBack(db, agreement.id, [item], [{ item_id: item.id, quantity: qty, units: req.body.return_units }]);
      if (fleethub.enabled() && product.sku) {
        const candidates = await fleethub.gateUnits(db, product.sku, product.name);
        if (candidates.length) {
          const plan = [{ item_id: item.id, product_name: product.name, sku: product.sku, quantity: qty, units: candidates, picked: [], need: qty }];
          fleetOut = await fleethub.checkOut(db, agreement, fleethub.chosenUnits(plan, { [item.id]: req.body.fleet_units }), { status: 'issued', employeeId: req.employee.id });
        }
      }
    } catch (e) {
      if (e instanceof fleethub.FleetHubError) return res.status(400).json({ error: e.message, code: 'fleet_unit' });
      throw e;
    }

    const tx = await db.transaction('write');
    let committed = false;
    try {
      // Checked inside the write transaction so two concurrent swaps (or a
      // swap racing a checkout) can't both claim the last available unit.
      await checkAvailability(tx, product, qty, agreement.branch_id);

      let newItemId = item.id;
      if (qty < item.quantity) {
        const share = qty / item.quantity;
        const feeShare = parseFloat((item.rental_fee * share).toFixed(2));
        const depositShare = parseFloat((item.deposit_amount * share).toFixed(2));
        await tx.execute({ sql: 'UPDATE rental_agreement_items SET quantity = quantity - ?, rental_fee = rental_fee - ?, deposit_amount = deposit_amount - ? WHERE id = ?', args: [qty, feeShare, depositShare, item.id] });
        const ins = await tx.execute({ sql: `INSERT INTO rental_agreement_items
          (agreement_id,parent_item_id,product_id,product_name,sku,quantity,rate_type,rate_amount,rental_classification,daily_rate,weekly_rate,monthly_rate,hourly_rate,tax_rate,is_mandatory,rental_fee,deposit_amount,replacement_value,late_fee_rate,condition_out,rate_segments,rate_plan)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [item.agreement_id, item.parent_item_id, product.id, product.name, product.sku, qty, item.rate_type, product.rental_rate || 0, ...newRates, item.tax_rate, item.is_mandatory, feeShare, depositShare, product.replacement_value || 0, item.late_fee_rate, condition_out || null, rateSegments, item.rate_plan || null] });
        newItemId = Number(ins.lastInsertRowid);
      } else {
        await tx.execute({ sql: `UPDATE rental_agreement_items SET product_id = ?, product_name = ?, sku = ?, rate_amount = ?, rental_classification = ?, daily_rate = ?, weekly_rate = ?, monthly_rate = ?, hourly_rate = ?, replacement_value = ?, condition_out = COALESCE(?, condition_out), rate_segments = ? WHERE id = ?`,
          args: [product.id, product.name, product.sku, product.rental_rate || 0, ...newRates, product.replacement_value || 0, condition_out || null, rateSegments, item.id] });
      }

      const rep = await tx.execute({ sql: `INSERT INTO rental_item_replacements
        (agreement_id,pause_id,item_id,original_item_id,quantity,old_product_id,old_product_name,old_sku,new_product_id,new_product_name,new_sku,billable_ms_before,notes,replaced_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [agreement.id, openPause.id, newItemId, item.id, qty, item.product_id, item.product_name, item.sku, product.id, product.name, product.sku, billableMsBefore, notes.trim(), employee_id || null] });
      const replacementId = Number(rep.lastInsertRowid);
      await fleethub.markReturned(tx, fleetBack, { employeeId: req.employee.id });
      for (const u of fleetOut) await tx.execute({ sql: 'UPDATE rental_fleet_units SET item_id = ? WHERE id = ?', args: [newItemId, u.id] });
      if (item.product_id) {
        await tx.execute({ sql: 'INSERT INTO rental_out_of_service (product_id,branch_id,quantity,reason,agreement_id,replacement_id,created_by) VALUES (?,?,?,?,?,?,?)',
          args: [item.product_id, agreement.branch_id || null, qty, `Swapped out of ${agreement.agreement_number}: ${notes.trim()}`, agreement.id, replacementId, employee_id || null] });
      }
      await tx.commit();
      committed = true;
      if (fleetBack.length) await fleethub.syncPending(db, agreement.id);
      try {
        await logActivity({
          customerId: agreement.customer_id, employeeId: employee_id,
          type: 'rental', subject: `Rental ${agreement.agreement_number} — replaced ${qty} x ${item.product_name} with ${product.name}`,
          description: notes.trim(), completed: true,
        });
      } catch(e) {}
      res.json({ replacement_id: replacementId, item_id: newItemId });
    } catch(e) {
      if (!committed) { await tx.rollback(); await fleethub.undoCheckout(db, fleetOut); }
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Units held out of service — currently held by default, or ?status=all for
// the last 200 including ones already returned to service.
// ─── Maintenance list + work log ─────────────────────────────────────────
const MAINTENANCE_LOG_TYPES = ['issue', 'work', 'parts', 'note'];

const MAINTENANCE_SELECT = `SELECT rm.*, p.name as product_name, p.sku, b.name as branch_name,
    ra.agreement_number, ra.is_paused as agreement_is_paused, ra.status as agreement_status,
    c.first_name || ' ' || c.last_name as customer_name,
    ob.first_name || ' ' || ob.last_name as opened_by_name, cb.first_name || ' ' || cb.last_name as completed_by_name,
    (SELECT COUNT(*) FROM rental_maintenance_log WHERE maintenance_id = rm.id) as log_count,
    (SELECT COALESCE(SUM(cost), 0) FROM rental_maintenance_log WHERE maintenance_id = rm.id) as total_cost,
    (SELECT notes FROM rental_maintenance_log WHERE maintenance_id = rm.id ORDER BY id DESC LIMIT 1) as last_log_notes,
    (SELECT created_at FROM rental_maintenance_log WHERE maintenance_id = rm.id ORDER BY id DESC LIMIT 1) as last_log_at
  FROM rental_maintenance rm
  LEFT JOIN products p ON rm.product_id = p.id
  LEFT JOIN branches b ON rm.branch_id = b.id
  LEFT JOIN rental_agreements ra ON rm.agreement_id = ra.id
  LEFT JOIN customers c ON ra.customer_id = c.id
  LEFT JOIN employees ob ON rm.opened_by = ob.id
  LEFT JOIN employees cb ON rm.completed_by = cb.id`;

router.get('/maintenance', requireRentalsManage, async (req, res) => {
  try {
    const { status, branch_id, agreement_id } = req.query;
    let sql = `${MAINTENANCE_SELECT} WHERE 1=1`;
    const args = [];
    if (status !== 'all') sql += " AND rm.status = 'open'";
    if (branch_id) { sql += ' AND rm.branch_id = ?'; args.push(branch_id); }
    if (agreement_id) { sql += ' AND rm.agreement_id = ?'; args.push(agreement_id); }
    sql += ' ORDER BY (rm.status = \'open\') DESC, rm.opened_at DESC LIMIT 300';
    const { rows } = await db.execute({ sql, args });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/maintenance/:id', requireRentalsManage, async (req, res) => {
  try {
    const { rows: [m] } = await db.execute({ sql: `${MAINTENANCE_SELECT} WHERE rm.id = ?`, args: [req.params.id] });
    if (!m) return res.status(404).json({ error: 'Not found' });
    const { rows: log } = await db.execute({ sql: `SELECT l.*, e.first_name || ' ' || e.last_name as employee_name FROM rental_maintenance_log l LEFT JOIN employees e ON l.employee_id = e.id WHERE l.maintenance_id = ? ORDER BY l.id`, args: [req.params.id] });
    m.log = log;
    res.json(m);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/maintenance/:id/log', requireRentalsManage, async (req, res) => {
  try {
    const { entry_type, notes, cost, employee_id } = req.body;
    if (!MAINTENANCE_LOG_TYPES.includes(entry_type)) return res.status(400).json({ error: 'Choose what kind of entry this is' });
    if (!notes || !String(notes).trim()) return res.status(400).json({ error: 'Describe the issue or work done' });
    const costVal = cost === '' || cost == null ? null : parseFloat(cost);
    if (costVal != null && (!isFinite(costVal) || costVal < 0)) return res.status(400).json({ error: 'Cost must be a positive amount' });
    const { rows: [m] } = await db.execute({ sql: 'SELECT status FROM rental_maintenance WHERE id = ?', args: [req.params.id] });
    if (!m) return res.status(404).json({ error: 'Not found' });
    await db.execute({ sql: 'INSERT INTO rental_maintenance_log (maintenance_id, entry_type, notes, cost, employee_id) VALUES (?,?,?,?,?)', args: [req.params.id, entry_type, String(notes).trim(), costVal, employee_id || null] });
    res.status(201).json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Work signed off — the item's ready, even if the rental itself stays paused
// (e.g. waiting to be taken back out to the customer).
router.patch('/maintenance/:id/complete', requireRentalsManage, async (req, res) => {
  try {
    const { notes, employee_id } = req.body;
    const { rows: [m] } = await db.execute({ sql: 'SELECT status FROM rental_maintenance WHERE id = ?', args: [req.params.id] });
    if (!m) return res.status(404).json({ error: 'Not found' });
    if (m.status !== 'open') return res.status(400).json({ error: 'This maintenance is already completed' });
    await db.execute({ sql: 'INSERT INTO rental_maintenance_log (maintenance_id, entry_type, notes, employee_id) VALUES (?,?,?,?)', args: [req.params.id, 'completed', (notes && String(notes).trim()) || 'Work completed', employee_id || null] });
    await db.execute({ sql: "UPDATE rental_maintenance SET status = 'completed', completed_at = ?, completed_by = ? WHERE id = ?", args: [new Date().toISOString(), employee_id || null, req.params.id] });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/out-of-service', requireRentalsManage, async (req, res) => {
  try {
    const { branch_id, status } = req.query;
    let sql = `SELECT ros.*, p.name as product_name, p.sku, b.name as branch_name, ra.agreement_number,
      cb.first_name || ' ' || cb.last_name as created_by_name, rb.first_name || ' ' || rb.last_name as returned_to_service_by_name
      FROM rental_out_of_service ros
      LEFT JOIN products p ON ros.product_id = p.id
      LEFT JOIN branches b ON ros.branch_id = b.id
      LEFT JOIN rental_agreements ra ON ros.agreement_id = ra.id
      LEFT JOIN employees cb ON ros.created_by = cb.id
      LEFT JOIN employees rb ON ros.returned_to_service_by = rb.id
      WHERE 1=1`;
    const args = [];
    if (status !== 'all') sql += ' AND ros.returned_to_service_at IS NULL';
    if (branch_id) { sql += ' AND ros.branch_id = ?'; args.push(branch_id); }
    sql += ' ORDER BY ros.id DESC LIMIT 200';
    const { rows } = await db.execute({ sql, args });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.patch('/out-of-service/:id/return-to-service', requireRentalsManage, async (req, res) => {
  try {
    const { employee_id } = req.body;
    const result = await db.execute({ sql: 'UPDATE rental_out_of_service SET returned_to_service_at = ?, returned_to_service_by = ? WHERE id = ? AND returned_to_service_at IS NULL', args: [new Date().toISOString(), employee_id || null, req.params.id] });
    if (!result.rowsAffected) return res.status(400).json({ error: 'Not found, or already returned to service' });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Missed pickup: contact + customer decision ─────────────────────────────
// Both routes below operate on the currently-open pause row with
// reason='missed_pickup' — created by checkMissedPickups() (exported at the
// bottom of this file, called on a timer from server.js) when a
// pickup-required agreement's due date/time passes with the item still out.

async function findOpenMissedPickupPause(agreementId) {
  const { rows: [pause] } = await db.execute({ sql: "SELECT * FROM rental_agreement_pauses WHERE agreement_id = ? AND ended_at IS NULL AND reason = 'missed_pickup' ORDER BY id DESC LIMIT 1", args: [agreementId] });
  return pause;
}

// Logs an outreach attempt (call or email) against the open missed-pickup
// pause — actually sending the email itself is routes/email.js's job
// (POST /email/send-missed-pickup-contact/:id); this just records that it
// happened, same split as the rest of the app's email-vs-state separation.
router.patch('/agreements/:id/missed-pickup-contact', requireRentalsManage, async (req, res) => {
  try {
    const { contact_method, notes } = req.body;
    const employee_id = actorId(req);
    if (!['email', 'phone'].includes(contact_method)) return res.status(400).json({ error: 'contact_method must be "email" or "phone"' });
    if (!String(notes || '').trim()) return res.status(400).json({ error: contact_method === 'phone' ? 'Say what happened on the call' : 'Enter the message sent to the customer', code: 'notes_required' });
    const pause = await findOpenMissedPickupPause(req.params.id);
    if (!pause) return res.status(400).json({ error: 'No open missed-pickup pause found on this agreement' });
    const who = employee_id ? (await db.execute({ sql: "SELECT first_name || ' ' || last_name AS name FROM employees WHERE id = ?", args: [employee_id] })).rows[0]?.name : null;
    const stamp = `[${require('../lib/storeTime').fmtDateTime(new Date())}${who ? ` — ${who}` : ''}, ${contact_method}] ${String(notes).trim()}`;
    const combinedNotes = pause.contact_notes ? `${pause.contact_notes}\n${stamp}` : stamp;
    await db.execute({ sql: 'UPDATE rental_agreement_pauses SET contact_method = ?, contact_notes = ? WHERE id = ?', args: [contact_method, combinedNotes, pause.id] });
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    try {
      await logActivity({
        customerId: agreement.customer_id, employeeId: employee_id,
        type: 'rental', subject: `Rental ${agreement.agreement_number} — missed-pickup contact attempt (${contact_method})`,
        description: notes || null, completed: true,
      });
    } catch(e) {}
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Records what the customer decided once staff reached them — 'continue'
// (resumes with a new due date staff picked while on the call/email, not the
// usual paused-days auto-extension) or 'stop' (resumes with no extension,
// just unblocking Process Return — see database.js's migration comment: no
// automatic financial changes happen unattended, a human still has to
// actually process the return once the item comes back). Either way this is
// staff attesting to the customer's decision, not the customer's own
// verifiable action — there's no reply-parsing or click-to-confirm link
// infrastructure in this app.
router.patch('/agreements/:id/missed-pickup-confirm', requireRentalsManage, async (req, res) => {
  try {
    const { decision, new_due_date, notes } = req.body;
    const employee_id = actorId(req);
    if (!['continue', 'stop'].includes(decision)) return res.status(400).json({ error: 'decision must be "continue" or "stop"' });
    if (!String(notes || '').trim()) return res.status(400).json({ error: 'Note what the customer said — who you spoke to and what was agreed', code: 'notes_required' });
    const pause = await findOpenMissedPickupPause(req.params.id);
    if (!pause) return res.status(400).json({ error: 'No open missed-pickup pause found on this agreement' });
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });

    let newDueDate = agreement.due_date;
    if (decision === 'continue') {
      if (!new_due_date) return res.status(400).json({ error: 'A new pickup date is required to continue the rental' });
      if (new_due_date < require('../lib/storeTime').storeToday()) return res.status(400).json({ error: 'The new pickup date cannot be in the past' });
      newDueDate = new_due_date;
    }

    const now = new Date().toISOString();
    const stamp = notes && notes.trim() ? `[${require('../lib/storeTime').fmtDateTime(new Date())}] Customer confirmed: ${decision}${decision === 'continue' ? ` (new pickup date ${newDueDate})` : ''} — ${notes.trim()}` : `[${require('../lib/storeTime').fmtDateTime(new Date())}] Customer confirmed: ${decision}${decision === 'continue' ? ` (new pickup date ${newDueDate})` : ''}`;
    const combinedNotes = pause.contact_notes ? `${pause.contact_notes}\n${stamp}` : stamp;

    const tx = await db.transaction('write');
    let committed = false;
    try {
      await tx.execute({
        sql: 'UPDATE rental_agreement_pauses SET ended_at = ?, resumed_by = ?, due_date_before = ?, due_date_after = ?, customer_confirmation = ?, confirmed_by = ?, confirmed_at = ?, contact_notes = ? WHERE id = ?',
        args: [now, employee_id || null, agreement.due_date, newDueDate, decision, employee_id || null, now, combinedNotes, pause.id],
      });
      await tx.execute({ sql: 'UPDATE rental_agreements SET is_paused = 0, due_date = ? WHERE id = ?', args: [newDueDate, req.params.id] });
      await tx.commit();
      committed = true;
      try {
        await logActivity({
          customerId: agreement.customer_id, employeeId: employee_id,
          type: 'rental', subject: `Rental ${agreement.agreement_number} — customer confirmed ${decision === 'continue' ? `continuation, new pickup date ${newDueDate}` : 'stop'}`,
          description: notes || null, completed: true,
        });
      } catch(e) {}
      const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
      res.json(updated);
    } catch(e) {
      if (!committed) await tx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Cancel ─────────────────────────────────────────────────────────────────

router.patch('/agreements/:id/cancel', requirePermission('rentals_returns'), async (req, res) => {
  try {
    const reason = String(req.body.reason || '').trim();
    const employee_id = actorId(req);
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    if (!reason) return res.status(400).json({ error: 'Give a reason for cancelling the rental', code: 'reason_required' });
    // 'pending' (held, not yet paid) agreements have no checkout_transaction_id
    // yet, so the void/loyalty-reversal/credit-reversal block below naturally
    // no-ops for them — this guard just needs to allow that status through too.
    // 'awaiting_issue' (paid but not yet issued) is treated like 'active' —
    // it has a real checkout_transaction_id to void.
    if (agreement.status !== 'active' && agreement.status !== 'pending' && agreement.status !== 'awaiting_issue') return res.status(400).json({ error: `Cannot cancel a ${agreement.status} agreement` });
    const { rows: items } = await db.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE agreement_id = ?', args: [req.params.id] });
    if (items.some(i => i.quantity_returned > 0)) return res.status(400).json({ error: 'Cannot cancel an agreement that already has items returned — process a return instead' });
    // Cancelling a paid rental voids its checkout — a manager authorises it
    // (owner's request, 2026-12-08). A hold that was never paid needs only the reason.
    let cancelAuthorizer = null;
    if (agreement.checkout_transaction_id) {
      if (!req.body.override_pin) return res.status(400).json({ error: 'A manager PIN is required to cancel a paid rental', code: 'cancel_pin_required' });
      cancelAuthorizer = await validateOverridePin(req.body.override_pin, 'rentals_cancel_authorize');
      if (!cancelAuthorizer) return res.status(403).json({ error: 'Invalid PIN or insufficient privilege' });
    }

    let reversedCreditCustomerId = null;
    const tx = await db.transaction('write');
    try {
      if (agreement.checkout_transaction_id) {
        const { rows: [checkoutTx] } = await tx.execute({ sql: 'SELECT * FROM transactions WHERE id = ?', args: [agreement.checkout_transaction_id] });
        if (checkoutTx && checkoutTx.status !== 'voided') {
          // Voiding a Special Project's invoice gives back every deposit on it:
          // its other rentals hold none from here, and one whose deposit was
          // already settled at return would be paid back twice.
          const { rows: others } = await tx.execute({ sql: 'SELECT id, agreement_number, status FROM rental_agreements WHERE checkout_transaction_id = ? AND id != ? AND deposit_total > 0', args: [agreement.checkout_transaction_id, agreement.id] });
          const settled = others.find(o => o.status === 'returned');
          if (settled) throw new Error(`${settled.agreement_number}, on the same project invoice, is already back and its deposit settled, so the invoice can't be voided — return this rental instead of cancelling it`);
          for (const o of others) {
            await tx.execute({ sql: 'UPDATE rental_agreements SET deposit_total = 0 WHERE id = ?', args: [o.id] });
            await tx.execute({ sql: 'UPDATE rental_agreement_items SET deposit_amount = 0 WHERE agreement_id = ?', args: [o.id] });
          }
          await tx.execute({ sql: "UPDATE transactions SET status='voided', voided_by=?, voided_at=CURRENT_TIMESTAMP, void_reason=? WHERE id=?", args: [employee_id || null, reason || null, agreement.checkout_transaction_id] });
          if (checkoutTx.customer_id) {
            // Loyalty was only ever accrued on the rental-fee portion of the
            // checkout, not the deposit (see POST /agreements) — reverse that
            // same amount, not the full subtotal, or this double-deducts the deposit.
            // (A Special Project's sale can hold the deposits of several rentals.)
            const rentalFeePortion = Math.max(0, (checkoutTx.subtotal || 0) - (checkoutTx.rental_deposit || agreement.deposit_total || 0) - (checkoutTx.discount_amount || 0));
            const loyaltyPts = Math.floor(rentalFeePortion * 0.5);
            await tx.execute({ sql: 'UPDATE customers SET loyalty_points = MAX(0, loyalty_points - ?), total_spent = MAX(0, total_spent - ?) WHERE id = ?', args: [loyaltyPts, rentalFeePortion, checkoutTx.customer_id] });
            // The checkout billed the full total to the customer's account —
            // voiding it must take that same amount back off, or the receivable
            // for a cancelled rental would stay on the books forever.
            if (checkoutTx.payment_method === 'credit') {
              await tx.execute({ sql: 'UPDATE customers SET account_balance = MAX(0, account_balance - ?) WHERE id = ?', args: [checkoutTx.total, checkoutTx.customer_id] });
              reversedCreditCustomerId = checkoutTx.customer_id;
            }
          }
        }
        // A credit customer paying off the invoice early (before return) can
        // fire calcRentalCommission's Trigger B in routes/accounts.js — if
        // this rental is then cancelled, that commission shouldn't stand,
        // same reasoning as routes/transactions.js's void-cleanup.
        await tx.execute({ sql: "DELETE FROM commission_records WHERE source_type='rental' AND source_id=? AND status != 'paid'", args: [agreement.checkout_transaction_id] });
      }
      // A pending agreement created by converting a rental quote points
      // quotations.converted_to_agreement_id back at it — if it's cancelled
      // before ever being finalized, revert the quote to 'accepted' so it
      // isn't left stranded in 'converted' with no way to re-convert it
      // (mirrors DELETE /transactions/:id/hold's revert for a cancelled
      // retail hold sourced from a quote).
      // Its CRM lead (Create Quote on the lead) goes back to Proposal unless
      // another of the lead's quotes is still a rental.
      await tx.execute({ sql: `UPDATE crm_leads SET status = 'proposal', updated_at = datetime('now') WHERE status = 'won'
        AND id IN (SELECT lead_id FROM quotations WHERE converted_to_agreement_id = ? AND lead_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM quotations q2 WHERE q2.lead_id = crm_leads.id AND q2.converted_to_agreement_id IS NOT NULL AND q2.converted_to_agreement_id != ?)`, args: [req.params.id, req.params.id] });
      await tx.execute({ sql: `UPDATE quotations SET status = 'accepted', converted_to_agreement_id = NULL WHERE converted_to_agreement_id = ?`, args: [req.params.id] });
      await tx.execute({ sql: "UPDATE rental_agreements SET status = 'cancelled', cancellation_reason = ?, cancelled_by = ?, cancelled_at = CURRENT_TIMESTAMP, cancel_authorized_by = ? WHERE id = ?", args: [reason, employee_id || null, cancelAuthorizer ? cancelAuthorizer.id : null, req.params.id] });
      await tx.execute({ sql: "UPDATE rental_scheduled_pauses SET status = 'cancelled', cancel_reason = 'Rental cancelled', cancelled_by = ?, cancelled_at = ? WHERE agreement_id = ? AND status = 'scheduled'", args: [employee_id || null, new Date().toISOString(), req.params.id] });
      await fleethub.releaseForCancel(tx, agreement, req.employee.id);
      await tx.commit();
      await fleethub.syncPending(db, agreement.id);
      if (reversedCreditCustomerId) { try { await runCreditCheck(reversedCreditCustomerId); } catch(e) {} }
      try {
        await logActivity({
          customerId: agreement.customer_id, employeeId: employee_id || agreement.employee_id,
          type: 'rental', subject: `Rental ${agreement.agreement_number} cancelled`,
          completed: true,
        });
      } catch(e) {}
    } catch(e) {
      await tx.rollback();
      return res.status(400).json({ error: e.message });
    }
    // Fully joined shape (same as GET /agreements/:id) so the frontend can
    // build a cancellation receipt straight from this response, no second call.
    const { rows: [updated] } = await db.execute({ sql: `SELECT ra.*, c.first_name || ' ' || c.last_name as customer_name,
      c.phone as customer_phone, c.email as customer_email,
      b.name as branch_name, e.first_name || ' ' || e.last_name as employee_name,
      ce.first_name || ' ' || ce.last_name as cancelled_by_name, ca.first_name || ' ' || ca.last_name as cancel_authorized_by_name,
      co.transaction_number as checkout_transaction_number, co.payment_method as checkout_payment_method, co.total as checkout_total
      FROM rental_agreements ra
      LEFT JOIN employees ca ON ra.cancel_authorized_by = ca.id
      LEFT JOIN customers c ON ra.customer_id = c.id
      LEFT JOIN branches b ON ra.branch_id = b.id
      LEFT JOIN branches sb ON sb.id = COALESCE(ra.sales_branch_id, ra.branch_id)
      LEFT JOIN employees e ON ra.employee_id = e.id
      LEFT JOIN employees ce ON ra.cancelled_by = ce.id
      LEFT JOIN transactions co ON ra.checkout_transaction_id = co.id
      WHERE ra.id = ?`, args: [req.params.id] });
    const { rows: updatedItems } = await db.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE agreement_id = ?', args: [req.params.id] });
    updated.items = updatedItems;
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Return ─────────────────────────────────────────────────────────────────

// ─── Security return check-in (My Verifications) ─────────────────────────
// The guard signs the item(s) back in at the gate: what came back and its
// condition, at least one return photo, their signature. No amounts — the
// cashier's Process Return then settles it, starting from this (the guard
// isn't asked for again, and the return time defaults to the check-in).
router.patch('/agreements/:id/return-checkin', requirePermission('rentals_security_signoff'), async (req, res) => {
  try {
    if (!req.employee.is_security) return res.status(403).json({ error: 'Only security employees can check a return in' });
    const { items, security_signature } = req.body || {};
    const { rows: [a] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!a) return res.status(404).json({ error: 'Not found' });
    if (a.status !== 'active') return res.status(400).json({ error: `This rental is ${a.status} — nothing to check in` });
    if (a.is_paused) return res.status(400).json({ error: 'This rental is paused — the rental desk resumes it before it can come back' });
    if (a.return_checkin_at) return res.status(400).json({ error: 'Already checked in — waiting for the cashier to process the return' });
    const { rows: agItems } = await db.execute({ sql: 'SELECT id, product_name, quantity, quantity_returned FROM rental_agreement_items WHERE agreement_id = ?', args: [a.id] });
    const lines = [];
    for (const it of Array.isArray(items) ? items : []) {
      const row = agItems.find(x => x.id === Number(it.item_id));
      if (!row) return res.status(400).json({ error: 'That item is not on this rental' });
      const qty = Number(it.quantity) || 0;
      if (qty < 0 || !Number.isInteger(qty)) return res.status(400).json({ error: `Enter a whole number for ${row.product_name}` });
      if (qty > row.quantity - row.quantity_returned) return res.status(400).json({ error: `Only ${row.quantity - row.quantity_returned} of ${row.product_name} is still out` });
      if (qty > 0) lines.push({ item_id: row.id, quantity: qty, condition: String(it.condition || '').trim().slice(0, 300) || null, units: Array.isArray(it.units) ? it.units : [] });
    }
    if (!lines.length) return res.status(400).json({ error: 'Enter how many of each item came back' });
    // Fleet units (lib/fleethub.js): the guard ticks which units came back,
    // with their odometer / engine hours — kept for the cashier's return.
    try {
      const back = await fleethub.unitsComingBack(db, a.id, agItems, lines);
      for (const l of lines) l.units = back.filter(u => (l.units || []).some(x => String((x && x.unit_number) || x) === u.unit_number))
        .map(u => ({ unit_number: u.unit_number, odometer: u.odometer, meter_hours: u.meter_hours }));
    } catch (e) {
      if (e instanceof fleethub.FleetHubError) return res.status(400).json({ error: e.message, code: 'fleet_unit' });
      throw e;
    }
    if (!(await pendingPhotoCount(a.id, 'return'))) return res.status(400).json({ error: photoRequiredError('return'), code: 'photos_required' });
    const sigPath = await uploadSignature(security_signature, `rental-${a.id}-return-guard`);
    if (!sigPath) return res.status(400).json({ error: 'Your signature is required to check this in' });
    await db.execute({ sql: 'UPDATE rental_agreements SET return_checkin_at = ?, return_checkin_by = ?, return_checkin_signature = ?, return_checkin_items = ? WHERE id = ?',
      args: [new Date().toISOString(), req.employee.id, sigPath, JSON.stringify(lines), a.id] });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Undo a check-in made in error, before the return is processed — the guard
// who made it, or the rental desk.
router.delete('/agreements/:id/return-checkin', requireAnyPermission('rentals_security_signoff', 'rentals_returns'), async (req, res) => {
  try {
    const { rows: [a] } = await db.execute({ sql: 'SELECT id, return_checkin_at, return_checkin_by FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!a) return res.status(404).json({ error: 'Not found' });
    if (!a.return_checkin_at) return res.status(400).json({ error: 'Not checked in' });
    if (!can(req.employee.permissions, 'rentals_returns') && a.return_checkin_by !== req.employee.id) return res.status(403).json({ error: 'Only the guard who checked it in, or the rental desk, can undo it' });
    await db.execute({ sql: 'UPDATE rental_agreements SET return_checkin_at = NULL, return_checkin_by = NULL, return_checkin_signature = NULL, return_checkin_items = NULL WHERE id = ?', args: [a.id] });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/agreements/:id/return', requirePermission('rentals_returns'), async (req, res) => {
  try {
    const { items, duration_adjustment_override, payment_method, drawer_session_id, pickup_driver_id, returned_at, return_security_employee_id, return_driver_employee_id, security_signature, driver_signature } = req.body;
    if (!items || !items.length) return res.status(400).json({ error: 'At least one item is required' });

    await runScheduledPauses(req.params.id);
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    if (agreement.status !== 'active') return res.status(400).json({ error: `Cannot return items on a ${agreement.status} agreement` });
    if (agreement.is_paused) return res.status(400).json({ error: 'This rental is currently paused — resume it before processing a return' });
    // A yard rental's settlement belongs to its sales location's till: a
    // drawer open anywhere else (the yard has none) isn't put on it.
    const settleDrawerId = (await billingDrawerError(agreement, drawer_session_id)) ? null : (drawer_session_id || null);

    // The security guard's sign-in is a chain-of-custody check applied to
    // every return, regardless of pickup. The driver select/signature, on
    // the other hand, only makes sense when a driver was actually involved
    // — i.e. the rental paid for pickup service — so it's skipped entirely
    // otherwise (see database.js's migration comment).
    // Security may already have checked it in at the gate (My Verifications →
    // Check In): their name, signature and time stand, and nothing is asked again.
    const checkedIn = !!agreement.return_checkin_at;
    if (!checkedIn && !return_security_employee_id) return res.status(400).json({ error: 'Select the security employee signing this item back in' });
    if (!checkedIn && !security_signature) return res.status(400).json({ error: "The security employee's signature is required to complete this return" });
    if (agreement.pickup_required) {
      if (!return_driver_employee_id) return res.status(400).json({ error: 'Select the driver confirming pickup' });
      // A driver signature is only required here when the pickup wasn't
      // already confirmed in the field (PATCH .../confirm-pickup) — that
      // confirmation already carries the customer's own signature, so
      // making whoever processes the return draw a second one would be a
      // redundant chain-of-custody check, not a real one.
      if (!agreement.pickup_confirmed_at && !driver_signature) return res.status(400).json({ error: "The driver's signature is required to complete this pickup return" });
    }
    if (!(await pendingPhotoCount(agreement.id, 'return'))) return res.status(400).json({ error: photoRequiredError('return'), code: 'photos_required' });

    const { rows: existingItems } = await db.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE agreement_id = ?', args: [req.params.id] });
    const outstandingIds = existingItems.filter(i => i.quantity_returned < i.quantity).map(i => i.id);
    const coveredIds = items.map(i => i.item_id);
    const missing = outstandingIds.filter(id => !coveredIds.includes(id));
    if (missing.length) return res.status(400).json({ error: 'Every outstanding item on this agreement must be included in the return' });

    // Which fleet units came back (lib/fleethub.js) — each one individually,
    // so a part return frees exactly those units for their next checklist.
    let fleetBack = [];
    try {
      // Not sent: the units security ticked at check-in.
      let checkinLines = [];
      try { checkinLines = agreement.return_checkin_items ? JSON.parse(agreement.return_checkin_items) : []; } catch (e) {}
      fleetBack = await fleethub.unitsComingBack(db, agreement.id, existingItems, items.map(i => ({
        item_id: i.item_id, quantity: parseInt(i.quantity_returned) || 0,
        units: Array.isArray(i.fleet_units) ? i.fleet_units : ((checkinLines.find(l => l.item_id === Number(i.item_id)) || {}).units || []),
      })));
    } catch (e) {
      if (e instanceof fleethub.FleetHubError) return res.status(400).json({ error: e.message, code: 'fleet_unit' });
      throw e;
    }

    const checkoutDateTime = agreement.checkout_datetime || `${agreement.checkout_date}T00:00:00.000Z`;
    // Defaults to the moment this request is processed, but staff can back-date
    // it to when the customer actually dropped the item off (e.g. it sat at the
    // counter for an hour before anyone rang it up) — the fee is time-sensitive,
    // so an unadjusted gap here would overcharge for time nobody actually used.
    let now = new Date();
    if (returned_at) {
      const parsed = new Date(returned_at);
      if (isNaN(parsed.getTime())) return res.status(400).json({ error: 'Invalid return date/time' });
      // A few minutes of tolerance absorbs clock skew between the browser and
      // server, plus the datetime-local input's minute-level (no seconds) precision
      // — without it, submitting the untouched "now" default could spuriously fail.
      if (parsed.getTime() > Date.now() + 5 * 60000) return res.status(400).json({ error: 'Return date/time cannot be in the future' });
      // The box has no seconds: the same minute as checkout counts as checkout.
      const out = new Date(checkoutDateTime);
      if (parsed < out && out - parsed < 60000) parsed.setTime(out.getTime());
      if (parsed < out) return res.status(400).json({ error: 'Return date/time cannot be before checkout' });
      now = parsed;
    }

    // A rental checked out on credit must also settle on credit — the deposit was
    // never collected in cash to begin with, it just increased account_balance, so
    // the settlement (whichever way it nets out) has to adjust that same balance
    // rather than being collected/refunded at the counter. This is why the return
    // modal has no payment-method picker: it's derived from how checkout was billed,
    // not chosen fresh each time.
    let checkoutIsCredit = false;
    if (agreement.checkout_transaction_id) {
      const { rows: [coTx] } = await db.execute({ sql: 'SELECT payment_method FROM transactions WHERE id = ?', args: [agreement.checkout_transaction_id] });
      checkoutIsCredit = !!coTx && coTx.payment_method === 'credit';
    }

    // Uploaded before the write transaction opens — this can be a real
    // network call (Cloudinary), so it shouldn't hold a DB transaction open.
    const guardSigPath = checkedIn ? agreement.return_checkin_signature : await uploadSignature(security_signature, `rental-${req.params.id}-return-guard`);
    if (!guardSigPath) return res.status(400).json({ error: 'Invalid security signature image' });
    const securityEmployeeId = checkedIn ? agreement.return_checkin_by : return_security_employee_id;
    const securityConfirmedAt = checkedIn ? agreement.return_checkin_at : null;
    let driverSigPath = null;
    if (agreement.pickup_required && !agreement.pickup_confirmed_at) {
      driverSigPath = await uploadSignature(driver_signature, `rental-${req.params.id}-return-driver`);
      if (!driverSigPath) return res.status(400).json({ error: 'Invalid driver signature image' });
    }

    // Time the item spent paused (maintenance/replacement/other) shouldn't be
    // billed — the customer didn't have functional use of it. Only closed
    // pause windows count (an open one would have blocked this return above).
    // Subtracted from the fee-calculation window only; the real `now` is
    // still used everywhere else (return timestamp, damage fee, etc.).
    const { rows: closedPauses } = await db.execute({ sql: 'SELECT started_at, ended_at FROM rental_agreement_pauses WHERE agreement_id = ? AND ended_at IS NOT NULL', args: [req.params.id] });
    const totalPausedMs = closedPauses.reduce((sum, p) => sum + Math.max(0, new Date(p.ended_at) - new Date(p.started_at)), 0);
    let effectiveNow = new Date(Math.max(new Date(checkoutDateTime).getTime(), now.getTime() - totalPausedMs));

    // Due on a day the branch is closed (Sunday / public holiday) and back by
    // the return-by time on the next open day: the time past the due time
    // isn't charged (lib/closedDays.js).
    let closedDayGraceApplied = null;
    {
      const { rows: [br] } = await db.execute({ sql: 'SELECT closed_day_grace FROM branches WHERE id = ?', args: [agreement.branch_id] });
      const grace = closedDayGrace({ ...agreement, branch_closed_day_grace: br && br.closed_day_grace }, await loadClosedDaySettings(db));
      const dueAt = dueDateTime(agreement);
      if (grace && dueAt && now > dueAt && now <= grace.returnByAt) {
        effectiveNow = new Date(Math.max(new Date(checkoutDateTime).getTime(), effectiveNow.getTime() - (now - dueAt)));
        closedDayGraceApplied = grace;
      }
    }

    // A Special Project rental: extra time is only the time past its due
    // date, never a credit for an early return or a true-up of the quoted
    // price. Its charges go on the project's charges invoice
    // (lib/spRentalCharges.js) — unless it holds a deposit
    // (lib/projectDeposits.js), which settles them here like any rental.
    const fx = docCurrency.docFx(agreement); // locked rate (lib/docCurrency.js)
    const isProject = !!agreement.quotation_id;
    const chargesToProject = isProject && !(agreement.deposit_total > 0);
    const projectDueAt = isProject ? dueDateTime(agreement) : null;
    const projectLines = [];
    let projectBill = null, projectAdded = 0;

    const tx = await db.transaction('write');
    try {
      let durationAdjustmentTotal = 0, damageFeeTotal = 0, taxAdjustmentTotal = 0;
      const settlementLines = [];
      for (const input of items) {
        const item = existingItems.find(i => i.id === input.item_id);
        if (!item) throw new Error(`Item ${input.item_id} not found on this agreement`);
        const qty = parseInt(input.quantity_returned) || 0;
        const available = item.quantity - item.quantity_returned;
        if (qty <= 0 || qty > available) throw new Error(`Cannot return ${qty} of "${item.product_name}" — only ${available} outstanding`);

        const newReturned = item.quantity_returned + qty;
        const damageFee = fx ? docCurrency.amount(input.damage_fee, fx) : parseFloat(input.damage_fee || 0);
        const notes = input.damage_notes ? (item.damage_notes ? `${item.damage_notes}\n${input.damage_notes}` : input.damage_notes) : item.damage_notes;
        const nowFullyReturned = newReturned >= item.quantity;

        // Recompute the real fee for the units returned right now, using the
        // item's own snapshotted classification/rates over the ACTUAL elapsed
        // time (checkout -> this moment, minus any paused time) — this
        // replaces the old flat late fee. A line that had a unit swapped
        // mid-rental is billed at each item's rates for its share of that
        // time (see lib/rentals.js's blendedFeePerUnit).
        let actualFeePerUnit = 0;
        if (!item.is_mandatory) {
          actualFeePerUnit = blendedFeePerUnit(item, checkoutDateTime, effectiveNow);
        }
        let thisReturnActualFee = docCurrency.amount(actualFeePerUnit * qty, fx);
        const originalEstimatePerUnit = item.quantity ? item.rental_fee / item.quantity : 0;
        const thisReturnEstimate = docCurrency.amount(originalEstimatePerUnit * qty, fx);
        let delta = parseFloat((thisReturnActualFee - thisReturnEstimate).toFixed(2));
        if (isProject) {
          delta = docCurrency.amount(spCharges.projectExtraTimePerUnit(item, checkoutDateTime, projectDueAt, effectiveNow) * qty, fx);
          thisReturnActualFee = parseFloat((thisReturnEstimate + delta).toFixed(2));
          if (delta > 0) projectLines.push({ agreement_item_id: item.id, kind: 'extra_time', description: `Additional Rental Time — ${item.product_name}${qty > 1 ? ` × ${qty}` : ''}`, amount: delta, tax_rate: item.tax_rate || 0 });
        }
        durationAdjustmentTotal += delta;
        // The tax originally charged at checkout was based on the estimated
        // fee — as the fee true-ups to the actual amount used, the tax owed
        // on that same delta must true-up with it, or an early return leaves
        // the customer paying tax on fee they never actually incurred (and a
        // late return would undercharge tax on the extra time).
        taxAdjustmentTotal += docCurrency.amount(delta * (item.tax_rate || 0) / 100, fx);

        await tx.execute({ sql: `UPDATE rental_agreement_items SET quantity_returned = ?, condition_in = ?, damage_notes = ?, damage_fee = damage_fee + ?, final_rental_fee = final_rental_fee + ?, returned_at = ? WHERE id = ?`, args: [newReturned, input.condition_in || item.condition_in, notes || null, damageFee, thisReturnActualFee, nowFullyReturned ? now.toISOString() : item.returned_at, item.id] });

        damageFeeTotal += damageFee;
        if (isProject && damageFee > 0) projectLines.push({ agreement_item_id: item.id, kind: 'damage', description: `Damage Fee — ${item.product_name}`, amount: damageFee, tax_rate: 0 });
        if (damageFee > 0) settlementLines.push({ product_id: item.product_id, product_name: `Damage Fee — ${item.product_name}`, sku: item.sku, total: damageFee });
      }
      if (duration_adjustment_override != null) {
        // An override replaces the auto-computed duration adjustment, but the
        // tax truing-up (computed per item above) still applies to the real
        // elapsed time and is not affected by a manual override.
        durationAdjustmentTotal = docCurrency.amount(parseFloat(duration_adjustment_override) || 0, fx);
        if (isProject) {
          const first = projectLines.find(l => l.kind === 'extra_time');
          const rate = first ? first.tax_rate : ((existingItems.find(i => !i.is_mandatory) || {}).tax_rate || 0);
          for (let i = projectLines.length - 1; i >= 0; i--) if (projectLines[i].kind === 'extra_time') projectLines.splice(i, 1);
          if (durationAdjustmentTotal > 0) projectLines.unshift({ kind: 'extra_time', description: 'Additional Rental Time (adjusted at return)', amount: durationAdjustmentTotal, tax_rate: rate });
          if (!chargesToProject) { // settled here: taxed the same, and still no credit
            durationAdjustmentTotal = Math.max(0, durationAdjustmentTotal);
            taxAdjustmentTotal = docCurrency.amount(durationAdjustmentTotal * rate / 100, fx);
          }
        }
      }
      durationAdjustmentTotal = parseFloat(durationAdjustmentTotal.toFixed(2));
      damageFeeTotal = parseFloat(damageFeeTotal.toFixed(2));
      taxAdjustmentTotal = parseFloat(taxAdjustmentTotal.toFixed(2));

      const { rows: refreshedItems } = await tx.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE agreement_id = ?', args: [req.params.id] });
      const allReturned = refreshedItems.every(i => i.quantity_returned >= i.quantity);
      const newStatus = allReturned ? 'returned' : 'active';
      if (allReturned) await tx.execute({ sql: "UPDATE rental_scheduled_pauses SET status = 'cancelled', cancel_reason = 'Rental returned' WHERE agreement_id = ? AND status = 'scheduled'", args: [req.params.id] });

      // Delivery/pickup/operator requirement + cost were already decided (and
      // charged for) when the rental was created — pickup_driver_id here just
      // records who actually did the pickup, no fee to fold into settlement.
      const pickupDriverId = agreement.pickup_required ? (pickup_driver_id || agreement.pickup_driver_id || null) : null;
      // Same driver as pickupDriverId in practice (the return modal now
      // collects one driver, used for both) — kept as its own column since
      // it's the chain-of-custody confirmation, distinct in meaning from the
      // dispatch-board assignment pickupDriverId represents.
      const returnDriverId = agreement.pickup_required ? (return_driver_employee_id || null) : null;
      const returnDriverConfirmedAt = agreement.pickup_required ? now.toISOString() : null;

      // settlement total is intentionally signed: positive = customer owes more
      // (actual rental time + damage exceed the deposit), negative = net refund
      // due back to the customer (e.g. returned early). This is the one place
      // in the schema a negative `total` is expected — drawer reconciliation
      // just SUMs by payment_method, so this nets out correctly with no
      // changes needed there. tax_amount carries the tax truing-up separately
      // from the pre-tax subtotal, same as every other transaction in the app.
      // A pickup added or cancelled after payment (PATCH .../pickup-service)
      // is settled with the final return: + owed for one added, - credit for
      // one cancelled. No tax on it, same as the checkout pickup fee.
      const serviceAdjustment = allReturned ? parseFloat(agreement.service_adjustment_total || 0) : 0;
      const settlementSubtotal = parseFloat((damageFeeTotal + durationAdjustmentTotal + serviceAdjustment - agreement.deposit_total).toFixed(2));
      const settlementAmount = parseFloat((settlementSubtotal + taxAdjustmentTotal).toFixed(2));
      const depositRefunded = Math.max(0, agreement.deposit_total - (damageFeeTotal + durationAdjustmentTotal + taxAdjustmentTotal + serviceAdjustment));

      // The item itself comes back into stock the moment security signs it
      // in, regardless of money owed — but a cash/card balance owed on a
      // non-credit rental hasn't actually been collected yet at the point
      // security is processing the physical return (they're not a cashier
      // and typically have no open drawer). Rather than silently recording
      // it as paid, this leaves the settlement transaction uncreated here —
      // the agreement sits fully "returned" with settlement_transaction_id
      // still NULL, which is exactly what /agreements/:id/collect-balance's
      // awaiting-payment query below looks for — and hands it to a cashier
      // via POS Hold Recall, same pattern as Work Orders' awaiting_pickup.
      // A refund-due or credit-financed settlement still finalizes here:
      // there's no cash to collect from the customer in either case.
      const needsCashierHold = !chargesToProject && !checkoutIsCredit && settlementAmount > 0;
      let settlementTxId = null;
      // Stamped alongside the settlement so the Deposits dashboard can
      // aggregate without re-deriving this on every read. 'account_credit'
      // and 'not_applicable' are both known automatically at this point;
      // a real refund (settlementAmount < 0, non-credit) is left NULL —
      // that's the case a human still has to record via
      // PATCH .../deposit-return (or POST .../credit-note for store credit).
      let depositReturnMethod = checkoutIsCredit ? 'account_credit' : (settlementAmount < 0 ? null : 'not_applicable');
      if (chargesToProject) {
        depositReturnMethod = 'not_applicable';
        if (serviceAdjustment) projectLines.push({ kind: 'pickup', description: pickupAdjustmentLabel(serviceAdjustment), amount: serviceAdjustment, tax_rate: 0 });
        projectAdded = await spCharges.recordCharges(tx, { agreement, lines: projectLines, employeeId: req.employee ? req.employee.id : null });
        await tx.execute({ sql: 'UPDATE rental_agreements SET charges_to_project = 1 WHERE id = ?', args: [agreement.id] });
      }

      if (!needsCashierHold && !chargesToProject) {
        const transaction_number = await nextNumber(tx, 'transactions', 'transaction_number', 'TXN-', 6);
        const method = checkoutIsCredit ? 'credit' : (settlementAmount >= 0 ? (payment_method || 'cash') : 'refund');
        const settleResult = await tx.execute({ sql: `INSERT INTO transactions (transaction_number,customer_id,employee_id,created_by,salesperson_id,branch_id,drawer_session_id,subtotal,tax_amount,total,payment_method,amount_tendered,change_amount,notes,source,rental_deposit,currency,exchange_rate) VALUES (?,?,?,${RENTAL_ARRANGER_SQL},${CUSTOMER_SALESPERSON_SQL},?,?,?,?,?,?,?,?,?,?,?,?,?)`, args: [transaction_number, agreement.customer_id, agreement.employee_id, agreement.id, agreement.customer_id, salesBranchOf(agreement), settleDrawerId, settlementSubtotal, taxAdjustmentTotal, settlementAmount, method, 0, 0, `Rental settlement ${agreement.agreement_number}`, 'pos', -(agreement.deposit_total || 0), fx ? fx.currency : null, fx ? fx.exchange_rate : null] });
        settlementTxId = Number(settleResult.lastInsertRowid);

        if (durationAdjustmentTotal !== 0) {
          const label = durationAdjustmentTotal > 0 ? 'Additional Rental Time' : 'Rental Fee Credit (returned early)';
          await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?)`, args: [settlementTxId, label, 'DURATION-ADJ', 1, durationAdjustmentTotal, taxAdjustmentTotal, durationAdjustmentTotal] });
        }
        for (const line of settlementLines) {
          await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?,?)`, args: [settlementTxId, line.product_id, line.product_name, line.sku, 1, line.total, 0, line.total] });
        }
        if (serviceAdjustment !== 0) {
          await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?)`, args: [settlementTxId, pickupAdjustmentLabel(serviceAdjustment), 'PICKUP-ADJ', 1, serviceAdjustment, 0, serviceAdjustment] });
        }
        if (agreement.deposit_total > 0) {
          await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?)`, args: [settlementTxId, depositRefunded > 0 ? 'Deposit Refunded' : 'Deposit Applied', 'DEPOSIT', 1, -agreement.deposit_total, 0, -agreement.deposit_total] });
        }

        // settlementAmount is already signed the right way for this: positive
        // increases what's owed, negative nets the deposit back out — a plain
        // `+=` handles both charge and refund-style settlements in one line, with
        // no separate "collect" vs "refund" branch needed for a credit account.
        if (checkoutIsCredit) {
          await tx.execute({ sql: 'UPDATE customers SET account_balance = MAX(0, account_balance + ?) WHERE id = ?', args: [settlementAmount, agreement.customer_id] });
        }
      }

      await tx.execute({ sql: `UPDATE rental_agreements SET settlement_transaction_id = ?, deposit_refunded = ?, duration_adjustment_total = duration_adjustment_total + ?, tax_adjustment_total = tax_adjustment_total + ?, damage_fee_total = damage_fee_total + ?, pickup_driver_id = ?, status = ?, returned_at = ?, return_security_employee_id = ?, return_security_confirmed_at = ?, return_security_signature = ?, return_driver_employee_id = ?, return_driver_confirmed_at = ?, return_driver_signature = ?, deposit_return_method = ? WHERE id = ?`, args: [settlementTxId, depositRefunded, durationAdjustmentTotal, taxAdjustmentTotal, damageFeeTotal, pickupDriverId, newStatus, allReturned ? now.toISOString() : agreement.returned_at, securityEmployeeId, securityConfirmedAt || now.toISOString(), guardSigPath, returnDriverId, returnDriverConfirmedAt, driverSigPath, depositReturnMethod, req.params.id] });
      await stampPhotos(tx, agreement.id, 'return', now.toISOString());
      await fleethub.markReturned(tx, fleetBack, { employeeId: req.employee.id, at: now.toISOString() });
      await tx.execute({ sql: 'UPDATE rental_agreements SET return_checkin_at = NULL, return_checkin_by = NULL, return_checkin_signature = NULL, return_checkin_items = NULL WHERE id = ?', args: [agreement.id] });
      // The project's last rental is back: bill its charges.
      if (isProject && allReturned) projectBill = await spCharges.autoBillIfAllBack(tx, agreement.quotation_id, req.employee ? req.employee.id : null);
      await tx.commit();
      if (checkoutIsCredit && !chargesToProject) { try { await runCreditCheck(agreement.customer_id); } catch(e) {} }
      if (projectBill && projectBill.on_account) { try { await runCreditCheck(projectBill.customer_id); } catch(e) {} }
      if (fleetBack.length) await fleethub.syncPending(db, agreement.id);
    } catch(e) {
      await tx.rollback();
      return res.status(400).json({ error: e.message });
    }

    const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    const { rows: updatedItems } = await db.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE agreement_id = ?', args: [req.params.id] });
    updated.items = updatedItems;
    if (chargesToProject) updated.project_charges = { added: projectAdded, bill: projectBill };
    if (closedDayGraceApplied) updated.closed_day_grace_applied = { closedReason: closedDayGraceApplied.closedReason, nextOpenDate: closedDayGraceApplied.nextOpenDate, returnBy: closedDayGraceApplied.returnBy };

    // Only fires once the agreement is fully closed (every item returned) —
    // a partial return correctly leaves this alone. Credit-financed rentals
    // are deliberately excluded here: their commission trigger is the
    // customer actually paying off the invoice (routes/accounts.js), not
    // the return itself — see calcRentalCommission's callers for why.
    if (updated.status === 'returned') {
      try {
        await logActivity({
          customerId: updated.customer_id, employeeId: updated.employee_id,
          type: 'rental', subject: `Rental ${updated.agreement_number} returned`,
          completed: true,
        });
      } catch(e) {}
      if (!checkoutIsCredit && !isProject && updated.checkout_transaction_id) {
        try {
          const { rows: [checkoutTx] } = await db.execute({ sql: 'SELECT * FROM transactions WHERE id = ?', args: [updated.checkout_transaction_id] });
          if (checkoutTx) await calcRentalCommission(updated, checkoutTx);
        } catch(e) {}
      }
    }

    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// A rental returned with a balance owed (see needsCashierHold above) lands
// here with settlement_transaction_id still NULL — the item is already back
// in stock, only the money hasn't been collected. This is the cashier-facing
// counterpart, reachable from POS Hold Recall same as a Work Order's
// final-payment: the settlement transaction is created fresh at the moment
// payment is actually taken, using the cashier's own drawer session rather
// than whatever (if anything) security had open at sign-in.
router.patch('/agreements/:id/collect-balance', (req, res, next) => {
  if (req.apiKey) return next();
  if (!req.employee) return res.status(401).json({ error: 'Authentication required' });
  if (can(req.employee.permissions, 'pos') || canManageRentals(req.employee.permissions)) return next();
  return res.status(403).json({ error: 'Missing permission: pos or rentals' });
}, async (req, res) => {
  try {
    const { payment_method, amount_tendered, employee_id, drawer_session_id, branch_id, tenders } = req.body;
    const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    if (!agreement) return res.status(404).json({ error: 'Not found' });
    if (agreement.status !== 'returned') return res.status(400).json({ error: `This rental is ${agreement.status}, not awaiting balance payment` });
    if (agreement.settlement_transaction_id) return res.status(400).json({ error: 'This rental has already been settled' });

    const balance = parseFloat((agreement.damage_fee_total + agreement.duration_adjustment_total - agreement.deposit_total + agreement.tax_adjustment_total + (agreement.service_adjustment_total || 0)).toFixed(2));
    if (balance <= 0) return res.status(400).json({ error: 'No balance is due on this rental' });
    { const drawerErr = await billingDrawerError(agreement, drawer_session_id); if (drawerErr) return res.status(400).json({ error: drawerErr, code: 'billing_location' }); }

    // Split tender — same leg shape and Charge Account exclusion as checkout
    // above. The balance is fixed at return time, so no drift to allow for.
    let tenderLegs = null;
    if (Array.isArray(tenders) && tenders.length) {
      if (tenders.some(leg => leg.method === 'credit')) return res.status(400).json({ error: 'Charge Account cannot be combined with other payment methods in a split payment' });
      if (tenders.some(leg => !leg.method || !(parseFloat(leg.amount) > 0))) return res.status(400).json({ error: 'Each split tender needs a payment method and an amount' });
      tenderLegs = tenders.map(leg => ({ payment_method: leg.method, amount: parseFloat(parseFloat(leg.amount).toFixed(2)), approval_code: leg.approval_code || null }));
      const legSum = parseFloat(tenderLegs.reduce((sum, leg) => sum + leg.amount, 0).toFixed(2));
      if (Math.abs(legSum - balance) > 0.01) return res.status(400).json({ error: `Split tender amounts (${legSum.toFixed(2)}) don't match the balance due (${balance.toFixed(2)})` });
    }

    let settlementTxId;
    const tx = await db.transaction('write');
    try {
      const method = tenderLegs ? (tenderLegs.length > 1 ? 'split' : tenderLegs[0].payment_method) : (payment_method || 'cash');
      const tendered = tenderLegs ? balance : parseFloat(amount_tendered || balance);
      const changeAmt = tenderLegs ? 0 : Math.max(0, parseFloat((tendered - balance).toFixed(2)));
      const approvalCode = tenderLegs && tenderLegs.length === 1 ? tenderLegs[0].approval_code : null;
      const transaction_number = await nextNumber(tx, 'transactions', 'transaction_number', 'TXN-', 6);
      const settleResult = await tx.execute({ sql: `INSERT INTO transactions (transaction_number,customer_id,employee_id,created_by,salesperson_id,branch_id,drawer_session_id,subtotal,tax_amount,total,payment_method,amount_tendered,change_amount,notes,source,approval_code,rental_deposit,currency,exchange_rate) VALUES (?,?,?,${RENTAL_ARRANGER_SQL},${CUSTOMER_SALESPERSON_SQL},?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, args: [transaction_number, agreement.customer_id, employee_id || agreement.employee_id, agreement.id, agreement.customer_id, agreement.sales_branch_id && Number(agreement.sales_branch_id) !== Number(agreement.branch_id) ? agreement.sales_branch_id : (branch_id || agreement.branch_id), drawer_session_id || null, parseFloat((balance - agreement.tax_adjustment_total).toFixed(2)), agreement.tax_adjustment_total, balance, method, tendered, changeAmt, `Rental settlement ${agreement.agreement_number}`, 'pos', approvalCode, -(agreement.deposit_total || 0), docCurrency.docFx(agreement)?.currency ?? null, docCurrency.docFx(agreement)?.exchange_rate ?? null] });
      settlementTxId = Number(settleResult.lastInsertRowid);
      if (tenderLegs) {
        for (const leg of tenderLegs) {
          await tx.execute({ sql: 'INSERT INTO transaction_payments (transaction_id, payment_method, amount, approval_code) VALUES (?,?,?,?)', args: [settlementTxId, leg.payment_method, leg.amount, leg.approval_code] });
        }
      }

      if (agreement.duration_adjustment_total !== 0) {
        const label = agreement.duration_adjustment_total > 0 ? 'Additional Rental Time' : 'Rental Fee Credit (returned early)';
        await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?)`, args: [settlementTxId, label, 'DURATION-ADJ', 1, agreement.duration_adjustment_total, agreement.tax_adjustment_total, agreement.duration_adjustment_total] });
      }
      if (agreement.service_adjustment_total) {
        await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?)`, args: [settlementTxId, pickupAdjustmentLabel(agreement.service_adjustment_total), 'PICKUP-ADJ', 1, agreement.service_adjustment_total, 0, agreement.service_adjustment_total] });
      }
      const { rows: damagedItems } = await tx.execute({ sql: 'SELECT product_id, product_name, sku, damage_fee FROM rental_agreement_items WHERE agreement_id = ? AND damage_fee > 0', args: [req.params.id] });
      for (const item of damagedItems) {
        await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?,?)`, args: [settlementTxId, item.product_id, `Damage Fee — ${item.product_name}`, item.sku, 1, item.damage_fee, 0, item.damage_fee] });
      }
      if (agreement.deposit_total > 0) {
        await tx.execute({ sql: `INSERT INTO transaction_items (transaction_id,product_name,sku,quantity,unit_price,tax_amount,total) VALUES (?,?,?,?,?,?,?)`, args: [settlementTxId, 'Deposit Applied', 'DEPOSIT', 1, -agreement.deposit_total, 0, -agreement.deposit_total] });
      }

      await tx.execute({ sql: 'UPDATE rental_agreements SET settlement_transaction_id = ? WHERE id = ?', args: [settlementTxId, req.params.id] });
      await tx.commit();
    } catch(e) {
      await tx.rollback();
      return res.status(400).json({ error: e.message });
    }

    const { rows: [settled] } = await db.execute({ sql: 'SELECT * FROM transactions WHERE id = ?', args: [settlementTxId] });
    res.json(settled);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Credit notes (Deposits & Credit Notes tab) ────────────────────────────

// A return can leave a refund due (deposit exceeded actual fee + damage —
// see the settlement math above) when the checkout wasn't billed to a
// credit account. For a credit account, that refund already lands as an
// account_balance reduction automatically (the `checkoutIsCredit` branch
// above). For everyone else, the settlement transaction is recorded as a
// 'refund' for the register to pay out in cash/card — this endpoint lets
// staff instead issue that amount as store credit on the customer's
// account, retroactively, without touching the settlement transaction
// record itself (it stays as the audit trail of what was computed at
// return time). Unlike a purchase (which increases account_balance, a
// receivable), a credit note DECREASES it — allowed to go negative to
// represent credit the store now owes the customer.
router.post('/agreements/:id/credit-note', requirePermission('rentals_credit_note'), async (req, res) => {
  try {
    const { amount, employee_id } = req.body;
    const st = await depositRefundState(db, req.params.id);
    if (!st) return res.status(404).json({ error: 'Not found' });
    const agreement = st.agreement;
    if (agreement.status !== 'returned') return res.status(400).json({ error: 'Credit notes can only be issued on a returned agreement' });
    if (!agreement.customer_id) return res.status(400).json({ error: 'This agreement has no customer to credit' });
    if (st.credit_checkout) return res.status(400).json({ error: 'This rental was billed to a credit account — the refund already applied to account_balance automatically at return' });
    if (!st.refund_due) return res.status(400).json({ error: 'No refund is due on this agreement' });
    if (agreement.credit_note_amount > 0) return res.status(400).json({ error: `A credit note for ${agreement.credit_note_amount} has already been issued on this agreement` });
    if (st.paid > 0) return res.status(400).json({ error: `The refund was already paid (${agreement.deposit_return_method.replace(/_/g, ' ')}) — store credit comes first, then the rest is paid out` });
    if (st.request) return res.status(400).json({ error: `Bank transfer request ${st.request.request_number} is open for this refund — cancel it in Payables first`, code: 'refund_request_open' });
    if (!(st.remaining > 0)) return res.status(400).json({ error: 'Nothing is left to refund on this agreement' });

    const amt = Math.round(parseFloat(amount) * 100) / 100;
    if (!amt || amt <= 0) return res.status(400).json({ error: 'Amount must be greater than 0' });
    if (amt > st.remaining + 0.001) return res.status(400).json({ error: `Amount cannot exceed the refund due (${st.remaining})` });
    const whole = amt >= st.remaining - 0.001;

    const tx = await db.transaction('write');
    let committed = false;
    try {
      await tx.execute({ sql: 'UPDATE customers SET account_balance = account_balance - ? WHERE id = ?', args: [amt, agreement.customer_id] });
      // Store credit for the whole refund closes it; for part of it, the
      // rest is still paid out (cash from the office till or a bank transfer).
      await tx.execute({ sql: `UPDATE rental_agreements SET credit_note_amount = ?, credit_note_issued_at = CURRENT_TIMESTAMP, credit_note_issued_by = ?
          ${whole ? ", deposit_return_method = 'store_credit', deposit_return_amount = ?, deposit_return_recorded_by = ?, deposit_return_recorded_at = CURRENT_TIMESTAMP" : ''}
        WHERE id = ? AND COALESCE(credit_note_amount, 0) = 0`,
        args: whole ? [amt, employee_id || null, amt, employee_id || null, agreement.id] : [amt, employee_id || null, agreement.id] });
      await tx.commit();
      committed = true;
      const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [agreement.id] });
      res.json(updated);
    } catch(e) {
      // Once committed, the credit note is saved — rolling back a closed
      // transaction throws and would crash the process (unhandled
      // rejection), so only roll back if the commit itself never happened.
      if (!committed) await tx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Records a CASH deposit refund paid out to the customer: what's left of the
// refund due after any store credit. Finance's rule (lib/rentalDeposits.js):
// cash only when the deposit was paid by cash / debit card and what's left is
// J$10,000 or less; anything else is a bank transfer, paid only through a
// Payables customer refund request (routes/customer-refunds.js), which records
// it here when paid. Cash comes from the office till by default
// (drawer_session_id NULL); `drawer_session_id` names another open till it
// came out of, which then comes off that till's expected cash
// (lib/drawerReport.js) — no more than the till holds. It's a payout, not a
// sale. A credit-checkout rental's refund is stamped 'account_credit' at
// return and never reaches here.
router.patch('/agreements/:id/deposit-return', requirePermission('rentals_deposit_refund'), async (req, res) => {
  try {
    const { method = 'cash', reference, notes, employee_id, drawer_session_id } = req.body;
    if (method === 'bank_transfer') return res.status(400).json({ error: 'A bank transfer refund is paid through Payables — raise a customer refund request there', code: 'bank_transfer_via_payables' });
    if (method !== 'cash') return res.status(400).json({ error: 'Deposit refunds are paid in cash from the office till, or by bank transfer through Payables' });

    const st = await depositRefundState(db, req.params.id);
    if (!st) return res.status(404).json({ error: 'Not found' });
    const agreement = st.agreement;
    if (agreement.status !== 'returned') return res.status(400).json({ error: 'Only a returned agreement can have its deposit return recorded' });
    if (!agreement.settlement_transaction_id) return res.status(400).json({ error: 'This rental has not been settled yet' });
    if (st.credit_checkout) return res.status(400).json({ error: 'This rental was billed to a credit account — the refund already applied to account_balance automatically at return' });
    if (!st.refund_due) return res.status(400).json({ error: 'No refund is due on this agreement' });
    if (agreement.deposit_return_method && agreement.deposit_return_method !== 'not_applicable') return res.status(409).json({ error: `The deposit refund was already recorded (${agreement.deposit_return_method.replace(/_/g, ' ')})` });
    if (!(st.remaining > 0)) return res.status(400).json({ error: 'Nothing is left to refund on this agreement' });
    if (st.request) return res.status(400).json({ error: `Bank transfer request ${st.request.request_number} is open for this refund in Payables`, code: 'refund_request_open' });
    if (st.method !== 'cash') return res.status(400).json({ error: `${st.reason}.`, code: 'bank_transfer_via_payables' });
    const amount = st.remaining;

    let sessionId = null;
    if (drawer_session_id) {
      const { rows: [session] } = await db.execute({ sql: "SELECT id, status FROM drawer_sessions WHERE id = ?", args: [drawer_session_id] });
      if (!session || session.status !== 'open') return res.status(400).json({ error: "That till isn't open. Pay the refund from the office till, or open the till first." });
      const { loadDrawerSession } = require('../lib/drawerReport');
      const r = (await loadDrawerSession(db, session.id)).report;
      const inDrawer = Math.round((r.float.opening + r.cash_sales - r.payouts_total - r.cash_refunds) * 100) / 100;
      if (amount > inDrawer + 0.001) return res.status(400).json({ error: `Only ${inDrawer.toFixed(2)} cash is in that till — pay the refund from the office till`, code: 'drawer_short' });
      sessionId = session.id;
    }

    const result = await db.execute({
      sql: `UPDATE rental_agreements SET deposit_return_method = 'cash', deposit_return_reference = ?, deposit_return_notes = ?, deposit_return_amount = ?, deposit_return_drawer_session_id = ?,
              deposit_return_recorded_by = ?, deposit_return_recorded_at = CURRENT_TIMESTAMP
            WHERE id = ? AND (deposit_return_method IS NULL OR deposit_return_method = 'not_applicable') AND COALESCE(credit_note_amount, 0) = ?`,
      args: [reference || null, notes || null, amount, sessionId, employee_id || req.employee?.id || null, req.params.id, Number(agreement.credit_note_amount) || 0],
    });
    if (!result.rowsAffected) return res.status(409).json({ error: 'The deposit refund was already recorded' });
    const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [req.params.id] });
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Deposits dashboard summary — how much is currently held (deposits on
// active/awaiting-issue rentals, not yet returned), how much has been given
// back and through which channel, how much is still awaiting a recorded
// method, and how much was simply consumed by fees/damage (nothing to
// refund). One pass over every non-pending/cancelled agreement rather than N
// SQL aggregates, since the bucketing logic (credit-checkout vs store credit
// vs a recorded method vs still-pending vs no-refund-due) isn't expressible
// as a single GROUP BY.
router.get('/deposits/summary', requireRentalDeposits, async (req, res) => {
  try {
    const { rows } = await db.execute({ sql: `SELECT ra.status, ra.deposit_total, ra.credit_note_amount, ra.deposit_return_method,
      ra.settlement_transaction_id, ra.checkout_transaction_id, co.payment_method as checkout_payment_method, se.total as settlement_total
      FROM rental_agreements ra
      LEFT JOIN transactions co ON ra.checkout_transaction_id = co.id
      LEFT JOIN transactions se ON ra.settlement_transaction_id = se.id
      WHERE ra.status IN ('awaiting_issue', 'active', 'returned')`, args: [] });

    const bucket = () => ({ count: 0, total: 0 });
    const summary = {
      held: bucket(),
      refunded: { cash: bucket(), bank_transfer: bucket(), original_card: bucket() },
      store_credit: bucket(),
      applied_to_account: bucket(),
      pending_method: bucket(),
      no_refund_due: bucket(),
    };
    const add = (b, amount) => { b.count += 1; b.total = parseFloat((b.total + amount).toFixed(2)); };

    for (const a of rows) {
      if (a.status !== 'returned') {
        if (a.deposit_total > 0) add(summary.held, a.deposit_total);
        continue;
      }
      if (!a.settlement_transaction_id) continue; // awaiting_payment — deposit's disposition isn't decided yet
      const refundDue = a.settlement_total < 0 ? parseFloat((-a.settlement_total).toFixed(2)) : 0;
      if (a.checkout_payment_method === 'credit') { if (refundDue > 0) add(summary.applied_to_account, refundDue); continue; }
      if (refundDue <= 0) { if (a.deposit_total > 0) add(summary.no_refund_due, a.deposit_total); continue; } // deposit fully consumed by fees/damage, or exactly netted
      // A refund can be split: part store credit, the rest paid in money.
      if (a.credit_note_amount > 0) add(summary.store_credit, a.credit_note_amount);
      const rest = parseFloat((refundDue - (a.credit_note_amount || 0)).toFixed(2));
      if (rest <= 0.005) continue;
      if (a.deposit_return_method && summary.refunded[a.deposit_return_method]) add(summary.refunded[a.deposit_return_method], rest);
      else add(summary.pending_method, rest);
    }
    res.json(summary);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Called on a timer from server.js. Finds every active, pickup-required,
// not-already-paused agreement whose due date/time has passed and pauses it
// — reason='missed_pickup', paused_by/authorized_by NULL since this is a
// system action with no human present to enter the usual manager PIN
// (contrast with the human-driven POST /agreements/:id/pause above, which
// requires one). Naturally idempotent: once is_paused flips to 1 the
// WHERE clause excludes it from the next run, so no separate "already
// notified" flag is needed.
async function checkMissedPickups() {
  const { rows: candidates } = await db.execute({ sql: "SELECT * FROM rental_agreements WHERE status = 'active' AND pickup_required = 1 AND is_paused = 0", args: [] });
  for (const agreement of candidates) {
    const due = dueDateTime(agreement);
    if (!due || due.getTime() >= Date.now()) continue;
    try {
      const tx = await db.transaction('write');
      try {
        await tx.execute({
          sql: 'INSERT INTO rental_agreement_pauses (agreement_id, reason, notes, paused_by, authorized_by) VALUES (?,?,?,NULL,NULL)',
          args: [agreement.id, 'missed_pickup', 'Automatically paused — the scheduled pickup was not completed by the due date/time.'],
        });
        await tx.execute({ sql: 'UPDATE rental_agreements SET is_paused = 1 WHERE id = ?', args: [agreement.id] });
        await tx.commit();
      } catch(e) { await tx.rollback(); throw e; }
      try {
        await logActivity({
          customerId: agreement.customer_id, employeeId: agreement.employee_id,
          type: 'rental', subject: `Rental ${agreement.agreement_number} auto-paused — pickup not completed by due date`,
          description: 'Contact the customer to arrange pickup logistics, then record their decision (continue or stop) on the agreement.',
          completed: false,
        });
      } catch(e) {}
    } catch(e) {}
  }
}

module.exports = router;
module.exports.checkMissedPickups = checkMissedPickups;
module.exports.runScheduledPauses = runScheduledPauses;
