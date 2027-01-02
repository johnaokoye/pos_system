const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { onlineRetailBranchId } = require('../lib/websiteBranch');
const { syncBinQty } = require('../lib/binSync');
const { syncToBranch } = require('../lib/stockLots');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { cloudUpload, cloudDestroy } = require('../lib/cloudinary');
const { requireAuth, requirePermission, requireAnyPermission, can, canSeeInventoryCost, hidesProductCost } = require('../lib/permissions');
const { getOutstandingQty, getOutOfServiceQty } = require('../lib/rentalAvailability');
const { mergeProducts } = require('../lib/productMerge');
const { HAS_ISSUE_SQL, ISSUE_LABEL_SQL, csvEscape, rowsToCsv } = require('../lib/productIssues');
const { getSetting } = require('../lib/settings');
const { storeToday, storeOffsetModifier } = require('../lib/storeTime');
const { layawayRules, layawayEligibleSql } = require('../lib/layawayEligibility');
const { EACH, unitsByProduct, unitLabel, productUnits } = require('../lib/units');

// CSV cells for money/quantity fields often carry currency symbols, thousands
// separators, or stray whitespace (e.g. "$15.00", "1,000") — bare parseFloat/
// parseInt chokes on the leading non-numeric char and returns NaN, which then
// silently collapses to a field's `|| 0` fallback (the value just vanishes,
// no error surfaced). Strip everything except digits/decimal point/minus
// before parsing so real amounts survive round-tripping through a CSV.
const parseNum = v => {
  if (v == null || v === '') return NaN;
  const cleaned = String(v).replace(/[^0-9.\-]/g, '');
  return cleaned === '' || cleaned === '-' ? NaN : parseFloat(cleaned);
};

