const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { requirePermission, requireAnyPermission, can } = require('../lib/permissions');
const { nextNumber } = require('../lib/nextNumber');
const { syncBinQty } = require('../lib/binSync');
const { resolveApprovalSignature } = require('../lib/signatures');
const { storeToday, fmtDate: fmtDay } = require('../lib/storeTime');
const { resolvePurchaseUnit, parseQty, stockUnits } = require('../lib/units');
const { goLive, addLot, startTracking, reclassifyToConsignment, lotsOnHand, round3, consignmentEnabled, costOn } = require('../lib/stockLots');
const settlement = require('../lib/consignmentSettlement');

// Consignment — supplier-owned stock (mounted at /api/consignment).
//   Agreement (CAG-): Purchasing drafts it (consignment_agreements) and
//   submits; Finance (consignment_finance) sets the revenue and output GCT
//   treatment (decision F3) and approves it — never their own.
//   Order (CON-) against an approved agreement, received in part or whole by
//   Consignment GRNs (CGRN-): Warehouse enters the delivery note and
//   quantities (consignment_receive); approval (consignment_grn_approve)
//   puts the stock on hand at the order's branch as supplier-owned lots.
// Nothing here posts to the ledger: the supplier owns the stock until it's
// sold (F5), so it's left out of Total Tools' inventory value.

const canView = requireAnyPermission('consignment', 'consignment_finance');
const err = (status, message) => Object.assign(new Error(message), { status });
const send = (res, e) => res.status(e.status || 500).json({ error: e.message, ...(e.status && e.code ? { code: e.code } : {}) });
const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const RESPONSIBLE = ['supplier', 'total_tools'];
const TRIGGERS = ['sale'];
const FREQUENCIES = ['monthly', 'fortnightly']; // fortnightly = every 14 days from the start date
const TREATMENTS = ['principal', 'agent'];

// ── Tracking ────────────────────────────────────────────────
router.get('/status', canView, async (req, res) => {
  try { res.json({ go_live: await goLive(db), enabled: consignmentEnabled() }); } catch (e) { send(res, e); }
});

// Starts tracking stock receipts: everything on hand becomes one opening
// owned receipt dated now (decision A1 follow-up). Needs consignment_go_live.
router.post('/go-live', requirePermission('consignment_go_live'), async (req, res) => {
  if (String(req.body.confirm || '') !== 'START') return res.status(400).json({ error: 'Type START to confirm' });
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const out = await startTracking(tx, req.employee?.id || null, req.body.opening || []);
    await tx.commit();
    committed = true;
    res.json(out);
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    send(res, e);
  }
});

// Supplier-owned stock already on hand: what could be entered — each item on
// an approved agreement, at each branch holding it, with how much there is
// (before go-live: the branch's stock; after: its Total Tools-owned units not
// reserved). For the Start screen and "Record supplier-owned stock".
router.get('/opening-candidates', requireAnyPermission('consignment_go_live', 'consignment_opening_record'), async (req, res) => {
  try {
    const live = await goLive(db);
    const { rows } = await db.execute({
      sql: `SELECT a.id AS agreement_id, a.agreement_number, s.name AS supplier_name, i.product_id, p.name AS product_name, p.sku, bi.branch_id, b.name AS branch_name,
              ${live ? `(SELECT COALESCE(SUM(l.qty_on_hand - COALESCE(l.qty_reserved, 0)), 0) FROM stock_lots l WHERE l.product_id = i.product_id AND l.branch_id = bi.branch_id AND l.owner = 'owned')` : 'bi.stock_qty'} AS available
            FROM consignment_agreements a JOIN suppliers s ON s.id = a.supplier_id JOIN consignment_agreement_items i ON i.agreement_id = a.id AND i.active = 1
            JOIN products p ON p.id = i.product_id JOIN branch_inventory bi ON bi.product_id = i.product_id AND bi.stock_qty > 0 JOIN branches b ON b.id = bi.branch_id AND b.active != 0
            WHERE a.status = 'approved' ORDER BY s.name, a.agreement_number, p.name, b.name`,
      args: [],
    });
    res.json({ go_live: live, rows: rows.filter(r => Number(r.available) > 0) });
  } catch (e) { send(res, e); }
});

// Entries of supplier-owned stock found on hand (at go-live and after).
router.get('/opening-stock', canView, async (req, res) => {
  try {
    const { rows } = await db.execute({
      sql: `SELECT o.*, a.agreement_number, s.name AS supplier_name, p.name AS product_name, b.name AS branch_name, e.first_name || ' ' || e.last_name AS entered_by_name
            FROM consignment_opening_stock o JOIN consignment_agreements a ON a.id = o.agreement_id LEFT JOIN suppliers s ON s.id = o.supplier_id
            JOIN products p ON p.id = o.product_id JOIN branches b ON b.id = o.branch_id LEFT JOIN employees e ON e.id = o.entered_by ORDER BY o.id DESC`,
      args: [],
    });
    res.json(rows);
  } catch (e) { send(res, e); }
});

// Agreement items received from their supplier as our own stock, past the
// consignment receive block with a manager's PIN (lib/consignmentOwnedReceipts.js).
// supplier_id, agreement_id, q (item/SKU/receipt #/PO #/reason).
router.get('/owned-receipts', canView, async (req, res) => {
  try {
    const { ownedSelect } = require('../lib/consignmentOwnedReceipts');
    const where = [], args = [];
    if (req.query.supplier_id) { where.push('o.supplier_id = ?'); args.push(Number(req.query.supplier_id)); }
    if (req.query.agreement_id) { where.push('o.agreement_id = ?'); args.push(Number(req.query.agreement_id)); }
    const q = String(req.query.q || '').trim();
    if (q) {
      where.push('(p.name LIKE ? OR p.sku LIKE ? OR pr.receipt_number LIKE ? OR dr.receipt_number LIKE ? OR po.po_number LIKE ? OR o.reason LIKE ? OR o.agreement_number LIKE ?)');
      args.push(...Array(7).fill(`%${q}%`));
    }
    const { rows } = await db.execute({ sql: `${ownedSelect()}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY o.id DESC LIMIT 500`, args });
    res.json(rows);
  } catch (e) { send(res, e); }
});

// After go-live: units recorded as Total Tools' that are really a supplier's.
// Needs consignment_opening_record; { lines: [{ agreement_id, product_id,
// branch_id, qty }], note } — all or none, one reason for the lot — or a
// single line's fields at the top level. Returns { recorded: [...] }.
router.post('/opening-stock', requirePermission('consignment_opening_record'), async (req, res) => {
  const body = req.body || {};
  const lines = Array.isArray(body.lines) ? body.lines : [body];
  if (!lines.length) return res.status(400).json({ error: 'Enter the agreement, item, branch and quantity' });
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const recorded = [];
    for (const [i, line] of lines.entries()) {
      try { recorded.push(await reclassifyToConsignment(tx, line || {}, body.note, req.employee?.id || null)); }
      catch (e) { if (lines.length > 1) e.message = `Line ${i + 1}: ${e.message}`; throw e; }
    }
    await tx.commit();
    committed = true;
    res.status(201).json(Array.isArray(body.lines) ? { recorded } : recorded[0]);
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    send(res, e);
  }
});

// ── Agreements ──────────────────────────────────────────────
const AGREEMENT_SELECT = `SELECT a.*, s.name AS supplier_name, s.supplier_number,
  ce.first_name || ' ' || ce.last_name AS created_by_name, ae.first_name || ' ' || ae.last_name AS approved_by_name,
  fe.first_name || ' ' || fe.last_name AS finance_set_by_name, re.first_name || ' ' || re.last_name AS rejected_by_name,
  (SELECT COUNT(*) FROM consignment_agreement_items i WHERE i.agreement_id = a.id AND i.active = 1) AS item_count,
  (SELECT COUNT(*) FROM consignment_agreement_items i WHERE i.agreement_id = a.id AND i.approval_status = 'pending') AS pending_item_count
  FROM consignment_agreements a JOIN suppliers s ON s.id = a.supplier_id
  LEFT JOIN employees ce ON ce.id = a.created_by LEFT JOIN employees ae ON ae.id = a.approved_by
  LEFT JOIN employees fe ON fe.id = a.finance_set_by LEFT JOIN employees re ON re.id = a.rejected_by`;

async function loadAgreement(id) {
  const { rows: [a] } = await db.execute({ sql: `${AGREEMENT_SELECT} WHERE a.id = ?`, args: [id] });
  if (!a) return null;
  const today = storeToday();
  const { rows: items } = await db.execute({
    sql: `SELECT i.id, i.product_id, i.active, i.uom_id, i.purchase_unit, i.units_per, p.name AS product_name, p.sku, ${BASE_UNIT_SQL} AS base_unit_name,
            i.added_at, i.added_from_grn_id, (SELECT g.grn_number FROM consignment_grns g WHERE g.id = i.added_from_grn_id) AS added_from_grn_number,
            (SELECT ae.first_name || ' ' || ae.last_name FROM employees ae WHERE ae.id = i.added_by) AS added_by_name, i.added_by,
            i.approval_status, i.approved_at, i.rejected_at, i.rejection_reason,
            (SELECT pe.first_name || ' ' || pe.last_name FROM employees pe WHERE pe.id = i.approved_by) AS item_approved_by_name,
            (SELECT re2.first_name || ' ' || re2.last_name FROM employees re2 WHERE re2.id = i.rejected_by) AS item_rejected_by_name
          FROM consignment_agreement_items i JOIN products p ON p.id = i.product_id
          WHERE i.agreement_id = ? ORDER BY p.name`,
    args: [a.id],
  });
  for (const it of items) {
    const { rows: costs } = await db.execute({
      sql: `SELECT c.id, c.cost, c.effective_from, c.created_at, e.first_name || ' ' || e.last_name AS created_by_name,
              c.updated_at, (SELECT ue.first_name || ' ' || ue.last_name FROM employees ue WHERE ue.id = c.updated_by) AS updated_by_name
            FROM consignment_agreement_costs c
            LEFT JOIN employees e ON e.id = c.created_by WHERE c.agreement_item_id = ? ORDER BY c.effective_from DESC, c.id DESC`,
      args: [it.id],
    });
    // not_started: the cost hasn't taken effect, so nothing has been priced at it yet — it can be corrected or removed.
    it.costs = costs.map(c => ({ ...c, unit_cost: perUnit(c.cost, it.units_per), not_started: c.effective_from > today }));
    const { rows: removed } = await db.execute({
      sql: `SELECT r.cost_id, r.cost, r.effective_from, r.reason, r.removed_at, r.created_at,
              (SELECT e.first_name || ' ' || e.last_name FROM employees e WHERE e.id = r.removed_by) AS removed_by_name,
              (SELECT e.first_name || ' ' || e.last_name FROM employees e WHERE e.id = r.created_by) AS created_by_name
            FROM consignment_cost_removals r WHERE r.agreement_item_id = ? ORDER BY r.removed_at DESC, r.id DESC`,
      args: [it.id],
    });
    it.removed_costs = removed.map(r => ({ ...r, unit_cost: perUnit(r.cost, it.units_per) }));
    const { rows: fixes } = await db.execute({
      sql: `SELECT x.cost_id, x.old_cost, x.new_cost, x.effective_from, x.reason, x.price_set, x.corrected_at,
              (SELECT e.first_name || ' ' || e.last_name FROM employees e WHERE e.id = x.corrected_by) AS corrected_by_name
            FROM consignment_cost_corrections x WHERE x.agreement_item_id = ? ORDER BY x.corrected_at DESC, x.id DESC`,
      args: [it.id],
    });
    it.cost_corrections = fixes.map(x => ({ ...x, old_unit_cost: perUnit(x.old_cost, it.units_per), new_unit_cost: perUnit(x.new_cost, it.units_per) }));
    const now = costs.find(c => c.effective_from <= today);
    it.current_cost = now ? Number(now.cost) : null; // per stock unit
    it.unit_label = unitLabelOf(it.purchase_unit, it.units_per, it.base_unit_name);
    it.stock_unit = it.base_unit_name || 'Each';
    it.current_unit_cost = perUnit(it.current_cost, it.units_per); // per the line's unit
  }
  a.items = items;
  a.pending_item_count = items.filter(i => i.approval_status === 'pending').length;
  // Correct agreed costs (Finance): which items still can be — nothing priced at their costs yet.
  const priced = await costsPricedState(db, a.id);
  for (const it of items) {
    it.cost_correction_blocked = priced.recon ? `${priced.recon} has been approved for this agreement`
      : priced.products.has(Number(it.product_id)) ? 'Sales, layaways or work orders have already been priced at its cost' : null;
  }
  a.can_correct_costs = a.status === 'approved' && items.some(i => i.active && !i.cost_correction_blocked && i.costs.length);
  const locked = await lockedThrough(db, a.id);
  a.costs_locked_through = locked ? locked.last : null;
  a.costs_earliest_from = locked ? locked.next : null;
  return a;
}

// What's already been priced at the agreement's costs: any approved
// reconciliation (its settlement is at those costs) blocks every item; a
// consignment sale, layaway or work-order allocation, or a Books posting,
// blocks its item. Until then a wrong agreed cost has cost nobody anything.
async function costsPricedState(executor, agreementId) {
  const { rows: [r] } = await executor.execute({ sql: "SELECT recon_number FROM consignment_reconciliations WHERE agreement_id = ? AND status = 'approved' ORDER BY id LIMIT 1", args: [agreementId] });
  const { rows } = await executor.execute({
    sql: `SELECT product_id FROM sale_lot_allocations WHERE agreement_id = ? AND owner = 'consignment'
          UNION SELECT product_id FROM layaway_lot_allocations WHERE agreement_id = ? AND owner = 'consignment'
          UNION SELECT product_id FROM work_order_lot_allocations WHERE agreement_id = ? AND owner = 'consignment'
          UNION SELECT product_id FROM consignment_postings WHERE agreement_id = ? AND product_id IS NOT NULL`,
    args: [agreementId, agreementId, agreementId, agreementId],
  });
  return { recon: r ? r.recon_number : null, products: new Set(rows.map(x => Number(x.product_id))) };
}

// The latest period reconciled and approved (locked) for the agreement, or null.
// A cost version runs until the next one, so one starting on or before the end
// of a locked period would reprice it: new or corrected costs start after it.
async function lockedThrough(executor, agreementId) {
  const { rows } = await executor.execute({ sql: "SELECT recon_number, period FROM consignment_reconciliations WHERE agreement_id = ? AND status = 'approved'", args: [agreementId] });
  let best = null;
  for (const r of rows) {
    const b = periodBounds(r.period);
    if (!best || b.last > best.last) best = { ...b, recon_number: r.recon_number, period: r.period };
  }
  return best;
}

