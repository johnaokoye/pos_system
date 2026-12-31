// Lodgments: money collected, taken to the bank and checked against the
// statement. What there is to lodge comes from lib/lodgments.js; nothing here
// touches sales, payments or drawers. RetailPOS Books reads the verified ones
// from the feed below, posts them and answers with its entry number.
//   draft → lodged → verified, or void (its money can be lodged again).
// Whoever prepared or lodged one can't verify it.
const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { db } = require('../database');
const { requirePermission, requireAnyPermission } = require('../lib/permissions');
const { nextNumber } = require('../lib/nextNumber');
const { storeToday, refreshStoreTz } = require('../lib/storeTime');
const { cloudUpload, cloudDestroy } = require('../lib/cloudinary');
const { currencySettings, round2 } = require('../lib/drawerReport');
const L = require('../lib/lodgments');

const canView = requireAnyPermission('lodgments', 'lodgments_verify');
const canPrepare = requirePermission('lodgments_prepare');
const canVerify = requirePermission('lodgments_verify');

class Refused extends Error { constructor(message, code, status = 400) { super(message); this.code = code; this.status = status; } }
const refuse = (m, code, status) => { throw new Refused(m, code, status); };
const wrap = fn => async (req, res) => {
  try { await refreshStoreTz(); await fn(req, res); }
  catch (e) { res.status(e.status || 500).json({ error: e.message, code: e.code }); }
};
async function inTx(fn) {
  const tx = await db.transaction('write');
  let committed = false;
  try { const r = await fn(tx); await tx.commit(); committed = true; return r; }
  catch (e) { if (!committed) { try { await tx.rollback(); } catch (_) {} } throw e; }
}

// Every step is somebody's: an API key can't prepare or verify a lodgment.
router.use((req, res, next) => req.apiKey && req.method !== 'GET' && req.path !== '/postings-ack' ? res.status(403).json({ error: 'Lodgments are recorded by a signed-in person' }) : next());

const text = (v, max = 500) => String(v ?? '').trim().slice(0, max) || null;
const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '') && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const money = (v, label) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) refuse(`${label} isn't a valid amount`);
  return round2(n);
};
const log = (ex, id, action, detail, req) => ex.execute({ sql: 'INSERT INTO lodgment_log (lodgment_id, action, detail, employee_id) VALUES (?,?,?,?)', args: [id, action, detail || null, req.employee.id] });

async function load(id) {
  const [g] = await L.listLodgments(db, 'g.id = ?', [Number(id) || 0]);
  if (!g) refuse('Lodgment not found', 'not_found', 404);
  const { rows: lines } = await db.execute({ sql: 'SELECT * FROM lodgment_lines WHERE lodgment_id = ? ORDER BY collection_date, id', args: [g.id] });
  const { rows: attachments } = await db.execute({ sql: "SELECT a.id, a.original_name, a.mime_type, a.file_size, a.uploaded_at, e.first_name || ' ' || e.last_name AS uploaded_by_name FROM lodgment_attachments a LEFT JOIN employees e ON e.id = a.uploaded_by WHERE a.lodgment_id = ? ORDER BY a.id", args: [g.id] });
  const { rows: history } = await db.execute({ sql: "SELECT h.*, e.first_name || ' ' || e.last_name AS employee_name FROM lodgment_log h LEFT JOIN employees e ON e.id = h.employee_id WHERE h.lodgment_id = ? ORDER BY h.id", args: [g.id] });
  return { ...g, lines: lines.map(l => ({ ...l, key: [l.source_type, l.source_id, l.method, l.currency].join(':'), source_label: L.SOURCE_LABELS[l.source], method_label: L.methodLabel(l.method, l.currency) })), attachments, history };
}

