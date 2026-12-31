const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { db } = require('../database');
const { syncBinQty } = require('../lib/binSync');
const { syncToBranch } = require('../lib/stockLots');
const { updateFulfillmentStatus } = require('./transactions');
const { requireAuth, requirePermission, requireAnyPermission } = require('../lib/permissions');
const { nextNumber } = require('../lib/nextNumber');
const { storeOffsetModifier } = require('../lib/storeTime');

// ─── ZONES ────────────────────────────────────────────────────────────────────

router.get('/zones', requireAuth, async (req, res) => {
  try {
    const { branch_id } = req.query;
    let sql = `SELECT z.*, b.name as branch_name,
      (SELECT COUNT(*) FROM storage_bins WHERE zone_id = z.id) as bin_count
      FROM warehouse_zones z LEFT JOIN branches b ON z.branch_id = b.id WHERE 1=1`;
    const params = [];
    if (branch_id) { sql += ' AND z.branch_id = ?'; params.push(branch_id); }
    sql += ' ORDER BY b.name, z.name';
    const { rows } = await db.execute({ sql, args: params });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/zones', requirePermission('warehouse'), async (req, res) => {
  try {
    const { branch_id, name, code, description } = req.body;
    if (!branch_id || !name) return res.status(400).json({ error: 'branch_id and name required' });
    const result = await db.execute({ sql: 'INSERT INTO warehouse_zones (branch_id, name, code, description) VALUES (?,?,?,?)', args: [branch_id, name, code || null, description || null] });
    const { rows: [row] } = await db.execute({ sql: `SELECT z.*, b.name as branch_name FROM warehouse_zones z LEFT JOIN branches b ON z.branch_id = b.id WHERE z.id = ?`, args: [Number(result.lastInsertRowid)] });
    res.status(201).json(row);
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.put('/zones/:id', requirePermission('warehouse'), async (req, res) => {
  try {
    const { name, code, description } = req.body;
    await db.execute({ sql: 'UPDATE warehouse_zones SET name=?, code=?, description=? WHERE id=?', args: [name, code || null, description || null, req.params.id] });
    const { rows: [row] } = await db.execute({ sql: `SELECT z.*, b.name as branch_name FROM warehouse_zones z LEFT JOIN branches b ON z.branch_id = b.id WHERE z.id = ?`, args: [req.params.id] });
    res.json(row);
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.delete('/zones/:id', requirePermission('warehouse'), async (req, res) => {
  try {
    const { rows: [binCount] } = await db.execute({ sql: 'SELECT COUNT(*) as c FROM storage_bins WHERE zone_id = ?', args: [req.params.id] });
    if (Number(binCount.c) > 0) return res.status(400).json({ error: 'Zone has bins — remove bins first' });
    await db.execute({ sql: 'DELETE FROM warehouse_zones WHERE id = ?', args: [req.params.id] });
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── BINS ─────────────────────────────────────────────────────────────────────

// requireAuth only — also used by the Cycle Counts "New Session" modal's
// scope picker (showCycleCountModal), not just Warehouse management.
router.get('/bins', requireAuth, async (req, res) => {
  try {
    const { zone_id, branch_id, shelf } = req.query;
    let sql = `SELECT sb.*, z.name as zone_name, z.code as zone_code, br.name as branch_name,
      COALESCE(sb.branch_id, z.branch_id) as location_id,
      (SELECT COUNT(*) FROM product_bin_assignments WHERE bin_id = sb.id) as assignment_count,
      (SELECT COALESCE(SUM(quantity), 0) FROM product_bin_assignments WHERE bin_id = sb.id) as total_qty,
      (SELECT GROUP_CONCAT(p.name || ' (' || a.quantity || ')', '; ') FROM product_bin_assignments a JOIN products p ON p.id = a.product_id WHERE a.bin_id = sb.id) as items
      FROM storage_bins sb
      LEFT JOIN warehouse_zones z ON sb.zone_id = z.id
      LEFT JOIN branches br ON sb.branch_id = br.id
      WHERE 1=1`;
    const params = [];
    if (zone_id) { sql += ' AND sb.zone_id = ?'; params.push(zone_id); }
    if (branch_id) { sql += ' AND (sb.branch_id = ? OR z.branch_id = ?)'; params.push(branch_id, branch_id); }
    if (shelf) { sql += ' AND sb.shelf = ?'; params.push(shelf); }
    sql += ' ORDER BY z.name, sb.shelf, sb.bin_code';
    const { rows } = await db.execute({ sql, args: params });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/bins', requirePermission('warehouse'), async (req, res) => {
  try {
    const { zone_id, branch_id, bin_code, description, capacity } = req.body;
    if (!bin_code) return res.status(400).json({ error: 'bin_code required' });
    const result = await db.execute({ sql: 'INSERT INTO storage_bins (zone_id, branch_id, bin_code, description, capacity, shelf) VALUES (?,?,?,?,?,?)', args: [zone_id || null, branch_id || null, bin_code, description || null, capacity || null, String(req.body.shelf || '').trim() || null] });
    const { rows: [row] } = await db.execute({ sql: `SELECT sb.*, z.name as zone_name, br.name as branch_name FROM storage_bins sb LEFT JOIN warehouse_zones z ON sb.zone_id = z.id LEFT JOIN branches br ON sb.branch_id = br.id WHERE sb.id = ?`, args: [Number(result.lastInsertRowid)] });
    res.status(201).json(row);
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.put('/bins/:id', requirePermission('warehouse'), async (req, res) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const { bin_code, description, capacity, active, zone_id, branch_id } = req.body;
    const before = await binPlace(tx, req.params.id);
    await tx.execute({ sql: 'UPDATE storage_bins SET bin_code=?, description=?, capacity=?, active=?, zone_id=?, branch_id=?, shelf=? WHERE id=?', args: [bin_code, description || null, capacity || null, active ?? 1, zone_id || null, branch_id || null, String(req.body.shelf || '').trim() || null, req.params.id] });
    if (before) await logRelocation(tx, req, before);
    await tx.commit();
    committed = true;
    const { rows: [row] } = await db.execute({ sql: `SELECT sb.*, z.name as zone_name, br.name as branch_name FROM storage_bins sb LEFT JOIN warehouse_zones z ON sb.zone_id = z.id LEFT JOIN branches br ON sb.branch_id = br.id WHERE sb.id = ?`, args: [req.params.id] });
    res.json(row);
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    res.status(400).json({ error: e.message });
  }
});

// Move Bin / Move Selected Bins: bins, with everything in them, go to another
// bay at the same location, all or nothing: { bin_ids, zone, shelf? }. The bay
// is a name: one that exists is used, else it's created. No shelf = each bin
// keeps its own. The items stay in their bins, so no quantity changes.
router.post('/bins/move', requirePermission('warehouse'), async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body.bin_ids) ? req.body.bin_ids : []).map(Number).filter(Boolean))];
  const zoneName = String(req.body.zone || '').trim();
  if (!ids.length) return res.status(400).json({ error: 'Select the bins to move' });
  if (!zoneName) return res.status(400).json({ error: 'Choose the bay to move to' });
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const fail = (msg, status = 400) => { const e = new Error(msg); e.status = status; throw e; };
    const bins = [];
    for (const id of ids) {
      const bin = await binPlace(tx, id);
      if (!bin) fail('Some of these bins no longer exist — refresh the list', 404);
      if (!bin.location_id) fail(`Bin ${bin.bin_code} has no location — set it with Edit first`);
      bins.push(bin);
    }
    const locationId = bins[0].location_id;
    if (bins.some(b => b.location_id !== locationId)) fail('These bins are at different locations — move one location at a time');
    let { rows: [zone] } = await tx.execute({ sql: 'SELECT id, name FROM warehouse_zones WHERE branch_id = ? AND LOWER(TRIM(name)) = LOWER(?)', args: [locationId, zoneName] });
    const newBay = !zone;
    if (newBay) zone = await createZone(tx, locationId, zoneName);
    // A shelf already in that bay keeps its spelling, so the filters list it once.
    let shelf = String(req.body.shelf || '').trim() || null;
    if (shelf) {
      const { rows: [same] } = await tx.execute({ sql: `SELECT shelf FROM storage_bins WHERE zone_id = ? AND id NOT IN (SELECT value FROM json_each(?)) AND LOWER(shelf) = LOWER(?) LIMIT 1`, args: [zone.id, JSON.stringify(ids), shelf] });
      if (same) shelf = same.shelf;
    }
    let moved = 0;
    for (const bin of bins) {
      await tx.execute({ sql: 'UPDATE storage_bins SET zone_id = ?, shelf = COALESCE(?, shelf), branch_id = COALESCE(branch_id, ?) WHERE id = ?', args: [zone.id, shelf, locationId, bin.id] });
      if (await logRelocation(tx, req, bin)) moved++;
    }
    if (!moved) fail(bins.length === 1 ? `Bin ${bins[0].bin_code} is already there` : 'These bins are already there');
    await tx.commit();
    committed = true;
    res.json({ moved, skipped: bins.length - moved, zone_id: zone.id, zone_name: zone.name, shelf, new_bay: newBay });
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    res.status(e.status || 500).json({ error: e.message });
  }
});

async function binPlace(tx, id) {
  const { rows: [bin] } = await tx.execute({ sql: `SELECT sb.id, sb.bin_code, sb.zone_id, sb.shelf, z.name AS zone_name, COALESCE(sb.branch_id, z.branch_id) AS location_id, br.name AS location_name
    FROM storage_bins sb LEFT JOIN warehouse_zones z ON z.id = sb.zone_id LEFT JOIN branches br ON br.id = COALESCE(sb.branch_id, z.branch_id)
    WHERE sb.id = ?`, args: [id] });
  return bin;
}

// Bin history line for a bin whose bay, shelf or location is no longer what it
// was in `before` (from binPlace); false when it hasn't moved.
async function logRelocation(tx, req, before) {
  const now = await binPlace(tx, before.id);
  const otherLocation = (before.location_id || null) !== (now.location_id || null);
  if (!otherLocation && (before.zone_id || null) === (now.zone_id || null) && (before.shelf || null) === (now.shelf || null)) return false;
  const place = b => [otherLocation ? b.location_name : null, b.zone_name, b.shelf && (/^shelf/i.test(b.shelf) ? b.shelf : `Shelf ${b.shelf}`)].filter(Boolean).join(', ') || null;
  const empId = req.employee?.id || null;
  await tx.execute({
    sql: `INSERT INTO bin_moves (action, product_name, sku, quantity, left_in_bin, from_bin_id, from_bin_code, to_bin_id, to_bin_code, branch_id, from_zone_id, from_shelf, from_place, to_place, employee_id, employee_name)
      SELECT 'relocate', GROUP_CONCAT(p.name || ' (' || a.quantity || ')', '; '), GROUP_CONCAT(p.sku, '; '), COALESCE(SUM(a.quantity), 0), COALESCE(SUM(a.quantity), 0),
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT TRIM(first_name || ' ' || last_name) FROM employees WHERE id = ?)
      FROM product_bin_assignments a JOIN products p ON p.id = a.product_id WHERE a.bin_id = ?`,
    args: [now.id, now.bin_code, now.id, now.bin_code, now.location_id || null, before.zone_id || null, before.shelf || null, place(before), place(now), empId, empId, now.id],
  });
  return true;
}

// From a product's Bin Locations tab: Location (branch) + Zone / Bay + Shelf
// + Bin Number typed in. An existing bin with that number is used (it must
// be at that location, and in that bay/shelf when it has one); a new bay or
// bin is created, so Warehouse Management lists it without entering it twice.
router.post('/bins/locate', requireAnyPermission('warehouse', 'inventory_edit'), async (req, res) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const branchId = Number(req.body.branch_id) || null;
    const zoneName = String(req.body.zone || '').trim();
    const shelf = String(req.body.shelf || '').trim() || null;
    const binCode = String(req.body.bin_code || '').trim();
    const fail = msg => { const e = new Error(msg); e.status = 400; throw e; };
    if (!branchId) fail('Choose the location');
    if (!binCode) fail('Enter the bin number');
    const { rows: [branch] } = await tx.execute({ sql: 'SELECT id, name FROM branches WHERE id = ?', args: [branchId] });
    if (!branch) fail('That location no longer exists');
    let zone = null;
    if (zoneName) {
      ({ rows: [zone] } = await tx.execute({ sql: 'SELECT * FROM warehouse_zones WHERE branch_id = ? AND LOWER(TRIM(name)) = LOWER(?)', args: [branchId, zoneName] }));
    }
    const { rows: [bin] } = await tx.execute({ sql: `SELECT sb.*, z.name AS zone_name, COALESCE(sb.branch_id, z.branch_id) AS at_branch, br.name AS at_branch_name
      FROM storage_bins sb LEFT JOIN warehouse_zones z ON z.id = sb.zone_id LEFT JOIN branches br ON br.id = COALESCE(sb.branch_id, z.branch_id)
      WHERE LOWER(sb.bin_code) = LOWER(?)`, args: [binCode] });
    let binId;
    if (bin) {
      const where = [bin.zone_name, bin.shelf ? `shelf ${bin.shelf}` : null].filter(Boolean).join(', ');
      if (bin.at_branch && Number(bin.at_branch) !== branchId) fail(`Bin ${bin.bin_code} is already at ${bin.at_branch_name} — use another bin number`);
      if (bin.zone_id && zoneName && (!zone || zone.id !== bin.zone_id)) fail(`Bin ${bin.bin_code} is already in ${where} — leave the bay and shelf as they are or use another bin number`);
      if (bin.shelf && shelf && bin.shelf.toLowerCase() !== shelf.toLowerCase()) fail(`Bin ${bin.bin_code} is already in ${where} — leave the bay and shelf as they are or use another bin number`);
      if (!zone && zoneName && !bin.zone_id) zone = await createZone(tx, branchId, zoneName);
      // Fill in what the existing bin didn't have.
      await tx.execute({ sql: 'UPDATE storage_bins SET branch_id = COALESCE(branch_id, ?), zone_id = COALESCE(zone_id, ?), shelf = COALESCE(shelf, ?) WHERE id = ?', args: [branchId, zone?.id || null, shelf, bin.id] });
      binId = bin.id;
    } else {
      if (!zone && zoneName) zone = await createZone(tx, branchId, zoneName);
      const r = await tx.execute({ sql: 'INSERT INTO storage_bins (zone_id, branch_id, bin_code, shelf) VALUES (?,?,?,?)', args: [zone?.id || null, branchId, binCode, shelf] });
      binId = Number(r.lastInsertRowid);
    }
    await tx.commit();
    committed = true;
    const { rows: [row] } = await db.execute({ sql: `SELECT sb.*, z.name as zone_name, br.name as branch_name FROM storage_bins sb LEFT JOIN warehouse_zones z ON sb.zone_id = z.id LEFT JOIN branches br ON sb.branch_id = br.id WHERE sb.id = ?`, args: [binId] });
    res.json({ ...row, created: !bin });
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    res.status(e.status || 500).json({ error: e.message });
  }
});

async function createZone(tx, branchId, name) {
  const r = await tx.execute({ sql: 'INSERT INTO warehouse_zones (branch_id, name) VALUES (?, ?)', args: [branchId, name] });
  return { id: Number(r.lastInsertRowid), name };
}

router.delete('/bins/:id', requirePermission('warehouse'), async (req, res) => {
  try {
    const { rows: [asnCount] } = await db.execute({ sql: 'SELECT COUNT(*) as c FROM product_bin_assignments WHERE bin_id = ?', args: [req.params.id] });
    if (Number(asnCount.c) > 0) return res.status(400).json({ error: 'Bin has product assignments — remove assignments first' });
    await db.execute({ sql: 'DELETE FROM storage_bins WHERE id = ?', args: [req.params.id] });
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── PRODUCT BIN ASSIGNMENTS ──────────────────────────────────────────────────

router.get('/assignments', requireAuth, async (req, res) => {
  try {
    const { bin_id, product_id, branch_id, zone_id, shelf, location_id } = req.query;
    let sql = `SELECT a.*, p.name as product_name, p.sku, p.stock_qty as total_stock,
      sb.bin_code, sb.shelf, sb.zone_id, z.name as zone_name, br.name as branch_name, c.name as category_name,
      COALESCE(a.branch_id, sb.branch_id, z.branch_id) as location_id,
      (SELECT name FROM branches WHERE id = COALESCE(a.branch_id, sb.branch_id, z.branch_id)) as location_name
      FROM product_bin_assignments a
      LEFT JOIN products p ON a.product_id = p.id
      LEFT JOIN storage_bins sb ON a.bin_id = sb.id
      LEFT JOIN warehouse_zones z ON sb.zone_id = z.id
      LEFT JOIN branches br ON a.branch_id = br.id
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE 1=1`;
    const params = [];
    if (bin_id)     { sql += ' AND a.bin_id = ?';     params.push(bin_id); }
    if (product_id) { sql += ' AND a.product_id = ?'; params.push(product_id); }
    if (branch_id)  { sql += ' AND a.branch_id = ?';  params.push(branch_id); }
    // The item's location, taken from its bin when the line itself has none.
    // Number(): COALESCE has no column type, so a text id would never match.
    if (location_id) { sql += ' AND COALESCE(a.branch_id, sb.branch_id, z.branch_id) = ?'; params.push(Number(location_id)); }
    if (zone_id)    { sql += ' AND sb.zone_id = ?';   params.push(zone_id); }
    if (shelf)      { sql += ' AND sb.shelf = ?';     params.push(shelf); }
    sql += ' ORDER BY z.name, sb.shelf, sb.bin_code, p.name';
    const { rows } = await db.execute({ sql, args: params });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// One line of the bin history (bin_moves; actions explained in database.js).
// Names and codes are copied from the records as they are now, so run it
// before anything it refers to is deleted from products or storage_bins.
function binLogStmt(req, action, { product_id, from = null, to = null, branch_id, quantity, left = 0 }) {
  const empId = req.employee?.id || null;
  return {
    sql: `INSERT INTO bin_moves (action, product_id, product_name, sku, from_bin_id, from_bin_code, to_bin_id, to_bin_code, branch_id, quantity, left_in_bin, employee_id, employee_name)
      VALUES (?, ?, (SELECT name FROM products WHERE id = ?), (SELECT sku FROM products WHERE id = ?), ?, (SELECT bin_code FROM storage_bins WHERE id = ?), ?, (SELECT bin_code FROM storage_bins WHERE id = ?),
        COALESCE(?, (SELECT COALESCE(sb.branch_id, z.branch_id) FROM storage_bins sb LEFT JOIN warehouse_zones z ON z.id = sb.zone_id WHERE sb.id = ?)),
        ?, ?, ?, (SELECT TRIM(first_name || ' ' || last_name) FROM employees WHERE id = ?))`,
    args: [action, product_id, product_id, product_id, from, from, to, to, branch_id || null, to || from, quantity, left, empId, empId],
  };
}

// Warehouse → Bins → Items / Move: { bin_id, items: [{ id, quantity? }] } moves
// product_bin_assignments to another bin at the same location, all or nothing.
// No quantity = everything in the bin at that moment; an item the bin already
// holds is added to. Stock levels don't change, so another location's bin is
// refused (that's a transfer).
router.post('/assignments/move', requirePermission('warehouse'), async (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  const wanted = new Map(items.map(i => [Number(i?.id), i?.quantity]));
  if (!wanted.size) return res.status(400).json({ error: 'Select the items to move' });
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const fail = msg => { const e = new Error(msg); e.status = 400; throw e; };
    const { rows: [bin] } = await tx.execute({ sql: `SELECT sb.*, COALESCE(sb.branch_id, z.branch_id) AS location_id, br.name AS location_name
      FROM storage_bins sb LEFT JOIN warehouse_zones z ON z.id = sb.zone_id LEFT JOIN branches br ON br.id = COALESCE(sb.branch_id, z.branch_id)
      WHERE sb.id = ?`, args: [Number(req.body.bin_id) || 0] });
    if (!bin) fail('Choose the bin to move to');
    if (!bin.active) fail(`Bin ${bin.bin_code} is inactive`);
    const rows = [];
    for (const part of chunks([...wanted.keys()])) {
      const r = await tx.execute({ sql: `SELECT a.*, p.name AS product_name, sb.bin_code, COALESCE(a.branch_id, sb.branch_id, z.branch_id) AS location_id
        FROM product_bin_assignments a LEFT JOIN products p ON p.id = a.product_id
        LEFT JOIN storage_bins sb ON sb.id = a.bin_id LEFT JOIN warehouse_zones z ON z.id = sb.zone_id
        WHERE a.id IN (${part.map(() => '?').join(',')})`, args: part });
      rows.push(...r.rows);
    }
    if (rows.length !== wanted.size) fail('Some of these items are no longer in their bin — refresh the list and try again');
    const stmts = [];
    let moved = 0;
    for (const a of rows) {
      if (Number(a.bin_id) === Number(bin.id)) continue;
      if (a.location_id && Number(a.location_id) !== Number(bin.location_id)) {
        fail(`${a.product_name} is at another location than bin ${bin.bin_code}${bin.location_name ? ` (${bin.location_name})` : ''} — use a branch transfer to move stock between locations`);
      }
      const have = Number(a.quantity) || 0;
      const ask = wanted.get(Number(a.id));
      const all = ask === undefined || ask === null;
      const qty = all ? have : Number(ask);
      if (!all && !(qty > 0)) fail(`Enter how many of ${a.product_name} to move`);
      if (qty > have && !all) fail(`Only ${have} of ${a.product_name} in bin ${a.bin_code}`);
      const whole = all || qty === have;
      stmts.push({ sql: `INSERT INTO product_bin_assignments (product_id, bin_id, branch_id, quantity, is_primary) VALUES (?,?,?,?,?)
        ON CONFLICT(product_id, bin_id) DO UPDATE SET quantity = quantity + excluded.quantity, is_primary = MAX(COALESCE(is_primary, 0), excluded.is_primary),
          branch_id = COALESCE(branch_id, excluded.branch_id), updated_at = CURRENT_TIMESTAMP`,
        args: [a.product_id, bin.id, a.location_id || bin.location_id || null, qty, whole && a.is_primary ? 1 : 0] });
      stmts.push(whole
        ? { sql: 'DELETE FROM product_bin_assignments WHERE id = ?', args: [a.id] }
        : { sql: 'UPDATE product_bin_assignments SET quantity = quantity - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', args: [qty, a.id] });
      stmts.push(binLogStmt(req, 'move', { product_id: a.product_id, from: a.bin_id, to: bin.id, branch_id: a.location_id || bin.location_id, quantity: qty, left: whole ? 0 : have - qty }));
      moved++;
    }
    if (!moved) fail(`Already in bin ${bin.bin_code}`);
    for (const part of chunks(stmts)) await tx.batch(part);
    await tx.commit();
    committed = true;
    res.json({ moved, skipped: rows.length - moved, bin_code: bin.bin_code });
  } catch (e) {
    if (!committed) await tx.rollback().catch(() => {});
    res.status(e.status || 500).json({ error: e.message });
  }
});

// The bin history, newest first: moves, assignments, removals, quantities typed
// over and bins moved to another bay or shelf (not sales, receipts or cycle counts). A bin, bay or shelf matches moves
// out of it or into it; start/end are store days.
const BIN_MOVES_MAX = 500;
router.get('/bin-moves', requirePermission('warehouse'), async (req, res) => {
  try {
    const { location_id, zone_id, shelf, bin_id, employee_id, action, q, start, end } = req.query;
    let where = ' WHERE 1=1';
    const args = [];
    const add = (sql, ...vals) => { where += ` AND ${sql}`; args.push(...vals); };
    if (location_id) add('m.branch_id = ?', location_id);
    if (bin_id)      add('(m.from_bin_id = ? OR m.to_bin_id = ?)', bin_id, bin_id);
    if (zone_id)     add('(fb.zone_id = ? OR tb.zone_id = ? OR m.from_zone_id = ?)', zone_id, zone_id, zone_id);
    if (shelf)       add('(fb.shelf = ? OR tb.shelf = ? OR m.from_shelf = ?)', shelf, shelf, shelf);
    if (employee_id) add('m.employee_id = ?', employee_id);
    if (action)      add('m.action = ?', action);
    if (start)       add('date(m.created_at, ?) >= date(?)', storeOffsetModifier(), start);
    if (end)         add('date(m.created_at, ?) <= date(?)', storeOffsetModifier(), end);
    for (const w of String(q || '').toLowerCase().split(/\s+/).filter(Boolean)) {
      add("instr(LOWER(COALESCE(m.product_name, '') || ' ' || COALESCE(m.sku, '')), ?) > 0", w);
    }
    const from = `FROM bin_moves m LEFT JOIN storage_bins fb ON fb.id = m.from_bin_id LEFT JOIN storage_bins tb ON tb.id = m.to_bin_id${where}`;
    const { rows } = await db.execute({ sql: `SELECT m.*, (SELECT name FROM branches WHERE id = m.branch_id) AS location_name ${from} ORDER BY m.id DESC LIMIT ${BIN_MOVES_MAX}`, args });
    const { rows: [t] } = await db.execute({ sql: `SELECT COUNT(*) AS n ${from}`, args });
    const { rows: people } = await db.execute('SELECT employee_id AS id, MAX(employee_name) AS name FROM bin_moves WHERE employee_id IS NOT NULL GROUP BY employee_id ORDER BY 2');
    res.json({ moves: rows, total: Number(t.n), people });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Also from the product form's Bin Locations tab, so inventory_edit too.
router.post('/assignments', requireAnyPermission('warehouse', 'inventory_edit'), async (req, res) => {
  try {
    const { product_id, bin_id, branch_id, quantity, is_primary } = req.body;
    if (!product_id || !bin_id) return res.status(400).json({ error: 'product_id and bin_id required' });
    const { rows: [dupe] } = await db.execute({ sql: 'SELECT sb.bin_code FROM product_bin_assignments a JOIN storage_bins sb ON sb.id = a.bin_id WHERE a.product_id = ? AND a.bin_id = ?', args: [product_id, bin_id] });
    if (dupe) return res.status(400).json({ error: `This item is already in bin ${dupe.bin_code}` });
    const [result] = await db.batch([
      { sql: 'INSERT INTO product_bin_assignments (product_id, bin_id, branch_id, quantity, is_primary) VALUES (?,?,?,?,?)', args: [product_id, bin_id, branch_id || null, quantity || 0, is_primary ? 1 : 0] },
      binLogStmt(req, 'assign', { product_id, to: bin_id, branch_id, quantity: quantity || 0 }),
    ], 'write');
    const { rows: [row] } = await db.execute({ sql: `SELECT a.*, p.name as product_name, p.sku, sb.bin_code FROM product_bin_assignments a LEFT JOIN products p ON a.product_id = p.id LEFT JOIN storage_bins sb ON a.bin_id = sb.id WHERE a.id = ?`, args: [Number(result.lastInsertRowid)] });
    res.status(201).json(row);
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.put('/assignments/:id', requireAnyPermission('warehouse', 'inventory_edit'), async (req, res) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const { quantity, is_primary } = req.body;
    const { rows: [old] } = await tx.execute({ sql: 'SELECT * FROM product_bin_assignments WHERE id = ?', args: [req.params.id] });
    if (!old) { const e = new Error('This item is no longer in that bin — refresh the list'); e.status = 404; throw e; }
    await tx.execute({ sql: 'UPDATE product_bin_assignments SET quantity=?, is_primary=?, updated_at=CURRENT_TIMESTAMP WHERE id=?', args: [quantity || 0, is_primary ? 1 : 0, old.id] });
    const { rows: [row] } = await tx.execute({ sql: 'SELECT * FROM product_bin_assignments WHERE id = ?', args: [old.id] });
    const change = Number(row.quantity) - Number(old.quantity);
    if (change) await tx.execute(binLogStmt(req, 'quantity', { product_id: old.product_id, from: old.bin_id, to: old.bin_id, branch_id: old.branch_id, quantity: change, left: row.quantity }));
    await tx.commit();
    committed = true;
    res.json(row);
  } catch(e) {
    if (!committed) await tx.rollback().catch(() => {});
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.delete('/assignments/:id', requireAnyPermission('warehouse', 'inventory_edit'), async (req, res) => {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const { rows: [old] } = await tx.execute({ sql: 'SELECT * FROM product_bin_assignments WHERE id = ?', args: [req.params.id] });
    if (old) {
      await tx.execute({ sql: 'DELETE FROM product_bin_assignments WHERE id = ?', args: [old.id] });
      await tx.execute(binLogStmt(req, 'remove', { product_id: old.product_id, from: old.bin_id, branch_id: old.branch_id, quantity: old.quantity }));
    }
    await tx.commit();
    committed = true;
    res.json({ success: true });
  } catch(e) {
    if (!committed) await tx.rollback().catch(() => {});
    res.status(500).json({ error: e.message });
  }
});

// ─── SHIPMENTS ────────────────────────────────────────────────────────────────

// Shipments are reachable from both the Shipping screen and the Online
// Orders dashboard (processOrderForShipping) — either permission suffices.
router.get('/shipments', requireAnyPermission('shipping', 'transactions'), async (req, res) => {
  try {
    const { status, branch_id } = req.query;
    let sql = `SELECT s.*, b.name as from_branch_name,
      c.first_name || ' ' || c.last_name as customer_name,
      (SELECT COUNT(*) FROM shipment_items WHERE shipment_id = s.id) as item_count
      FROM shipments s
      LEFT JOIN branches b ON s.from_branch_id = b.id
      LEFT JOIN customers c ON s.customer_id = c.id
      WHERE 1=1`;
    const params = [];
    if (status)    { sql += ' AND s.status = ?';          params.push(status); }
    if (branch_id) { sql += ' AND s.from_branch_id = ?'; params.push(branch_id); }
    sql += ' ORDER BY s.created_at DESC LIMIT 200';
    const { rows } = await db.execute({ sql, args: params });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/shipments', requireAnyPermission('shipping', 'transactions'), async (req, res) => {
  try {
    const { from_branch_id, customer_id, carrier, tracking_number, ship_date, estimated_delivery, notes, items } = req.body;
    if (!items || !items.length) return res.status(400).json({ error: 'At least one item required' });

    const shipment_number = await nextNumber(db, 'shipments', 'shipment_number', 'SHP-', 6);

    const tx = await db.transaction('write');
    let committed = false;
    try {
      const result = await tx.execute({ sql: 'INSERT INTO shipments (shipment_number,from_branch_id,customer_id,carrier,tracking_number,ship_date,estimated_delivery,notes) VALUES (?,?,?,?,?,?,?,?)', args: [shipment_number, from_branch_id || null, customer_id || null, carrier || null, tracking_number || null, ship_date || null, estimated_delivery || null, notes || null] });
      const shipId = Number(result.lastInsertRowid);
      for (const item of items) {
        const { rows: [prod] } = await tx.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [item.product_id] });
        if (!prod) throw new Error(`Product ${item.product_id} not found`);
        await tx.execute({ sql: 'INSERT INTO shipment_items (shipment_id,product_id,product_name,sku,quantity,bin_id) VALUES (?,?,?,?,?,?)', args: [shipId, prod.id, prod.name, prod.sku, parseInt(item.quantity) || 1, item.bin_id || null] });
      }
      await tx.commit();
      committed = true;
      const { rows: [shipRow] } = await db.execute({ sql: 'SELECT * FROM shipments WHERE id = ?', args: [shipId] });
      res.status(201).json(shipRow);
    } catch(e) {
      // Once committed, the shipment is saved — rolling back a closed transaction
      // throws and would crash the process (unhandled rejection), so only
      // roll back if the commit itself never happened.
      if (!committed) await tx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Create a draft shipment from an online order (transaction), pulling items,
// customer, and branch straight from the order so staff don't re-enter them.
router.post('/shipments/from-order/:txId', requireAnyPermission('shipping', 'transactions'), async (req, res) => {
  try {
    const { rows: [existing] } = await db.execute({ sql: 'SELECT * FROM shipments WHERE transaction_id = ?', args: [req.params.txId] });
    if (existing) return res.status(400).json({ error: `Shipment ${existing.shipment_number} already exists for this order` });

    const { rows: [txn] } = await db.execute({ sql: 'SELECT * FROM transactions WHERE id = ?', args: [req.params.txId] });
    if (!txn) return res.status(404).json({ error: 'Order not found' });
    const { rows: items } = await db.execute({ sql: 'SELECT * FROM transaction_items WHERE transaction_id = ?', args: [req.params.txId] });
    if (!items.length) return res.status(400).json({ error: 'Order has no items' });

    const { carrier, tracking_number, ship_date, estimated_delivery } = req.body;
    const shipment_number = await nextNumber(db, 'shipments', 'shipment_number', 'SHP-', 6);

    const tx = await db.transaction('write');
    let committed = false;
    try {
      const result = await tx.execute({ sql: 'INSERT INTO shipments (shipment_number,from_branch_id,customer_id,transaction_id,carrier,tracking_number,ship_date,estimated_delivery,notes) VALUES (?,?,?,?,?,?,?,?,?)', args: [shipment_number, txn.branch_id || null, txn.customer_id || null, txn.id, carrier || null, tracking_number || null, ship_date || null, estimated_delivery || null, `Order ${txn.transaction_number}`] });
      const shipId = Number(result.lastInsertRowid);
      for (const item of items) {
        if (!item.product_id) continue;
        await tx.execute({ sql: 'INSERT INTO shipment_items (shipment_id,product_id,product_name,sku,quantity) VALUES (?,?,?,?,?)', args: [shipId, item.product_id, item.product_name, item.sku, item.quantity] });
      }
      await tx.commit();
      committed = true;
      const { rows: [shipRow] } = await db.execute({ sql: 'SELECT * FROM shipments WHERE id = ?', args: [shipId] });
      res.status(201).json(shipRow);
    } catch(e) {
      // Once committed, the shipment is saved — rolling back a closed transaction
      // throws and would crash the process (unhandled rejection), so only
      // roll back if the commit itself never happened.
      if (!committed) await tx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/shipments/:id', requireAnyPermission('shipping', 'transactions'), async (req, res) => {
  try {
    const { rows: [s] } = await db.execute({ sql: `
      SELECT s.*,
        b.name as from_branch_name, b.address as from_branch_address,
        b.city as from_branch_city, b.state as from_branch_state,
        b.zip as from_branch_zip, b.phone as from_branch_phone,
        c.first_name || ' ' || c.last_name as customer_name,
        c.address as customer_address, c.city as customer_city,
        c.state as customer_state, c.zip as customer_zip,
        c.phone as customer_phone, c.email as customer_email,
        t.transaction_number as order_number, t.ship_to
      FROM shipments s
      LEFT JOIN branches b ON s.from_branch_id = b.id
      LEFT JOIN customers c ON s.customer_id = c.id
      LEFT JOIN transactions t ON s.transaction_id = t.id
      WHERE s.id = ?`, args: [req.params.id] });
    if (!s) return res.status(404).json({ error: 'Not found' });
    const { rows: items } = await db.execute({ sql: 'SELECT si.*, sb.bin_code FROM shipment_items si LEFT JOIN storage_bins sb ON si.bin_id = sb.id WHERE si.shipment_id = ?', args: [req.params.id] });
    s.items = items;
    res.json(s);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.patch('/shipments/:id/ship', requireAnyPermission('shipping', 'transactions'), async (req, res) => {
  try {
    const { rows: [s] } = await db.execute({ sql: 'SELECT * FROM shipments WHERE id = ?', args: [req.params.id] });
    if (!s) return res.status(404).json({ error: 'Not found' });
    if (s.status !== 'draft') return res.status(400).json({ error: 'Only draft shipments can be shipped' });

    const { tracking_number, ship_date } = req.body;
    const tx = await db.transaction('write');
    try {
      const { rows: items } = await tx.execute({ sql: 'SELECT * FROM shipment_items WHERE shipment_id = ?', args: [req.params.id] });
      for (const item of items) {
        await tx.execute({ sql: 'UPDATE products SET stock_qty = stock_qty - ? WHERE id = ?', args: [item.quantity, item.product_id] });
        if (s.from_branch_id) {
          await tx.execute({ sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock, updated_at)
            VALUES (?, ?, ?, (SELECT min_stock FROM products WHERE id=?), CURRENT_TIMESTAMP)
            ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = stock_qty - ?, updated_at = CURRENT_TIMESTAMP`, args: [item.product_id, s.from_branch_id, -item.quantity, item.product_id, item.quantity] });
          await syncBinQty(tx, item.product_id, s.from_branch_id, -item.quantity);
          await syncToBranch(tx, { product_id: item.product_id, branch_id: s.from_branch_id, kind: 'shipment' }); // stock receipts (lib/stockLots.js)
        }
      }
      await tx.execute({ sql: 'UPDATE shipments SET status=?, tracking_number=COALESCE(?,tracking_number), ship_date=COALESCE(?,ship_date), shipped_at=CURRENT_TIMESTAMP WHERE id=?', args: ['shipped', tracking_number || null, ship_date || null, req.params.id] });
      await tx.commit();
    } catch(e) {
      await tx.rollback();
      return res.status(400).json({ error: e.message });
    }
    const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM shipments WHERE id = ?', args: [req.params.id] });
    if (updated.transaction_id) {
      try { await updateFulfillmentStatus(updated.transaction_id, 'shipped'); } catch(e) { /* non-fatal — shipment already updated */ }
    }
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.patch('/shipments/:id/deliver', requireAnyPermission('shipping', 'transactions'), async (req, res) => {
  try {
    const { rows: [s] } = await db.execute({ sql: 'SELECT * FROM shipments WHERE id = ?', args: [req.params.id] });
    if (!s) return res.status(404).json({ error: 'Not found' });
    if (s.status !== 'shipped') return res.status(400).json({ error: 'Only shipped shipments can be marked delivered' });
    await db.execute({ sql: 'UPDATE shipments SET status=?, delivered_at=CURRENT_TIMESTAMP WHERE id=?', args: ['delivered', req.params.id] });
    const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM shipments WHERE id = ?', args: [req.params.id] });
    if (updated.transaction_id) {
      try { await updateFulfillmentStatus(updated.transaction_id, 'delivered'); } catch(e) { /* non-fatal */ }
    }
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.patch('/shipments/:id/cancel', requireAnyPermission('shipping', 'transactions'), async (req, res) => {
  try {
    const { rows: [s] } = await db.execute({ sql: 'SELECT * FROM shipments WHERE id = ?', args: [req.params.id] });
    if (!s) return res.status(404).json({ error: 'Not found' });
    if (s.status === 'delivered') return res.status(400).json({ error: 'Cannot cancel a delivered shipment' });
    if (s.status === 'cancelled') return res.status(400).json({ error: 'Already cancelled' });

    const tx = await db.transaction('write');
    try {
      if (s.status === 'shipped') {
        const { rows: items } = await tx.execute({ sql: 'SELECT * FROM shipment_items WHERE shipment_id = ?', args: [req.params.id] });
        for (const item of items) {
          await tx.execute({ sql: 'UPDATE products SET stock_qty = stock_qty + ? WHERE id = ?', args: [item.quantity, item.product_id] });
          if (s.from_branch_id) {
            await tx.execute({ sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock, updated_at)
              VALUES (?, ?, ?, (SELECT min_stock FROM products WHERE id=?), CURRENT_TIMESTAMP)
              ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = stock_qty + ?, updated_at = CURRENT_TIMESTAMP`, args: [item.product_id, s.from_branch_id, item.quantity, item.product_id, item.quantity] });
            await syncBinQty(tx, item.product_id, s.from_branch_id, item.quantity);
            await syncToBranch(tx, { product_id: item.product_id, branch_id: s.from_branch_id, kind: 'shipment_cancelled' });
          }
        }
      }
      await tx.execute({ sql: 'UPDATE shipments SET status=? WHERE id=?', args: ['cancelled', req.params.id] });
      await tx.commit();
    } catch(e) {
      await tx.rollback();
      return res.status(400).json({ error: e.message });
    }
    const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM shipments WHERE id = ?', args: [req.params.id] });
    if (updated.transaction_id) {
      try { await updateFulfillmentStatus(updated.transaction_id, 'cancelled'); } catch(e) { /* non-fatal */ }
    }
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── CYCLE COUNTS ─────────────────────────────────────────────────────────────

router.get('/cycle-counts', requirePermission('cycle-counts'), async (req, res) => {
  try {
    const { branch_id, status } = req.query;
    let sql = `SELECT cc.*, b.name as branch_name, e.first_name || ' ' || e.last_name as employee_name,
      (SELECT COUNT(*) FROM cycle_count_items WHERE session_id = cc.id) as item_count,
      (SELECT COUNT(*) FROM cycle_count_items WHERE session_id = cc.id AND counted_qty IS NOT NULL) as counted_count,
      (SELECT COUNT(*) FROM cycle_count_items WHERE session_id = cc.id AND variance != 0 AND counted_qty IS NOT NULL) as variance_count
      FROM cycle_count_sessions cc
      LEFT JOIN branches b ON cc.branch_id = b.id
      LEFT JOIN employees e ON cc.employee_id = e.id
      WHERE 1=1`;
    const params = [];
    if (branch_id) { sql += ' AND cc.branch_id = ?'; params.push(branch_id); }
    if (status)    { sql += ' AND cc.status = ?';    params.push(status); }
    sql += ' ORDER BY cc.created_at DESC LIMIT 100';
    const { rows } = await db.execute({ sql, args: params });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/cycle-counts', requirePermission('cycle-counts'), async (req, res) => {
  try {
    const { branch_id, employee_id, scope_type = 'all', scope_id, notes } = req.body;

    const session_number = await nextNumber(db, 'cycle_count_sessions', 'session_number', 'CC-', 6);

    const tx = await db.transaction('write');
    let committed = false;
    try {
      const result = await tx.execute({ sql: 'INSERT INTO cycle_count_sessions (session_number,branch_id,employee_id,scope_type,scope_id,notes) VALUES (?,?,?,?,?,?)', args: [session_number, branch_id || null, employee_id || null, scope_type, scope_id || null, notes || null] });
      const sessionId = Number(result.lastInsertRowid);

      // Built with set-based INSERT … SELECTs rather than a loop over
      // products: a full-branch count is thousands of products, and a few
      // queries per product inside one transaction against remote Turso took
      // minutes, leaving the Create button looking frozen.
      let prodFilter = 'p.active = 1';
      const prodArgs = [];
      if (scope_type === 'category' && scope_id) {
        prodFilter += ' AND p.category_id = ?';
        prodArgs.push(scope_id);
      }

      if (scope_type === 'bin' && scope_id) {
        await tx.execute({ sql: `INSERT INTO cycle_count_items (session_id,product_id,product_name,sku,bin_id,bin_code,expected_qty)
          SELECT ?, p.id, p.name, p.sku, ?, (SELECT bin_code FROM storage_bins WHERE id = ?),
            COALESCE((SELECT a.quantity FROM product_bin_assignments a WHERE a.product_id = p.id AND a.bin_id = ? ORDER BY a.id LIMIT 1), 0)
          FROM products p
          WHERE ${prodFilter} AND p.id IN (SELECT product_id FROM product_bin_assignments WHERE bin_id = ?)
          ORDER BY p.name`, args: [sessionId, parseInt(scope_id), scope_id, scope_id, ...prodArgs, scope_id] });
      } else {
        const asnBranch = branch_id ? ' AND a.branch_id = ?' : '';
        const asnArgs = branch_id ? [branch_id] : [];
        // One line per bin a product is assigned to…
        await tx.execute({ sql: `INSERT INTO cycle_count_items (session_id,product_id,product_name,sku,bin_id,bin_code,expected_qty)
          SELECT ?, p.id, p.name, p.sku, a.bin_id, sb.bin_code, a.quantity
          FROM products p
          JOIN product_bin_assignments a ON a.product_id = p.id${asnBranch}
          LEFT JOIN storage_bins sb ON a.bin_id = sb.id
          WHERE ${prodFilter}
          ORDER BY p.name, a.id`, args: [sessionId, ...asnArgs, ...prodArgs] });
        // …and one unbinned line for every other product. Match the Inventory
        // page's per-branch figure exactly: when a branch is selected, a
        // product with no branch_inventory row reads as 0 there
        // (COALESCE(bi.stock_qty, 0) in routes/products.js), not the global total.
        const expected = branch_id
          ? 'COALESCE((SELECT bi.stock_qty FROM branch_inventory bi WHERE bi.product_id = p.id AND bi.branch_id = ?), 0)'
          : 'p.stock_qty';
        await tx.execute({ sql: `INSERT INTO cycle_count_items (session_id,product_id,product_name,sku,bin_id,bin_code,expected_qty)
          SELECT ?, p.id, p.name, p.sku, NULL, NULL, ${expected}
          FROM products p
          WHERE ${prodFilter} AND NOT EXISTS (SELECT 1 FROM product_bin_assignments a WHERE a.product_id = p.id${asnBranch})
          ORDER BY p.name`, args: [sessionId, ...(branch_id ? [branch_id] : []), ...prodArgs, ...asnArgs] });
      }

      await tx.commit();
      committed = true;
      const { rows: [session] } = await db.execute({ sql: 'SELECT * FROM cycle_count_sessions WHERE id = ?', args: [sessionId] });
      res.status(201).json(session);
    } catch(e) {
      // Once committed, the session is saved — rolling back a closed transaction
      // throws and would crash the process (unhandled rejection), so only
      // roll back if the commit itself never happened.
      if (!committed) await tx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/cycle-counts/:id', requirePermission('cycle-counts'), async (req, res) => {
  try {
    const { rows: [session] } = await db.execute({ sql: `SELECT cc.*, b.name as branch_name, e.first_name || ' ' || e.last_name as employee_name FROM cycle_count_sessions cc LEFT JOIN branches b ON cc.branch_id = b.id LEFT JOIN employees e ON cc.employee_id = e.id WHERE cc.id = ?`, args: [req.params.id] });
    if (!session) return res.status(404).json({ error: 'Not found' });
    const { rows: items } = await db.execute({ sql: `SELECT ci.*, c.name as category_name FROM cycle_count_items ci LEFT JOIN products p ON ci.product_id = p.id LEFT JOIN categories c ON p.category_id = c.id WHERE ci.session_id = ? ORDER BY ci.bin_code, ci.product_name`, args: [req.params.id] });
    session.items = items;
    const { rows: uploads } = await db.execute({ sql: `SELECT u.*, e.first_name || ' ' || e.last_name AS employee_name FROM cycle_count_uploads u LEFT JOIN employees e ON u.employee_id = e.id WHERE u.session_id = ? ORDER BY u.id`, args: [req.params.id] });
    session.uploads = uploads;
    res.json(session);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Export as CSV
router.get('/cycle-counts/:id/export', requirePermission('cycle-counts'), async (req, res) => {
  try {
    const { rows: [session] } = await db.execute({ sql: 'SELECT * FROM cycle_count_sessions WHERE id = ?', args: [req.params.id] });
    if (!session) return res.status(404).json({ error: 'Not found' });
    const { rows: items } = await db.execute({ sql: `SELECT ci.*, c.name as category_name FROM cycle_count_items ci LEFT JOIN products p ON ci.product_id = p.id LEFT JOIN categories c ON p.category_id = c.id WHERE ci.session_id = ? ORDER BY ci.bin_code, ci.product_name`, args: [req.params.id] });

    const csvRows = [['Item ID', 'SKU', 'Product Name', 'Category', 'Bin Code', 'Expected Qty', 'Counted Qty']];
    items.forEach(i => csvRows.push([i.id, i.sku, i.product_name, i.category_name || '', i.bin_code || '', i.expected_at_count ?? i.expected_qty, i.counted_qty !== null ? i.counted_qty : '']));

    const csv = csvRows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
    // Served as octet-stream, not text/csv: on Windows with Excel installed,
    // text/csv is registered to .xls and the browser saves "…csv.xls", which
    // scanner apps won't import. octet-stream keeps the filename as given.
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${session.session_number}-cycle-count.csv"`);
    res.send(csv);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Count imports ──────────────────────────────────────────────
// Every import — a scanner file, or Save Counts on screen — is stored as an
// upload with one line per item, and counted_qty is replayed from the
// session's active uploads (see cycle_count_uploads in database.js). So
// several scanners can each upload in 'add' mode and their counts sum, and any
// one upload can be undone without disturbing the rest.

const CHUNK = 400;
const chunks = arr => Array.from({ length: Math.ceil(arr.length / CHUNK) }, (_, i) => arr.slice(i * CHUNK, (i + 1) * CHUNK));

function parseCountQty(v) {
  const s = v == null ? '' : String(v).trim().replace(/,/g, '');
  if (s === '') return { blank: true };
  const n = Number(s);
  return Number.isInteger(n) && n >= 0 ? { qty: n } : { error: true };
}

// Matches import rows to the session's lines by Item ID, falling back to SKU
// or barcode (either column, since scanners often put the barcode under
// "SKU"), narrowed by Bin Code when a SKU is counted in more than one bin.
// Rows matching the same line are summed, so a one-row-per-scan file works.
function matchCountRows(items, rows) {
  const byId = new Map(), bySku = new Map(), byBarcode = new Map();
  const index = (map, key, it) => {
    if (key == null || String(key).trim() === '') return;
    const k = String(key).trim().toLowerCase();
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(it);
  };
  for (const it of items) {
    byId.set(Number(it.id), it);
    index(bySku, it.sku, it);
    index(byBarcode, it.barcode, it);
  }
  const totals = new Map();
  const unmatched = [];
  let skipped = 0, matchedRows = 0;
  rows.forEach((r, i) => {
    const line = r.line || i + 2;
    const sku = String(r.sku ?? '').trim();
    const barcode = String(r.barcode ?? '').trim();
    const bin = String(r.bin_code ?? '').trim().toLowerCase();
    const rawId = String(r.item_id ?? '').trim();
    const ref = sku || barcode || (rawId ? `Item ID ${rawId}` : '(no SKU)');
    const q = parseCountQty(r.counted_qty);
    if (q.blank) { skipped++; return; }
    if (q.error) { unmatched.push({ line, ref, reason: `Counted Qty "${r.counted_qty}" isn't a whole number of 0 or more` }); return; }

    let item = null, reason = null;
    if (rawId) {
      const it = byId.get(Number(rawId));
      if (it && sku && it.sku && it.sku.toLowerCase() !== sku.toLowerCase()
          && String(it.barcode || '').toLowerCase() !== sku.toLowerCase()) {
        reason = `Item ID ${rawId} is ${it.sku} in this session, not ${sku} — was the sheet exported from a different count?`;
      } else if (it) item = it;
      else if (!sku && !barcode) reason = `Item ID ${rawId} isn't in this session — was the sheet exported from a different count?`;
    }
    if (!item && !reason) {
      const keys = [sku, barcode].filter(Boolean).map(k => k.toLowerCase());
      let cands = [];
      for (const k of keys) { cands = bySku.get(k) || byBarcode.get(k) || []; if (cands.length) break; }
      if (!keys.length) reason = 'No Item ID, SKU or barcode';
      else if (!cands.length) reason = `${ref} isn't in this count session`;
      else {
        if (cands.length > 1 && bin) {
          const inBin = cands.filter(c => String(c.bin_code || '').toLowerCase() === bin);
          if (!inBin.length) reason = `${ref} isn't counted in bin ${r.bin_code} in this session`;
          cands = inBin;
        }
        if (!reason && cands.length > 1) reason = `${ref} is counted in ${cands.length} bins in this session — add a Bin Code to say which`;
        if (!reason) item = cands[0];
      }
    }
    if (!item) { unmatched.push({ line, ref, reason }); return; }
    totals.set(Number(item.id), (totals.get(Number(item.id)) || 0) + q.qty);
    matchedRows++;
  });
  return { totals, unmatched, skipped, matchedRows };
}

// The system's on-hand figure right now for a count line (alias ci): the bin's
// quantity for a bin line, else the session branch's stock (0 with no
// branch_inventory row, as on the Inventory page), else the global stock —
// the same figures the session copied as expected_qty when it was created.
function onHandSql(branchId) {
  return {
    sql: `CASE WHEN ci.bin_id IS NOT NULL
      THEN COALESCE((SELECT a.quantity FROM product_bin_assignments a WHERE a.product_id = ci.product_id AND a.bin_id = ci.bin_id ORDER BY a.id LIMIT 1), 0)
      ELSE ${branchId
        ? 'COALESCE((SELECT bi.stock_qty FROM branch_inventory bi WHERE bi.product_id = ci.product_id AND bi.branch_id = ?), 0)'
        : 'COALESCE((SELECT p.stock_qty FROM products p WHERE p.id = ci.product_id), 0)'} END`,
    args: branchId ? [branchId] : [],
  };
}

// Recomputes counted_qty/variance for the given lines from the session's
// active uploads, in upload order: 'replace' sets the count, 'add' adds to it.
// A line no active upload touches goes back to uncounted. The variance is
// measured against the on-hand recorded by the latest active upload touching
// the line (expected_at_count), so stock that moved between creating the
// session and counting isn't counted as a variance. Uploads saved before
// snapshots existed fall back to expected_qty.
async function replayCounts(tx, sessionId, itemIds) {
  const ids = [...new Set(itemIds.map(Number))];
  const counts = new Map(ids.map(id => [id, null]));
  const snaps = new Map(ids.map(id => [id, null]));
  for (const part of chunks(ids)) {
    const { rows } = await tx.execute({ sql: `SELECT l.item_id, l.qty, l.stock_snapshot, u.mode FROM cycle_count_upload_lines l JOIN cycle_count_uploads u ON u.id = l.upload_id
      WHERE u.session_id = ? AND u.undone_at IS NULL AND l.item_id IN (${part.map(() => '?').join(',')}) ORDER BY u.id, l.id`, args: [sessionId, ...part] });
    for (const r of rows) {
      const id = Number(r.item_id), cur = counts.get(id);
      counts.set(id, r.mode === 'add' ? (cur || 0) + Number(r.qty) : Number(r.qty));
      snaps.set(id, r.stock_snapshot == null ? null : Number(r.stock_snapshot));
    }
  }
  for (const part of chunks(ids)) {
    await tx.batch(part.map(id => {
      const c = counts.get(id), snap = c == null ? null : snaps.get(id);
      return { sql: 'UPDATE cycle_count_items SET counted_qty = ?, expected_at_count = ?, variance = CASE WHEN ? IS NULL THEN 0 ELSE ? - COALESCE(?, expected_qty) END WHERE id = ? AND session_id = ?', args: [c, snap, c, c, snap, id, sessionId] };
    }));
  }
}

// snapshot: record each line's on-hand now (false for the baseline of counts
// typed in before uploads were tracked — when they were taken isn't known).
async function insertUpload(tx, { sessionId, branchId, deviceLabel, fileName, mode, contentHash, lines, employeeId, snapshot = true }) {
  const totalQty = lines.reduce((s, [, q]) => s + q, 0);
  const r = await tx.execute({ sql: 'INSERT INTO cycle_count_uploads (session_id, device_label, file_name, mode, content_hash, line_count, total_qty, employee_id) VALUES (?,?,?,?,?,?,?,?)',
    args: [sessionId, deviceLabel, fileName, mode, contentHash, lines.length, totalQty, employeeId] });
  const uploadId = Number(r.lastInsertRowid);
  for (const part of chunks(lines)) {
    await tx.batch(part.map(([itemId, qty]) => ({ sql: 'INSERT INTO cycle_count_upload_lines (upload_id, item_id, qty) VALUES (?,?,?)', args: [uploadId, itemId, qty] })));
  }
  if (snapshot) {
    const oh = onHandSql(branchId);
    await tx.execute({ sql: `UPDATE cycle_count_upload_lines SET stock_snapshot = (SELECT ${oh.sql} FROM cycle_count_items ci WHERE ci.id = cycle_count_upload_lines.item_id)
      WHERE upload_id = ?`, args: [...oh.args, uploadId] });
  }
  return uploadId;
}

// Import counted quantities. Body: { rows: [{ item_id?, sku?, barcode?,
// bin_code?, counted_qty, line? }], mode: 'add'|'replace', device_label,
// file_name, dry_run?, allow_duplicate? }. The older { items: [{ item_id,
// counted_qty }] } shape is still accepted. dry_run returns the match summary
// without saving, which the import screen shows before the user confirms.
// skip_zeros leaves out lines the file totals to 0 (they stay uncounted): some
// scanner apps write 0 against every item nobody scanned. The import screen
// sends it unless the user says the zeros were really counted.
router.post('/cycle-counts/:id/import', requirePermission('cycle-counts'), async (req, res) => {
  try {
    const sessionId = Number(req.params.id);
    const { rows: [session] } = await db.execute({ sql: 'SELECT * FROM cycle_count_sessions WHERE id = ?', args: [sessionId] });
    if (!session) return res.status(404).json({ error: 'Not found' });
    if (session.status === 'committed') return res.status(400).json({ error: 'Session already committed' });

    const rows = req.body.rows || req.body.items;
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'No items provided' });
    const mode = req.body.mode === 'add' ? 'add' : 'replace';
    const deviceLabel = String(req.body.device_label || '').trim().slice(0, 100) || null;
    const fileName = String(req.body.file_name || '').trim().slice(0, 255) || null;

    const { rows: items } = await db.execute({ sql: 'SELECT ci.id, ci.sku, ci.product_name, ci.bin_code, p.barcode FROM cycle_count_items ci LEFT JOIN products p ON p.id = ci.product_id WHERE ci.session_id = ?', args: [sessionId] });
    const { totals, unmatched, skipped, matchedRows } = matchCountRows(items, rows);
    const zeroIds = new Set([...totals].filter(([, q]) => q === 0).map(([id]) => id));
    const skipZeros = !!req.body.skip_zeros;
    const lines = [...totals].filter(([id]) => !skipZeros || !zeroIds.has(id)).sort((a, b) => a[0] - b[0]);
    // Zero lines the system has stock for: the ones a wrong 0 would wipe out.
    let zeroWithStock = [];
    if (req.body.dry_run && zeroIds.size) {
      const oh = onHandSql(session.branch_id);
      const { rows: onHand } = await db.execute({ sql: `SELECT ci.id, ${oh.sql} AS on_hand FROM cycle_count_items ci WHERE ci.session_id = ?`, args: [...oh.args, sessionId] });
      const qtyById = new Map(onHand.map(r => [Number(r.id), Number(r.on_hand)]));
      zeroWithStock = items.filter(i => zeroIds.has(Number(i.id)) && qtyById.get(Number(i.id)) > 0)
        .map(i => ({ sku: i.sku, product_name: i.product_name, bin_code: i.bin_code, on_hand: qtyById.get(Number(i.id)) }));
    }
    const contentHash = crypto.createHash('sha256').update(lines.map(([id, q]) => `${id}:${q}`).join(',')).digest('hex');
    let duplicateOf = null;
    if (lines.length) {
      const { rows: [dup] } = await db.execute({ sql: 'SELECT id, device_label, file_name, created_at FROM cycle_count_uploads WHERE session_id = ? AND content_hash = ? AND undone_at IS NULL ORDER BY id DESC LIMIT 1', args: [sessionId, contentHash] });
      duplicateOf = dup || null;
    }
    const summary = { mode, matched_rows: matchedRows, matched_items: lines.length, total_qty: lines.reduce((s, [, q]) => s + q, 0), skipped_blank: skipped, zero_items: zeroIds.size, zero_with_stock: zeroWithStock, zeros_skipped: skipZeros ? zeroIds.size : 0, unmatched, duplicate_of: duplicateOf };
    if (req.body.dry_run) return res.json(summary);
    if (!lines.length) return res.status(400).json({ ...summary, error: skipZeros && zeroIds.size ? 'Every matched item in the file is 0, and zeros are being skipped' : unmatched.length ? `None of the rows matched this count session (${unmatched.length} unmatched)` : 'No counts entered' });
    // Adding the same file twice would double every count in it.
    if (mode === 'add' && duplicateOf && !req.body.allow_duplicate) {
      return res.status(409).json({ ...summary, error: `These counts are identical to upload #${duplicateOf.id}${duplicateOf.device_label ? ` (${duplicateOf.device_label})` : ''} — adding them again would double them` });
    }

    const tx = await db.transaction('write');
    let committed = false, uploadId;
    try {
      const { rows: [cur] } = await tx.execute({ sql: 'SELECT status FROM cycle_count_sessions WHERE id = ?', args: [sessionId] });
      if (cur.status === 'committed') throw new Error('Session already committed');
      // Counts entered before uploads were tracked have no lines to replay
      // from, so keep them as a baseline upload rather than lose them.
      const { rows: [{ n }] } = await tx.execute({ sql: 'SELECT COUNT(*) AS n FROM cycle_count_uploads WHERE session_id = ?', args: [sessionId] });
      if (!Number(n)) {
        const { rows: prior } = await tx.execute({ sql: 'SELECT id, counted_qty FROM cycle_count_items WHERE session_id = ? AND counted_qty IS NOT NULL', args: [sessionId] });
        if (prior.length) {
          await insertUpload(tx, { sessionId, branchId: session.branch_id, deviceLabel: 'Counts entered earlier', fileName: null, mode: 'replace', contentHash: null, snapshot: false,
            lines: prior.map(p => [Number(p.id), Number(p.counted_qty)]), employeeId: null });
        }
      }
      uploadId = await insertUpload(tx, { sessionId, branchId: session.branch_id, deviceLabel, fileName, mode, contentHash, lines, employeeId: req.employee?.id || null });
      await replayCounts(tx, sessionId, lines.map(([id]) => id));
      await tx.execute({ sql: "UPDATE cycle_count_sessions SET status = 'review' WHERE id = ? AND status != 'committed'", args: [sessionId] });
      await tx.commit();
      committed = true;
    } catch(e) {
      if (!committed) await tx.rollback();
      return res.status(committed ? 500 : 400).json({ error: e.message });
    }

    const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM cycle_count_sessions WHERE id = ?', args: [sessionId] });
    const { rows: updatedItems } = await db.execute({ sql: 'SELECT * FROM cycle_count_items WHERE session_id = ? ORDER BY bin_code, product_name', args: [sessionId] });
    updated.items = updatedItems;
    res.json({ ...updated, ...summary, upload_id: uploadId });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Undo one upload: its lines stop counting and the items it touched are
// replayed from whatever uploads remain.
router.post('/cycle-counts/:id/uploads/:uploadId/undo', requirePermission('cycle-counts'), async (req, res) => {
  try {
    const sessionId = Number(req.params.id), uploadId = Number(req.params.uploadId);
    const tx = await db.transaction('write');
    let committed = false;
    try {
      const { rows: [session] } = await tx.execute({ sql: 'SELECT status FROM cycle_count_sessions WHERE id = ?', args: [sessionId] });
      if (!session) throw new Error('Not found');
      if (session.status === 'committed') throw new Error('Session already committed');
      const r = await tx.execute({ sql: 'UPDATE cycle_count_uploads SET undone_at = CURRENT_TIMESTAMP, undone_by = ? WHERE id = ? AND session_id = ? AND undone_at IS NULL', args: [req.employee?.id || null, uploadId, sessionId] });
      if (!r.rowsAffected) throw new Error('Upload not found or already undone');
      const { rows: lines } = await tx.execute({ sql: 'SELECT item_id FROM cycle_count_upload_lines WHERE upload_id = ?', args: [uploadId] });
      await replayCounts(tx, sessionId, lines.map(l => l.item_id));
      await tx.commit();
      committed = true;
    } catch(e) {
      if (!committed) await tx.rollback();
      return res.status(committed ? 500 : 400).json({ error: e.message });
    }
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Commit adjustments to inventory. { zero_uncounted: true } first records
// every line nobody counted as 0 — for a full count, where anything not
// scanned wasn't found.
router.patch('/cycle-counts/:id/commit', requirePermission('cycle-counts'), async (req, res) => {
  try {
    const { rows: [session] } = await db.execute({ sql: 'SELECT * FROM cycle_count_sessions WHERE id = ?', args: [req.params.id] });
    if (!session) return res.status(404).json({ error: 'Not found' });
    if (session.status === 'committed') return res.status(400).json({ error: 'Already committed' });

    const tx = await db.transaction('write');
    let committed = false;
    try {
      // Claim the session inside the transaction so two people pressing
      // Commit at once can't apply the variances twice.
      const claim = await tx.execute({ sql: "UPDATE cycle_count_sessions SET status = 'committed', committed_at = CURRENT_TIMESTAMP WHERE id = ? AND status != 'committed'", args: [session.id] });
      if (!claim.rowsAffected) throw new Error('Already committed');
      if (req.body?.zero_uncounted) {
        // Not found = 0 now, so the variance is against today's on-hand.
        const oh = onHandSql(session.branch_id);
        await tx.execute({ sql: `UPDATE cycle_count_items AS ci SET counted_qty = 0, expected_at_count = ${oh.sql}, variance = -(${oh.sql})
          WHERE ci.session_id = ? AND ci.counted_qty IS NULL`, args: [...oh.args, ...oh.args, session.id] });
      }
      const { rows: varItems } = await tx.execute({ sql: 'SELECT * FROM cycle_count_items WHERE session_id = ? AND counted_qty IS NOT NULL AND variance != 0', args: [session.id] });
      const stmts = [];
      for (const item of varItems) {
        if (!item.product_id) continue;
        stmts.push({ sql: 'UPDATE products SET stock_qty = stock_qty + ? WHERE id = ?', args: [item.variance, item.product_id] });
        // Every figure moves by the variance (counted − on-hand when counted)
        // rather than being set to the count, so stock sold, received or
        // transferred after the count stays in it.
        if (item.bin_id) {
          stmts.push({ sql: 'UPDATE product_bin_assignments SET quantity = MAX(0, quantity + ?), updated_at = CURRENT_TIMESTAMP WHERE product_id = ? AND bin_id = ?', args: [item.variance, item.product_id, item.bin_id] });
        }
        if (session.branch_id) {
          stmts.push({ sql: `INSERT INTO branch_inventory (product_id, branch_id, stock_qty, min_stock, updated_at)
            VALUES (?, ?, ?, (SELECT min_stock FROM products WHERE id=?), CURRENT_TIMESTAMP)
            ON CONFLICT(product_id, branch_id) DO UPDATE SET stock_qty = stock_qty + ?, updated_at = CURRENT_TIMESTAMP`, args: [item.product_id, session.branch_id, item.variance, item.product_id, item.variance] });
        }
        stmts.push({ sql: 'INSERT INTO stock_movements (product_id, branch_id, quantity_change, type, reference, reason) VALUES (?,?,?,?,?,?)', args: [item.product_id, session.branch_id || null, item.variance, 'adjustment', session.session_number, `Cycle count variance (on hand ${item.expected_at_count ?? item.expected_qty} when counted, counted ${item.counted_qty})`] });
      }
      // Batched: an initial count can put a variance on every line, and one
      // round trip per statement is slow against a remote database.
      for (const part of chunks(stmts)) await tx.batch(part);
      // Stock receipts follow the count (lib/stockLots.js): a shortfall comes
      // off Total Tools-owned stock first; any supplier-owned stock it reaches
      // is logged as a count discrepancy for the month-end reconciliation.
      if (session.branch_id) for (const item of varItems) if (item.product_id) await syncToBranch(tx, { product_id: item.product_id, branch_id: session.branch_id, kind: 'count', reference: session.session_number });
      await tx.commit();
      committed = true;
    } catch(e) {
      if (!committed) await tx.rollback();
      return res.status(committed ? 500 : 400).json({ error: e.message });
    }

    const { rows: [updated] } = await db.execute({ sql: 'SELECT * FROM cycle_count_sessions WHERE id = ?', args: [req.params.id] });
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
