// Freight forwarding on a PO: what the forwarder / buying agent bought and
// shipped per line, and what they spent (all USD). Used by their own login
// (routes/forwarder.js) and by staff on the PO (routes/purchase-orders.js).
const { db } = require('../database');
const { round2 } = require('./payables');
const { getSetting } = require('./settings');
const { storeToday } = require('./storeTime');

const round3 = n => Math.round((Number(n) || 0) * 1000) / 1000;
// What the part of a line not bought yet is.
const REST_STATUSES = ['pending', 'outstanding', 'unavailable'];
const FORWARD_STATUSES = ['pending', 'outstanding', 'unavailable', 'part_purchased', 'purchased', 'part_forwarded', 'forwarded'];
const ENTRY_KINDS = ['purchase_extra', 'supplier_payment', 'freight', 'agent_fee'];
const KIND_LABELS = { purchase_extra: 'other purchase cost', supplier_payment: 'supplier payment', freight: 'freight charge', agent_fee: 'agent fee' };

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

// The one outside party on a PO: the forwarder it's assigned to, else the
// supplier it's made out to. A supplier doesn't see a PO someone else is buying.
const partyOf = po => po.forwarder_id || po.supplier_id || null;
const PARTY_SQL = 'COALESCE(po.forwarder_id, po.supplier_id)';
// Only once approved here. A PO cancelled after approval stays visible, so
// they know to stop.
const VISIBLE_SQL = "(po.status IN ('approved','partial','received') OR (po.status = 'cancelled' AND po.approved_at IS NOT NULL))";

// Substitutes are lines added at receiving, never ordered from the forwarder.
// A line closed down to nothing is out too.
const LINES_SQL = 'SELECT * FROM purchase_order_items WHERE po_id = ? AND substitute_for_item_id IS NULL AND (quantity_ordered > 0 OR COALESCE(fwd_qty_purchased, 0) > 0) ORDER BY id';

// Quantities of a line. Staff can close part of it short afterwards, so more
// may have been bought than is still ordered.
function lineQty(i) {
  const ordered = round3(i.quantity_ordered), purchased = round3(i.fwd_qty_purchased), shipped = round3(i.fwd_qty_shipped);
  return { ordered, purchased, shipped, rest: Math.max(0, round3(ordered - purchased)), rest_status: REST_STATUSES.includes(i.fwd_rest_status) ? i.fwd_rest_status : 'pending' };
}

function summarize(lines) {
  const s = { ordered: 0, purchased: 0, shipped: 0, pending: 0, outstanding: 0, unavailable: 0 };
  for (const l of lines) {
    const q = lineQty(l);
    s.ordered += q.ordered; s.purchased += q.purchased; s.shipped += q.shipped; s[q.rest_status] += q.rest;
  }
  for (const k of Object.keys(s)) s[k] = round3(s[k]);
  const open = s.pending + s.outstanding > 0;
  s.status = s.shipped > 0 ? (open || s.shipped < s.purchased ? 'part_forwarded' : 'forwarded')
    : s.purchased > 0 ? (open ? 'part_purchased' : 'purchased')
    : s.outstanding > 0 ? 'outstanding'
    : s.unavailable > 0 && !s.pending ? 'unavailable' : 'pending';
  return s;
}

// Rewrites purchase_orders.freight_status (what the lists show and filter on)
// from the lines, and stamps the day it was all shipped.
async function refreshForwardStatus(tx, poId) {
  const { rows } = await tx.execute({ sql: LINES_SQL, args: [poId] });
  const s = summarize(rows);
  await tx.execute({
    sql: `UPDATE purchase_orders SET freight_status = ?, freight_forwarded_at = CASE WHEN ? = 'forwarded' THEN COALESCE(freight_forwarded_at, ?) ELSE NULL END WHERE id = ?`,
    args: [s.status, s.status, new Date().toISOString(), poId],
  });
  return s;
}

async function log(tx, po, employeeId, detail) {
  await tx.execute({ sql: 'INSERT INTO po_forwarder_log (po_id, employee_id, detail) VALUES (?,?,?)', args: [po.id, employeeId ?? null, String(detail).slice(0, 1000)] });
}