async function lockedPeriodError(executor, agreementId, day) {
  const locked = await lockedThrough(executor, agreementId);
  if (locked && day <= locked.last) return err(400, `${locked.recon_number} has locked ${periodLabel(locked.period)} — an agreed cost can start from ${fmtDay(locked.next)} at the earliest`);
  return null;
}

router.get('/agreements', canView, async (req, res) => {
  try {
    const { status, supplier_id } = req.query;
    let sql = `${AGREEMENT_SELECT} WHERE 1=1`;
    const args = [];
    if (status) { sql += ' AND a.status = ?'; args.push(status); }
    if (supplier_id) { sql += ' AND a.supplier_id = ?'; args.push(supplier_id); }
    if (req.query.pending_items === '1') sql += " AND EXISTS (SELECT 1 FROM consignment_agreement_items pi WHERE pi.agreement_id = a.id AND pi.approval_status = 'pending')";
    sql += ' ORDER BY a.id DESC LIMIT 500';
    res.json((await db.execute({ sql, args })).rows);
  } catch (e) { send(res, e); }
});

router.get('/agreements/:id', canView, async (req, res) => {
  try {
    const a = await loadAgreement(req.params.id);
    if (!a) return res.status(404).json({ error: 'Agreement not found' });
    res.json(a);
  } catch (e) { send(res, e); }
});

// Body: supplier_id, start_date, end_date, ownership_terms, billable_rule,
// shortage_responsibility, damage_responsibility, allow_work_orders,
// allow_shop_use, payment_terms, notes, items: [{ product_id, cost, effective_from? }].
async function validateAgreement(b) {
  if (!b.supplier_id) throw err(400, 'Choose the supplier');
  const { rows: [sup] } = await db.execute({ sql: 'SELECT id FROM suppliers WHERE id = ?', args: [b.supplier_id] });
  if (!sup) throw err(400, 'Supplier not found');
  if (!isDay(b.start_date)) throw err(400, 'Enter the date the agreement starts');
  if (b.end_date && !isDay(b.end_date)) throw err(400, 'The end date is not a valid date');
  if (b.end_date && b.end_date < b.start_date) throw err(400, 'The end date is before the start date');
  if (!String(b.ownership_terms || '').trim()) throw err(400, 'Enter the ownership terms — when the stock stops being the supplier\'s');
  for (const k of ['shortage_responsibility', 'damage_responsibility']) if (b[k] && !RESPONSIBLE.includes(b[k])) throw err(400, 'Responsibility is the supplier or Total Tools');
  if (b.billing_trigger && !TRIGGERS.includes(b.billing_trigger)) throw err(400, 'Billing trigger must be a completed sale');
  if (b.settlement_frequency && !FREQUENCIES.includes(b.settlement_frequency)) throw err(400, 'Settlement is monthly or every 14 days');
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) throw err(400, 'Add at least one item with its agreed cost');
  return validateItems(items);
}

// Each line: a stocked retail item without variations, once, with an agreed
// cost (per the line's unit, uom_id) — resolved into it.unit.
async function validateItems(items) {
  const seen = new Set();
  for (const it of items) {
    if (!it.product_id) throw err(400, 'Each line needs an item');
    if (seen.has(Number(it.product_id))) throw err(400, 'An item is on the agreement twice');
    seen.add(Number(it.product_id));
    const { rows: [p] } = await db.execute({ sql: 'SELECT id, name, base_unit_id, is_rental, is_service, is_non_inventory, (SELECT COUNT(*) FROM product_variations v WHERE v.product_id = products.id AND v.active = 1) AS variations FROM products WHERE id = ?', args: [it.product_id] });
    if (!p) throw err(400, 'Item not found');
    if (p.is_rental || p.is_service || p.is_non_inventory) throw err(400, `${p.name} isn't a stocked retail item`);
    if (Number(p.variations) > 0) throw err(400, `${p.name} has variations — consignment is tracked per item, so it can't go on an agreement`);
    if (!(Number(it.cost) >= 0) || it.cost === '' || it.cost == null) throw err(400, `Enter the agreed cost for ${p.name}`);
    // The unit the supplier deals in; the agreed cost is per that unit.
    try { it.unit = await resolvePurchaseUnit(db, p, it.uom_id ?? null); } catch (e) { throw err(400, e.message); }
    it.product_name = p.name;
  }
  return items;
}

// Agreed costs are kept per stock unit (what sales, returns and billing
// count in); entered per the line's unit.
const perStockUnit = (cost, unitsPer) => Math.round((Number(cost) / (Number(unitsPer) || 1)) * 1e6) / 1e6;
const perUnit = (cost, unitsPer) => cost == null ? null : Math.round(Number(cost) * (Number(unitsPer) || 1) * 100) / 100;
// "Case of 12", "Yard", or the stock unit's name.
const unitLabelOf = (purchaseUnit, unitsPer, baseName) => {
  const per = Number(unitsPer) || 1;
  if (!purchaseUnit || per === 1) return purchaseUnit || baseName || 'Each';
  return Number.isInteger(per) ? `${purchaseUnit} of ${per}` : purchaseUnit;
};
const BASE_UNIT_SQL = `(SELECT u.name FROM units_of_measure u WHERE u.id = p.base_unit_id)`;

async function writeItems(tx, agreementId, items, startDate, employeeId) {
  await tx.execute({ sql: 'DELETE FROM consignment_agreement_costs WHERE agreement_item_id IN (SELECT id FROM consignment_agreement_items WHERE agreement_id = ?)', args: [agreementId] });
  await tx.execute({ sql: 'DELETE FROM consignment_agreement_items WHERE agreement_id = ?', args: [agreementId] });
  for (const it of items) {
    const u = it.unit || { uom_id: null, purchase_unit: null, units_per: 1 };
    const r = await tx.execute({ sql: 'INSERT INTO consignment_agreement_items (agreement_id, product_id, uom_id, purchase_unit, units_per) VALUES (?,?,?,?,?)', args: [agreementId, it.product_id, u.uom_id, u.purchase_unit, Number(u.units_per) || 1] });
    await tx.execute({ sql: 'INSERT INTO consignment_agreement_costs (agreement_item_id, cost, effective_from, created_by) VALUES (?,?,?,?)',
      args: [Number(r.lastInsertRowid), perStockUnit(it.cost, u.units_per), isDay(it.effective_from) ? it.effective_from : startDate, employeeId] });
  }
}

const AGREEMENT_FIELDS = b => [b.supplier_id, b.start_date, b.end_date || null, String(b.ownership_terms).trim(), b.billing_trigger || 'sale',
  String(b.billable_rule || '').trim() || 'Qualifying sales less eligible returns, plus approved shortages or damage Total Tools is responsible for',
  b.shortage_responsibility || 'supplier', b.damage_responsibility || 'supplier', b.allow_work_orders ? 1 : 0, b.allow_shop_use ? 1 : 0,
  b.settlement_frequency || 'monthly', String(b.payment_terms || '').trim() || null, String(b.notes || '').trim() || null];

router.post('/agreements', requirePermission('consignment_agreements'), async (req, res) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const items = await validateAgreement(req.body);
    const number = await nextNumber(tx, 'consignment_agreements', 'agreement_number', 'CAG-', 6);
    const r = await tx.execute({
      sql: `INSERT INTO consignment_agreements (agreement_number, supplier_id, start_date, end_date, ownership_terms, billing_trigger, billable_rule,
              shortage_responsibility, damage_responsibility, allow_work_orders, allow_shop_use, settlement_frequency, payment_terms, notes, created_by, status, submitted_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [number, ...AGREEMENT_FIELDS(req.body), req.employee?.id || null, req.body.submit ? 'submitted' : 'draft', req.body.submit ? new Date().toISOString() : null],
    });
    const id = Number(r.lastInsertRowid);
    await writeItems(tx, id, items, req.body.start_date, req.employee?.id || null);
    await tx.commit();
    committed = true;
    res.status(201).json(await loadAgreement(id));
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    send(res, e);
  }
});

// Edited only as a draft or after rejection (back to draft, or submitted again).
router.put('/agreements/:id', requirePermission('consignment_agreements'), async (req, res) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const { rows: [a] } = await tx.execute({ sql: 'SELECT * FROM consignment_agreements WHERE id = ?', args: [req.params.id] });
    if (!a) throw err(404, 'Agreement not found');
    if (!['draft', 'rejected'].includes(a.status)) throw err(400, `${a.agreement_number} is ${a.status} — only a draft or rejected agreement can be edited`);
    const items = await validateAgreement(req.body);
    await tx.execute({
      sql: `UPDATE consignment_agreements SET supplier_id=?, start_date=?, end_date=?, ownership_terms=?, billing_trigger=?, billable_rule=?, shortage_responsibility=?,
              damage_responsibility=?, allow_work_orders=?, allow_shop_use=?, settlement_frequency=?, payment_terms=?, notes=?, status=?, submitted_at=?,
              rejected_by=NULL, rejected_at=NULL WHERE id=?`,
      args: [...AGREEMENT_FIELDS(req.body), req.body.submit ? 'submitted' : 'draft', req.body.submit ? new Date().toISOString() : null, a.id],
    });
    await writeItems(tx, a.id, items, req.body.start_date, req.employee?.id || null);
    await tx.commit();
    committed = true;
    res.json(await loadAgreement(a.id));
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    send(res, e);
  }
});

router.post('/agreements/:id/submit', requirePermission('consignment_agreements'), async (req, res) => {
  try {
    const r = await db.execute({ sql: "UPDATE consignment_agreements SET status = 'submitted', submitted_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('draft', 'rejected')", args: [req.params.id] });
    if (!r.rowsAffected) return res.status(400).json({ error: 'Only a draft or rejected agreement can be submitted' });
    res.json(await loadAgreement(req.params.id));
  } catch (e) { send(res, e); }
});

// Finance's part (F3): revenue treatment — principal (gross sales revenue,
// excluding GCT) or agent (commission / fee) — and the output GCT treatment.
router.post('/agreements/:id/finance', requirePermission('consignment_finance'), async (req, res) => {
  try {
    const treatment = String(req.body.revenue_treatment || '');
    if (!TREATMENTS.includes(treatment)) return res.status(400).json({ error: 'Choose the revenue treatment: principal or agent' });
    const gct = String(req.body.output_gct_treatment || '').trim();
    if (!gct) return res.status(400).json({ error: 'Enter the output GCT treatment for this arrangement' });
    const r = await db.execute({
      sql: `UPDATE consignment_agreements SET revenue_treatment = ?, output_gct_treatment = ?, finance_notes = ?, finance_set_by = ?, finance_set_at = CURRENT_TIMESTAMP
            WHERE id = ? AND status IN ('draft', 'submitted')`,
      args: [treatment, gct, String(req.body.finance_notes || '').trim() || null, req.employee?.id || null, req.params.id],
    });
    if (!r.rowsAffected) return res.status(400).json({ error: 'The treatment is set before the agreement is approved' });
    res.json(await loadAgreement(req.params.id));
  } catch (e) { send(res, e); }
});

router.post('/agreements/:id/approve', requirePermission('consignment_finance'), async (req, res) => {
  try {
    const a = await loadAgreement(req.params.id);
    if (!a) return res.status(404).json({ error: 'Agreement not found' });
    if (a.status !== 'submitted') return res.status(400).json({ error: `${a.agreement_number} isn't waiting for approval` });
    if (Number(a.created_by) === Number(req.employee?.id)) return res.status(403).json({ error: 'You drafted this agreement, so someone else has to approve it' });
    if (!a.revenue_treatment || !a.output_gct_treatment) return res.status(400).json({ error: 'Set the revenue and output GCT treatment first (Finance)' });
    let sig;
    try { sig = await resolveApprovalSignature(db, req.employee?.id, req.body.signature); }
    catch (e) { return res.status(e.status || 500).json({ error: e.message, code: e.code }); }
    await db.execute({ sql: "UPDATE consignment_agreements SET status = 'approved', approved_by = ?, approved_at = CURRENT_TIMESTAMP, approval_signature = ? WHERE id = ? AND status = 'submitted'", args: [req.employee?.id || null, sig, a.id] });
    res.json(await loadAgreement(a.id));
  } catch (e) { send(res, e); }
});

router.post('/agreements/:id/reject', requirePermission('consignment_finance'), async (req, res) => {
  try {
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Give the reason' });
    const r = await db.execute({ sql: "UPDATE consignment_agreements SET status = 'rejected', rejected_by = ?, rejected_at = CURRENT_TIMESTAMP, rejection_reason = ? WHERE id = ? AND status = 'submitted'", args: [req.employee?.id || null, reason, req.params.id] });
    if (!r.rowsAffected) return res.status(400).json({ error: "This agreement isn't waiting for approval" });
    res.json(await loadAgreement(req.params.id));
  } catch (e) { send(res, e); }
});

// A new agreed cost from a date (A8): sales qualifying on or after it are
// owed at the new cost; earlier ones keep theirs.
router.post('/agreements/:id/costs', requirePermission('consignment_agreements'), async (req, res) => {
  try {
    const { product_id, effective_from } = req.body;
    const cost = Number(req.body.cost);
    if (!(cost >= 0) || req.body.cost === '' || req.body.cost == null) return res.status(400).json({ error: 'Enter the agreed cost' });
    if (!isDay(effective_from)) return res.status(400).json({ error: 'Enter the date the cost takes effect' });
    const { rows: [it] } = await db.execute({ sql: 'SELECT i.id, i.units_per, i.approval_status FROM consignment_agreement_items i JOIN consignment_agreements a ON a.id = i.agreement_id WHERE i.agreement_id = ? AND i.product_id = ? AND a.status != \'ended\'', args: [req.params.id, product_id] });
    if (!it || it.approval_status === 'rejected') return res.status(400).json({ error: "That item isn't on this agreement" });
    if (it.approval_status === 'pending') return res.status(400).json({ error: 'That item is waiting for Finance to approve it on the agreement — its cost can be changed once it is approved' });
    const locked = await lockedPeriodError(db, req.params.id, effective_from);
    if (locked) throw locked;
    // Entered per the agreement line's unit.
    await db.execute({ sql: 'INSERT INTO consignment_agreement_costs (agreement_item_id, cost, effective_from, created_by) VALUES (?,?,?,?)', args: [it.id, perStockUnit(cost, it.units_per), effective_from, req.employee?.id || null] });
    res.json(await loadAgreement(req.params.id));
  } catch (e) { send(res, e); }
});

