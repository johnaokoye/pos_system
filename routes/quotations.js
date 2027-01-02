const express = require('express');
const { homeBranchError, rentalSalesBranch, warehouseSaleError } = require('../lib/branchStock');
const router = express.Router();
const { db } = require('../database');
const { requirePermission, requireAnyPermission, can } = require('../lib/permissions');
const { nextNumber } = require('../lib/nextNumber');
const { isSerialNumberProduct, serialNumberLabel, serialNumberOf, serialClashError } = require('../lib/serialNumber');
const { createTransfer } = require('../lib/transfers');
const { getOutstandingQty, getOutOfServiceQty } = require('../lib/rentalAvailability');
const { resolveUnit, lineName, parseQty } = require('../lib/units');
const { feeFor, getBranchStock, buildRentalLines, revalidateQuoteLines, insertPendingAgreement, assertRentalCustomerEligible, assertNoUnpaidRentalReturns, rentalQuoteSummary, attachRentalRates, attachRateBasis, rentalWindow, rateLineOf } = require('../lib/rentals');
const { ratePlanError } = require('../lib/rentalPricing');
const { allocateTicketDiscount } = require('../lib/ticketDiscount');
const { RENT_PERIOD_UNITS, quoteLineForSale } = require('../lib/quoteLines');
const { attachProjectDeposit } = require('../lib/projectDeposits');
const docCurrency = require('../lib/docCurrency');
const { shipToFor } = require('../lib/shipTo');
const { resolveValidity } = require('../lib/quoteValidity');
const { storeToday, storeOffsetModifier, storeTodaySql } = require('../lib/storeTime');
const { projectRentalCountsSql, projectRentalFilterSql } = require('../lib/spRentals');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { cloudUpload, cloudDestroy } = require('../lib/cloudinary');
const { resolveApprovalSignature } = require('../lib/signatures');
const { isCreditType } = require('../lib/creditBlock');

// Special Projects (quote_type='special_project') are gated by their own
// `special_projects`/`special_projects_approve` permissions, deliberately
// independent of `quotations` — "only a few people" per the business
// requirement, not implied by ordinary Quotations access. Either permission
// gets a request into this router; individual routes below enforce the
// specific one they need (creating/editing needs special_projects,
// approving needs special_projects_approve, viewing needs either).
router.use(requireAnyPermission('quotations', 'special_projects'));

// Whether the quote's customer is a blocked credit account, and who (if
// anyone) released this quote for charge to account anyway (POST /:id/credit-release).
const CREDIT_COLS = `CASE WHEN LOWER(TRIM(COALESCE(c.customer_type, ''))) = 'credit' AND COALESCE(c.account_blocked, 0) = 1 THEN 1 ELSE 0 END AS customer_credit_blocked,
  (SELECT cre.first_name || ' ' || cre.last_name FROM employees cre WHERE cre.id = q.credit_released_by) AS credit_released_by_name`;

// A rental quote's deposit depends on whether the customer is a credit
// customer (see lib/rentals.js's depositWaiver).
async function customerTypeOf(customerId) {
  if (!customerId) return null;
  const { rows: [c] } = await db.execute({ sql: 'SELECT customer_type FROM customers WHERE id = ?', args: [customerId] });
  return c ? c.customer_type : null;
}

// A "Special Order" is a retail quote or Special Project with at least one
// Q item — something not in the catalog that Purchasing has to order (see
// flagItemsForPurchasing below for the same rule: on a retail quote every
// custom line is one, on a Special Project only lines added as Q items are;
// rental quotes never are).
const IS_SPECIAL_ORDER_SQL = `EXISTS (SELECT 1 FROM quotation_items sqi WHERE sqi.quote_id = q.id AND (
    (q.quote_type = 'special_project' AND sqi.is_q_item = 1)
    OR (COALESCE(q.quote_type, 'retail') = 'retail' AND sqi.is_temp_item = 1)))`;

const canSeeSpecialProjects = req => can(req.employee && req.employee.permissions, 'special_projects') || can(req.employee && req.employee.permissions, 'special_projects_approve');

