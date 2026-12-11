// Receiving goods with no purchase order (Purchasing → Receive Without PO).
// By the owner's choice (2026-11-03) there is no approval step: the stock goes
// on hand at once, each line's entered unit cost (net, before tax) becomes
// products.cost, and an A/P bill is raised on the same rule as PO receipts
// (vendor has Sync with A/P on and isn't "Not vouchered"). A supplier is
// required. A receipt is reversed as a unit, like a PO receipt.
const express = require('express');
const router = express.Router();
const { storeOffsetModifier } = require('../lib/storeTime');
const { db } = require('../database');
const { requirePermission } = require('../lib/permissions');
const { nextNumber } = require('../lib/nextNumber');
const { resolvePurchaseUnit, lineName, parseQty, stockUnits } = require('../lib/units');
const { syncBinQty } = require('../lib/binSync');
const { syncToBranch } = require('../lib/stockLots');
const { addOwnedLot } = require('../lib/stockLots');
const { checkConsignmentReceive, logOwnedReceipt, ownedReceiptsFor } = require('../lib/consignmentOwnedReceipts');
const { autoBills, createBill, applyPoAdvances, dueDateFor, today, PAID_SQL, round2 } = require('../lib/payables');
const { localTaxRate, defaultTaxOption, priceLine, poTotals } = require('../lib/poLines');

router.use(requirePermission('purchasing_receive_direct'));

const LIST_SELECT = `SELECT r.*, s.name AS supplier_name, b.name AS branch_name,
    er.first_name || ' ' || er.last_name AS received_by_name, ev.first_name || ' ' || ev.last_name AS reversed_by_name,
    ab.bill_number, ab.status AS bill_status, po.po_number, el.first_name || ' ' || el.last_name AS po_linked_by_name,
    (SELECT COUNT(*) FROM direct_receipt_items i WHERE i.receipt_id = r.id) AS item_count
  FROM direct_receipts r
  LEFT JOIN suppliers s ON s.id = r.supplier_id
  LEFT JOIN branches b ON b.id = r.branch_id
  LEFT JOIN employees er ON er.id = r.received_by
  LEFT JOIN employees ev ON ev.id = r.reversed_by
  LEFT JOIN ap_bills ab ON ab.id = r.bill_id
  LEFT JOIN purchase_orders po ON po.id = r.po_id
  LEFT JOIN employees el ON el.id = r.po_linked_by`;

async function loadReceipt(id) {
  const { rows: [r] } = await db.execute({ sql: `${LIST_SELECT} WHERE r.id = ?`, args: [id] });
  if (!r) return null;
  const { rows: items } = await db.execute({ sql: 'SELECT * FROM direct_receipt_items WHERE receipt_id = ? ORDER BY id', args: [id] });
  r.items = items;
  const { rows: links } = await db.execute({
    sql: `SELECT l.*, po.po_number, poi.product_name AS po_line_name, poi.purchase_unit AS po_purchase_unit, eu.first_name || ' ' || eu.last_name AS unlinked_by_name
          FROM direct_receipt_po_links l JOIN purchase_orders po ON po.id = l.po_id JOIN purchase_order_items poi ON poi.id = l.po_item_id
          LEFT JOIN employees eu ON eu.id = l.unlinked_by WHERE l.receipt_id = ? ORDER BY l.id`,
    args: [id],
  });
  r.po_links = links;
  r.received_as_owned = await ownedReceiptsFor(db, 'direct_receipt', [r.id]);
  return r;
}

// ── Linking to a purchase order afterwards ─────────────────
// Goods that came in before their PO was raised (or were received here by
// mistake) are tied to the PO instead of being reversed and received again:
// the PO lines take the quantities as received, the receipt's A/P bill goes
// on the PO (and any advance paid on the PO is applied to it), and the
// receipt and its supplier invoice show on the PO. Stock, cost and the
// bill's amount don't change.
const err = (status, message) => Object.assign(new Error(message), { status });
const r3 = n => Math.round((Number(n) || 0) * 1000) / 1000;