router.get('/setup', requireAnyPermission('lodgments', 'lodgments_verify', 'report_lodgments'), wrap(async (req, res) => {
  const { rows: banks } = await db.execute('SELECT id, name, bank_name, last4, currency, active FROM ap_bank_accounts ORDER BY active DESC, currency, name');
  const { rows: branches } = await db.execute('SELECT id, name FROM branches WHERE active = 1 ORDER BY name');
  const cur = await currencySettings(db);
  res.json({ banks, branches, base: cur.base, currencies: [cur.base, ...Object.keys(cur.rates)], start_date: await L.startDate(db), methods: L.METHOD_LABELS, sources: L.SOURCE_LABELS, receipt_categories: L.RECEIPT_CATEGORIES });
}));

router.put('/start-date', canVerify, wrap(async (req, res) => {
  const d = String(req.body.start_date || '');
  if (!isDate(d)) refuse('Choose a valid date');
  await db.execute({ sql: "INSERT INTO settings (key, value) VALUES ('lodgment_start_date', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", args: [d] });
  res.json({ start_date: d });
}));

// ── RetailPOS Books ─────────────────────────────────────────────────────────
// Verified lodgments not posted yet (API key lodgments:read), from the
// lodgment date Books starts at, and voided ones it may have posted. What
// failed or is waiting for an account comes back each sync.
router.get('/postings-feed', canVerify, wrap(async (req, res) => {
  if (!isDate(req.query.start)) refuse('start is required');
  const { rows } = await db.execute({ sql: `SELECT g.*, b.name AS bank_account_name, b.gl_code AS bank_gl_code FROM lodgments g LEFT JOIN ap_bank_accounts b ON b.id = g.bank_account_id
    WHERE (g.lodgment_date >= ? OR g.gl_status = 'posted') AND ((g.status = 'verified' AND COALESCE(g.gl_status, '') != 'posted') OR (g.status = 'void' AND g.verified_at IS NOT NULL AND COALESCE(g.gl_status, '') != 'reversed')) ORDER BY g.id LIMIT 500`, args: [req.query.start] });
  const out = [];
  for (const g of rows) {
    const head = { id: g.id, external_id: `lodgment:${g.id}`, action: g.status === 'void' ? 'reverse' : 'post', status: g.gl_status, lodgment_number: g.lodgment_number };
    if (g.status === 'void') { out.push(head); continue; }
    try {
      out.push({ ...head, kind: g.kind, date: g.lodgment_date, reference: g.reference, bank_account: g.bank_account_name, bank_gl_code: g.bank_gl_code, actual: g.actual_amount, bank_charges: g.bank_charges,
        variance: L.variance(g), variance_reason: g.variance_reason, ...await L.bookPosting(db, g) });
    } catch (e) { out.push({ ...head, problem: e.message }); }
  }
  res.json(out);
}));

// { id, status: 'posted' | 'reversed', external_ref } or { id, status:
// 'waiting' | 'failed', error } (API key lodgments:write).
router.post('/postings-ack', requirePermission('settings'), wrap(async (req, res) => {
  const { rows: [g] } = await db.execute({ sql: 'SELECT * FROM lodgments WHERE id = ?', args: [Number(req.body.id) || 0] });
  if (!g || !g.verified_at) refuse('Lodgment posting not found', 'not_found', 404);
  const status = req.body.status, ref = text(req.body.external_ref, 100);
  if (!['posted', 'reversed', 'waiting', 'failed'].includes(status)) refuse("status must be 'posted', 'reversed', 'waiting' or 'failed'");
  if (status === 'reversed') {
    if (g.status !== 'void') refuse('This lodgment is not void', 'not_void', 409);
    await db.execute({ sql: "UPDATE lodgments SET gl_status = 'reversed', gl_error = NULL WHERE id = ?", args: [g.id] });
    return res.json({ success: true });
  }
  if (g.gl_status === 'posted') {
    if (status !== 'posted') refuse('Already posted', 'posted', 409);
    if (g.gl_ref !== ref) refuse(`Already posted as ${g.gl_ref} — duplicate entry ${ref} refused`, 'duplicate', 409);
    return res.json({ success: true, already: true });
  }
  if (status === 'posted') {
    if (!ref) refuse('external_ref is required');
    await db.execute({ sql: "UPDATE lodgments SET gl_status = 'posted', gl_ref = ?, gl_error = NULL, gl_posted_at = CURRENT_TIMESTAMP WHERE id = ?", args: [ref, g.id] });
  } else await db.execute({ sql: 'UPDATE lodgments SET gl_status = ?, gl_error = ? WHERE id = ?', args: [status, text(req.body.error, 1000) || 'Posting failed', g.id] });
  res.json({ success: true });
}));