router.get('/', async (req, res) => {
  try {
    const { status, customer_id, quote_number, quote_type, types, customer, start, end, special_order, q: search, employee_id, assigned_employee_id, reassigned, branch_id, converted, rentals, limit = 100 } = req.query;
    let sql = `SELECT q.*, ${projectRentalCountsSql('q')}, c.first_name || ' ' || c.last_name as customer_name, c.customer_number, c.customer_type, e.first_name || ' ' || e.last_name as employee_name, oe.first_name || ' ' || oe.last_name as original_employee_name, ae.first_name || ' ' || ae.last_name as approved_by_name, re.first_name || ' ' || re.last_name as rejected_by_name, ve.first_name || ' ' || ve.last_name as validity_override_by_name, b.name as branch_name, t.transaction_number as converted_tx_number, ra.agreement_number as converted_agreement_number, ra.status as converted_agreement_status, ${IS_SPECIAL_ORDER_SQL} as is_special_order, ${CREDIT_COLS} FROM quotations q LEFT JOIN customers c ON q.customer_id = c.id LEFT JOIN employees e ON q.employee_id = e.id LEFT JOIN employees oe ON q.original_employee_id = oe.id LEFT JOIN employees ae ON q.approved_by = ae.id LEFT JOIN employees re ON q.rejected_by = re.id LEFT JOIN employees ve ON q.validity_override_by = ve.id LEFT JOIN branches b ON q.branch_id = b.id LEFT JOIN transactions t ON q.converted_to_tx = t.id LEFT JOIN rental_agreements ra ON q.converted_to_agreement_id = ra.id WHERE 1=1`;
    const params = [];
    if (status) { sql += ' AND q.status = ?'; params.push(status); }
    if (quote_type) { sql += ' AND q.quote_type = ?'; params.push(quote_type); }
    // types: several kinds at once (Quotations screen: retail,rental) — so
    // Special Projects don't use up the list's limit. NULL = retail.
    if (types) {
      const list = String(types).split(',').map(t => t.trim()).filter(Boolean);
      if (list.length) { sql += ` AND COALESCE(q.quote_type, 'retail') IN (${list.map(() => '?').join(',')})`; params.push(...list); }
    }
    // customer: name, business name, account # or phone (Quotations screen).
    if (customer && String(customer).trim()) {
      const like = `%${String(customer).trim()}%`;
      sql += " AND ((c.first_name || ' ' || c.last_name) LIKE ? OR c.business_name LIKE ? OR c.customer_number LIKE ? OR c.phone LIKE ?)";
      params.push(like, like, like, like);
    }
    // assigned_employee_id: the quote's current salesperson only (My Quotes).
    if (assigned_employee_id) { sql += ' AND q.employee_id = ?'; params.push(Number(assigned_employee_id)); }
    if (reassigned === '1') sql += ' AND q.original_employee_id IS NOT NULL AND q.original_employee_id != COALESCE(q.employee_id, 0)';
    if (customer_id) { sql += ' AND q.customer_id = ?'; params.push(customer_id); }
    if (quote_number) { sql += ' AND q.quote_number LIKE ?'; params.push(`%${quote_number}%`); }
    if (start) { sql += ' AND date(q.created_at, ?) >= ?'; params.push(storeOffsetModifier(), start); }
    if (end) { sql += ' AND date(q.created_at, ?) <= ?'; params.push(storeOffsetModifier(), end); }
    if (special_order === '1') { sql += ` AND ${IS_SPECIAL_ORDER_SQL}`; }
    // Free-text search (Special Projects list): quote #, customer (name,
    // business name, account #, phone), customer P.O. #, notes, the invoice it
    // became, who prepared it, and any line's item name or SKU.
    if (search && String(search).trim()) {
      const like = `%${String(search).trim()}%`;
      sql += ` AND (q.quote_number LIKE ? OR q.po_number LIKE ? OR q.notes LIKE ? OR t.transaction_number LIKE ?
        OR (c.first_name || ' ' || c.last_name) LIKE ? OR c.business_name LIKE ? OR c.customer_number LIKE ? OR c.phone LIKE ?
        OR (e.first_name || ' ' || e.last_name) LIKE ?
        OR EXISTS (SELECT 1 FROM quotation_items sqi2 WHERE sqi2.quote_id = q.id AND (sqi2.product_name LIKE ? OR sqi2.sku LIKE ?)))`;
      params.push(like, like, like, like, like, like, like, like, like, like, like);
    }
    // Prepared by: the quote's employee, or the salesperson it was first raised by.
    if (employee_id) { sql += ' AND (q.employee_id = ? OR q.original_employee_id = ?)'; params.push(Number(employee_id), Number(employee_id)); }
    if (branch_id) { sql += ' AND q.branch_id = ?'; params.push(Number(branch_id)); }
    if (converted === '1') { sql += ' AND q.converted_to_tx IS NOT NULL'; }
    else if (converted === '0') { sql += ' AND q.converted_to_tx IS NULL'; }
    // Special Projects by their rental items: any | to_go_out | out | overdue | all_back.
    const rentalFilter = projectRentalFilterSql(rentals, 'q');
    if (rentalFilter) sql += ` AND ${rentalFilter}`;
    // Special Projects stay invisible to anyone without special_projects/
    // special_projects_approve, even in the unfiltered list — "only a few
    // people" means they don't show up at all, not just that they can't be
    // opened. req.apiKey callers (e-commerce integrations) never have an
    // employee/permissions object, so canSeeSpecialProjects is always false
    // for them too — correct, they shouldn't see internal special projects.
    if (!canSeeSpecialProjects(req)) { sql += " AND COALESCE(q.quote_type, 'retail') != 'special_project'"; }
    sql += ' ORDER BY q.created_at DESC LIMIT ?';
    params.push(Math.min(1000, Math.max(1, parseInt(limit) || 100)));
    const { rows } = await db.execute({ sql, args: params });
    for (const r of rows) if (r.quote_type === 'rental') r.total = rentalQuoteSummary(r).total;
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Inserts a retail/Special Project quote's processed lines (processQuoteItems
// output). Rental lines' accessory children point at their parent row via
// parent_item_id, which needs the real ids — set in a second pass.
async function insertQuoteLines(tx, quoteId, processedItems) {
  for (const item of processedItems) {
    const { product_id, product_name, sku, is_temp_item, is_q_item, purchase_request_id, sources, qty, unit_price, unit_cost, lineTotal, lineTax, lineDisc, serial_number } = item;
    const itemResult = await tx.execute({ sql: 'INSERT INTO quotation_items (quote_id,product_id,product_name,sku,quantity,unit_price,unit_cost,discount_amount,tax_amount,total,is_temp_item,is_q_item,purchase_request_id,serial_number,is_rental_line,rental_start,rental_end,is_mandatory,rate_plan,sell_unit,units_per,uom_id,is_comment,is_delivery,rent_period,rent_period_unit,discount_percent,discount_applied,rental_branch_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', args: [quoteId, product_id, product_name, sku, qty, unit_price, unit_cost, lineDisc, lineTax, lineTotal, is_temp_item, is_q_item, purchase_request_id, serial_number || null, item.is_rental_line ? 1 : 0, item.rental_start || null, item.rental_end || null, item.is_mandatory ? 1 : 0, item.rate_plan || null, item.sell_unit || null, item.units_per || 1, item.uom_id ?? null, item.is_comment ? 1 : 0, item.is_delivery ? 1 : 0, item.rent_period ?? null, item.rent_period_unit || null, item.discount_percent ?? null, item.discount_applied ? 1 : 0, item.rental_branch_id || null] });
    item.id = Number(itemResult.lastInsertRowid);
    if (sources) {
      for (const src of sources) {
        await tx.execute({ sql: 'INSERT INTO quotation_item_sources (quotation_item_id, branch_id, quantity) VALUES (?,?,?)', args: [item.id, src.branch_id, src.quantity] });
      }
    }
  }
  for (const item of processedItems) {
    if (item.parentIndex != null) await tx.execute({ sql: 'UPDATE quotation_items SET parent_item_id = ? WHERE id = ?', args: [processedItems[item.parentIndex].id, item.id] });
  }
}

const QUOTE_ITEMS_SELECT = `SELECT qi.*, pr.pr_number as purchase_request_number, pr.status as purchase_request_status, rb.name as rental_branch_name
  FROM quotation_items qi LEFT JOIN purchase_requests pr ON qi.purchase_request_id = pr.id LEFT JOIN branches rb ON rb.id = qi.rental_branch_id WHERE qi.quote_id = ?`;

// Attaches each item's branch-sourcing breakdown (`item.sources`) — how much of
// the requested quantity comes from the quote's own branch (no row for that
// portion), a different branch (with the transfer that's moving it, once
// accept-time processing has run), or has no stock anywhere and is on order
// via the quote's Purchase Request. Only items with an actual split have rows.
async function attachQuoteItemSources(items) {
  if (!items.length) return items;
  const ids = items.map(i => i.id);
  const placeholders = ids.map(() => '?').join(',');
  const { rows: sources } = await db.execute({
    sql: `SELECT qis.*, b.name as branch_name, bt.transfer_number, bt.status as transfer_status,
            pr.id as purchase_request_id, pr.pr_number as purchase_request_number
          FROM quotation_item_sources qis
          LEFT JOIN branches b ON qis.branch_id = b.id
          LEFT JOIN branch_transfers bt ON qis.transfer_id = bt.id
          LEFT JOIN purchase_request_items pri ON qis.purchase_request_item_id = pri.id
          LEFT JOIN purchase_requests pr ON pri.pr_id = pr.id
          WHERE qis.quotation_item_id IN (${placeholders})`,
    args: ids,
  });
  const byItem = {};
  for (const s of sources) { (byItem[s.quotation_item_id] = byItem[s.quotation_item_id] || []).push(s); }
  for (const item of items) { item.sources = byItem[item.id] || []; }
  return items;
}

// Every active rental item's availability for the Special Project rental item
// search, so whoever is quoting sees it before picking (an item can still be
// quoted when none are free). Per item, at branch_id (else every branch):
// on_hand (branch_inventory, or products.stock_qty with no branch), out (on
// rental: active / awaiting_issue), held (pending: a cashier's held checkout
// or an approved Special Project), out_of_service, available — the same sum
// as rental-line-estimate and the checkout guard — and bookings: each
// agreement with units still out, with when it's due back (`due`, a calendar
// date) and, for a project hold, the project's rental dates.
router.get('/rental-availability', requirePermission('special_projects'), async (req, res) => {
  try {
    const branchId = req.query.branch_id ? Number(req.query.branch_id) : null;
    // Read for every branch, then split: the project's branch gives the
    // figures, the others give `elsewhere` — what's free at each other branch
    // (stock − on rental − held − out of service there), so an item with none
    // here says where there is some.
    const [{ rows: products }, { rows: stock }, { rows: oos }, { rows: bookings }] = await Promise.all([
      db.execute({ sql: 'SELECT id, stock_qty FROM products WHERE is_rental = 1 AND active = 1', args: [] }),
      db.execute({ sql: `SELECT bi.product_id, bi.branch_id, b.name AS branch_name, bi.stock_qty FROM branch_inventory bi JOIN branches b ON b.id = bi.branch_id
                         JOIN products p ON p.id = bi.product_id AND p.is_rental = 1 AND p.active = 1 WHERE COALESCE(b.active, 1) = 1`, args: [] }),
      db.execute({
        sql: `SELECT product_id, branch_id, COALESCE(SUM(quantity), 0) AS qty FROM rental_out_of_service
              WHERE returned_to_service_at IS NULL GROUP BY product_id, branch_id`,
        args: [],
      }),
      db.execute({
        sql: `SELECT rai.product_id, ra.id AS agreement_id, ra.agreement_number, ra.status, ra.branch_id, b.name AS branch_name,
                ra.checkout_date, ra.due_date, q.quote_number,
                (SELECT MIN(qi.rental_start) FROM quotation_items qi WHERE qi.rental_agreement_id = ra.id) AS hold_start,
                (SELECT MAX(qi.rental_end) FROM quotation_items qi WHERE qi.rental_agreement_id = ra.id) AS hold_end,
                SUM(rai.quantity - rai.quantity_returned) AS qty
              FROM rental_agreement_items rai
              JOIN rental_agreements ra ON ra.id = rai.agreement_id
              LEFT JOIN branches b ON b.id = ra.branch_id
              LEFT JOIN quotations q ON q.id = ra.quotation_id
              WHERE ra.status IN ('active', 'pending', 'awaiting_issue')
              GROUP BY rai.product_id, ra.id
              HAVING SUM(rai.quantity - rai.quantity_returned) > 0
              ORDER BY ra.due_date, ra.id`,
        args: [],
      }),
    ]);
    const key = (productId, b) => `${productId}:${b ?? ''}`;
    const stockAt = new Map(), branchesOf = new Map();
    for (const r of stock) {
      stockAt.set(key(r.product_id, r.branch_id), Number(r.stock_qty) || 0);
      const list = branchesOf.get(r.product_id) || [];
      list.push({ branch_id: r.branch_id, branch_name: r.branch_name });
      branchesOf.set(r.product_id, list);
    }
    const oosAt = new Map(), oosAll = new Map();
    for (const r of oos) {
      const n = Number(r.qty) || 0;
      oosAt.set(key(r.product_id, r.branch_id), (oosAt.get(key(r.product_id, r.branch_id)) || 0) + n);
      oosAll.set(r.product_id, (oosAll.get(r.product_id) || 0) + n);
    }
    const bookingsBy = new Map();
    for (const b of bookings) {
      const list = bookingsBy.get(b.product_id) || [];
      const held = b.status === 'pending';
      list.push({
        agreement_number: b.agreement_number, status: b.status, qty: Number(b.qty), branch_id: b.branch_id, branch_name: b.branch_name,
        kind: held ? 'held' : 'out', quote_number: b.quote_number || null,
        from: held ? (b.hold_start || null) : (b.checkout_date || null),
        due: held ? (b.hold_end || b.due_date) : b.due_date,
      });
      bookingsBy.set(b.product_id, list);
    }
    const sumQty = (list, kind) => list.filter(b => b.kind === kind).reduce((t, b) => t + b.qty, 0);
    const items = products.map(p => {
      const all = bookingsBy.get(p.id) || [];
      const list = branchId ? all.filter(b => b.branch_id === branchId) : all;
      const on_hand = branchId ? (stockAt.get(key(p.id, branchId)) || 0) : (Number(p.stock_qty) || 0);
      const out = sumQty(list, 'out'), held = sumQty(list, 'held');
      const out_of_service = branchId ? (oosAt.get(key(p.id, branchId)) || 0) : (oosAll.get(p.id) || 0);
      const nextOut = list.filter(b => b.kind === 'out').map(b => b.due).filter(Boolean).sort()[0] || null;
      const elsewhere = !branchId ? [] : (branchesOf.get(p.id) || []).filter(b => b.branch_id !== branchId).map(b => {
        const there = all.filter(x => x.branch_id === b.branch_id);
        const available = Math.max(0, (stockAt.get(key(p.id, b.branch_id)) || 0) - sumQty(there, 'out') - sumQty(there, 'held') - (oosAt.get(key(p.id, b.branch_id)) || 0));
        return { branch_id: b.branch_id, branch_name: b.branch_name, available };
      }).filter(b => b.available > 0).sort((x, y) => y.available - x.available || x.branch_name.localeCompare(y.branch_name));
      return {
        product_id: p.id, on_hand, out, held, out_of_service,
        available: Math.max(0, on_hand - out - held - out_of_service),
        next_due: nextOut, bookings: list.map(({ branch_id, ...b }) => b), elsewhere,
      };
    });
    // Where a rental line can come from: active stores and the rental yard.
    const { rows: branches } = await db.execute({ sql: 'SELECT id, name, COALESCE(is_rental_yard, 0) AS is_rental_yard FROM branches WHERE COALESCE(active, 1) = 1 AND COALESCE(is_warehouse, 0) = 0 ORDER BY name', args: [] });
    res.json({ branch_id: branchId, today: storeToday(), items, branches });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Live price/availability for a Special Project rental line while it's being
// entered: the catalog rate over the period, and how many are free to hold
// at the branch right now.
router.post('/rental-line-estimate', requirePermission('special_projects'), async (req, res) => {
  try {
    const { product_id, quantity, rental_start, rental_end, branch_id } = req.body;
    const rate_plan = req.body.rate_plan || null;
    const { rows: [product] } = await db.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [product_id] });
    if (!product || !product.is_rental) return res.status(400).json({ error: 'Not a rental item' });
    const qty = parseInt(quantity) || 1;
    let period;
    try { period = rentalLinePeriod(rental_start, rental_end); } catch(e) { return res.status(400).json({ error: e.message }); }
    const planError = ratePlanError(rate_plan, period.start, period.end, [rateLineOf({ product })]);
    if (planError) return res.status(400).json({ error: planError });
    const fee = feeFor({ ...product, rate_plan }, qty, period.start, period.end);
    let available = null;
    if (branch_id) {
      const branchStock = await getBranchStock(db, product.id, branch_id, product.stock_qty);
      available = Math.max(0, branchStock - await getOutstandingQty(db, product.id, branch_id) - await getOutOfServiceQty(db, product.id, branch_id));
    }
    res.json({ days: period.days, fee, unit_price: parseFloat((fee / qty).toFixed(2)), available, tax_rate: product.tax_rate || 0, cost: product.cost ?? null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/:id', async (req, res) => {
  try {
    const { rows: [quote] } = await db.execute({ sql: `SELECT q.*, c.first_name || ' ' || c.last_name as customer_name, c.customer_number, c.customer_type, c.email as customer_email, c.phone as customer_phone, c.address as customer_address, c.city as customer_city, c.state as customer_state, c.zip as customer_zip, e.first_name || ' ' || e.last_name as employee_name, oe.first_name || ' ' || oe.last_name as original_employee_name, ae.first_name || ' ' || ae.last_name as approved_by_name, re.first_name || ' ' || re.last_name as rejected_by_name, ve.first_name || ' ' || ve.last_name as validity_override_by_name, b.name as branch_name, t.transaction_number as converted_tx_number, ra.agreement_number as converted_agreement_number, ra.status as converted_agreement_status, ${IS_SPECIAL_ORDER_SQL} as is_special_order, ${CREDIT_COLS} FROM quotations q LEFT JOIN customers c ON q.customer_id = c.id LEFT JOIN employees e ON q.employee_id = e.id LEFT JOIN employees oe ON q.original_employee_id = oe.id LEFT JOIN employees ae ON q.approved_by = ae.id LEFT JOIN employees re ON q.rejected_by = re.id LEFT JOIN employees ve ON q.validity_override_by = ve.id LEFT JOIN branches b ON q.branch_id = b.id LEFT JOIN transactions t ON q.converted_to_tx = t.id LEFT JOIN rental_agreements ra ON q.converted_to_agreement_id = ra.id WHERE q.id = ?`, args: [req.params.id] });
    if (!quote) return res.status(404).json({ error: 'Not found' });
    if (quote.quote_type === 'special_project' && !canSeeSpecialProjects(req)) return res.status(403).json({ error: 'Missing permission: special_projects' });
    const { rows: items } = await db.execute({ sql: QUOTE_ITEMS_SELECT, args: [req.params.id] });
    quote.items = await attachQuoteItemSources(items);
    for (const i of quote.items) i.sale_line = quoteLineForSale(i, quote);
    await attachSpecialProjectRentals(quote.items);
    await attachProjectDeposit(db, quote);
    if (quote.quote_type === 'rental') {
      await attachRentalRates(db, quote.items);
      for (const i of quote.items) i.rate_plan = quote.rate_plan;
      attachRateBasis(quote.items, rentalWindow(quote.created_at, quote.due_date));
      quote.rental_summary = rentalQuoteSummary(quote);
      quote.total = quote.rental_summary.total;
    }
    res.json(quote);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// A Special Project rental line's period: whole days from the start date to
// the end date (the rental's due date). Throws a user-facing error.
function rentalLinePeriod(startDate, endDate) {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if (!iso.test(String(startDate || '')) || !iso.test(String(endDate || ''))) throw new Error('Each rental item needs a start and end date');
  const start = new Date(`${startDate}T00:00:00.000Z`);
  const end = new Date(`${endDate}T00:00:00.000Z`);
  if (!(end > start)) throw new Error('A rental item\'s end date must be after its start date');
  return { start, end, days: Math.round((end - start) / 86400000) };
}

const fmtRentalDate = d => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const rentalLineLabel = (name, { start, end, days }) => `${name} — Rental ${fmtRentalDate(start)} to ${fmtRentalDate(end)} (${days} day${days === 1 ? '' : 's'})`;

// A rental line's location (rental_branch_id): an active branch that isn't a
// warehouse — a store or the rental yard. Blank = the project's own branch.
async function rentalLineBranch(id) {
  if (id == null || id === '') return null;
  const { rows: [b] } = await db.execute({ sql: 'SELECT id, name, active, is_warehouse FROM branches WHERE id = ?', args: [id] });
  if (!b || !Number(b.active ?? 1)) throw new Error('The rental item\'s location is not an active branch');
  if (Number(b.is_warehouse)) throw new Error(`Rental items aren't taken from a warehouse (${b.name}) — choose a store or the rental yard`);
  return b.id;
}

// Special Project rental line ({is_rental_line, product_id, quantity,
// rental_start, rental_end, unit_price?}) -> the line plus a $0 child line for
// each mandatory accessory (they're held and issued with it, like on a
// normal rental). unit_price is the per-unit charge for the whole period —
// defaults to the catalog rate over the period (feeFor), but is editable
// like any Special Project price.
async function processRentalLine(item, product, parentIndex, fx = null) {
  if (!product.is_rental) throw new Error(`"${product.name}" is not a rental item`);
  const rental_branch_id = await rentalLineBranch(item.rental_branch_id);
  const period = rentalLinePeriod(item.rental_start, item.rental_end);
  const qty = parseInt(item.quantity) || 1;
  const rate_plan = item.rate_plan || null;
  const planError = ratePlanError(rate_plan, period.start, period.end, [rateLineOf({ product })]);
  if (planError) throw new Error(`${product.name}: ${planError}`);
  const estimate = feeFor({ ...product, rate_plan }, qty, period.start, period.end);
  const unit_price = docCurrency.unitPrice(item.unit_price != null && item.unit_price !== '' ? parseFloat(item.unit_price) : parseFloat((estimate / qty).toFixed(2)), fx);
  const lineTotal = docCurrency.amount(unit_price * qty, fx);
  const lines = [{
    product_id: product.id, product_name: rentalLineLabel(product.name, period), serial_number: null, sku: product.sku,
    is_temp_item: 0, is_q_item: 0, purchase_request_id: null, sources: null,
    qty, unit_price, unit_cost: item.unit_cost != null && item.unit_cost !== '' ? parseFloat(item.unit_cost) : null,
    lineTotal, lineTax: docCurrency.amount(lineTotal * (product.tax_rate || 0) / 100, fx), taxRate: product.tax_rate || 0, lineDisc: parseFloat(item.discount || 0),
    is_rental_line: 1, rental_start: item.rental_start, rental_end: item.rental_end, is_mandatory: 0, parentIndex: null, rate_plan, rental_branch_id,
  }];
  const { rows: accessories } = await db.execute({ sql: 'SELECT pa.*, p.name, p.sku, p.is_rental FROM product_accessories pa JOIN products p ON p.id = pa.accessory_product_id WHERE pa.product_id = ? AND pa.is_mandatory = 1', args: [product.id] });
  for (const acc of accessories) {
    if (!acc.is_rental) continue;
    lines.push({
      product_id: acc.accessory_product_id, product_name: `${acc.name} (included with ${product.name})`, serial_number: null, sku: acc.sku,
      is_temp_item: 0, is_q_item: 0, purchase_request_id: null, sources: null,
      qty, unit_price: 0, unit_cost: null, lineTotal: 0, lineTax: 0, taxRate: 0, lineDisc: 0,
      is_rental_line: 1, rental_start: item.rental_start, rental_end: item.rental_end, is_mandatory: 1, parentIndex, rate_plan, rental_branch_id,
    });
  }
  return lines;
}

// Check-out/check-in details for a Special Project's rental lines, from each
// line's rental agreement — shown on the project's view (item.rental).
async function attachSpecialProjectRentals(items) {
  const ids = [...new Set(items.filter(i => i.rental_agreement_id && !i.parent_item_id).map(i => i.rental_agreement_id))];
  for (const id of ids) {
    const { rows: [ag] } = await db.execute({ sql: `SELECT ra.id, ra.agreement_number, ra.status, ra.due_date, ra.checkout_datetime, ra.returned_at, ra.is_paused,
        ra.damage_fee_total, ra.duration_adjustment_total, ra.tax_adjustment_total, ra.deposit_total, ra.settlement_transaction_id, ra.charges_to_project,
        (ra.damage_fee_total + ra.duration_adjustment_total - ra.deposit_total + ra.tax_adjustment_total + ra.service_adjustment_total) as balance_due,
        ise.first_name || ' ' || ise.last_name as issued_by_name, rse.first_name || ' ' || rse.last_name as returned_by_name,
        st.transaction_number as settlement_transaction_number,
        CASE WHEN ra.status = 'awaiting_issue' AND ra.delivery_driver_confirmed_at IS NOT NULL THEN 'out_for_delivery'
             WHEN ra.status = 'active' AND ra.is_paused = 1 THEN 'paused'
             WHEN ra.status = 'active' AND ra.due_date < ${storeTodaySql()} THEN 'overdue'
             WHEN ra.status = 'returned' AND ra.settlement_transaction_id IS NULL AND ra.charges_to_project = 0 AND (ra.damage_fee_total + ra.duration_adjustment_total - ra.deposit_total + ra.tax_adjustment_total + ra.service_adjustment_total) > 0 THEN 'returned_unpaid'
             ELSE ra.status END as display_status
      FROM rental_agreements ra
      LEFT JOIN employees ise ON ra.issue_security_employee_id = ise.id
      LEFT JOIN employees rse ON ra.return_security_employee_id = rse.id
      LEFT JOIN transactions st ON ra.settlement_transaction_id = st.id
      WHERE ra.id = ?`, args: [id] });
    if (!ag) continue;
    const { rows: agItems } = await db.execute({ sql: 'SELECT product_name, quantity, quantity_returned, condition_out, condition_in, damage_fee, damage_notes, rental_fee, final_rental_fee, is_mandatory FROM rental_agreement_items WHERE agreement_id = ? ORDER BY id', args: [id] });
    ag.items = agItems;
    for (const item of items) if (item.rental_agreement_id === id && !item.parent_item_id) item.rental = ag;
  }
}

// Items either reference a real product (`product_id`) or are temporary,
// off-catalog lines (`description` + `unit_price`, no `product_id`) used to
// quote something not yet in inventory ("Q" items). Shared by create and edit.
// Temp items are taxed at the store's default rate (no product to read a
// rate from). `purchase_request_id` is carried through unchanged when an
// existing Q item is re-saved, so editing a quote doesn't spawn duplicate PRs.
//
// A real-product item may also carry `sources`: [{branch_id, quantity}], used
// when the quote's branch can't cover the full quantity and the user split
// sourcing across other branches (branch_id null = "no branch has enough,
// purchase it"). Only set when a split was actually needed — omitted entirely
// for the common case where the quote's own branch has enough stock.
// The quote's Discount comes off before tax, the same way the POS does it at
// checkout (lib/ticketDiscount.js): spread over the lines by amount, and
// each line re-taxed on what's left. Updates the lines' lineTax in place.
function applyQuoteDiscount(processedItems, discount, fx = null) {
  const split = allocateTicketDiscount(processedItems.map(l => l.lineTotal), docCurrency.discountAmount(discount, fx));
  let tax_amount = 0;
  processedItems.forEach((l, i) => {
    l.lineTax = docCurrency.amount((l.lineTotal - split.shares[i]) * (l.taxRate || 0) / 100, fx);
    tax_amount += l.lineTax;
  });
  return { discount: split.discount, tax_amount: parseFloat(tax_amount.toFixed(2)) };
}

// `fx` = the quote's currency and locked rate (lib/docCurrency.js), null = base.
async function processQuoteItems(items, { allowRental = false, fx = null } = {}) {
  const { rows: [taxSetting] } = await db.execute({ sql: "SELECT value FROM settings WHERE key='tax_rate'", args: [] });
  const defaultTaxRate = parseFloat(taxSetting?.value) || 0;

  let subtotal = 0, tax_amount = 0;
  const processedItems = [];
  for (const item of items) {
    if (item.is_rental_line) {
      if (!allowRental) throw new Error('Rental items can only be added to a Special Project');
      const { rows: [p] } = await db.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [item.product_id] });
      if (!p) throw new Error(`Product ${item.product_id} not found`);
      const lines = await processRentalLine(item, p, processedItems.length, fx);
      for (const line of lines) { subtotal += line.lineTotal; tax_amount += line.lineTax; processedItems.push(line); }
      continue;
    }
    // "C" (comment) line — free text printed on the quote and carried onto
    // the sale; no price or tax, not a Q item, never goes to Purchasing.
    if (!item.product_id && item.is_comment) {
      const text = String(item.description || item.product_name || '').trim();
      if (!text) continue;
      processedItems.push({
        product_id: null, product_name: text, sell_unit: null, units_per: 1, uom_id: null, serial_number: null, sku: null,
        is_temp_item: 0, is_q_item: 0, is_comment: 1, purchase_request_id: null, sources: null,
        qty: 1, unit_price: 0, unit_cost: null, lineTotal: 0, lineTax: 0, taxRate: 0, lineDisc: 0,
      });
      continue;
    }
    // Delivery line — description + pre-tax price, taxed at the store's
    // default rate. Not a temp/Q item, so it never goes to Purchasing.
    if (!item.product_id && item.is_delivery) {
      const text = String(item.description || item.product_name || '').trim() || 'Delivery';
      const unit_price = parseFloat(item.unit_price);
      if (!(unit_price >= 0)) throw new Error(`Enter a price for the delivery line "${text}"`);
      const lineTotal = docCurrency.amount(unit_price, fx);
      const lineTax = docCurrency.amount(lineTotal * defaultTaxRate / 100, fx);
      subtotal += lineTotal;
      tax_amount += lineTax;
      processedItems.push({
        product_id: null, product_name: text, sell_unit: null, units_per: 1, uom_id: null, serial_number: null, sku: null,
        is_temp_item: 0, is_q_item: 0, is_delivery: 1, purchase_request_id: null, sources: null,
        qty: 1, unit_price: lineTotal, unit_cost: null, lineTotal, lineTax, taxRate: defaultTaxRate, lineDisc: 0,
      });
      continue;
    }
    let product = null;
    if (item.product_id) {
      const { rows: [p] } = await db.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [item.product_id] });
      if (!p) throw new Error(`Product ${item.product_id} not found`);
      product = p;
    } else if (!item.description || !String(item.description).trim()) {
      throw new Error('Item must have a product_id or a description');
    }
    // Blank serial on an SN line → drop the line (serials are optional).
    const isSN = isSerialNumberProduct(product);
    const serial_number = isSN ? serialNumberOf(item) : null;
    if (isSN && !serial_number) continue;
    if (serial_number) { const clash = await serialClashError(db, serial_number); if (clash) throw new Error(clash); }
    // Unit of measure (lib/units.js): the unit's price by default, cost of
    // that many stock units, and part quantities for a decimal unit.
    const unit = product && !serial_number ? await resolveUnit(db, product, item.uom_id ?? item.sell_unit) : { uom_id: null, sell_unit: null, units_per: 1, allow_decimal: 0 };
    const qty = serial_number ? 1 : product ? parseQty(item.quantity || 1, unit.allow_decimal) : (parseInt(item.quantity) || 1);
    if (Number.isNaN(qty)) throw new Error(`${product.name} is quoted in whole ${unit.sell_unit || 'unit'}s — the quantity can't be ${item.quantity}`);
    const unit_price = docCurrency.unitPrice(parseFloat(item.unit_price ?? (product ? unit.price : 0)), fx);
    const spCustom = allowRental && !product && !item.is_q_item ? specialProjectCustomFields(item, unit_price, fx) : null;
    const lineTotal = spCustom ? spCustom.lineTotal : docCurrency.amount(unit_price * qty, fx);
    const taxRate = product ? product.tax_rate : defaultTaxRate;
    const lineTax = docCurrency.amount(lineTotal * taxRate / 100, fx);
    const lineDisc = spCustom ? spCustom.lineDisc : parseFloat(item.discount || 0);
    subtotal += lineTotal;
    tax_amount += lineTax;
    // Informational cost snapshot (margin/markup visibility on Special
    // Projects lines) — explicit unit_cost wins, else defaults to the
    // catalog product's cost, else null for a custom line with no cost
    // entered. Never affects subtotal/tax/total.
    const unit_cost = item.unit_cost != null && item.unit_cost !== '' ? parseFloat(item.unit_cost) : (product ? Math.round((product.cost || 0) * unit.units_per * 10000) / 10000 : null);
    let sources = null;
    if (product && !serial_number && Array.isArray(item.sources) && item.sources.length) {
      const srcQty = q => Math.round((Number(q) || 0) * 1000) / 1000;
      const sourcesSum = srcQty(item.sources.reduce((s, src) => s + srcQty(src.quantity), 0));
      if (sourcesSum !== qty) throw new Error(`Branch sourcing for ${product.name} (${sourcesSum}) doesn't match quantity (${qty})`);
      sources = item.sources.map(src => ({ branch_id: src.branch_id || null, quantity: srcQty(src.quantity) })).filter(src => src.quantity > 0);
    }
    processedItems.push({
      product_id: product ? product.id : null,
      product_name: serial_number ? serialNumberLabel(serial_number) : product ? lineName(product.name, unit) : String(item.description).trim(),
      sell_unit: unit.sell_unit, units_per: unit.units_per, uom_id: unit.uom_id ?? null,
      serial_number,
      sku: product ? product.sku : null,
      is_temp_item: product ? 0 : 1,
      is_q_item: !product && item.is_q_item ? 1 : 0,
      purchase_request_id: product ? null : (item.purchase_request_id || null),
      sources,
      qty, unit_price, unit_cost, lineTotal, lineTax, taxRate, lineDisc,
      ...(spCustom || {}),
    });
  }
  if (!processedItems.some(l => !l.is_comment)) throw new Error('No items in quotation');
  return {
    subtotal: parseFloat(subtotal.toFixed(2)),
    tax_amount: parseFloat(tax_amount.toFixed(2)),
    processedItems,
  };
}

// A Special Project custom line's own fields (see lib/quoteLines.js). The
// discount is taken off the line, unlike the reference-only discount on other
// lines. Throws a user-facing error.
function specialProjectCustomFields(item, unit_price, fx = null) {
  const name = String(item.description).trim();
  const positive = (v, label) => {
    const n = Number(v);
    if (!(n > 0)) throw new Error(`Enter a ${label} above 0 for "${name}"`);
    return Math.round(n * 1000) / 1000;
  };
  const qty = positive(item.quantity ?? 1, 'quantity');
  const blankPeriod = item.rent_period == null || String(item.rent_period).trim() === '';
  const rent_period = blankPeriod ? null : positive(item.rent_period, 'rent period');
  const rent_period_unit = rent_period == null ? null : (RENT_PERIOD_UNITS.includes(item.rent_period_unit) ? item.rent_period_unit : 'Day(s)');
  const extended = docCurrency.amount(unit_price * qty * (rent_period ?? 1), fx);

  const entered = Number(item.discount || 0);
  if (!(entered >= 0)) throw new Error(`The discount on "${name}" can't be negative`);
  const isPercent = item.discount_type === 'percent' && entered > 0;
  if (isPercent && entered > 100) throw new Error(`The discount on "${name}" can't be more than 100%`);
  const discount = isPercent ? docCurrency.amount(extended * entered / 100, fx) : docCurrency.discountAmount(entered, fx);
  if (discount > extended) throw new Error(`The discount on "${name}" is more than its extended price`);

  return {
    qty, rent_period, rent_period_unit,
    sku: String(item.item_no ?? '').trim().slice(0, 60) || null,
    sell_unit: String(item.uom ?? '').trim().slice(0, 30) || null,
    lineDisc: discount,
    lineTotal: docCurrency.amount(extended - discount, fx),
    discount_percent: isPercent ? entered : null,
    discount_applied: discount > 0 ? 1 : 0,
  };
}

// Rental-quote counterpart to processQuoteItems above. `items` here are raw
// picks ({product_id, quantity, condition_out, accessory_ids}), validated
// and accessory-expanded by lib/rentals.js's buildRentalLines (shared with
// the direct rental-hold flow in routes/rentals.js POST /agreements) — same
// availability rules, same mandatory/optional accessory handling. No
// `sources`/branch-split concept exists for rentals: a rental quote's items
// all come from one location, same as a direct rental hold — `rental_branch_id`
// on each pick (blank = the quote's branch), stored on the lines as NULL when
// it's the quote's own branch. The quote and its sale stay with branch_id.
//
// The per-line total here is a NON-BINDING ESTIMATE only, computed via
// feeFor() over [now, due_date] — the real charge is always recomputed
// fresh at actual rental checkout finalize time (PATCH
// /rentals/agreements/:id/checkout), from live product rates over the
// actual [checkout-instant, due_date] window, exactly like a direct rental
// hold already works. Because rental billing is nonlinear (month/week/day/
// hour blocks), `unit_price` (the product's daily rate) deliberately does
// NOT satisfy `unit_price * quantity === total` here, unlike every retail
// quotation_items row — it's informational only.
async function processRentalQuoteItems(items, branch_id, due_date, rate_plan = null, fx = null) {
  if (!branch_id) throw new Error('A branch/location is required for a rental quote');
  if (!due_date) throw new Error('Due date is required for a rental quote');

  const from = new Set();
  for (const item of items) from.add(Number((await rentalLineBranch(item.rental_branch_id)) || branch_id));
  if (from.size > 1) throw new Error('A rental\'s items all come from one location — quote items at another location separately');
  const [stockBranch] = from;
  const rental_branch_id = stockBranch === Number(branch_id) ? null : stockBranch;
  const lines = await buildRentalLines(db, { branch_id: stockBranch, items });
  // Same window checkout bills (PATCH /rentals/agreements/:id/checkout):
  // due date at the same time of day the rental starts, not end of day —
  // otherwise the quote can bill an extra partial/whole day checkout won't.
  // Whole seconds, same as checkout — see PATCH /rentals/agreements/:id/checkout.
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  const due = new Date(`${due_date}T${now.toISOString().slice(11, 19)}.000Z`);
  const planError = ratePlanError(rate_plan, now, due, lines.filter(l => !l.isMandatory).map(rateLineOf));
  if (planError) throw new Error(planError);

  let subtotal = 0, tax_amount = 0;
  const processedItems = lines.map(line => {
    const p = line.product;
    const estFee = line.isMandatory ? 0 : docCurrency.amount(feeFor({ ...p, rate_plan }, line.quantity, now, due), fx);
    const lineTax = docCurrency.amount(estFee * (p.tax_rate || 0) / 100, fx);
    subtotal += estFee;
    tax_amount += lineTax;
    return {
      product_id: p.id, product_name: p.name, sku: p.sku,
      quantity: line.quantity, unit_price: p.rental_rate || 0,
      lineTotal: estFee, lineTax, is_mandatory: line.isMandatory ? 1 : 0,
      condition_out: line.condition_out, parentIndex: line.parentIndex, rental_branch_id,
    };
  });
  return {
    subtotal: parseFloat(subtotal.toFixed(2)),
    tax_amount: parseFloat(tax_amount.toFixed(2)),
    processedItems,
  };
}

// ─── Special Project rental holds ────────────────────────────────────────
// Approving a Special Project holds each rental line's item(s): one pending
// rental agreement per line (with its mandatory accessories), due back on the
// line's end date. A pending agreement already counts against availability
// (lib/rentalAvailability.js), so nobody else can rent it from then on. Its
// rental_fee is the line's approved price — the project invoice is what
// charges it, so the agreement can't be checked out on its own
// (PATCH /rentals/agreements/:id/checkout refuses it). Paying the invoice at
// the POS moves it to awaiting_issue (POST /transactions), and from there it's
// issued and returned like any rental. A cash customer's deposit is taken
// with the project invoice (project_deposit, lib/projectDeposits.js).
async function holdSpecialProjectRentals(tx, quote, employeeId) {
  const { rows: items } = await tx.execute({ sql: 'SELECT * FROM quotation_items WHERE quote_id = ? AND is_rental_line = 1 ORDER BY id', args: [quote.id] });
  const parents = items.filter(i => i.parent_item_id == null && !i.rental_agreement_id);
  if (!parents.length) return;
  if (!quote.customer_id) throw new Error('Choose a customer before approving — the rental items are held in their name');
  if (!quote.branch_id) throw new Error('Choose a branch before approving — the rental items are held at that branch');
  const { rows: [customer] } = await tx.execute({ sql: 'SELECT * FROM customers WHERE id = ?', args: [quote.customer_id] });
  assertRentalCustomerEligible(customer);
  await assertNoUnpaidRentalReturns(tx, customer);

  for (const parent of parents) {
    const group = [parent, ...items.filter(i => i.parent_item_id === parent.id)];
    // The line's own location (store or rental yard), else the project's
    // branch; either way the rental is billed at the project's branch.
    const itemBranch = parent.rental_branch_id || quote.branch_id;
    let lines;
    try { lines = await revalidateQuoteLines(tx, { branch_id: itemBranch, quotationItems: group }); }
    catch(e) {
      let where = '';
      if (Number(itemBranch) !== Number(quote.branch_id)) { const { rows: [b] } = await tx.execute({ sql: 'SELECT name FROM branches WHERE id = ?', args: [itemBranch] }); where = b ? ` (from ${b.name})` : ''; }
      throw new Error(`Can't hold the rental item on this project${where}: ${e.message}`);
    }
    const sales_branch_id = Number(itemBranch) === Number(quote.branch_id) ? await rentalSalesBranch(tx, quote.branch_id, quote.branch_id) : Number(quote.branch_id);
    const agreement_number = await nextNumber(tx, 'rental_agreements', 'agreement_number', 'RA-', 6);
    const agreementId = await insertPendingAgreement(tx, {
      agreement_number, customer_id: quote.customer_id, employee_id: employeeId || quote.employee_id || null,
      branch_id: itemBranch, sales_branch_id, due_date: parent.rental_end,
      notes: `Special Project ${quote.quote_number} — rental ${parent.rental_start} to ${parent.rental_end}`, lines,
      rate_plan: parent.rate_plan || null, fx: docCurrency.docFx(quote),
    });
    await tx.execute({ sql: 'UPDATE rental_agreements SET quotation_id = ?, project_deposit = 1 WHERE id = ?', args: [quote.id, agreementId] });
    // insertPendingAgreement inserts in `lines` order, which is `group` order.
    const { rows: agItems } = await tx.execute({ sql: 'SELECT id FROM rental_agreement_items WHERE agreement_id = ? ORDER BY id', args: [agreementId] });
    for (let i = 0; i < group.length; i++) {
      await tx.execute({ sql: 'UPDATE rental_agreement_items SET rental_fee = ? WHERE id = ?', args: [group[i].is_mandatory ? 0 : group[i].total, agItems[i].id] });
      await tx.execute({ sql: 'UPDATE quotation_items SET rental_agreement_id = ? WHERE id = ?', args: [agreementId, group[i].id] });
    }
  }
}

// Cancels the project's still-pending holds (back to Draft, declined) so the
// items are free again; re-approving creates fresh ones.
async function releaseSpecialProjectRentals(executor, quoteId, reason, employeeId) {
  const { rows } = await executor.execute({ sql: "SELECT id FROM rental_agreements WHERE quotation_id = ? AND status = 'pending'", args: [quoteId] });
  for (const { id } of rows) {
    await executor.execute({ sql: "UPDATE rental_agreements SET status = 'cancelled', cancellation_reason = ?, cancelled_by = ?, cancelled_at = CURRENT_TIMESTAMP WHERE id = ?", args: [reason, employeeId || null, id] });
    await executor.execute({ sql: 'UPDATE quotation_items SET rental_agreement_id = NULL WHERE rental_agreement_id = ?', args: [id] });
  }
}

// Finds the quote's existing auto-created Purchase Request (from an earlier
// accept — e.g. the quote was reverted to draft, edited, then re-accepted) or
// creates a new one. One PR per quote, shared by both custom "Q" items and
// real-product shortfalls that no branch could cover.
async function ensureQuotePR(quote) {
  const { rows: [existingLink] } = await db.execute({ sql: 'SELECT purchase_request_id FROM quotation_items WHERE quote_id = ? AND purchase_request_id IS NOT NULL LIMIT 1', args: [quote.id] });
  if (existingLink) return existingLink.purchase_request_id;
  const { rows: [existingSourceLink] } = await db.execute({
    sql: `SELECT pri.pr_id FROM quotation_item_sources qis
          JOIN quotation_items qi ON qis.quotation_item_id = qi.id
          JOIN purchase_request_items pri ON qis.purchase_request_item_id = pri.id
          WHERE qi.quote_id = ? LIMIT 1`,
    args: [quote.id],
  });
  if (existingSourceLink) return existingSourceLink.pr_id;

  const pr_number = await nextNumber(db, 'purchase_requests', 'pr_number', 'PR-', 6);
  const result = await db.execute({
    sql: 'INSERT INTO purchase_requests (pr_number, branch_id, employee_id, notes, required_date, request_type) VALUES (?,?,?,?,?,?)',
    args: [pr_number, quote.branch_id || null, quote.employee_id || null, `Auto-created from accepted quotation ${quote.quote_number} — customer PO received`, quote.valid_until || null, 'sale_items']
  });
  return Number(result.lastInsertRowid);
}

// Flags every not-yet-flagged item on an accepted quote for Purchasing, in a
// single Purchase Request per quote (not one per item). Two sources feed the
// same PR: custom "Q" items (no product_id — not yet in the catalog at all),
// and real-product line items where a branch split left a remainder no
// branch could cover (quotation_item_sources.branch_id IS NULL). Only runs
// once the customer has accepted the quote — never at create/edit time,
// since items are still in flux until then.
//
// `qItemsOnly` (Special Projects): only custom lines explicitly added as Q
// items (is_q_item) are flagged — the project's other custom lines are
// labour/fees, not things to buy — and branch shortfalls are left alone.
async function flagItemsForPurchasing(quote, { qItemsOnly = false } = {}) {
  try {
    const { rows: unflaggedQItems } = await db.execute({ sql: `SELECT * FROM quotation_items WHERE quote_id = ? AND is_temp_item = 1 AND purchase_request_id IS NULL${qItemsOnly ? ' AND is_q_item = 1' : ''}`, args: [quote.id] });
    const { rows: shortfalls } = qItemsOnly ? { rows: [] } : await db.execute({
      sql: `SELECT qis.id as source_id, qi.id as item_id, qi.product_id, qi.product_name, qi.unit_price, qi.discount_amount, qis.quantity
            FROM quotation_item_sources qis JOIN quotation_items qi ON qis.quotation_item_id = qi.id
            WHERE qi.quote_id = ? AND qis.branch_id IS NULL AND qis.purchase_request_item_id IS NULL`,
      args: [quote.id],
    });
    if (!unflaggedQItems.length && !shortfalls.length) return;

    const prId = await ensureQuotePR(quote);

    // A discount noted on the quote line (see quotation_items.discount_amount)
    // is carried forward here, and again at PR→PO conversion — purely
    // informational, but worth an approver seeing before signing off, since
    // it means this purchase is backing an item sold below list price.
    const discountNote = amt => amt > 0 ? ` (quoted with a ${parseFloat(amt).toFixed(2)} discount)` : '';

    for (const item of unflaggedQItems) {
      // Bring the quoted price forward as the starting est. cost — Purchasing
      // can adjust it once they've actually sourced the item.
      const unitCost = item.unit_price;
      const total = parseFloat((unitCost * item.quantity).toFixed(2));
      await db.execute({
        sql: 'INSERT INTO purchase_request_items (pr_id, product_name, quantity, unit_cost, item_type, notes, total, quotation_item_id, discount_amount) VALUES (?,?,?,?,?,?,?,?,?)',
        args: [prId, item.product_name, item.quantity, unitCost, 'sale', `Quoted at ${item.unit_price}/unit on ${quote.quote_number}${discountNote(item.discount_amount)}`, total, item.id, item.discount_amount || 0]
      });
      await db.execute({ sql: 'UPDATE quotation_items SET purchase_request_id = ? WHERE id = ?', args: [prId, item.id] });
    }

    for (const s of shortfalls) {
      const unitCost = s.unit_price;
      const total = parseFloat((unitCost * s.quantity).toFixed(2));
      const result = await db.execute({
        sql: 'INSERT INTO purchase_request_items (pr_id, product_id, product_name, quantity, unit_cost, item_type, notes, total, quotation_item_id, discount_amount) VALUES (?,?,?,?,?,?,?,?,?,?)',
        args: [prId, s.product_id, s.product_name, s.quantity, unitCost, 'sale', `No branch had enough stock — quoted at ${s.unit_price}/unit on ${quote.quote_number}${discountNote(s.discount_amount)}`, total, s.item_id, s.discount_amount || 0]
      });
      await db.execute({ sql: 'UPDATE quotation_item_sources SET purchase_request_item_id = ? WHERE id = ?', args: [Number(result.lastInsertRowid), s.source_id] });
    }
  } catch(e) { /* non-fatal: the status change itself already succeeded */ }
}

// Auto-creates a branch transfer for each distinct non-home branch a quote's
// items were sourced from (one transfer per branch per quote, mirroring the
// "one PR per quote" grouping used for shortfalls), referencing the quote.
// If stock at a source branch has changed since the quote was drafted and the
// transfer can no longer be created, that group's sourcing is rerouted to the
// "purchase" bucket (branch_id = NULL) so flagItemsForPurchasing sweeps it
// into the PR instead — Accept never hard-fails because of a stale quote.
async function processQuoteTransfers(quote) {
  try {
    if (!quote.branch_id) return;
    const { rows: pending } = await db.execute({
      sql: `SELECT qis.id as source_id, qis.branch_id, qis.quantity, qi.product_id
            FROM quotation_item_sources qis JOIN quotation_items qi ON qis.quotation_item_id = qi.id
            WHERE qi.quote_id = ? AND qis.branch_id IS NOT NULL AND qis.branch_id != ? AND qis.transfer_id IS NULL`,
      args: [quote.id, quote.branch_id],
    });
    if (!pending.length) return;

    const byBranch = {};
    for (const row of pending) { (byBranch[row.branch_id] = byBranch[row.branch_id] || []).push(row); }

    for (const [branchId, rows] of Object.entries(byBranch)) {
      const tx = await db.transaction('write');
      let committed = false;
      try {
        const transfer_number = await nextNumber(tx, 'branch_transfers', 'transfer_number', 'TRF-', 6);
        const items = rows.map(r => ({ product_id: r.product_id, quantity: r.quantity }));
        const transferId = await createTransfer(tx, {
          transfer_number, from_branch_id: Number(branchId), to_branch_id: quote.branch_id,
          employee_id: quote.employee_id, items, notes: `Auto-created from accepted quotation ${quote.quote_number}`,
          quote_id: quote.id,
        });
        for (const r of rows) {
          await tx.execute({ sql: 'UPDATE quotation_item_sources SET transfer_id = ? WHERE id = ?', args: [transferId, r.source_id] });
        }
        await tx.commit();
        committed = true;
      } catch(e) {
        // Only fall back to purchasing if the transfer itself never committed —
        // rolling back an already-committed tx throws, and would otherwise
        // wrongly reroute a successfully-transferred item into the PR bucket.
        if (committed) throw e;
        await tx.rollback();
        // Source branch can no longer cover it — fall back to purchasing.
        for (const r of rows) {
          await db.execute({ sql: 'UPDATE quotation_item_sources SET branch_id = NULL WHERE id = ?', args: [r.source_id] });
        }
      }
    }
  } catch(e) { /* non-fatal: the status change itself already succeeded */ }
}

async function processQuoteAcceptance(quote) {
  // A Special Project's ordinary custom lines (labour, equipment rental
  // fees, etc.) aren't things to buy, and it never auto-creates branch
  // transfers — only the lines added as Q items go to Purchasing.
  if (quote.quote_type === 'special_project') return flagItemsForPurchasing(quote, { qItemsOnly: true });
  await processQuoteTransfers(quote);
  await flagItemsForPurchasing(quote);
}

router.post('/', async (req, res) => {
  try {
    const {
      customer_id, employee_id, branch_id, items, discount_amount, notes, valid_until, quote_type, due_date,
      delivery_required, delivery_address, pickup_required, pickup_address, operator_required,
    } = req.body;
    // Made out in another currency: today's rate, kept until the quote expires.
    let fx;
    try { fx = await docCurrency.currentFx(db, req.body.currency); } catch(e) { return res.status(400).json({ error: e.message }); }
    const [delivery_cost, pickup_cost, operator_fee] = [req.body.delivery_cost, req.body.pickup_cost, req.body.operator_fee].map(n => docCurrency.amount(n, fx));
    if (!items || items.length === 0) return res.status(400).json({ error: 'No items in quotation' });
    const isRental = quote_type === 'rental';
    const ratePlan = isRental ? (req.body.rate_plan || null) : null;
    let shipTo;
    try { shipTo = isRental ? null : shipToFor(items, req.body.ship_to, { required: !req.apiKey }); } catch(e) { return res.status(400).json({ error: e.message, code: e.code }); }
    if (isRental && delivery_required && !String(delivery_address || '').trim()) return res.status(400).json({ error: "Enter the delivery address — ask the customer where it's going, even if it's their own address" });
    if (isRental && pickup_required && !String(pickup_address || '').trim()) return res.status(400).json({ error: "Enter the pickup address — ask the customer where it's being collected from, even if it's their own address" });
    const isSpecialProject = quote_type === 'special_project';
    // A quote is made at its creator's default branch (homeBranchError).
    { const homeErr = await homeBranchError(db, req, branch_id); if (homeErr) return res.status(400).json({ error: homeErr, code: 'home_branch' }); }
    if (isSpecialProject && !req.apiKey && !can(req.employee && req.employee.permissions, 'special_projects')) {
      return res.status(403).json({ error: 'Missing permission: special_projects' });
    }
    // 30 days, or a manager's override (lib/quoteValidity.js). A rental quote
    // has a due date instead.
    let validity = { valid_until: valid_until || null };
    if (!isRental) {
      try { validity = await resolveValidity(db, req.body, { apiKey: !!req.apiKey }); }
      catch(e) { return res.status(e.status || 500).json({ error: e.message, code: e.code }); }
    }

    const quote_number = await nextNumber(db, 'quotations', 'quote_number', 'QT-', 6);

    let subtotal, tax_amount, processedItems;
    try {
      ({ subtotal, tax_amount, processedItems } = isRental
        ? await processRentalQuoteItems(items, branch_id, due_date, ratePlan, fx)
        : await processQuoteItems(items, { allowRental: isSpecialProject, fx }));
    } catch(e) { return res.status(400).json({ error: e.message }); }
    let disc = fx ? docCurrency.discountAmount(discount_amount, fx) : parseFloat(discount_amount || 0);
    if (!isRental) ({ discount: disc, tax_amount } = applyQuoteDiscount(processedItems, disc, fx));
    const total = isRental
      ? rentalQuoteSummary({ subtotal, tax_amount, discount_amount: disc, delivery_required, delivery_cost, pickup_required, pickup_cost, operator_required, operator_fee, customer_type: await customerTypeOf(customer_id) }).total
      : parseFloat((subtotal - disc + tax_amount).toFixed(2));

    const tx = await db.transaction('write');
    let committed = false;
    try {
      // original_employee_id starts equal to employee_id — it only ever
      // diverges once PATCH /:id/reassign moves employee_id to someone else,
      // at which point this stays put as the commission-credit target (see
      // POST /transactions' quote_id handling).
      const result = await tx.execute({ sql: `INSERT INTO quotations
        (quote_number,customer_id,employee_id,original_employee_id,branch_id,subtotal,tax_amount,discount_amount,total,notes,valid_until,quote_type,due_date,
         delivery_required,delivery_cost,delivery_address,pickup_required,pickup_cost,operator_required,operator_fee,pickup_address,rate_plan,po_number,currency,exchange_rate,ship_to,validity_override_by,validity_override_at,validity_override_reason)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [quote_number, customer_id||null, employee_id||req.employee?.id||null, employee_id||req.employee?.id||null, branch_id||null, subtotal, tax_amount, disc, total, notes||null, validity.valid_until, isRental ? 'rental' : (isSpecialProject ? 'special_project' : 'retail'), isRental ? due_date : null,
          isRental && delivery_required ? 1 : 0, isRental && delivery_required ? parseFloat(delivery_cost||0) : 0, isRental && delivery_required ? (delivery_address||null) : null,
          isRental && pickup_required ? 1 : 0, isRental && pickup_required ? parseFloat(pickup_cost||0) : 0,
          isRental && operator_required ? 1 : 0, isRental && operator_required ? parseFloat(operator_fee||0) : 0,
          isRental && pickup_required ? String(pickup_address).trim() : null, ratePlan, String(req.body.po_number || '').trim() || null, fx ? fx.currency : null, fx ? fx.exchange_rate : null, shipTo, validity.by || null, validity.at || null, validity.reason || null] });
      const quoteId = Number(result.lastInsertRowid);
      if (isRental) {
        // No sources/branch-split concept for rentals — one location per
        // quote (see processRentalQuoteItems).
        // parent_item_id needs real row ids, which only exist post-insert —
        // set it in a second pass, same as lib/rentals.js's insertPendingAgreement.
        for (const item of processedItems) {
          const { product_id, product_name, sku, quantity, unit_price, lineTotal, lineTax, is_mandatory, condition_out } = item;
          const itemResult = await tx.execute({ sql: 'INSERT INTO quotation_items (quote_id,product_id,product_name,sku,quantity,unit_price,discount_amount,tax_amount,total,is_temp_item,is_mandatory,condition_out,rental_branch_id) VALUES (?,?,?,?,?,?,0,?,?,0,?,?,?)', args: [quoteId, product_id, product_name, sku, quantity, unit_price, lineTax, lineTotal, is_mandatory, condition_out, item.rental_branch_id] });
          item.id = Number(itemResult.lastInsertRowid);
        }
        for (const item of processedItems) {
          if (item.parentIndex != null) {
            await tx.execute({ sql: 'UPDATE quotation_items SET parent_item_id = ? WHERE id = ?', args: [processedItems[item.parentIndex].id, item.id] });
          }
        }
      } else {
        await insertQuoteLines(tx, quoteId, processedItems);
      }
      // Made from a CRM lead (Create Quote on the lead): link it, move the lead
      // on to Proposal, and give the lead the quote's customer if it had none.
      if (req.body.lead_id) {
        const { rows: [lead] } = await tx.execute({ sql: 'SELECT id, status, customer_id FROM crm_leads WHERE id = ?', args: [Number(req.body.lead_id)] });
        if (lead) {
          await tx.execute({ sql: 'UPDATE quotations SET lead_id = ? WHERE id = ?', args: [lead.id, quoteId] });
          await tx.execute({
            sql: `UPDATE crm_leads SET status = CASE WHEN status IN ('new','contacted','qualified') THEN 'proposal' ELSE status END,
                  customer_id = COALESCE(customer_id, ?), updated_at = datetime('now') WHERE id = ?`,
            args: [customer_id || null, lead.id],
          });
        }
      }
      await tx.commit();
      committed = true;
      const { rows: [quote] } = await db.execute({ sql: `SELECT q.*, c.first_name || ' ' || c.last_name as customer_name FROM quotations q LEFT JOIN customers c ON q.customer_id = c.id WHERE q.id = ?`, args: [quoteId] });
      const { rows: quoteItems } = await db.execute({ sql: QUOTE_ITEMS_SELECT, args: [quoteId] });
      quote.items = isRental ? quoteItems : await attachQuoteItemSources(quoteItems);
      res.status(201).json(quote);
    } catch(e) {
      // Once committed, the quote is saved — rolling back a closed transaction
      // throws and would crash the process (unhandled rejection), so only
      // roll back if the commit itself never happened.
      if (!committed) await tx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Edit a quotation (details + items) before it's converted to an invoice.
router.put('/:id', async (req, res) => {
  try {
    const { rows: [quote] } = await db.execute({ sql: 'SELECT * FROM quotations WHERE id = ?', args: [req.params.id] });
    if (!quote) return res.status(404).json({ error: 'Not found' });
    if (quote.status === 'converted') return res.status(400).json({ error: 'Cannot edit a quotation already converted to an invoice' });
    if (quote.quote_type === 'special_project') {
      if (!req.apiKey && !can(req.employee && req.employee.permissions, 'special_projects')) return res.status(403).json({ error: 'Missing permission: special_projects' });
      // Editing after submission would silently invalidate an approval that
      // was already granted on different numbers — a special project can
      // only be edited while still a Draft. Rejecting it (back to Draft)
      // reopens editing the normal way.
      if (quote.status !== 'draft') return res.status(400).json({ error: `This special project is ${quote.status} — it can only be edited while in Draft` });
    }

    const {
      customer_id, employee_id, branch_id: bodyBranchId, items, discount_amount, notes, valid_until, due_date,
      delivery_required, delivery_address, pickup_required, pickup_address, operator_required,
    } = req.body;
    // Keeps its locked rate unless the currency is changed or it had expired.
    let fx;
    try { fx = await docCurrency.editedQuoteFx(db, quote, req.body.currency); } catch(e) { return res.status(400).json({ error: e.message }); }
    const [delivery_cost, pickup_cost, operator_fee] = [req.body.delivery_cost, req.body.pickup_cost, req.body.operator_fee].map(n => docCurrency.amount(n, fx));
    if (!items || items.length === 0) return res.status(400).json({ error: 'No items in quotation' });
    // A quote keeps the branch it was made at, whoever edits it (the form
    // only offers branches the editor can work at, so it used to drop a
    // quote from another branch). An older quote with none takes the
    // editor's default branch.
    const branch_id = quote.branch_id || bodyBranchId || null;
    if (!quote.branch_id) { const homeErr = await homeBranchError(db, req, branch_id); if (homeErr) return res.status(400).json({ error: homeErr, code: 'home_branch' }); }
    const isRental = quote.quote_type === 'rental'; // quote_type is fixed at creation — never taken from req.body here
    const ratePlan = isRental ? (req.body.rate_plan || null) : null;
    let shipTo;
    try { shipTo = isRental ? null : shipToFor(items, req.body.ship_to, { required: !req.apiKey }); } catch(e) { return res.status(400).json({ error: e.message, code: e.code }); }
    if (isRental && delivery_required && !String(delivery_address || '').trim()) return res.status(400).json({ error: "Enter the delivery address — ask the customer where it's going, even if it's their own address" });
    if (isRental && pickup_required && !String(pickup_address || '').trim()) return res.status(400).json({ error: "Enter the pickup address — ask the customer where it's being collected from, even if it's their own address" });

    let validity = { valid_until: valid_until || null };
    if (!isRental) {
      try { validity = await resolveValidity(db, req.body, { quote, apiKey: !!req.apiKey }); }
      catch(e) { return res.status(e.status || 500).json({ error: e.message, code: e.code }); }
    }

    let subtotal, tax_amount, processedItems;
    try {
      ({ subtotal, tax_amount, processedItems } = isRental
        ? await processRentalQuoteItems(items, branch_id, due_date || quote.due_date, ratePlan, fx)
        : await processQuoteItems(items, { allowRental: quote.quote_type === 'special_project', fx }));
    } catch(e) { return res.status(400).json({ error: e.message }); }
    let disc = fx ? docCurrency.discountAmount(discount_amount, fx) : parseFloat(discount_amount || 0);
    if (!isRental) ({ discount: disc, tax_amount } = applyQuoteDiscount(processedItems, disc, fx));
    const total = isRental
      ? rentalQuoteSummary({ subtotal, tax_amount, discount_amount: disc, delivery_required, delivery_cost, pickup_required, pickup_cost, operator_required, operator_fee, customer_type: await customerTypeOf(customer_id) }).total
      : parseFloat((subtotal - disc + tax_amount).toFixed(2));

    const tx = await db.transaction('write');
    let committed = false;
    try {
      // Accounting released this quote for charge to account at its old total for its
      // old customer — a new total or customer needs releasing again.
      if (quote.credit_released_at && (Math.abs((Number(quote.total) || 0) - (Number(total) || 0)) > 0.005 || String(quote.customer_id || '') !== String(customer_id || ''))) {
        await tx.execute({ sql: 'UPDATE quotations SET credit_released_by = NULL, credit_released_at = NULL, credit_release_reason = NULL WHERE id = ?', args: [quote.id] });
      }
      await tx.execute({ sql: `UPDATE quotations SET customer_id=?, employee_id=?, branch_id=?, subtotal=?, tax_amount=?, discount_amount=?, total=?, notes=?, valid_until=?, due_date=?,
        delivery_required=?, delivery_cost=?, delivery_address=?, pickup_required=?, pickup_cost=?, operator_required=?, operator_fee=?, pickup_address=?, rate_plan=?, po_number=?, currency=?, exchange_rate=?, ship_to=?, validity_override_by=?, validity_override_at=?, validity_override_reason=? WHERE id=?`,
        args: [customer_id||null, employee_id||quote.employee_id||null, branch_id||null, subtotal, tax_amount, disc, total, notes||null, validity.valid_until, isRental ? (due_date || quote.due_date) : null,
          isRental && delivery_required ? 1 : 0, isRental && delivery_required ? parseFloat(delivery_cost||0) : 0, isRental && delivery_required ? (delivery_address||null) : null,
          isRental && pickup_required ? 1 : 0, isRental && pickup_required ? parseFloat(pickup_cost||0) : 0,
          isRental && operator_required ? 1 : 0, isRental && operator_required ? parseFloat(operator_fee||0) : 0,
          isRental && pickup_required ? String(pickup_address).trim() : null, ratePlan, String(req.body.po_number || '').trim() || null, fx ? fx.currency : null, fx ? fx.exchange_rate : null, shipTo, validity.by || null, validity.at || null, validity.reason || null, quote.id] });
      await tx.execute({ sql: 'DELETE FROM quotation_items WHERE quote_id = ?', args: [quote.id] });
      if (isRental) {
        for (const item of processedItems) {
          const { product_id, product_name, sku, quantity, unit_price, lineTotal, lineTax, is_mandatory, condition_out } = item;
          const itemResult = await tx.execute({ sql: 'INSERT INTO quotation_items (quote_id,product_id,product_name,sku,quantity,unit_price,discount_amount,tax_amount,total,is_temp_item,is_mandatory,condition_out,rental_branch_id) VALUES (?,?,?,?,?,?,0,?,?,0,?,?,?)', args: [quote.id, product_id, product_name, sku, quantity, unit_price, lineTax, lineTotal, is_mandatory, condition_out, item.rental_branch_id] });
          item.id = Number(itemResult.lastInsertRowid);
        }
        for (const item of processedItems) {
          if (item.parentIndex != null) {
            await tx.execute({ sql: 'UPDATE quotation_items SET parent_item_id = ? WHERE id = ?', args: [processedItems[item.parentIndex].id, item.id] });
          }
        }
      } else {
        await insertQuoteLines(tx, quote.id, processedItems);
      }
      await tx.commit();
      committed = true;
      const { rows: [updated] } = await db.execute({ sql: `SELECT q.*, c.first_name || ' ' || c.last_name as customer_name FROM quotations q LEFT JOIN customers c ON q.customer_id = c.id WHERE q.id = ?`, args: [quote.id] });
      // Quote was already accepted before this edit — any newly-added Q items
      // and shortfall sources still need to reach Purchasing/Transfers, so
      // reprocess now. NOTE: known limitation — since quotation_items (and by
      // cascade quotation_item_sources) are deleted and re-inserted on every
      // edit, sources that were already turned into a transfer/PR before this
      // edit lose that link and get reprocessed, which can create duplicates.
      // Not fixed in v1; see plan notes. Rentals have no PR/transfer concept
      // at all, so this reprocessing is retail-only.
      if (quote.status === 'accepted' && !isRental) await processQuoteAcceptance(updated);
      const { rows: quoteItems } = await db.execute({ sql: QUOTE_ITEMS_SELECT, args: [quote.id] });
      updated.items = isRental ? quoteItems : await attachQuoteItemSources(quoteItems);
      res.json(updated);
    } catch(e) {
      // Once committed, the edit is saved — rolling back a closed transaction
      // throws and would crash the process (unhandled rejection), so only
      // roll back if the commit itself never happened.
      if (!committed) await tx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Hand a quote off to a different salesperson to finish working it, while
// keeping commission credit with whoever it's currently attributed to (see
// POST /transactions' quote_id handling, which reads original_employee_id
// off the quote instead of the completing cashier's own id). Deliberately
// separate from the general PUT /:id edit — that one lets anyone who can
// edit a quote reassign employee_id too, but without this credit guarantee.
router.patch('/:id/reassign', requirePermission('sales_manager'), async (req, res) => {
  try {
    const { employee_id } = req.body;
    if (!employee_id) return res.status(400).json({ error: 'employee_id is required' });
    const { rows: [quote] } = await db.execute({ sql: 'SELECT * FROM quotations WHERE id = ?', args: [req.params.id] });
    if (!quote) return res.status(404).json({ error: 'Not found' });
    if (['converted', 'declined', 'cancelled'].includes(quote.status)) return res.status(400).json({ error: `Cannot reassign a quotation that is already ${quote.status}` });
    const { rows: [newEmp] } = await db.execute({ sql: 'SELECT id FROM employees WHERE id = ? AND active = 1', args: [employee_id] });
    if (!newEmp) return res.status(400).json({ error: 'Employee not found or inactive' });
    // First reassignment establishes original_employee_id from whatever
    // employee_id already was; subsequent reassignments leave it untouched
    // so credit always traces back to the very first salesperson, not
    // whoever it was most recently handed off from.
    const originalEmployeeId = quote.original_employee_id || quote.employee_id;
    await db.execute({ sql: 'UPDATE quotations SET employee_id = ?, original_employee_id = ? WHERE id = ?', args: [employee_id, originalEmployeeId, quote.id] });
    const { rows: [row] } = await db.execute({ sql: `SELECT q.*, c.first_name || ' ' || c.last_name as customer_name, e.first_name || ' ' || e.last_name as employee_name, oe.first_name || ' ' || oe.last_name as original_employee_name FROM quotations q LEFT JOIN customers c ON q.customer_id = c.id LEFT JOIN employees e ON q.employee_id = e.id LEFT JOIN employees oe ON q.original_employee_id = oe.id WHERE q.id = ?`, args: [quote.id] });
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Special Projects: internal pricing approval ───────────────────────────
// A Special Project can't be sent to the customer or converted straight from
// Draft — a supervisor has to sign off on the pricing first. This is
// deliberately separate from the customer's own accept/decline (the existing
// status flow below), which still applies once a project is Approved.

router.patch('/:id/submit-for-approval', requirePermission('special_projects'), async (req, res) => {
  try {
    const { rows: [q] } = await db.execute({ sql: 'SELECT * FROM quotations WHERE id = ?', args: [req.params.id] });
    if (!q) return res.status(404).json({ error: 'Not found' });
    if (q.quote_type !== 'special_project') return res.status(400).json({ error: 'Only Special Projects go through approval' });
    if (q.status !== 'draft') return res.status(400).json({ error: `This special project is ${q.status}, not a draft` });
    const { rows: [itemCount] } = await db.execute({ sql: 'SELECT COUNT(*) as c FROM quotation_items WHERE quote_id = ?', args: [req.params.id] });
    if (!Number(itemCount.c)) return res.status(400).json({ error: 'Add at least one line item before submitting for approval' });
    // Clears any earlier rejection so its banner doesn't linger on the
    // resubmitted project — mirrors PO's "resubmitted clears the old
    // rejection" pattern in PATCH /purchase-orders/:id/status.
    await db.execute({ sql: `UPDATE quotations SET status = 'pending_approval', submitted_at = CURRENT_TIMESTAMP, rejected_by = NULL, rejected_at = NULL, rejection_reason = NULL WHERE id = ?`, args: [req.params.id] });
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM quotations WHERE id = ?', args: [req.params.id] });
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Signed with the approver's saved signature, or `signature` newly drawn
// (lib/signatures.js) — stamped on the quotation's print, email and PDF.
router.patch('/:id/approve', requirePermission('special_projects_approve'), async (req, res) => {
  try {
    const employee_id = req.employee?.id || req.body.employee_id || null;
    const { rows: [q] } = await db.execute({ sql: 'SELECT * FROM quotations WHERE id = ?', args: [req.params.id] });
    if (!q) return res.status(404).json({ error: 'Not found' });
    if (q.status !== 'pending_approval') return res.status(400).json({ error: `This special project is ${q.status}, not awaiting approval` });
    let sigUrl;
    try { sigUrl = await resolveApprovalSignature(db, employee_id, req.body.signature); }
    catch (e) { return res.status(e.status || 500).json({ error: e.message, code: e.code }); }
    const tx = await db.transaction('write');
    let committed = false;
    try {
      await holdSpecialProjectRentals(tx, q, employee_id);
      await tx.execute({ sql: `UPDATE quotations SET status = 'approved', approved_by = ?, approved_at = CURRENT_TIMESTAMP, approval_signature = ? WHERE id = ?`, args: [employee_id, sigUrl, req.params.id] });
      await tx.commit();
      committed = true;
    } catch(e) {
      if (!committed) await tx.rollback();
      return res.status(committed ? 500 : 400).json({ error: e.message });
    }
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM quotations WHERE id = ?', args: [req.params.id] });
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Same permission as approving, since it's the other half of the same
// decision — mirrors purchase_orders' reject-to-draft (routes/purchase-orders.js).
router.patch('/:id/reject', requirePermission('special_projects_approve'), async (req, res) => {
  try {
    const { reason, employee_id } = req.body;
    if (!reason || !reason.trim()) return res.status(400).json({ error: 'A rejection reason is required' });
    const { rows: [q] } = await db.execute({ sql: 'SELECT * FROM quotations WHERE id = ?', args: [req.params.id] });
    if (!q) return res.status(404).json({ error: 'Not found' });
    if (q.status !== 'pending_approval') return res.status(400).json({ error: `This special project is ${q.status}, not awaiting approval` });
    await releaseSpecialProjectRentals(db, q.id, `Special Project ${q.quote_number} rejected`, employee_id);
    await db.execute({ sql: `UPDATE quotations SET status = 'draft', rejected_by = ?, rejected_at = CURRENT_TIMESTAMP, rejection_reason = ? WHERE id = ?`, args: [employee_id || null, reason.trim(), req.params.id] });
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM quotations WHERE id = ?', args: [req.params.id] });
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Update quotation status
router.patch('/:id/status', async (req, res) => {
  try {
    const { status } = req.body;
    if (!['draft', 'sent', 'accepted', 'declined'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
    const { rows: [q] } = await db.execute({ sql: 'SELECT * FROM quotations WHERE id = ?', args: [req.params.id] });
    if (!q) return res.status(404).json({ error: 'Not found' });
    if (q.status === 'converted') return res.status(400).json({ error: 'Cannot change status of converted quotation' });
    if (q.quote_type === 'special_project') {
      if (!req.apiKey && !can(req.employee && req.employee.permissions, 'special_projects')) return res.status(403).json({ error: 'Missing permission: special_projects' });
      if (status !== 'draft' && ['draft', 'pending_approval'].includes(q.status)) {
        return res.status(400).json({ error: 'This special project must be approved before it can be sent to the customer' });
      }
    }
    // Stamped only the first time a quote reaches that status — a quote
    // bounced back to draft and re-sent keeps its original sent_at, so the
    // Quote Funnel report's cycle time always measures from when it first
    // left Draft, not the most recent resend.
    const stampSent = status === 'sent' && !q.sent_at ? ', sent_at = CURRENT_TIMESTAMP' : '';
    const stampAccepted = status === 'accepted' && !q.accepted_at ? ', accepted_at = CURRENT_TIMESTAMP' : '';
    if (q.quote_type === 'special_project' && ['draft', 'declined'].includes(status)) {
      await releaseSpecialProjectRentals(db, q.id, `Special Project ${q.quote_number} ${status === 'draft' ? 'sent back to draft' : 'declined'}`, req.employee && req.employee.id);
    }
    // Back to Draft to be edited: the approval was for the old numbers, so it
    // and its signature come off and the quote has to be approved again.
    const clearApproval = q.quote_type === 'special_project' && status === 'draft' ? ', approved_by = NULL, approved_at = NULL, approval_signature = NULL' : '';
    await db.execute({ sql: `UPDATE quotations SET status = ?${stampSent}${stampAccepted}${clearApproval} WHERE id = ?`, args: [status, req.params.id] });
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM quotations WHERE id = ?', args: [req.params.id] });
    // Customer has accepted the quote (their PO is in hand) — this is the
    // point custom "Q" items actually get submitted to Purchasing, grouped
    // into one PR for the whole quote rather than one per item. Rentals have
    // no Q-item/branch-transfer concept, so this is retail-only.
    if (status === 'accepted' && q.quote_type !== 'rental') await processQuoteAcceptance(row);
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Release one quote of a blocked credit customer for charge to account
// (accounting's call, customers_credit_block — the same people who work the customer's
// Block box). The account stays blocked for everything else; this quote can
// be charged to it (lib/creditBlock.js quoteCreditReleased).
router.post('/:id/credit-release', requirePermission('customers_credit_block'), async (req, res) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'A reason is required' });
    const { rows: [q] } = await db.execute({ sql: 'SELECT q.status, q.customer_id, q.credit_released_at, c.customer_type, c.account_blocked FROM quotations q LEFT JOIN customers c ON c.id = q.customer_id WHERE q.id = ?', args: [req.params.id] });
    if (!q) return res.status(404).json({ error: 'Quotation not found' });
    if (['converted', 'declined', 'cancelled'].includes(q.status)) return res.status(400).json({ error: `This quotation is ${q.status}` });
    if (!q.customer_id || !isCreditType(q.customer_type) || !Number(q.account_blocked)) return res.status(400).json({ error: "The customer's credit account isn't blocked — nothing to release" });
    await db.execute({ sql: 'UPDATE quotations SET credit_released_by = ?, credit_released_at = CURRENT_TIMESTAMP, credit_release_reason = ? WHERE id = ?', args: [req.employee?.id || null, reason, req.params.id] });
    res.json(await quoteWithCredit(req.params.id));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id/credit-release', requirePermission('customers_credit_block'), async (req, res) => {
  try {
    const { rows: [q] } = await db.execute({ sql: 'SELECT status FROM quotations WHERE id = ?', args: [req.params.id] });
    if (!q) return res.status(404).json({ error: 'Quotation not found' });
    if (q.status === 'converted') return res.status(400).json({ error: 'This quotation has already been converted' });
    await db.execute({ sql: 'UPDATE quotations SET credit_released_by = NULL, credit_released_at = NULL, credit_release_reason = NULL WHERE id = ?', args: [req.params.id] });
    res.json(await quoteWithCredit(req.params.id));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

async function quoteWithCredit(id) {
  const { rows: [r] } = await db.execute({ sql: `SELECT q.id, q.credit_released_at, q.credit_release_reason, ${CREDIT_COLS} FROM quotations q LEFT JOIN customers c ON c.id = q.customer_id WHERE q.id = ?`, args: [id] });
  return r;
}

// Convert quotation to invoice — places it on hold for a cashier to pick up
// and actually collect payment on at the POS, rather than completing the
// sale here. Mirrors the shape of POST /transactions/hold (routes/transactions.js):
// status/payment_method='hold', no stock/loyalty/commission side effects —
// those only happen once a cashier finalizes the real checkout. The cashier
// recalls it via the normal Recall Held Order flow, which (via the existing
// `quote_id` passed through checkout) flips this quotation to 'converted'
// and repoints converted_to_tx at the real completed transaction.
router.post('/:id/convert', async (req, res) => {
  try {
    const { employee_id, branch_id } = req.body;
    const { rows: [quote] } = await db.execute({ sql: 'SELECT * FROM quotations WHERE id = ?', args: [req.params.id] });
    if (!quote) return res.status(404).json({ error: 'Quotation not found' });
    if (quote.status === 'converted') return res.status(400).json({ error: 'Already converted to invoice' });
    if (quote.status === 'declined') return res.status(400).json({ error: 'Cannot convert declined quotation' });
    if (quote.status === 'cancelled') return res.status(400).json({ error: 'Cannot convert cancelled quotation' });
    if (quote.quote_type === 'special_project') {
      if (!req.apiKey && !can(req.employee && req.employee.permissions, 'special_projects')) return res.status(403).json({ error: 'Missing permission: special_projects' });
      if (!['approved', 'sent', 'accepted'].includes(quote.status)) {
        return res.status(400).json({ error: 'This special project must be approved before it can be converted to an invoice' });
      }
    }

    // Its locked rate while it's valid, today's once it has expired.
    let fx;
    try { fx = await docCurrency.quoteFx(db, quote); } catch(e) { return res.status(400).json({ error: e.message }); }

    // ORDER BY id so parent lines precede their accessory children — required
    // for revalidateQuoteLines' parent_item_id -> lines-index remap below.
    const { rows: items } = await db.execute({ sql: 'SELECT * FROM quotation_items WHERE quote_id = ? ORDER BY id', args: [quote.id] });
    if (!items.length) return res.status(400).json({ error: 'No items in quotation' });

    if (quote.quote_type === 'rental') {
      // Equipment quoted from another location: held and issued there, sold by
      // the quote's branch.
      const quotedFrom = items[0].rental_branch_id || null;
      const targetBranchId = quotedFrom || branch_id || quote.branch_id;
      if (!targetBranchId) return res.status(400).json({ error: 'A branch/location is required to convert this rental quote' });
      if (!quote.due_date) return res.status(400).json({ error: 'This rental quote has no due date set' });
      if (!quote.customer_id) return res.status(400).json({ error: 'A customer is required to convert this rental quote' });
      if (quote.delivery_required && !String(quote.delivery_address || '').trim()) return res.status(400).json({ error: 'This quote includes delivery but has no delivery address — edit the quote and enter where it\'s going (ask the customer) before converting' });
      if (quote.pickup_required && !String(quote.pickup_address || '').trim()) return res.status(400).json({ error: 'This quote includes pickup but has no pickup address — edit the quote and enter where it\'s being collected from (ask the customer) before converting' });

      // Only gates converting to a real agreement — the quote itself (and any
      // already-converted agreement) is untouched by this rule.
      try {
        const { rows: [customer] } = await db.execute({ sql: 'SELECT * FROM customers WHERE id = ?', args: [quote.customer_id] });
        assertRentalCustomerEligible(customer);
        await assertNoUnpaidRentalReturns(db, customer);
      } catch(e) { return res.status(400).json({ error: e.message }); }

      // Stock may have shifted since the quote was drafted — re-check now.
      // Unlike retail, rentals have no PR/purchase fallback for an
      // uncoverable shortfall, so a stock conflict here is a hard failure.
      // Equipment at the rental yard: the sale stays with the quote's location.
      let salesBranchId;
      try {
        if (quotedFrom && quote.branch_id) {
          const cantSell = await warehouseSaleError(db, quote.branch_id);
          if (cantSell) throw new Error(cantSell);
          salesBranchId = Number(quote.branch_id);
        } else salesBranchId = await rentalSalesBranch(db, targetBranchId, quote.branch_id || (req.employee && req.employee.default_branch_id));
      }
      catch(e) { return res.status(400).json({ error: e.message, code: 'rental_sales_branch' }); }

      let lines;
      try {
        lines = await revalidateQuoteLines(db, { branch_id: targetBranchId, quotationItems: items });
      } catch(e) { return res.status(400).json({ error: e.message }); }

      const agreement_number = await nextNumber(db, 'rental_agreements', 'agreement_number', 'RA-', 6);
      const tx = await db.transaction('write');
      let committed = false;
      try {
        const agreementId = await insertPendingAgreement(tx, {
          agreement_number, customer_id: quote.customer_id, employee_id: employee_id || quote.employee_id || null,
          branch_id: targetBranchId, sales_branch_id: salesBranchId, due_date: quote.due_date,
          notes: `Converted from quotation ${quote.quote_number}`, lines,
          delivery_required: quote.delivery_required, delivery_cost: quote.delivery_cost, delivery_address: quote.delivery_address,
          pickup_required: quote.pickup_required, pickup_cost: quote.pickup_cost, pickup_address: quote.pickup_address,
          operator_required: quote.operator_required, operator_fee: quote.operator_fee,
          discount_amount: quote.discount_amount, rate_plan: quote.rate_plan, fx,
        });
        await tx.execute({ sql: 'UPDATE quotations SET status = ?, converted_to_agreement_id = ? WHERE id = ?', args: ['converted', agreementId, quote.id] });
        // A quote made from a CRM lead: the lead is won once it's a rental.
        if (quote.lead_id) await tx.execute({ sql: "UPDATE crm_leads SET status = 'won', updated_at = datetime('now') WHERE id = ? AND status NOT IN ('won','lost')", args: [quote.lead_id] });
        await tx.commit();
        committed = true;

        const { rows: [agreement] } = await db.execute({ sql: 'SELECT * FROM rental_agreements WHERE id = ?', args: [agreementId] });
        const { rows: agItems } = await db.execute({ sql: 'SELECT * FROM rental_agreement_items WHERE agreement_id = ?', args: [agreementId] });
        agreement.items = agItems;
        return res.status(201).json(agreement);
      } catch(e) {
        // Once committed, the pending agreement is saved — rolling back a
        // closed transaction throws and would crash the process (unhandled
        // rejection), so only roll back if the commit itself never happened.
        if (!committed) await tx.rollback();
        return res.status(committed ? 500 : 400).json({ error: e.message });
      }
    }

    // Each rental line must still be held — its hold may have been cancelled
    // from the Rentals screen since approval.
    const holdNumbers = {};
    for (const item of items.filter(i => i.is_rental_line)) {
      const { rows: [ag] } = item.rental_agreement_id
        ? await db.execute({ sql: 'SELECT agreement_number, status FROM rental_agreements WHERE id = ?', args: [item.rental_agreement_id] })
        : { rows: [] };
      if (!ag || ag.status !== 'pending') {
        return res.status(400).json({ error: `The rental hold for "${item.product_name}" is no longer in place. Send the project back to Draft and approve it again to re-hold the item.` });
      }
      holdNumbers[item.id] = ag.agreement_number;
    }

    const hold_number = 'HOLD-' + Date.now();

    const convTx = await db.transaction('write');
    let committed = false;
    try {
      const result = await convTx.execute({ sql: 'INSERT INTO transactions (transaction_number,customer_id,employee_id,created_by,branch_id,subtotal,tax_amount,discount_amount,total,payment_method,status,amount_tendered,change_amount,notes,po_number,currency,exchange_rate,ship_to) VALUES (?,?,?,?,?,?,?,?,?,?,?,0,0,?,?,?,?,?)', args: [hold_number, quote.customer_id, employee_id||quote.employee_id||1, quote.original_employee_id||quote.employee_id||null, branch_id||quote.branch_id||null, quote.subtotal, quote.tax_amount, quote.discount_amount, quote.total, 'hold', 'hold', `Converted from quotation ${quote.quote_number}`, quote.po_number || null, fx ? fx.currency : null, fx ? fx.exchange_rate : null, quote.ship_to || null] });
      const txId = Number(result.lastInsertRowid);

      for (const item of items) {
        // A rental line goes on the invoice as a custom (no product) line so
        // the sale doesn't touch the rental fleet's stock — the item itself
        // goes out through its rental agreement.
        const isRental = !!item.is_rental_line;
        const sale = quoteLineForSale(item, quote);
        const name = isRental && !item.is_mandatory ? `${item.product_name} — ${holdNumbers[item.id]}` : sale.name;
        await convTx.execute({ sql: 'INSERT INTO transaction_items (transaction_id,product_id,product_name,sku,quantity,unit_price,discount_amount,tax_amount,total,serial_number,sell_unit,units_per,uom_id,is_comment,is_delivery) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', args: [txId, isRental ? null : item.product_id, name, isRental ? 'RENTAL' : (item.sku || ''), sale.quantity, sale.unit_price, sale.packed ? 0 : item.discount_amount, item.tax_amount, item.total, item.serial_number || null, isRental || sale.packed ? null : (item.sell_unit || null), isRental ? 1 : (item.units_per || 1), isRental ? null : (item.uom_id ?? null), item.is_comment ? 1 : 0, item.is_delivery ? 1 : 0] });
      }

      await convTx.execute({ sql: 'UPDATE quotations SET status = ?, converted_to_tx = ? WHERE id = ?', args: ['converted', txId, quote.id] });
      await convTx.commit();
      committed = true;

      const { rows: [savedTx] } = await db.execute({ sql: `SELECT t.*, c.first_name || ' ' || c.last_name as customer_name FROM transactions t LEFT JOIN customers c ON t.customer_id = c.id WHERE t.id = ?`, args: [txId] });
      const { rows: txItems } = await db.execute({ sql: 'SELECT * FROM transaction_items WHERE transaction_id = ?', args: [txId] });
      savedTx.items = txItems;

      // Converting straight to an invoice (skipping an explicit "Accept") is
      // still the customer saying yes — make sure any Q items/shortfalls get flagged.
      await processQuoteAcceptance(quote);
      res.status(201).json(savedTx);
    } catch(e) {
      // Once committed, the hold is saved — rolling back a closed transaction
      // throws and would crash the process (unhandled rejection), so only
      // roll back if the commit itself never happened.
      if (!committed) await convTx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Attachments ──────────────────────────────────────────────
// Supporting documents (customer PO, supplier quote, drawings/specs) on any
// quotation, Special Projects included. Mirrors the PO attachment routes in
// routes/purchase-orders.js. On a Special Project, viewing/downloading
// follows the same rule as GET /:id (special_projects or
// special_projects_approve); adding/removing needs special_projects.

const localUploadDir = path.join(__dirname, '../uploads/quote-attachments');
const QUOTE_DOC_TYPES = ['customer_po', 'supplier_quotation', 'specification', 'other'];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['application/pdf','image/jpeg','image/png','image/gif','image/webp',
      'application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'text/plain'];
    cb(null, allowed.includes(file.mimetype));
  },
});

// Loads the quote and enforces Special Project visibility/edit rights.
// Sends the error response itself and returns null when access is denied.
async function quoteForAttachments(req, res, write) {
  const { rows: [quote] } = await db.execute({ sql: 'SELECT id, quote_type FROM quotations WHERE id = ?', args: [req.params.id] });
  if (!quote) { res.status(404).json({ error: 'Not found' }); return null; }
  if (quote.quote_type === 'special_project') {
    if (!canSeeSpecialProjects(req)) { res.status(403).json({ error: 'Missing permission: special_projects' }); return null; }
    if (write && !can(req.employee && req.employee.permissions, 'special_projects')) { res.status(403).json({ error: 'Missing permission: special_projects' }); return null; }
  }
  return quote;
}

router.get('/:id/attachments', async (req, res) => {
  try {
    if (!await quoteForAttachments(req, res, false)) return;
    const { rows } = await db.execute({ sql: `SELECT qa.*, e.first_name || ' ' || e.last_name as uploaded_by_name FROM quote_attachments qa LEFT JOIN employees e ON qa.uploaded_by = e.id WHERE qa.quote_id = ? ORDER BY qa.uploaded_at DESC`, args: [req.params.id] });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/:id/attachments', (req, res, next) => {
  // Surface multer's size-limit error as a 400 instead of Express's HTML 500.
  upload.single('file')(req, res, err => err ? res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File is larger than 20 MB' : err.message }) : next());
}, async (req, res) => {
  try {
    const quote = await quoteForAttachments(req, res, true);
    if (!quote) return;
    if (!req.file) return res.status(400).json({ error: 'No file uploaded or file type not allowed' });
    const docType = QUOTE_DOC_TYPES.includes(req.body.document_type) ? req.body.document_type : 'other';

    const cloudResult = await cloudUpload(req.file.buffer, {
      folder: 'pos-system/quote-attachments',
      public_id: `${Date.now()}-${Math.round(Math.random() * 1e6)}`,
      resource_type: 'auto',
    });

    let storedName;
    if (cloudResult) {
      storedName = cloudResult.secure_url;
    } else {
      fs.mkdirSync(localUploadDir, { recursive: true });
      const unique = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
      storedName = `${unique}${path.extname(req.file.originalname)}`;
      fs.writeFileSync(path.join(localUploadDir, storedName), req.file.buffer);
    }

    const result = await db.execute({ sql: 'INSERT INTO quote_attachments (quote_id, document_type, original_name, stored_name, mime_type, file_size, uploaded_by) VALUES (?,?,?,?,?,?,?)', args: [quote.id, docType, req.file.originalname, storedName, req.file.mimetype, req.file.size, (req.employee && req.employee.id) || null] });
    const { rows: [row] } = await db.execute({ sql: `SELECT qa.*, e.first_name || ' ' || e.last_name as uploaded_by_name FROM quote_attachments qa LEFT JOIN employees e ON qa.uploaded_by = e.id WHERE qa.id = ?`, args: [Number(result.lastInsertRowid)] });
    res.status(201).json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/:id/attachments/:aid/download', async (req, res) => {
  try {
    if (!await quoteForAttachments(req, res, false)) return;
    const { rows: [att] } = await db.execute({ sql: 'SELECT * FROM quote_attachments WHERE id = ? AND quote_id = ?', args: [req.params.aid, req.params.id] });
    if (!att) return res.status(404).json({ error: 'Not found' });
    if (att.stored_name.startsWith('https://')) {
      // Cloud file — redirect with fl_attachment to force browser download
      return res.redirect(att.stored_name.replace('/upload/', '/upload/fl_attachment/'));
    }
    const filePath = path.join(localUploadDir, att.stored_name);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File missing on server' });
    res.setHeader('Content-Type', att.mime_type || 'application/octet-stream');
    res.attachment(att.original_name);
    res.sendFile(filePath);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Delete a quote (quotations_delete; a Special Project also needs
// special_projects). Only while nothing has come of it: not converted (to a
// POS hold/sale or a rental agreement), no live purchase request/PO line or
// branch transfer raised from it, and no rental agreement beyond the pending
// holds a Special Project approval makes — those are released. A JSON
// snapshot goes in deleted_documents, which also keeps the number from being
// reissued.
router.delete('/:id', requirePermission('quotations_delete'), async (req, res) => {
  try {
    const { rows: [q] } = await db.execute({ sql: 'SELECT * FROM quotations WHERE id = ?', args: [req.params.id] });
    if (!q) return res.status(404).json({ error: 'Quotation not found' });
    if (q.quote_type === 'special_project' && !req.apiKey && !can(req.employee && req.employee.permissions, 'special_projects')) return res.status(403).json({ error: 'Missing permission: special_projects' });
    if (q.status === 'converted' || q.converted_to_tx || q.converted_to_agreement_id) {
      return res.status(400).json({ error: `${q.quote_number} has been converted, so it can't be deleted` });
    }
    const { rows: [pr] } = await db.execute({
      sql: `SELECT pr.pr_number FROM purchase_requests pr WHERE pr.id IN (
              SELECT qi.purchase_request_id FROM quotation_items qi WHERE qi.quote_id = ?
              UNION SELECT pri.pr_id FROM purchase_request_items pri JOIN quotation_items qi ON qi.id = pri.quotation_item_id WHERE qi.quote_id = ?
              UNION SELECT pri.pr_id FROM quotation_item_sources qis JOIN quotation_items qi ON qi.id = qis.quotation_item_id
                JOIN purchase_request_items pri ON pri.id = qis.purchase_request_item_id WHERE qi.quote_id = ?) LIMIT 1`,
      args: [q.id, q.id, q.id],
    });
    if (pr) return res.status(400).json({ error: `Purchase request ${pr.pr_number} was raised from ${q.quote_number} — delete or cancel it first` });
    const { rows: [po] } = await db.execute({
      sql: `SELECT po.po_number FROM purchase_order_items poi JOIN purchase_orders po ON po.id = poi.po_id JOIN quotation_items qi ON qi.id = poi.quotation_item_id
            WHERE qi.quote_id = ? AND po.status != 'cancelled' LIMIT 1`,
      args: [q.id],
    });
    if (po) return res.status(400).json({ error: `Purchase order ${po.po_number} has lines from ${q.quote_number} — delete or cancel it first` });
    const { rows: [transfer] } = await db.execute({
      sql: `SELECT transfer_number FROM branch_transfers WHERE status != 'cancelled' AND (quote_id = ?
              OR id IN (SELECT qis.transfer_id FROM quotation_item_sources qis JOIN quotation_items qi ON qi.id = qis.quotation_item_id WHERE qi.quote_id = ?)) LIMIT 1`,
      args: [q.id, q.id],
    });
    if (transfer) return res.status(400).json({ error: `Transfer ${transfer.transfer_number} was raised for ${q.quote_number} — cancel it first` });
    const { rows: [agreement] } = await db.execute({ sql: "SELECT agreement_number FROM rental_agreements WHERE quotation_id = ? AND status NOT IN ('pending', 'cancelled') LIMIT 1", args: [q.id] });
    if (agreement) return res.status(400).json({ error: `Rental agreement ${agreement.agreement_number} came from ${q.quote_number}, so it can't be deleted` });

    const { rows: items } = await db.execute({ sql: 'SELECT * FROM quotation_items WHERE quote_id = ? ORDER BY id', args: [q.id] });
    const { rows: atts } = await db.execute({ sql: 'SELECT * FROM quote_attachments WHERE quote_id = ?', args: [q.id] });
    const tx = await db.transaction('write');
    let committed = false;
    try {
      await tx.execute({ sql: 'INSERT INTO deleted_documents (doc_table, doc_id, doc_number, snapshot, deleted_by) VALUES (?, ?, ?, ?, ?)',
        args: ['quotations', q.id, q.quote_number, JSON.stringify({ ...q, items, attachments: atts }), req.employee?.id ?? null] });
      await releaseSpecialProjectRentals(tx, q.id, `Quotation ${q.quote_number} deleted`, req.employee && req.employee.id);
      // Cancelled links go; their records stay.
      await tx.execute({ sql: 'UPDATE rental_agreements SET quotation_id = NULL WHERE quotation_id = ?', args: [q.id] });
      await tx.execute({ sql: 'UPDATE branch_transfers SET quote_id = NULL WHERE quote_id = ?', args: [q.id] });
      await tx.execute({ sql: 'UPDATE crm_opportunities SET quote_id = NULL WHERE quote_id = ?', args: [q.id] });
      await tx.execute({ sql: 'UPDATE purchase_order_items SET quotation_item_id = NULL WHERE quotation_item_id IN (SELECT id FROM quotation_items WHERE quote_id = ?)', args: [q.id] });
      await tx.execute({ sql: 'UPDATE purchase_request_items SET quotation_item_id = NULL WHERE quotation_item_id IN (SELECT id FROM quotation_items WHERE quote_id = ?)', args: [q.id] });
      await tx.execute({ sql: 'DELETE FROM quotation_item_sources WHERE quotation_item_id IN (SELECT id FROM quotation_items WHERE quote_id = ?)', args: [q.id] });
      await tx.execute({ sql: 'DELETE FROM quote_attachments WHERE quote_id = ?', args: [q.id] });
      // Accessory lines point at their parent line, so they go first.
      await tx.execute({ sql: 'DELETE FROM quotation_items WHERE quote_id = ? AND parent_item_id IS NOT NULL', args: [q.id] });
      await tx.execute({ sql: 'DELETE FROM quotation_items WHERE quote_id = ?', args: [q.id] });
      await tx.execute({ sql: 'DELETE FROM quotations WHERE id = ?', args: [q.id] });
      await tx.commit();
      committed = true;
    } catch (e) {
      if (!committed) await tx.rollback();
      throw e;
    }
    for (const a of atts) {
      try {
        if (a.stored_name.startsWith('https://')) {
          const resourceType = (a.stored_name.match(/\/(image|raw|video)\/upload\//) || [])[1] || 'raw';
          await cloudDestroy(a.stored_name, resourceType);
        } else if (fs.existsSync(path.join(localUploadDir, a.stored_name))) fs.unlinkSync(path.join(localUploadDir, a.stored_name));
      } catch (e) { /* orphaned file is harmless */ }
    }
    console.log(`[quotations] ${q.quote_number} deleted by employee ${req.employee?.id ?? 'api'}`);
    res.json({ success: true, quote_number: q.quote_number });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id/attachments/:aid', async (req, res) => {
  try {
    if (!await quoteForAttachments(req, res, true)) return;
    const { rows: [att] } = await db.execute({ sql: 'SELECT * FROM quote_attachments WHERE id = ? AND quote_id = ?', args: [req.params.aid, req.params.id] });
    if (!att) return res.status(404).json({ error: 'Not found' });
    if (att.stored_name.startsWith('https://')) {
      // resource_type 'auto' files PDFs/images under image/, Office docs under
      // raw/ — read it back from the URL rather than guessing from the mime.
      const resourceType = (att.stored_name.match(/\/(image|raw|video)\/upload\//) || [])[1] || 'raw';
      await cloudDestroy(att.stored_name, resourceType);
    } else {
      try { if (fs.existsSync(path.join(localUploadDir, att.stored_name))) fs.unlinkSync(path.join(localUploadDir, att.stored_name)); } catch(e) {}
    }
    await db.execute({ sql: 'DELETE FROM quote_attachments WHERE id = ?', args: [att.id] });
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
