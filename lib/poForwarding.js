// Freight forwarding on a PO: what the forwarder / buying agent bought and
// shipped per line, and what they spent (all USD). Used by their own login
// (routes/forwarder.js) and by staff on the PO (routes/purchase-orders.js).
const { db } = require('../database');
const { round2 } = require('./payables');
const { getSetting } = require('./settings');
const { storeToday, storeDay, storeOffsetModifier } = require('./storeTime');
const { toCsv, toXlsx } = require('./spreadsheet');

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

const SOURCES_SQL = 'SELECT * FROM po_item_sources WHERE po_id = ? ORDER BY id';
const restStatus = v => (REST_STATUSES.includes(v) ? v : 'pending');

// What has to be paid for: whole packs, single items as they are.
const packsOf = (qty, size) => (size > 1 ? Math.ceil(Math.round((qty / size) * 1e6) / 1e6) : qty);
const sourceCost = s => packsOf(s.purchased, s.pack_size) * (Number(s.actual_cost) || 0);

// Where a line is bought. A line never split has no rows yet and is one source
// (id 0) read from its fwd_ columns. What's still to buy always follows the
// quantity ordered now: staff can close part of a line short afterwards (more
// may then have been bought than is ordered) or it can go back up.
function sourcesOf(i, rows) {
  const ordered = round3(i.quantity_ordered);
  const own = rows.filter(r => r.po_item_id === i.id);
  const list = own.length
    ? own.map(r => ({ id: r.id, source: r.source, quantity: round3(r.quantity), pack_size: Number(r.pack_size) || 1, purchased: round3(r.qty_purchased), shipped: round3(r.qty_shipped), rest_status: restStatus(r.rest_status), actual_cost: r.unit_cost, order_number: r.order_number, tracking_number: r.tracking_number, note: r.note }))
    : [{ id: 0, source: null, quantity: ordered, pack_size: 1, purchased: round3(i.fwd_qty_purchased), shipped: round3(i.fwd_qty_shipped), rest_status: restStatus(i.fwd_rest_status), actual_cost: i.fwd_unit_cost, order_number: null, tracking_number: null, note: i.fwd_note }];
  let left = Math.max(0, round3(ordered - list.reduce((t, s) => t + s.purchased, 0)));
  // Unavailable ones last: they are what a close-short takes away.
  for (const s of [...list.filter(x => x.rest_status !== 'unavailable'), ...list.filter(x => x.rest_status === 'unavailable')]) {
    s.rest = Math.min(left, Math.max(0, round3(s.quantity - s.purchased)));
    left = round3(left - s.rest);
  }
  if (left) list[list.length - 1].rest = round3(list[list.length - 1].rest + left);
  for (const s of list) s.quantity = round3(s.purchased + s.rest);
  return list;
}