// Each receipt line matched to an open line on the PO for the same item
// (same unit first), in the PO line's unit, within what is still to receive.
// Returns { lines, problems }.
async function matchPoLines(ex, receipt, items, po) {
  const { rows: poItems } = await ex.execute({ sql: 'SELECT * FROM purchase_order_items WHERE po_id = ? ORDER BY id', args: [po.id] });
  const left = new Map(poItems.map(i => [i.id, r3((Number(i.quantity_ordered) || 0) - (Number(i.quantity_received) || 0))]));
  const lines = [], problems = [];
  for (const it of items) {
    const cands = poItems.filter(pi => pi.product_id === it.product_id)
      .sort((a, b) => ((b.uom_id ?? null) === (it.uom_id ?? null)) - ((a.uom_id ?? null) === (it.uom_id ?? null)));
    if (!cands.length) { problems.push(`${it.product_name} isn't on ${po.po_number}`); continue; }
    const pick = cands.map(pi => ({ pi, qty: r3(Number(it.stock_units) / (Number(pi.units_per) || 1)) })).find(c => c.qty > 0 && c.qty <= left.get(c.pi.id) + 0.0005);
    if (!pick) {
      const room = cands.reduce((t, pi) => t + left.get(pi.id), 0);
      problems.push(`${it.product_name}: ${it.quantity} received here, but ${po.po_number} has only ${r3(room)} still to receive`);
      continue;
    }
    left.set(pick.pi.id, r3(left.get(pick.pi.id) - pick.qty));
    lines.push({ item: it, po_item: pick.pi, quantity: pick.qty });
  }
  return { lines, problems };
}

async function linkablePo(ex, receipt, poId) {
  const { rows: [po] } = await ex.execute({ sql: 'SELECT * FROM purchase_orders WHERE id = ?', args: [poId] });
  if (!po) throw err(404, 'Purchase order not found');
  if (po.supplier_id !== receipt.supplier_id) throw err(400, `${po.po_number} is for another supplier`);
  if (receipt.branch_id && po.branch_id && po.branch_id !== receipt.branch_id) throw err(400, `${po.po_number} is for another branch — the goods went into ${receipt.branch_name || 'a different branch'}`);
  if (!['approved', 'partial'].includes(po.status)) {
    throw err(400, `${po.po_number} is ${{ draft: 'still a draft', sent: 'awaiting approval', received: 'already fully received', cancelled: 'cancelled' }[po.status] || po.status} — only an approved or part-received PO can be linked`);
  }
  return po;
}

const refreshPoStatus = async (ex, po) => {
  const { rows: poItems } = await ex.execute({ sql: 'SELECT quantity_ordered, quantity_received FROM purchase_order_items WHERE po_id = ?', args: [po.id] });
  const all = poItems.length && poItems.every(i => (Number(i.quantity_received) || 0) >= Number(i.quantity_ordered) - 0.0005);
  const any = poItems.some(i => (Number(i.quantity_received) || 0) > 0);
  const status = all ? 'received' : any ? 'partial' : 'approved';
  await ex.execute({ sql: 'UPDATE purchase_orders SET status = ?, received_at = ? WHERE id = ?', args: [status, all ? (po.received_at || new Date().toISOString()) : null, po.id] });
  if (all) await ex.execute({ sql: "UPDATE purchase_requests SET status = 'received' WHERE converted_to_po_id = ? AND status != 'received'", args: [po.id] });
  else await ex.execute({ sql: "UPDATE purchase_requests SET status = 'converted' WHERE converted_to_po_id = ? AND status = 'received'", args: [po.id] });
};