async function inTx(fn) {
  const tx = await db.transaction('write');
  let committed = false;
  try {
    const out = await fn(tx);
    await tx.commit();
    committed = true;
    return out;
  } catch (e) {
    if (!committed) await tx.rollback();
    throw e;
  }
}

const assertOpen = po => {
  if (!['approved', 'partial', 'received'].includes(po.status)) throw bad(po.status === 'cancelled' ? 'This PO has been cancelled' : 'The PO has to be approved first');
};

// lines: [{ id, purchased, shipped, rest_status, unit_cost, note }] — a field left out keeps its value.
async function saveLines(po, lines, employeeId) {
  assertOpen(po);
  if (!Array.isArray(lines) || !lines.length) throw bad('Nothing to update');
  return inTx(async tx => {
    const { rows } = await tx.execute({ sql: LINES_SQL, args: [po.id] });
    const changes = [];
    for (const l of lines) {
      const cur = rows.find(r => r.id === Number(l.id));
      if (!cur) throw bad('That line is not on this PO');
      const was = lineQty(cur), name = cur.product_name;
      const qty = (v, old, what) => {
        if (v === undefined) return old;
        const n = v === '' || v === null ? 0 : Number(v);
        if (!Number.isFinite(n) || n < 0) throw bad(`Enter a valid ${what} quantity for "${name}"`);
        return round3(n);
      };
      const purchased = qty(l.purchased, was.purchased, 'purchased'), shipped = qty(l.shipped, was.shipped, 'shipped');
      if (purchased > Math.max(was.ordered, was.purchased)) throw bad(`Only ${was.ordered} of "${name}" was ordered`);
      if (shipped > purchased) throw bad(`"${name}": ${shipped} shipped is more than the ${purchased} purchased`);
      const rest = l.rest_status === undefined ? was.rest_status : l.rest_status;
      if (!REST_STATUSES.includes(rest)) throw bad('Choose Pending, Outstanding or Unavailable');
      let cost = cur.fwd_unit_cost;
      if (l.unit_cost !== undefined) {
        cost = l.unit_cost === '' || l.unit_cost === null ? null : Number(l.unit_cost);
        if (cost !== null && !(Number.isFinite(cost) && cost >= 0)) throw bad(`Enter a valid actual cost for "${name}"`);
        if (cost !== null) cost = Math.round(cost * 10000) / 10000;
      }
      const note = l.note === undefined ? cur.fwd_note : (String(l.note || '').trim().slice(0, 500) || null);
      const diff = [];
      if (purchased !== was.purchased) diff.push(`purchased ${was.purchased} → ${purchased}`);
      if (shipped !== was.shipped) diff.push(`shipped ${was.shipped} → ${shipped}`);
      if (rest !== was.rest_status && round3(was.ordered - purchased) > 0) diff.push(`rest ${was.rest_status} → ${rest}`);
      if ((cost ?? null) !== (cur.fwd_unit_cost ?? null)) diff.push(`actual cost ${cur.fwd_unit_cost ?? '—'} → ${cost ?? '—'} USD`);
      if ((note || null) !== (cur.fwd_note || null)) diff.push(note ? `note "${note}"` : 'note removed');
      if (!diff.length) continue;
      await tx.execute({ sql: 'UPDATE purchase_order_items SET fwd_qty_purchased = ?, fwd_qty_shipped = ?, fwd_rest_status = ?, fwd_unit_cost = ?, fwd_note = ? WHERE id = ?', args: [purchased, shipped, rest, cost, note, cur.id] });
      changes.push(`${name}: ${diff.join(', ')}`);
    }
    for (const c of changes) await log(tx, po, employeeId, c);
    return refreshForwardStatus(tx, po.id);
  });
}

