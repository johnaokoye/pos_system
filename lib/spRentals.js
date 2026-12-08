// Rental items on Special Projects (owner's request, 2026-12-08): each
// project rental line is its own rental agreement (rental_agreements.
// quotation_id = the project). Shared by the Rentals list filter, the
// Special Projects list's per-project counts and the Special Project
// Rentals report (GET /reports/special-project-rentals).
const { db } = require('../database');
const { storeDay, storeToday, storeTodaySql } = require('./storeTime');

// Where an agreement is, in the project's terms:
//   held      — pending: held for the project, not paid yet
//   ready     — awaiting_issue: paid, waiting to go out
//   out       — active (paused included), not past its due date
//   overdue   — active, unpaused, past its due date
//   back      — returned
//   cancelled — hold released / agreement cancelled
function spRentalStateSql(ra = 'ra') {
  return `CASE WHEN ${ra}.status = 'pending' THEN 'held'
    WHEN ${ra}.status = 'awaiting_issue' THEN 'ready'
    WHEN ${ra}.status = 'active' AND COALESCE(${ra}.is_paused, 0) = 0 AND ${ra}.due_date < ${storeTodaySql()} THEN 'overdue'
    WHEN ${ra}.status = 'active' THEN 'out'
    WHEN ${ra}.status = 'returned' THEN 'back'
    ELSE 'cancelled' END`;
}

const STATES = ['held', 'ready', 'out', 'overdue', 'back', 'cancelled'];

// Per-project counts of its rental agreements by state, as columns on a
// quotations row (alias q): rentals_held … rentals_back.
function projectRentalCountsSql(q = 'q') {
  return ['held', 'ready', 'out', 'overdue', 'back']
    .map(s => `(SELECT COUNT(*) FROM rental_agreements sra WHERE sra.quotation_id = ${q}.id AND ${spRentalStateSql('sra')} = '${s}') AS rentals_${s}`)
    .join(', ');
}

// Special Projects list filter on those counts. Returns SQL (alias q) or ''.
function projectRentalFilterSql(filter, q = 'q') {
  const has = cond => `EXISTS (SELECT 1 FROM rental_agreements sra WHERE sra.quotation_id = ${q}.id AND ${cond})`;
  const state = s => `${spRentalStateSql('sra')} IN (${s.map(x => `'${x}'`).join(',')})`;
  switch (filter) {
    case 'any': return has("sra.status != 'cancelled'");
    case 'to_go_out': return has(state(['held', 'ready']));
    case 'out': return has(state(['out', 'overdue']));
    case 'overdue': return has(state(['overdue']));
    case 'all_back': return `${has("sra.status = 'returned'")} AND NOT ${has(state(['held', 'ready', 'out', 'overdue']))}`;
    default: return '';
  }
}

const num = v => Number(v) || 0;
const money = v => Math.round(num(v) * 100) / 100;