// GET /direct-receipts/:id/po-candidates — the supplier's approved or
// part-received POs (same branch) with how each receipt line would match.
router.get('/:id/po-candidates', async (req, res) => {
  try {
    const r = await loadReceipt(req.params.id);
    if (!r) return res.status(404).json({ error: 'Not found' });
    const { rows: pos } = await db.execute({
      sql: `SELECT po.id, po.po_number, po.status, po.total, po.currency, po.created_at, po.branch_id, b.name AS branch_name FROM purchase_orders po LEFT JOIN branches b ON b.id = po.branch_id
            WHERE po.supplier_id = ? AND po.status IN ('approved', 'partial') ${r.branch_id ? 'AND (po.branch_id IS NULL OR po.branch_id = ?)' : ''} ORDER BY po.id DESC LIMIT 100`,
      args: r.branch_id ? [r.supplier_id, r.branch_id] : [r.supplier_id],
    });
    const out = [];
    for (const po of pos) {
      const { lines, problems } = await matchPoLines(db, r, r.items, po);
      out.push({ ...po, matches: lines.map(l => ({ receipt_item_id: l.item.id, product_name: l.item.product_name, po_item_id: l.po_item.id, po_line_name: l.po_item.product_name, quantity: l.quantity, purchase_unit: l.po_item.purchase_unit })), problems });
    }
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// POST /direct-receipts/:id/link-po — { po_id }. Every line on the receipt
// must match an open line on the PO.
router.post('/:id/link-po', async (req, res) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const { rows: [r] } = await tx.execute({ sql: 'SELECT r.*, b.name AS branch_name FROM direct_receipts r LEFT JOIN branches b ON b.id = r.branch_id WHERE r.id = ?', args: [req.params.id] });
    if (!r) throw err(404, 'Not found');
    if (r.status !== 'received') throw err(400, `${r.receipt_number} was reversed — there's nothing to link`);
    if (r.po_id) throw err(400, `${r.receipt_number} is already linked to a PO`);
    const po = await linkablePo(tx, r, req.body.po_id);
    const { rows: items } = await tx.execute({ sql: 'SELECT * FROM direct_receipt_items WHERE receipt_id = ? ORDER BY id', args: [r.id] });
    const { lines, problems } = await matchPoLines(tx, r, items, po);
    if (problems.length) throw err(400, `Can't link to ${po.po_number}: ${problems.join('; ')}`);

    let billLinked = 0;
    if (r.bill_id) {
      const { rows: [bill] } = await tx.execute({ sql: 'SELECT id, bill_number, po_id, status FROM ap_bills WHERE id = ?', args: [r.bill_id] });
      if (bill && bill.status !== 'void') {
        if (bill.po_id && bill.po_id !== po.id) throw err(400, `A/P bill ${bill.bill_number} is already on another PO`);
        if (!bill.po_id) {
          await tx.execute({ sql: 'UPDATE ap_bills SET po_id = ? WHERE id = ?', args: [po.id, bill.id] });
          billLinked = 1;
        }
      }
    }
    for (const l of lines) {
      await tx.execute({ sql: 'UPDATE purchase_order_items SET quantity_received = COALESCE(quantity_received, 0) + ? WHERE id = ?', args: [l.quantity, l.po_item.id] });
      await tx.execute({ sql: 'INSERT INTO direct_receipt_po_links (receipt_id, receipt_item_id, po_id, po_item_id, quantity, stock_units, bill_linked, linked_by) VALUES (?,?,?,?,?,?,?,?)',
        args: [r.id, l.item.id, po.id, l.po_item.id, l.quantity, Number(l.item.stock_units), billLinked, req.employee?.id || null] });
    }
    await tx.execute({ sql: 'UPDATE direct_receipts SET po_id = ?, po_linked_by = ?, po_linked_at = CURRENT_TIMESTAMP WHERE id = ?', args: [po.id, req.employee?.id || null, r.id] });
    await refreshPoStatus(tx, po);
    if (billLinked) await applyPoAdvances(tx, po.id);
    await tx.commit();
    committed = true;
    res.json(await loadReceipt(r.id));
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    res.status(e.status || 400).json({ error: e.message });
  }
});

// POST /direct-receipts/:id/unlink-po — { reason }. Undoes a link made in
// error: the PO lines go back to what they had received, the bill comes off
// the PO (advance payments the link applied to it go back on the PO).
router.post('/:id/unlink-po', async (req, res) => {
  const reason = String(req.body.reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'Enter the reason for unlinking' });
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const { rows: [r] } = await tx.execute({ sql: 'SELECT * FROM direct_receipts WHERE id = ?', args: [req.params.id] });
    if (!r) throw err(404, 'Not found');
    if (!r.po_id) throw err(400, `${r.receipt_number} isn't linked to a PO`);
    const { rows: [po] } = await tx.execute({ sql: 'SELECT * FROM purchase_orders WHERE id = ?', args: [r.po_id] });
    const { rows: links } = await tx.execute({ sql: 'SELECT * FROM direct_receipt_po_links WHERE receipt_id = ? AND unlinked_at IS NULL', args: [r.id] });
    for (const l of links) {
      const { rows: [pi] } = await tx.execute({ sql: 'SELECT product_name, quantity_received FROM purchase_order_items WHERE id = ?', args: [l.po_item_id] });
      if (pi && Number(pi.quantity_received) < Number(l.quantity) - 0.0005) throw err(400, `${pi.product_name} on ${po.po_number} no longer shows this quantity received — it may have been reversed there`);
      await tx.execute({ sql: 'UPDATE purchase_order_items SET quantity_received = MAX(0, COALESCE(quantity_received, 0) - ?) WHERE id = ?', args: [l.quantity, l.po_item_id] });
    }
    if (r.bill_id && links.some(l => l.bill_linked)) {
      await tx.execute({ sql: 'DELETE FROM ap_payment_allocations WHERE bill_id = ? AND payment_id IN (SELECT id FROM ap_payments WHERE po_id = ?)', args: [r.bill_id, po.id] });
      await tx.execute({ sql: 'UPDATE ap_bills SET po_id = NULL WHERE id = ? AND po_id = ?', args: [r.bill_id, po.id] });
    }
    await tx.execute({ sql: 'UPDATE direct_receipt_po_links SET unlinked_by = ?, unlinked_at = CURRENT_TIMESTAMP, unlink_reason = ? WHERE receipt_id = ? AND unlinked_at IS NULL', args: [req.employee?.id || null, reason, r.id] });
    await tx.execute({ sql: 'UPDATE direct_receipts SET po_id = NULL, po_linked_by = NULL, po_linked_at = NULL WHERE id = ?', args: [r.id] });
    if (po && po.status !== 'cancelled') await refreshPoStatus(tx, po);
    await tx.commit();
    committed = true;
    res.json(await loadReceipt(r.id));
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    res.status(e.status || 400).json({ error: e.message });
  }
});