function summarize(items, rows) {
  const s = { ordered: 0, purchased: 0, shipped: 0, pending: 0, outstanding: 0, unavailable: 0 };
  for (const i of items) {
    s.ordered += round3(i.quantity_ordered);
    for (const x of sourcesOf(i, rows)) { s.purchased += x.purchased; s.shipped += x.shipped; s[x.rest_status] += x.rest; }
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
  const { rows: sources } = await tx.execute({ sql: SOURCES_SQL, args: [poId] });
  const s = summarize(rows, sources);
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

// Writes a line's sources. fwd_qty_purchased / fwd_qty_shipped on the line are
// kept as their totals (what deleting a PO checks); its other fwd_ columns are
// only read while it has no rows.
async function writeSources(tx, item, list, removed = []) {
  for (const id of removed) await tx.execute({ sql: 'DELETE FROM po_item_sources WHERE id = ? AND po_item_id = ?', args: [id, item.id] });
  for (const s of list) {
    const vals = [s.source, s.quantity, s.pack_size, s.purchased, s.shipped, s.rest_status, s.actual_cost ?? null, s.order_number, s.tracking_number, s.note];
    if (s.id) await tx.execute({ sql: 'UPDATE po_item_sources SET source = ?, quantity = ?, pack_size = ?, qty_purchased = ?, qty_shipped = ?, rest_status = ?, unit_cost = ?, order_number = ?, tracking_number = ?, note = ? WHERE id = ?', args: [...vals, s.id] });
    else await tx.execute({ sql: 'INSERT INTO po_item_sources (source, quantity, pack_size, qty_purchased, qty_shipped, rest_status, unit_cost, order_number, tracking_number, note, po_id, po_item_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', args: [...vals, item.po_id, item.id] });
  }
  const sum = k => round3(list.reduce((t, s) => t + s[k], 0));
  await tx.execute({ sql: 'UPDATE purchase_order_items SET fwd_qty_purchased = ?, fwd_qty_shipped = ? WHERE id = ?', args: [sum('purchased'), sum('shipped'), item.id] });
}

// One source as typed over what it was. A field left out keeps its value.
function applySource(s, e, name) {
  const qty = (v, old, what) => {
    if (v === undefined) return old;
    const n = v === '' || v === null ? 0 : Number(v);
    if (!Number.isFinite(n) || n < 0) throw bad(`Enter a valid ${what} quantity for "${name}"`);
    return round3(n);
  };
  const text = (k, n) => (e[k] === undefined ? s[k] ?? null : String(e[k] || '').trim().slice(0, n) || null);
  const out = { ...s, source: text('source', 200), order_number: text('order_number', 200), tracking_number: text('tracking_number', 200), note: text('note', 2000) };
  out.quantity = qty(e.quantity, s.quantity, 'source');
  out.purchased = qty(e.purchased, s.purchased, 'purchased');
  out.shipped = qty(e.shipped, s.shipped, 'shipped');
  if (!(out.quantity > 0) && out.quantity !== s.quantity) throw bad(`"${name}": enter how many come from ${out.source || 'each source'}, or remove that source`);
  if (e.pack_size !== undefined) {
    out.pack_size = Number(e.pack_size);
    if (!Number.isInteger(out.pack_size) || out.pack_size < 1) throw bad(`Enter how many are in a pack for "${name}"`);
  }
  if (e.rest_status !== undefined) out.rest_status = e.rest_status;
  if (!REST_STATUSES.includes(out.rest_status)) throw bad('Choose Pending, Outstanding or Unavailable');
  if (e.unit_cost !== undefined) {
    const cost = e.unit_cost === '' || e.unit_cost === null ? null : Number(e.unit_cost);
    if (cost !== null && !(Number.isFinite(cost) && cost >= 0)) throw bad(`Enter a valid cost for "${name}"`);
    out.actual_cost = cost === null ? null : Math.round(cost * 10000) / 10000;
  }
  return out;
}

function sourceDiff(was, s) {
  const d = [];
  if (s.source !== (was.source || null)) d.push(s.source ? `from ${s.source}` : 'source name removed');
  if (s.quantity !== was.quantity) d.push(`quantity ${was.quantity} → ${s.quantity}`);
  if (s.pack_size !== was.pack_size) d.push(s.pack_size > 1 ? `packs of ${s.pack_size}` : 'single items');
  if (s.purchased !== was.purchased) d.push(`purchased ${was.purchased} → ${s.purchased}`);
  if (s.shipped !== was.shipped) d.push(`shipped ${was.shipped} → ${s.shipped}`);
  if (s.rest_status !== was.rest_status && round3(s.quantity - s.purchased) > 0) d.push(`rest ${was.rest_status} → ${s.rest_status}`);
  if ((s.actual_cost ?? null) !== (was.actual_cost ?? null)) d.push(`cost ${was.actual_cost ?? '—'} → ${s.actual_cost ?? '—'} USD${s.pack_size > 1 ? ' a pack' : ''}`);
  for (const [k, label] of [['order_number', 'order #'], ['tracking_number', 'tracking #'], ['note', 'note']]) if (s[k] !== (was[k] || null)) d.push(s[k] ? `${label} "${s[k]}"` : `${label} removed`);
  return d;
}

// lines: [{ id, sources: [{ id, source, quantity, pack_size, purchased, shipped,
// rest_status, unit_cost, order_number, tracking_number, note }], removed: [source id] }].
// A source with no id is new; id 0 is the one a line never split starts with.
// A line that isn't split can also be sent with those fields on the line itself.
// Anything ordered that the sources leave over becomes a source of its own.
async function saveLines(po, lines, employeeId) {
  assertOpen(po);
  if (!Array.isArray(lines) || !lines.length) throw bad('Nothing to update');
  return inTx(async tx => {
    const { rows } = await tx.execute({ sql: LINES_SQL, args: [po.id] });
    const { rows: srcRows } = await tx.execute({ sql: SOURCES_SQL, args: [po.id] });
    const changes = [];
    for (const l of lines) {
      const cur = rows.find(r => r.id === Number(l.id));
      if (!cur) throw bad('That line is not on this PO');
      const name = cur.product_name, ordered = round3(cur.quantity_ordered), was = sourcesOf(cur, srcRows);
      if (!Array.isArray(l.sources) && was.length > 1) throw bad(`"${name}" is split between sources. Open the PO again to change it.`);
      const edits = Array.isArray(l.sources) ? l.sources : [{ ...l, id: was[0].id }];
      const gone = new Set((Array.isArray(l.removed) ? l.removed : []).map(Number));
      const list = was.filter(s => !gone.has(s.id)), diff = [];
      for (const s of was) if (gone.has(s.id)) diff.push(`source ${s.source || '(no name)'} removed (${s.quantity}, ${s.purchased} purchased)`);
      for (const e of edits) {
        const isNew = e.id === undefined || e.id === null;
        const at = isNew ? -1 : Number(e.id) === 0 && list.length ? 0 : list.findIndex(s => s.id === Number(e.id));
        if (!isNew && at < 0) throw bad(`Someone else removed a source of "${name}". Open the PO again.`);
        const before = isNew ? { quantity: 0, pack_size: 1, purchased: 0, shipped: 0, rest_status: 'pending' } : list[at];
        if (isNew && !(Number(e.quantity) > 0)) throw bad(`"${name}": enter how many come from ${String(e.source || '').trim() || 'each source'}, or remove that source`);
        const s = applySource(before, e, name), d = sourceDiff(before, s);
        if (isNew) list.push(s); else list[at] = s;
        if (isNew) diff.push(`new source ${s.source || '(no name)'}: ${d.filter(x => x !== `from ${s.source}`).join(', ')}`);
        else if (d.length) diff.push(`${was.length > 1 || list.length > 1 ? `${before.source || s.source || 'first source'}: ` : ''}${d.join(', ')}`);
      }
      if (!diff.length) continue;
      if (!list.length) throw bad(`"${name}" needs at least one source`);
      const most = Math.max(ordered, round3(was.reduce((t, s) => t + s.purchased, 0)));
      for (const s of list) {
        if (s.purchased > s.quantity) throw bad(list.length > 1 ? `"${name}": ${s.purchased} purchased is more than the ${s.quantity} coming from ${s.source || 'that source'}` : `Only ${ordered} of "${name}" was ordered`);
        if (s.shipped > s.purchased) throw bad(`"${name}": ${s.shipped} shipped is more than the ${s.purchased} purchased`);
      }
      const total = round3(list.reduce((t, s) => t + s.quantity, 0));
      if (total > most) throw bad(list.length > 1 ? `"${name}": the sources add up to ${total}, but only ${ordered} was ordered` : `Only ${ordered} of "${name}" was ordered`);
      const over = round3(ordered - total);
      if (over > 0) {
        list.push({ id: 0, source: null, quantity: over, pack_size: 1, purchased: 0, shipped: 0, rest_status: 'pending', actual_cost: null, order_number: null, tracking_number: null, note: null });
        diff.push(`${over} left to buy from another source`);
      }
      await writeSources(tx, cur, list, [...gone].filter(Boolean));
      changes.push(`${name}: ${diff.join('; ')}`);
    }
    for (const c of changes) await log(tx, po, employeeId, c);
    return refreshForwardStatus(tx, po.id);
  });
}

// One status for the whole PO: Purchased buys the rest of every source not
// marked unavailable, Forwarded ships everything bought, the others describe
// what hasn't been bought.
async function setStatus(po, status, employeeId) {
  assertOpen(po);
  if (!['purchased', 'forwarded', ...REST_STATUSES].includes(status)) throw bad('Invalid freight status');
  return inTx(async tx => {
    const { rows } = await tx.execute({ sql: LINES_SQL, args: [po.id] });
    const { rows: srcRows } = await tx.execute({ sql: SOURCES_SQL, args: [po.id] });
    let n = 0;
    for (const r of rows) {
      const list = sourcesOf(r, srcRows);
      let hit = false;
      for (const s of list) {
        if (status === 'forwarded') {
          if (!(s.purchased > s.shipped)) continue;
          s.shipped = s.purchased;
        } else if (status === 'purchased') {
          if (!s.rest || s.rest_status === 'unavailable') continue;
          s.purchased = s.quantity;
        } else {
          if (!s.rest || s.rest_status === status) continue;
          s.rest_status = status;
        }
        hit = true;
      }
      if (!hit) continue;
      await writeSources(tx, r, list);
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
  // Only ever the last four digits, and only of a card.
  const method = text('method', 60), last4 = /card/i.test(method || '') ? String(body.card_last4 || '').trim() : '';
  if (last4 && !/^\d{4}$/.test(last4)) throw bad('Enter only the last 4 digits of the card');
  return { kind: body.kind, entry_date: day, amount: round2(amount), payee: text('payee', 200), method, card_last4: last4 || null, reference: text('reference', 120), note: text('note', 2000), reimbursable: body.reimbursable === true || Number(body.reimbursable) === 1 ? 1 : 0 };
}
const money = n => `USD ${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const entryText = e => [KIND_LABELS[e.kind], money(e.amount), e.payee, e.method && `${e.method}${e.card_last4 ? ` ending ${e.card_last4}` : ''}`, e.reference, e.reimbursable ? 'reimbursable' : null].filter(Boolean).join(', ');

async function addEntry(po, body, employeeId) {
  if (!po.approved_at && !['approved', 'partial', 'received'].includes(po.status)) throw bad('The PO has to be approved first');
  const f = entryFields(body);
  await inTx(async tx => {
    await tx.execute({
      sql: 'INSERT INTO po_forwarder_entries (po_id, supplier_id, kind, entry_date, amount, payee, method, card_last4, reference, note, reimbursable, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      args: [po.id, partyOf(po), f.kind, f.entry_date, f.amount, f.payee, f.method, f.card_last4, f.reference, f.note, f.reimbursable, employeeId ?? null],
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
      sql: 'UPDATE po_forwarder_entries SET kind = ?, entry_date = ?, amount = ?, payee = ?, method = ?, card_last4 = ?, reference = ?, note = ?, reimbursable = ? WHERE id = ?',
      args: [f.kind, f.entry_date, f.amount, f.payee, f.method, f.card_last4, f.reference, f.note, f.reimbursable, old.id],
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
  const [{ rows: items }, { rows: sources }, { rows: entries }, { rows: attachments }, base] = await Promise.all([
    db.execute({ sql: LINES_SQL, args: [po.id] }),
    db.execute({ sql: SOURCES_SQL, args: [po.id] }),
    db.execute({
      sql: `SELECT x.id, x.kind, x.entry_date, x.amount, x.payee, x.method, x.card_last4, x.reference, x.note, x.reimbursable, x.created_at, e.first_name || ' ' || e.last_name AS created_by_name
            FROM po_forwarder_entries x LEFT JOIN employees e ON e.id = x.created_by WHERE x.po_id = ? AND x.voided_at IS NULL${own} ORDER BY x.entry_date, x.id`,
      args: partyId ? [po.id, partyId] : [po.id],
    }),
    db.execute({ sql: `SELECT id, document_type, original_name, mime_type, file_size, uploaded_at FROM po_attachments WHERE po_id = ? AND forwarder_supplier_id ${partyId ? '= ?' : 'IS NOT NULL'} ORDER BY id DESC`, args: partyId ? [po.id, partyId] : [po.id] }),
    getSetting('currency', 'USD'),
  ]);
  const lines = items.map(i => {
    const list = sourcesOf(i, sources), sum = k => round3(list.reduce((t, s) => t + s[k], 0));
    return {
      id: i.id, product_name: i.product_name, sku: i.sku, item_type: i.item_type, purchase_unit: i.purchase_unit, units_per: i.units_per, notes: i.notes, product_url: i.product_url,
      quantity_ordered: round3(i.quantity_ordered), quantity_received: i.quantity_received || 0, unit_cost: i.unit_cost,
      purchased: sum('purchased'), shipped: sum('shipped'), rest: sum('rest'), sources: list,
    };
  });
  const sum = kind => round2(entries.filter(e => e.kind === kind).reduce((t, e) => t + Number(e.amount), 0));
  const goods = round2(lines.reduce((t, l) => t + l.sources.reduce((n, s) => n + sourceCost(s), 0), 0));
  const totals = { goods, purchase_extra: sum('purchase_extra'), supplier_payment: sum('supplier_payment'), freight: sum('freight'), agent_fee: sum('agent_fee') };
  totals.purchases = round2(totals.goods + totals.purchase_extra);
  totals.total = round2(totals.purchases + totals.freight + totals.agent_fee);
  totals.unpaid = round2(totals.purchases - totals.supplier_payment);
  totals.uncosted = lines.filter(l => l.sources.some(s => s.purchased > 0 && s.actual_cost == null)).length;
  totals.reimbursable = round2(entries.filter(e => e.reimbursable).reduce((t, e) => t + Number(e.amount), 0));
  const out = {
    id: po.id, po_number: po.po_number, status: po.status, supplier_name: po.supplier_name, branch_name: po.branch_name, created_at: po.created_at, approved_at: po.approved_at,
    expected_date: po.expected_date, notes: po.notes, vendor_order_number: po.vendor_order_number, currency: po.currency || String(base).toUpperCase(), total: po.total,
    freight_tracking_number: po.freight_tracking_number, freight_notes: po.freight_notes, freight_forwarded_at: po.freight_forwarded_at,
    lines, summary: summarize(items, sources), entries, totals, attachments,
  };
  if (partyId) return out;
  const { base: baseCode, rates } = await require('./drawerReport').currencySettings(db);
  const { rows: history } = await db.execute({ sql: `SELECT l.id, l.detail, l.created_at, e.first_name || ' ' || e.last_name AS employee_name FROM po_forwarder_log l LEFT JOIN employees e ON e.id = l.employee_id WHERE l.po_id = ? ORDER BY l.id DESC LIMIT 200`, args: [po.id] });
  return { ...out, forwarder_id: po.forwarder_id, forwarder_name: po.forwarder_name, base_currency: baseCode, usd_rate: String(baseCode).toUpperCase() === 'USD' ? 1 : rates.USD?.base_per_unit || null, po_rate: po.currency ? po.exchange_rate : 1, history };
}

// The PO search behind the forwarder's list and both exports. f: q,
// freight_status ('open' = not shipped yet), date_by ('approved' | 'payment'),
// start, end, reimbursable ('yes' | 'no'). A payment date or reimbursable
// filter keeps POs with such an amount; entrySql finds those same amounts (x).
function orderFilter(f, partyId) {
  const day = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
  const start = day(f.start), end = day(f.end), byPayment = f.date_by === 'payment';
  let where = VISIBLE_SQL, entry = 'x.voided_at IS NULL';
  const args = [], entryArgs = [];
  if (partyId) { where += ` AND ${PARTY_SQL} = ?`; args.push(partyId); entry += ' AND x.supplier_id = ?'; entryArgs.push(partyId); }
  if (f.reimbursable === 'yes' || f.reimbursable === 'no') entry += ` AND COALESCE(x.reimbursable, 0) = ${f.reimbursable === 'yes' ? 1 : 0}`;
  for (const [v, op] of [[start, '>='], [end, '<=']]) {
    if (!v) continue;
    if (byPayment) { entry += ` AND x.entry_date ${op} ?`; entryArgs.push(v); }
    else { where += ` AND date(COALESCE(po.approved_at, po.created_at), ?) ${op} ?`; args.push(storeOffsetModifier(), v); }
  }
  if (['yes', 'no'].includes(f.reimbursable) || (byPayment && (start || end))) { where += ` AND EXISTS (SELECT 1 FROM po_forwarder_entries x WHERE x.po_id = po.id AND ${entry})`; args.push(...entryArgs); }
  if (f.freight_status === 'open') where += " AND po.status != 'cancelled' AND po.freight_status NOT IN ('forwarded', 'unavailable')";
  else if (FORWARD_STATUSES.includes(f.freight_status)) { where += ' AND po.freight_status = ?'; args.push(f.freight_status); }
  if (String(f.q || '').trim()) {
    const like = `%${String(f.q).trim()}%`;
    where += ` AND (po.po_number LIKE ? OR s.name LIKE ? OR po.vendor_order_number LIKE ? OR po.freight_tracking_number LIKE ?
      OR EXISTS (SELECT 1 FROM purchase_order_items i WHERE i.po_id = po.id AND (i.product_name LIKE ? OR i.sku LIKE ?))
      OR EXISTS (SELECT 1 FROM po_item_sources c WHERE c.po_id = po.id AND (c.source LIKE ? OR c.order_number LIKE ? OR c.tracking_number LIKE ?)))`;
    args.push(...Array(9).fill(like));
  }
  return { where, args, entrySql: entry, entryArgs };
}

const STATUS_LABELS = { pending: 'Pending', outstanding: 'Outstanding', unavailable: 'Unavailable', part_purchased: 'Part purchased', purchased: 'Purchased', part_forwarded: 'Part forwarded', forwarded: 'Forwarded (shipped)' };
const EXPORT_KINDS = { purchase_extra: 'Other purchase cost', supplier_payment: 'Supplier payment', freight: 'Freight / shipping', agent_fee: 'Agent fee' };

// The export's two tables for the POs a filter finds: a row per item and
// source, and a row per amount. Like forwardingDetail, only what the outside
// login may see.
async function forwardingExport(f, partyId) {
  const flt = orderFilter(f, partyId);
  const poFrom = `FROM purchase_orders po LEFT JOIN suppliers s ON s.id = po.supplier_id LEFT JOIN branches b ON b.id = po.branch_id WHERE ${flt.where}`;
  const read = (sql, args = flt.args) => db.execute({ sql, args }).then(r => r.rows);
  const [orders, items, sources, entries] = await Promise.all([
    read(`SELECT po.id, po.po_number, po.status, po.freight_status, COALESCE(po.approved_at, po.created_at) AS day, po.vendor_order_number, po.freight_tracking_number, s.name AS supplier_name, b.name AS branch_name ${poFrom} ORDER BY day, po.id`),
    read(`SELECT * FROM purchase_order_items WHERE substitute_for_item_id IS NULL AND (quantity_ordered > 0 OR COALESCE(fwd_qty_purchased, 0) > 0) AND po_id IN (SELECT po.id ${poFrom}) ORDER BY id`),
    read(`SELECT * FROM po_item_sources WHERE po_id IN (SELECT po.id ${poFrom}) ORDER BY id`),
    read(`SELECT x.* FROM po_forwarder_entries x WHERE ${flt.entrySql} AND x.po_id IN (SELECT po.id ${poFrom}) ORDER BY x.entry_date, x.id`, [...flt.entryArgs, ...flt.args]),
  ]);
  const group = rows => rows.reduce((m, r) => m.set(r.po_id, [...(m.get(r.po_id) || []), r]), new Map());
  const itemsOf = group(items), sourcesByPo = group(sources), byId = new Map(orders.map(o => [o.id, o]));
  const status = o => (o.status === 'cancelled' ? 'Cancelled' : STATUS_LABELS[o.freight_status] || o.freight_status);
  const itemRows = orders.flatMap(o => (itemsOf.get(o.id) || []).flatMap(i => sourcesOf(i, sourcesByPo.get(o.id) || []).map(c => [
    o.po_number, { date: storeDay(o.day) }, status(o), o.supplier_name, o.branch_name, i.sku, i.product_name, i.purchase_unit || '', round3(i.quantity_ordered),
    c.source, c.quantity, c.pack_size, c.purchased, c.rest, c.rest ? STATUS_LABELS[c.rest_status] : '', c.shipped,
    c.actual_cost == null ? null : { money: c.actual_cost }, c.actual_cost == null ? null : { money: round2(sourceCost(c)) },
    c.order_number || o.vendor_order_number, c.tracking_number || o.freight_tracking_number, c.note,
  ])));
  const payRows = entries.map(e => {
    const o = byId.get(e.po_id);
    return [o.po_number, status(o), o.supplier_name, o.branch_name, { date: e.entry_date }, EXPORT_KINDS[e.kind] || e.kind, e.payee, e.method, e.card_last4, e.reference, e.note, e.reimbursable ? 'Yes' : 'No', { money: e.amount }];
  });
  return {
    items: { name: 'Items', headers: ['PO #', 'Approved', 'Status', 'Buy from', 'For', 'SKU', 'Item', 'Unit', 'Ordered', 'Source', 'Qty from source', 'Pack size', 'Purchased', 'Not purchased', 'The rest is', 'Shipped', 'Cost per pack / each (USD)', 'Cost (USD)', 'Order #', 'Tracking #', 'Note'], rows: itemRows },
    payments: { name: 'Payments', headers: ['PO #', 'Status', 'Buy from', 'For', 'Date', 'Type', 'Paid to', 'Method', 'Card last 4', 'Reference', 'Note', 'Reimbursable', 'Amount (USD)'], rows: payRows },
  };
}

// GET handler: ?format=xlsx (both tables) or csv (?what=items | payments).
const exportHandler = party => async (req, res) => {
  try {
    const out = await forwardingExport(req.query, party(req));
    const csv = req.query.format === 'csv', what = req.query.what === 'payments' ? 'payments' : 'items';
    res.set('Content-Disposition', `attachment; filename="purchase-orders${csv ? `-${what}` : ''}-${storeToday()}.${csv ? 'csv' : 'xlsx'}"`);
    if (csv) return res.type('text/csv; charset=utf-8').send(toCsv(out[what]));
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(toXlsx([out.items, out.payments]));
  } catch (e) { res.removeHeader('Content-Disposition'); res.status(e.status || 500).json({ error: e.message }); }
};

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

module.exports = { PARTY_SQL, VISIBLE_SQL, FORWARD_STATUSES, orderFilter, exportHandler, partyOf, summarize, refreshForwardStatus, forwardingDetail, forwardingRoutes, forwarderUpdates, inTx, log };