// One status for the whole PO: Purchased buys the rest of every line not
// marked unavailable, Forwarded ships everything bought, the others describe
// what hasn't been bought.
async function setStatus(po, status, employeeId) {
  assertOpen(po);
  if (!['purchased', 'forwarded', ...REST_STATUSES].includes(status)) throw bad('Invalid freight status');
  return inTx(async tx => {
    const { rows } = await tx.execute({ sql: LINES_SQL, args: [po.id] });
    let n = 0;
    for (const r of rows) {
      const q = lineQty(r);
      if (status === 'forwarded') {
        if (!(q.purchased > q.shipped)) continue;
        await tx.execute({ sql: 'UPDATE purchase_order_items SET fwd_qty_shipped = fwd_qty_purchased WHERE id = ?', args: [r.id] });
      } else if (status === 'purchased') {
        if (!q.rest || q.rest_status === 'unavailable') continue;
        await tx.execute({ sql: 'UPDATE purchase_order_items SET fwd_qty_purchased = quantity_ordered WHERE id = ?', args: [r.id] });
      } else {
        if (!q.rest || q.rest_status === status) continue;
        await tx.execute({ sql: 'UPDATE purchase_order_items SET fwd_rest_status = ? WHERE id = ?', args: [status, r.id] });
      }
      n++;
    }
    if (!n) throw bad(status === 'forwarded' ? 'Nothing purchased is waiting to be shipped. Mark what was purchased first.' : 'Nothing on this PO to change to that status');
    await log(tx, po, employeeId, `Marked ${status === 'forwarded' ? 'forwarded (shipped)' : status} on ${n} line${n === 1 ? '' : 's'}`);
    return refreshForwardStatus(tx, po.id);
  });
}

// Vendor order #, tracking # and the notes both sides see.
async function saveDetails(po, body, employeeId) {
  const FIELDS = { vendor_order_number: 'vendor order #', freight_tracking_number: 'tracking #', freight_notes: 'notes' };
  const set = Object.keys(FIELDS).filter(k => body[k] !== undefined).map(k => [k, String(body[k] || '').trim().slice(0, k === 'freight_notes' ? 2000 : 200) || null]).filter(([k, v]) => v !== (po[k] || null));
  if (!set.length) return;
  await inTx(async tx => {
    await tx.execute({ sql: `UPDATE purchase_orders SET ${set.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`, args: [...set.map(([, v]) => v), po.id] });
    for (const [k, v] of set) await log(tx, po, employeeId, v ? `${FIELDS[k]}: ${v}` : `${FIELDS[k]} removed`);
  });
}