// What can be lodged now, and the drawers still to be counted. `except` adds
// back what a draft being edited holds.
router.get('/funds', canView, wrap(async (req, res) => {
  const funds = await L.loadFunds(db, { exceptLodgment: Number(req.query.except) || null });
  res.json({ funds: funds.filter(f => f.remaining).map(({ lines, ...f }) => f), awaiting: await L.awaitingCount(db), start_date: await L.startDate(db) });
}));

router.get('/fund-detail', requireAnyPermission('lodgments', 'lodgments_verify', 'report_lodgments'), wrap(async (req, res) => {
  res.json(await L.fundDetail(db, req.query));
}));

// ── Other receipts: money that isn't recorded anywhere else in the POS ───────
router.get('/receipts', canView, wrap(async (req, res) => {
  const { rows } = await db.execute(`SELECT r.*, b.name AS branch_name, e.first_name || ' ' || e.last_name AS created_by_name, v.first_name || ' ' || v.last_name AS voided_by_name,
      (SELECT GROUP_CONCAT(g.lodgment_number, ', ') FROM lodgment_lines l JOIN lodgments g ON g.id = l.lodgment_id WHERE l.source_type = 'receipt' AND l.source_id = r.id AND g.status != 'void') AS lodgments
    FROM lodgment_receipts r LEFT JOIN branches b ON b.id = r.branch_id LEFT JOIN employees e ON e.id = r.created_by LEFT JOIN employees v ON v.id = r.voided_by ORDER BY r.received_date DESC, r.id DESC LIMIT 500`);
  res.json(rows.map(r => ({ ...r, category_label: L.SOURCE_LABELS[r.category], method_label: L.methodLabel(r.method, r.currency) })));
}));