// A cost version that hasn't taken effect yet (effective_from after store
// today) can be corrected or removed: no sale, layaway, work order or
// reconciliation has been priced at it. Once it's in effect it stays; a change
// is a new version (POST /costs).
async function pendingCost(agreementId, costId) {
  const { rows: [c] } = await db.execute({
    sql: `SELECT c.*, i.units_per, i.product_id, a.status AS agreement_status, a.start_date FROM consignment_agreement_costs c
          JOIN consignment_agreement_items i ON i.id = c.agreement_item_id JOIN consignment_agreements a ON a.id = i.agreement_id
          WHERE c.id = ? AND i.agreement_id = ?`,
    args: [costId, agreementId],
  });
  if (!c) throw err(404, 'Cost not found on this agreement');
  if (c.agreement_status === 'ended') throw err(400, 'This agreement has ended');
  if (!(c.effective_from > storeToday())) throw err(400, `That cost took effect on ${fmtDay(c.effective_from)} — add a new cost from a date instead`);
  return c;
}

router.patch('/agreements/:id/costs/:costId', requirePermission('consignment_agreements'), async (req, res) => {
  try {
    const c = await pendingCost(req.params.id, req.params.costId);
    const cost = req.body.cost === undefined ? null : Number(req.body.cost);
    if (req.body.cost !== undefined && (req.body.cost === '' || req.body.cost === null || !(cost >= 0))) throw err(400, 'Enter the agreed cost');
    const day = req.body.effective_from === undefined ? c.effective_from : String(req.body.effective_from);
    if (!isDay(day)) throw err(400, 'Enter the date the cost takes effect');
    if (!(day > storeToday())) throw err(400, "A corrected cost has to start after today — to change today's cost, add a new cost instead");
    // The item's first cost covers it from the start: moving it later would leave days with no cost.
    const { rows: [first] } = await db.execute({ sql: 'SELECT id, effective_from FROM consignment_agreement_costs WHERE agreement_item_id = ? ORDER BY effective_from, id LIMIT 1', args: [c.agreement_item_id] });
    if (first && first.id === c.id && day > c.effective_from) throw err(400, `This is the item's first agreed cost, from ${fmtDay(c.effective_from)} — it can't start later`);
    const locked = await lockedPeriodError(db, req.params.id, day);
    if (locked) throw locked;
    await db.execute({
      sql: 'UPDATE consignment_agreement_costs SET cost = ?, effective_from = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      args: [cost == null ? c.cost : perStockUnit(cost, c.units_per), day, req.employee?.id || null, c.id],
    });
    res.json(await loadAgreement(req.params.id));
  } catch (e) { send(res, e); }
});

router.delete('/agreements/:id/costs/:costId', requirePermission('consignment_agreements'), async (req, res) => {
  try {
    const c = await pendingCost(req.params.id, req.params.costId);
    const { rows: [{ n }] } = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM consignment_agreement_costs WHERE agreement_item_id = ?', args: [c.agreement_item_id] });
    if (Number(n) <= 1) throw err(400, "That's the item's only agreed cost — correct it instead of removing it");
    const { rows: [first] } = await db.execute({ sql: 'SELECT id FROM consignment_agreement_costs WHERE agreement_item_id = ? ORDER BY effective_from, id LIMIT 1', args: [c.agreement_item_id] });
    if (first.id === c.id) throw err(400, "That's the item's first agreed cost — correct it instead of removing it");
    const reason = String(req.body?.reason || '').trim() || null;
    await db.batch([
      { sql: `INSERT INTO consignment_cost_removals (agreement_item_id, cost_id, cost, effective_from, created_by, created_at, updated_by, updated_at, reason, removed_by)
              VALUES (?,?,?,?,?,?,?,?,?,?)`,
        args: [c.agreement_item_id, c.id, c.cost, c.effective_from, c.created_by, c.created_at, c.updated_by, c.updated_at, reason, req.employee?.id || null] },
      { sql: 'DELETE FROM consignment_agreement_costs WHERE id = ?', args: [c.id] },
    ], 'write');
    res.json(await loadAgreement(req.params.id));
  } catch (e) { send(res, e); }
});

// Correct agreed costs (Finance): when the figures entered weren't the
// supplier's costs (e.g. their recommended selling prices), the cost versions
// are corrected in place — allowed only while nothing has been priced at them
// (costsPricedState). Body: reason, lines [{ cost_id, cost (per the item's
// unit) }], set_shelf_price (the figure replaced on each item's current cost
// becomes its selling price for that unit — needs inventory_edit). Supplier-
// owned stock lots carrying the old cost are moved to the new one. Logged in
// consignment_cost_corrections.
router.post('/agreements/:id/correct-costs', requirePermission('consignment_finance'), async (req, res) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const reason = String(req.body.reason || '').trim();
    if (!reason) throw err(400, 'Give the reason for correcting the agreed costs');
    const lines = Array.isArray(req.body.lines) ? req.body.lines : [];
    if (!lines.length) throw err(400, 'Enter at least one corrected cost');
    const setShelf = !!req.body.set_shelf_price;
    if (setShelf && !can(req.employee?.permissions, 'inventory_edit')) throw err(403, 'Setting selling prices needs Edit Inventory permission');
    const { rows: [a] } = await tx.execute({ sql: 'SELECT id, agreement_number, status FROM consignment_agreements WHERE id = ?', args: [req.params.id] });
    if (!a) throw err(404, 'Agreement not found');
    if (a.status !== 'approved') throw err(400, `${a.agreement_number} is ${a.status} — only an approved agreement's costs are corrected here (a draft or rejected one is edited)`);
    const priced = await costsPricedState(tx, a.id);
    if (priced.recon) throw err(400, `${priced.recon} has been approved for ${a.agreement_number}, so its costs have been billed — add a new cost from a date instead, and correct what was billed at settlement`);
    const today = storeToday();
    const seen = new Set();
    const changed = [];
    for (const l of lines) {
      const costId = Number(l.cost_id);
      if (seen.has(costId)) throw err(400, 'A cost is listed twice');
      seen.add(costId);
      const { rows: [c] } = await tx.execute({
        sql: `SELECT c.id, c.cost, c.effective_from, c.agreement_item_id, i.product_id, i.uom_id, i.units_per, i.active, p.name AS product_name, p.base_unit_id, p.price AS product_price,
                (SELECT pu.price FROM product_units pu WHERE pu.product_id = p.id AND pu.unit_id = i.uom_id) AS unit_price,
                EXISTS (SELECT 1 FROM product_units pu WHERE pu.product_id = p.id AND pu.unit_id = i.uom_id) AS has_unit_row
              FROM consignment_agreement_costs c JOIN consignment_agreement_items i ON i.id = c.agreement_item_id JOIN products p ON p.id = i.product_id
              WHERE c.id = ? AND i.agreement_id = ?`,
        args: [costId, a.id],
      });
      if (!c) throw err(400, "A cost isn't on this agreement");
      if (priced.products.has(Number(c.product_id))) throw err(400, `${c.product_name} has already been sold, laid away or issued at its agreed cost — add a new cost from a date instead, and correct what was billed at settlement`);
      if (l.cost === '' || l.cost == null || !(Number(l.cost) >= 0)) throw err(400, `Enter the corrected cost for ${c.product_name}`);
      const newCost = perStockUnit(Number(l.cost), c.units_per);
      if (Math.abs(newCost - Number(c.cost)) < 0.0000005) continue;
      changed.push({ ...c, newCost });
    }
    if (!changed.length) throw err(400, 'None of the costs were changed');
    // The figure being replaced on each item's current version (in effect today, else its first) = its shelf price.
    const shelf = new Map();
    if (setShelf) {
      for (const c of changed) {
        const { rows: vers } = await tx.execute({ sql: 'SELECT id, effective_from FROM consignment_agreement_costs WHERE agreement_item_id = ? ORDER BY effective_from DESC, id DESC', args: [c.agreement_item_id] });
        const cur = vers.find(v => v.effective_from <= today) || vers[vers.length - 1];
        if (cur && Number(cur.id) === Number(c.id)) shelf.set(c.id, Math.round(Number(c.cost) * (Number(c.units_per) || 1) * 100) / 100);
      }
    }
    const shelfSkipped = [];
    for (const c of changed) {
      let priceBefore = null, priceSet = null;
      if (shelf.has(c.id)) {
        const base = c.uom_id == null || Number(c.uom_id) === Number(c.base_unit_id);
        if (base || Number(c.has_unit_row)) {
          priceSet = shelf.get(c.id);
          priceBefore = base ? c.product_price : c.unit_price;
          if (base) await tx.execute({ sql: 'UPDATE products SET price = ? WHERE id = ?', args: [priceSet, c.product_id] });
          else await tx.execute({ sql: 'UPDATE product_units SET price = ? WHERE product_id = ? AND unit_id = ?', args: [priceSet, c.product_id, c.uom_id] });
        } else shelfSkipped.push(c.product_name);
      }
      await tx.execute({ sql: 'UPDATE consignment_agreement_costs SET cost = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', args: [c.newCost, req.employee?.id || null, c.id] });
      // Supplier-owned stock received at the old cost carries the new one.
      await tx.execute({ sql: "UPDATE stock_lots SET unit_cost = ? WHERE owner = 'consignment' AND agreement_id = ? AND product_id = ? AND ABS(unit_cost - ?) < 0.0000005", args: [c.newCost, a.id, c.product_id, Number(c.cost)] });
      await tx.execute({
        sql: `INSERT INTO consignment_cost_corrections (agreement_id, agreement_item_id, cost_id, effective_from, old_cost, new_cost, reason, price_before, price_set, corrected_by)
              VALUES (?,?,?,?,?,?,?,?,?,?)`,
        args: [a.id, c.agreement_item_id, c.id, c.effective_from, Number(c.cost), c.newCost, reason, priceBefore, priceSet, req.employee?.id || null],
      });
    }
    await tx.commit();
    committed = true;
    res.json({ ...(await loadAgreement(a.id)), corrected: changed.length, shelf_prices_set: shelf.size - shelfSkipped.length, shelf_skipped: shelfSkipped });
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    send(res, e);
  }
});

// More items on an approved agreement (the supplier starts consigning another
// product). Added by consignment_agreements, they wait for Finance:
// approval_status 'pending' with active = 0, so they can't be ordered or
// received (every use reads active = 1) until POST /items/approve. Body:
// items [{ product_id, uom_id?, cost (per that unit) }], effective_from (the
// cost's first day; default today, not before the agreement starts or after
// it ends). Refused for an item already on it or waiting on it, or on another
// submitted/approved agreement with the same supplier (orders, the PO receive
// block and Move to Consignment Order would not know which one it's under).
// A rejected item can be put forward again.
router.post('/agreements/:id/items', requirePermission('consignment_agreements'), async (req, res) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const { rows: [a] } = await tx.execute({ sql: 'SELECT * FROM consignment_agreements WHERE id = ?', args: [req.params.id] });
    if (!a) throw err(404, 'Agreement not found');
    if (['draft', 'rejected'].includes(a.status)) throw err(400, `${a.agreement_number} is still a ${a.status} — add the items with Edit`);
    if (a.status !== 'approved') throw err(400, `${a.agreement_number} is ${a.status} — items can be added once it's approved, and not after it has ended`);
    const day = req.body.effective_from ? String(req.body.effective_from) : storeToday();
    if (!isDay(day)) throw err(400, 'The effective date is not a valid date');
    if (a.start_date && day < a.start_date) throw err(400, `The agreed cost can't start before the agreement does (${a.start_date})`);
    if (a.end_date && day > a.end_date) throw err(400, `The agreement ends on ${a.end_date}, before that date`);
    const items = Array.isArray(req.body.items) ? req.body.items.filter(i => i && i.product_id) : [];
    if (!items.length) throw err(400, 'Add at least one item with its agreed cost');
    await validateItems(items);
    for (const it of items) {
      const { rows: [here] } = await tx.execute({ sql: 'SELECT id, active, approval_status FROM consignment_agreement_items WHERE agreement_id = ? AND product_id = ?', args: [a.id, it.product_id] });
      if (here && here.approval_status === 'pending') throw err(400, `${it.product_name} is already waiting for Finance to approve it on ${a.agreement_number}`);
      if (here && here.approval_status === 'rejected') it.replaces = Number(here.id);
      else if (here) throw err(400, `${it.product_name} is already on ${a.agreement_number}${Number(here.active) ? '' : ' (taken off it)'}`);
      const other = await otherAgreementWith(tx, it.product_id, a, true);
      if (other) throw err(400, `${it.product_name} is already on ${other.agreement_number} with this supplier`);
    }
    for (const it of items) {
      const u = it.unit || { uom_id: null, purchase_unit: null, units_per: 1 };
      if (it.replaces) {
        await tx.execute({ sql: 'DELETE FROM consignment_agreement_costs WHERE agreement_item_id = ?', args: [it.replaces] });
        await tx.execute({ sql: 'DELETE FROM consignment_agreement_items WHERE id = ?', args: [it.replaces] });
      }
      const r = await tx.execute({ sql: `INSERT INTO consignment_agreement_items (agreement_id, product_id, active, approval_status, uom_id, purchase_unit, units_per, added_by, added_at)
          VALUES (?,?,0,'pending',?,?,?,?,CURRENT_TIMESTAMP)`, args: [a.id, it.product_id, u.uom_id, u.purchase_unit, Number(u.units_per) || 1, req.employee?.id || null] });
      await tx.execute({ sql: 'INSERT INTO consignment_agreement_costs (agreement_item_id, cost, effective_from, created_by) VALUES (?,?,?,?)',
        args: [Number(r.lastInsertRowid), perStockUnit(it.cost, u.units_per), day, req.employee?.id || null] });
    }
    await tx.commit();
    committed = true;
    console.log(`[consignment] ${items.length} item(s) put forward for ${a.agreement_number} by employee ${req.employee?.id || '?'}; waiting for Finance`);
    res.status(201).json(await loadAgreement(a.id));
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    send(res, e);
  }
});

// The same supplier's other submitted/approved agreement holding the item
// (with pending = true, also one where it's waiting for approval).
async function otherAgreementWith(ex, productId, a, pending) {
  const { rows: [other] } = await ex.execute({
    sql: `SELECT a2.agreement_number FROM consignment_agreement_items i JOIN consignment_agreements a2 ON a2.id = i.agreement_id
          WHERE i.product_id = ? AND (i.active = 1${pending ? " OR i.approval_status = 'pending'" : ''}) AND a2.supplier_id = ? AND a2.id != ? AND a2.status IN ('submitted', 'approved') LIMIT 1`,
    args: [productId, a.supplier_id, a.id],
  });
  return other || null;
}

