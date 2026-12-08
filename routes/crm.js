const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { storeOffsetModifier, storeToday } = require('../lib/storeTime');
const { syncPhoneKeys } = require('../lib/phoneKeys');
const { calcCommission } = require('./commissions');
const { findDuplicateCustomers, isHardDuplicate, hardDuplicateError } = require('./customers');
const { requirePermission, can } = require('../lib/permissions');
const { nextNumber } = require('../lib/nextNumber');
const { liveCustomer, leadCustomerId } = require('../lib/crmLeads');
const crmFollowUps = require('../lib/crmFollowUps');

// Thin insert wrapper other modules can call directly (not an HTTP route,
// so it isn't gated by the router.use(requirePermission('crm')) below) —
// lets a rental status change (or any future system event) show up in a
// customer's CRM activity timeline with no lead/opportunity required,
// since crm_activities.customer_id is an independent FK. `type` is
// free-text/unenforced in the schema, so new types need no migration.
async function logActivity({ customerId, employeeId, type, subject, description, dueDate, completed }) {
  const result = await db.execute({
    sql: `INSERT INTO crm_activities (customer_id, employee_id, type, subject, description, due_date, completed, completed_at) VALUES (?,?,?,?,?,?,?,?)`,
    args: [customerId || null, employeeId || null, type || 'task', subject, description || null, dueDate || null, completed ? 1 : 0, completed ? new Date().toISOString() : null],
  });
  const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM crm_activities WHERE id = ?', args: [Number(result.lastInsertRowid)] });
  return row;
}

const LEAD_SELECT = `SELECT l.*, e.first_name || ' ' || e.last_name as assigned_name, c.customer_number, c.first_name || ' ' || c.last_name as customer_name,
  c.is_rental_customer as customer_is_rental, c.rental_preapproved as customer_rental_preapproved
  FROM crm_leads l LEFT JOIN employees e ON l.assigned_to = e.id LEFT JOIN customers c ON l.customer_id = c.id`;

function parseRequest(lead) {
  if (!lead) return lead;
  try { lead.request = lead.request_json ? JSON.parse(lead.request_json) : null; } catch { lead.request = null; }
  delete lead.request_json;
  return lead;
}

router.use(requirePermission('crm'));

