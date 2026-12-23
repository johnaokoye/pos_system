const express = require('express');
const { arrive: arriveForSale, shortfalls: saleShortfalls } = require('../lib/saleTransfers');
const router = express.Router();
const { db } = require('../database');
const { createTransfer, deductTransferStock, addTransferStock } = require('../lib/transfers');
const { receiveTransferLots, returnTransferLots, releaseTransferReservations, reserveForTransfer } = require('../lib/stockLots');
const { requirePermission, requireAnyPermission, requireAuth, requireTransfersManage, can } = require('../lib/permissions');
const { nextNumber } = require('../lib/nextNumber');

router.use(requireAuth);

// GET all transfers
router.get('/', requireTransfersManage, async (req, res) => {
  try {
    const { status, from_branch_id, to_branch_id } = req.query;
    const limit = Math.min(parseInt(req.query.limit) || 100, 1000);
    let sql = `SELECT t.*, fb.name as from_branch_name, tb.name as to_branch_name, e.first_name || ' ' || e.last_name as employee_name,
      COALESCE(dr.first_name || ' ' || dr.last_name, t.driver_name) as driver_display_name, (SELECT first_name || ' ' || last_name FROM employees WHERE id = t.dropped_off_by) as dropped_off_by_name,
      (SELECT GROUP_CONCAT(product_name || ' x' || quantity_requested, ', ') FROM branch_transfer_items WHERE transfer_id = t.id) as item_summary,
      st.transaction_number AS sale_number, st.status AS sale_status, sc.first_name || ' ' || sc.last_name AS sale_customer_name
      FROM branch_transfers t LEFT JOIN branches fb ON t.from_branch_id = fb.id LEFT JOIN branches tb ON t.to_branch_id = tb.id LEFT JOIN employees e ON t.employee_id = e.id
      LEFT JOIN employees dr ON dr.id = t.driver_id LEFT JOIN transactions st ON st.id = t.transaction_id LEFT JOIN customers sc ON sc.id = st.customer_id WHERE 1=1`;
    const params = [];
    if (status) { sql += ' AND t.status = ?'; params.push(status); }
    // open=1: every transfer not yet received or cancelled, however old — the
    // Transfers screen lists them on top of the latest 100 so a sent transfer
    // nobody received doesn't drop out of sight.
    if (req.query.open === '1') sql += " AND t.status IN ('requested', 'pending', 'in_transit')";
    // q: transfer # or the sale it's for, over every transfer (the screen's search).
    if (req.query.q) { const like = `%${String(req.query.q).trim()}%`; sql += ' AND (t.transfer_number LIKE ? OR st.transaction_number LIKE ?)'; params.push(like, like); }
    if (from_branch_id) { sql += ' AND t.from_branch_id = ?'; params.push(from_branch_id); }
    if (to_branch_id) { sql += ' AND t.to_branch_id = ?'; params.push(to_branch_id); }
    sql += ' ORDER BY t.created_at DESC LIMIT ?';
    params.push(limit);
    const { rows } = await db.execute({ sql, args: params });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET inbox — transfer requests waiting to be sent from one of the
// caller's branches (employee_branches + default branch; every branch if
// they have none), newest first, leaving out the caller's own. Polled by the app to notify the inventory
// team (App._pollTransferInbox). Registered before GET /:id.
router.get('/inbox', requirePermission('transfers_approve'), async (req, res) => {
  try {
    const empId = req.employee?.id;
    const { rows: mine } = empId ? await db.execute({ sql: `SELECT branch_id FROM employee_branches WHERE employee_id = ?
      UNION SELECT default_branch_id FROM employees WHERE id = ? AND default_branch_id IS NOT NULL`, args: [empId, empId] }) : { rows: [] };
    const branchIds = mine.map(r => r.branch_id).filter(Boolean);
    const scope = branchIds.length ? ` AND t.from_branch_id IN (${branchIds.map(() => '?').join(',')})` : '';
    const { rows } = await db.execute({ sql: `SELECT t.id, t.transfer_number, t.created_at, t.notes, t.from_branch_id, t.to_branch_id,
        fb.name AS from_branch_name, tb.name AS to_branch_name, e.first_name || ' ' || e.last_name AS employee_name,
        (SELECT COUNT(*) FROM branch_transfer_items WHERE transfer_id = t.id) AS item_count,
        (SELECT COALESCE(SUM(quantity_requested), 0) FROM branch_transfer_items WHERE transfer_id = t.id) AS unit_count, t.transaction_id, st.transaction_number AS sale_number, st.status AS sale_status, sc.first_name || ' ' || sc.last_name AS sale_customer_name
      FROM branch_transfers t LEFT JOIN branches fb ON fb.id = t.from_branch_id LEFT JOIN branches tb ON tb.id = t.to_branch_id
      LEFT JOIN employees e ON e.id = t.employee_id LEFT JOIN transactions st ON st.id = t.transaction_id LEFT JOIN customers sc ON sc.id = st.customer_id
      WHERE t.status = 'requested'${scope} AND COALESCE(t.employee_id, 0) != ? ORDER BY t.id DESC LIMIT 50`, args: [...branchIds, empId || 0] });
    res.json({ count: rows.length, requests: rows });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET not-received — transfers sent (pending / in transit) at least
// `transfer_not_received_days` (setting, default 2) days ago and still not
// received: the receiving branch's people (transfers_receive) see those
// coming to their branches, the inventory team (transfers_approve) those sent
// from theirs; no branches = every branch. Home's "Transfers not received"
// card, the Branch Transfers banner and a once-a-day notice. A transfer whose
// goods actually arrived is received as usual; one that never left is
// cancelled by the sending branch. Registered before GET /:id.
router.get('/not-received', requireAnyPermission('transfers_receive', 'transfers_approve'), async (req, res) => {
  try {
    const { rows: [setting] } = await db.execute("SELECT value FROM settings WHERE key = 'transfer_not_received_days'");
    const setDays = parseFloat(setting?.value);
    const days = setDays > 0 ? setDays : 2;
    const empId = req.employee?.id;
    const perms = req.employee?.permissions || {};
    const { rows: mine } = empId ? await db.execute({ sql: `SELECT branch_id FROM employee_branches WHERE employee_id = ?
      UNION SELECT default_branch_id FROM employees WHERE id = ? AND default_branch_id IS NOT NULL`, args: [empId, empId] }) : { rows: [] };
    const branchIds = mine.map(r => r.branch_id).filter(Boolean);
    const sides = [];
    const args = [days];
    const inList = branchIds.map(() => '?').join(',');
    if (!branchIds.length || !req.employee) sides.push('1=1');
    else {
      if (can(perms, 'transfers_receive')) { sides.push(`t.to_branch_id IN (${inList})`); args.push(...branchIds); }
      if (can(perms, 'transfers_approve')) { sides.push(`t.from_branch_id IN (${inList})`); args.push(...branchIds); }
    }
    if (!sides.length) return res.json({ days, count: 0, transfers: [] });
    const { rows } = await db.execute({ sql: `SELECT t.id, t.transfer_number, t.status, t.from_branch_id, t.to_branch_id, t.sent_at, t.dispatched_at, t.dropped_off_at,
        fb.name AS from_branch_name, tb.name AS to_branch_name,
        ROUND(julianday('now') - julianday(COALESCE(t.sent_at, t.created_at)), 1) AS days_since_sent,
        (SELECT GROUP_CONCAT(product_name || ' x' || quantity_requested, ', ') FROM branch_transfer_items WHERE transfer_id = t.id) AS item_summary,
        t.transaction_id, st.transaction_number AS sale_number, st.status AS sale_status, sc.first_name || ' ' || sc.last_name AS sale_customer_name
      FROM branch_transfers t LEFT JOIN branches fb ON fb.id = t.from_branch_id LEFT JOIN branches tb ON tb.id = t.to_branch_id
      LEFT JOIN transactions st ON st.id = t.transaction_id LEFT JOIN customers sc ON sc.id = st.customer_id
      WHERE t.status IN ('pending', 'in_transit') AND julianday('now') - julianday(COALESCE(t.sent_at, t.created_at)) >= ?
        AND (${sides.join(' OR ')})
      ORDER BY COALESCE(t.sent_at, t.created_at)`, args });
    res.json({ days, count: rows.length, transfers: rows });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Active employees for the "Picked up by" / "Delivered by" pickers — names
// only (the employee list itself needs the Employees module). Drivers first.
// Registered before GET /:id.
router.get('/people', requireAnyPermission('transfers_pickup', 'transfers_dropoff', 'transfers_receive'), async (req, res) => {
  try {
    const { rows } = await db.execute({ sql: `SELECT id, first_name || ' ' || last_name AS name, is_driver FROM employees
      WHERE active = 1 AND portal_supplier_id IS NULL ORDER BY is_driver DESC, first_name, last_name`, args: [] });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// The driver's list (Branch Transfer Dispatch): transfers waiting to be
// picked up or dropped off, with just what's needed to do that — branches,
// items and quantities, who has it. Nothing about the sale or customer
// behind it. Registered before GET /:id.
router.get('/driver-queue', requireAnyPermission('transfers_pickup', 'transfers_dropoff'), async (req, res) => {
  try {
    const { rows } = await db.execute({ sql: `SELECT t.id, t.transfer_number, t.status, t.from_branch_id, t.to_branch_id, t.driver_id, t.dispatched_at, t.created_at,
        fb.name as from_branch_name, tb.name as to_branch_name, COALESCE(dr.first_name || ' ' || dr.last_name, t.driver_name) as driver_display_name, t.driver_name,
        (SELECT GROUP_CONCAT(product_name || ' x' || quantity_requested, ', ') FROM branch_transfer_items WHERE transfer_id = t.id) as item_summary,
        (SELECT json_group_array(json_object('id', ti.id, 'product_name', ti.product_name, 'quantity_requested', ti.quantity_requested, 'quantity_received', COALESCE(ti.quantity_received, 0)))
           FROM branch_transfer_items ti WHERE ti.transfer_id = t.id) as items_json
      FROM branch_transfers t LEFT JOIN branches fb ON t.from_branch_id = fb.id LEFT JOIN branches tb ON t.to_branch_id = tb.id LEFT JOIN employees dr ON dr.id = t.driver_id
      WHERE t.status IN ('pending', 'in_transit') AND t.dropped_off_at IS NULL ORDER BY t.created_at LIMIT 200`, args: [] });
    for (const r of rows) { r.items = JSON.parse(r.items_json || '[]'); delete r.items_json; }
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Who carried the stock: an active employee (id) or an outside courier
// (typed name). Returns { id, name } or { error }.
async function resolveCarrier(executor, id, name, label) {
  const typed = String(name || '').trim();
  if (id) {
    const { rows: [emp] } = await executor.execute({ sql: 'SELECT id FROM employees WHERE id = ? AND active = 1', args: [id] });
    if (!emp) return { error: `Choose who ${label} from the list` };
    return { id: emp.id, name: null };
  }
  if (typed) return { id: null, name: typed.slice(0, 120) };
  return { error: `Enter who ${label}` };
}

// GET single transfer with items
router.get('/:id', requireTransfersManage, async (req, res) => {
  try {
    const { rows: [transfer] } = await db.execute({ sql: `SELECT t.*, fb.name as from_branch_name, tb.name as to_branch_name, e.first_name || ' ' || e.last_name as employee_name,
      se.first_name || ' ' || se.last_name as sent_by_name,
      COALESCE(dr.first_name || ' ' || dr.last_name, t.driver_name) as driver_display_name,
      dp.first_name || ' ' || dp.last_name as dispatched_by_name, (SELECT first_name || ' ' || last_name FROM employees WHERE id = t.dropped_off_by) as dropped_off_by_name,
      (SELECT first_name || ' ' || last_name FROM employees WHERE id = t.cancelled_by) as cancelled_by_name, st.transaction_number AS sale_number, st.status AS sale_status, sc.first_name || ' ' || sc.last_name AS sale_customer_name
      FROM branch_transfers t LEFT JOIN branches fb ON t.from_branch_id = fb.id LEFT JOIN branches tb ON t.to_branch_id = tb.id LEFT JOIN employees e ON t.employee_id = e.id LEFT JOIN employees se ON t.sent_by = se.id
      LEFT JOIN employees dr ON dr.id = t.driver_id LEFT JOIN employees dp ON dp.id = t.dispatched_by LEFT JOIN transactions st ON st.id = t.transaction_id LEFT JOIN customers sc ON sc.id = st.customer_id WHERE t.id = ?`, args: [req.params.id] });
    if (!transfer) return res.status(404).json({ error: 'Not found' });
    // Each delivery received: who brought it, who received it, what was in it.
    const { rows: receipts } = await db.execute({ sql: `SELECT r.*, rb.first_name || ' ' || rb.last_name AS received_by_name,
        COALESCE(dl.first_name || ' ' || dl.last_name, r.delivered_by_name) AS delivered_by_display,
        (SELECT json_group_array(json_object('product_name', ti.product_name, 'quantity', ri.quantity)) FROM branch_transfer_receipt_items ri
           JOIN branch_transfer_items ti ON ti.id = ri.transfer_item_id WHERE ri.receipt_id = r.id) AS lines
      FROM branch_transfer_receipts r LEFT JOIN employees rb ON rb.id = r.received_by LEFT JOIN employees dl ON dl.id = r.delivered_by_id
      WHERE r.transfer_id = ? ORDER BY r.received_at, r.id`, args: [req.params.id] });
    for (const r of receipts) r.lines = JSON.parse(r.lines || '[]');
    transfer.receipts = receipts;
    // Each time it was reopened after being cancelled (PATCH /:id/reopen).
    const { rows: reopenings } = await db.execute({ sql: `SELECT r.id, r.reopened_at, r.reason, r.cancelled_at, r.cancelled_from_status,
        rb.first_name || ' ' || rb.last_name AS reopened_by_name, cb.first_name || ' ' || cb.last_name AS cancelled_by_name
      FROM branch_transfer_reopenings r LEFT JOIN employees rb ON rb.id = r.reopened_by LEFT JOIN employees cb ON cb.id = r.cancelled_by
      WHERE r.transfer_id = ? ORDER BY r.reopened_at, r.id`, args: [req.params.id] });
    transfer.reopenings = reopenings;
    // Each line also carries what the sending branch holds (source_stock)
    // and where it's shelved there (bins, primary first) — for Review & Send
    // and the printed pick list.
    const { rows: items } = await db.execute({ sql: `SELECT ti.*, bi.stock_qty AS source_stock,
        (SELECT json_group_array(json_object('bin_code', x.bin_code, 'zone_name', x.zone_name, 'quantity', x.quantity, 'is_primary', x.is_primary)) FROM (
          SELECT sb.bin_code, z.name AS zone_name, a.quantity, a.is_primary FROM product_bin_assignments a
          JOIN storage_bins sb ON sb.id = a.bin_id LEFT JOIN warehouse_zones z ON z.id = sb.zone_id
          WHERE a.product_id = ti.product_id AND a.branch_id = ? ORDER BY a.is_primary DESC, sb.bin_code) x) AS bins
      FROM branch_transfer_items ti
      LEFT JOIN branch_inventory bi ON bi.product_id = ti.product_id AND bi.branch_id = ?
      WHERE ti.transfer_id = ? ORDER BY ti.id`, args: [transfer.from_branch_id, transfer.from_branch_id, req.params.id] });
    for (const i of items) i.bins = JSON.parse(i.bins || '[]');
    transfer.items = items;
    res.json(transfer);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST create a transfer request — a branch asks another branch for stock.
// Nothing moves yet: the inventory team sets the quantities actually sent
// and sends it (PATCH /:id/send), then the branch receives it as usual.
// (Transfers auto-created by quotations / work orders skip the request step
// — lib/transfers.js createTransfer without `request`.)
router.post('/', requirePermission('transfers_create'), async (req, res) => {
  try {
    const { from_branch_id, to_branch_id, employee_id, items, notes } = req.body;
    if (!from_branch_id || !to_branch_id) return res.status(400).json({ error: 'Both from and to branches are required' });
    if (parseInt(from_branch_id) === parseInt(to_branch_id)) return res.status(400).json({ error: 'From and to branches must be different' });
    if (!items || !items.length) return res.status(400).json({ error: 'No items in transfer' });

    const transfer_number = await nextNumber(db, 'branch_transfers', 'transfer_number', 'TRF-', 6);

    const tx = await db.transaction('write');
    let transferId;
    try {
      transferId = await createTransfer(tx, { transfer_number, from_branch_id, to_branch_id, employee_id: employee_id || req.employee?.id, items, notes, quote_id: null, request: true });
      await tx.commit();
    } catch(e) {
      await tx.rollback();
      return res.status(400).json({ error: e.message });
    }

    const { rows: [transfer] } = await db.execute({ sql: `SELECT t.*, fb.name as from_branch_name, tb.name as to_branch_name FROM branch_transfers t LEFT JOIN branches fb ON t.from_branch_id = fb.id LEFT JOIN branches tb ON t.to_branch_id = tb.id WHERE t.id = ?`, args: [transferId] });
    const { rows: transferItems } = await db.execute({ sql: 'SELECT * FROM branch_transfer_items WHERE transfer_id = ?', args: [transferId] });
    transfer.items = transferItems;
    res.status(201).json(transfer);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST quick — moves stock between two branches in one step, for branches
// that share a building (e.g. a store beside the warehouse): no request,
// pickup or receiving. Stock leaves the source (same availability checks as
// sending) and lands at the destination at once; the transfer is recorded
// as received, flagged is_quick.
router.post('/quick', requirePermission('transfers_quick'), async (req, res) => {
  try {
    const { from_branch_id, to_branch_id, items, notes } = req.body;
    if (!from_branch_id || !to_branch_id) return res.status(400).json({ error: 'Both from and to branches are required' });
    if (parseInt(from_branch_id) === parseInt(to_branch_id)) return res.status(400).json({ error: 'From and to branches must be different' });
    if (!items || !items.length) return res.status(400).json({ error: 'No items in transfer' });
    const employeeId = req.employee?.id || null;

    const transfer_number = await nextNumber(db, 'branch_transfers', 'transfer_number', 'TRF-', 6);
    const tx = await db.transaction('write');
    let transferId;
    try {
      transferId = await createTransfer(tx, { transfer_number, from_branch_id, to_branch_id, employee_id: employeeId, items, notes, quote_id: null });
      const { rows: lines } = await tx.execute({ sql: 'SELECT * FROM branch_transfer_items WHERE transfer_id = ?', args: [transferId] });
      for (const line of lines) {
        await addTransferStock(tx, to_branch_id, line.product_id, line.quantity_requested);
        await receiveTransferLots(tx, { transfer_id: transferId, transfer_number, product_id: line.product_id, branch_id: to_branch_id, qty: line.quantity_requested, employee_id: employeeId });
        await tx.execute({ sql: 'UPDATE branch_transfer_items SET quantity_received = quantity_requested WHERE id = ?', args: [line.id] });
      }
      // Co-located branches: the person doing it carries and receives it.
      const now = new Date().toISOString();
      await tx.execute({ sql: "UPDATE branch_transfers SET status = 'received', received_at = ?, is_quick = 1, driver_id = ?, dispatched_by = ?, dispatched_at = ? WHERE id = ?", args: [now, employeeId, employeeId, now, transferId] });
      const receipt = await tx.execute({ sql: "INSERT INTO branch_transfer_receipts (transfer_id, received_by, received_at, delivered_by_id, notes) VALUES (?,?,?,?,'Quick transfer')", args: [transferId, employeeId, now, employeeId] });
      for (const line of lines) {
        await tx.execute({ sql: 'INSERT INTO branch_transfer_receipt_items (receipt_id, transfer_item_id, quantity) VALUES (?,?,?)', args: [Number(receipt.lastInsertRowid), line.id, line.quantity_requested] });
      }
      await tx.commit();
    } catch(e) {
      await tx.rollback();
      return res.status(400).json({ error: e.message });
    }

    const { rows: [transfer] } = await db.execute({ sql: `SELECT t.*, fb.name as from_branch_name, tb.name as to_branch_name FROM branch_transfers t LEFT JOIN branches fb ON t.from_branch_id = fb.id LEFT JOIN branches tb ON t.to_branch_id = tb.id WHERE t.id = ?`, args: [transferId] });
    transfer.items = (await db.execute({ sql: 'SELECT * FROM branch_transfer_items WHERE transfer_id = ?', args: [transferId] })).rows;
    res.status(201).json(transfer);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PATCH send — the inventory team sends a requested transfer with the
// quantities they're actually sending (items: [{ item_id, quantity }]; a
// line left out keeps its asked quantity, 0 drops it). Stock leaves the
// source branch now; the transfer is then 'pending' (ready for pickup /
// receiving). quantity_requested becomes the sent quantity — receive and
// cancel work from it — and quantity_asked keeps the original ask.
router.patch('/:id/send', requirePermission('transfers_approve'), async (req, res) => {
  try {
    const { rows: [transfer] } = await db.execute({ sql: 'SELECT * FROM branch_transfers WHERE id = ?', args: [req.params.id] });
    if (!transfer) return res.status(404).json({ error: 'Not found' });
    if (transfer.status !== 'requested') return res.status(400).json({ error: 'Only a transfer request can be sent' });
    const sentById = new Map((req.body.items || []).map(i => [Number(i.item_id), i.quantity]));

    const tx = await db.transaction('write');
    try {
      const { rows: lines } = await tx.execute({ sql: 'SELECT * FROM branch_transfer_items WHERE transfer_id = ?', args: [req.params.id] });
      const toSend = [];
      for (const line of lines) {
        const raw = sentById.has(line.id) ? sentById.get(line.id) : line.quantity_requested;
        const qty = Number(raw);
        if (!Number.isInteger(qty) || qty < 0) throw new Error(`Enter a whole quantity of 0 or more for ${line.product_name}`);
        await tx.execute({ sql: 'UPDATE branch_transfer_items SET quantity_requested = ?, quantity_asked = COALESCE(quantity_asked, ?) WHERE id = ?', args: [qty, line.quantity_requested, line.id] });
        if (qty > 0 && line.product_id) toSend.push({ product_id: line.product_id, quantity: qty });
      }
      if (!lines.some(l => Number(sentById.has(l.id) ? sentById.get(l.id) : l.quantity_requested) > 0)) throw new Error('Nothing to send — enter a quantity for at least one item, or cancel the request');
      await deductTransferStock(tx, transfer.from_branch_id, toSend, { transferId: transfer.id, transferNumber: transfer.transfer_number, employeeId: req.employee?.id || null });
      await tx.execute({ sql: "UPDATE branch_transfers SET status = 'pending', sent_by = ?, sent_at = ? WHERE id = ?", args: [req.employee?.id || null, new Date().toISOString(), req.params.id] });
      await tx.commit();
    } catch(e) {
      await tx.rollback();
      return res.status(400).json({ error: e.message });
    }

    const { rows: [updated] } = await db.execute({ sql: `SELECT t.*, fb.name as from_branch_name, tb.name as to_branch_name FROM branch_transfers t LEFT JOIN branches fb ON t.from_branch_id = fb.id LEFT JOIN branches tb ON t.to_branch_id = tb.id WHERE t.id = ?`, args: [req.params.id] });
    const { rows: updatedItems } = await db.execute({ sql: 'SELECT * FROM branch_transfer_items WHERE transfer_id = ?', args: [req.params.id] });
    updated.items = updatedItems;
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PATCH dispatch — mark as in_transit (a.k.a. "picked up" from the source branch)
router.patch('/:id/dispatch', requirePermission('transfers_pickup'), async (req, res) => {
  try {
    const { rows: [transfer] } = await db.execute({ sql: 'SELECT * FROM branch_transfers WHERE id = ?', args: [req.params.id] });
    if (!transfer) return res.status(404).json({ error: 'Not found' });
    if (transfer.status !== 'pending') return res.status(400).json({ error: 'Only pending transfers can be dispatched' });
    const driver = await resolveCarrier(db, req.body.driver_id, req.body.driver_name, 'is taking it');
    if (driver.error) return res.status(400).json({ error: driver.error });
    await db.execute({
      sql: "UPDATE branch_transfers SET status = 'in_transit', driver_id = ?, driver_name = ?, dispatched_by = ?, dispatched_at = ? WHERE id = ? AND status = 'pending'",
      args: [driver.id, driver.name, req.employee?.id || null, new Date().toISOString(), req.params.id],
    });
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM branch_transfers WHERE id = ?', args: [req.params.id] });
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PATCH dropoff — the driver marks it delivered at the receiving branch.
// Nothing is counted or put into stock here: someone at that branch does
// that with Receive (transfers_receive), which takes the driver as who
// delivered it.
router.patch('/:id/dropoff', requirePermission('transfers_dropoff'), async (req, res) => {
  try {
    const { rows: [t] } = await db.execute({ sql: 'SELECT * FROM branch_transfers WHERE id = ?', args: [req.params.id] });
    if (!t) return res.status(404).json({ error: 'Not found' });
    if (t.status === 'pending') return res.status(400).json({ error: 'Mark it picked up first' });
    if (t.status !== 'in_transit') return res.status(400).json({ error: `This transfer is ${t.status}` });
    if (t.dropped_off_at) return res.status(400).json({ error: 'Already marked dropped off' });
    await db.execute({ sql: 'UPDATE branch_transfers SET dropped_off_at = ?, dropped_off_by = ?, dropoff_note = ? WHERE id = ? AND dropped_off_at IS NULL',
      args: [new Date().toISOString(), req.employee?.id || null, String(req.body?.note || '').trim().slice(0, 300) || null, t.id] });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PATCH receive — the receiving branch counts the items in and they go into
// its branch_inventory.
router.patch('/:id/receive', requirePermission('transfers_receive'), async (req, res) => {
  try {
    const { items } = req.body;
    const { rows: [transfer] } = await db.execute({ sql: 'SELECT * FROM branch_transfers WHERE id = ?', args: [req.params.id] });
    if (!transfer) return res.status(404).json({ error: 'Not found' });
    if (transfer.status === 'cancelled') return res.status(400).json({ error: 'Cannot receive cancelled transfer' });
    if (transfer.status === 'requested') return res.status(400).json({ error: 'This transfer has not been sent yet' });
    if (transfer.status === 'received') return res.status(400).json({ error: 'Transfer already fully received' });
    // Who brought it is required; who received it is whoever is signed in.
    const deliverer = await resolveCarrier(db, req.body.delivered_by_id, req.body.delivered_by_name, 'delivered the items');
    if (deliverer.error) return res.status(400).json({ error: deliverer.error });

    const tx = await db.transaction('write');
    try {
      const receipt = await tx.execute({
        sql: 'INSERT INTO branch_transfer_receipts (transfer_id, received_by, received_at, delivered_by_id, delivered_by_name, notes) VALUES (?,?,?,?,?,?)',
        args: [transfer.id, req.employee?.id || null, new Date().toISOString(), deliverer.id, deliverer.name, String(req.body.notes || '').trim() || null],
      });
      const receiptId = Number(receipt.lastInsertRowid);
      let receivedAny = false;
      for (const { item_id, quantity_received } of (items || [])) {
        const qty = parseInt(quantity_received);
        if (!qty || qty <= 0) continue;
        const { rows: [item] } = await tx.execute({ sql: 'SELECT * FROM branch_transfer_items WHERE id = ?', args: [item_id] });
        if (!item) continue;
        const pending = item.quantity_requested - (item.quantity_received || 0);
        const actual = Math.min(qty, pending);
        if (actual <= 0) continue;

        await tx.execute({ sql: 'UPDATE branch_transfer_items SET quantity_received = quantity_received + ? WHERE id = ?', args: [actual, item_id] });
        await tx.execute({ sql: 'INSERT INTO branch_transfer_receipt_items (receipt_id, transfer_item_id, quantity) VALUES (?,?,?)', args: [receiptId, item.id, actual] });
        receivedAny = true;

        if (item.product_id) {
          await addTransferStock(tx, transfer.to_branch_id, item.product_id, actual);
          // Receipts here with the owner, supplier and agreement they left with.
          await receiveTransferLots(tx, { transfer_id: transfer.id, transfer_number: transfer.transfer_number, product_id: item.product_id, branch_id: transfer.to_branch_id, qty: actual, employee_id: req.employee?.id || null });
          // For a sale waiting on it: that much is the customer's, so it
          // comes straight back off this branch (lib/saleTransfers.js).
          await arriveForSale(tx, transfer, item.product_id, actual);
        }
      }

      if (!receivedAny) throw new Error('Enter a quantity received for at least one item');
      const { rows: transferItems } = await tx.execute({ sql: 'SELECT * FROM branch_transfer_items WHERE transfer_id = ?', args: [req.params.id] });
      const allReceived = transferItems.every(i => (i.quantity_received || 0) >= i.quantity_requested);
      const anyReceived = transferItems.some(i => (i.quantity_received || 0) > 0);
      const newStatus = allReceived ? 'received' : anyReceived ? 'in_transit' : transfer.status;
      await tx.execute({ sql: 'UPDATE branch_transfers SET status = ?, received_at = ? WHERE id = ?', args: [newStatus, allReceived ? new Date().toISOString() : transfer.received_at, req.params.id] });
      await tx.commit();
    } catch(e) {
      await tx.rollback();
      return res.status(400).json({ error: e.message });
    }

    const { rows: [updated] } = await db.execute({ sql: `SELECT t.*, fb.name as from_branch_name, tb.name as to_branch_name FROM branch_transfers t LEFT JOIN branches fb ON t.from_branch_id = fb.id LEFT JOIN branches tb ON t.to_branch_id = tb.id WHERE t.id = ?`, args: [req.params.id] });
    const { rows: updatedItems } = await db.execute({ sql: 'SELECT * FROM branch_transfer_items WHERE transfer_id = ?', args: [req.params.id] });
    updated.items = updatedItems;
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PATCH cancel — restore unreceived qty back to source branch
router.patch('/:id/cancel', requireTransfersManage, async (req, res) => {
  try {
    const { rows: [transfer] } = await db.execute({ sql: 'SELECT * FROM branch_transfers WHERE id = ?', args: [req.params.id] });
    if (!transfer) return res.status(404).json({ error: 'Not found' });
    if (transfer.status === 'received') return res.status(400).json({ error: 'Cannot cancel a fully received transfer' });
    if (transfer.status === 'cancelled') return res.status(400).json({ error: 'Transfer already cancelled' });

    // A request that was never sent took no stock — nothing to put back.
    if (transfer.status === 'requested') {
      await db.execute({ sql: "UPDATE branch_transfers SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancelled_from_status = ? WHERE id = ?",
        args: [new Date().toISOString(), req.employee?.id || null, transfer.status, req.params.id] });
      await releaseTransferReservations(db, transfer.id); // any stock it held (A5)
      const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM branch_transfers WHERE id = ?', args: [req.params.id] });
      return res.json(row);
    }

    const tx = await db.transaction('write');
    try {
      const { rows: items } = await tx.execute({ sql: 'SELECT * FROM branch_transfer_items WHERE transfer_id = ?', args: [req.params.id] });
      for (const item of items) {
        if (!item.product_id) continue;
        const unreceived = item.quantity_requested - (item.quantity_received || 0);
        if (unreceived <= 0) continue;
        await addTransferStock(tx, transfer.from_branch_id, item.product_id, unreceived);
        await returnTransferLots(tx, { transfer_id: transfer.id, transfer_number: transfer.transfer_number, product_id: item.product_id, branch_id: transfer.from_branch_id, qty: unreceived, employee_id: req.employee?.id || null });
      }
      await tx.execute({ sql: "UPDATE branch_transfers SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancelled_from_status = ? WHERE id = ?",
        args: [new Date().toISOString(), req.employee?.id || null, transfer.status, req.params.id] });
      await tx.commit();
    } catch(e) {
      await tx.rollback();
      return res.status(400).json({ error: e.message });
    }

    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM branch_transfers WHERE id = ?', args: [req.params.id] });
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PATCH reopen — a cancelled transfer goes back to being a request, under
// its own number: nothing moves now; the inventory team reviews and sends it
// again (Review & Send re-checks the sending branch's stock), then it's
// picked up and received as usual. Each line asks for what was first asked.
// Reason required; who cancelled it, what it had (sent / picked up by…) and
// who reopened it are logged in branch_transfer_reopenings. Refused once
// anything on it was received (raise a new request for the rest), when
// either branch is inactive, and — for a transfer raised by a sale — unless
// the sale is still completed and is still short of those items from that
// branch (the lines are capped at what's short; the stock is held for the
// customer again, A5).
router.patch('/:id/reopen', requireAnyPermission('transfers_create', 'transfers_approve'), async (req, res) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Enter why this transfer is being reopened' });
    const { rows: [transfer] } = await db.execute({ sql: 'SELECT * FROM branch_transfers WHERE id = ?', args: [req.params.id] });
    if (!transfer) return res.status(404).json({ error: 'Not found' });
    if (transfer.status !== 'cancelled') return res.status(400).json({ error: 'Only a cancelled transfer can be reopened' });
    const { rows: items } = await db.execute({ sql: 'SELECT * FROM branch_transfer_items WHERE transfer_id = ? ORDER BY id', args: [transfer.id] });
    if (items.some(i => Number(i.quantity_received) > 0)) {
      return res.status(400).json({ error: 'Part of this transfer was received before it was cancelled — raise a new transfer request for the rest' });
    }
    const { rows: branches } = await db.execute({ sql: 'SELECT id, name, active FROM branches WHERE id IN (?, ?)', args: [transfer.from_branch_id, transfer.to_branch_id] });
    for (const id of [transfer.from_branch_id, transfer.to_branch_id]) {
      const b = branches.find(x => x.id === id);
      if (!b || !b.active) return res.status(400).json({ error: `${b?.name || 'One of the branches'} isn't an active branch any more` });
    }

    // What each line asks for again: the original ask (quantity_asked, set
    // when it was sent), else what it asked for.
    const ask = new Map(items.map(i => [i.id, Number(i.quantity_asked ?? i.quantity_requested) || 0]));
    if (transfer.transaction_id) {
      const { rows: [sale] } = await db.execute({ sql: 'SELECT status, transaction_number FROM transactions WHERE id = ?', args: [transfer.transaction_id] });
      if (!sale || sale.status !== 'completed') return res.status(400).json({ error: `Sale ${sale?.transaction_number || ''} is no longer a completed sale — nothing is owed to the customer` });
      // Short from the sale's other transfers (this one, cancelled, counts nothing).
      const { rows: lines } = await db.execute({ sql: `SELECT id, product_id, transfer_from_branch_id, transfer_qty, transfer_received_qty FROM transaction_items
          WHERE transaction_id = ? AND product_id IS NOT NULL AND COALESCE(transfer_qty, 0) > 0 ORDER BY id`, args: [transfer.transaction_id] });
      const { rows: others } = await db.execute({ sql: `SELECT bt.from_branch_id, bt.status,
          (SELECT json_group_array(json_object('product_id', i.product_id, 'asked', i.quantity_asked, 'sent', i.quantity_requested, 'received', i.quantity_received))
             FROM branch_transfer_items i WHERE i.transfer_id = bt.id) AS items
        FROM branch_transfers bt WHERE bt.transaction_id = ? AND bt.id != ?`, args: [transfer.transaction_id, transfer.id] });
      const short = saleShortfalls(lines, others.map(o => ({ ...o, items: JSON.parse(o.items || '[]') })));
      const owed = new Map(); // product -> short from this transfer's branch
      for (const s of short) {
        const l = lines.find(x => x.id === s.id);
        if (Number(l.transfer_from_branch_id) !== Number(transfer.from_branch_id)) continue;
        owed.set(l.product_id, (owed.get(l.product_id) || 0) + s.short);
      }
      for (const i of items) {
        const left = owed.get(i.product_id) || 0;
        const q = Math.min(ask.get(i.id), Math.floor(left + 1e-9));
        ask.set(i.id, q);
        owed.set(i.product_id, left - q);
      }
      if (![...ask.values()].some(q => q > 0)) {
        return res.status(400).json({ error: `Sale ${sale.transaction_number} isn't owed any of these items from this branch any more (they came another way or were refunded)` });
      }
    }

    const previous = {
      sent_by: transfer.sent_by, sent_at: transfer.sent_at, driver_id: transfer.driver_id, driver_name: transfer.driver_name,
      dispatched_by: transfer.dispatched_by, dispatched_at: transfer.dispatched_at, dropped_off_at: transfer.dropped_off_at,
      dropped_off_by: transfer.dropped_off_by, dropoff_note: transfer.dropoff_note,
      items: items.map(i => ({ id: i.id, product_id: i.product_id, quantity_requested: i.quantity_requested, quantity_asked: i.quantity_asked })),
    };
    const empId = req.employee?.id || null;
    const tx = await db.transaction('write');
    try {
      // Status checked again inside the write, so two reopens can't both go through.
      const upd = await tx.execute({ sql: `UPDATE branch_transfers SET status = 'requested', sent_by = NULL, sent_at = NULL, driver_id = NULL, driver_name = NULL,
          dispatched_by = NULL, dispatched_at = NULL, dropped_off_at = NULL, dropped_off_by = NULL, dropoff_note = NULL, received_at = NULL,
          cancelled_at = NULL, cancelled_by = NULL, cancelled_from_status = NULL WHERE id = ? AND status = 'cancelled'`, args: [transfer.id] });
      if (!upd.rowsAffected) throw Object.assign(new Error('This transfer was already reopened'), { status: 409 });
      for (const i of items) {
        await tx.execute({ sql: 'UPDATE branch_transfer_items SET quantity_requested = ?, quantity_asked = NULL WHERE id = ?', args: [ask.get(i.id), i.id] });
      }
      await tx.execute({ sql: `INSERT INTO branch_transfer_reopenings (transfer_id, reopened_by, reason, cancelled_at, cancelled_by, cancelled_from_status, previous_json)
          VALUES (?,?,?,?,?,?,?)`, args: [transfer.id, empId, reason.slice(0, 500), transfer.cancelled_at, transfer.cancelled_by, transfer.cancelled_from_status, JSON.stringify(previous)] });
      if (transfer.transaction_id) {
        for (const i of items) {
          if (i.product_id && ask.get(i.id) > 0) await reserveForTransfer(tx, { transfer_id: transfer.id, product_id: i.product_id, branch_id: transfer.from_branch_id, qty: ask.get(i.id) });
        }
      }
      await tx.commit();
    } catch(e) {
      await tx.rollback();
      return res.status(e.status || 400).json({ error: e.message });
    }

    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM branch_transfers WHERE id = ?', args: [transfer.id] });
    row.items = (await db.execute({ sql: 'SELECT * FROM branch_transfer_items WHERE transfer_id = ? ORDER BY id', args: [transfer.id] })).rows;
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