// Pending items on an agreement named by item_ids (all pending when omitted).
async function pendingItems(ex, a, itemIds) {
  const { rows } = await ex.execute({
    sql: `SELECT i.*, p.name AS product_name FROM consignment_agreement_items i JOIN products p ON p.id = i.product_id
          WHERE i.agreement_id = ? AND i.approval_status = 'pending' ORDER BY p.name`,
    args: [a.id],
  });
  const ids = Array.isArray(itemIds) && itemIds.length ? new Set(itemIds.map(Number)) : null;
  const chosen = ids ? rows.filter(r => ids.has(Number(r.id))) : rows;
  if (ids && chosen.length !== ids.size) throw err(400, 'Some of those items are no longer waiting for approval — reopen the agreement');
  if (!chosen.length) throw err(400, `Nothing on ${a.agreement_number} is waiting for approval`);
  return chosen;
}

// Finance approves added items (consignment_finance, signature, never items
// they put forward themselves): they go live on the agreement — orderable,
// receivable, and the PO receive block covers them.
router.post('/agreements/:id/items/approve', requirePermission('consignment_finance'), async (req, res) => {
  try {
    const { rows: [a] } = await db.execute({ sql: 'SELECT * FROM consignment_agreements WHERE id = ?', args: [req.params.id] });
    if (!a) throw err(404, 'Agreement not found');
    if (a.status !== 'approved') throw err(400, `${a.agreement_number} is ${a.status} — added items are approved only on an approved agreement`);
    const items = await pendingItems(db, a, req.body.item_ids);
    const own = items.filter(i => Number(i.added_by) === Number(req.employee?.id));
    if (own.length) throw err(403, `You put forward ${own.map(i => i.product_name).join(', ')}, so someone else has to approve ${own.length === 1 ? 'it' : 'them'}`);
    for (const it of items) {
      const other = await otherAgreementWith(db, it.product_id, a, false);
      if (other) throw err(400, `${it.product_name} has since gone on ${other.agreement_number} with this supplier — reject it here`);
    }
    // Before the write transaction: saving a drawn signature may upload it.
    const sig = await resolveApprovalSignature(db, req.employee?.id, req.body.signature);
    const tx = await db.transaction('write');
    let committed = false;
    try {
      for (const it of items) {
        const r = await tx.execute({ sql: "UPDATE consignment_agreement_items SET active = 1, approval_status = 'approved', approved_by = ?, approved_at = CURRENT_TIMESTAMP, approval_signature = ? WHERE id = ? AND approval_status = 'pending'",
          args: [req.employee?.id || null, sig, it.id] });
        if (!r.rowsAffected) throw err(409, `${it.product_name} was just approved or rejected by someone else — reopen the agreement`);
      }
      await tx.commit();
      committed = true;
    } finally { if (!committed) await tx.rollback().catch(() => {}); }
    console.log(`[consignment] ${items.length} added item(s) approved on ${a.agreement_number} by employee ${req.employee?.id || '?'}`);
    res.json(await loadAgreement(a.id));
  } catch (e) { send(res, e); }
});

router.post('/agreements/:id/items/reject', requirePermission('consignment_finance'), async (req, res) => {
  try {
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Give the reason' });
    const { rows: [a] } = await db.execute({ sql: 'SELECT * FROM consignment_agreements WHERE id = ?', args: [req.params.id] });
    if (!a) return res.status(404).json({ error: 'Agreement not found' });
    const items = await pendingItems(db, a, req.body.item_ids);
    for (const it of items) {
      await db.execute({ sql: "UPDATE consignment_agreement_items SET approval_status = 'rejected', rejected_by = ?, rejected_at = CURRENT_TIMESTAMP, rejection_reason = ? WHERE id = ? AND approval_status = 'pending'",
        args: [req.employee?.id || null, reason, it.id] });
    }
    res.json(await loadAgreement(a.id));
  } catch (e) { send(res, e); }
});

router.post('/agreements/:id/end', requirePermission('consignment_agreements'), async (req, res) => {
  try {
    const r = await db.execute({ sql: "UPDATE consignment_agreements SET status = 'ended', ended_by = ?, ended_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'approved'", args: [req.employee?.id || null, req.params.id] });
    if (!r.rowsAffected) return res.status(400).json({ error: 'Only an approved agreement can be ended' });
    res.json(await loadAgreement(req.params.id));
  } catch (e) { send(res, e); }
});

// ── Orders ──────────────────────────────────────────────────
const ORDER_SELECT = `SELECT o.*, (SELECT po.po_number FROM purchase_orders po WHERE po.id = o.source_po_id) AS source_po_number, a.agreement_number, s.name AS supplier_name, s.email AS supplier_email, s.email2 AS supplier_email2, b.name AS branch_name, e.first_name || ' ' || e.last_name AS created_by_name,
  oa.first_name || ' ' || oa.last_name AS approved_by_name, orj.first_name || ' ' || orj.last_name AS rejected_by_name
  FROM consignment_orders o JOIN consignment_agreements a ON a.id = o.agreement_id JOIN suppliers s ON s.id = o.supplier_id
  JOIN branches b ON b.id = o.branch_id LEFT JOIN employees e ON e.id = o.created_by LEFT JOIN employees oa ON oa.id = o.approved_by LEFT JOIN employees orj ON orj.id = o.rejected_by`;

async function loadOrder(executor, id) {
  const { rows: [o] } = await executor.execute({ sql: `${ORDER_SELECT} WHERE o.id = ?`, args: [id] });
  if (!o) return null;
  const { rows: items } = await executor.execute({
    sql: `SELECT oi.*, p.name AS product_name, p.sku, ${BASE_UNIT_SQL} AS base_unit_name,
            (oi.uom_id IS NULL OR oi.uom_id = p.base_unit_id) AS base_line, p.price AS product_price,
            (SELECT pu.price FROM product_units pu WHERE pu.product_id = p.id AND pu.unit_id = oi.uom_id) AS unit_price_alt,
            EXISTS (SELECT 1 FROM product_units pu WHERE pu.product_id = p.id AND pu.unit_id = oi.uom_id) AS has_unit_row,
            (SELECT COALESCE(SUM(gi.quantity), 0) FROM consignment_grn_items gi JOIN consignment_grns g ON g.id = gi.grn_id WHERE gi.order_item_id = oi.id AND g.status = 'pending') AS quantity_pending,
            (SELECT op.name FROM consignment_order_items o2 JOIN products op ON op.id = o2.product_id WHERE o2.id = oi.substitute_for_item_id) AS substitute_for_name,
            (SELECT g.grn_number FROM consignment_grns g WHERE g.id = oi.substitute_grn_id) AS substitute_grn_number
          FROM consignment_order_items oi JOIN products p ON p.id = oi.product_id
          WHERE oi.order_id = ? AND NOT (oi.substitute_for_item_id IS NOT NULL AND oi.quantity_ordered <= 0) ORDER BY oi.id`,
    args: [o.id],
  });
  // Quantities are in stock units; the *_units figures are in the line's unit.
  // The agreed cost in effect today (per stock unit, and per the line's
  // unit) — shown when receiving, never entered there (A8) — and the line
  // unit's current selling price (null = none set; can_set_price false =
  // the unit isn't one the item is sold in).
  const day = storeToday();
  for (const i of items) {
    const c = await costOn(executor, o.agreement_id, i.product_id, day);
    i.agreed_cost = c ? c.cost : null;
    i.agreed_cost_from = c ? c.effective_from : null;
    i.agreed_unit_cost = c ? Math.round(c.cost * (Number(i.units_per) || 1) * 10000) / 10000 : null;
    const base = !!Number(i.base_line);
    i.can_set_price = base || !!Number(i.has_unit_row);
    i.sell_price = base ? (i.product_price == null ? null : Number(i.product_price)) : (i.unit_price_alt == null ? null : Number(i.unit_price_alt));
    delete i.base_line; delete i.product_price; delete i.unit_price_alt; delete i.has_unit_row;
  }
  o.items = items.map(i => {
    const per = Number(i.units_per) || 1, left = round3(i.quantity_ordered - i.quantity_received - i.quantity_pending);
    return { ...i, quantity_left: left, unit_label: unitLabelOf(i.purchase_unit, per, i.base_unit_name), stock_unit: i.base_unit_name || 'Each',
      substituted_units: round3((Number(i.quantity_substituted) || 0) / per),
      ordered_units: i.order_qty ?? round3(i.quantity_ordered / per), received_units: round3(i.quantity_received / per), pending_units: round3(i.quantity_pending / per), left_units: round3(left / per) };
  });
  const { rows: grns } = await executor.execute({ sql: 'SELECT id, grn_number, delivery_note_number, status, received_at, approved_at FROM consignment_grns WHERE order_id = ? ORDER BY id', args: [o.id] });
  o.grns = grns;
  return o;
}

router.get('/orders', canView, async (req, res) => {
  try {
    const { status, agreement_id } = req.query;
    let sql = `${ORDER_SELECT} WHERE 1=1`;
    const args = [];
    if (status) { sql += ' AND o.status = ?'; args.push(status); }
    if (agreement_id) { sql += ' AND o.agreement_id = ?'; args.push(agreement_id); }
    sql += ' ORDER BY o.id DESC LIMIT 500';
    res.json((await db.execute({ sql, args })).rows);
  } catch (e) { send(res, e); }
});

// Why an order can't be deleted (null = it can): only one nothing was ever
// received on — no GRN of any status — and not one moved from a PO (that PO's
// lines were closed short naming it; cancel it instead).
async function orderDeleteBlocker(executor, o) {
  if (o.source_po_id) return `${o.order_number} was moved from ${o.source_po_number || 'a purchase order'} — cancel it instead`;
  if (!['pending_approval', 'open', 'rejected', 'cancelled'].includes(o.status)) return `${o.order_number} is ${o.status} — only an order nothing was received on can be deleted`;
  const { rows: [u] } = await executor.execute({
    sql: `SELECT (SELECT COUNT(*) FROM consignment_grns WHERE order_id = ?) AS grns,
            (SELECT COUNT(*) FROM consignment_order_items WHERE order_id = ? AND COALESCE(quantity_received, 0) > 0) AS received`,
    args: [o.id, o.id],
  });
  if (Number(u.grns) || Number(u.received)) return `${o.order_number} has goods received against it (a GRN) — it can't be deleted`;
  return null;
}

// Orders that look like copies of each other — the double-click duplicates:
// same agreement, branch and person, the same items and quantities, each
// raised within 30 minutes of the one before. In each group the one furthest
// along is kept (goods received on it, then open, then waiting for approval,
// then rejected/cancelled; the earliest on a tie) and the rest nothing was
// received on are listed to delete.
const DUP_WINDOW_MS = 30 * 60 * 1000;
const DUP_RANK = { partial: 0, received: 0, open: 1, pending_approval: 2, rejected: 3, cancelled: 4 };
const dupRank = o => (Number(o.has_goods) ? 0 : 10) + (DUP_RANK[o.status] ?? 5);
router.get('/orders/duplicates', canView, async (req, res) => {
  try {
    const { rows } = await db.execute({
      sql: `SELECT * FROM (SELECT x.*,
              (EXISTS (SELECT 1 FROM consignment_grns g WHERE g.order_id = x.id)
               OR EXISTS (SELECT 1 FROM consignment_order_items oi WHERE oi.order_id = x.id AND COALESCE(oi.quantity_received, 0) > 0)) AS has_goods
            FROM (${ORDER_SELECT} WHERE o.source_po_id IS NULL) x) ORDER BY agreement_id, branch_id, created_by, id`,
      args: [],
    });
    if (!rows.length) return res.json({ groups: [], extra_count: 0 });
    const { rows: lines } = await db.execute({
      sql: `SELECT oi.order_id, oi.product_id, oi.uom_id, oi.order_qty, oi.quantity_ordered, p.name AS product_name, oi.purchase_unit
            FROM consignment_order_items oi JOIN products p ON p.id = oi.product_id
            WHERE oi.order_id IN (${rows.map(() => '?').join(',')}) ORDER BY oi.product_id, oi.id`,
      args: rows.map(r => r.id),
    });
    const byOrder = new Map();
    for (const l of lines) (byOrder.get(l.order_id) || byOrder.set(l.order_id, []).get(l.order_id)).push(l);
    const sig = o => [o.agreement_id, o.branch_id, o.created_by ?? '', (byOrder.get(o.id) || [])
      .map(l => `${l.product_id}:${l.uom_id ?? ''}:${Number(l.order_qty ?? l.quantity_ordered)}`).sort().join('|')].join('#');
    const time = o => new Date(String(o.created_at).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(o.created_at) ? '' : 'Z')).getTime();
    const bySig = new Map();
    for (const o of rows) {
      o.items = (byOrder.get(o.id) || []).map(l => ({ product_name: l.product_name, quantity: Number(l.order_qty ?? l.quantity_ordered), unit: l.purchase_unit || null }));
      (bySig.get(sig(o)) || bySig.set(sig(o), []).get(sig(o))).push(o);
    }
    const groups = [];
    for (const list of bySig.values()) {
      list.sort((a, b) => time(a) - time(b) || a.id - b.id);
      let run = [list[0]];
      const flush = () => {
        if (run.length < 2) return;
        const keep = [...run].sort((a, b) => (dupRank(a) - dupRank(b)) || (time(a) - time(b)) || (a.id - b.id))[0];
        const duplicates = run.filter(o => o.id !== keep.id && !Number(o.has_goods) && DUP_RANK[o.status] >= 1);
        if (duplicates.length) groups.push({ keep, duplicates });
      };
      for (const o of list.slice(1)) {
        if (time(o) - time(run[run.length - 1]) <= DUP_WINDOW_MS) run.push(o);
        else { flush(); run = [o]; }
      }
      flush();
    }
    groups.sort((a, b) => b.keep.id - a.keep.id);
    res.json({ groups, extra_count: groups.reduce((n, g) => n + g.duplicates.length, 0) });
  } catch (e) { send(res, e); }
});