// The report: one row per rental item (accessories folded into their item's
// row) on a Special Project. Filters: status (a state, or 'current' = held,
// ready, out or overdue), start/end store days (the item's hire overlaps
// them), branch_id (equipment or billing location), project_id, q.
async function specialProjectRentals({ status, start, end, branch_id, project_id, q } = {}) {
  let where = 'ra.quotation_id IS NOT NULL';
  const args = [];
  if (branch_id) { where += ' AND (ra.branch_id = ? OR COALESCE(ra.sales_branch_id, ra.branch_id) = ?)'; args.push(Number(branch_id), Number(branch_id)); }
  if (project_id) { where += ' AND ra.quotation_id = ?'; args.push(Number(project_id)); }
  if (q && String(q).trim()) {
    const like = `%${String(q).trim()}%`;
    where += ` AND (sp.quote_number LIKE ? OR ra.agreement_number LIKE ? OR sp.po_number LIKE ? OR ra.customer_po_number LIKE ?
      OR (c.first_name || ' ' || c.last_name) LIKE ? OR c.business_name LIKE ? OR c.customer_number LIKE ? OR c.phone LIKE ?
      OR rai.product_name LIKE ? OR rai.sku LIKE ?)`;
    args.push(like, like, like, like, like, like, like, like, like, like);
  }
  const { rows } = await db.execute({
    sql: `SELECT rai.id AS item_id, rai.product_id, rai.product_name, rai.sku, rai.quantity, rai.quantity_returned,
        rai.condition_out, rai.condition_in, rai.damage_fee, rai.damage_notes, rai.returned_at AS item_returned_at,
        (SELECT GROUP_CONCAT(acc.product_name || ' x' || acc.quantity, ', ') FROM rental_agreement_items acc WHERE acc.parent_item_id = rai.id) AS accessories,
        ra.id AS agreement_id, ra.agreement_number, ra.status, ${spRentalStateSql('ra')} AS state, ra.is_paused,
        ra.due_date, ra.checkout_datetime, ra.returned_at, ra.cancelled_at, ra.cancellation_reason,
        ra.delivery_address, ra.customer_po_number,
        ra.damage_fee_total, ra.duration_adjustment_total, ra.tax_adjustment_total, ra.service_adjustment_total, ra.deposit_total,
        (ra.damage_fee_total + ra.duration_adjustment_total - ra.deposit_total + ra.tax_adjustment_total + ra.service_adjustment_total) AS balance,
        ra.settlement_transaction_id, ra.charges_to_project, st.transaction_number AS settlement_number,
        sp.id AS project_id, sp.quote_number AS project_number, sp.status AS project_status, sp.po_number AS project_po,
        sp.converted_to_tx AS invoice_id, it.transaction_number AS invoice_number,
        c.id AS customer_id, COALESCE(NULLIF(c.business_name, ''), c.first_name || ' ' || c.last_name) AS customer_name, c.phone AS customer_phone,
        b.id AS branch_id, b.name AS branch_name, sb.name AS billing_branch_name,
        (SELECT MIN(qi.rental_start) FROM quotation_items qi WHERE qi.rental_agreement_id = ra.id) AS hire_start,
        (SELECT MAX(qi.rental_end) FROM quotation_items qi WHERE qi.rental_agreement_id = ra.id) AS hire_end,
        (SELECT SUM(qi.total) FROM quotation_items qi WHERE qi.rental_agreement_id = ra.id) AS quoted_total,
        ise.first_name || ' ' || ise.last_name AS issued_by, rse.first_name || ' ' || rse.last_name AS returned_by
      FROM rental_agreement_items rai
      JOIN rental_agreements ra ON ra.id = rai.agreement_id
      JOIN quotations sp ON sp.id = ra.quotation_id
      LEFT JOIN customers c ON c.id = ra.customer_id
      LEFT JOIN branches b ON b.id = ra.branch_id
      LEFT JOIN branches sb ON sb.id = COALESCE(ra.sales_branch_id, ra.branch_id)
      LEFT JOIN transactions st ON st.id = ra.settlement_transaction_id
      LEFT JOIN transactions it ON it.id = sp.converted_to_tx
      LEFT JOIN employees ise ON ise.id = ra.issue_security_employee_id
      LEFT JOIN employees rse ON rse.id = ra.return_security_employee_id
      WHERE rai.parent_item_id IS NULL AND ${where}
      ORDER BY sp.quote_number DESC, ra.agreement_number, rai.id`,
    args,
  });

  const today = storeToday();
  const dayDiff = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
  let items = rows.map(r => {
    // A paid rental has a checkout time from the payment; it has only gone
    // out once issued (out / overdue / back).
    const wentOut = ['out', 'overdue', 'back'].includes(r.state);
    if (!wentOut) { r.checkout_datetime = null; r.issued_by = null; }
    const out = wentOut && r.checkout_datetime ? storeDay(r.checkout_datetime) : null;
    const back = r.state === 'back' ? storeDay(r.item_returned_at || r.returned_at) : null;
    // The item's hire, for the date filter: out (or the booked start) to
    // back (or the booked end / due date, or today while it's still out).
    const from = out || r.hire_start || null;
    const to = back || (['out', 'overdue'].includes(r.state) ? [r.due_date, today].sort().pop() : (r.hire_end || r.due_date || null));
    const days_out = out ? Math.max(0, dayDiff(out, back || today)) : null;
    const days_overdue = r.state === 'overdue' ? Math.max(0, dayDiff(r.due_date, today)) : 0;
    const extra = money(num(r.duration_adjustment_total) + num(r.tax_adjustment_total));
    return {
      ...r, out_day: out, back_day: back, from, to, days_out, days_overdue,
      quantity: num(r.quantity), quantity_out: r.state === 'back' ? 0 : ['out', 'overdue'].includes(r.state) ? num(r.quantity) - num(r.quantity_returned) : 0,
      quoted_total: money(r.quoted_total), damage_fee: money(r.damage_fee), time_adjustment: extra,
      balance: money(r.balance), balance_due: r.state === 'back' && !r.settlement_transaction_id && !r.charges_to_project && num(r.balance) > 0.005 ? money(r.balance) : 0,
    };
  });
  if (status === 'current') items = items.filter(r => ['held', 'ready', 'out', 'overdue'].includes(r.state));
  else if (STATES.includes(status)) items = items.filter(r => r.state === status);
  else items = items.filter(r => r.state !== 'cancelled' || status === 'all');
  if (start) items = items.filter(r => !r.to || r.to >= start);
  if (end) items = items.filter(r => !r.from || r.from <= end);

  const count = s => items.filter(r => r.state === s).length;
  const summary = {
    projects: new Set(items.map(r => r.project_id)).size,
    agreements: new Set(items.map(r => r.agreement_id)).size,
    items: items.length,
    held: count('held'), ready: count('ready'), out: count('out'), overdue: count('overdue'), back: count('back'), cancelled: count('cancelled'),
    units_out: items.reduce((t, r) => t + r.quantity_out, 0),
    quoted_total: money(items.reduce((t, r) => t + r.quoted_total, 0)),
    // Charges raised at check-in are per agreement; count each once.
    damage: money([...new Map(items.map(r => [r.agreement_id, r.damage_fee_total])).values()].reduce((t, v) => t + num(v), 0)),
    time_adjustments: money([...new Map(items.map(r => [r.agreement_id, r.time_adjustment])).values()].reduce((t, v) => t + num(v), 0)),
    balance_due: money([...new Map(items.map(r => [r.agreement_id, r.balance_due])).values()].reduce((t, v) => t + num(v), 0)),
  };
  const byProject = new Map();
  for (const r of items) {
    const p = byProject.get(r.project_id) || { project_id: r.project_id, project_number: r.project_number, customer_name: r.customer_name, invoice_number: r.invoice_number, items: 0, held: 0, ready: 0, out: 0, overdue: 0, back: 0, cancelled: 0, quoted_total: 0 };
    p.items++; p[r.state]++; p.quoted_total = money(p.quoted_total + r.quoted_total);
    byProject.set(r.project_id, p);
  }
  return { today, summary, by_project: [...byProject.values()], items };
}

module.exports = { spRentalStateSql, projectRentalCountsSql, projectRentalFilterSql, specialProjectRentals, SP_RENTAL_STATES: STATES };
