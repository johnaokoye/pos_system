// PO document files: stored in Cloudinary or uploads/po-attachments, metadata
// in po_attachments. Shared by routes/purchase-orders.js (staff) and
// routes/forwarder.js (a freight forwarder's own uploads).
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { db } = require('../database');
const { cloudUpload, cloudDestroy } = require('./cloudinary');

const DOC_TYPES = ['purchase_request', 'supplier_quotation', 'supplier_invoice', 'receipt', 'freight_invoice', 'agent_invoice', 'shipping_document', 'other'];
const localUploadDir = path.join(__dirname, '../uploads/po-attachments');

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

// forwarderSupplierId marks a document as the forwarder's own: the only ones
// their login can list, open or remove.
async function saveAttachment(poId, file, docType, { employeeId = null, forwarderSupplierId = null } = {}) {
  const cloudResult = await cloudUpload(file.buffer, {
    folder: 'pos-system/po-attachments',
    public_id: `${Date.now()}-${Math.round(Math.random() * 1e6)}`,
    resource_type: 'auto',
  });
  let storedName;
  if (cloudResult) {
    storedName = cloudResult.secure_url;
  } else {
    fs.mkdirSync(localUploadDir, { recursive: true });
    storedName = `${Date.now()}-${Math.round(Math.random() * 1e6)}${path.extname(file.originalname)}`;
    fs.writeFileSync(path.join(localUploadDir, storedName), file.buffer);
  }
  const result = await db.execute({
    sql: 'INSERT INTO po_attachments (po_id, document_type, original_name, stored_name, mime_type, file_size, uploaded_by, forwarder_supplier_id) VALUES (?,?,?,?,?,?,?,?)',
    args: [poId, DOC_TYPES.includes(docType) ? docType : 'other', file.originalname, storedName, file.mimetype, file.size, employeeId, forwarderSupplierId],
  });
  const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM po_attachments WHERE id = ?', args: [Number(result.lastInsertRowid)] });
  return row;
}

function sendAttachment(res, att) {
  // Cloud file — redirect with fl_attachment to force browser download
  if (att.stored_name.startsWith('https://')) return res.redirect(att.stored_name.replace('/upload/', '/upload/fl_attachment/'));
  const filePath = path.join(localUploadDir, att.stored_name);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File missing on server' });
  res.attachment(att.original_name); // quotes/encodes the name for the header
  res.setHeader('Content-Type', att.mime_type || 'application/octet-stream');
  res.sendFile(filePath);
}

async function removeFile(storedName) {
  if (storedName.startsWith('https://')) await cloudDestroy(storedName, 'raw');
  else {
    const p = path.join(localUploadDir, storedName);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
}

module.exports = { DOC_TYPES, upload, saveAttachment, sendAttachment, removeFile };