// Delete an order nothing was received on (a duplicate, or one raised in
// error), with a reason. Its snapshot goes in deleted_documents, so its CON-
// number is never handed out again.
router.delete('/orders/:id', requirePermission('consignment_agreements'), async (req, res) => {
  try {
    const reason = String(req.body?.reason || '').trim().slice(0, 400);
    if (!reason) return res.status(400).json({ error: 'Give the reason for deleting this order (e.g. duplicate of CON-000123)' });
    const o = await loadOrder(db, req.params.id);
    if (!o) return res.status(404).json({ error: 'Order not found' });
    const tx = await db.transaction('write');
    let committed = false;
    try {
      const blocker = await orderDeleteBlocker(tx, o);
      if (blocker) throw err(400, blocker);
      await tx.execute({
        sql: 'INSERT INTO deleted_documents (doc_table, doc_id, doc_number, snapshot, deleted_by) VALUES (?, ?, ?, ?, ?)',
        args: ['consignment_orders', o.id, o.order_number, JSON.stringify({ ...o, delete_reason: reason }), req.employee?.id ?? null],
      });
      await tx.execute({ sql: 'DELETE FROM consignment_order_items WHERE order_id = ?', args: [o.id] });
      await tx.execute({ sql: 'DELETE FROM consignment_orders WHERE id = ?', args: [o.id] });
      await tx.commit();
      committed = true;
    } catch (e) {
      if (!committed) await tx.rollback().catch(() => {});
      throw e;
    }
    res.json({ deleted: true, order_number: o.order_number });
  } catch (e) { send(res, e); }
});

router.get('/orders/:id', canView, async (req, res) => {
  try {
    const o = await loadOrder(db, req.params.id);
    if (!o) return res.status(404).json({ error: 'Order not found' });
    o.delete_blocked = await orderDeleteBlocker(db, o);
    res.json(o);
  } catch (e) { send(res, e); }
});

// { agreement_id, branch_id, expected_date, notes, items: [{ product_id, quantity }] }
router.post('/orders', requirePermission('consignment_agreements'), async (req, res) => {
  // Same form sent again (double click while the first is still saving, or a
  // retry): hand back the order it already made instead of a duplicate.
  const clientKey = String(req.body.client_key || '').trim().slice(0, 100) || null;
  const existing = async () => {
    if (!clientKey) return null;
    const { rows: [o] } = await db.execute({ sql: 'SELECT id FROM consignment_orders WHERE client_key = ?', args: [clientKey] });
    return o ? { ...(await loadOrder(db, o.id)), already_created: true } : null;
  };
  try {
    const again = await existing();
    if (again) return res.json(again);
  } catch (e) { return send(res, e); }
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const { agreement_id, branch_id } = req.body;
    const { rows: [a] } = await tx.execute({ sql: 'SELECT * FROM consignment_agreements WHERE id = ?', args: [agreement_id || 0] });
    if (!a) throw err(400, 'Choose the agreement');
    if (a.status !== 'approved') throw err(400, `${a.agreement_number} isn't approved — stock can only be ordered on an approved agreement`);
    const { rows: [b] } = await tx.execute({ sql: 'SELECT id FROM branches WHERE id = ? AND COALESCE(active, 1) = 1', args: [branch_id || 0] });
    if (!b) throw err(400, 'Choose the branch receiving the stock');
    // { product_id, quantity, uom_id? } — quantity in the line's unit (the
    // agreement line's unit unless another is chosen).
    const items = (Array.isArray(req.body.items) ? req.body.items : []).filter(i => Number(i.quantity) > 0);
    if (!items.length) throw err(400, 'Add at least one item and quantity');
    for (const i of items) {
      const { rows: [on] } = await tx.execute({ sql: 'SELECT id, uom_id, active, approval_status FROM consignment_agreement_items WHERE agreement_id = ? AND product_id = ?', args: [a.id, i.product_id] });
      if (on && on.approval_status === 'pending') throw err(400, `An item is waiting for Finance to approve it on ${a.agreement_number} — it can be ordered once approved`);
      if (!on || !Number(on.active)) throw err(400, `An item isn't on ${a.agreement_number}`);
      const { rows: [p] } = await tx.execute({ sql: 'SELECT id, name, base_unit_id FROM products WHERE id = ?', args: [i.product_id] });
      try { i.unit = await resolvePurchaseUnit(tx, p, i.uom_id !== undefined ? i.uom_id : on.uom_id); } catch (e) { throw err(400, e.message); }
      i.qty = parseQty(i.quantity, i.unit.allow_decimal);
      if (!(i.qty > 0)) throw err(400, `Enter a whole number of ${i.unit.purchase_unit || 'units'} for ${p.name}`);
      i.stock_qty = stockUnits(i.qty, i.unit.units_per);
    }
    const number = await nextNumber(tx, 'consignment_orders', 'order_number', 'CON-', 6);
    const r = await tx.execute({
      sql: "INSERT INTO consignment_orders (order_number, agreement_id, supplier_id, branch_id, expected_date, notes, created_by, status, client_key) VALUES (?,?,?,?,?,?,?,'pending_approval',?)",
      args: [number, a.id, a.supplier_id, b.id, isDay(req.body.expected_date) ? req.body.expected_date : null, String(req.body.notes || '').trim() || null, req.employee?.id || null, clientKey],
    });
    const id = Number(r.lastInsertRowid);
    for (const i of items) {
      await tx.execute({ sql: 'INSERT INTO consignment_order_items (order_id, product_id, quantity_ordered, uom_id, purchase_unit, units_per, order_qty) VALUES (?,?,?,?,?,?,?)',
        args: [id, i.product_id, i.stock_qty, i.unit.uom_id, i.unit.purchase_unit, Number(i.unit.units_per) || 1, i.qty] });
    }
    await tx.commit();
    committed = true;
    res.status(201).json(await loadOrder(db, id));
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    // Two copies of the same form at once: the other one won the key.
    if (!committed && clientKey && /UNIQUE/i.test(e.message) && /client_key/i.test(e.message)) {
      const won = await existing().catch(() => null);
      if (won) return res.json(won);
    }
    send(res, e);
  }
});

router.post('/orders/:id/cancel', requirePermission('consignment_agreements'), async (req, res) => {
  try {
    const o = await loadOrder(db, req.params.id);
    if (!o) return res.status(404).json({ error: 'Order not found' });
    if (o.grns.some(g => g.status === 'pending')) return res.status(400).json({ error: 'A GRN on this order is waiting for approval — approve or reject it first' });
    if (!['open', 'partial', 'pending_approval'].includes(o.status)) return res.status(400).json({ error: `${o.order_number} is ${o.status}` });
    // Partly received: the rest is cancelled; what came in stays.
    await db.execute({ sql: "UPDATE consignment_orders SET status = ?, cancelled_by = ?, cancelled_at = CURRENT_TIMESTAMP WHERE id = ?", args: [o.status === 'partial' ? 'received' : 'cancelled', req.employee?.id || null, o.id] });
    res.json(await loadOrder(db, o.id));
  } catch (e) { send(res, e); }
});

// Approval with signature: a new order (pending_approval) can't be received
// or emailed to the supplier until someone with consignment_order_approve —
// not whoever raised it — signs it off (→ open). Rejecting needs a reason.
router.post('/orders/:id/approve', requirePermission('consignment_order_approve'), async (req, res) => {
  try {
    const o = await loadOrder(db, req.params.id);
    if (!o) return res.status(404).json({ error: 'Order not found' });
    if (o.status !== 'pending_approval') return res.status(400).json({ error: `${o.order_number} isn't waiting for approval` });
    if (Number(o.created_by) === Number(req.employee?.id)) return res.status(403).json({ error: 'You raised this order, so someone else has to approve it', code: 'own_order' });
    let sig;
    try { sig = await resolveApprovalSignature(db, req.employee?.id, req.body.signature); }
    catch (e) { return res.status(e.status || 500).json({ error: e.message, code: e.code }); }
    const r = await db.execute({ sql: "UPDATE consignment_orders SET status = 'open', approved_by = ?, approved_at = CURRENT_TIMESTAMP, approval_signature = ? WHERE id = ? AND status = 'pending_approval'", args: [req.employee?.id || null, sig, o.id] });
    if (!r.rowsAffected) return res.status(409).json({ error: `${o.order_number} isn't waiting for approval` });
    res.json(await loadOrder(db, o.id));
  } catch (e) { send(res, e); }
});

router.post('/orders/:id/reject', requirePermission('consignment_order_approve'), async (req, res) => {
  try {
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Give the reason' });
    const r = await db.execute({ sql: "UPDATE consignment_orders SET status = 'rejected', rejected_by = ?, rejected_at = CURRENT_TIMESTAMP, rejection_reason = ? WHERE id = ? AND status = 'pending_approval'", args: [req.employee?.id || null, reason, req.params.id] });
    if (!r.rowsAffected) return res.status(400).json({ error: "This order isn't waiting for approval" });
    res.json(await loadOrder(db, req.params.id));
  } catch (e) { send(res, e); }
});

// ── Consignment GRNs ────────────────────────────────────────
const GRN_SELECT = `SELECT g.*, o.order_number, a.agreement_number, s.name AS supplier_name, s.email AS supplier_email, s.email2 AS supplier_email2, b.name AS branch_name,
  re.first_name || ' ' || re.last_name AS received_by_name, ap.first_name || ' ' || ap.last_name AS approved_by_name, rj.first_name || ' ' || rj.last_name AS rejected_by_name
  FROM consignment_grns g JOIN consignment_orders o ON o.id = g.order_id JOIN consignment_agreements a ON a.id = g.agreement_id
  JOIN suppliers s ON s.id = g.supplier_id JOIN branches b ON b.id = g.branch_id
  LEFT JOIN employees re ON re.id = g.received_by LEFT JOIN employees ap ON ap.id = g.approved_by LEFT JOIN employees rj ON rj.id = g.rejected_by`;

async function loadGrn(executor, id) {
  const { rows: [g] } = await executor.execute({ sql: `${GRN_SELECT} WHERE g.id = ?`, args: [id] });
  if (!g) return null;
  const { rows: items } = await executor.execute({ sql: `SELECT gi.*, p.name AS product_name, p.sku, oi.purchase_unit, oi.units_per, ${BASE_UNIT_SQL} AS base_unit_name,
        o2.product_id AS substitute_for_product_id, sp.name AS substitute_for_name, sp.sku AS substitute_for_sku,
        CASE WHEN o2.id IS NULL THEN 0 ELSE NOT EXISTS (SELECT 1 FROM consignment_agreement_items ai WHERE ai.agreement_id = (SELECT g2.agreement_id FROM consignment_grns g2 WHERE g2.id = gi.grn_id) AND ai.product_id = gi.product_id) END AS new_to_agreement,
        (SELECT ai.added_from_grn_id FROM consignment_agreement_items ai WHERE ai.agreement_id = (SELECT g2.agreement_id FROM consignment_grns g2 WHERE g2.id = gi.grn_id) AND ai.product_id = gi.product_id) = gi.grn_id AS added_to_agreement
      FROM consignment_grn_items gi JOIN products p ON p.id = gi.product_id LEFT JOIN consignment_order_items oi ON oi.id = gi.order_item_id
      LEFT JOIN consignment_order_items o2 ON o2.id = oi.substitute_for_item_id LEFT JOIN products sp ON sp.id = o2.product_id WHERE gi.grn_id = ? ORDER BY gi.id`, args: [g.id] });
  g.items = items.map(i => ({ ...i, unit_label: unitLabelOf(i.purchase_unit, i.units_per, i.base_unit_name), stock_unit: i.base_unit_name || 'Each', unit_quantity: round3(i.quantity / (Number(i.units_per) || 1)) }));
  return g;
}

router.get('/grns', canView, async (req, res) => {
  try {
    const { status } = req.query;
    let sql = `${GRN_SELECT} WHERE 1=1`;
    const args = [];
    if (status) { sql += ' AND g.status = ?'; args.push(status); }
    sql += ' ORDER BY g.id DESC LIMIT 500';
    res.json((await db.execute({ sql, args })).rows);
  } catch (e) { send(res, e); }
});

router.get('/grns/:id', canView, async (req, res) => {
  try {
    const g = await loadGrn(db, req.params.id);
    if (!g) return res.status(404).json({ error: 'GRN not found' });
    res.json(g);
  } catch (e) { send(res, e); }
});