// ── Dashboard ──────────────────────────────────────────────
router.get('/dashboard', async (req, res) => {
  try {
    // A salesperson-flagged employee only ever sees their own pipeline here —
    // every aggregate below is scoped to leads assigned to them / opportunities
    // and activities they own, instead of the store-wide totals a manager sees.
    const mine = !!req.employee?.is_salesperson;
    const meId = req.employee?.id;
    const leadScope = mine ? ' AND assigned_to = ?' : '';
    const leadArgs = mine ? [meId] : [];
    const oppScope = mine ? ' AND employee_id = ?' : '';
    const oppArgs = mine ? [meId] : [];
    const actScope = mine ? ' AND a.employee_id = ?' : '';

    const { rows: leadsByStatus } = await db.execute({ sql: `SELECT status, COUNT(*) as count, COALESCE(SUM(estimated_value),0) as value FROM crm_leads WHERE 1=1${leadScope} GROUP BY status`, args: leadArgs });
    const { rows: oppsByStage } = await db.execute({ sql: `SELECT stage, COUNT(*) as count, COALESCE(SUM(value),0) as value FROM crm_opportunities WHERE stage NOT IN ('closed_won','closed_lost')${oppScope} GROUP BY stage`, args: oppArgs });
    const { rows: [pipelineTotal] } = await db.execute({ sql: `SELECT COALESCE(SUM(value),0) as total FROM crm_opportunities WHERE stage NOT IN ('closed_won','closed_lost')${oppScope}`, args: oppArgs });
    const { rows: [wonThisMonth] } = await db.execute({ sql: `SELECT COUNT(*) as count, COALESCE(SUM(value),0) as value FROM crm_opportunities WHERE stage = 'closed_won' AND strftime('%Y-%m', won_at, ?) = ?${oppScope}`, args: [storeOffsetModifier(), storeToday().slice(0, 7), ...oppArgs] });
    const { rows: upcomingActivities } = await db.execute({ sql: `SELECT a.*, e.first_name || ' ' || e.last_name as employee_name, l.first_name || ' ' || l.last_name as lead_name, l.company as lead_company, c.first_name || ' ' || c.last_name as customer_name FROM crm_activities a LEFT JOIN employees e ON a.employee_id = e.id LEFT JOIN crm_leads l ON a.lead_id = l.id LEFT JOIN customers c ON a.customer_id = c.id WHERE a.completed = 0 AND a.due_date >= datetime('now')${actScope} ORDER BY a.due_date ASC LIMIT 10`, args: mine ? [meId] : [] });
    const { rows: [overdueActivities] } = await db.execute({ sql: `SELECT COUNT(*) as count FROM crm_activities a WHERE a.completed = 0 AND a.due_date < datetime('now')${actScope}`, args: mine ? [meId] : [] });
    const { rows: recentLeads } = await db.execute({ sql: `SELECT l.*, e.first_name || ' ' || e.last_name as assigned_name FROM crm_leads l LEFT JOIN employees e ON l.assigned_to = e.id WHERE 1=1${leadScope} ORDER BY l.created_at DESC LIMIT 5`, args: leadArgs });
    const { rows: [totalLeads] } = await db.execute({ sql: `SELECT COUNT(*) as c FROM crm_leads WHERE 1=1${leadScope}`, args: leadArgs });
    const { rows: [wonLeads] } = await db.execute({ sql: `SELECT COUNT(*) as c FROM crm_leads WHERE status = 'won'${leadScope}`, args: leadArgs });
    const conversionRate = Number(totalLeads.c) > 0 ? Math.round((Number(wonLeads.c) / Number(totalLeads.c)) * 100) : 0;
    res.json({ leadsByStatus, oppsByStage, pipelineTotal, wonThisMonth, upcomingActivities, overdueActivities, recentLeads, conversionRate });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Follow-up prompts ──────────────────────────────────────
// What's waiting on the signed-in person (lib/crmFollowUps.js): leads newly
// assigned to them, their follow-ups due, untouched leads, and — for Sales
// Managers — unassigned ones. Polled by public/js/crm-followups.js.
router.get('/inbox', async (req, res) => {
  try {
    if (!req.employee) return res.json({ count: 0, assigned: [], due: [], stale: [], unassigned: [], summary: {} });
    res.json(await crmFollowUps.inbox(req.employee));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Leads ──────────────────────────────────────────────────
router.get('/leads', async (req, res) => {
  try {
    const { status, assigned_to, search, limit = 200 } = req.query;
    let sql = `SELECT l.id, l.lead_number, l.company, l.first_name, l.last_name, l.email, l.phone, l.source, l.status, l.estimated_value, l.assigned_to, l.customer_id, l.created_at, l.updated_at, l.notes,
      e.first_name || ' ' || e.last_name as assigned_name, c.customer_number, c.first_name || ' ' || c.last_name as customer_name, (SELECT COUNT(*) FROM crm_activities WHERE lead_id = l.id AND completed = 0) as open_activities, (SELECT COUNT(*) FROM crm_opportunities WHERE lead_id = l.id) as opportunities,
      (SELECT COUNT(*) FROM quotations WHERE lead_id = l.id) as quotes, (l.request_json IS NOT NULL) as has_request FROM crm_leads l LEFT JOIN employees e ON l.assigned_to = e.id LEFT JOIN customers c ON l.customer_id = c.id WHERE 1=1`;
    const params = [];
    if (status) { sql += ' AND l.status = ?'; params.push(status); }
    // A salesperson's own leads always win over whatever assigned_to the
    // client asked for — see is_salesperson migration note in database.js.
    if (req.employee?.is_salesperson) { sql += ' AND l.assigned_to = ?'; params.push(req.employee.id); }
    else if (assigned_to === 'none') sql += ' AND l.assigned_to IS NULL';
    else if (assigned_to) { sql += ' AND l.assigned_to = ?'; params.push(assigned_to); }
    if (search) {
      sql += ' AND (l.first_name LIKE ? OR l.last_name LIKE ? OR l.company LIKE ? OR l.email LIKE ? OR l.phone LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s, s, s, s);
    }
    sql += ' ORDER BY l.created_at DESC LIMIT ?';
    params.push(parseInt(limit));
    const { rows } = await db.execute({ sql, args: params });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/leads/:id', async (req, res) => {
  try {
    const { rows: [lead] } = await db.execute({ sql: `${LEAD_SELECT} WHERE l.id = ?`, args: [req.params.id] });
    if (!lead) return res.status(404).json({ error: 'Not found' });
    if (req.employee?.is_salesperson && lead.assigned_to !== req.employee.id) return res.status(403).json({ error: 'Not assigned to you' });
    // Opening it answers the "assigned to you" notice.
    if (req.employee && lead.assigned_to === req.employee.id && !lead.assignment_seen_at) {
      await crmFollowUps.markSeen(lead.id, req.employee.id);
      lead.assignment_seen_at = new Date().toISOString();
    }
    const { rows: activities } = await db.execute({ sql: `SELECT a.*, e.first_name || ' ' || e.last_name as employee_name FROM crm_activities a LEFT JOIN employees e ON a.employee_id = e.id WHERE a.lead_id = ? ORDER BY a.due_date DESC, a.created_at DESC`, args: [lead.id] });
    const { rows: opportunities } = await db.execute({ sql: `SELECT o.*, e.first_name || ' ' || e.last_name as employee_name FROM crm_opportunities o LEFT JOIN employees e ON o.employee_id = e.id WHERE o.lead_id = ? ORDER BY o.created_at DESC`, args: [lead.id] });
    lead.activities = activities;
    lead.opportunities = opportunities;
    const { rows: quotes } = await db.execute({ sql: `SELECT q.id, q.quote_number, q.quote_type, q.status, q.total, q.created_at, b.name as branch_name, (SELECT GROUP_CONCAT(qi.product_id) FROM quotation_items qi WHERE qi.quote_id = q.id) as product_ids FROM quotations q LEFT JOIN branches b ON q.branch_id = b.id WHERE q.lead_id = ? ORDER BY q.created_at`, args: [lead.id] });
    lead.quotes = quotes;
    // Not linked yet: the active customers its email/phone (or name) belong
    // to, for staff to link with one click.
    lead.customer_matches = lead.customer_id ? [] : (await findDuplicateCustomers({ email: lead.email, phone: lead.phone, first_name: lead.first_name, last_name: lead.last_name }))
      .slice(0, 10).map(m => ({ id: m.id, customer_number: m.customer_number, first_name: m.first_name, last_name: m.last_name, email: m.email, phone: m.phone, match_on: m.match_on }));
    res.json(parseRequest(lead));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/leads', async (req, res) => {
  const { first_name, last_name, company, email, phone, source, status, estimated_value, assigned_to, notes, customer_id, request } = req.body;
  if (!first_name || !last_name) return res.status(400).json({ error: 'First and last name required' });
  try {
    const lead_number = await nextNumber(db, 'crm_leads', 'lead_number', 'LEAD-', 5);
    // Linked to the customer it's from when that's known (not converted: the
    // lead stays open until it's won or lost).
    const custId = await leadCustomerId({ customer_id, email, phone });
    const requestJson = request && typeof request === 'object' ? JSON.stringify(request).slice(0, 20000) : null;
    const result = await db.execute({ sql: `INSERT INTO crm_leads (lead_number,first_name,last_name,company,email,phone,source,status,estimated_value,assigned_to,notes,customer_id,request_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, args: [lead_number, first_name, last_name, company||null, email||null, phone||null, source||'other', status||'new', parseFloat(estimated_value||0), assigned_to||null, notes||null, custId, requestJson] });
    const newId = Number(result.lastInsertRowid);
    await crmFollowUps.noteAssignment(newId, null, assigned_to, req.employee?.id || null);
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM crm_leads WHERE id = ?', args: [newId] });
    res.status(201).json(parseRequest(row));
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.put('/leads/:id', async (req, res) => {
  try {
    const { rows: [lead] } = await db.execute({ sql: 'SELECT * FROM crm_leads WHERE id = ?', args: [req.params.id] });
    if (!lead) return res.status(404).json({ error: 'Not found' });
    const { first_name, last_name, company, email, phone, source, status, estimated_value, assigned_to, notes } = req.body;
    await db.execute({ sql: `UPDATE crm_leads SET first_name=?,last_name=?,company=?,email=?,phone=?,source=?,status=?,estimated_value=?,assigned_to=?,notes=?,updated_at=datetime('now') WHERE id=?`, args: [first_name||lead.first_name, last_name||lead.last_name, company||null, email||null, phone||null, source||lead.source, status||lead.status, parseFloat(estimated_value||0), assigned_to||null, notes||null, req.params.id] });
    await crmFollowUps.noteAssignment(lead.id, lead.assigned_to, assigned_to, req.employee?.id || null);
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM crm_leads WHERE id = ?', args: [req.params.id] });
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.patch('/leads/:id/status', async (req, res) => {
  try {
    const { status } = req.body;
    const valid = ['new','contacted','qualified','proposal','negotiation','won','lost'];
    if (!valid.includes(status)) return res.status(400).json({ error: 'Invalid status' });
    await db.execute({ sql: "UPDATE crm_leads SET status=?,updated_at=datetime('now') WHERE id=?", args: [status, req.params.id] });
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM crm_leads WHERE id = ?', args: [req.params.id] });
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Ties a lead to an existing customer without closing it (Convert to
// Customer marks it won) — e.g. a website request from someone already in
// the POS. customer_id null unlinks.
router.patch('/leads/:id/customer', async (req, res) => {
  try {
    const { rows: [lead] } = await db.execute({ sql: 'SELECT id FROM crm_leads WHERE id = ?', args: [req.params.id] });
    if (!lead) return res.status(404).json({ error: 'Not found' });
    let custId = null;
    if (req.body?.customer_id) {
      const c = await liveCustomer(req.body.customer_id);
      if (!c) return res.status(404).json({ error: 'That customer is not active' });
      custId = c.id;
    }
    await db.execute({ sql: "UPDATE crm_leads SET customer_id=?,updated_at=datetime('now') WHERE id=?", args: [custId, lead.id] });
    const { rows: [row] } = await db.execute({ sql: `${LEAD_SELECT} WHERE l.id = ?`, args: [lead.id] });
    res.json(parseRequest(row));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/leads/:id/convert', async (req, res) => {
  try {
    const { rows: [lead] } = await db.execute({ sql: 'SELECT * FROM crm_leads WHERE id = ?', args: [req.params.id] });
    if (!lead) return res.status(404).json({ error: 'Not found' });
    if (lead.customer_id) return res.status(400).json({ error: 'Already converted to customer' });

    const { link_customer_id, force } = req.body || {};

    // Guard against creating a duplicate customer record: match on email,
    // phone, or full name. Skipped once the caller has already chosen how
    // to proceed (linking to a specific match, or forcing a new record).
    // A phone/email match can't be forced past — only linked to.
    if (!link_customer_id) {
      const matches = await findDuplicateCustomers({ email: lead.email, phone: lead.phone, first_name: lead.first_name, last_name: lead.last_name });
      if (matches.some(isHardDuplicate)) return res.status(409).json(hardDuplicateError(matches));
      if (matches.length && !force) return res.status(409).json({ error: 'Possible duplicate customer', matches });
    }

    if (link_customer_id) {
      const { rows: [customer] } = await db.execute({ sql: 'SELECT * FROM customers WHERE id = ?', args: [link_customer_id] });
      if (!customer) return res.status(404).json({ error: 'Customer to link not found' });
      await db.execute({ sql: "UPDATE crm_leads SET customer_id=?,status='won',updated_at=datetime('now') WHERE id=?", args: [customer.id, lead.id] });
      return res.json({ customer, message: 'Lead linked to existing customer' });
    }

    const convTx = await db.transaction('write');
    let committed = false;
    try {
      const customer_number = await nextNumber(convTx, 'customers', 'customer_number', 'CUST-', 4);
      const result = await convTx.execute({ sql: `INSERT INTO customers (customer_number,first_name,last_name,email,phone,notes) VALUES (?,?,?,?,?,?)`, args: [customer_number, lead.first_name, lead.last_name, lead.email, lead.phone, lead.notes] });
      const custId = Number(result.lastInsertRowid);
      await convTx.execute({ sql: "UPDATE crm_leads SET customer_id=?,status='won',updated_at=datetime('now') WHERE id=?", args: [custId, lead.id] });
      await convTx.commit();
      committed = true;
      const { rows: [customer] } = await db.execute({ sql: 'SELECT * FROM customers WHERE id = ?', args: [custId] });
      try { await syncPhoneKeys(db, custId, customer.phone); } catch(e) {}
      res.json({ customer, message: 'Lead converted to customer' });
    } catch(e) {
      // Once committed, the customer is saved — rolling back a closed transaction
      // throws and would crash the process (unhandled rejection), so only
      // roll back if the commit itself never happened.
      if (!committed) await convTx.rollback();
      res.status(committed ? 500 : 400).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/leads/:id', async (req, res) => {
  try {
    await db.execute({ sql: 'DELETE FROM crm_activities WHERE lead_id = ?', args: [req.params.id] });
    await db.execute({ sql: 'DELETE FROM crm_opportunities WHERE lead_id = ?', args: [req.params.id] });
    await db.execute({ sql: 'DELETE FROM crm_leads WHERE id = ?', args: [req.params.id] });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Opportunities ──────────────────────────────────────────
router.get('/opportunities', async (req, res) => {
  try {
    const { stage, employee_id, lead_id } = req.query;
    let sql = `SELECT o.*, e.first_name || ' ' || e.last_name as employee_name, l.first_name || ' ' || l.last_name as lead_name, l.company as lead_company, c.first_name || ' ' || c.last_name as customer_name, q.quote_number FROM crm_opportunities o LEFT JOIN employees e ON o.employee_id = e.id LEFT JOIN crm_leads l ON o.lead_id = l.id LEFT JOIN customers c ON o.customer_id = c.id LEFT JOIN quotations q ON o.quote_id = q.id WHERE 1=1`;
    const params = [];
    if (stage) { sql += ' AND o.stage = ?'; params.push(stage); }
    if (req.employee?.is_salesperson) { sql += ' AND o.employee_id = ?'; params.push(req.employee.id); }
    else if (employee_id) { sql += ' AND o.employee_id = ?'; params.push(employee_id); }
    if (lead_id) { sql += ' AND o.lead_id = ?'; params.push(lead_id); }
    sql += ' ORDER BY o.created_at DESC';
    const { rows } = await db.execute({ sql, args: params });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/opportunities/:id', async (req, res) => {
  try {
    const { rows: [opp] } = await db.execute({ sql: `SELECT o.*, e.first_name || ' ' || e.last_name as employee_name, l.first_name || ' ' || l.last_name as lead_name, l.company as lead_company, c.first_name || ' ' || c.last_name as customer_name, q.quote_number FROM crm_opportunities o LEFT JOIN employees e ON o.employee_id = e.id LEFT JOIN crm_leads l ON o.lead_id = l.id LEFT JOIN customers c ON o.customer_id = c.id LEFT JOIN quotations q ON o.quote_id = q.id WHERE o.id = ?`, args: [req.params.id] });
    if (!opp) return res.status(404).json({ error: 'Not found' });
    if (req.employee?.is_salesperson && opp.employee_id !== req.employee.id) return res.status(403).json({ error: 'Not your opportunity' });
    const { rows: activities } = await db.execute({ sql: `SELECT a.*, e.first_name || ' ' || e.last_name as employee_name FROM crm_activities a LEFT JOIN employees e ON a.employee_id = e.id WHERE a.opportunity_id = ? ORDER BY a.due_date DESC`, args: [opp.id] });
    opp.activities = activities;
    res.json(opp);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Lead types ─────────────────────────────────────────────
// The opportunity form's Lead list (Bid, Email, WhatsApp…), in the order
// they were added; stored on the opportunity as text in
// crm_opportunities.lead_type.
router.get('/lead-types', async (req, res) => {
  try {
    const { rows } = await db.execute('SELECT id, name FROM crm_lead_types ORDER BY id');
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Adds a lead type, or returns the existing one if the name (any case) is
// already listed.
router.post('/lead-types', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim().replace(/\s+/g, ' ');
    if (!name) return res.status(400).json({ error: 'Lead type name is required' });
    if (name.length > 60) return res.status(400).json({ error: 'Lead type name is too long' });
    await db.execute({ sql: 'INSERT OR IGNORE INTO crm_lead_types (name, created_by) VALUES (?, ?)', args: [name, req.employee?.id || null] });
    const { rows } = await db.execute({ sql: 'SELECT id, name FROM crm_lead_types WHERE name = ?', args: [name] });
    res.json(rows[0]);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/opportunities', async (req, res) => {
  const { title, lead_id, lead_type, customer_id, employee_id, stage, probability, value, expected_close, notes } = req.body;
  if (!title) return res.status(400).json({ error: 'Title required' });
  try {
    const opp_number = await nextNumber(db, 'crm_opportunities', 'opp_number', 'OPP-', 5);
    // A new opportunity is always owned by whoever is creating it — even a
    // sales_manager creating one gets assigned to themselves and has to use
    // the dedicated reassign endpoint below to hand it off. Any employee_id
    // the client sent is ignored. Falls back to the body's value only for a
    // system/API-key caller with no logged-in employee to attribute it to.
    const ownerId = req.employee?.id || employee_id || null;
    const result = await db.execute({ sql: `INSERT INTO crm_opportunities (opp_number,title,lead_id,lead_type,customer_id,employee_id,stage,probability,value,expected_close,notes) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, args: [opp_number, title, lead_id||null, String(lead_type || '').trim() || null, customer_id||null, ownerId, stage||'qualification', parseInt(probability||50), parseFloat(value||0), expected_close||null, notes||null] });
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM crm_opportunities WHERE id = ?', args: [Number(result.lastInsertRowid)] });
    res.status(201).json(row);
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.put('/opportunities/:id', async (req, res) => {
  try {
    const { rows: [opp] } = await db.execute({ sql: 'SELECT * FROM crm_opportunities WHERE id = ?', args: [req.params.id] });
    if (!opp) return res.status(404).json({ error: 'Not found' });
    if (req.employee?.is_salesperson && opp.employee_id !== req.employee.id) return res.status(403).json({ error: 'Not your opportunity' });
    const { title, lead_id, lead_type, customer_id, employee_id, stage, probability, value, expected_close, notes, lost_reason } = req.body;
    // The form no longer picks a lead record (it sends lead_type instead) —
    // an existing link is kept unless lead_id is sent explicitly.
    const leadId = lead_id === undefined ? opp.lead_id : (lead_id || null);
    const leadType = lead_type === undefined ? opp.lead_type : (String(lead_type || '').trim() || null);
    // Reassigning to a different salesperson is a sales_manager-only action —
    // see PATCH /:id/reassign. A plain edit here can't change who owns it.
    const ownerId = can(req.employee?.permissions, 'sales_manager') ? (employee_id || null) : opp.employee_id;
    const isWon = stage === 'closed_won' && opp.stage !== 'closed_won';
    await db.execute({ sql: `UPDATE crm_opportunities SET title=?,lead_id=?,lead_type=?,customer_id=?,employee_id=?,stage=?,probability=?,value=?,expected_close=?,notes=?,lost_reason=?,won=?,won_at=?,updated_at=datetime('now') WHERE id=?`, args: [title||opp.title, leadId, leadType, customer_id||null, ownerId, stage||opp.stage, parseInt(probability||opp.probability), parseFloat(value||opp.value), expected_close||null, notes||null, lost_reason||null, isWon ? 1 : (stage === 'closed_won' ? opp.won : 0), isWon ? new Date().toISOString() : opp.won_at, req.params.id] });
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM crm_opportunities WHERE id = ?', args: [req.params.id] });
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Reassigning to a different salesperson is deliberately its own endpoint,
// gated separately from the general PUT above — mirrors
// routes/quotations.js PATCH /:id/reassign.
router.patch('/opportunities/:id/reassign', requirePermission('sales_manager'), async (req, res) => {
  try {
    const { employee_id } = req.body;
    if (!employee_id) return res.status(400).json({ error: 'employee_id required' });
    const { rows: [opp] } = await db.execute({ sql: 'SELECT * FROM crm_opportunities WHERE id = ?', args: [req.params.id] });
    if (!opp) return res.status(404).json({ error: 'Not found' });
    await db.execute({ sql: "UPDATE crm_opportunities SET employee_id=?,updated_at=datetime('now') WHERE id=?", args: [employee_id, req.params.id] });
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM crm_opportunities WHERE id = ?', args: [req.params.id] });
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.patch('/opportunities/:id/stage', async (req, res) => {
  try {
    const { stage, lost_reason } = req.body;
    const valid = ['qualification','proposal','negotiation','closed_won','closed_lost'];
    if (!valid.includes(stage)) return res.status(400).json({ error: 'Invalid stage' });
    const { rows: [opp] } = await db.execute({ sql: 'SELECT * FROM crm_opportunities WHERE id = ?', args: [req.params.id] });
    if (!opp) return res.status(404).json({ error: 'Not found' });
    if (req.employee?.is_salesperson && opp.employee_id !== req.employee.id) return res.status(403).json({ error: 'Not your opportunity' });
    const isWon = stage === 'closed_won';
    await db.execute({ sql: `UPDATE crm_opportunities SET stage=?,won=?,won_at=?,lost_reason=?,updated_at=datetime('now') WHERE id=?`, args: [stage, isWon ? 1 : 0, isWon ? new Date().toISOString() : null, lost_reason||null, req.params.id] });
    if (isWon && opp.lead_id) {
      await db.execute({ sql: "UPDATE crm_leads SET status='won',updated_at=datetime('now') WHERE id=?", args: [opp.lead_id] });
    }
    if (stage === 'closed_lost' && opp.lead_id) {
      await db.execute({ sql: "UPDATE crm_leads SET status='lost',updated_at=datetime('now') WHERE id=?", args: [opp.lead_id] });
    }
    // Auto-calculate commission on won deal
    if (isWon && opp.employee_id && opp.value > 0) {
      try { await calcCommission(opp.employee_id, opp.value, 'opportunity', opp.id, opp.opp_number); } catch(e) {}
    }
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM crm_opportunities WHERE id = ?', args: [req.params.id] });
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/opportunities/:id', async (req, res) => {
  try {
    if (req.employee?.is_salesperson) {
      const { rows: [opp] } = await db.execute({ sql: 'SELECT employee_id FROM crm_opportunities WHERE id = ?', args: [req.params.id] });
      if (opp && opp.employee_id !== req.employee.id) return res.status(403).json({ error: 'Not your opportunity' });
    }
    await db.execute({ sql: 'DELETE FROM crm_activities WHERE opportunity_id = ?', args: [req.params.id] });
    await db.execute({ sql: 'DELETE FROM crm_opportunities WHERE id = ?', args: [req.params.id] });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Activities ─────────────────────────────────────────────
router.get('/activities', async (req, res) => {
  try {
    const { completed, employee_id, lead_id, opportunity_id, overdue } = req.query;
    let sql = `SELECT a.*, e.first_name || ' ' || e.last_name as employee_name, l.first_name || ' ' || l.last_name as lead_name, l.company as lead_company, o.title as opp_title, c.first_name || ' ' || c.last_name as customer_name FROM crm_activities a LEFT JOIN employees e ON a.employee_id = e.id LEFT JOIN crm_leads l ON a.lead_id = l.id LEFT JOIN crm_opportunities o ON a.opportunity_id = o.id LEFT JOIN customers c ON a.customer_id = c.id WHERE 1=1`;
    const params = [];
    if (completed !== undefined) { sql += ' AND a.completed = ?'; params.push(completed === 'true' ? 1 : 0); }
    if (req.employee?.is_salesperson) { sql += ' AND a.employee_id = ?'; params.push(req.employee.id); }
    else if (employee_id) { sql += ' AND a.employee_id = ?'; params.push(employee_id); }
    if (lead_id) { sql += ' AND a.lead_id = ?'; params.push(lead_id); }
    if (opportunity_id) { sql += ' AND a.opportunity_id = ?'; params.push(opportunity_id); }
    if (overdue === 'true') { sql += " AND a.completed = 0 AND a.due_date < datetime('now')"; }
    sql += ' ORDER BY a.completed ASC, a.due_date ASC, a.created_at DESC LIMIT 200';
    const { rows } = await db.execute({ sql, args: params });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/activities', async (req, res) => {
  const { lead_id, opportunity_id, customer_id, employee_id, type, subject, description, due_date } = req.body;
  if (!subject) return res.status(400).json({ error: 'Subject required' });
  try {
    const result = await db.execute({ sql: `INSERT INTO crm_activities (lead_id,opportunity_id,customer_id,employee_id,type,subject,description,due_date) VALUES (?,?,?,?,?,?,?,?)`, args: [lead_id||null, opportunity_id||null, customer_id||null, employee_id||null, type||'task', subject, description||null, due_date||null] });
    // The salesperson logging an activity on their lead has picked it up.
    if (lead_id && req.employee) await crmFollowUps.markSeen(lead_id, req.employee.id);
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM crm_activities WHERE id = ?', args: [Number(result.lastInsertRowid)] });
    res.status(201).json(row);
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.put('/activities/:id', async (req, res) => {
  try {
    const { rows: [act] } = await db.execute({ sql: 'SELECT * FROM crm_activities WHERE id = ?', args: [req.params.id] });
    if (!act) return res.status(404).json({ error: 'Not found' });
    const { type, subject, description, due_date, outcome, employee_id } = req.body;
    await db.execute({ sql: 'UPDATE crm_activities SET type=?,subject=?,description=?,due_date=?,outcome=?,employee_id=? WHERE id=?', args: [type||act.type, subject||act.subject, description||null, due_date||null, outcome||null, employee_id||null, req.params.id] });
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM crm_activities WHERE id = ?', args: [req.params.id] });
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.patch('/activities/:id/complete', async (req, res) => {
  try {
    const { outcome } = req.body;
    await db.execute({ sql: "UPDATE crm_activities SET completed=1,completed_at=datetime('now'),outcome=? WHERE id=?", args: [outcome||null, req.params.id] });
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM crm_activities WHERE id = ?', args: [req.params.id] });
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.patch('/activities/:id/reopen', async (req, res) => {
  try {
    await db.execute({ sql: 'UPDATE crm_activities SET completed=0,completed_at=NULL WHERE id=?', args: [req.params.id] });
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM crm_activities WHERE id = ?', args: [req.params.id] });
    res.json(row);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/activities/:id', async (req, res) => {
  try {
    await db.execute({ sql: 'DELETE FROM crm_activities WHERE id = ?', args: [req.params.id] });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
module.exports.logActivity = logActivity;