// GET /direct-receipts?q=&supplier_id=&branch_id=&status=&start=&end=
router.get('/', async (req, res) => {
  try {
    const { q, supplier_id, branch_id, status, start, end } = req.query;
    const where = [], args = [];
    if (supplier_id) { where.push('r.supplier_id = ?'); args.push(supplier_id); }
    if (branch_id) { where.push('r.branch_id = ?'); args.push(branch_id); }
    if (status) { where.push('r.status = ?'); args.push(status); }
    // received_at is UTC; the dates are store days.
    if (start) { where.push('date(r.received_at, ?) >= ?'); args.push(storeOffsetModifier(), start); }
    if (end) { where.push('date(r.received_at, ?) <= ?'); args.push(storeOffsetModifier(), end); }
    if (q) {
      const like = `%${String(q).trim()}%`;
      where.push(`(r.receipt_number LIKE ? OR r.vendor_invoice_number LIKE ? OR r.notes LIKE ? OR s.name LIKE ?
        OR EXISTS (SELECT 1 FROM direct_receipt_items i WHERE i.receipt_id = r.id AND (i.product_name LIKE ? OR i.sku LIKE ?)))`);
      args.push(like, like, like, like, like, like);
    }
    const limit = Math.min(parseInt(req.query.limit) || 200, 500);
    const { rows } = await db.execute({ sql: `${LIST_SELECT}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY r.id DESC LIMIT ${limit}`, args });
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/:id', async (req, res) => {
  try {
    const r = await loadReceipt(req.params.id);
    if (!r) return res.status(404).json({ error: 'Not found' });
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /direct-receipts — { supplier_id, branch_id, vendor_invoice_number,
// notes, items: [{ product_id, uom_id, quantity, unit_cost, tax_option }],
// allow_duplicate_invoice? }. Receives straight away.
router.post('/', async (req, res) => {
  try {
    const { supplier_id, branch_id, notes } = req.body;
    const vendorInvoice = String(req.body.vendor_invoice_number || '').trim() || null;
    if (!supplier_id) return res.status(400).json({ error: 'Choose the supplier the goods came from' });
    const { rows: [supplier] } = await db.execute({ sql: 'SELECT id, name, is_local, payment_terms, sync_ap, voucher_default FROM suppliers WHERE id = ?', args: [supplier_id] });
    if (!supplier) return res.status(400).json({ error: 'Supplier not found' });
    const { rows: [{ n: branchCount }] } = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM branches', args: [] });
    if (Number(branchCount) && !branch_id) return res.status(400).json({ error: 'Choose the branch the goods are going into' });
    if (branch_id) {
      const { rows: [b] } = await db.execute({ sql: 'SELECT id FROM branches WHERE id = ?', args: [branch_id] });
      if (!b) return res.status(400).json({ error: 'Branch not found' });
    }
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ error: 'Add at least one item' });

    // The same supplier invoice entered twice would double the stock and the bill.
    if (vendorInvoice && !req.body.allow_duplicate_invoice) {
      const { rows: [dup] } = await db.execute({ sql: `SELECT receipt_number AS ref FROM direct_receipts WHERE supplier_id = ? AND LOWER(vendor_invoice_number) = LOWER(?) AND status = 'received'
          UNION ALL SELECT bill_number FROM ap_bills WHERE supplier_id = ? AND LOWER(vendor_invoice_number) = LOWER(?) AND status != 'void' LIMIT 1`,
        args: [supplier.id, vendorInvoice, supplier.id, vendorInvoice] });
      if (dup) return res.status(409).json({ error: `${supplier.name} invoice ${vendorInvoice} is already on ${dup.ref}. Receiving it again would double the stock and the bill.`, duplicate_of: dup.ref });
    }

    const taxRate = await localTaxRate();
    const lines = [];
    for (const it of items) {
      const { rows: [p] } = await db.execute({ sql: `SELECT p.*, (SELECT COUNT(*) FROM product_variations v WHERE v.product_id = p.id AND v.active = 1) AS has_variations
          FROM products p WHERE p.id = ?`, args: [it.product_id] });
      if (!p) return res.status(400).json({ error: 'An item on the receipt was not found — pick it again' });
      if (p.is_service || p.is_rental) return res.status(400).json({ error: `${p.name} isn't a stocked item, so it can't be received` });
      if (Number(p.has_variations) > 0) return res.status(400).json({ error: `${p.name} has variations — receive it on a purchase order` });
      let unit;
      try { unit = await resolvePurchaseUnit(db, p, it.uom_id ?? null); } catch (e) { return res.status(400).json({ error: e.message }); }
      const qty = parseQty(it.quantity, unit.allow_decimal);
      if (!(qty > 0)) return res.status(400).json({ error: `Enter a quantity for ${p.name}${unit.allow_decimal ? '' : ' (whole units)'}` });
      const cost = Number(it.unit_cost);
      if (!(cost >= 0) || it.unit_cost === '' || it.unit_cost == null) return res.status(400).json({ error: `Enter the unit cost for ${p.name}` });
      let priced;
      try {
        priced = priceLine({ name: p.name, quantity: qty, unit_cost: cost, tax_option: it.tax_option || defaultTaxOption(supplier) }, taxRate);
      } catch (e) { return res.status(400).json({ error: e.message }); }
      lines.push({ p, unit, qty, priced, singles: stockUnits(qty, unit.units_per) });
    }
    const totals = poTotals(lines.map(l => l.priced));
    // Consignment items come in through Consignment, unless a manager lets this
    // delivery in as our own stock (receive_as_owned).
    const consCheck = await checkConsignmentReceive(db, supplier.id, lines.map(l => l.p.id), req.body.receive_as_owned,
      { suffix: ' — or, if it was bought outright, a manager can receive it as our own stock' });
    if (consCheck.body) return res.status(consCheck.status).json(consCheck.body);

    const tx = await db.transaction('write');
    let committed = false, receiptId;
    try {
      const receipt_number = await nextNumber(tx, 'direct_receipts', 'receipt_number', 'DRC-', 6);
      const r = await tx.execute({ sql: `INSERT INTO direct_receipts (receipt_number, supplier_id, branch_id, vendor_invoice_number, notes, subtotal, tax_amount, total, received_by)
          VALUES (?,?,?,?,?,?,?,?,?)`,
        args: [receipt_number, supplier.id, branch_id || null, vendorInvoice, String(notes || '').trim() || null, totals.subtotal, totals.tax_amount, totals.total, req.employee?.id || null] });
      receiptId = Number(r.lastInsertRowid);
      for (const { p, unit, qty, priced, singles } of lines) {
        const { rows: [cur] } = await tx.execute({ sql: 'SELECT cost FROM products WHERE id = ?', args: [p.id] });
        const prevCost = cur ? cur.cost : null;
        // Costed like a PO receipt: what was paid per stock unit, before tax.
        const netUnit = qty ? priced.total / qty : 0;
        const newCost = netUnit > 0 ? parseFloat((netUnit / (Number(unit.units_per) || 1)).toFixed(4)) : null;
        await tx.execute({ sql: 'UPDATE products SET stock_qty = stock_qty + ? WHERE id = ?', args: [singles, p.id] });
        if (newCost != null) await tx.execute({ sql: 'UPDATE products SET cost = ? WHERE id = ?', args: [newCost, p.id] });
        if (branch_id) {
          await tx.execute({ sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock, updated_at) VALUES (?, ?, ?, (SELECT min_stock FROM products WHERE id = ?), CURRENT_TIMESTAMP)
              ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = stock_qty + ?, updated_at = CURRENT_TIMESTAMP`,
            args: [p.id, branch_id, singles, p.id, singles] });
          await syncBinQty(tx, p.id, branch_id, singles);
          // A dated owned receipt for oldest-first selling (lib/stockLots.js), once tracking has started.
          await addOwnedLot(tx, { product_id: p.id, branch_id, source_type: 'direct_receipt', source_id: receiptId, source_number: receipt_number, qty: singles, unit_cost: newCost, employee_id: req.employee?.id || null });
        }
        await tx.execute({ sql: `INSERT INTO direct_receipt_items (receipt_id, product_id, product_name, sku, uom_id, purchase_unit, units_per, quantity, stock_units, unit_cost, tax_option, tax_rate, tax_amount, total, prev_cost, new_cost)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [receiptId, p.id, lineName(p.name, unit), p.sku || null, unit.uom_id, unit.purchase_unit, Number(unit.units_per) || 1, qty, singles, priced.unit_cost, priced.tax_option, priced.tax_rate, priced.tax_amount, priced.total, prevCost, newCost] });
        await tx.execute({ sql: 'INSERT INTO stock_movements (product_id, branch_id, quantity_change, type, reference, reason) VALUES (?,?,?,?,?,?)',
          args: [p.id, branch_id || null, singles, 'received', receipt_number, `Received from ${supplier.name} without a PO${vendorInvoice ? ` (invoice ${vendorInvoice})` : ''}`] });
      }
      if (totals.total > 0 && autoBills(supplier)) {
        const billDate = today();
        const billId = await createBill(tx, {
          supplier_id: supplier.id, vendor_invoice_number: vendorInvoice, branch_id: branch_id || null,
          bill_date: billDate, due_date: dueDateFor(supplier.payment_terms, billDate),
          amount: totals.total, tax_amount: totals.tax_amount,
          description: `Goods received without a PO on ${receipt_number}`,
          source: 'direct_receipt', created_by: req.employee?.id,
        });
        await tx.execute({ sql: 'UPDATE direct_receipts SET bill_id = ? WHERE id = ?', args: [billId, receiptId] });
      }
      await logOwnedReceipt(tx, { kind: 'direct_receipt', receiptId, poId: null, supplierId: supplier.id, items: consCheck.items, override: consCheck.override, employeeId: req.employee?.id });
      await tx.commit();
      committed = true;
    } catch (e) {
      if (!committed) await tx.rollback();
      return res.status(400).json({ error: e.message });
    }
    res.status(201).json(await loadReceipt(receiptId));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /direct-receipts/:id/reverse — { reason }. Takes the stock back off,
// puts the cost back if nothing has changed it since, and voids the A/P bill
// (refused while the bill has payments, or when the stock has since gone).
router.post('/:id/reverse', async (req, res) => {
  try {
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Enter the reason for reversing this receipt' });
    const tx = await db.transaction('write');
    let committed = false;
    try {
      const { rows: [r] } = await tx.execute({ sql: 'SELECT * FROM direct_receipts WHERE id = ?', args: [req.params.id] });
      if (!r) throw Object.assign(new Error('Not found'), { status: 404 });
      if (r.status !== 'received') throw new Error(`${r.receipt_number} has already been reversed`);
      if (r.po_id) throw new Error(`${r.receipt_number} is linked to a purchase order — unlink it first`);
      const { rows: items } = await tx.execute({ sql: 'SELECT * FROM direct_receipt_items WHERE receipt_id = ?', args: [r.id] });

      const need = {};
      for (const i of items) need[i.product_id] = (need[i.product_id] || 0) + Number(i.stock_units);
      const short = [];
      for (const [productId, units] of Object.entries(need)) {
        const { rows: [s] } = r.branch_id
          ? await tx.execute({ sql: 'SELECT p.name, COALESCE(bi.stock_qty, 0) AS on_hand FROM products p LEFT JOIN branch_inventory bi ON bi.product_id = p.id AND bi.branch_id = ? WHERE p.id = ?', args: [r.branch_id, productId] })
          : await tx.execute({ sql: 'SELECT name, stock_qty AS on_hand FROM products WHERE id = ?', args: [productId] });
        if (s && Number(s.on_hand) < units) short.push(`${s.name} (on hand ${Number(s.on_hand)}, reversing ${units})`);
      }
      if (short.length) throw new Error(`Not enough stock on hand to reverse — it may have been sold or moved: ${short.join('; ')}`);

      if (r.bill_id) {
        const { rows: [bill] } = await tx.execute({ sql: `SELECT b.id, b.bill_number, b.status, ${PAID_SQL} AS paid FROM ap_bills b WHERE b.id = ?`, args: [r.bill_id] });
        if (bill && bill.status !== 'void') {
          if (round2(bill.paid) > 0) throw new Error(`A/P bill ${bill.bill_number} for this receipt has payments applied — void or reallocate those payments in Accounts Payable first`);
          await tx.execute({ sql: "UPDATE ap_bills SET status = 'void', void_reason = ?, voided_by = ?, voided_at = CURRENT_TIMESTAMP WHERE id = ?", args: [`Receipt ${r.receipt_number} reversed: ${reason}`, req.employee?.id || null, bill.id] });
        }
      }
      for (const i of items) {
        const units = Number(i.stock_units);
        await tx.execute({ sql: 'UPDATE products SET stock_qty = stock_qty - ? WHERE id = ?', args: [units, i.product_id] });
        if (i.prev_cost != null && i.new_cost != null) {
          await tx.execute({ sql: 'UPDATE products SET cost = ? WHERE id = ? AND ABS(cost - ?) < 0.00005', args: [i.prev_cost, i.product_id, i.new_cost] });
        }
        if (r.branch_id) {
          await tx.execute({ sql: 'UPDATE branch_inventory SET stock_qty = stock_qty - ?, updated_at = CURRENT_TIMESTAMP WHERE product_id = ? AND branch_id = ?', args: [units, i.product_id, r.branch_id] });
          await syncBinQty(tx, i.product_id, r.branch_id, -units);
          await syncToBranch(tx, { product_id: i.product_id, branch_id: r.branch_id, kind: 'receipt_reversed', reference: r.receipt_number }); // stock receipts (lib/stockLots.js)
        }
        await tx.execute({ sql: 'INSERT INTO stock_movements (product_id, branch_id, quantity_change, type, reference, reason) VALUES (?,?,?,?,?,?)',
          args: [i.product_id, r.branch_id || null, -units, 'receipt_reversed', r.receipt_number, `Receipt reversed: ${reason}`] });
      }
      await tx.execute({ sql: "UPDATE direct_receipts SET status = 'reversed', reversed_by = ?, reversed_at = CURRENT_TIMESTAMP, reverse_reason = ? WHERE id = ?", args: [req.employee?.id || null, reason, r.id] });
      await tx.commit();
      committed = true;
    } catch (e) {
      if (!committed) await tx.rollback();
      return res.status(e.status || 400).json({ error: e.message });
    }
    res.json(await loadReceipt(req.params.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