// Warehouse enters what came in against the supplier's delivery note:
// { delivery_note_number, notes, items: [{ order_item_id, quantity }] } — no
// more than is left on each line (counting GRNs still pending). Nothing moves
// until it's approved.
router.post('/orders/:id/grns', requirePermission('consignment_receive'), async (req, res) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const o = await loadOrder(tx, req.params.id);
    if (!o) throw err(404, 'Order not found');
    if (o.status === 'pending_approval') throw err(400, `${o.order_number} is waiting for approval — it can be received once it's approved`);
    if (!['open', 'partial'].includes(o.status)) throw err(400, `${o.order_number} is ${o.status} — nothing more can be received on it`);
    const note = String(req.body.delivery_note_number || '').trim();
    if (!note) throw err(400, "Enter the supplier's delivery note number");
    // quantity in stock units, or unit_quantity in the order line's unit.
    const lines = (Array.isArray(req.body.items) ? req.body.items : []).map(i => {
      const it = o.items.find(x => Number(x.id) === Number(i.order_item_id));
      const quantity = i.unit_quantity != null && i.unit_quantity !== '' && it ? stockUnits(i.unit_quantity, it.units_per) : round3(i.quantity);
      return { order_item_id: Number(i.order_item_id), quantity, selling_price: i.selling_price };
    }).filter(i => i.quantity > 0);
    // Substitutes (like PO receiving): another item the supplier sent in place
    // of part of an order line — { order_item_id, product_id, unit_quantity }
    // in the original line's unit. Each becomes its own order line, taking
    // that quantity off the original; an item not on the agreement is added to
    // it when the GRN is approved, at the original's agreed cost.
    const subs = [];
    for (const sb of (Array.isArray(req.body.substitutes) ? req.body.substitutes : [])) {
      const uq = Number(sb.unit_quantity);
      if (!(uq > 0)) continue;
      const orig = o.items.find(x => Number(x.id) === Number(sb.order_item_id));
      if (!orig) throw err(400, "A substitute's line isn't on this order");
      const { rows: [p] } = await tx.execute({ sql: `SELECT p.id, p.name, p.active, p.is_service, p.is_rental,
          (SELECT COUNT(*) FROM product_variations v WHERE v.product_id = p.id AND v.active = 1) AS has_variations FROM products p WHERE p.id = ?`, args: [sb.product_id || 0] });
      if (!p) throw err(400, `Pick the item sent instead of ${orig.product_name}`);
      if (Number(p.id) === Number(orig.product_id)) throw err(400, `${p.name} is the item ordered — enter it as received, not as a substitute`);
      if (p.active === 0 || p.is_service || p.is_rental || Number(p.has_variations) > 0) throw err(400, `${p.name} isn't a stocked retail item, so it can't be received as a substitute`);
      const { rows: [onAg] } = await tx.execute({ sql: 'SELECT active, approval_status FROM consignment_agreement_items WHERE agreement_id = ? AND product_id = ?', args: [o.agreement_id, p.id] });
      if (onAg && onAg.approval_status === 'pending') throw err(400, `${p.name} is waiting for Finance to approve it on ${o.agreement_number} — it can come in once approved`);
      if (onAg && onAg.approval_status === 'rejected') throw err(400, `Finance turned ${p.name} down for ${o.agreement_number} — it can't come in on it as a substitute`);
      if (onAg && !Number(onAg.active)) throw err(400, `${p.name} was taken off ${o.agreement_number} — it can't come in on it as a substitute`);
      subs.push({ orig, product: p, unit_quantity: round3(uq), quantity: stockUnits(uq, orig.units_per) });
    }
    if (!lines.length && !subs.length) throw err(400, 'Enter the quantity received for at least one item');
    for (const it of o.items) {
      const here = lines.filter(l => l.order_item_id === Number(it.id)).reduce((t, l) => t + l.quantity, 0) + subs.filter(x => x.orig === it).reduce((t, x) => t + x.quantity, 0);
      if (here - it.quantity_left > 0.0005) throw err(400, `Only ${it.left_units} ${it.unit_label || ''} of ${it.product_name} is left to receive on ${o.order_number} (received + substitutes)`.replace(/ {2}/g, ' '));
    }
    for (const l of lines) {
      const it = o.items.find(i => Number(i.id) === l.order_item_id);
      if (!it) throw err(400, "A line isn't on this order");
      if (l.quantity - it.quantity_left > 0.0005) throw err(400, `Only ${it.quantity_left} of ${it.product_name} is left to receive on ${o.order_number}`);
      l.product_id = it.product_id;
      // A new selling price for the line's unit (the shelf price — not the
      // supplier's cost, which is the agreement's): set now, Edit Inventory only.
      if (l.selling_price !== undefined && l.selling_price !== null && l.selling_price !== '') {
        const price = Math.round(Number(l.selling_price) * 100) / 100;
        if (!(price >= 0)) throw err(400, `Enter a valid selling price for ${it.product_name}`);
        if (!it.can_set_price) throw err(400, `${it.product_name} isn't sold by the ${it.unit_label || 'unit'} — set its price on the item`);
        if (it.sell_price == null || Math.abs(price - it.sell_price) >= 0.005) {
          if (!can(req.employee?.permissions, 'inventory_edit')) throw err(403, 'Changing selling prices needs Edit Inventory permission');
          l.price_before = it.sell_price;
          l.price_set = price;
          l.uom_id = it.uom_id;
        }
      }
    }
    const number = await nextNumber(tx, 'consignment_grns', 'grn_number', 'CGRN-', 6);
    const r = await tx.execute({
      sql: 'INSERT INTO consignment_grns (grn_number, order_id, agreement_id, supplier_id, branch_id, delivery_note_number, notes, received_by) VALUES (?,?,?,?,?,?,?,?)',
      args: [number, o.id, o.agreement_id, o.supplier_id, o.branch_id, note, String(req.body.notes || '').trim() || null, req.employee?.id || null],
    });
    const id = Number(r.lastInsertRowid);
    for (const sb of subs) {
      const per = Number(sb.orig.units_per) || 1;
      const ins = await tx.execute({ sql: `INSERT INTO consignment_order_items (order_id, product_id, quantity_ordered, uom_id, purchase_unit, units_per, order_qty, substitute_for_item_id, substitute_grn_id)
          VALUES (?,?,?,?,?,?,?,?,?)`, args: [o.id, sb.product.id, sb.quantity, sb.orig.uom_id ?? null, sb.orig.purchase_unit || null, per, sb.unit_quantity, sb.orig.id, id] });
      await tx.execute({ sql: `UPDATE consignment_order_items SET quantity_ordered = ROUND(quantity_ordered - ?, 3), order_qty = CASE WHEN order_qty IS NULL THEN NULL ELSE ROUND(order_qty - ?, 3) END,
          quantity_substituted = ROUND(COALESCE(quantity_substituted, 0) + ?, 3) WHERE id = ?`, args: [sb.quantity, sb.unit_quantity, sb.quantity, sb.orig.id] });
      lines.push({ order_item_id: Number(ins.lastInsertRowid), product_id: sb.product.id, quantity: sb.quantity });
    }
    for (const l of lines) {
      await tx.execute({ sql: 'INSERT INTO consignment_grn_items (grn_id, order_item_id, product_id, quantity, price_before, price_set) VALUES (?,?,?,?,?,?)', args: [id, l.order_item_id, l.product_id, l.quantity, l.price_set != null ? l.price_before : null, l.price_set ?? null] });
      if (l.price_set != null) {
        const { rows: [p] } = await tx.execute({ sql: 'SELECT base_unit_id FROM products WHERE id = ?', args: [l.product_id] });
        if (l.uom_id == null || (p && l.uom_id === p.base_unit_id)) await tx.execute({ sql: 'UPDATE products SET price = ? WHERE id = ?', args: [l.price_set, l.product_id] });
        else await tx.execute({ sql: 'UPDATE product_units SET price = ? WHERE product_id = ? AND unit_id = ?', args: [l.price_set, l.product_id, l.uom_id] });
      }
    }
    await tx.commit();
    committed = true;
    res.status(201).json(await loadGrn(db, id));
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    send(res, e);
  }
});

// Approving puts the stock on hand: branch and overall stock, bins, a stock
// movement, and one supplier-owned lot per line (dated now, agreed cost in
// effect today for reference — what's owed is the cost on the day each unit
// is sold, A8). Needs tracking to have started, so lots have something to
// sit beside.
router.post('/grns/:id/approve', requirePermission('consignment_grn_approve'), async (req, res) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    if (!(await goLive(tx))) throw err(400, 'Consignment tracking hasn\'t started yet — an Administrator starts it in Consignment → Stock');
    const g = await loadGrn(tx, req.params.id);
    if (!g) throw err(404, 'GRN not found');
    if (g.status !== 'pending') throw err(400, `${g.grn_number} is ${g.status}`);
    const claim = await tx.execute({ sql: "UPDATE consignment_grns SET status = 'approved', approved_by = ?, approved_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'", args: [req.employee?.id || null, g.id] });
    if (!claim.rowsAffected) throw err(400, `${g.grn_number} has already been dealt with`);
    const today = storeToday();
    for (const l of g.items) {
      const qty = round3(l.quantity);
      await tx.execute({ sql: 'UPDATE products SET stock_qty = stock_qty + ? WHERE id = ?', args: [qty, l.product_id] });
      await tx.execute({
        sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock, updated_at) VALUES (?, ?, ?, (SELECT min_stock FROM products WHERE id = ?), CURRENT_TIMESTAMP)
              ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = stock_qty + ?, updated_at = CURRENT_TIMESTAMP`,
        args: [l.product_id, g.branch_id, qty, l.product_id, qty],
      });
      await syncBinQty(tx, l.product_id, g.branch_id, qty);
      await tx.execute({ sql: 'INSERT INTO stock_movements (product_id, branch_id, quantity_change, type, reference, reason) VALUES (?,?,?,?,?,?)',
        args: [l.product_id, g.branch_id, qty, 'consignment_received', g.grn_number, `Consignment from ${g.supplier_name} (${g.agreement_number}), delivery note ${g.delivery_note_number}`] });
      // A substitute not on the agreement joins it now, at the original item's agreed cost.
      if (l.substitute_for_product_id && Number(l.new_to_agreement)) {
        const oc = await costOn(tx, g.agreement_id, l.substitute_for_product_id, today);
        if (!oc) throw err(400, `${l.substitute_for_name} has no agreed cost in effect today, so ${l.product_name} (sent instead) can't be added to ${g.agreement_number} — add the cost on the agreement first`);
        const { rows: [oa] } = await tx.execute({ sql: 'SELECT uom_id, purchase_unit, units_per FROM consignment_agreement_items WHERE agreement_id = ? AND product_id = ?', args: [g.agreement_id, l.substitute_for_product_id] });
        const ai = await tx.execute({ sql: `INSERT INTO consignment_agreement_items (agreement_id, product_id, active, uom_id, purchase_unit, units_per, added_from_grn_id, added_by, added_at)
            VALUES (?,?,1,?,?,?,?,?,CURRENT_TIMESTAMP)`, args: [g.agreement_id, l.product_id, oa?.uom_id ?? null, oa?.purchase_unit || null, Number(oa?.units_per) || 1, g.id, req.employee?.id || null] });
        await tx.execute({ sql: 'INSERT INTO consignment_agreement_costs (agreement_item_id, cost, effective_from, created_by) VALUES (?,?,?,?)', args: [Number(ai.lastInsertRowid), oc.cost, today, req.employee?.id || null] });
      }
      const c = await costOn(tx, g.agreement_id, l.product_id, today);
      await addLot(tx, { product_id: l.product_id, branch_id: g.branch_id, owner: 'consignment', supplier_id: g.supplier_id, agreement_id: g.agreement_id,
        source_type: 'consignment_grn', source_id: g.id, source_number: g.grn_number, qty, unit_cost: c ? c.cost : null, employee_id: req.employee?.id || null });
      await tx.execute({ sql: 'UPDATE consignment_order_items SET quantity_received = quantity_received + ? WHERE id = ?', args: [qty, l.order_item_id] });
    }
    const o = await loadOrder(tx, g.order_id);
    const done = o.items.every(i => i.quantity_received >= i.quantity_ordered - 0.0005);
    await tx.execute({ sql: "UPDATE consignment_orders SET status = ? WHERE id = ? AND status IN ('open', 'partial')", args: [done ? 'received' : 'partial', o.id] });
    await tx.commit();
    committed = true;
    res.json(await loadGrn(db, g.id));
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    send(res, e);
  }
});

router.post('/grns/:id/reject', requirePermission('consignment_grn_approve'), async (req, res) => {
  try {
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Give the reason' });
    const tx = await db.transaction('write');
    try {
      const r = await tx.execute({ sql: "UPDATE consignment_grns SET status = 'rejected', rejected_by = ?, rejected_at = CURRENT_TIMESTAMP, rejection_reason = ? WHERE id = ? AND status = 'pending'", args: [req.employee?.id || null, reason, req.params.id] });
      if (!r.rowsAffected) { await tx.rollback(); return res.status(400).json({ error: "This GRN isn't waiting for approval" }); }
      // Substitutes on it go back onto the lines they came off.
      const { rows: subs } = await tx.execute({ sql: 'SELECT * FROM consignment_order_items WHERE substitute_grn_id = ? AND quantity_ordered > 0', args: [req.params.id] });
      for (const sb of subs) {
        await tx.execute({ sql: `UPDATE consignment_order_items SET quantity_ordered = ROUND(quantity_ordered + ?, 3), order_qty = CASE WHEN order_qty IS NULL THEN NULL ELSE ROUND(order_qty + ?, 3) END,
            quantity_substituted = MAX(0, ROUND(COALESCE(quantity_substituted, 0) - ?, 3)) WHERE id = ?`, args: [sb.quantity_ordered, Number(sb.order_qty) || 0, sb.quantity_ordered, sb.substitute_for_item_id] });
        await tx.execute({ sql: 'UPDATE consignment_order_items SET quantity_ordered = 0, order_qty = 0 WHERE id = ?', args: [sb.id] });
      }
      await tx.commit();
    } catch (e) { await tx.rollback().catch(() => {}); throw e; }
    res.json(await loadGrn(db, req.params.id));
  } catch (e) { send(res, e); }
});

// ── Stock ───────────────────────────────────────────────────
// Consignment stock report (F5): supplier-owned quantities on hand by
// supplier, agreement, branch and item, at the agreed cost in effect today —
// kept apart from Total Tools' inventory value.
router.get('/stock', canView, async (req, res) => {
  try {
    const { supplier_id, agreement_id, branch_id, q } = req.query;
    const where = ["l.owner = 'consignment'", 'l.qty_on_hand > 0'];
    const args = [];
    if (q && String(q).trim()) {
      const like = `%${String(q).trim()}%`;
      where.push('(p.name LIKE ? OR p.sku LIKE ? OR p.barcode LIKE ? OR s.name LIKE ? OR a.agreement_number LIKE ?)');
      args.push(like, like, like, like, like);
    }
    if (supplier_id) { where.push('l.supplier_id = ?'); args.push(supplier_id); }
    if (agreement_id) { where.push('l.agreement_id = ?'); args.push(agreement_id); }
    if (branch_id) { where.push('l.branch_id = ?'); args.push(branch_id); }
    const { rows } = await db.execute({
      sql: `SELECT l.supplier_id, s.name AS supplier_name, l.agreement_id, a.agreement_number, l.branch_id, b.name AS branch_name, l.product_id, p.name AS product_name, p.sku, p.barcode,
              SUM(l.qty_on_hand) AS qty_on_hand, SUM(l.qty_reserved) AS qty_reserved, MIN(l.received_at) AS oldest_receipt
            FROM stock_lots l JOIN suppliers s ON s.id = l.supplier_id JOIN consignment_agreements a ON a.id = l.agreement_id
            JOIN branches b ON b.id = l.branch_id JOIN products p ON p.id = l.product_id
            WHERE ${where.join(' AND ')} GROUP BY l.supplier_id, l.agreement_id, l.branch_id, l.product_id ORDER BY s.name, a.agreement_number, b.name, p.name`,
      args,
    });
    const today = storeToday();
    for (const r of rows) {
      const c = await costOn(db, r.agreement_id, r.product_id, today);
      r.agreed_cost = c ? c.cost : null;
      r.value = c ? Math.round(c.cost * Number(r.qty_on_hand) * 100) / 100 : null;
    }
    res.json({ go_live: await goLive(db), rows, total_value: Math.round(rows.reduce((t, r) => t + (r.value || 0), 0) * 100) / 100 });
  } catch (e) { send(res, e); }
});

// Who owns what's on hand for an item (every branch, or one), receipt by receipt.
router.get('/lots', requireAnyPermission('consignment', 'consignment_finance', 'inventory'), async (req, res) => {
  try {
    res.json(await lotsOnHand(db, { product_id: req.query.product_id || null, branch_id: req.query.branch_id || null }));
  } catch (e) { send(res, e); }
});