function entryFields(body) {
  if (!ENTRY_KINDS.includes(body.kind)) throw bad('Choose what the amount is for');
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || round2(amount) <= 0) throw bad('Enter an amount in USD above 0');
  const day = String(body.entry_date || '').trim() || storeToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) throw bad('Enter a valid date');
  const text = (k, n) => String(body[k] || '').trim().slice(0, n) || null;
  return { kind: body.kind, entry_date: day, amount: round2(amount), payee: text('payee', 200), method: text('method', 60), reference: text('reference', 120), note: text('note', 500) };
}
const money = n => `USD ${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const entryText = e => [KIND_LABELS[e.kind], money(e.amount), e.payee, e.reference].filter(Boolean).join(', ');

async function addEntry(po, body, employeeId) {
  if (!po.approved_at && !['approved', 'partial', 'received'].includes(po.status)) throw bad('The PO has to be approved first');
  const f = entryFields(body);
  await inTx(async tx => {
    await tx.execute({
      sql: 'INSERT INTO po_forwarder_entries (po_id, supplier_id, kind, entry_date, amount, payee, method, reference, note, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
      args: [po.id, partyOf(po), f.kind, f.entry_date, f.amount, f.payee, f.method, f.reference, f.note, employeeId ?? null],
    });
    await log(tx, po, employeeId, `Added ${entryText(f)}`);
  });
}

// partyId (their own login): only entries recorded for them.
async function loadEntry(tx, po, id, partyId) {
  const { rows: [e] } = await tx.execute({ sql: 'SELECT * FROM po_forwarder_entries WHERE id = ? AND po_id = ? AND voided_at IS NULL', args: [id, po.id] });
  if (!e || (partyId && e.supplier_id !== partyId)) throw bad('Entry not found', 404);
  return e;
}
async function updateEntry(po, id, body, employeeId, partyId) {
  const f = entryFields(body);
  await inTx(async tx => {
    const old = await loadEntry(tx, po, id, partyId);
    await tx.execute({
      sql: 'UPDATE po_forwarder_entries SET kind = ?, entry_date = ?, amount = ?, payee = ?, method = ?, reference = ?, note = ? WHERE id = ?',
      args: [f.kind, f.entry_date, f.amount, f.payee, f.method, f.reference, f.note, old.id],
    });
    await log(tx, po, employeeId, `Changed ${entryText(old)} to ${entryText(f)}`);
  });
}
// Kept, marked removed: these are figures we may be billed on.
async function removeEntry(po, id, employeeId, partyId) {
  await inTx(async tx => {
    const old = await loadEntry(tx, po, id, partyId);
    await tx.execute({ sql: 'UPDATE po_forwarder_entries SET voided_at = CURRENT_TIMESTAMP, voided_by = ? WHERE id = ?', args: [employeeId ?? null, old.id] });
    await log(tx, po, employeeId, `Removed ${entryText(old)}`);
  });
}

// Everything the forwarding screen shows, field by field: internal notes,
// selling prices, our base-currency costs and the quotes / work orders behind a
// line are never in it, as an outside login reads it. partyId = that login's
// supplier (only their entries and documents); staff also get the USD rate and
// the change log.
async function forwardingDetail(poId, { partyId = null } = {}) {
  const { rows: [po] } = await db.execute({
    sql: `SELECT po.*, s.name AS supplier_name, f.name AS forwarder_name, b.name AS branch_name
          FROM purchase_orders po LEFT JOIN suppliers s ON s.id = po.supplier_id LEFT JOIN suppliers f ON f.id = po.forwarder_id LEFT JOIN branches b ON b.id = po.branch_id WHERE po.id = ?`,
    args: [poId],
  });
  if (!po) throw bad('Not found', 404);
  const own = partyId ? ' AND x.supplier_id = ?' : '';
  const [{ rows: items }, { rows: entries }, { rows: attachments }, base] = await Promise.all([
    db.execute({ sql: LINES_SQL, args: [po.id] }),
    db.execute({
      sql: `SELECT x.id, x.kind, x.entry_date, x.amount, x.payee, x.method, x.reference, x.note, x.created_at, e.first_name || ' ' || e.last_name AS created_by_name
            FROM po_forwarder_entries x LEFT JOIN employees e ON e.id = x.created_by WHERE x.po_id = ? AND x.voided_at IS NULL${own} ORDER BY x.entry_date, x.id`,
      args: partyId ? [po.id, partyId] : [po.id],
    }),
    db.execute({ sql: `SELECT id, document_type, original_name, mime_type, file_size, uploaded_at FROM po_attachments WHERE po_id = ? AND forwarder_supplier_id ${partyId ? '= ?' : 'IS NOT NULL'} ORDER BY id DESC`, args: partyId ? [po.id, partyId] : [po.id] }),
    getSetting('currency', 'USD'),
  ]);
  const lines = items.map(i => {
    const q = lineQty(i);
    return {
      id: i.id, product_name: i.product_name, sku: i.sku, item_type: i.item_type, purchase_unit: i.purchase_unit, units_per: i.units_per, notes: i.notes, product_url: i.product_url,
      quantity_ordered: q.ordered, quantity_received: i.quantity_received || 0, unit_cost: i.unit_cost,
      purchased: q.purchased, shipped: q.shipped, rest: q.rest, rest_status: q.rest_status, actual_cost: i.fwd_unit_cost, note: i.fwd_note,
    };
  });
  const sum = kind => round2(entries.filter(e => e.kind === kind).reduce((t, e) => t + Number(e.amount), 0));
  const goods = round2(lines.reduce((t, l) => t + l.purchased * (Number(l.actual_cost) || 0), 0));
  const totals = { goods, purchase_extra: sum('purchase_extra'), supplier_payment: sum('supplier_payment'), freight: sum('freight'), agent_fee: sum('agent_fee') };
  totals.purchases = round2(totals.goods + totals.purchase_extra);
  totals.total = round2(totals.purchases + totals.freight + totals.agent_fee);
  totals.unpaid = round2(totals.purchases - totals.supplier_payment);
  totals.uncosted = lines.filter(l => l.purchased > 0 && l.actual_cost == null).length;
  const out = {
    id: po.id, po_number: po.po_number, status: po.status, supplier_name: po.supplier_name, branch_name: po.branch_name, created_at: po.created_at, approved_at: po.approved_at,
    expected_date: po.expected_date, notes: po.notes, vendor_order_number: po.vendor_order_number, currency: po.currency || String(base).toUpperCase(), total: po.total,
    freight_tracking_number: po.freight_tracking_number, freight_notes: po.freight_notes, freight_forwarded_at: po.freight_forwarded_at,
    lines, summary: summarize(items), entries, totals, attachments,
  };
  if (partyId) return out;
  const { base: baseCode, rates } = await require('./drawerReport').currencySettings(db);
  const { rows: history } = await db.execute({ sql: `SELECT l.id, l.detail, l.created_at, e.first_name || ' ' || e.last_name AS employee_name FROM po_forwarder_log l LEFT JOIN employees e ON e.id = l.employee_id WHERE l.po_id = ? ORDER BY l.id DESC LIMIT 200`, args: [po.id] });
  return { ...out, forwarder_id: po.forwarder_id, forwarder_name: po.forwarder_name, base_currency: baseCode, usd_rate: String(baseCode).toUpperCase() === 'USD' ? 1 : rates.USD?.base_per_unit || null, po_rate: po.currency ? po.exchange_rate : 1, history };
}

// What outside logins changed lately, newest PO first: the purchasing team's
// notice (App._pollForwarderUpdates). Staff's own changes aren't in it.
async function forwarderUpdates() {
  const { rows } = await db.execute({
    sql: `SELECT l.id, l.po_id, l.detail, l.created_at, po.po_number, po.freight_status, s.name AS forwarder_name
          FROM po_forwarder_log l JOIN employees e ON e.id = l.employee_id AND e.portal_supplier_id IS NOT NULL
          JOIN purchase_orders po ON po.id = l.po_id JOIN suppliers s ON s.id = e.portal_supplier_id
          WHERE l.created_at >= datetime('now', '-14 days') ORDER BY l.id DESC LIMIT 1000`,
    args: [],
  });
  const byPo = new Map();
  for (const r of rows) {
    if (!byPo.has(r.po_id)) byPo.set(r.po_id, { po_id: r.po_id, po_number: r.po_number, freight_status: r.freight_status, forwarder_name: r.forwarder_name, last_id: r.id, last_at: r.created_at, changes: [] });
    byPo.get(r.po_id).changes.push({ id: r.id, detail: r.detail });
  }
  return [...byPo.values()];
}

// The write routes both routers share. load(req) finds the PO this caller may
// act on (or throws); party(req) is their own supplier id, null for staff.
function forwardingRoutes(router, base, { load, party }) {
  const act = fn => async (req, res) => {
    try {
      const po = await load(req);
      await fn(po, req, req.employee?.id, party(req));
      res.json(await forwardingDetail(po.id, { partyId: party(req) }));
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  };
  router.get(base, act(async () => {}));
  router.patch(`${base}/lines`, act((po, req, me) => saveLines(po, req.body.lines, me)));
  router.post(`${base}/status`, act((po, req, me) => setStatus(po, req.body.status, me)));
  router.patch(`${base}/details`, act((po, req, me) => saveDetails(po, req.body, me)));
  router.post(`${base}/entries`, act((po, req, me) => addEntry(po, req.body, me)));
  router.put(`${base}/entries/:eid`, act((po, req, me, partyId) => updateEntry(po, req.params.eid, req.body, me, partyId)));
  router.delete(`${base}/entries/:eid`, act((po, req, me, partyId) => removeEntry(po, req.params.eid, me, partyId)));
}

module.exports = { FORWARD_STATUSES, PARTY_SQL, VISIBLE_SQL, partyOf, summarize, refreshForwardStatus, forwardingDetail, forwardingRoutes, forwarderUpdates, inTx, log };
