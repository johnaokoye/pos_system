// A supplier / freight forwarder's own login (employees.portal_supplier_id):
// their POs, what they bought and shipped, their costs and their documents.
// The gate in lib/permissions.js lets such a login reach only these routes.
const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { getSetting } = require('../lib/settings');
const { FORWARD_STATUSES, PARTY_SQL, VISIBLE_SQL, forwardingDetail, forwardingRoutes, inTx, log } = require('../lib/poForwarding');
const { upload, saveAttachment, sendAttachment, removeFile } = require('../lib/poAttachments');

router.use((req, res, next) => {
  if (!req.employee?.portal_supplier_id) return res.status(403).json({ error: 'This screen is for a supplier or freight forwarder login' });
  next();
});

const party = req => req.employee.portal_supplier_id;
const load = async req => {
  const { rows: [po] } = await db.execute({ sql: `SELECT po.* FROM purchase_orders po WHERE po.id = ? AND ${PARTY_SQL} = ? AND ${VISIBLE_SQL}`, args: [req.params.id, party(req)] });
  if (!po) throw Object.assign(new Error('Purchase order not found'), { status: 404 });
  return po;
};
const fail = (res, e) => res.status(e.status || 500).json({ error: e.message });

router.get('/orders', async (req, res) => {
  try {
    const { q, freight_status } = req.query;
    const args = [party(req), party(req)];
    let where = `${PARTY_SQL} = ? AND ${VISIBLE_SQL}`;
    if (freight_status === 'open') where += " AND po.status != 'cancelled' AND po.freight_status NOT IN ('forwarded', 'unavailable')";
    else if (FORWARD_STATUSES.includes(freight_status)) { where += ' AND po.freight_status = ?'; args.push(freight_status); }
    if (String(q || '').trim()) {
      const like = `%${String(q).trim()}%`;
      where += ` AND (po.po_number LIKE ? OR s.name LIKE ? OR po.vendor_order_number LIKE ? OR po.freight_tracking_number LIKE ?
        OR EXISTS (SELECT 1 FROM purchase_order_items i WHERE i.po_id = po.id AND (i.product_name LIKE ? OR i.sku LIKE ?)))`;
      args.push(like, like, like, like, like, like);
    }
    const { rows: orders } = await db.execute({
      sql: `SELECT po.id, po.po_number, po.status, po.freight_status, po.created_at, po.approved_at, po.expected_date, po.vendor_order_number, po.freight_tracking_number, s.name AS supplier_name, b.name AS branch_name,
              (SELECT COUNT(*) FROM purchase_order_items i WHERE i.po_id = po.id AND i.substitute_for_item_id IS NULL AND i.quantity_ordered > 0) AS line_count,
              (SELECT COUNT(*) FROM po_attachments a WHERE a.po_id = po.id AND a.forwarder_supplier_id = ?) AS document_count
            FROM purchase_orders po LEFT JOIN suppliers s ON s.id = po.supplier_id LEFT JOIN branches b ON b.id = po.branch_id
            WHERE ${where} ORDER BY COALESCE(po.approved_at, po.created_at) DESC, po.id DESC LIMIT 300`,
      args,
    });
    const { rows: [sup] } = await db.execute({ sql: 'SELECT name FROM suppliers WHERE id = ?', args: [party(req)] });
    res.json({ supplier_name: sup?.name || '', store_timezone: await getSetting('store_timezone', null), orders });
  } catch (e) { fail(res, e); }
});

forwardingRoutes(router, '/orders/:id', { load, party });

router.post('/orders/:id/attachments', upload.single('file'), async (req, res) => {
  try {
    const po = await load(req);
    if (!req.file) return res.status(400).json({ error: 'No file uploaded or file type not allowed' });
    const att = await saveAttachment(po.id, req.file, req.body.document_type, { employeeId: req.employee.id, forwarderSupplierId: party(req) });
    await inTx(tx => log(tx, po, req.employee.id, `Attached ${att.original_name}`));
    res.status(201).json(await forwardingDetail(po.id, { partyId: party(req) }));
  } catch (e) { fail(res, e); }
});

const loadAttachment = async (req, po) => {
  const { rows: [att] } = await db.execute({ sql: 'SELECT * FROM po_attachments WHERE id = ? AND po_id = ? AND forwarder_supplier_id = ?', args: [req.params.aid, po.id, party(req)] });
  if (!att) throw Object.assign(new Error('Document not found'), { status: 404 });
  return att;
};
router.get('/orders/:id/attachments/:aid/download', async (req, res) => {
  try { sendAttachment(res, await loadAttachment(req, await load(req))); } catch (e) { fail(res, e); }
});
router.delete('/orders/:id/attachments/:aid', async (req, res) => {
  try {
    const po = await load(req);
    const att = await loadAttachment(req, po);
    await inTx(async tx => {
      await tx.execute({ sql: 'DELETE FROM po_attachments WHERE id = ?', args: [att.id] });
      await log(tx, po, req.employee.id, `Removed document ${att.original_name}`);
    });
    await removeFile(att.stored_name).catch(() => {}); // an orphaned file is harmless
    res.json(await forwardingDetail(po.id, { partyId: party(req) }));
  } catch (e) { fail(res, e); }
});

module.exports = router;