// Which stock receipts a sale drew from — owner, supplier, agreement, cost —
// and what's been returned of each.
router.get('/allocations', requireAnyPermission('consignment', 'consignment_finance', 'transactions'), async (req, res) => {
  try {
    if (req.query.plan_id) {
      const { rows } = await db.execute({
        sql: `SELECT la.*, s.name AS supplier_name, a.agreement_number FROM layaway_lot_allocations la LEFT JOIN suppliers s ON s.id = la.supplier_id
              LEFT JOIN consignment_agreements a ON a.id = la.agreement_id WHERE la.plan_id = ? ORDER BY la.id`,
        args: [req.query.plan_id],
      });
      return res.json(rows);
    }
    if (!req.query.transaction_id) return res.status(400).json({ error: 'Give the transaction' });
    const { rows } = await db.execute({
      sql: `SELECT sa.*, s.name AS supplier_name, a.agreement_number, l.source_number AS lot_source_number, ti.product_name
            FROM sale_lot_allocations sa LEFT JOIN suppliers s ON s.id = sa.supplier_id LEFT JOIN consignment_agreements a ON a.id = sa.agreement_id
            LEFT JOIN stock_lots l ON l.id = sa.lot_id JOIN transaction_items ti ON ti.id = sa.transaction_item_id
            WHERE sa.transaction_id = ? ORDER BY sa.id`,
      args: [req.query.transaction_id],
    });
    res.json(rows);
  } catch (e) { send(res, e); }
});

// Safety check: every item and branch whose stock receipts don't add up to
// its branch stock figure (should be none).
router.get('/lot-check', canView, async (req, res) => {
  try {
    if (!(await goLive(db))) return res.json({ go_live: null, mismatches: [] });
    const { rows } = await db.execute({
      sql: `SELECT x.product_id, x.branch_id, p.name AS product_name, b.name AS branch_name, x.branch_qty, x.lots_qty FROM (
              SELECT k.product_id, k.branch_id, COALESCE(bi.stock_qty, 0) AS branch_qty,
                COALESCE((SELECT SUM(l.qty_on_hand) FROM stock_lots l WHERE l.product_id = k.product_id AND l.branch_id = k.branch_id), 0) AS lots_qty
              FROM (SELECT product_id, branch_id FROM stock_lots
                    UNION SELECT bi2.product_id, bi2.branch_id FROM branch_inventory bi2 JOIN products p2 ON p2.id = bi2.product_id
                      WHERE bi2.stock_qty <> 0 AND COALESCE(p2.is_rental, 0) = 0 AND COALESCE(p2.is_service, 0) = 0 AND COALESCE(p2.is_non_inventory, 0) = 0
                        AND NOT EXISTS (SELECT 1 FROM product_variations v WHERE v.product_id = p2.id AND v.active = 1)) k
              LEFT JOIN branch_inventory bi ON bi.product_id = k.product_id AND bi.branch_id = k.branch_id
            ) x JOIN products p ON p.id = x.product_id JOIN branches b ON b.id = x.branch_id
            WHERE ABS(x.branch_qty - x.lots_qty) > 0.0005 AND x.branch_qty >= 0 ORDER BY p.name`,
      args: [],
    });
    res.json({ go_live: await goLive(db), mismatches: rows });
  } catch (e) { send(res, e); }
});

// ── Month-end reconciliation (lib/consignmentRecon.js) ─────
// Prepared (and its physical counts entered) by Receiving / Warehouse or
// Finance; chargeable shortages and damage approved, and the whole approved
// and locked, by Finance (A9). A locked month is a snapshot: a later return
// lands in the next open month (A3). Reopening: an Administrator, recording
// the reason, the Finance approver and the approval reference.
const { writeLines, periodBounds, periodLabel, checkPeriod, agreementPeriods, periodsOverlap } = require('../lib/consignmentRecon');
const canPrepare = requireAnyPermission('consignment_receive', 'consignment_finance');

async function loadRecon(id) {
  const { rows: [r] } = await db.execute({
    sql: `SELECT r.*, a.agreement_number, a.settlement_frequency, a.shortage_responsibility, a.damage_responsibility, s.name AS supplier_name,
            pe.first_name || ' ' || pe.last_name AS prepared_by_name, ae.first_name || ' ' || ae.last_name AS approved_by_name
          FROM consignment_reconciliations r JOIN consignment_agreements a ON a.id = r.agreement_id JOIN suppliers s ON s.id = a.supplier_id
          LEFT JOIN employees pe ON pe.id = r.prepared_by LEFT JOIN employees ae ON ae.id = r.approved_by WHERE r.id = ?`,
    args: [id],
  });
  if (!r) return null;
  r.totals = r.totals_json ? JSON.parse(r.totals_json) : {};
  const { rows: lines } = await db.execute({
    sql: `SELECT l.*, p.name AS product_name, p.sku, b.name AS branch_name FROM consignment_reconciliation_lines l JOIN products p ON p.id = l.product_id
          LEFT JOIN branches b ON b.id = l.branch_id WHERE l.recon_id = ? ORDER BY l.line_type DESC, p.name, b.name`,
    args: [r.id],
  });
  r.lines = lines;
  const { rows: log } = await db.execute({ sql: `SELECT g.*, e.first_name || ' ' || e.last_name AS employee_name FROM consignment_reconciliation_log g LEFT JOIN employees e ON e.id = g.employee_id WHERE g.recon_id = ? ORDER BY g.id`, args: [r.id] });
  r.log = log;
  r.period_ended = periodBounds(r.period).last < storeToday();
  r.period_label = periodLabel(r.period);
  const { rows: sts } = await db.execute({ sql: "SELECT id, settlement_number, status, total FROM consignment_settlements WHERE recon_id = ? ORDER BY id DESC", args: [r.id] });
  r.settlement = sts.find(x => x.status !== 'cancelled') || null;
  return r;
}
const reconLog = (ex, reconId, action, employeeId, extra = {}) => ex.execute({
  sql: 'INSERT INTO consignment_reconciliation_log (recon_id, action, reason, finance_approver, approval_reference, details, employee_id) VALUES (?,?,?,?,?,?,?)',
  args: [reconId, action, extra.reason || null, extra.finance_approver || null, extra.approval_reference || null, extra.details ? JSON.stringify(extra.details) : null, employeeId || null],
});

router.get('/reconciliations', canView, async (req, res) => {
  try {
    const args = [];
    let sql = `SELECT r.id, r.recon_number, r.period, r.status, r.approved_at, r.totals_json, a.agreement_number, s.name AS supplier_name
               FROM consignment_reconciliations r JOIN consignment_agreements a ON a.id = r.agreement_id JOIN suppliers s ON s.id = a.supplier_id WHERE 1=1`;
    if (req.query.agreement_id) { sql += ' AND r.agreement_id = ?'; args.push(req.query.agreement_id); }
    sql += ' ORDER BY r.period DESC, r.id DESC LIMIT 500';
    const { rows } = await db.execute({ sql, args });
    res.json(rows.map(r => ({ ...r, period_label: periodLabel(r.period), totals: r.totals_json ? JSON.parse(r.totals_json) : {}, totals_json: undefined })));
  } catch (e) { send(res, e); }
});

router.get('/reconciliations/:id', canView, async (req, res) => {
  try {
    const r = await loadRecon(req.params.id);
    if (!r) return res.status(404).json({ error: 'Reconciliation not found' });
    res.json(r);
  } catch (e) { send(res, e); }
});

// The settlement periods an agreement can be reconciled for (its months, or
// its 14-day periods from the start date), newest first, with any
// reconciliation already made for each.
router.get('/agreements/:id/periods', canView, async (req, res) => {
  try {
    const { rows: [a] } = await db.execute({ sql: 'SELECT * FROM consignment_agreements WHERE id = ?', args: [req.params.id] });
    if (!a) return res.status(404).json({ error: 'Agreement not found' });
    const { rows: recs } = await db.execute({ sql: 'SELECT id, recon_number, period, status FROM consignment_reconciliations WHERE agreement_id = ?', args: [a.id] });
    res.json({
      settlement_frequency: a.settlement_frequency,
      periods: agreementPeriods(a, storeToday()).map(p => ({ ...p, recon: recs.find(r => r.period === p.period) || null })),
    });
  } catch (e) { send(res, e); }
});

// { agreement_id, period } — period is 'YYYY-MM' for a monthly agreement, or
// the first day ('YYYY-MM-DD') of one of a 14-day agreement's periods. One
// per agreement per period; periods never overlap.
router.post('/reconciliations', canPrepare, async (req, res) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const { rows: [a] } = await tx.execute({ sql: 'SELECT * FROM consignment_agreements WHERE id = ?', args: [req.body.agreement_id || 0] });
    if (!a) throw err(400, 'Choose the agreement');
    if (!['approved', 'ended'].includes(a.status)) throw err(400, `${a.agreement_number} isn't approved`);
    checkPeriod(a, req.body.period);
    const { rows: others } = await tx.execute({ sql: 'SELECT recon_number, period FROM consignment_reconciliations WHERE agreement_id = ?', args: [a.id] });
    const dup = others.find(o => o.period === req.body.period || periodsOverlap(o.period, req.body.period));
    if (dup) throw err(400, `${dup.recon_number} already covers ${a.agreement_number} for ${periodLabel(dup.period)}`);
    const number = await nextNumber(tx, 'consignment_reconciliations', 'recon_number', 'CREC-', 6);
    const r = await tx.execute({ sql: 'INSERT INTO consignment_reconciliations (recon_number, agreement_id, period, prepared_by) VALUES (?,?,?,?)', args: [number, a.id, req.body.period, req.employee?.id || null] });
    const recon = { id: Number(r.lastInsertRowid), period: req.body.period };
    await writeLines(tx, recon, a);
    await reconLog(tx, recon.id, 'prepared', req.employee?.id);
    await tx.commit();
    committed = true;
    res.status(201).json(await loadRecon(recon.id));
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    send(res, e);
  }
});

async function draftRecon(ex, id) {
  const { rows: [r] } = await ex.execute({ sql: 'SELECT * FROM consignment_reconciliations WHERE id = ?', args: [id] });
  if (!r) throw err(404, 'Reconciliation not found');
  if (r.status !== 'draft') throw err(400, `${r.recon_number} is approved and locked — an Administrator can reopen it on Finance's documented approval`);
  const { rows: [a] } = await ex.execute({ sql: 'SELECT * FROM consignment_agreements WHERE id = ?', args: [r.agreement_id] });
  return { r, a };
}

// Recomputes a draft from the records, keeping the counts and approvals entered.
router.post('/reconciliations/:id/refresh', canPrepare, async (req, res) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const { r, a } = await draftRecon(tx, req.params.id);
    await writeLines(tx, r, a);
    await tx.commit();
    committed = true;
    res.json(await loadRecon(r.id));
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    send(res, e);
  }
});

// A line's physical count (preparers), or its approved chargeable shortage /
// damage (Finance — only where the agreement makes Total Tools responsible).
router.patch('/reconciliations/:id/lines/:lineId', canPrepare, async (req, res) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const { r, a } = await draftRecon(tx, req.params.id);
    const { rows: [l] } = await tx.execute({ sql: 'SELECT * FROM consignment_reconciliation_lines WHERE id = ? AND recon_id = ?', args: [req.params.lineId, r.id] });
    if (!l) throw err(404, 'Line not found');
    const sets = [];
    const args = [];
    const details = {};
    if (req.body.physical_count !== undefined) {
      if (l.line_type !== 'stock') throw err(400, 'Stock in transit is not counted');
      const v = req.body.physical_count === null || req.body.physical_count === '' ? null : Number(req.body.physical_count);
      if (v != null && !(v >= 0)) throw err(400, 'Enter the count (0 or more)');
      sets.push('physical_count = ?'); args.push(v); details.physical_count = v;
    }
    for (const [field, resp, label] of [['approved_shortage_qty', 'shortage_responsibility', 'shortages'], ['approved_damage_qty', 'damage_responsibility', 'damage']]) {
      if (req.body[field] === undefined) continue;
      if (!can(req.employee?.permissions, 'consignment_finance')) throw err(403, 'Approving chargeable shortages or damage is for Finance');
      const v = Number(req.body[field]) || 0;
      if (v < 0) throw err(400, 'Enter 0 or more');
      if (v > 0 && a[resp] !== 'total_tools') throw err(400, `Under ${a.agreement_number} the supplier bears ${label}, so none can be charged to Total Tools`);
      sets.push(`${field} = ?`); args.push(v); details[field] = v;
    }
    if (!sets.length) throw err(400, 'Nothing to change');
    await tx.execute({ sql: `UPDATE consignment_reconciliation_lines SET ${sets.join(', ')} WHERE id = ?`, args: [...args, l.id] });
    await reconLog(tx, r.id, 'line_updated', req.employee?.id, { details: { line_id: l.id, ...details } });
    await writeLines(tx, r, a); // recompute discrepancy, caps and billable figures
    await tx.commit();
    committed = true;
    res.json(await loadRecon(r.id));
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    send(res, e);
  }
});

