// Receiving a consignment-agreement item as Total Tools' own stock.
//
// Owner's rule (2026-11-27, lib/stockLots.js consignmentReceiveError): once
// consignment tracking has started, an item on a supplier's approved, in-date
// consignment agreement isn't received from that supplier on a PO or a
// receipt without a PO — it comes in through a consignment order as the
// supplier's stock. Owner's request (2026-12-11): when such an item was bought
// outright on a normal purchase order, a manager can let that delivery in as
// our own stock — a reason and the PIN of someone with the standalone
// `consignment_receive_owned` permission (Administrator only to start). The
// agreement isn't changed, so later consignment deliveries still go through
// Consignment. Each item let in is logged in consignment_owned_receipts.
const { consignmentReceiveItems, consignmentReceiveError } = require('./stockLots');
const { storeOffsetModifier } = require('./storeTime');

// The block for this delivery, or the override that lets it through.
// body.receive_as_owned = { reason, pin }. Returns { error, status, body } to
// send back, or { items, override } (override null when nothing was blocked).
async function checkConsignmentReceive(db, supplierId, productIds, ownedReq, { suffix = '' } = {}) {
  const items = await consignmentReceiveItems(db, supplierId, productIds);
  if (!items.length) return { items, override: null };
  const blocked = items.map(r => ({ product_id: r.product_id, name: r.name, agreement_number: r.agreement_number }));
  if (!ownedReq) {
    const msg = await consignmentReceiveError(db, supplierId, productIds);
    return { status: 400, body: { error: `${msg}${suffix}`, code: 'consignment_item', items: blocked, override_allowed: true } };
  }
  const reason = String(ownedReq.reason || '').trim().slice(0, 500);
  if (!reason) return { status: 400, body: { error: 'Enter why these are being received as our own stock', code: 'owned_reason_required', items: blocked } };
  const pin = String(ownedReq.pin || '').trim();
  if (!pin) return { status: 400, body: { error: 'A manager must enter their PIN to receive consignment items as our own stock', code: 'override_required', items: blocked } };
  const { rows } = await db.execute({ sql: 'SELECT e.id, e.first_name, e.last_name, sg.permissions FROM employees e LEFT JOIN security_groups sg ON e.security_group_id = sg.id WHERE e.active = 1 AND e.pin = ?', args: [pin] });
  const who = rows.find(r => { try { return JSON.parse(r.permissions || '{}').consignment_receive_owned === true; } catch { return false; } });
  if (!who) return { status: 403, body: { error: "That PIN isn't someone who can receive consignment items as our own stock", code: 'override_invalid', items: blocked } };
  return { items, override: { reason, authorized_by: who.id, authorized_by_name: `${who.first_name} ${who.last_name}` } };
}

// One row per blocked item on the receipt, with the stock units it brought in.
// kind 'po_receipt' (po_receipt_items) | 'direct_receipt' (direct_receipt_items).
async function logOwnedReceipt(tx, { kind, receiptId, poId, supplierId, items, override, employeeId }) {
  if (!override || !receiptId || !items.length) return;
  const agreements = new Map();
  for (const r of items) if (!agreements.has(r.product_id)) agreements.set(r.product_id, r);
  const table = kind === 'po_receipt' ? 'po_receipt_items' : 'direct_receipt_items';
  const { rows } = await tx.execute({
    sql: `SELECT product_id, SUM(stock_units) AS qty FROM ${table} WHERE receipt_id = ? AND product_id IN (${[...agreements.keys()].map(() => '?').join(',')}) GROUP BY product_id`,
    args: [receiptId, ...agreements.keys()],
  });
  for (const r of rows) {
    const a = agreements.get(r.product_id);
    await tx.execute({
      sql: `INSERT INTO consignment_owned_receipts (source_type, receipt_id, po_id, supplier_id, product_id, agreement_id, agreement_number, quantity, reason, authorized_by, received_by)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      args: [kind, receiptId, poId || null, supplierId, r.product_id, a.agreement_id, a.agreement_number, Number(r.qty) || 0, override.reason, override.authorized_by, employeeId || null],
    });
  }
}

// Day of a direct receipt on the store clock (received_at is UTC).
const ownedSelect = () => `SELECT o.*, p.name AS product_name, p.sku, s.name AS supplier_name,
    COALESCE(pr.receipt_number, dr.receipt_number) AS receipt_number, COALESCE(pr.status, dr.status) AS receipt_status,
    COALESCE(pr.received_date, date(dr.received_at, '${storeOffsetModifier()}')) AS received_date, po.po_number,
    ea.first_name || ' ' || ea.last_name AS authorized_by_name, er.first_name || ' ' || er.last_name AS received_by_name
  FROM consignment_owned_receipts o
  JOIN products p ON p.id = o.product_id
  LEFT JOIN suppliers s ON s.id = o.supplier_id
  LEFT JOIN po_receipts pr ON o.source_type = 'po_receipt' AND pr.id = o.receipt_id
  LEFT JOIN direct_receipts dr ON o.source_type = 'direct_receipt' AND dr.id = o.receipt_id
  LEFT JOIN purchase_orders po ON po.id = o.po_id
  LEFT JOIN employees ea ON ea.id = o.authorized_by
  LEFT JOIN employees er ON er.id = o.received_by`;

async function ownedReceiptsFor(db, kind, receiptIds) {
  const ids = (receiptIds || []).filter(Boolean);
  if (!ids.length) return [];
  const { rows } = await db.execute({ sql: `${ownedSelect()} WHERE o.source_type = ? AND o.receipt_id IN (${ids.map(() => '?').join(',')}) ORDER BY o.id`, args: [kind, ...ids] });
  return rows;
}

module.exports = { checkConsignmentReceive, logOwnedReceipt, ownedReceiptsFor, ownedSelect };