// Rental accessories can be stocked at several branches at once; regular
// rental items live at exactly one (see PUT /:id's single-branch move).
// branch_inventory holds each location's count and products.stock_qty is
// kept as their sum. A location's count can't go below the units still out
// on rental or held out of service there — those still belong to its stock.
// Throws a user-facing Error naming the branch.
async function setAccessoryBranchQty(executor, productId, branchId, qty, minStock) {
  const held = (await getOutstandingQty(executor, productId, branchId)) + (await getOutOfServiceQty(executor, productId, branchId));
  if (qty < held) {
    const { rows: [b] } = await executor.execute({ sql: 'SELECT name FROM branches WHERE id = ?', args: [branchId] });
    throw new Error(`${b ? b.name : 'That location'} has ${held} unit(s) out on rental or held out of service — its count can't be set below ${held}`);
  }
  if (qty > 0) {
    await executor.execute({
      sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock) VALUES (?, ?, ?, ?)
            ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = ?, updated_at = CURRENT_TIMESTAMP`,
      args: [productId, branchId, qty, minStock, qty],
    });
  } else {
    await executor.execute({ sql: 'DELETE FROM branch_inventory WHERE product_id = ? AND branch_id = ?', args: [productId, branchId] });
  }
}

async function syncAccessoryTotal(executor, productId) {
  await executor.execute({ sql: 'UPDATE products SET stock_qty = COALESCE((SELECT SUM(stock_qty) FROM branch_inventory WHERE product_id = ?), 0) WHERE id = ?', args: [productId, productId] });
}

// [{ branch_id, branch_name, stock_qty }] for one accessory, by branch name.
// "All Branches" stock is the sum of the branch counts — products.stock_qty
// drifts from it (older edits and no-branch adjustments only touched the
// global column). An item that isn't at any branch yet (a fresh CSV import)
// still shows the global figure. No-branch lists select BRANCH_TOTAL_SQL as
// branch_total_qty and run applyBranchTotal on each row; the old column is
// kept as global_stock_qty.
const BRANCH_TOTAL_SQL = '(SELECT SUM(bt.stock_qty) FROM branch_inventory bt WHERE bt.product_id = p.id)';
function applyBranchTotal(row) {
  row.global_stock_qty = row.stock_qty;
  if (row.branch_total_qty != null) row.stock_qty = row.branch_total_qty;
  delete row.branch_total_qty;
}

async function accessoryBranchStock(executor, productId) {
  const { rows } = await executor.execute({ sql: 'SELECT bi.branch_id, b.name AS branch_name, b.active, bi.stock_qty FROM branch_inventory bi JOIN branches b ON b.id = bi.branch_id WHERE bi.product_id = ? ORDER BY b.name', args: [productId] });
  return rows.map(r => ({ branch_id: r.branch_id, branch_name: r.branch_name, stock_qty: r.stock_qty, active: r.active ? 1 : 0 }));
}

// Product images are named after the SKU (both the upload route below and the
// folder-scan endpoint), but a SKU can contain characters that aren't safe in
// a filename or a Cloudinary public_id (seen in real data: "/", spaces) — so
// anything outside this set collapses to "_". Kept case-sensitive on purpose:
// the scan endpoint matches case-insensitively so "abc123.jpg" still finds
// SKU "ABC123", but this is what a *new* upload actually writes to disk.
const sanitizeSkuForFilename = sku => String(sku).trim().replace(/[^A-Za-z0-9_.-]/g, '_');

// POST/PUT/DELETE on /products are shared by three frontend forms (Inventory,
// Services, Rentals), but a product's *type* determines the one permission
// that should actually govern it — a Manager with general `inventory` access
// must NOT be able to edit rental items via this shared endpoint just because
// `rentals_manage_items` is unchecked for their group. `isRental`/`isService`
// reflect the row as it will exist after the write (existing DB state OR'd
// with the incoming payload, so toggling a plain item into a rental item is
// still gated by rentals_manage_items).
function requiredProductPermission(isRental, isService, action) {
  if (isRental) return 'rentals_manage_items';
  if (isService) return 'services';
  return `inventory_${action}`;
}

// Takes cost off what the product routes return (see hidesProductCost).
function withoutCost(req, rows) {
  if (hidesProductCost(req)) for (const r of rows) { delete r.cost; delete r.last_cost; }
}

// Rental items' Acquisition Date / Last Cost — written only when the body
// carries them (PUT overwrites every other column, and older callers would
// otherwise wipe them). Check first, then save once the row is written.
function acquisitionFieldsError(body) {
  if ('acquisition_date' in body && body.acquisition_date) {
    const d = String(body.acquisition_date).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return 'Acquisition date must be YYYY-MM-DD';
    if (d > storeToday()) return "Acquisition date can't be in the future";
  }
  if ('last_cost' in body && body.last_cost !== '' && body.last_cost != null && !(Number(body.last_cost) >= 0)) return 'Last cost must be 0 or more';
  return null;
}
async function saveAcquisitionFields(productId, body) {
  const sets = [], args = [];
  if ('acquisition_date' in body) { sets.push('acquisition_date = ?'); args.push(body.acquisition_date ? String(body.acquisition_date).trim() : null); }
  if ('last_cost' in body) { sets.push('last_cost = ?'); args.push(body.last_cost === '' || body.last_cost == null ? null : Number(body.last_cost)); }
  if (sets.length) await db.execute({ sql: `UPDATE products SET ${sets.join(', ')} WHERE id = ?`, args: [...args, productId] });
}

// CSV exports are on the Retail Inventory screen, so its own rule applies.
const exportHidesCost = req => !req.apiKey && !canSeeInventoryCost(req.employee?.permissions);

function requireProductPermission(isRental, isService, action) {
  return (req, res, next) => {
    if (req.apiKey) return next();
    if (!req.employee) return res.status(401).json({ error: 'Authentication required' });
    const key = requiredProductPermission(isRental, isService, action);
    if (!can(req.employee.permissions, key)) {
      return res.status(403).json({ error: `Missing permission: ${key}` });
    }
    next();
  };
}

// Same idea as requireProductPermission above, but for routes keyed by
// :id with no is_rental/is_service in the body (image upload/delete) — looks
// the product's type up first so a rentals-only staffer (rentals_manage_items
// but not inventory) can manage a rental item's photo without also being
// granted the broader Inventory permission.
async function requireImagePermission(req, res, next) {
  if (req.apiKey) return next();
  if (!req.employee) return res.status(401).json({ error: 'Authentication required' });
  try {
    const { rows: [product] } = await db.execute({ sql: 'SELECT is_rental, is_service FROM products WHERE id = ?', args: [req.params.id] });
    if (!product) return res.status(404).json({ error: 'Product not found' });
    // Saving a new product uploads its photo straight after, so Add counts too.
    const keys = product.is_rental || product.is_service
      ? [requiredProductPermission(!!product.is_rental, !!product.is_service)]
      : ['inventory_add', 'inventory_edit'];
    if (!keys.some(key => can(req.employee.permissions, key))) {
      return res.status(403).json({ error: `Missing permission: ${keys.join(' or ')}` });
    }
    next();
  } catch(e) { res.status(500).json({ error: e.message }); }
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
});

// requireAuth only — the product catalog is used everywhere (POS, inventory,
// services, rentals, PO/transfer forms, ecommerce API key), not just the
// Inventory management screen.
// GET all products
// Supplier-owned (consignment) stock on hand per item — at the branch on the
// branch-scoped list (matched on its branches JOIN, so no extra ?), else
// every branch. Retail Inventory shows it as a badge.
const consignmentQtyExpr = (branchScoped) => `(SELECT COALESCE(SUM(l.qty_on_hand), 0) FROM stock_lots l
  WHERE l.product_id = p.id AND l.owner = 'consignment' AND l.qty_on_hand > 0${branchScoped ? ' AND l.branch_id = b.id' : ''}) as consignment_qty`;
// ?consignment=1 → only items with supplier-owned stock on hand (at the
// branch when one is given), 0 → only items with none.
function consignmentFilter(consignment, branchId, params) {
  if (consignment !== '1' && consignment !== '0') return '';
  let sub = `SELECT 1 FROM stock_lots l WHERE l.product_id = p.id AND l.owner = 'consignment' AND l.qty_on_hand > 0`;
  if (branchId) { sub += ' AND l.branch_id = ?'; params.push(branchId); }
  return ` AND ${consignment === '1' ? '' : 'NOT '}EXISTS (${sub})`;
}

router.get('/', requireAuth, async (req, res) => {
  try {
    const { search, category, brand, active, low_stock, branch_id, supplier_id, is_service, is_rental, is_accessory, is_layaway_eligible, is_non_inventory, online, for_sale, consignment } = req.query;
    const params = [];
    let sql;

    if (online === '1' || online === 'true') {
      const syncBranchId = await onlineRetailBranchId(db);
      const onlineParams = [];
      let stockExpr, joinClause = '';
      if (syncBranchId) {
        joinClause = ` LEFT JOIN branch_inventory bi ON p.id = bi.product_id AND bi.branch_id = ?`;
        onlineParams.push(syncBranchId);
        stockExpr = `CASE WHEN p.web_allotment IS NOT NULL THEN MIN(COALESCE(bi.stock_qty, 0), p.web_allotment) ELSE COALESCE(bi.stock_qty, 0) END`;
      } else {
        stockExpr = `CASE WHEN p.web_allotment IS NOT NULL THEN MIN(COALESCE(p.stock_qty, 0), p.web_allotment) ELSE COALESCE(p.stock_qty, 0) END`;
      }
      let onlineSql = `SELECT p.id, p.sku, p.name, p.description, p.long_description, p.category_id, p.price, p.cost,
        p.tax_rate, p.active, p.image_path, p.is_service, p.unit, p.is_rental,
        p.online_available, p.web_allotment, p.stock_qty as global_stock_qty,
        ${stockExpr} as stock_qty,
        c.name as category_name,
        (SELECT COUNT(*) FROM product_variations WHERE product_id = p.id AND active = 1) as has_variations
        FROM products p
        LEFT JOIN categories c ON p.category_id = c.id${joinClause}
        WHERE p.active = 1 AND p.online_available = 1`;
      if (search) { onlineSql += ` AND (p.name LIKE ? OR p.sku LIKE ?)`; onlineParams.push(`%${search}%`, `%${search}%`); }
      if (category) { onlineSql += ` AND p.category_id = ?`; onlineParams.push(category); }
      // Lets a storefront exclude (or isolate) rental items from the general
      // online feed — added because rentals carry their own rate fields this
      // slim SELECT doesn't project, so they need a dedicated online query.
      if (is_rental !== undefined) { onlineSql += ` AND p.is_rental = ?`; onlineParams.push(is_rental === '1' || is_rental === 'true' ? 1 : 0); }
      onlineSql += ` ORDER BY p.name`;
      const { rows: onlineRows } = await db.execute({ sql: onlineSql, args: onlineParams });
      withoutCost(req, onlineRows);
      return res.json(onlineRows);
    }

    // Outstanding rental qty is scoped to the requested branch when one is given
    // (matching the branch-specific stock_qty below), otherwise it's global —
    // kept in sync with lib/rentalAvailability.js's getOutstandingQty() (same
    // status list, including 'pending' — a held-for-checkout agreement
    // reserves the unit same as an active one).
    //
    // Units held out of service (lib/rentalAvailability.js's
    // getOutOfServiceQty) are folded into rental_outstanding_qty too — every
    // picker computes "available" as stock_qty - rental_outstanding_qty, and a
    // faulty unit is no more rentable than one that's out on hire. They're
    // also returned on their own as rental_out_of_service_qty. The
    // branch-scoped variant matches on the branches JOIN (b.id) rather than
    // binding another ?, so the param order below is unchanged.
    const outOfServiceExpr = (branchScoped) => `(SELECT COALESCE(SUM(ros.quantity),0) FROM rental_out_of_service ros
        WHERE ros.product_id = p.id AND ros.returned_to_service_at IS NULL${branchScoped ? ' AND ros.branch_id = b.id' : ''})`;
    const rentalOutstandingExpr = (branchScoped) => `((SELECT COALESCE(SUM(rai.quantity - rai.quantity_returned),0)
        FROM rental_agreement_items rai JOIN rental_agreements ra ON rai.agreement_id = ra.id
        WHERE rai.product_id = p.id AND ra.status IN ('active', 'pending', 'awaiting_issue')${branchScoped ? ' AND ra.branch_id = ?' : ''}) + ${outOfServiceExpr(branchScoped)}) as rental_outstanding_qty,
        ${outOfServiceExpr(branchScoped)} as rental_out_of_service_qty`;

    if (branch_id) {
      // price is recalculated against the branch's price_tier_percent (a
      // positive or negative % set on the branch) — every consumer of this
      // branch-scoped query (POS cart, quote line default, etc.) reads
      // `price` as-is and gets the tiered value automatically. list_price is
      // the untouched base price, kept for anywhere that wants it.
      sql = `SELECT p.id, p.sku, p.barcode, p.name, p.description, p.category_id, p.price as list_price,
        MAX(0, ROUND(p.price * (1 + COALESCE(b.price_tier_percent,0)/100.0), 2)) as price,
        p.base_unit_id, COALESCE(b.price_tier_percent, 0) as price_tier_percent,
        p.cost, p.tax_rate, p.active, p.created_at, p.supplier_id, p.image_path, p.is_service, p.unit, p.brand,
        p.is_rental, p.rental_rate_type, p.rental_rate, p.rental_deposit, p.rental_late_fee_rate, p.replacement_value,
        p.rental_classification, p.rental_weekly_rate, p.rental_monthly_rate, p.rental_hourly_rate, p.rental_allow_sale, p.is_accessory, p.is_layaway_eligible, p.is_non_inventory,
        COALESCE(bi.stock_qty, 0) as stock_qty,
        COALESCE(bi.min_stock, p.min_stock) as min_stock,
        p.stock_qty as global_stock_qty,
        c.name as category_name,
        (SELECT COUNT(*) FROM product_variations WHERE product_id = p.id AND active = 1) as has_variations,
        p.merged_into_product_id,
        (SELECT sku FROM products mp WHERE mp.id = p.merged_into_product_id) as merged_into_sku,
        ${rentalOutstandingExpr(true)},
        ${consignmentQtyExpr(true)}
        FROM products p
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN branch_inventory bi ON p.id = bi.product_id AND bi.branch_id = ?
        LEFT JOIN branches b ON b.id = ?
        WHERE 1=1`;
      params.push(branch_id); // for rentalOutstandingExpr's ra.branch_id = ?
      params.push(branch_id); // for the branch_inventory JOIN's bi.branch_id = ?
      params.push(branch_id); // for the branches JOIN's b.id = ? (price tier)
    } else {
      sql = `SELECT p.*, c.name as category_name, (SELECT COUNT(*) FROM product_variations WHERE product_id = p.id AND active = 1) as has_variations, ${rentalOutstandingExpr(false)},
        (SELECT bi.branch_id FROM branch_inventory bi WHERE bi.product_id = p.id LIMIT 1) as assigned_branch_id,
        (SELECT b.name FROM branch_inventory bi JOIN branches b ON bi.branch_id = b.id WHERE bi.product_id = p.id LIMIT 1) as assigned_branch_name,
        CASE WHEN p.is_rental = 1 AND p.is_accessory = 1 THEN (SELECT json_group_array(json_object('branch_id', bi.branch_id, 'branch_name', b.name, 'stock_qty', bi.stock_qty))
          FROM branch_inventory bi JOIN branches b ON bi.branch_id = b.id WHERE bi.product_id = p.id) END as branch_stock,
        (SELECT sku FROM products mp WHERE mp.id = p.merged_into_product_id) as merged_into_sku,
        ${BRANCH_TOTAL_SQL} as branch_total_qty,
        ${consignmentQtyExpr(false)}
        FROM products p LEFT JOIN categories c ON p.category_id = c.id WHERE 1=1`;
    }

    if (search) {
      sql += ` AND (p.name LIKE ? OR p.sku LIKE ? OR p.barcode LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (category) { sql += ` AND p.category_id = ?`; params.push(category); }
    if (brand) { sql += ` AND p.brand = ?`; params.push(brand); }
    // supplier_id=none → items with no supplier on the product form.
    if (supplier_id === 'none') sql += ` AND p.supplier_id IS NULL`;
    else if (supplier_id) { sql += ` AND p.supplier_id = ?`; params.push(supplier_id); }
    if (active !== undefined) { sql += ` AND p.active = ?`; params.push(active); }
    if (is_service !== undefined) { sql += ` AND p.is_service = ?`; params.push(is_service); }
    if (is_rental !== undefined) { sql += ` AND p.is_rental = ?`; params.push(is_rental); }
    // Used by pickers that sell/quote retail items (POS, Quotations) instead
    // of the blanket is_rental=0 they used to send — lets through a rental
    // item too, but only once it's been explicitly flagged sellable on its
    // own item form. Ignored if is_rental was passed explicitly above (a
    // rental-only or exclude-rentals query means exactly that).
    else if (for_sale === '1' || for_sale === 'true') { sql += ` AND (p.is_rental = 0 OR p.rental_allow_sale = 1)`; }
    if (is_accessory !== undefined) { sql += ` AND p.is_accessory = ?`; params.push(is_accessory); }
    // '1' = can go on layaway under Settings → Layaway (lib/layawayEligibility.js);
    // '0' = the item's own box unticked.
    if (is_layaway_eligible === '1' || is_layaway_eligible === 'true') sql += ` AND ${layawayEligibleSql(await layawayRules(db))}`;
    else if (is_layaway_eligible !== undefined) { sql += ` AND p.is_layaway_eligible = ?`; params.push(is_layaway_eligible); }
    if (is_non_inventory !== undefined) { sql += ` AND p.is_non_inventory = ?`; params.push(is_non_inventory); }
    if (low_stock === 'true') {
      if (branch_id) {
        sql += ` AND COALESCE(bi.stock_qty, p.stock_qty) <= COALESCE(bi.min_stock, p.min_stock)`;
      } else {
        sql += ` AND COALESCE(${BRANCH_TOTAL_SQL}, p.stock_qty) <= p.min_stock`;
      }
    }
    sql += consignmentFilter(consignment, branch_id, params);
    sql += ` ORDER BY p.name`;

    const { rows } = await db.execute({ sql, args: params });
    if (!branch_id) rows.forEach(applyBranchTotal);
    for (const r of rows) if (typeof r.branch_stock === 'string') r.branch_stock = JSON.parse(r.branch_stock).sort((a, b) => a.branch_name.localeCompare(b.branch_name));
    await attachUnits(rows);
    withoutCost(req, rows);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET recent stock movements (adjustments + transfers)
router.get('/movements', requirePermission('inventory'), async (req, res) => {
  try {
    const { branch_id, limit = 50 } = req.query;
    const params = [];
    let adjSql = `SELECT sm.id, sm.created_at, p.name as product_name, p.sku, b.name as branch_name,
      sm.quantity_change, sm.type, sm.reference, sm.reason
      FROM stock_movements sm
      JOIN products p ON sm.product_id = p.id
      LEFT JOIN branches b ON sm.branch_id = b.id WHERE 1=1`;
    if (branch_id) { adjSql += ' AND sm.branch_id = ?'; params.push(branch_id); }
    adjSql += ' ORDER BY sm.created_at DESC LIMIT ?';
    params.push(parseInt(limit));

    const trfParams = [];
    let trfSql = `SELECT ti.id, t.created_at, p.name as product_name, p.sku,
      fb.name as from_branch_name, tb.name as to_branch_name, t.transfer_number,
      ti.quantity_requested, ti.quantity_received, t.status, t.received_at
      FROM branch_transfer_items ti
      JOIN branch_transfers t ON ti.transfer_id = t.id
      JOIN products p ON ti.product_id = p.id
      JOIN branches fb ON t.from_branch_id = fb.id
      JOIN branches tb ON t.to_branch_id = tb.id WHERE 1=1`;
    if (branch_id) { trfSql += ' AND (t.from_branch_id = ? OR t.to_branch_id = ?)'; trfParams.push(branch_id, branch_id); }
    trfSql += ' ORDER BY t.created_at DESC LIMIT ?';
    trfParams.push(parseInt(limit));

    const [{ rows: adjustments }, { rows: transfers }] = await Promise.all([
      db.execute({ sql: adjSql, args: params }),
      db.execute({ sql: trfSql, args: trfParams }),
    ]);
    res.json({ adjustments, transfers });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Non-Inventory Items tab, "Received on purchase orders": typed-in, internal
// use and service PO lines with something received that were never linked to
// an item (so they aren't products and the list above can't show them), with
// the department of the purchase request the PO came from.
const NON_INV_RECEIVED_FROM = `
  FROM purchase_order_items poi
  JOIN purchase_orders po ON po.id = poi.po_id
  LEFT JOIN suppliers s ON s.id = po.supplier_id
  LEFT JOIN branches b ON b.id = po.branch_id
  LEFT JOIN purchase_requests pr ON pr.id = (SELECT MIN(pr2.id) FROM purchase_requests pr2 WHERE pr2.converted_to_po_id = po.id)
  LEFT JOIN employees e ON e.id = pr.employee_id`;
const NON_INV_RECEIVED_WHERE = 'poi.product_id IS NULL AND COALESCE(poi.quantity_received, 0) > 0';
const NON_INV_REQUESTER_SQL = `TRIM(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, ''))`;

// What the filter boxes offer: only values that are on a listed line.
router.get('/non-inventory-received/filters', requireAnyPermission('inventory', 'purchasing'), async (req, res) => {
  try {
    const { rows } = await db.execute(`SELECT DISTINCT NULLIF(TRIM(pr.department), '') AS department, po.branch_id, b.name AS branch_name,
      po.supplier_id, s.name AS supplier_name, pr.employee_id AS requester_id, ${NON_INV_REQUESTER_SQL} AS requester_name
      ${NON_INV_RECEIVED_FROM} WHERE ${NON_INV_RECEIVED_WHERE}`);
    const byName = (x, y) => x.name.localeCompare(y.name, undefined, { sensitivity: 'base' });
    const list = (id, name) => [...new Map(rows.filter(r => r[id] && r[name]).map(r => [r[id], { id: r[id], name: r[name] }])).values()].sort(byName);
    // The same department typed in another case is one choice.
    const departments = [...new Map(rows.filter(r => r.department).map(r => [r.department.toLowerCase(), { name: r.department }])).values()].sort(byName).map(d => d.name);
    res.json({ departments, branches: list('branch_id', 'branch_name'), suppliers: list('supplier_id', 'supplier_name'), requesters: list('requester_id', 'requester_name') });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// `q`: every word must be found somewhere on the line (item, SKU, notes, PO #,
// request #, supplier, department, branch, requester). `department` (name or
// 'none'), `branch_id` (or 'none'), `supplier_id`, `requester_id`, `kind`
// item|service. `start`/`end` (store days, either alone): something on the
// line was received in the range — received_date and quantity_in_range are then
// that range's. A line received before receipts were logged goes by the day its
// PO was fully received (received_date_approx); with neither it has no date and
// a date range leaves it out.
router.get('/non-inventory-received', requireAnyPermission('inventory', 'purchasing'), async (req, res) => {
  try {
    const { department, branch_id, supplier_id, requester_id, kind, start, end } = req.query;
    for (const [v, label] of [[start, 'From'], [end, 'To']]) {
      if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return res.status(400).json({ error: `${label} date must be YYYY-MM-DD` });
    }
    if (start && end && start > end) return res.status(400).json({ error: 'The From date is after the To date' });
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 5000);
    const tz = storeOffsetModifier();

    const where = [NON_INV_RECEIVED_WHERE], args = [];
    for (const word of String(req.query.q || '').trim().split(/\s+/).filter(Boolean).slice(0, 10)) {
      const cols = ['poi.product_name', 'poi.sku', 'poi.notes', 'po.po_number', 's.name', 'pr.pr_number', 'pr.department', 'b.name', NON_INV_REQUESTER_SQL];
      where.push(`(${cols.map(c => `${c} LIKE ?`).join(' OR ')})`);
      args.push(...cols.map(() => `%${word}%`));
    }
    if (department === 'none') where.push(`NULLIF(TRIM(pr.department), '') IS NULL`);
    else if (department) { where.push('TRIM(pr.department) = ? COLLATE NOCASE'); args.push(String(department).trim()); }
    if (branch_id === 'none') where.push('po.branch_id IS NULL');
    else if (branch_id) { where.push('po.branch_id = ?'); args.push(Number(branch_id)); }
    if (supplier_id) { where.push('po.supplier_id = ?'); args.push(Number(supplier_id)); }
    if (requester_id) { where.push('pr.employee_id = ?'); args.push(Number(requester_id)); }
    if (kind === 'service') where.push(`poi.item_type = 'service'`);
    else if (kind === 'item') where.push(`COALESCE(poi.item_type, '') <> 'service'`);

    const from = start || '0000-01-01', to = end || '9999-12-31';
    const dated = start || end;
    const { rows } = await db.execute({ sql: `
      WITH receipts AS (
        SELECT ri.po_item_id, ri.quantity, COALESCE(r.received_date, date(r.received_at, ?)) AS day
        FROM po_receipt_items ri JOIN po_receipts r ON r.id = ri.receipt_id WHERE r.status <> 'reversed'
      ), in_range AS (
        SELECT po_item_id, MAX(day) AS day, SUM(quantity) AS qty FROM receipts WHERE day BETWEEN ? AND ? GROUP BY po_item_id
      ), lines AS (
        SELECT poi.id, poi.po_id, po.po_number, po.status AS po_status, s.name AS supplier_name, b.name AS branch_name,
          pr.id AS pr_id, pr.pr_number, NULLIF(TRIM(pr.department), '') AS department,
          ${NON_INV_REQUESTER_SQL} AS requested_by,
          poi.product_name, poi.sku, CASE WHEN poi.item_type = 'service' THEN 'service' ELSE 'item' END AS kind,
          COALESCE(poi.purchase_unit, 'Each') AS unit, poi.quantity_ordered, poi.quantity_received,
          poi.unit_cost, po.currency, poi.notes, ir.qty AS range_qty,
          CASE WHEN poi.id IN (SELECT po_item_id FROM receipts) THEN ir.day ELSE date(po.received_at, ?) END AS received_date,
          CASE WHEN po.received_at IS NOT NULL AND poi.id NOT IN (SELECT po_item_id FROM receipts) THEN 1 ELSE 0 END AS received_date_approx
        ${NON_INV_RECEIVED_FROM}
        LEFT JOIN in_range ir ON ir.po_item_id = poi.id
        WHERE ${where.join(' AND ')}
      )
      SELECT * FROM lines${dated ? ' WHERE received_date BETWEEN ? AND ?' : ''}
      ORDER BY received_date DESC, po_id DESC, id
      LIMIT ?`, args: [tz, from, to, tz, ...args, ...(dated ? [from, to] : []), limit] });
    const showCost = req.apiKey || canSeeInventoryCost(req.employee?.permissions) || can(req.employee?.permissions, 'purchasing');
    res.json(rows.map(({ range_qty, ...r }) => {
      if (!showCost) delete r.unit_cost;
      return dated ? { ...r, quantity_in_range: range_qty ?? r.quantity_received } : r;
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET export filtered products as CSV
router.get('/export', requirePermission('inventory_export'), async (req, res) => {
  try {
    const { search, category, brand, active, low_stock, branch_id, supplier_id, is_rental, is_service, is_non_inventory, consignment } = req.query;
    const params = [];
    let sql;

    if (branch_id) {
      sql = `SELECT p.id, p.sku, p.barcode, p.name, p.description, p.long_description, p.category_id, p.price, p.cost, p.tax_rate, p.active, p.created_at, p.supplier_id, p.image_path,
        COALESCE(bi.stock_qty, 0) as stock_qty,
        COALESCE(bi.min_stock, p.min_stock) as min_stock,
        p.stock_qty as global_stock_qty,
        c.name as category_name, s.name as supplier_name,
        (SELECT COALESCE(SUM(l.qty_on_hand), 0) FROM stock_lots l WHERE l.product_id = p.id AND l.owner = 'consignment' AND l.qty_on_hand > 0 AND l.branch_id = bi.branch_id) as consignment_qty
        FROM products p
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN suppliers s ON p.supplier_id = s.id
        LEFT JOIN branch_inventory bi ON p.id = bi.product_id AND bi.branch_id = ?
        WHERE 1=1`;
      params.push(branch_id);
    } else {
      sql = `SELECT p.*, c.name as category_name, s.name as supplier_name, ${BRANCH_TOTAL_SQL} as branch_total_qty, ${consignmentQtyExpr(false)}
        FROM products p
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN suppliers s ON p.supplier_id = s.id
        WHERE 1=1`;
    }

    if (search) {
      sql += ` AND (p.name LIKE ? OR p.sku LIKE ? OR p.barcode LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (category) { sql += ` AND p.category_id = ?`; params.push(category); }
    if (brand) { sql += ` AND p.brand = ?`; params.push(brand); }
    // supplier_id=none → items with no supplier on the product form.
    if (supplier_id === 'none') sql += ` AND p.supplier_id IS NULL`;
    else if (supplier_id) { sql += ` AND p.supplier_id = ?`; params.push(supplier_id); }
    if (active !== undefined) { sql += ` AND p.active = ?`; params.push(active); }
    if (is_rental !== undefined) { sql += ` AND p.is_rental = ?`; params.push(is_rental); }
    if (is_service !== undefined) { sql += ` AND p.is_service = ?`; params.push(is_service); }
    if (is_non_inventory !== undefined) { sql += ` AND p.is_non_inventory = ?`; params.push(is_non_inventory); }
    if (low_stock === 'true') {
      if (branch_id) {
        sql += ` AND COALESCE(bi.stock_qty, p.stock_qty) <= COALESCE(bi.min_stock, p.min_stock)`;
      } else {
        sql += ` AND COALESCE(${BRANCH_TOTAL_SQL}, p.stock_qty) <= p.min_stock`;
      }
    }
    sql += consignmentFilter(consignment, branch_id, params);
    sql += ` ORDER BY p.name`;

    const { rows: products } = await db.execute({ sql, args: params });
    if (!branch_id) products.forEach(applyBranchTotal);

    const escape = v => {
      if (v == null) return '';
      const s = String(v);
      return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
    };

    const headers = ['sku','barcode','name','description','long_description','category_name','price','cost','tax_rate','stock_qty','consignment_qty','min_stock','active','supplier_name'].filter(h => h !== 'cost' || !exportHidesCost(req));
    const csvRows = [headers.join(',')];
    for (const p of products) {
      csvRows.push(headers.map(h => escape(p[h])).join(','));
    }

    const timestamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="products_export_${timestamp}.csv"`);
    res.send(csvRows.join('\r\n'));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET export active products with missing/questionable data — zero price
// (flagged worse when cost > 0, since that's an active product that would
// ring up free), negative stock, or no category/supplier/barcode. Same
// checks (lib/productIssues.js) used by the per-import-batch review, but
// scoped to the whole active catalog rather than one import.
router.get('/export/issues', requirePermission('inventory_missing_data'), async (req, res) => {
  try {
    const { rows } = await db.execute({
      sql: `SELECT p.id, p.sku, p.name, p.price, p.cost, p.stock_qty,
        c.name as category_name, s.name as supplier_name, p.barcode,
        ${ISSUE_LABEL_SQL} as issue
        FROM products p
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN suppliers s ON p.supplier_id = s.id
        WHERE p.active = 1 AND ${HAS_ISSUE_SQL}
        ORDER BY p.sku`,
      args: [],
    });
    const csv = rowsToCsv(rows, ['id','sku','name','price','cost','stock_qty','category_name','supplier_name','barcode','issue'].filter(h => h !== 'cost' || !exportHidesCost(req)));
    const timestamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="products_missing_data_${timestamp}.csv"`);
    res.send(csv);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET CSV of retail items whose global products.stock_qty differs from the
// sum of their branch counts — the review list before bringing the global
// column into line. Biggest gaps first; one column per branch. A positive
// difference (global above the branches) may be real stock that was never
// put at a branch, rather than drift.
router.get('/export/stock-mismatches', requirePermission('inventory_edit'), async (req, res) => {
  try {
    const [{ rows }, { rows: branchRows }, { rows: branches }] = await Promise.all([
      db.execute({
        sql: `SELECT p.id, p.sku, p.name, p.active, p.cost, c.name as category_name, p.stock_qty as overall_qty, t.branch_total
          FROM products p
          JOIN (SELECT product_id, SUM(stock_qty) AS branch_total FROM branch_inventory GROUP BY product_id) t ON t.product_id = p.id
          LEFT JOIN categories c ON p.category_id = c.id
          WHERE p.is_rental = 0 AND p.is_service = 0 AND COALESCE(p.is_non_inventory, 0) = 0
            AND p.stock_qty <> t.branch_total
          ORDER BY ABS(p.stock_qty - t.branch_total) DESC, p.sku`,
        args: [],
      }),
      db.execute({ sql: 'SELECT product_id, branch_id, stock_qty FROM branch_inventory', args: [] }),
      db.execute({ sql: 'SELECT id, name FROM branches ORDER BY name', args: [] }),
    ]);
    const byProduct = new Map();
    for (const r of branchRows) {
      if (!byProduct.has(r.product_id)) byProduct.set(r.product_id, new Map());
      byProduct.get(r.product_id).set(r.branch_id, r.stock_qty);
    }
    // Only branches that hold one of these items get a column.
    const ids = new Set(rows.map(r => r.id));
    const used = branches.filter(b => branchRows.some(r => r.branch_id === b.id && ids.has(r.product_id)));
    const cols = ['sku', 'name', 'category_name', 'active', 'overall_qty', 'branch_total', 'difference', 'difference_cost_value', 'note'];
    const out = rows.map(r => {
      const diff = Number(r.overall_qty) - Number(r.branch_total);
      const row = {
        ...r, active: r.active ? 'yes' : 'no', difference: diff,
        difference_cost_value: Math.round(diff * (Number(r.cost) || 0) * 100) / 100,
        note: diff > 0 ? 'Overall is higher - check for stock never put at a branch' : 'Branches hold more than the overall figure',
      };
      for (const b of used) row[`branch_${b.id}`] = byProduct.get(r.id)?.get(b.id) ?? '';
      return row;
    });
    const header = [...cols, ...used.map(b => b.name)];
    const keys = [...cols, ...used.map(b => `branch_${b.id}`)];
    const csv = [header.map(csvEscape).join(','), ...out.map(r => keys.map(k => csvEscape(r[k])).join(','))].join('\n');
    const timestamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="stock_mismatches_${timestamp}.csv"`);
    res.send(csv);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET CSV template for bulk import
router.get('/export/template', requirePermission('inventory_template'), (req, res) => {
  const headers = ['sku','barcode','name','description','long_description','category_name','price','cost','tax_rate','stock_qty','min_stock','active','supplier_name'];
  // long_description is quoted: it's free text that may hold commas, and a
  // quoted cell can also span several lines (the importer keeps them).
  const example = ['PROD-001','0001234567890','Example Product','Product description','"Detailed website copy: features, specs, what\'s included."','Electronics','19.99','9.99','8.5','100','10','1','TechSupply Co'];
  const csv = [headers.join(','), example.join(',')].join('\r\n');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', 'attachment; filename="product_import_template.csv"');
  res.send(csv);
});

// POST import products from CSV rows
// `batch_id` (from POST /product-imports) is optional — when present, every
// row's outcome is logged to product_import_batch_items so the batch can
// later be reviewed (routes/product-imports.js GET /:id) or reversed
// (POST /:id/reverse). 'updated' rows log a full snapshot of the row *before*
// the overwrite (previous_values) since that's the only way Reverse can put
// it back — the UPDATE below doesn't otherwise keep any history.
router.post('/import', requirePermission('inventory_import'), async (req, res) => {
  try {
    const { rows, skip_existing, batch_id, branch_id } = req.body;
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'No rows provided' });

    const { rows: catRows } = await db.execute({ sql: 'SELECT id, name FROM categories', args: [] });
    const { rows: supRows } = await db.execute({ sql: 'SELECT id, name FROM suppliers', args: [] });
    const catMap = Object.fromEntries(catRows.map(c => [c.name.toLowerCase(), c.id]));
    const supMap = Object.fromEntries(supRows.map(s => [s.name.toLowerCase(), s.id]));
    // Company's own configured rate (Settings → Default Tax Rate), not the
    // 8.5 schema/seed default — a row with no tax_rate column/value should
    // pick up what this store actually charges.
    const defaultTaxRate = parseFloat(await getSetting('tax_rate', 8.5)) || 8.5;

    let created = 0, updated = 0, skipped = 0;
    const errors = [];
    const logItem = async (sku, product_id, action, previous_values, error_message) => {
      if (!batch_id) return;
      await db.execute({
        sql: 'INSERT INTO product_import_batch_items (batch_id, product_id, sku, action, previous_values, error_message) VALUES (?,?,?,?,?,?)',
        args: [batch_id, product_id || null, sku || '', action, previous_values ? JSON.stringify(previous_values) : null, error_message || null],
      });
    };

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNum = i + 2;
      const { sku, barcode, name, description, category_name, price, cost, tax_rate, stock_qty, min_stock, active, supplier_name } = row;
      // Only touched when the file actually maps this column — an older
      // export/template without it must not wipe existing website copy.
      const hasLongDesc = Object.prototype.hasOwnProperty.call(row, 'long_description');
      if (!sku || !name) {
        const msg = `Row ${rowNum}: SKU and name are required`;
        errors.push(msg);
        await logItem(sku, null, 'error', null, msg);
        continue;
      }
      const category_id = category_name ? (catMap[category_name.toLowerCase()] ?? null) : null;
      const supplier_id = supplier_name ? (supMap[supplier_name.toLowerCase()] ?? null) : null;
      const qty = parseNum(stock_qty) || 0;
      const minStk = parseNum(min_stock) || 5;
      const vals = [barcode||null, name, description||null, category_id, parseNum(price)||0, parseNum(cost)||0, parseNum(tax_rate)||defaultTaxRate, qty, minStk, active === '' || active == null ? 1 : (parseNum(active) ? 1 : 0), supplier_id];
      try {
        // Retail only: a rental item with the same SKU is a separate item.
        const { rows: [existing] } = await db.execute({ sql: 'SELECT * FROM products WHERE sku = ? AND is_rental = 0', args: [sku] });
        let productId = null;
        if (existing && skip_existing) {
          skipped++;
          await logItem(sku, existing.id, 'skipped', null, null);
        } else if (existing) {
          await db.execute({ sql: 'UPDATE products SET barcode=?,name=?,description=?,category_id=?,price=?,cost=?,tax_rate=?,stock_qty=?,min_stock=?,active=?,supplier_id=? WHERE id=?', args: [...vals, existing.id] });
          if (hasLongDesc) await db.execute({ sql: 'UPDATE products SET long_description = ? WHERE id = ?', args: [row.long_description || null, existing.id] });
          updated++;
          productId = existing.id;
          await logItem(sku, existing.id, 'updated', existing, null);
        } else {
          const result = await db.execute({ sql: 'INSERT INTO products (sku,barcode,name,description,category_id,price,cost,tax_rate,stock_qty,min_stock,active,supplier_id,long_description) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', args: [sku, ...vals, (hasLongDesc && row.long_description) || null] });
          productId = Number(result.lastInsertRowid);
          created++;
          await logItem(sku, productId, 'created', null, null);
        }

        // Optional branch chosen up front for the whole import (see
        // App.importProductsCsv) — a plain import only ever sets the
        // overall stock_qty above, so this additionally upserts that one
        // branch's row to match, the same fix Bulk Assign to Branch applies
        // after the fact. Retail products can legitimately be stocked at
        // several branches (unlike rentals' single-branch model), so this
        // only ever touches the chosen branch's own row — it never removes
        // or overwrites stock the product already has at any other branch.
        if (productId && branch_id) {
          const { rows: [existingBI] } = await db.execute({ sql: 'SELECT stock_qty FROM branch_inventory WHERE product_id = ? AND branch_id = ?', args: [productId, branch_id] });
          await db.execute({
            sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock) VALUES (?,?,?,?)
                  ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = ?, min_stock = ?, updated_at = CURRENT_TIMESTAMP`,
            args: [productId, branch_id, qty, minStk, qty, minStk],
          });
          await syncBinQty(db, productId, branch_id, qty - (existingBI?.stock_qty || 0));
          await syncToBranch(db, { product_id: productId, branch_id, kind: 'import' }); // stock receipts (lib/stockLots.js)
        }
      } catch (e) {
        errors.push(`Row ${rowNum} (${sku}): ${e.message}`);
        await logItem(sku, null, 'error', null, e.message);
      }
    }

    res.json({ created, updated, skipped, errors, total: rows.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET how many active retail products have no branch_inventory row at all —
// the gap a plain CSV import (POST /import above) leaves behind, since it
// only ever writes products.stock_qty. A branch-filtered view (or POS with
// a branch selected) reads branch_inventory, so these show 0 stock
// everywhere until something assigns them to a branch. Shown in the Bulk
// Assign to Branch modal before it runs, and re-checked after so the modal
// can confirm the gap is actually closed.
router.get('/unbranched-count', requirePermission('inventory'), async (req, res) => {
  try {
    const { rows } = await db.execute({
      sql: `SELECT id FROM products
        WHERE active = 1 AND is_service = 0 AND is_rental = 0 AND is_non_inventory = 0
        AND id NOT IN (SELECT product_id FROM branch_inventory)`,
      args: [],
    });
    // ids: lets the frontend batch the actual assignment (see POST below)
    // into chunks for a progress bar instead of one big all-at-once call.
    res.json({ count: rows.length, ids: rows.map(r => r.id) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST bulk-assign unbranched active retail products' current
// products.stock_qty to one branch's branch_inventory — the fix for the gap
// GET /unbranched-count reports. Scoped to products with NO branch_inventory
// row yet; a product already assigned to (or split across) any branch is
// left untouched, same caution PUT /:id's single-branch sync already takes
// — this only ever fills in the gap, never reassigns or overwrites existing
// branch stock.
// `rows` (optional): a specific list of product ids to scope this call to —
// the frontend's progress bar calls this once per batch rather than once for
// everything, so a slow connection doesn't sit on one giant request with no
// feedback. Omitting it processes every eligible product in one call, same
// as before batching existed. Eligibility is always re-checked against this
// same WHERE clause regardless, so a batch is a no-op for anything another
// batch (or something else entirely) already handled since the id list was
// fetched.
router.post('/bulk-assign-branch', requirePermission('inventory_edit'), async (req, res) => {
  try {
    const { branch_id, rows: productIds } = req.body;
    if (!branch_id) return res.status(400).json({ error: 'branch_id is required' });
    const { rows: [branch] } = await db.execute({ sql: 'SELECT id FROM branches WHERE id = ?', args: [branch_id] });
    if (!branch) return res.status(404).json({ error: 'Branch not found' });

    let sql = `SELECT id, stock_qty, min_stock FROM products
      WHERE active = 1 AND is_service = 0 AND is_rental = 0 AND is_non_inventory = 0
      AND id NOT IN (SELECT product_id FROM branch_inventory)`;
    const args = [];
    if (Array.isArray(productIds) && productIds.length) {
      sql += ` AND id IN (${productIds.map(() => '?').join(',')})`;
      args.push(...productIds);
    }
    const { rows: eligible } = await db.execute({ sql, args });

    for (const p of eligible) {
      await db.execute({
        sql: 'INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock) VALUES (?,?,?,?)',
        args: [p.id, branch_id, p.stock_qty || 0, p.min_stock || 5],
      });
      await syncBinQty(db, p.id, branch_id, p.stock_qty || 0);
      await syncToBranch(db, { product_id: p.id, branch_id, kind: 'adjustment' });
    }

    res.json({ assigned: eligible.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET count of active products stocked at a branch (branch_inventory has a
// row for them there) — powers the bulk tax-rate modal's preview before the
// user commits, same pattern as GET /unbranched-count above.
router.get('/branch-count/:branchId', requirePermission('inventory'), async (req, res) => {
  try {
    const { rows: [row] } = await db.execute({
      sql: `SELECT COUNT(*) as c FROM products
        WHERE active = 1 AND id IN (SELECT product_id FROM branch_inventory WHERE branch_id = ?)`,
      args: [req.params.branchId],
    });
    res.json({ count: row.c });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST bulk-overwrite tax_rate on every active product stocked at one
// branch (i.e. it has a branch_inventory row there) — covers retail, rental,
// and non-inventory items alike, since branch_inventory is the one place
// all three record a branch assignment. tax_rate lives on `products`, not
// per-branch, so a product stocked at more than one branch gets its single
// rate overwritten regardless of which of those branches this was run for.
router.post('/bulk-tax-rate', requirePermission('inventory_edit'), async (req, res) => {
  try {
    const { branch_id, tax_rate } = req.body;
    if (!branch_id) return res.status(400).json({ error: 'branch_id is required' });
    const rate = parseFloat(tax_rate);
    if (!Number.isFinite(rate) || rate < 0) return res.status(400).json({ error: 'tax_rate must be a non-negative number' });
    const { rows: [branch] } = await db.execute({ sql: 'SELECT id FROM branches WHERE id = ?', args: [branch_id] });
    if (!branch) return res.status(404).json({ error: 'Branch not found' });

    const result = await db.execute({
      sql: `UPDATE products SET tax_rate = ?
        WHERE active = 1 AND id IN (SELECT product_id FROM branch_inventory WHERE branch_id = ?)`,
      args: [rate, branch_id],
    });

    res.json({ updated: result.rowsAffected ?? 0 });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET count of active rental items a bulk tax-rate change would affect —
// every rental item if branch_id is omitted, or just the ones assigned to
// one branch (a branch_inventory row) if given. Powers the rental-specific
// bulk tax-rate modal's preview, same pattern as GET /branch-count above.
router.get('/rental-tax-count', requirePermission('rentals_manage_items'), async (req, res) => {
  try {
    const { branch_id } = req.query;
    let sql = 'SELECT COUNT(*) as c FROM products WHERE active = 1 AND is_rental = 1';
    const args = [];
    if (branch_id) {
      sql += ' AND id IN (SELECT product_id FROM branch_inventory WHERE branch_id = ?)';
      args.push(branch_id);
    }
    const { rows: [row] } = await db.execute({ sql, args });
    res.json({ count: row.c });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST bulk-overwrite tax_rate on active rental items — scoped to
// is_rental = 1 only (unlike the retail-facing /bulk-tax-rate above, which
// touches whatever's stocked at a branch regardless of type). Unlike that
// one, branch_id is optional here: omit it to update every rental item
// across all branches in one shot, or pass one to scope it to just the
// items currently assigned to that branch (branch_inventory row) — a
// rental item lives at a single branch at a time, so this mirrors exactly
// how the Rental Items screen's own branch filter already reads that
// assignment (assigned_branch_id).
router.post('/bulk-tax-rate-rentals', requirePermission('rentals_manage_items'), async (req, res) => {
  try {
    const { branch_id, tax_rate } = req.body;
    const rate = parseFloat(tax_rate);
    if (!Number.isFinite(rate) || rate < 0) return res.status(400).json({ error: 'tax_rate must be a non-negative number' });

    let sql = 'UPDATE products SET tax_rate = ? WHERE active = 1 AND is_rental = 1';
    const args = [rate];
    if (branch_id) {
      const { rows: [branch] } = await db.execute({ sql: 'SELECT id FROM branches WHERE id = ?', args: [branch_id] });
      if (!branch) return res.status(404).json({ error: 'Branch not found' });
      sql += ' AND id IN (SELECT product_id FROM branch_inventory WHERE branch_id = ?)';
      args.push(branch_id);
    }

    const result = await db.execute({ sql, args });
    res.json({ updated: result.rowsAffected ?? 0 });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET export rental items as CSV — same shared shape/escaping as the general
// product export above, but scoped to is_rental=1 with rental-specific
// columns (rates, classification, replacement value) instead of cost/supplier.
router.get('/export/rentals', requirePermission('rentals_manage_items'), async (req, res) => {
  try {
    // ?sort=equipment|tool puts that classification first (the Rental Items
    // list's Class header sort); otherwise by name.
    const sortClass = ['equipment', 'tool'].includes(req.query.sort) ? req.query.sort : null;
    // ?class=equipment|tool exports only that classification (the list's Class box).
    const onlyClass = ['equipment', 'tool'].includes(req.query.class) ? req.query.class : null;
    // ?q, ?branch (an id or "unassigned") and ?type=accessory|item are the list's
    // other boxes, matched the way App._filterRentalItemsTable does.
    const search = String(req.query.q || '').trim().toLowerCase();
    const branch = String(req.query.branch || '');
    const type = ['accessory', 'item'].includes(req.query.type) ? req.query.type : null;
    const { rows: allRentals } = await db.execute({ sql: `SELECT p.id, p.sku, p.name, p.description, p.long_description, p.model_number, p.size, c.name as category_name,
      (SELECT b.name FROM branch_inventory bi JOIN branches b ON bi.branch_id = b.id WHERE bi.product_id = p.id LIMIT 1) as branch_name,
      (SELECT bi.branch_id FROM branch_inventory bi WHERE bi.product_id = p.id LIMIT 1) as assigned_branch_id,
      p.stock_qty, p.min_stock, p.tax_rate, p.taxable, p.rental_classification,
      p.rental_rate as daily_rate, p.rental_weekly_rate as weekly_rate, p.rental_monthly_rate as monthly_rate, p.rental_hourly_rate as hourly_rate,
      p.replacement_value, p.acquisition_date, p.cost, p.last_cost, p.is_accessory, p.active
      FROM products p LEFT JOIN categories c ON p.category_id = c.id
      WHERE p.is_rental = 1${onlyClass ? " AND COALESCE(p.rental_classification, 'tool') = ?" : ''}
      ORDER BY ${sortClass ? "CASE WHEN COALESCE(p.rental_classification, 'tool') = ? THEN 0 ELSE 1 END, " : ''}p.name`,
      args: [...(onlyClass ? [onlyClass] : []), ...(sortClass ? [sortClass] : [])] });

    const escape = v => {
      if (v == null) return '';
      const s = String(v);
      return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
    };

    // An accessory stocked at several locations gets one row per location
    // (with that location's count), so the file re-imports cleanly.
    const { rows: accStock } = await db.execute({ sql: `SELECT bi.product_id, bi.branch_id, b.name AS branch_name, bi.stock_qty FROM branch_inventory bi
      JOIN branches b ON b.id = bi.branch_id JOIN products p ON p.id = bi.product_id WHERE p.is_rental = 1 AND p.is_accessory = 1 ORDER BY b.name`, args: [] });
    const accStockById = new Map();
    for (const r of accStock) (accStockById.get(r.product_id) || accStockById.set(r.product_id, []).get(r.product_id)).push(r);

    // With a branch chosen, an accessory keeps only that branch's row.
    const atBranch = l => !branch || branch === 'unassigned' || String(l.branch_id) === branch;
    const rentals = allRentals.filter(p => {
      if (type && (type === 'accessory') !== !!p.is_accessory) return false;
      if (search && !String(p.name || '').toLowerCase().includes(search) && !String(p.sku || '').toLowerCase().includes(search)) return false;
      if (!branch) return true;
      if (branch === 'unassigned') return !p.assigned_branch_id;
      return p.is_accessory ? (accStockById.get(p.id) || []).some(atBranch) : String(p.assigned_branch_id) === branch;
    });

    const headers = ['sku','name','description','long_description','model_number','size','category_name','branch_name','stock_qty','min_stock','tax_rate','taxable','rental_classification','daily_rate','weekly_rate','monthly_rate','hourly_rate','replacement_value','acquisition_date','cost','last_cost','is_accessory','active'];
    const csvRows = [headers.join(',')];
    for (const p of rentals) {
      const locations = p.is_accessory ? accStockById.get(p.id) : null;
      if (!locations) { csvRows.push(headers.map(h => escape(p[h])).join(',')); continue; }
      for (const l of locations.filter(atBranch)) csvRows.push(headers.map(h => escape({ ...p, branch_name: l.branch_name, stock_qty: l.stock_qty }[h])).join(','));
    }

    const timestamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="rental_items_export_${timestamp}.csv"`);
    res.send(csvRows.join('\r\n'));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET CSV template for bulk rental item import
router.get('/export/rentals/template', requirePermission('rentals_manage_items'), (req, res) => {
  const headers = ['sku','name','description','long_description','model_number','size','category_name','branch_name','stock_qty','min_stock','tax_rate','taxable','rental_classification','daily_rate','weekly_rate','monthly_rate','hourly_rate','replacement_value','acquisition_date','cost','last_cost','is_accessory','active'];
  const example = ['RENT-001','Example Drill','18V cordless drill','"Detailed website copy: what\'s included, specs, safety notes."','DW-18V','Standard','Tools','Drax Hall','5','1','8.5','1','tool','15.00','80.00','300.00','0','200.00','2026-01-15','150.00','160.00','0','1'];
  const csv = [headers.join(','), example.join(',')].join('\r\n');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', 'attachment; filename="rental_items_import_template.csv"');
  res.send(csv);
});

// Acquisition Date / Cost / Last Cost columns of the rental import: written
// only when the file maps them, like long_description. Dates may come as
// YYYY-MM-DD or a spreadsheet's M/D/YYYY.
function rentalImportDate(v) {
  const t = String(v ?? '').trim();
  const m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : t;
}
function rentalCostFields(row) {
  const has = k => Object.prototype.hasOwnProperty.call(row, k);
  return {
    ...(has('acquisition_date') ? { acquisition_date: rentalImportDate(row.acquisition_date) } : {}),
    ...(has('last_cost') ? { last_cost: String(row.last_cost ?? '').trim() === '' ? null : parseNum(row.last_cost) } : {}),
  };
}
function rentalCostColumnsError(row) {
  if (Object.prototype.hasOwnProperty.call(row, 'cost') && String(row.cost ?? '').trim() !== '' && !(parseNum(row.cost) >= 0)) return 'cost must be 0 or more';
  return acquisitionFieldsError(rentalCostFields(row));
}
async function saveRentalCostColumns(productId, row) {
  if (Object.prototype.hasOwnProperty.call(row, 'cost')) await db.execute({ sql: 'UPDATE products SET cost = ? WHERE id = ?', args: [parseNum(row.cost) || 0, productId] });
  await saveAcquisitionFields(productId, rentalCostFields(row));
}

// POST import rental items from CSV rows — upserts by SKU, same single-branch
// move semantics as PUT /:id (a branch_name here reassigns/moves the item's
// stock the same way changing the dropdown in the rental item form does).
router.post('/import/rentals', requirePermission('rentals_manage_items'), async (req, res) => {
  try {
    const { rows } = req.body;
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'No rows provided' });

    const { rows: catRows } = await db.execute({ sql: 'SELECT id, name FROM categories', args: [] });
    const { rows: branchRows } = await db.execute({ sql: 'SELECT id, name FROM branches', args: [] });
    const catMap = Object.fromEntries(catRows.map(c => [c.name.toLowerCase(), c.id]));
    const branchMap = Object.fromEntries(branchRows.map(b => [b.name.toLowerCase(), b.id]));
    const defaultTaxRate = parseFloat(await getSetting('tax_rate', 8.5)) || 8.5;

    let created = 0, updated = 0;
    const errors = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNum = i + 2;
      const {
        sku, name, description, model_number, size, category_name, branch_name,
        stock_qty, min_stock, tax_rate, taxable, rental_classification,
        daily_rate, weekly_rate, monthly_rate, hourly_rate,
        replacement_value, is_accessory, active,
      } = row;
      if (!sku || !name) { errors.push(`Row ${rowNum}: SKU and name are required`); continue; }
      const costError = rentalCostColumnsError(row);
      if (costError) { errors.push(`Row ${rowNum} (${sku}): ${costError}`); continue; }
      // Same rule as the retail import: only when the file maps the column.
      const hasLongDesc = Object.prototype.hasOwnProperty.call(row, 'long_description');
      const category_id = category_name ? (catMap[category_name.toLowerCase()] ?? null) : null;
      const branch_id = branch_name ? (branchMap[branch_name.toLowerCase()] ?? null) : null;
      if (branch_name && !branch_id) { errors.push(`Row ${rowNum} (${sku}): branch "${branch_name}" not found`); continue; }
      const classification = (rental_classification || '').toLowerCase() === 'equipment' ? 'equipment' : 'tool';
      const qty = parseNum(stock_qty) || 0;
      const minStk = parseNum(min_stock) || 5;

      try {
        // Rental items only: a retail item with the same SKU is a separate item.
        const { rows: [existing] } = await db.execute({ sql: 'SELECT id FROM products WHERE sku = ? AND is_rental = 1', args: [sku] });
        const vals = [
          name, description||null, model_number||null, size||null, category_id, parseNum(tax_rate)||defaultTaxRate,
          taxable === '' || taxable == null ? 1 : (parseNum(taxable) ? 1 : 0), qty, minStk,
          classification, parseNum(daily_rate)||0, parseNum(weekly_rate)||0, parseNum(monthly_rate)||0, parseNum(hourly_rate)||0,
          parseNum(replacement_value)||0, parseNum(is_accessory) ? 1 : 0, active === '' || active == null ? 1 : (parseNum(active) ? 1 : 0),
        ];
        let productId;
        if (existing) {
          productId = existing.id;
          await db.execute({ sql: `UPDATE products SET name=?,description=?,model_number=?,size=?,category_id=?,tax_rate=?,taxable=?,stock_qty=?,min_stock=?,
            rental_classification=?,rental_rate=?,rental_weekly_rate=?,rental_monthly_rate=?,rental_hourly_rate=?,
            replacement_value=?,is_accessory=?,active=?,is_rental=1 WHERE id=?`, args: [...vals, productId] });
          if (hasLongDesc) await db.execute({ sql: 'UPDATE products SET long_description = ? WHERE id = ?', args: [row.long_description || null, productId] });
          await saveRentalCostColumns(productId, row);
          updated++;
        } else {
          const result = await db.execute({ sql: `INSERT INTO products (sku,name,description,model_number,size,category_id,tax_rate,taxable,stock_qty,min_stock,
            rental_classification,rental_rate,rental_weekly_rate,rental_monthly_rate,rental_hourly_rate,
            replacement_value,is_accessory,active,is_rental,price,long_description) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,0,?)`, args: [sku, ...vals, (hasLongDesc && row.long_description) || null] });
          productId = Number(result.lastInsertRowid);
          await saveRentalCostColumns(productId, row);
          created++;
        }

        if (parseNum(is_accessory)) {
          // Accessories can be at several branches: a row sets that one
          // branch's count (the export writes one row per location), and a
          // row without a branch leaves the locations alone.
          if (branch_id) await setAccessoryBranchQty(db, productId, branch_id, qty, minStk);
          const { rows: [{ n }] } = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM branch_inventory WHERE product_id = ?', args: [productId] });
          if (n > 0) await syncAccessoryTotal(db, productId);
          continue;
        }
        // Single-branch move model — same as PUT /:id's branch_id handling.
        await db.execute({ sql: 'DELETE FROM branch_inventory WHERE product_id = ? AND branch_id != ?', args: [productId, branch_id || 0] });
        if (branch_id) {
          await db.execute({
            sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock) VALUES (?, ?, ?, ?)
                  ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = ?, min_stock = ?, updated_at = CURRENT_TIMESTAMP`,
            args: [productId, branch_id, qty, minStk, qty, minStk],
          });
        }
      } catch (e) { errors.push(`Row ${rowNum} (${sku}): ${e.message}`); }
    }

    res.json({ created, updated, errors, total: rows.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST import rental accessories from the previous system's accessories
// export, which only has a name and an active flag — no SKU, rates or stock.
// Each becomes a rental item with is_accessory=1, a generated ACC-#### SKU,
// 0 stock and no branch (counts are assigned per location afterwards).
// Matched by name against existing rental accessories, so re-importing the
// same file only updates Active instead of creating duplicates.
const ACCESSORY_ACTIVE = { '1': 1, yes: 1, y: 1, true: 1, active: 1, '0': 0, no: 0, n: 0, false: 0, inactive: 0 };

router.post('/import/rental-accessories', requirePermission('rentals_manage_items'), async (req, res) => {
  try {
    const { rows } = req.body;
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'No rows provided' });

    const defaultTaxRate = parseFloat(await getSetting('tax_rate', 8.5)) || 8.5;
    const { rows: existingRows } = await db.execute({ sql: 'SELECT id, name FROM products WHERE is_rental = 1 AND is_accessory = 1', args: [] });
    const byName = new Map(existingRows.map(p => [p.name.trim().toLowerCase(), p.id]));
    const { rows: [{ n: maxSkuNum }] } = await db.execute({ sql: "SELECT COALESCE(MAX(CAST(SUBSTR(sku, 5) AS INTEGER)), 0) AS n FROM products WHERE sku GLOB 'ACC-[0-9]*'", args: [] });
    let nextSkuNum = Number(maxSkuNum) || 0;

    let created = 0, updated = 0;
    const errors = [];

    for (let i = 0; i < rows.length; i++) {
      const rowNum = i + 2;
      const name = String(rows[i].name || '').trim();
      const activeRaw = String(rows[i].active ?? '').trim().toLowerCase();
      if (!name) { errors.push(`Row ${rowNum}: accessory name is required`); continue; }
      const active = activeRaw === '' ? 1 : ACCESSORY_ACTIVE[activeRaw];
      if (active === undefined) { errors.push(`Row ${rowNum} (${name}): Active must be Yes/No, True/False or 1/0 — got "${rows[i].active}"`); continue; }

      try {
        const existingId = byName.get(name.toLowerCase());
        if (existingId) {
          await db.execute({ sql: 'UPDATE products SET active = ? WHERE id = ?', args: [active, existingId] });
          updated++;
          continue;
        }
        const sku = `ACC-${String(++nextSkuNum).padStart(4, '0')}`;
        const result = await db.execute({ sql: `INSERT INTO products (sku,name,tax_rate,taxable,stock_qty,min_stock,rental_classification,
          rental_rate,rental_weekly_rate,rental_monthly_rate,rental_hourly_rate,replacement_value,is_accessory,active,is_rental,price)
          VALUES (?,?,?,1,0,0,'tool',0,0,0,0,0,1,?,1,0)`, args: [sku, name, defaultTaxRate, active] });
        byName.set(name.toLowerCase(), Number(result.lastInsertRowid));
        created++;
      } catch (e) { errors.push(`Row ${rowNum} (${name}): ${e.message}`); }
    }

    res.json({ created, updated, errors, total: rows.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST per-location accessory counts: rows of { accessory (SKU or name),
// branch_name, stock_qty }. Each row SETS that accessory's count at that
// branch (0 removes the location); the accessory's total follows. Matched by
// SKU first, then by name, against rental accessories only.
router.post('/import/rental-accessory-stock', requirePermission('rentals_manage_items'), async (req, res) => {
  try {
    const { rows } = req.body;
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'No rows provided' });

    const { rows: accRows } = await db.execute({ sql: 'SELECT id, sku, name, min_stock FROM products WHERE is_rental = 1 AND is_accessory = 1', args: [] });
    const bySku = new Map(accRows.map(a => [String(a.sku).trim().toLowerCase(), a]));
    const byName = new Map(accRows.map(a => [String(a.name).trim().toLowerCase(), a]));
    const { rows: branchRows } = await db.execute({ sql: 'SELECT id, name FROM branches', args: [] });
    const branchMap = new Map(branchRows.map(b => [b.name.trim().toLowerCase(), b.id]));

    let updated = 0;
    const errors = [];
    for (let i = 0; i < rows.length; i++) {
      const rowNum = i + 2;
      const key = String(rows[i].accessory || '').trim();
      const branchName = String(rows[i].branch_name || '').trim();
      const qtyRaw = String(rows[i].stock_qty ?? '').trim().replace(/,/g, '');
      if (!key) { errors.push(`Row ${rowNum}: accessory SKU or name is required`); continue; }
      const acc = bySku.get(key.toLowerCase()) || byName.get(key.toLowerCase());
      if (!acc) { errors.push(`Row ${rowNum}: no rental accessory with SKU or name "${key}"`); continue; }
      const branchId = branchMap.get(branchName.toLowerCase());
      if (!branchId) { errors.push(`Row ${rowNum} (${acc.name}): ${branchName ? `branch "${branchName}" not found` : 'branch is required'}`); continue; }
      const qty = Number(qtyRaw);
      if (qtyRaw === '' || !Number.isInteger(qty) || qty < 0) { errors.push(`Row ${rowNum} (${acc.name}): quantity must be a whole number of 0 or more — got "${rows[i].stock_qty ?? ''}"`); continue; }
      try {
        await setAccessoryBranchQty(db, acc.id, branchId, qty, acc.min_stock || 0);
        await syncAccessoryTotal(db, acc.id);
        updated++;
      } catch (e) { errors.push(`Row ${rowNum} (${acc.name}): ${e.message}`); }
    }
    res.json({ updated, errors, total: rows.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Services export/import ────────────────────────────────────────────────
// Built for moving services set up on a test server into production: the
// export file round-trips straight back into the import. Upserts by SKU.
// Categories are matched by name and created if missing, so the receiving
// server doesn't need its category list set up first. A SKU that already
// belongs to a non-service product is rejected rather than converted.
const SERVICE_CSV_HEADERS = ['sku','name','description','category_name','unit','price','cost','tax_rate','active'];

router.get('/export/services', requirePermission('services'), async (req, res) => {
  try {
    const { rows: services } = await db.execute({ sql: `SELECT p.sku, p.name, p.description, c.name as category_name, p.unit, p.price, p.cost, p.tax_rate, p.active
      FROM products p LEFT JOIN categories c ON p.category_id = c.id
      WHERE p.is_service = 1 ORDER BY p.name`, args: [] });

    const escape = v => {
      if (v == null) return '';
      const s = String(v);
      return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
    };

    const csvRows = [SERVICE_CSV_HEADERS.join(',')];
    for (const s of services) csvRows.push(SERVICE_CSV_HEADERS.map(h => escape(s[h])).join(','));

    const timestamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="services_export_${timestamp}.csv"`);
    res.send(csvRows.join('\r\n'));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/import/services', requirePermission('services'), async (req, res) => {
  try {
    const { rows } = req.body;
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'No rows provided' });

    const { rows: catRows } = await db.execute({ sql: 'SELECT id, name FROM categories', args: [] });
    const catMap = Object.fromEntries(catRows.map(c => [c.name.trim().toLowerCase(), c.id]));
    const defaultTaxRate = parseFloat(await getSetting('tax_rate', 8.5)) || 8.5;

    let created = 0, updated = 0, categories_created = 0;
    const errors = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNum = i + 2;
      const sku = (row.sku || '').trim();
      const name = (row.name || '').trim();
      if (!sku || !name) { errors.push(`Row ${rowNum}: SKU and name are required`); continue; }

      try {
        let category_id = null;
        const catName = (row.category_name || '').trim();
        if (catName) {
          category_id = catMap[catName.toLowerCase()];
          if (category_id == null) {
            const result = await db.execute({ sql: 'INSERT INTO categories (name) VALUES (?)', args: [catName] });
            category_id = Number(result.lastInsertRowid);
            catMap[catName.toLowerCase()] = category_id;
            categories_created++;
          }
        }

        const taxRaw = parseNum(row.tax_rate);
        const vals = [
          name, (row.description || '').trim() || null, category_id, (row.unit || '').trim() || null,
          parseNum(row.price) || 0, parseNum(row.cost) || 0,
          row.tax_rate === '' || row.tax_rate == null || isNaN(taxRaw) ? defaultTaxRate : taxRaw,
          row.active === '' || row.active == null ? 1 : (parseNum(row.active) ? 1 : 0),
        ];

        const { rows: [existing] } = await db.execute({ sql: 'SELECT id, is_service FROM products WHERE sku = ? AND is_rental = 0', args: [sku] });
        if (existing && !existing.is_service) { errors.push(`Row ${rowNum} (${sku}): SKU already belongs to a non-service product`); continue; }
        if (existing) {
          await db.execute({ sql: 'UPDATE products SET name=?,description=?,category_id=?,unit=?,price=?,cost=?,tax_rate=?,active=? WHERE id=?', args: [...vals, existing.id] });
          updated++;
        } else {
          await db.execute({ sql: 'INSERT INTO products (sku,name,description,category_id,unit,price,cost,tax_rate,active,is_service,stock_qty,min_stock) VALUES (?,?,?,?,?,?,?,?,?,1,0,0)', args: [sku, ...vals] });
          created++;
        }
      } catch (e) { errors.push(`Row ${rowNum} (${sku}): ${e.message}`); }
    }

    res.json({ created, updated, categories_created, errors, total: rows.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET per-product stock movement history (sales, transfers, adjustments)
router.get('/:id/movements', requirePermission('inventory'), async (req, res) => {
  try {
    const id = req.params.id;
    const { rows } = await db.execute({ sql: `
      SELECT type, date, qty, branch_name, reference, detail FROM (
        SELECT 'sale' as type, t.created_at as date, -ti.quantity as qty,
          COALESCE(b.name, 'Unknown') as branch_name, t.transaction_number as reference, 'Sold' as detail
        FROM transaction_items ti
        JOIN transactions t ON ti.transaction_id = t.id
        LEFT JOIN branches b ON t.branch_id = b.id
        WHERE ti.product_id = ? AND t.status != 'voided'
        UNION ALL
        SELECT 'transfer_out', t.created_at, -ti.quantity_requested,
          fb.name, t.transfer_number, 'To ' || tb.name || ' (' || t.status || ')'
        FROM branch_transfer_items ti
        JOIN branch_transfers t ON ti.transfer_id = t.id
        JOIN branches fb ON t.from_branch_id = fb.id
        JOIN branches tb ON t.to_branch_id = tb.id
        WHERE ti.product_id = ?
        UNION ALL
        SELECT 'transfer_in', t.received_at, ti.quantity_received,
          tb.name, t.transfer_number, 'From ' || fb.name
        FROM branch_transfer_items ti
        JOIN branch_transfers t ON ti.transfer_id = t.id
        JOIN branches fb ON t.from_branch_id = fb.id
        JOIN branches tb ON t.to_branch_id = tb.id
        WHERE ti.product_id = ? AND t.status = 'received' AND ti.quantity_received > 0
        UNION ALL
        SELECT CASE WHEN sm.type IN ('received', 'receipt_reversed') THEN sm.type ELSE 'adjustment' END, sm.created_at, sm.quantity_change,
          COALESCE(b.name, 'All Branches'), sm.reference, COALESCE(sm.reason, 'Manual adjustment')
        FROM stock_movements sm
        LEFT JOIN branches b ON sm.branch_id = b.id
        WHERE sm.product_id = ?
        UNION ALL
        -- PO receipts move stock without a stock_movements row (only their reversal logs one).
        SELECT 'received', r.received_at, ri.stock_units,
          COALESCE(b.name, 'All Branches'), r.receipt_number, 'Received on ' || po.po_number || COALESCE(' from ' || s.name, '')
        FROM po_receipt_items ri
        JOIN po_receipts r ON r.id = ri.receipt_id
        JOIN purchase_orders po ON po.id = r.po_id
        LEFT JOIN suppliers s ON s.id = po.supplier_id
        LEFT JOIN branches b ON b.id = r.branch_id
        WHERE ri.product_id = ? AND ri.stock_units > 0
      ) ORDER BY date DESC LIMIT 15`, args: [id, id, id, id, id] });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET single product
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const { online, branch_id } = req.query;
    if (online === '1' || online === 'true') {
      const syncBranchId = await onlineRetailBranchId(db);
      const onlineParams = [req.params.id];
      let stockExpr, joinClause = '';
      if (syncBranchId) {
        joinClause = ` LEFT JOIN branch_inventory bi ON p.id = bi.product_id AND bi.branch_id = ?`;
        onlineParams.unshift(syncBranchId);
        stockExpr = `CASE WHEN p.web_allotment IS NOT NULL THEN MIN(COALESCE(bi.stock_qty, 0), p.web_allotment) ELSE COALESCE(bi.stock_qty, 0) END`;
      } else {
        stockExpr = `CASE WHEN p.web_allotment IS NOT NULL THEN MIN(COALESCE(p.stock_qty, 0), p.web_allotment) ELSE COALESCE(p.stock_qty, 0) END`;
      }
      const { rows: [product] } = await db.execute({
        sql: `SELECT p.id, p.sku, p.name, p.description, p.long_description, p.category_id, p.price, p.cost, p.tax_rate,
          p.active, p.image_path, p.is_service, p.unit,
          p.online_available, p.web_allotment, p.stock_qty as global_stock_qty,
          ${stockExpr} as stock_qty, c.name as category_name
          FROM products p LEFT JOIN categories c ON p.category_id = c.id${joinClause} WHERE p.id = ?`,
        args: onlineParams
      });
      if (!product) return res.status(404).json({ error: 'Product not found' });
      withoutCost(req, [product]);
      return res.json(product);
    }
    const { rows: [product] } = await db.execute({ sql: `SELECT p.*, c.name as category_name,
      (SELECT branch_id FROM branch_inventory WHERE product_id = p.id LIMIT 1) as assigned_branch_id,
      ${BRANCH_TOTAL_SQL} as branch_total_qty
      FROM products p LEFT JOIN categories c ON p.category_id = c.id WHERE p.id = ?`, args: [req.params.id] });
    if (!product) return res.status(404).json({ error: 'Product not found' });
    // Additive fields only — used by the product form's Bin Locations panel to show
    // the branch-scoped stock figure that bin quantities must split accurately against.
    if (branch_id) {
      const { rows: [bi] } = await db.execute({ sql: 'SELECT stock_qty, min_stock FROM branch_inventory WHERE product_id = ? AND branch_id = ?', args: [req.params.id, branch_id] });
      product.branch_stock_qty = bi ? bi.stock_qty : 0;
      product.branch_min_stock = bi ? bi.min_stock : product.min_stock;
    }
    applyBranchTotal(product);
    // Per-branch counts behind that total — the View card's By Location and
    // the edit form's read-only All Branches stock.
    if ((product.is_rental && product.is_accessory) || (!product.is_rental && !product.is_service)) product.branch_stock = await accessoryBranchStock(db, product.id);
    await attachUnits([product]);
    withoutCost(req, [product]);
    res.json(product);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Adds each product's stock unit (base_unit_name / base_unit_decimal) and
// alternate units (`units`: [{ unit_id, name, abbreviation, allow_decimal,
// factor, price, barcode }]) — lib/units.js. On the branch-scoped list,
// unit prices get the branch's price tier, same as `price`.
async function attachUnits(rows) {
  if (!rows.length) return;
  const [byProduct, { rows: uoms }] = await Promise.all([unitsByProduct(db), db.execute({ sql: 'SELECT id, name, abbreviation, allow_decimal FROM units_of_measure', args: [] })]);
  const uomById = new Map(uoms.map(u => [u.id, u]));
  for (const r of rows) {
    const base = uomById.get(r.base_unit_id) || EACH;
    r.base_unit_name = base.name;
    r.base_unit_abbr = base.abbreviation;
    r.base_unit_decimal = base.allow_decimal ? 1 : 0;
    const tier = Number(r.price_tier_percent) || 0;
    r.units = (r.is_service || r.is_rental ? [] : byProduct.get(r.id) || []).map(u => ({
      unit_id: u.unit_id, name: u.name, abbreviation: u.abbreviation, allow_decimal: u.allow_decimal ? 1 : 0, factor: u.factor, barcode: u.barcode,
      label: unitLabel(u), price: u.price == null ? null : Math.max(0, Math.round(u.price * (1 + tier / 100) * 100) / 100),
    }));
  }
}

// Stock unit and alternate units (lib/units.js) — saved only when the
// caller sends `units`, so older callers that don't know about units
// (imports, API clients, full-row PUTs from before) never clear them.
// Replaces the product's whole unit list. Returns an error message or null.
// Inventory, Services and Rental Items all live in `products`. Inventory and
// Services share one set of SKUs and Rental Items have their own, so a rental
// item can carry the same SKU as the retail item it's the hire version of
// (unique index on (sku, is_rental), lib/productKinds.js); barcodes are one
// set across everything. Each screen only lists its own kind, so a clash with
// an item on another screen looked like a mystery. The POS also matches a
// typed/scanned code against SKU and barcode ignoring case, so "fles210" next
// to "FLES210" is the same code to the till: checked case-insensitively here.
// Only a new or changed value is checked, so editing an item that already
// shares a code (from before this check) still saves. Returns an error
// message or null.
const ITEM_SCREEN = p => p.is_rental ? 'a rental item (Rentals > Rental Items)' : p.is_service ? 'a service (Services)' : 'an inventory item (Inventory)';
async function itemCodeConflict({ sku, barcode, is_rental }, productId = 0) {
  const { rows: [cur] } = productId
    ? await db.execute({ sql: 'SELECT sku, barcode FROM products WHERE id = ?', args: [productId] })
    : { rows: [] };
  const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  const checks = [['SKU', sku, cur?.sku], ['Barcode', barcode, cur?.barcode]];
  for (const [label, value, current] of checks) {
    const v = String(value || '').trim();
    if (!v || (cur && same(v, current))) continue;
    const { rows: [hit] } = await db.execute({
      // Any code on an item of the same kind; across kinds only barcode
      // against barcode (a retail barcode may equal a rental item's SKU).
      sql: `SELECT id, sku, barcode, name, active, is_rental, is_service FROM products
            WHERE id != ? AND ((is_rental = ? AND (LOWER(TRIM(sku)) = LOWER(?) OR LOWER(TRIM(barcode)) = LOWER(?)))
              OR (? AND LOWER(TRIM(barcode)) = LOWER(?)))
            ORDER BY (is_rental = ?) DESC LIMIT 1`,
      args: [productId || 0, is_rental ? 1 : 0, v, v, label === 'Barcode' ? 1 : 0, v, is_rental ? 1 : 0],
    });
    if (!hit) continue;
    // Say which of its codes matched when it's not the same field or spelling.
    const asField = same(hit.sku, v) ? (label === 'SKU' && hit.sku === v ? '' : ` (its SKU is ${hit.sku})`) : ` (its barcode is ${hit.barcode})`;
    return `${label} "${v}" is already used by "${hit.name}"${asField}, ${ITEM_SCREEN(hit)}${hit.active ? '' : ', which is inactive'}. `
      + (label === 'SKU'
        ? 'SKUs have to be unique within Inventory and Services, and within Rental Items, ignoring upper/lower case (a rental item may share its SKU with a retail item). '
        : 'Barcodes have to be unique across Inventory, Services and Rental Items, ignoring upper/lower case. ')
      + 'Use a different one (e.g. add a suffix), or reuse that item.';
  }
  return null;
}

// Last resort if a duplicate still reaches the database (e.g. two saves at
// once): SQLite's own wording means nothing to staff.
function friendlySaveError(e) {
  const m = /UNIQUE constraint failed: products\.(sku|barcode)/.exec(e.message || '');
  return m ? (m[1] === 'sku'
    ? `That SKU is already used by another ${/is_rental/.test(e.message) ? 'item of the same kind (Inventory and Services, or Rental Items)' : 'item'} — use a different one`
    : 'That barcode is already used by another item (Inventory, Services or Rental Items) — use a different one') : e.message;
}

async function saveProductUnits(productId, body) {
  if (!Array.isArray(body.units)) return null;
  const baseId = body.base_unit_id ? Number(body.base_unit_id) : null;
  const { rows: uoms } = await db.execute({ sql: 'SELECT id, name, active FROM units_of_measure', args: [] });
  const uomById = new Map(uoms.map(u => [u.id, u]));
  if (baseId && !uomById.has(baseId)) return 'Unknown stock unit';
  const { rows: [self] } = await db.execute({ sql: 'SELECT barcode, sku FROM products WHERE id = ?', args: [productId] });
  const lines = [], seenUnits = new Set(), seenBarcodes = new Set();
  for (const u of body.units) {
    const unitId = Number(u.unit_id);
    const uom = uomById.get(unitId);
    if (!uom) return 'Choose a unit for every alternate unit row';
    if (unitId === baseId) return `${uom.name} is already the stock unit — it can't also be an alternate unit`;
    if (seenUnits.has(unitId)) return `${uom.name} is listed twice`;
    seenUnits.add(unitId);
    const factor = Number(u.factor);
    if (!(factor > 0)) return `Enter how many stock units are in one ${uom.name}`;
    const price = u.price === '' || u.price == null ? null : Number(u.price);
    if (price != null && !(price >= 0)) return `Enter a valid ${uom.name} price`;
    const barcode = String(u.barcode || '').trim() || null;
    if (barcode) {
      if (seenBarcodes.has(barcode)) return `Barcode ${barcode} is used on two units`;
      seenBarcodes.add(barcode);
      if (self && (self.barcode === barcode || self.sku === barcode)) return `The ${uom.name} barcode can't be the same as the item's own barcode or SKU`;
      const { rows: [clash] } = await db.execute({ sql: `SELECT name FROM products WHERE id != ? AND (barcode = ? OR sku = ?)
        UNION ALL SELECT p.name FROM product_units pu JOIN products p ON p.id = pu.product_id WHERE pu.product_id != ? AND pu.barcode = ? LIMIT 1`, args: [productId, barcode, barcode, productId, barcode] });
      if (clash) return `Barcode ${barcode} is already used by ${clash.name}`;
    }
    lines.push([productId, unitId, Math.round(factor * 10000) / 10000, price == null ? null : Math.round(price * 100) / 100, barcode]);
  }
  const tx = await db.transaction('write');
  try {
    await tx.execute({ sql: 'UPDATE products SET base_unit_id = ? WHERE id = ?', args: [baseId, productId] });
    await tx.execute({ sql: 'DELETE FROM product_units WHERE product_id = ?', args: [productId] });
    for (const args of lines) await tx.execute({ sql: 'INSERT INTO product_units (product_id, unit_id, factor, price, barcode) VALUES (?,?,?,?,?)', args });
    await tx.commit();
  } catch (e) { await tx.rollback(); throw e; }
  return null;
}

// Adds one alternate unit to an item from a purchase request or PO line
// (e.g. Case = 24 when the supplier only sells by the case), so purchasing
// staff can order in it without inventory edit rights. Order-only: no
// price or barcode — those stay on the product form. Returns the item's
// units in the same shape as GET /products.
router.post('/:id/units', requireAnyPermission('inventory_edit', 'inventory_units', 'pr_create', 'purchasing_create'), async (req, res) => {
  try {
    const { rows: [product] } = await db.execute({ sql: 'SELECT id, name, base_unit_id, is_service, is_rental, (SELECT COUNT(*) FROM product_variations v WHERE v.product_id = products.id) AS variations FROM products WHERE id = ?', args: [req.params.id] });
    if (!product) return res.status(404).json({ error: 'Item not found' });
    if (product.is_service || product.is_rental || Number(product.variations) > 0) return res.status(400).json({ error: `${product.name} can only be ordered in its stock unit` });
    const { rows: [uom] } = await db.execute({ sql: 'SELECT id, name, active FROM units_of_measure WHERE id = ?', args: [Number(req.body.unit_id) || 0] });
    if (!uom || !uom.active) return res.status(400).json({ error: 'Choose a unit' });
    if (uom.id === product.base_unit_id || (!product.base_unit_id && uom.name.toLowerCase() === 'each')) return res.status(400).json({ error: `${uom.name} is already ${product.name}'s stock unit` });
    const factor = Math.round(Number(req.body.factor) * 10000) / 10000;
    if (!(factor > 0)) return res.status(400).json({ error: `Enter how many stock units are in one ${uom.name}` });
    if ((await productUnits(db, product.id)).some(u => u.unit_id === uom.id)) return res.status(400).json({ error: `${product.name} already has a ${uom.name} unit` });
    await db.execute({ sql: 'INSERT INTO product_units (product_id, unit_id, factor, price, barcode) VALUES (?,?,?,NULL,NULL)', args: [product.id, uom.id, factor] });
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [product.id] });
    await attachUnits([row]);
    res.status(201).json({ unit_id: uom.id, units: row.units, base_unit_name: row.base_unit_name, base_unit_abbr: row.base_unit_abbr });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST create product
// Create/edit/delete are shared by three different frontend forms — Inventory,
// Services, and Rentals items all go through this same endpoint — so the
// permission required is chosen per-request based on the product's own type
// (see requireProductPermission above), not any-of-the-three statically.
router.post('/', (req, res, next) => requireProductPermission(!!req.body.is_rental, !!req.body.is_service, 'add')(req, res, next), async (req, res) => {
  const { sku, barcode, name, description, category_id, price, cost, tax_rate, stock_qty, min_stock, active, branch_id, supplier_id, is_service, unit, online_available, web_allotment, is_rental, rental_rate_type, rental_rate, rental_deposit, rental_late_fee_rate, replacement_value, rental_classification, rental_weekly_rate, rental_monthly_rate, rental_hourly_rate, rental_allow_sale, is_accessory, is_layaway_eligible, model_number, size, brand, taxable } = req.body;
  if (!String(sku || '').trim() || !name) return res.status(400).json({ error: 'SKU and name are required' });
  const acqError = acquisitionFieldsError(req.body);
  if (acqError) return res.status(400).json({ error: acqError });
  try {
    const conflict = await itemCodeConflict({ sku, barcode, is_rental });
    if (conflict) return res.status(400).json({ error: conflict });
    const svc = is_service ? 1 : 0;
    const rnt = is_rental ? 1 : 0;
    const acc = is_accessory ? 1 : 0;
    const lay = is_layaway_eligible ? 1 : 0;
    const tax = taxable === undefined ? 1 : (taxable ? 1 : 0);
    const allowSale = rental_allow_sale ? 1 : 0;
    // The API-key e-commerce path and any caller that omits tax_rate should
    // land on this store's own configured rate (Settings → Default Tax
    // Rate), not the 8.5 schema default — the frontend's own product forms
    // already send it explicitly, so this only matters for those callers.
    const taxRateFinal = tax_rate ?? (parseFloat(await getSetting('tax_rate', 8.5)) || 8.5);
    const result = await db.execute({ sql: `INSERT INTO products (sku,barcode,name,description,long_description,category_id,price,cost,tax_rate,stock_qty,min_stock,active,supplier_id,is_service,unit,online_available,web_allotment,is_rental,rental_rate_type,rental_rate,rental_deposit,rental_late_fee_rate,replacement_value,rental_classification,rental_weekly_rate,rental_monthly_rate,rental_hourly_rate,rental_allow_sale,is_accessory,is_layaway_eligible,model_number,size,brand,taxable) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, args: [sku, barcode||null, name, description||null, req.body.long_description||null, category_id||null, price||0, cost||0, taxRateFinal, svc ? 0 : (stock_qty||0), svc ? 0 : (min_stock||5), active??1, supplier_id||null, svc, unit||null, online_available?1:0, web_allotment!=null?parseInt(web_allotment):null, rnt, rental_rate_type||'daily', rental_rate||0, rental_deposit||0, rental_late_fee_rate||0, replacement_value||0, rental_classification||'tool', rental_weekly_rate||0, rental_monthly_rate||0, rental_hourly_rate||0, allowSale, acc, lay, model_number||null, size||null, brand||null, tax] });
    const productId = Number(result.lastInsertRowid);
    await saveAcquisitionFields(productId, req.body);
    if (rnt && acc && Array.isArray(req.body.branch_stock)) {
      for (const bs of req.body.branch_stock) {
        const qty = parseInt(bs.stock_qty) || 0;
        if (bs.branch_id && qty > 0) await setAccessoryBranchQty(db, productId, bs.branch_id, qty, parseInt(min_stock) || 0);
      }
      await syncAccessoryTotal(db, productId);
    } else if (!svc && branch_id && (parseInt(stock_qty) || 0) > 0) {
      await db.execute({ sql: 'INSERT OR IGNORE INTO branch_inventory (product_id, branch_id, stock_qty, min_stock) VALUES (?, ?, ?, ?)', args: [productId, branch_id, parseInt(stock_qty) || 0, parseInt(min_stock) || 5] });
    }
    const unitsError = await saveProductUnits(productId, req.body);
    const { rows: [prod] } = await db.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [productId] });
    res.status(201).json(unitsError ? { ...prod, warning: unitsError } : prod);
  } catch (e) {
    res.status(400).json({ error: friendlySaveError(e) });
  }
});

// PUT update product
router.put('/:id', async (req, res, next) => {
  // Gate by the row's type after this write (existing DB state OR'd with the
  // incoming payload) — not just the payload alone — so a rental item can't
  // be edited by someone lacking rentals_manage_items merely by omitting
  // is_rental from the request body.
  if (req.apiKey) return next();
  if (!req.employee) return res.status(401).json({ error: 'Authentication required' });
  const { rows: [existing] } = await db.execute({ sql: 'SELECT is_rental, is_service FROM products WHERE id = ?', args: [req.params.id] });
  if (!existing) return res.status(404).json({ error: 'Product not found' });
  const key = requiredProductPermission(!!existing.is_rental || !!req.body.is_rental, !!existing.is_service || !!req.body.is_service, 'edit');
  if (!can(req.employee.permissions, key)) return res.status(403).json({ error: `Missing permission: ${key}` });
  next();
}, async (req, res) => {
  const { sku, barcode, name, description, category_id, price, cost, tax_rate, stock_qty, min_stock, active, branch_id, supplier_id, is_service, unit, online_available, web_allotment, is_rental, rental_rate_type, rental_rate, rental_deposit, rental_late_fee_rate, replacement_value, rental_classification, rental_weekly_rate, rental_monthly_rate, rental_hourly_rate, rental_allow_sale, is_accessory, is_layaway_eligible, model_number, size, brand, taxable } = req.body;
  try {
    const svc = is_service ? 1 : 0;
    const rnt = is_rental ? 1 : 0;
    const acc = is_accessory ? 1 : 0;
    const lay = is_layaway_eligible ? 1 : 0;
    const tax = taxable === undefined ? 1 : (taxable ? 1 : 0);
    const allowSale = rental_allow_sale ? 1 : 0;
    const taxRateFinal = tax_rate ?? (parseFloat(await getSetting('tax_rate', 8.5)) || 8.5);
    if (!String(sku || '').trim()) return res.status(400).json({ error: 'SKU is required' });
    const acqError = acquisitionFieldsError(req.body);
    if (acqError) return res.status(400).json({ error: acqError });
    const conflict = await itemCodeConflict({ sku, barcode, is_rental: rnt }, req.params.id);
    if (conflict) return res.status(400).json({ error: conflict });
    // Rental items live at a single branch — reassigning the dropdown moves
    // the stock there instantly, with no audit trail or driver hand-off.
    // That's fine for a never-rented item, but moving it out from under units
    // that are still out on an active rental would strand that rental's
    // return at a branch the item no longer shows as belonging to — checked
    // here, before any write, so a rejected move doesn't leave the rest of
    // the edit (rates, name, etc.) half-saved. Use Branch Transfers instead
    // once there's outstanding stock to move deliberately.
    // Accessories send their per-location counts as branch_stock instead —
    // every location the item is at now, plus any newly given a count. A
    // location left out is treated as 0. Checked up front for the same
    // no-half-saved-edit reason as the move check below.
    const accBranchStock = rnt && acc && Array.isArray(req.body.branch_stock) ? new Map() : null;
    if (accBranchStock) {
      const { rows: current } = await db.execute({ sql: 'SELECT branch_id FROM branch_inventory WHERE product_id = ?', args: [req.params.id] });
      for (const r of current) accBranchStock.set(String(r.branch_id), 0);
      for (const bs of req.body.branch_stock) {
        const qty = parseInt(bs.stock_qty);
        if (!bs.branch_id || !(qty >= 0)) return res.status(400).json({ error: 'Each location needs a count of 0 or more' });
        accBranchStock.set(String(bs.branch_id), qty);
      }
      for (const [bid, qty] of accBranchStock) {
        const held = (await getOutstandingQty(db, req.params.id, bid)) + (await getOutOfServiceQty(db, req.params.id, bid));
        if (qty < held) {
          const { rows: [b] } = await db.execute({ sql: 'SELECT name FROM branches WHERE id = ?', args: [bid] });
          return res.status(400).json({ error: `${b ? b.name : 'A location'} has ${held} unit(s) out on rental or held out of service — its count can't be set below ${held}` });
        }
      }
    }
    if (rnt && !acc && branch_id !== undefined) {
      // A location with nothing on hand or held (e.g. left behind by a retail
      // item that shared this SKU) is just dropped by the save below; only two
      // or more locations that still hold units block it.
      const { rows: locs } = await db.execute({ sql: 'SELECT bi.branch_id, bi.stock_qty, b.name FROM branch_inventory bi LEFT JOIN branches b ON b.id = bi.branch_id WHERE bi.product_id = ?', args: [req.params.id] });
      const stocked = [];
      for (const l of locs) {
        const held = (await getOutstandingQty(db, req.params.id, l.branch_id)) + (await getOutOfServiceQty(db, req.params.id, l.branch_id));
        if ((Number(l.stock_qty) || 0) > 0 || held > 0) stocked.push(l);
      }
      if (stocked.length > 1) return res.status(400).json({ error: `This item has stock at ${stocked.length} locations (${stocked.map(l => `${l.name || 'unknown'}: ${l.stock_qty}`).join(', ')}) — only accessories can be. Tick "This is an accessory", set every location but one to 0 and save, then untick it.` });
      const currentBI = stocked[0] || locs[0];
      const oldBranchId = currentBI?.branch_id || null;
      if (oldBranchId && String(oldBranchId) !== String(branch_id || '')) {
        const outstanding = await getOutstandingQty(db, req.params.id, oldBranchId);
        if (outstanding > 0) {
          return res.status(400).json({ error: `${outstanding} unit(s) are still out on active rentals from its current branch — use Branch Transfers to move the available stock instead, or wait until they're returned.` });
        }
        const outOfService = await getOutOfServiceQty(db, req.params.id, oldBranchId);
        if (outOfService > 0) {
          return res.status(400).json({ error: `${outOfService} unit(s) are held out of service at its current branch — return them to service (Rentals > Out of Service) before moving this item to another branch.` });
        }
      }
    }
    // Retail stock is edited per branch: with stock_branch_id the Stock Qty is
    // that branch's count (the difference is logged as an adjustment and the
    // global column becomes the branch total). Without one, an item at two or more
    // branches keeps its stock — the All Branches figure is their sum and
    // can't be set directly — as does any save that doesn't send stock_qty.
    let globalStock = stock_qty, branchStockEdit = null;
    if (!svc && !rnt) {
      const { rows: [cur] } = await db.execute({ sql: 'SELECT stock_qty, min_stock, (SELECT COUNT(*) FROM branch_inventory WHERE product_id = products.id) AS n FROM products WHERE id = ?', args: [req.params.id] });
      const stockBranchId = req.body.stock_branch_id;
      if (stockBranchId && stock_qty !== undefined) {
        const qty = Number(stock_qty);
        if (!Number.isFinite(qty)) return res.status(400).json({ error: 'Stock Qty must be a number' });
        const { rows: [bi] } = await db.execute({ sql: 'SELECT stock_qty FROM branch_inventory WHERE product_id = ? AND branch_id = ?', args: [req.params.id, stockBranchId] });
        const { rows: [{ others }] } = await db.execute({ sql: 'SELECT COALESCE(SUM(stock_qty), 0) AS others FROM branch_inventory WHERE product_id = ? AND branch_id != ?', args: [req.params.id, stockBranchId] });
        const delta = qty - (bi ? Number(bi.stock_qty) || 0 : 0);
        branchStockEdit = { branchId: stockBranchId, qty, delta, minStock: cur.min_stock };
        // Reset to the branch total rather than moved by delta, so any old
        // drift between the two is cleared on the way.
        globalStock = (Number(others) || 0) + qty;
      } else if (stock_qty === undefined || cur.n > 1) {
        globalStock = cur.stock_qty;
      }
    }
    await db.execute({ sql: `UPDATE products SET sku=?,barcode=?,name=?,description=?,category_id=?,price=?,cost=?,tax_rate=?,stock_qty=?,min_stock=?,active=?,supplier_id=?,is_service=?,unit=?,online_available=?,web_allotment=?,is_rental=?,rental_rate_type=?,rental_rate=?,rental_deposit=?,rental_late_fee_rate=?,replacement_value=?,rental_classification=?,rental_weekly_rate=?,rental_monthly_rate=?,rental_hourly_rate=?,rental_allow_sale=?,is_accessory=?,is_layaway_eligible=?,model_number=?,size=?,brand=?,taxable=? WHERE id=?`, args: [sku, barcode||null, name, description||null, category_id||null, price||0, cost||0, taxRateFinal, svc ? 0 : (globalStock||0), svc ? 0 : (min_stock||5), active??1, supplier_id||null, svc, unit||null, online_available?1:0, web_allotment!=null?parseInt(web_allotment):null, rnt, rental_rate_type||'daily', rental_rate||0, rental_deposit||0, rental_late_fee_rate||0, replacement_value||0, rental_classification||'tool', rental_weekly_rate||0, rental_monthly_rate||0, rental_hourly_rate||0, allowSale, acc, lay, model_number||null, size||null, brand||null, tax, req.params.id] });
    // Only when the caller sent it — PUT otherwise overwrites every column, and
    // older callers (imports, API clients) that predate this field would
    // silently wipe the website copy.
    if ('long_description' in req.body) {
      await db.execute({ sql: 'UPDATE products SET long_description = ? WHERE id = ?', args: [req.body.long_description || null, req.params.id] });
    }
    await saveAcquisitionFields(req.params.id, req.body);
    const unitsError = await saveProductUnits(req.params.id, req.body);
    if (unitsError) return res.status(400).json({ error: unitsError });
    if (accBranchStock) {
      for (const [bid, qty] of accBranchStock) await setAccessoryBranchQty(db, req.params.id, bid, qty, min_stock || 0);
      await syncAccessoryTotal(db, req.params.id);
    } else if (rnt && acc) {
      // An accessory saved without per-location counts (an API caller, or an
      // older client) keeps its locations; the total still follows them.
      const { rows: [{ n }] } = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM branch_inventory WHERE product_id = ?', args: [req.params.id] });
      if (n > 0) await syncAccessoryTotal(db, req.params.id);
    } else if (rnt && branch_id !== undefined) {
      await db.execute({ sql: 'DELETE FROM branch_inventory WHERE product_id = ? AND branch_id != ?', args: [req.params.id, branch_id || 0] });
      if (branch_id) {
        await db.execute({
          sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock) VALUES (?, ?, ?, ?)
                ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = ?, min_stock = ?, updated_at = CURRENT_TIMESTAMP`,
          args: [req.params.id, branch_id, stock_qty||0, min_stock||5, stock_qty||0, min_stock||5],
        });
      }
    } else if (branchStockEdit) {
      const { branchId, qty, delta, minStock } = branchStockEdit;
      await db.execute({
        sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
              ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = ?, updated_at = CURRENT_TIMESTAMP`,
        args: [req.params.id, branchId, qty, minStock ?? 5, qty],
      });
      if (delta) {
        await syncBinQty(db, req.params.id, branchId, delta);
        await syncToBranch(db, { product_id: Number(req.params.id), branch_id: branchId, kind: 'adjustment', employee_id: req.employee?.id || null });
        await db.execute({ sql: 'INSERT INTO stock_movements (product_id, branch_id, quantity_change, type, reason) VALUES (?, ?, ?, ?, ?)', args: [req.params.id, branchId, delta, 'adjustment', `Edited on product form${req.employee ? ' by ' + [req.employee.first_name, req.employee.last_name].filter(Boolean).join(' ') : ''}`] });
      }
    } else if (!svc && !rnt && stock_qty !== undefined) {
      // The edit form has no branch picker for existing products, so a plain
      // Stock Qty change here only ever touched the global products.stock_qty
      // column — branch_inventory (what POS availability and branch-filtered
      // views actually read) stayed stale until something else, like a
      // transfer, happened to write to it. When the item lives at exactly one
      // branch (the common case — assigned once at creation, never split by
      // a transfer), keep that row in sync so the new stock is actually
      // sellable there. A product already split across multiple branches is
      // left alone since there's no way to tell which branch the edit meant.
      const { rows: biRows } = await db.execute({ sql: 'SELECT branch_id FROM branch_inventory WHERE product_id = ?', args: [req.params.id] });
      if (biRows.length === 1) {
        await db.execute({
          sql: 'UPDATE branch_inventory SET stock_qty = ?, min_stock = ?, updated_at = CURRENT_TIMESTAMP WHERE product_id = ? AND branch_id = ?',
          args: [stock_qty||0, min_stock||5, req.params.id, biRows[0].branch_id],
        });
      }
    }
    const { rows: [prod] } = await db.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [req.params.id] });
    res.json(prod);
  } catch (e) {
    res.status(400).json({ error: friendlySaveError(e) });
  }
});

// Merge a duplicate product (:id) into another (target_id) — combines stock
// and repoints every table that references the duplicate, then deactivates
// it rather than deleting it. See lib/productMerge.js for the full list of
// what moves and why it's not a hard delete.
router.post('/:id/merge', requirePermission('inventory_merge'), async (req, res) => {
  try {
    const { target_id } = req.body;
    if (!target_id) return res.status(400).json({ error: 'A product to merge into is required' });
    const updated = await mergeProducts(parseInt(req.params.id), parseInt(target_id));
    res.json(updated);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// PATCH adjust stock (global or branch-specific)
router.patch('/:id/stock', requirePermission('inventory_adjust'), async (req, res) => {
  try {
    const { adjustment, reason, branch_id } = req.body;
    const { rows: [product] } = await db.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [req.params.id] });
    if (!product) return res.status(404).json({ error: 'Product not found' });
    const adj = parseInt(adjustment) || 0;

    if (branch_id) {
      const { rows: [existing] } = await db.execute({ sql: 'SELECT * FROM branch_inventory WHERE product_id = ? AND branch_id = ?', args: [req.params.id, branch_id] });
      const currentQty = existing ? existing.stock_qty : 0;
      const newQty = currentQty + adj;
      await db.execute({ sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock, updated_at)
        VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = ?, updated_at = CURRENT_TIMESTAMP`,
        args: [req.params.id, branch_id, newQty, existing ? existing.min_stock : product.min_stock, newQty] });
      await syncBinQty(db, req.params.id, branch_id, adj);
      await syncToBranch(db, { product_id: Number(req.params.id), branch_id, kind: 'adjustment', reference: reason || null, employee_id: req.employee?.id || null });
      await db.execute({ sql: 'UPDATE products SET stock_qty = stock_qty + ? WHERE id = ?', args: [adj, req.params.id] });
      await db.execute({ sql: 'INSERT INTO stock_movements (product_id, branch_id, quantity_change, type, reason) VALUES (?, ?, ?, ?, ?)', args: [req.params.id, branch_id, adj, 'adjustment', reason || null] });
      return res.json({ stock_qty: newQty, branch_id });
    }

    // A retail item at a branch is adjusted at that branch — All Branches is
    // the sum of them, so moving only the global column would just drift.
    if (!product.is_rental && !product.is_service) {
      const { rows: [{ n }] } = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM branch_inventory WHERE product_id = ?', args: [req.params.id] });
      if (n > 0) return res.status(400).json({ error: 'Choose the branch to adjust' });
    }
    const newQty = product.stock_qty + adj;
    await db.execute({ sql: 'UPDATE products SET stock_qty = ? WHERE id = ?', args: [newQty, req.params.id] });
    await db.execute({ sql: 'INSERT INTO stock_movements (product_id, branch_id, quantity_change, type, reason) VALUES (?, ?, ?, ?, ?)', args: [req.params.id, null, adj, 'adjustment', reason || null] });
    res.json({ stock_qty: newQty });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PATCH promote a non-inventory (quote-sourced) product into normal inventory
router.patch('/:id/promote-to-inventory', requirePermission('inventory_edit'), async (req, res) => {
  try {
    const { rows: [product] } = await db.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [req.params.id] });
    if (!product) return res.status(404).json({ error: 'Product not found' });
    await db.execute({ sql: 'UPDATE products SET is_non_inventory = 0 WHERE id = ?', args: [req.params.id] });
    const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [req.params.id] });
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// DELETE product
router.delete('/:id', async (req, res, next) => {
  if (req.apiKey) return next();
  if (!req.employee) return res.status(401).json({ error: 'Authentication required' });
  const { rows: [existing] } = await db.execute({ sql: 'SELECT is_rental, is_service FROM products WHERE id = ?', args: [req.params.id] });
  if (!existing) return res.status(404).json({ error: 'Product not found' });
  const key = requiredProductPermission(!!existing.is_rental, !!existing.is_service, 'delete');
  if (!can(req.employee.permissions, key)) return res.status(403).json({ error: `Missing permission: ${key}` });
  next();
}, async (req, res) => {
  try {
    await db.execute({ sql: 'UPDATE products SET active = 0 WHERE id = ?', args: [req.params.id] });
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST upload product image
// Replaces a product's image with these bytes (Cloudinary when configured,
// else uploads/products/<sku>.<ext>) and returns the new image_path.
async function storeProductImage(productId, buffer, ext) {
  const { rows: [existing] } = await db.execute({ sql: 'SELECT sku, image_path FROM products WHERE id = ?', args: [productId] });
  if (!existing) return null;
  if (existing.image_path) {
    if (existing.image_path.startsWith('https://')) {
      await cloudDestroy(existing.image_path);
    } else {
      const old = path.join(__dirname, '..', existing.image_path);
      if (fs.existsSync(old)) fs.unlinkSync(old);
    }
  }

  const skuSlug = sanitizeSkuForFilename(existing.sku);
  const result = await cloudUpload(buffer, {
    folder: 'pos-system/products',
    public_id: skuSlug,
    overwrite: true,
    resource_type: 'image',
  });

  let imagePath;
  if (result) {
    imagePath = result.secure_url;
  } else {
    // Cloudinary not configured — save locally
    const dir = path.join(__dirname, '../uploads/products');
    fs.mkdirSync(dir, { recursive: true });
    const filename = `${skuSlug}${ext}`;
    fs.writeFileSync(path.join(dir, filename), buffer);
    imagePath = `/uploads/products/${filename}`;
  }

  await db.execute({ sql: 'UPDATE products SET image_path = ? WHERE id = ?', args: [imagePath, productId] });
  return imagePath;
}

router.post('/:id/image', requireImagePermission, upload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No image uploaded' });
  try {
    const imagePath = await storeProductImage(req.params.id, req.file.buffer, path.extname(req.file.originalname).toLowerCase());
    if (!imagePath) return res.status(404).json({ error: 'Product not found' });
    res.json({ image_path: imagePath });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST /:id/image/copy { from_product_id } — gives this product its own copy
// of another product's image (Duplicate on the rental item form). A copy, not
// the same path: replacing or removing either item's image deletes its file.
router.post('/:id/image/copy', requireImagePermission, async (req, res) => {
  try {
    const { rows: [src] } = await db.execute({ sql: 'SELECT image_path FROM products WHERE id = ?', args: [req.body.from_product_id || 0] });
    if (!src) return res.status(404).json({ error: 'Product to copy from not found' });
    if (!src.image_path) return res.status(400).json({ error: 'That product has no image' });
    let buffer, ext;
    if (/^https?:\/\//.test(src.image_path)) {
      const r = await fetch(src.image_path);
      if (!r.ok) return res.status(502).json({ error: `Couldn't fetch the image (${r.status})` });
      buffer = Buffer.from(await r.arrayBuffer());
      ext = path.extname(new URL(src.image_path).pathname).toLowerCase() || '.jpg';
    } else {
      const file = path.join(__dirname, '..', src.image_path.split('?')[0]);
      if (!file.startsWith(path.join(__dirname, '../uploads/products') + path.sep) || !fs.existsSync(file)) {
        return res.status(404).json({ error: 'Image file not found' });
      }
      buffer = fs.readFileSync(file);
      ext = path.extname(file).toLowerCase();
    }
    const imagePath = await storeProductImage(req.params.id, buffer, ext);
    if (!imagePath) return res.status(404).json({ error: 'Product not found' });
    res.json({ image_path: imagePath });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST scan uploads/products/ for image files already named after a SKU
// (e.g. someone FTP'd a batch of product photos in bulk) and assign each to
// its matching product. Matching is case-insensitive against the same
// sanitizeSkuForFilename() slug the upload route above writes, so "abc/123"
// (SKU) matches a file named "abc_123.jpg" or "ABC_123.PNG". Runs the file
// through Cloudinary when configured — same as a normal upload.
router.post('/images/scan-folder', requirePermission('inventory_scan_images'), async (req, res) => {
  try {
    const dir = path.join(__dirname, '../uploads/products');
    if (!fs.existsSync(dir)) return res.json({ matched: 0, scanned: 0, details: [] });

    const files = fs.readdirSync(dir).filter(f => /\.(jpe?g|png|gif|webp|bmp)$/i.test(f));
    const { rows: products } = await db.execute({ sql: 'SELECT id, sku, image_path FROM products', args: [] });
    const bySlug = new Map();
    for (const p of products) bySlug.set(sanitizeSkuForFilename(p.sku).toLowerCase(), p);

    let matched = 0;
    const details = [];
    for (const file of files) {
      const base = path.parse(file).name;
      const product = bySlug.get(base.toLowerCase());
      if (!product) continue;
      if (product.image_path === `/uploads/products/${file}`) continue; // already assigned to this exact file

      const buffer = fs.readFileSync(path.join(dir, file));
      if (product.image_path) {
        if (product.image_path.startsWith('https://')) await cloudDestroy(product.image_path);
        else {
          const old = path.join(__dirname, '..', product.image_path);
          if (fs.existsSync(old) && old !== path.join(dir, file)) fs.unlinkSync(old);
        }
      }

      const skuSlug = sanitizeSkuForFilename(product.sku);
      const result = await cloudUpload(buffer, {
        folder: 'pos-system/products',
        public_id: skuSlug,
        overwrite: true,
        resource_type: 'image',
      });

      let imagePath;
      if (result) {
        imagePath = result.secure_url;
        fs.unlinkSync(path.join(dir, file)); // pushed to Cloudinary — don't leave a stale local copy
      } else {
        imagePath = `/uploads/products/${file}`;
      }

      await db.execute({ sql: 'UPDATE products SET image_path = ? WHERE id = ?', args: [imagePath, product.id] });
      matched++;
      details.push({ sku: product.sku, file });
    }

    res.json({ matched, scanned: files.length, details });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// DELETE product image
router.delete('/:id/image', requireImagePermission, async (req, res) => {
  try {
    const { rows: [product] } = await db.execute({ sql: 'SELECT image_path FROM products WHERE id = ?', args: [req.params.id] });
    if (product?.image_path) {
      if (product.image_path.startsWith('https://')) {
        await cloudDestroy(product.image_path);
      } else {
        const filePath = path.join(__dirname, '..', product.image_path);
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      }
      await db.execute({ sql: 'UPDATE products SET image_path = NULL WHERE id = ?', args: [req.params.id] });
    }
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET variation types for a product
// requireAuth only — the POS variation picker (any cashier adding a
// variable product to cart) reads these too, not just Inventory management.
router.get('/:id/variation-types', requireAuth, async (req, res) => {
  try {
    const { rows } = await db.execute({ sql: 'SELECT * FROM product_variation_types WHERE product_id = ? ORDER BY sort_order, id', args: [req.params.id] });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PUT save variation types (replaces all)
router.put('/:id/variation-types', requireAnyPermission('inventory_add', 'inventory_edit'), async (req, res) => {
  const { types } = req.body;
  if (!Array.isArray(types)) return res.status(400).json({ error: 'types must be an array' });
  try {
    await db.execute({ sql: 'DELETE FROM product_variation_types WHERE product_id = ?', args: [req.params.id] });
    for (let i = 0; i < types.length; i++) {
      const { name, values } = types[i];
      if (name && Array.isArray(values) && values.length) {
        await db.execute({ sql: 'INSERT INTO product_variation_types (product_id, name, attr_values, sort_order) VALUES (?,?,?,?)', args: [req.params.id, name, JSON.stringify(values), i] });
      }
    }
    const { rows } = await db.execute({ sql: 'SELECT * FROM product_variation_types WHERE product_id = ? ORDER BY sort_order', args: [req.params.id] });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET variations for a product
router.get('/:id/variations', requireAuth, async (req, res) => {
  try {
    const { rows } = await db.execute({ sql: 'SELECT * FROM product_variations WHERE product_id = ? ORDER BY name', args: [req.params.id] });
    withoutCost(req, rows);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST create a variation
router.post('/:id/variations', requireAnyPermission('inventory_add', 'inventory_edit'), async (req, res) => {
  const { name, sku, barcode, attributes, price, price_modifier, cost, stock_qty, min_stock, active } = req.body;
  if (!name || !sku) return res.status(400).json({ error: 'Name and SKU are required' });
  try {
    const result = await db.execute({ sql: 'INSERT INTO product_variations (product_id,name,sku,barcode,attributes,price,price_modifier,cost,stock_qty,min_stock,active) VALUES (?,?,?,?,?,?,?,?,?,?,?)', args: [req.params.id, name, sku, barcode||null, JSON.stringify(attributes||{}), price!=null?price:null, price_modifier||0, cost!=null?cost:null, stock_qty||0, min_stock||5, active??1] });
    const { rows: [v] } = await db.execute({ sql: 'SELECT * FROM product_variations WHERE id = ?', args: [Number(result.lastInsertRowid)] });
    res.status(201).json(v);
  } catch(e) { res.status(400).json({ error: e.message }); }
});

// PUT update a variation
router.put('/:id/variations/:vid', requireAnyPermission('inventory_add', 'inventory_edit'), async (req, res) => {
  const { name, sku, barcode, attributes, price, price_modifier, cost, stock_qty, min_stock, active } = req.body;
  try {
    await db.execute({ sql: 'UPDATE product_variations SET name=?,sku=?,barcode=?,attributes=?,price=?,price_modifier=?,cost=?,stock_qty=?,min_stock=?,active=? WHERE id=? AND product_id=?', args: [name, sku, barcode||null, JSON.stringify(attributes||{}), price!=null?price:null, price_modifier||0, cost!=null?cost:null, stock_qty||0, min_stock||5, active??1, req.params.vid, req.params.id] });
    const { rows: [v] } = await db.execute({ sql: 'SELECT * FROM product_variations WHERE id = ?', args: [req.params.vid] });
    res.json(v);
  } catch(e) { res.status(400).json({ error: e.message }); }
});

// DELETE a variation
router.delete('/:id/variations/:vid', requireAnyPermission('inventory_add', 'inventory_edit'), async (req, res) => {
  try {
    await db.execute({ sql: 'DELETE FROM product_variations WHERE id = ? AND product_id = ?', args: [req.params.vid, req.params.id] });
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PATCH adjust stock for a variation
router.patch('/:id/variations/:vid/stock', requirePermission('inventory_adjust'), async (req, res) => {
  try {
    const { adjustment } = req.body;
    const adj = parseInt(adjustment) || 0;
    const { rows: [v] } = await db.execute({ sql: 'SELECT * FROM product_variations WHERE id = ? AND product_id = ?', args: [req.params.vid, req.params.id] });
    if (!v) return res.status(404).json({ error: 'Variation not found' });
    const newQty = Math.max(0, v.stock_qty + adj);
    await db.execute({ sql: 'UPDATE product_variations SET stock_qty = ? WHERE id = ?', args: [newQty, req.params.vid] });
    res.json({ stock_qty: newQty });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Rental accessory assignments ──────────────────────────────────────────
// Which accessory products can be bundled with a given rental item, and
// whether each one is mandatory (free) or optional (adds its own rental
// cost) — see routes/rentals.js's checkout handler for how these are billed.

router.get('/:id/accessories', requireAuth, async (req, res) => {
  try {
    const { rows } = await db.execute({ sql: `SELECT pa.id, pa.product_id, pa.accessory_product_id, pa.is_mandatory,
      p.sku, p.name, p.rental_classification, p.rental_rate, p.rental_weekly_rate, p.rental_monthly_rate, p.rental_hourly_rate,
      p.tax_rate, p.stock_qty
      FROM product_accessories pa JOIN products p ON pa.accessory_product_id = p.id
      WHERE pa.product_id = ? ORDER BY pa.is_mandatory DESC, p.name`, args: [req.params.id] });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/:id/accessories', requirePermission('rentals_manage_items'), async (req, res) => {
  try {
    const { accessory_product_id, is_mandatory } = req.body;
    if (!accessory_product_id) return res.status(400).json({ error: 'accessory_product_id is required' });
    if (Number(accessory_product_id) === Number(req.params.id)) return res.status(400).json({ error: 'An item cannot be its own accessory' });
    const { rows: [accProd] } = await db.execute({ sql: 'SELECT id, is_rental FROM products WHERE id = ?', args: [accessory_product_id] });
    if (!accProd || !accProd.is_rental) return res.status(400).json({ error: 'Accessory must be an existing rental item' });
    await db.execute({ sql: `INSERT INTO product_accessories (product_id, accessory_product_id, is_mandatory) VALUES (?, ?, ?)
      ON CONFLICT(product_id, accessory_product_id) DO UPDATE SET is_mandatory = excluded.is_mandatory`,
      args: [req.params.id, accessory_product_id, is_mandatory ? 1 : 0] });
    res.status(201).json({ success: true });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.delete('/:id/accessories/:accessoryId', requirePermission('rentals_manage_items'), async (req, res) => {
  try {
    await db.execute({ sql: 'DELETE FROM product_accessories WHERE product_id = ? AND id = ?', args: [req.params.id, req.params.accessoryId] });
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