// Finance approves the month — after it has ended and every line is
// counted — and it locks. Recomputed one last time first.
router.post('/reconciliations/:id/approve', requirePermission('consignment_finance'), async (req, res) => {
  try {
    const cur = await loadRecon(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Reconciliation not found' });
    if (cur.status !== 'draft') return res.status(400).json({ error: `${cur.recon_number} is already approved` });
    if (!cur.period_ended) return res.status(400).json({ error: `${cur.period_label} hasn't ended yet — approve it after the period-end cut-off` });
    if (cur.lines.some(l => l.line_type === 'stock' && l.physical_count == null)) return res.status(400).json({ error: 'Enter the physical count for every line first' });
    let sig;
    try { sig = await resolveApprovalSignature(db, req.employee?.id, req.body.signature); }
    catch (e) { return res.status(e.status || 500).json({ error: e.message, code: e.code }); }
    const tx = await db.transaction('write');
    let committed = false;
    try {
      const { r, a } = await draftRecon(tx, cur.id);
      await writeLines(tx, r, a);
      await tx.execute({ sql: "UPDATE consignment_reconciliations SET status = 'approved', approved_by = ?, approved_at = CURRENT_TIMESTAMP, approval_signature = ? WHERE id = ? AND status = 'draft'", args: [req.employee?.id || null, sig, r.id] });
      const logged = await reconLog(tx, r.id, 'approved', req.employee?.id);
      // The month's settlement statement, and its month-end entries for Books.
      await settlement.createSettlement(tx, r.id, req.employee?.id);
      await settlement.queueReconPostings(tx, r.id, Number(logged.lastInsertRowid));
      await tx.commit();
      committed = true;
    } catch (e) {
      if (!committed) await tx.rollback().catch(() => {});
      throw e;
    }
    res.json(await loadRecon(cur.id));
  } catch (e) { send(res, e); }
});

// Reopening a locked month: an Administrator acting on Finance's documented
// approval — reason, Finance approver and approval reference all required.
router.post('/reconciliations/:id/reopen', requirePermission('settings'), async (req, res) => {
  try {
    const reason = String(req.body.reason || '').trim();
    const approver = String(req.body.finance_approver || '').trim();
    const reference = String(req.body.approval_reference || '').trim();
    if (!reason || !approver || !reference) return res.status(400).json({ error: "Give the reason, the Finance approver and the approval reference (e.g. the email or memo)" });
    const r = await loadRecon(req.params.id);
    if (!r) return res.status(404).json({ error: 'Reconciliation not found' });
    if (r.status !== 'approved') return res.status(400).json({ error: `${r.recon_number} isn't locked` });
    const tx = await db.transaction('write');
    let committed = false;
    try {
      // Refused while its settlement is on a live A/P bill; otherwise the
      // settlement is cancelled and its month-end entries reversed.
      await settlement.cancelForReopen(tx, r.id, `Month reopened: ${reason}`, req.employee?.id);
      await settlement.reverseReconPostings(tx, r.id);
      await tx.execute({ sql: "UPDATE consignment_reconciliations SET status = 'draft', approved_by = NULL, approved_at = NULL, approval_signature = NULL WHERE id = ?", args: [r.id] });
      await reconLog(tx, r.id, 'reopened', req.employee?.id, { reason, finance_approver: approver, approval_reference: reference });
      await tx.commit();
      committed = true;
    } catch (e) {
      if (!committed) await tx.rollback().catch(() => {});
      throw e;
    }
    res.json(await loadRecon(r.id));
  } catch (e) { send(res, e); }
});

// ── Settlements, invoice matching (Phase 4) ─────────────────
// lib/consignmentSettlement.js. Made when Finance approves a month; A/P
// enters the supplier's invoice against it (payables_bills), Finance resolves
// any differences (consignment_finance), A/P accepts it into an A/P bill.
const canSeeSettlements = requireAnyPermission('consignment', 'consignment_finance', 'payables');
const inTx = async (res, work, status = 200) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const out = await work(tx);
    await tx.commit();
    committed = true;
    return out;
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    throw e;
  }
};

router.get('/settlements', canSeeSettlements, async (req, res) => {
  try {
    const args = [];
    let sql = `SELECT s.id, s.settlement_number, s.period, s.status, s.subtotal, s.expected_tax, s.total, s.created_at, a.agreement_number, sp.name AS supplier_name, r.recon_number, b.bill_number,
                 (SELECT i.supplier_invoice_number FROM consignment_invoices i WHERE i.settlement_id = s.id AND i.status != 'rejected' ORDER BY i.id DESC LIMIT 1) AS invoice_number
               FROM consignment_settlements s JOIN consignment_agreements a ON a.id = s.agreement_id JOIN suppliers sp ON sp.id = s.supplier_id
               JOIN consignment_reconciliations r ON r.id = s.recon_id LEFT JOIN ap_bills b ON b.id = s.bill_id WHERE 1=1`;
    if (req.query.status) { sql += ' AND s.status = ?'; args.push(req.query.status); }
    if (req.query.supplier_id) { sql += ' AND s.supplier_id = ?'; args.push(req.query.supplier_id); }
    sql += ' ORDER BY s.period DESC, s.id DESC LIMIT 500';
    res.json((await db.execute({ sql, args })).rows.map(r => ({ ...r, period_label: periodLabel(r.period) })));
  } catch (e) { send(res, e); }
});

router.get('/settlements/:id', canSeeSettlements, async (req, res) => {
  try {
    const s = await settlement.loadSettlement(db, req.params.id);
    if (!s) return res.status(404).json({ error: 'Settlement not found' });
    res.json(s);
  } catch (e) { send(res, e); }
});

// A month approved before settlements existed (or one with nothing owed then
// corrected) gets its statement made here.
router.post('/reconciliations/:id/settlement', requirePermission('consignment_finance'), async (req, res) => {
  try {
    const id = await inTx(res, async tx => {
      const { rows: [r] } = await tx.execute({ sql: 'SELECT * FROM consignment_reconciliations WHERE id = ?', args: [req.params.id] });
      if (!r) throw err(404, 'Reconciliation not found');
      if (r.status !== 'approved') throw err(400, `${r.recon_number} has to be approved first`);
      const { rows: [live] } = await tx.execute({ sql: "SELECT settlement_number FROM consignment_settlements WHERE recon_id = ? AND status != 'cancelled'", args: [r.id] });
      if (live) throw err(400, `${live.settlement_number} already covers ${r.recon_number}`);
      const made = await settlement.createSettlement(tx, r.id, req.employee?.id);
      if (!made) throw err(400, `Nothing is owed to or by the supplier for ${periodLabel(r.period)}`);
      return made;
    });
    res.status(201).json(await settlement.loadSettlement(db, id));
  } catch (e) { send(res, e); }
});

router.post('/settlements/:id/invoice', requirePermission('payables_bills'), async (req, res) => {
  try {
    await inTx(res, tx => settlement.enterInvoice(tx, req.params.id, req.body || {}, req.employee?.id));
    res.status(201).json(await settlement.loadSettlement(db, req.params.id));
  } catch (e) { send(res, e); }
});

router.post('/settlements/:id/invoice/lines/:lineId/resolve', requirePermission('consignment_finance'), async (req, res) => {
  try {
    await inTx(res, tx => settlement.resolveLine(tx, req.params.id, req.params.lineId, req.body || {}, req.employee?.id));
    res.json(await settlement.loadSettlement(db, req.params.id));
  } catch (e) { send(res, e); }
});

router.post('/settlements/:id/invoice/accept', requirePermission('payables_bills'), async (req, res) => {
  try {
    await inTx(res, tx => settlement.acceptInvoice(tx, req.params.id, req.employee?.id));
    res.json(await settlement.loadSettlement(db, req.params.id));
  } catch (e) { send(res, e); }
});

router.post('/settlements/:id/invoice/reject', requireAnyPermission('payables_bills', 'consignment_finance'), async (req, res) => {
  try {
    await inTx(res, tx => settlement.rejectInvoice(tx, req.params.id, req.body?.reason, req.employee?.id));
    res.json(await settlement.loadSettlement(db, req.params.id));
  } catch (e) { send(res, e); }
});

// Printable settlement statement.
router.get('/settlements/:id/statement', canSeeSettlements, async (req, res) => {
  try {
    const s = await settlement.loadSettlement(db, req.params.id);
    if (!s) return res.status(404).json({ error: 'Settlement not found' });
    const { rows: [co] } = await db.execute({ sql: "SELECT value FROM settings WHERE key = 'company_name'", args: [] });
    const esc = v => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    const money = n => (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const q = n => String(Math.round((Number(n) || 0) * 1000) / 1000);
    const td = (v, right = true) => `<td style="padding:4px 6px;border-bottom:1px solid #ddd;${right ? 'text-align:right' : ''}">${v}</td>`;
    const th = (v, right = true) => `<th style="padding:4px 6px;border-bottom:2px solid #333;${right ? 'text-align:right' : 'text-align:left'}">${v}</th>`;
    res.set('X-Pos-Document', 'consignment-settlement');
    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(s.settlement_number)}</title></head>
      <body style="font-family:Arial,sans-serif;font-size:12px;color:#111;margin:24px">
        <div style="display:flex;justify-content:space-between;align-items:flex-start">
          <div><div style="font-size:18px;font-weight:700">${esc(co?.value || 'Total Tools')}</div><div style="font-size:16px;margin-top:6px">Consignment Settlement Statement</div></div>
          <div style="text-align:right"><div style="font-size:16px;font-weight:700">${esc(s.settlement_number)}</div><div>Period: ${esc(periodLabel(s.period))}</div><div>Reconciliation ${esc(s.recon_number)}</div></div>
        </div>
        <div style="margin:14px 0">Supplier: <strong>${esc(s.supplier_name)}</strong>${s.supplier_number ? ` (${esc(s.supplier_number)})` : ''} · Agreement ${esc(s.agreement_number)}</div>
        <table style="width:100%;border-collapse:collapse"><thead><tr>${th('Item', false)}${th('Sold')}${th('Layaways paid')}${th('Work orders')}${th('Returned')}${th('Shop use')}${th('Chargeable short/damage')}${th('Billable qty')}${th('Unit cost')}${th('Amount')}${th('GCT')}</tr></thead>
          <tbody>${s.lines.map(l => `<tr>${td(esc(l.product_name) + (l.corrected_at ? ` <em style="color:#666">(corrected: ${esc(l.correction_reason)})</em>` : ''), false)}${td(q(l.sales_qty))}${td(q(l.layaway_qty))}${td(q(l.work_order_qty))}${td(q(-(l.returns_qty + l.prior_returns_qty)))}${td(q(l.shop_use_qty))}${td(q(l.chargeable_qty))}${td(q(l.billable_qty))}${td(l.unit_cost == null ? '' : money(l.unit_cost))}${td(money(l.billable_value))}${td(money(l.expected_tax))}</tr>`).join('')}</tbody>
          <tfoot><tr><td colspan="9" style="padding:6px;text-align:right">Subtotal</td>${td(money(s.subtotal))}${td(money(s.expected_tax))}</tr>
            <tr><td colspan="9" style="padding:6px;text-align:right;font-weight:700">Total owed</td><td colspan="2" style="padding:6px;text-align:right;font-weight:700">${money(s.total)}</td></tr></tfoot></table>
        ${s.adjustments.length ? `<div style="margin-top:16px;font-weight:700">Adjustments — returns this month of earlier months' sales</div>
          <table style="width:100%;border-collapse:collapse;margin-top:4px"><thead><tr>${th('Return', false)}${th('Original sale', false)}${th('Sale month', false)}${th('Item', false)}${th('Qty')}${th('Credit')}</tr></thead>
          <tbody>${s.adjustments.map(a => `<tr>${td(esc(a.return_number || a.kind), false)}${td(esc(a.sale_number), false)}${td(esc(String(a.sale_qualified_on || '').slice(0, 7)), false)}${td(esc(a.product_name), false)}${td(q(a.qty))}${td(money(-a.value))}</tr>`).join('')}</tbody></table>` : ''}
        <div style="margin-top:16px;color:#555">Sales and returns are at the agreed cost saved on each sale; shop use and chargeable shortages/damage at the agreed cost on the last day of the month. Expected GCT is a guide — input GCT is taken from the supplier's tax invoice.</div>
      </body></html>`);
  } catch (e) { send(res, e); }
});

// ── Accounting feed for RetailPOS Books (F1, F4) ────────────
// API key scopes consignment:read (feed) / consignment:write (ack).
router.get('/postings-feed', requirePermission('consignment_finance'), async (req, res) => {
  try {
    await inTx(res, tx => settlement.queueAccruals(tx));
    const { rows } = await db.execute({
      sql: `SELECT p.id, p.source_key AS external_id, p.source_type, p.posting_date AS date, p.debit_role, p.credit_role, p.inventory_account_code, p.amount, p.reference, p.memo, p.status,
              a.agreement_number, s.name AS supplier_name, a.revenue_treatment
            FROM consignment_postings p LEFT JOIN consignment_agreements a ON a.id = p.agreement_id LEFT JOIN suppliers s ON s.id = p.supplier_id
            WHERE p.status IN ('pending', 'failed', 'waiting') ORDER BY p.posting_date, p.id LIMIT 1000`,
      args: [],
    });
    res.json(rows);
  } catch (e) { send(res, e); }
});

// { id, status: 'posted' | 'failed' | 'waiting', external_ref, error }
// 'waiting' = Books hasn't got the consignment accounts set yet (F4).
router.post('/postings-ack', requirePermission('consignment_finance'), async (req, res) => {
  try {
    const { id, status } = req.body || {};
    const { rows: [p] } = await db.execute({ sql: 'SELECT * FROM consignment_postings WHERE id = ?', args: [id || 0] });
    if (!p) return res.status(404).json({ error: 'Posting not found' });
    if (status === 'posted') {
      const ref = String(req.body.external_ref || '').trim();
      if (!ref) return res.status(400).json({ error: 'external_ref is required' });
      if (p.status === 'posted' && p.external_ref && p.external_ref !== ref) return res.status(409).json({ error: `Already posted as ${p.external_ref}` });
      await db.execute({ sql: "UPDATE consignment_postings SET status = 'posted', external_ref = ?, posted_at = COALESCE(posted_at, CURRENT_TIMESTAMP), last_error = NULL WHERE id = ?", args: [ref, p.id] });
    } else if (status === 'failed' || status === 'waiting') {
      if (p.status === 'posted') return res.status(409).json({ error: `Already posted as ${p.external_ref}` });
      await db.execute({ sql: 'UPDATE consignment_postings SET status = ?, last_error = ?, attempts = attempts + 1 WHERE id = ?', args: [status, String(req.body.error || '').slice(0, 500) || null, p.id] });
    } else return res.status(400).json({ error: 'status must be posted, failed or waiting' });
    res.json({ success: true });
  } catch (e) { send(res, e); }
});

// The entries and how they went, for the Consignment screen.
router.get('/postings', canView, async (req, res) => {
  try {
    await inTx(res, tx => settlement.queueAccruals(tx));
    const args = [];
    let sql = `SELECT p.*, a.agreement_number, s.name AS supplier_name FROM consignment_postings p LEFT JOIN consignment_agreements a ON a.id = p.agreement_id
               LEFT JOIN suppliers s ON s.id = p.supplier_id WHERE 1=1`;
    if (req.query.status) { sql += ' AND p.status = ?'; args.push(req.query.status); }
    sql += ' ORDER BY p.id DESC LIMIT 500';
    const { rows } = await db.execute({ sql, args });
    const { rows: counts } = await db.execute({ sql: 'SELECT status, COUNT(*) AS n, COALESCE(SUM(amount), 0) AS amount FROM consignment_postings GROUP BY status', args: [] });
    res.json({ postings: rows, counts });
  } catch (e) { send(res, e); }
});

module.exports = router;
module.exports.costOn = costOn;
module.exports.loadOrder = loadOrder;
module.exports.loadGrn = loadGrn;