router.post('/receipts', requirePermission('lodgments_receipts'), wrap(async (req, res) => {
  const b = req.body, amount = money(b.amount, 'The amount'), from = text(b.received_from, 200);
  if (!L.RECEIPT_CATEGORIES.includes(b.category)) refuse('Choose where the money came from');
  if (!['cash', 'debit_card', 'credit_card', 'check'].includes(b.method)) refuse('Choose the payment method');
  if (!(amount > 0)) refuse('Enter an amount above 0');
  if (!from) refuse('Enter who the money was received from');
  if (!isDate(b.received_date) || b.received_date > storeToday()) refuse('Choose the date received, not in the future');
  const start = await L.startDate(db);
  if (b.received_date < start) refuse(`Lodgments start on ${start} — a receipt before then wouldn't be listed`);
  const cur = await currencySettings(db), currency = b.currency || cur.base;
  if (currency !== cur.base && !cur.rates[currency]) refuse('Choose a currency set up in Settings');
  const { rows: [branch] } = await db.execute({ sql: 'SELECT id FROM branches WHERE id = ?', args: [Number(b.branch_id) || 0] });
  if (!branch) refuse('Choose the branch');
  const id = await inTx(async tx => {
    const number = await nextNumber(tx, 'lodgment_receipts', 'receipt_number', 'LRC-');
    const r = await tx.execute({ sql: 'INSERT INTO lodgment_receipts (receipt_number, category, received_date, branch_id, received_from, method, currency, amount, reference, description, books_reference, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      args: [number, b.category, b.received_date, branch.id, from, b.method, currency, amount, text(b.reference, 100), text(b.description), text(b.books_reference, 100), req.employee.id] });
    return Number(r.lastInsertRowid);
  });
  const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM lodgment_receipts WHERE id = ?', args: [id] });
  res.status(201).json(row);
}));

router.post('/receipts/:id/void', requirePermission('lodgments_receipts'), wrap(async (req, res) => {
  const reason = text(req.body.reason);
  if (!reason) refuse('Give a reason for voiding it');
  await inTx(async tx => {
    const { rows: [r] } = await tx.execute({ sql: 'SELECT * FROM lodgment_receipts WHERE id = ?', args: [req.params.id] });
    if (!r) refuse('Receipt not found', 'not_found', 404);
    if (r.voided_at) refuse('Already voided');
    const { rows: [on] } = await tx.execute({ sql: "SELECT g.lodgment_number FROM lodgment_lines l JOIN lodgments g ON g.id = l.lodgment_id WHERE l.source_type = 'receipt' AND l.source_id = ? AND g.status != 'void'", args: [r.id] });
    if (on) refuse(`It's on lodgment ${on.lodgment_number} — void that first`);
    await tx.execute({ sql: 'UPDATE lodgment_receipts SET voided_at = CURRENT_TIMESTAMP, voided_by = ?, void_reason = ? WHERE id = ?', args: [req.employee.id, reason, r.id] });
  });
  res.json({ success: true });
}));

// ── Lodgments ───────────────────────────────────────────────────────────────
router.get('/', canView, wrap(async (req, res) => {
  const where = ['1=1'], args = [];
  if (['draft', 'lodged', 'verified', 'void'].includes(req.query.status)) { where.push('g.status = ?'); args.push(req.query.status); }
  if (req.query.bank_account_id) { where.push('g.bank_account_id = ?'); args.push(req.query.bank_account_id); }
  if (req.query.q) { where.push('(g.lodgment_number LIKE ? OR g.reference LIKE ?)'); args.push(`%${req.query.q}%`, `%${req.query.q}%`); }
  res.json((await L.listLodgments(db, where.join(' AND '), args)).slice(0, 500));
}));

router.get('/:id(\\d+)', canView, wrap(async (req, res) => res.json(await load(req.params.id))));

// Creates a lodgment, or replaces a draft. { bank_account_id, lodgment_date,
// reference, lines: [{ key, amount }], actual_amount, bank_charges,
// variance_reason, remarks, lodge } — lodge = it's been taken to the bank.
async function save(req, id) {
  const b = req.body, lodge = !!b.lodge;
  const { rows: [bank] } = await db.execute({ sql: 'SELECT * FROM ap_bank_accounts WHERE id = ? AND active = 1', args: [Number(b.bank_account_id) || 0] });
  if (!bank) refuse('Choose the bank account');
  const date = String(b.lodgment_date || storeToday());
  if (!isDate(date)) refuse('Choose a valid lodgment date');
  if (date > storeToday()) refuse("The lodgment date can't be in the future");
  const asked = Array.isArray(b.lines) ? b.lines : [];
  if (!asked.length) refuse('Tick the money being lodged');

  const funds = new Map((await L.loadFunds(db, { exceptLodgment: id })).map(f => [f.key, f]));
  const lines = [];
  for (const a of asked) {
    const f = funds.get(String(a.key));
    if (!f || !f.remaining) refuse('Some of this money has already been lodged or is no longer there — reload the list', 'not_available', 409);
    if (lines.some(l => l.f === f)) refuse(`${f.source_ref} is listed twice`);
    const amount = round2(a.amount == null || a.amount === '' ? f.remaining : a.amount), name = `${f.source_ref} (${f.method_label})`;
    if (!Number.isFinite(amount) || !amount || Math.sign(amount) !== Math.sign(f.remaining)) refuse(`Enter how much of ${name} is being lodged`);
    if (Math.abs(amount) > Math.abs(f.remaining) + 0.001) refuse(`Only ${f.remaining.toFixed(2)} of ${name} is left to lodge`, 'over_available', 409);
    if (f.currency !== bank.currency) refuse(`${name} is ${f.currency}, but ${bank.name} is a ${bank.currency} account`, 'currency');
    if (f.collection_date > date) refuse(`${f.source_ref} was collected on ${f.collection_date}, after the lodgment date`);
    lines.push({ f, amount });
  }
  const cards = lines.filter(l => L.CARD_METHODS.includes(l.f.method)).length;
  if (cards && cards !== lines.length && lines.some(l => !L.CARD_METHODS.includes(l.f.method) && l.f.method !== 'tax_exempt')) refuse('Card settlements and cash or cheques reach the bank separately — record them as separate lodgments', 'mixed');
  const expected = round2(lines.reduce((s, l) => s + l.amount, 0));
  if (!(expected > 0)) refuse('The money selected has to come to more than 0');

  const reference = text(b.reference, 100), charges = money(b.bank_charges, 'Bank charges') || 0, actual = money(b.actual_amount, 'The amount lodged');
  const reason = text(b.variance_reason), diff = L.variance({ actual_amount: actual, bank_charges: charges, expected_amount: expected });
  if (lodge) {
    if (!reference) refuse('Enter the lodgment reference number');
    if (actual == null) refuse('Enter the amount lodged');
    if (diff && !reason) refuse(`The amount is ${Math.abs(diff).toFixed(2)} ${diff < 0 ? 'short' : 'over'} — say why`, 'variance_reason');
  }
  return inTx(async tx => {
    // Checked again with the database locked: two people can't take the same money.
    for (const { f, amount } of lines) {
      const { rows: [t] } = await tx.execute({ sql: "SELECT COALESCE(SUM(l.amount), 0) AS n FROM lodgment_lines l JOIN lodgments g ON g.id = l.lodgment_id WHERE g.status != 'void' AND g.id != ? AND l.source_type = ? AND l.source_id = ? AND l.method = ? AND l.currency = ?", args: [id || 0, f.source_type, f.source_id, f.method, f.currency] });
      if (Math.abs(round2(Number(t.n) + amount)) > Math.abs(f.amount) + 0.001) refuse(`${f.source_ref} (${f.method_label}) was just lodged by someone else — reload the list`, 'not_available', 409);
    }
    if (reference) {
      const { rows: [dupe] } = await tx.execute({ sql: "SELECT lodgment_number FROM lodgments WHERE status != 'void' AND id != ? AND bank_account_id = ? AND lodgment_date = ? AND LOWER(reference) = LOWER(?)", args: [id || 0, bank.id, date, reference] });
      if (dupe) refuse(`Reference ${reference} is already on lodgment ${dupe.lodgment_number} for this account and date`, 'duplicate_reference', 409);
    }
    const values = [cards ? 'card_settlement' : 'deposit', bank.id, bank.currency, date, reference, expected, actual, charges, diff ? reason : null, text(b.remarks, 1000), lodge ? 'lodged' : 'draft', lodge ? req.employee.id : null];
    let gid = id;
    if (id) {
      const u = await tx.execute({ sql: `UPDATE lodgments SET kind=?, bank_account_id=?, currency=?, lodgment_date=?, reference=?, expected_amount=?, actual_amount=?, bank_charges=?, variance_reason=?, remarks=?, status=?, lodged_by=?, lodged_at=${lodge ? 'CURRENT_TIMESTAMP' : 'NULL'} WHERE id=? AND status='draft'`, args: [...values, id] });
      if (!u.rowsAffected) refuse('Only a draft can be changed — void this lodgment and record it again', 'not_draft', 409);
      await tx.execute({ sql: 'DELETE FROM lodgment_lines WHERE lodgment_id = ?', args: [id] });
    } else {
      const number = await nextNumber(tx, 'lodgments', 'lodgment_number', 'LDG-');
      const r = await tx.execute({ sql: `INSERT INTO lodgments (kind, bank_account_id, currency, lodgment_date, reference, expected_amount, actual_amount, bank_charges, variance_reason, remarks, status, lodged_by, lodged_at, lodgment_number, prepared_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,${lodge ? 'CURRENT_TIMESTAMP' : 'NULL'},?,?)`, args: [...values, number, req.employee.id] });
      gid = Number(r.lastInsertRowid);
    }
    for (const { f, amount } of lines) await tx.execute({ sql: 'INSERT INTO lodgment_lines (lodgment_id, source_type, source_id, method, currency, amount, fund_amount, source, source_ref, cashier, received_from, collection_date, branch_id, branch_name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      args: [gid, f.source_type, f.source_id, f.method, f.currency, amount, f.amount, f.source, f.source_ref, f.cashier || null, f.received_from || null, f.collection_date, f.branch_id || null, f.branch_name || null] });
    await log(tx, gid, lodge ? 'lodged' : id ? 'draft changed' : 'draft saved', `${bank.currency} ${expected.toFixed(2)} expected${lodge ? `, ${actual.toFixed(2)} lodged` : ''}`, req);
    return gid;
  });
}

router.post('/', canPrepare, wrap(async (req, res) => res.status(201).json(await load(await save(req, null)))));
router.put('/:id(\\d+)', canPrepare, wrap(async (req, res) => {
  const g = await load(req.params.id);
  if (g.status !== 'draft') refuse('Only a draft can be changed — void this lodgment and record it again', 'not_draft', 409);
  res.json(await load(await save(req, g.id)));
}));

// Checked against the bank statement: { statement_date, statement_amount,
// bank_charges, variance_reason }. A statement figure different from what was
// recorded becomes the amount lodged, with the reason; the old one is logged.
router.post('/:id(\\d+)/verify', canVerify, wrap(async (req, res) => {
  const g = await load(req.params.id), b = req.body;
  if (g.status !== 'lodged') refuse(`Only a lodgment waiting for verification can be verified (this one is ${g.status})`);
  if ([g.prepared_by, g.lodged_by].some(e => Number(e) === Number(req.employee.id))) refuse('You prepared this lodgment, so someone else has to verify it', 'own_lodgment', 403);
  const date = String(b.statement_date || '');
  if (!isDate(date) || date > storeToday()) refuse('Enter the date it shows on the bank statement');
  if (date < g.lodgment_date) refuse('The statement date is before the lodgment date');
  const amount = money(b.statement_amount, 'The statement amount');
  if (amount == null) refuse('Enter the amount on the bank statement');
  const charges = b.bank_charges == null || b.bank_charges === '' ? g.bank_charges : money(b.bank_charges, 'Bank charges');
  const diff = L.variance({ actual_amount: amount, bank_charges: charges, expected_amount: g.expected_amount });
  const changed = amount !== g.actual_amount || charges !== g.bank_charges;
  // A changed figure needs its own reason, not the one given for the old gap.
  const reason = diff ? text(b.variance_reason) || (changed ? null : g.variance_reason) : null;
  if (diff && !reason) refuse(`The statement is ${Math.abs(diff).toFixed(2)} ${diff < 0 ? 'short of' : 'over'} what was expected — say why`, 'variance_reason');
  await inTx(async tx => {
    const u = await tx.execute({ sql: "UPDATE lodgments SET status='verified', actual_amount=?, bank_charges=?, variance_reason=?, statement_date=?, verified_by=?, verified_at=CURRENT_TIMESTAMP WHERE id=? AND status='lodged'", args: [amount, charges, reason, date, req.employee.id, g.id] });
    if (!u.rowsAffected) refuse('This lodgment changed while you were verifying it — reopen it', 'changed', 409);
    await log(tx, g.id, 'verified', changed ? `Statement shows ${amount.toFixed(2)} with ${charges.toFixed(2)} charges (recorded as ${g.actual_amount.toFixed(2)} with ${g.bank_charges.toFixed(2)})` : `Statement date ${date}`, req);
  });
  res.json(await load(g.id));
}));

// Its money goes back to what can be lodged. A draft can be dropped by
// whoever prepares lodgments; a lodged or verified one needs lodgments_void.
router.post('/:id(\\d+)/void', canView, wrap(async (req, res) => {
  const { can } = require('../lib/permissions');
  const g = await load(req.params.id), reason = text(req.body.reason);
  if (g.status === 'void') refuse('Already void');
  const key = g.status === 'draft' ? 'lodgments_prepare' : 'lodgments_void';
  if (!can(req.employee.permissions, key)) refuse(`Missing permission: ${key}`, 'permission', 403);
  if (g.status !== 'draft' && !reason) refuse('Give a reason for voiding it');
  await inTx(async tx => {
    const u = await tx.execute({ sql: "UPDATE lodgments SET status='void', voided_by=?, voided_at=CURRENT_TIMESTAMP, void_reason=? WHERE id=? AND status=?", args: [req.employee.id, reason, g.id, g.status] });
    if (!u.rowsAffected) refuse('This lodgment changed — reopen it', 'changed', 409);
    await log(tx, g.id, 'voided', `Was ${g.status}${reason ? ` — ${reason}` : ''}`, req);
  });
  res.json(await load(g.id));
}));

// ── Slips and other documents ───────────────────────────────────────────────
// Never served statically (server.js blocks /uploads/lodgment-attachments).
const uploadDir = path.join(__dirname, '../uploads/lodgment-attachments');
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, ['application/pdf', 'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'text/plain', 'text/csv', 'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'].includes(file.mimetype)),
});

router.post('/:id(\\d+)/attachments', requireAnyPermission('lodgments_prepare', 'lodgments_verify'), (req, res, next) => {
  upload.single('file')(req, res, err => err ? res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File is larger than 20 MB' : err.message }) : next());
}, wrap(async (req, res) => {
  const g = await load(req.params.id);
  if (g.status === 'void') refuse('This lodgment is void');
  if (!req.file) refuse('No file uploaded or file type not allowed');
  const unique = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
  const cloud = await cloudUpload(req.file.buffer, { folder: 'pos-system/lodgment-attachments', public_id: unique, resource_type: 'auto' });
  let stored = cloud?.secure_url;
  if (!stored) {
    fs.mkdirSync(uploadDir, { recursive: true });
    stored = `${unique}${path.extname(req.file.originalname)}`;
    fs.writeFileSync(path.join(uploadDir, stored), req.file.buffer);
  }
  await db.execute({ sql: 'INSERT INTO lodgment_attachments (lodgment_id, original_name, stored_name, mime_type, file_size, uploaded_by) VALUES (?,?,?,?,?,?)', args: [g.id, req.file.originalname, stored, req.file.mimetype, req.file.size, req.employee.id] });
  res.status(201).json(await load(g.id));
}));

const attachment = async req => {
  const { rows: [a] } = await db.execute({ sql: 'SELECT a.*, g.status FROM lodgment_attachments a JOIN lodgments g ON g.id = a.lodgment_id WHERE a.id = ? AND a.lodgment_id = ?', args: [req.params.aid, req.params.id] });
  return a || refuse('Not found', 'not_found', 404);
};

router.get('/:id(\\d+)/attachments/:aid/download', canView, wrap(async (req, res) => {
  const a = await attachment(req);
  if (a.stored_name.startsWith('https://')) return res.redirect(a.stored_name.replace('/upload/', '/upload/fl_attachment/'));
  const file = path.join(uploadDir, a.stored_name);
  if (!fs.existsSync(file)) refuse('File missing on server', 'missing', 404);
  res.setHeader('Content-Type', a.mime_type || 'application/octet-stream');
  res.attachment(a.original_name);
  res.sendFile(file);
}));

router.delete('/:id(\\d+)/attachments/:aid', canPrepare, wrap(async (req, res) => {
  const a = await attachment(req);
  if (!['draft', 'lodged'].includes(a.status)) refuse("Documents on a verified lodgment stay on the record and can't be removed");
  if (a.stored_name.startsWith('https://')) await cloudDestroy(a.stored_name, (a.stored_name.match(/\/(image|raw|video)\/upload\//) || [])[1] || 'raw');
  else { try { fs.unlinkSync(path.join(uploadDir, a.stored_name)); } catch (e) { /* already gone */ } }
  await db.execute({ sql: 'DELETE FROM lodgment_attachments WHERE id = ?', args: [a.id] });
  await log(db, a.lodgment_id, 'document removed', a.original_name, req);
  res.json(await load(req.params.id));
}));

module.exports = router;
