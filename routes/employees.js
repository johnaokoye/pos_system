const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { db } = require('../database');
const { createSession, destroySession, setSessionCookie, clearSessionCookie, readCookie } = require('../lib/sessionAuth');
const { logActivity, clientIp } = require('../lib/sessionActivity');
const { can, requireAuth, requirePermission, requireAnyPermission, canSignApprovals } = require('../lib/permissions');
const { nextNumber } = require('../lib/nextNumber');
const { uploadSignature } = require('../lib/signatures');
const { staffSettings, staffStatus, staffReport } = require('../lib/staffPurchases');

// True once a password has been migrated to a bcrypt hash (bcryptjs always
// produces $2a$/$2b$-prefixed output). Plaintext legacy passwords never
// start with '$2', which is what makes the lazy migration below safe.
function isBcryptHash(value) {
  return typeof value === 'string' && value.startsWith('$2');
}

// Shared by POST /login and GET /me — mutates emp with the branch list the
// frontend's branch picker expects. `emp.permissions` must already be the
// parsed object (not the raw JSON string) by the time this runs.
async function attachBranches(emp) {
  if (emp.portal_supplier_id) { emp.branches = []; emp.weather_branch = null; return; }
  if (emp.permissions && emp.permissions.multi_branch_access) {
    // multi_branch_access on the security group is the whole gate — every
    // active branch is available, not just whatever happens to be in
    // employee_branches (that join table has no UI to manage beyond
    // "Default Branch," so it was never a reliable per-employee allowlist).
    // The employee's own default_branch_id still drives which one is
    // pre-selected in every branch picker that reads is_default.
    const { rows: branches } = await db.execute({ sql: `SELECT b.id, b.branch_code, b.name, b.currency, b.city, b.state, COALESCE(b.is_warehouse, 0) AS is_warehouse, COALESCE(b.is_rental_yard, 0) AS is_rental_yard, CASE WHEN b.id = ? THEN 1 ELSE 0 END as is_default FROM branches b WHERE b.active = 1 ORDER BY b.name`, args: [emp.default_branch_id || null] });
    emp.branches = branches;
  } else {
    emp.branches = emp.default_branch_id
      ? (await db.execute({ sql: `SELECT b.id, b.branch_code, b.name, b.currency, b.city, b.state, COALESCE(b.is_warehouse, 0) AS is_warehouse, COALESCE(b.is_rental_yard, 0) AS is_rental_yard, 1 as is_default FROM branches b WHERE b.id = ? AND b.active = 1`, args: [emp.default_branch_id] })).rows
      : [];
  }
  // Where the Home page's weather comes from when the employee has no branch,
  // or their branch has no city set: the Drax Hall branch (the owner's choice).
  const { rows: [fallback] } = await db.execute("SELECT name, city, state, currency FROM branches WHERE name = 'Drax Hall' AND active = 1 LIMIT 1");
  emp.weather_branch = fallback || null;
}

// requireAuth only, not requirePermission('employees') — this list is used
// as a general employee-picker lookup across ~13 unrelated features (CRM,
// commissions, security groups, etc.), not just the Employees management
// screen itself. Restricting it to the `employees` permission would break
// every one of those pickers for roles that don't manage employees.
// Supplier / freight forwarder logins aren't staff, so they're left out unless
// asked for (?external=1: the Employees and Active Sessions screens).
router.get('/', requireAuth, async (req, res) => {
  try {
    const { rows: employees } = await db.execute({ sql: `SELECT e.id, e.employee_number, e.first_name, e.last_name, e.username, e.role, e.active, e.created_at, e.security_group_id, e.default_branch_id, e.must_change_password, e.is_driver, e.is_operator, e.is_security, e.is_salesperson, e.email, e.portal_supplier_id, ps.name as portal_supplier_name, sg.name as security_group_name, b.name as default_branch_name
      FROM employees e
      LEFT JOIN suppliers ps ON e.portal_supplier_id = ps.id
      LEFT JOIN security_groups sg ON e.security_group_id = sg.id
      LEFT JOIN branches b ON e.default_branch_id = b.id
      ${req.query.external ? '' : 'WHERE e.portal_supplier_id IS NULL'}
      ORDER BY e.first_name`, args: [] });
    // One batched query for every employee's branches instead of one query
    // per employee — this list is a lookup used across ~13 unrelated
    // features (see comment above), so it's hit constantly.
    if (employees.length) {
      const placeholders = employees.map(() => '?').join(',');
      const { rows: allBranches } = await db.execute({
        sql: `SELECT eb.employee_id, b.id, b.branch_code, b.name, eb.is_default FROM branches b JOIN employee_branches eb ON b.id = eb.branch_id WHERE b.active = 1 AND eb.employee_id IN (${placeholders})`,
        args: employees.map(e => e.id),
      });
      const byEmployee = {};
      for (const row of allBranches) { (byEmployee[row.employee_id] = byEmployee[row.employee_id] || []).push(row); }
      for (const emp of employees) emp.branches = byEmployee[emp.id] || [];

      const { rows: allSkills } = await db.execute({
        sql: `SELECT es.employee_id, ts.id, ts.name FROM technician_skills ts JOIN employee_skills es ON ts.id = es.skill_id WHERE es.employee_id IN (${placeholders})`,
        args: employees.map(e => e.id),
      });
      const skillsByEmployee = {};
      for (const row of allSkills) { (skillsByEmployee[row.employee_id] = skillsByEmployee[row.employee_id] || []).push(row); }
      for (const emp of employees) emp.skills = skillsByEmployee[emp.id] || [];
    }
    res.json(employees);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// "Copy from existing employee" on create. The employee-row fields (security
// group, default branch, driver/operator/security/salesperson flags, skills)
// are prefilled by the form and sent as normal fields; this copies the
// associations that live in other tables and aren't on the form. Each
// option defaults to on unless explicitly false. Commission assignments
// are copied only if still current or upcoming, starting no earlier than
// today so the new hire isn't back-dated onto a plan.
async function copyEmployeeAssociations(sourceId, newId, opts) {
  if (opts.branches !== false) {
    await db.execute({ sql: `INSERT OR IGNORE INTO employee_branches (employee_id, branch_id, is_default)
      SELECT ?, branch_id, 0 FROM employee_branches WHERE employee_id = ?`, args: [newId, sourceId] });
  }
  if (opts.drawers !== false) {
    await db.execute({ sql: `INSERT OR IGNORE INTO drawer_employee_access (drawer_id, employee_id, can_use, can_reconcile)
      SELECT drawer_id, ?, can_use, can_reconcile FROM drawer_employee_access WHERE employee_id = ?`, args: [newId, sourceId] });
  }
  if (opts.commissions !== false) {
    const today = new Date().toISOString().slice(0, 10);
    await db.execute({ sql: `INSERT INTO employee_commission_plans (employee_id, plan_id, effective_from, effective_to)
      SELECT ?, plan_id, MAX(effective_from, ?), effective_to FROM employee_commission_plans
      WHERE employee_id = ? AND (effective_to IS NULL OR effective_to >= ?)`, args: [newId, today, sourceId, today] });
  }
  if (opts.targets !== false) {
    await db.execute({ sql: `INSERT OR IGNORE INTO sales_targets (employee_id, hourly_target, daily_target, weekly_target, monthly_target)
      SELECT ?, hourly_target, daily_target, weekly_target, monthly_target FROM sales_targets WHERE employee_id = ?`, args: [newId, sourceId] });
  }
}

// ── Staff purchases (lib/staffPurchases.js) ──────────────────────────────
// Report: every staff account's purchases in a period (?period=YYYY-MM, or
// YYYY when the limit is yearly; default the current one).
// Opened from Accounts → Accounts Receivable, so `accounts` reads it too.
router.get('/staff-purchases', requireAnyPermission('employees', 'accounts'), async (req, res) => {
  try { res.json(await staffReport(db, req.query.period || null)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

async function staffAccountPayload(employeeId) {
  const { rows: [emp] } = await db.execute({ sql: 'SELECT id, staff_purchase_tier, staff_purchase_limit FROM employees WHERE id = ?', args: [employeeId] });
  if (!emp) return null;
  const { rows: [cust] } = await db.execute({ sql: 'SELECT id, customer_number, first_name, last_name, active FROM customers WHERE staff_employee_id = ?', args: [employeeId] });
  return {
    employee_id: emp.id,
    tier: emp.staff_purchase_tier === 'manager' ? 'manager' : 'staff',
    own_limit: emp.staff_purchase_limit,
    settings: await staffSettings(db),
    customer: cust || null,
    status: cust ? await staffStatus(db, cust.id) : null,
  };
}

router.get('/:id/staff-account', requirePermission('employees'), async (req, res) => {
  try {
    const out = await staffAccountPayload(req.params.id);
    if (!out) return res.status(404).json({ error: 'Employee not found' });
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Give an employee their staff account: link an existing customer
// (customer_id — a cash customer not already someone's staff account) or
// create a new cash customer in their name.
router.post('/:id/staff-account', requirePermission('employees_staff_accounts'), async (req, res) => {
  try {
    const { rows: [emp] } = await db.execute({ sql: 'SELECT id, first_name, last_name, active FROM employees WHERE id = ?', args: [req.params.id] });
    if (!emp) return res.status(404).json({ error: 'Employee not found' });
    if (!emp.active) return res.status(400).json({ error: 'This employee is inactive' });
    const { rows: [already] } = await db.execute({ sql: 'SELECT customer_number FROM customers WHERE staff_employee_id = ?', args: [emp.id] });
    if (already) return res.status(409).json({ error: `${emp.first_name} ${emp.last_name} already has staff account ${already.customer_number}` });
    let customerId = Number(req.body.customer_id) || null;
    if (customerId) {
      const { rows: [c] } = await db.execute({ sql: 'SELECT id, customer_number, active, customer_type, staff_employee_id FROM customers WHERE id = ?', args: [customerId] });
      if (!c) return res.status(404).json({ error: 'Customer not found' });
      if (!c.active) return res.status(400).json({ error: `${c.customer_number} is inactive` });
      if (String(c.customer_type || '').toLowerCase() === 'credit') return res.status(400).json({ error: `${c.customer_number} is a credit account — staff purchases are cash only, so link a cash customer or create a new account` });
      if (c.staff_employee_id) return res.status(409).json({ error: `${c.customer_number} is already another employee's staff account` });
      await db.execute({ sql: 'UPDATE customers SET staff_employee_id = ? WHERE id = ?', args: [emp.id, customerId] });
    } else {
      const customer_number = await nextNumber(db, 'customers', 'customer_number', 'CUST-', 4);
      const r = await db.execute({
        sql: "INSERT INTO customers (customer_number, first_name, last_name, customer_type, notes, staff_employee_id) VALUES (?, ?, ?, 'cash', ?, ?)",
        args: [customer_number, emp.first_name, emp.last_name, 'Staff account — staff purchases', emp.id],
      });
      customerId = Number(r.lastInsertRowid);
    }
    res.status(201).json(await staffAccountPayload(emp.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Unlink: the customer stays (with its sales); it just stops being a staff account.
router.delete('/:id/staff-account', requirePermission('employees_staff_accounts'), async (req, res) => {
  try {
    await db.execute({ sql: 'UPDATE customers SET staff_employee_id = NULL WHERE staff_employee_id = ?', args: [req.params.id] });
    res.json(await staffAccountPayload(req.params.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Limit tier ('staff' | 'manager') and an optional personal limit (blank =
// the tier's limit from Settings).
router.put('/:id/staff-purchase', requirePermission('employees_staff_accounts'), async (req, res) => {
  try {
    const tier = req.body.tier === 'manager' ? 'manager' : 'staff';
    const raw = req.body.limit;
    let limit = null;
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      limit = parseFloat(raw);
      if (!Number.isFinite(limit) || limit < 0) return res.status(400).json({ error: 'The personal limit must be an amount of 0 or more' });
    }
    const r = await db.execute({ sql: 'UPDATE employees SET staff_purchase_tier = ?, staff_purchase_limit = ? WHERE id = ?', args: [tier, limit, req.params.id] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Employee not found' });
    res.json(await staffAccountPayload(req.params.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// An employee's work email (CRM lead-assigned emails); only saved when the
// body carries `email`. Returns an error message, or null.
function employeeEmailError(body) {
  const email = String(body.email || '').trim();
  return 'email' in body && email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? 'Enter a valid email address for the employee' : null;
}
async function saveEmployeeEmail(id, value) {
  await db.execute({ sql: 'UPDATE employees SET email = ? WHERE id = ?', args: [String(value || '').trim() || null, id] });
}
// A username already in use (active or not) says whose it is: the employee is
// often there but inactive, so hidden by the list's Active filter.
async function saveEmployeeError(e, username) {
  if (!/UNIQUE constraint failed: employees\.username/.test(e.message)) return e.message;
  const { rows: [x] } = await db.execute({ sql: 'SELECT employee_number, first_name, last_name, active FROM employees WHERE username = ?', args: [username] });
  if (!x) return `The username "${username}" is already in use — choose another`;
  return `The username "${username}" already belongs to ${x.first_name} ${x.last_name} (${x.employee_number}${Number(x.active) ? '' : ', inactive'}). ${Number(x.active) ? 'Edit that employee, or choose another username.' : 'Set the status filter to Inactive to find and reactivate them, or choose another username.'}`;
}

// A supplier / freight forwarder's login (portal_supplier_id): signs in with a
// password and sees only their own POs (routes/forwarder.js). It holds no
// security group, branch or staff role, and its PIN is random so it can't sign
// in with one or be matched by a PIN approval. Returns the fields to save.
async function portalAccount(body, existing) {
  const id = 'portal_supplier_id' in body ? Number(body.portal_supplier_id) || null : existing?.portal_supplier_id || null;
  if (!id) return { portal_supplier_id: null };
  const { rows: [s] } = await db.execute({ sql: 'SELECT id FROM suppliers WHERE id = ?', args: [id] });
  if (!s) throw new Error('Choose the supplier this login is for');
  if (!body.password && !existing?.password) throw new Error('Set a login password for the supplier');
  return { portal_supplier_id: id, security_group_id: null, default_branch_id: null, is_driver: 0, is_operator: 0, is_security: 0, is_salesperson: 0, skill_ids: [], copy_from_id: null, pin: crypto.randomBytes(16).toString('hex') };
}

// Adding needs employees_add and changing an existing employee employees_edit
// (owner's rule, 2026-12-22): the form sets the PIN and security group, so any
// other Employees permission must not reach it.
router.post('/', requirePermission('employees_add'), async (req, res) => {
  let portal;
  try { portal = await portalAccount(req.body); } catch (e) { return res.status(400).json({ error: e.message }); }
  const { first_name, last_name, username, pin, password, must_change_password, security_group_id, default_branch_id, is_driver, is_operator, is_security, is_salesperson, skill_ids, copy_from_id, copy_options } = { ...req.body, ...portal };
  if (!first_name || !last_name || !username || !pin) return res.status(400).json({ error: 'Required fields missing' });
  if (employeeEmailError(req.body)) return res.status(400).json({ error: employeeEmailError(req.body) });
  try {
    const employee_number = await nextNumber(db, 'employees', 'employee_number', 'EMP-', 4);
    const passwordHash = password ? await bcrypt.hash(password, 10) : null;
    const result = await db.execute({ sql: 'INSERT INTO employees (employee_number,first_name,last_name,username,pin,password,must_change_password,security_group_id,default_branch_id,is_driver,is_operator,is_security,is_salesperson) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', args: [employee_number, first_name, last_name, username, pin, passwordHash, must_change_password ? 1 : 0, security_group_id || null, default_branch_id || null, is_driver ? 1 : 0, is_operator ? 1 : 0, is_security ? 1 : 0, is_salesperson ? 1 : 0] });
    const newId = Number(result.lastInsertRowid);
    if (portal.portal_supplier_id) await db.execute({ sql: 'UPDATE employees SET portal_supplier_id = ? WHERE id = ?', args: [portal.portal_supplier_id, newId] });
    if ('email' in req.body) await saveEmployeeEmail(newId, req.body.email);
    if (default_branch_id) {
      await db.execute({ sql: 'INSERT OR IGNORE INTO employee_branches (employee_id, branch_id, is_default) VALUES (?,?,1)', args: [newId, default_branch_id] });
    }
    if (Array.isArray(skill_ids)) {
      for (const skillId of skill_ids) {
        await db.execute({ sql: 'INSERT OR IGNORE INTO employee_skills (employee_id, skill_id) VALUES (?,?)', args: [newId, skillId] });
      }
    }
    if (copy_from_id) await copyEmployeeAssociations(Number(copy_from_id), newId, copy_options || {});
    const { rows: [emp] } = await db.execute({ sql: `SELECT e.id,e.employee_number,e.first_name,e.last_name,e.username,e.role,e.active,e.security_group_id,e.default_branch_id,e.is_driver,e.is_operator,e.is_security,e.is_salesperson,e.email,e.portal_supplier_id,sg.name as security_group_name,b.name as default_branch_name FROM employees e LEFT JOIN security_groups sg ON e.security_group_id=sg.id LEFT JOIN branches b ON e.default_branch_id=b.id WHERE e.id=?`, args: [newId] });
    res.status(201).json(emp);
  } catch (e) {
    res.status(400).json({ error: await saveEmployeeError(e, username) });
  }
});

// Your own password, or anyone's with employees_edit (owner's rule,
// 2026-12-22). The change-password window only collects a new password, so the
// old one isn't re-verified. PUT /:id needs employees_edit throughout.
const canSetPassword = (req, id) => !!req.apiKey || Number(id) === Number(req.employee.id) || can(req.employee.permissions, 'employees_edit');
const PASSWORD_REFUSED = 'You can only change your own password. Changing someone else\'s needs the Edit Employees permission.';
router.put('/:id/change-password', requireAuth, async (req, res) => {
  if (!canSetPassword(req, req.params.id)) return res.status(403).json({ error: PASSWORD_REFUSED });
  const { password } = req.body;
  if (!password) return res.status(400).json({ error: 'Password is required' });
  try {
    const hash = await bcrypt.hash(password, 10);
    await db.execute({ sql: 'UPDATE employees SET password=?,must_change_password=0 WHERE id=?', args: [hash, req.params.id] });
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.put('/:id', requirePermission('employees_edit'), async (req, res) => {
  let portal;
  try {
    const { rows: [was] } = await db.execute({ sql: 'SELECT password, portal_supplier_id FROM employees WHERE id = ?', args: [req.params.id] });
    if (Number(req.params.id) === Number(req.employee?.id) && Number(req.body.portal_supplier_id)) throw new Error("You can't turn your own login into a supplier login");
    portal = await portalAccount(req.body, was);
  } catch (e) { return res.status(400).json({ error: e.message }); }
  const { first_name, last_name, username, pin, password, must_change_password, active, security_group_id, default_branch_id, is_driver, is_operator, is_security, is_salesperson, skill_ids } = { ...req.body, ...portal };
  if (employeeEmailError(req.body)) return res.status(400).json({ error: employeeEmailError(req.body) });
  try {
    // The edit form omits `password` entirely when left blank ("leave blank
    // to keep") — preserve the existing (already-hashed) value in that case
    // instead of overwriting it with NULL, and hash a newly-provided one.
    let passwordToStore;
    if (password) {
      passwordToStore = await bcrypt.hash(password, 10);
    } else {
      const { rows: [existing] } = await db.execute({ sql: 'SELECT password FROM employees WHERE id = ?', args: [req.params.id] });
      passwordToStore = existing ? existing.password : null;
    }
    if (pin) {
      await db.execute({ sql: 'UPDATE employees SET first_name=?,last_name=?,username=?,pin=?,password=?,must_change_password=?,active=?,security_group_id=?,default_branch_id=?,is_driver=?,is_operator=?,is_security=?,is_salesperson=? WHERE id=?', args: [first_name, last_name, username, pin, passwordToStore, must_change_password?1:0, active??1, security_group_id||null, default_branch_id||null, is_driver?1:0, is_operator?1:0, is_security?1:0, is_salesperson?1:0, req.params.id] });
    } else {
      await db.execute({ sql: 'UPDATE employees SET first_name=?,last_name=?,username=?,password=?,must_change_password=?,active=?,security_group_id=?,default_branch_id=?,is_driver=?,is_operator=?,is_security=?,is_salesperson=? WHERE id=?', args: [first_name, last_name, username, passwordToStore, must_change_password?1:0, active??1, security_group_id||null, default_branch_id||null, is_driver?1:0, is_operator?1:0, is_security?1:0, is_salesperson?1:0, req.params.id] });
    }
    await db.execute({ sql: 'UPDATE employees SET portal_supplier_id = ? WHERE id = ?', args: [portal.portal_supplier_id, req.params.id] });
    if (portal.portal_supplier_id) await db.execute({ sql: 'DELETE FROM employee_branches WHERE employee_id = ?', args: [req.params.id] });
    if ('email' in req.body) await saveEmployeeEmail(req.params.id, req.body.email);
    if (default_branch_id) {
      await db.execute({ sql: 'INSERT OR IGNORE INTO employee_branches (employee_id, branch_id, is_default) VALUES (?,?,1)', args: [req.params.id, default_branch_id] });
      await db.execute({ sql: 'UPDATE employee_branches SET is_default = CASE WHEN branch_id = ? THEN 1 ELSE 0 END WHERE employee_id = ?', args: [default_branch_id, req.params.id] });
    }
    if (Array.isArray(skill_ids)) {
      await db.execute({ sql: 'DELETE FROM employee_skills WHERE employee_id = ?', args: [req.params.id] });
      for (const skillId of skill_ids) {
        await db.execute({ sql: 'INSERT OR IGNORE INTO employee_skills (employee_id, skill_id) VALUES (?,?)', args: [req.params.id, skillId] });
      }
    }
    const { rows: [emp] } = await db.execute({ sql: `SELECT e.id,e.employee_number,e.first_name,e.last_name,e.username,e.role,e.active,e.security_group_id,e.default_branch_id,e.is_driver,e.is_operator,e.is_security,e.is_salesperson,e.email,e.portal_supplier_id,sg.name as security_group_name,b.name as default_branch_name FROM employees e LEFT JOIN security_groups sg ON e.security_group_id=sg.id LEFT JOIN branches b ON e.default_branch_id=b.id WHERE e.id=?`, args: [req.params.id] });
    res.json(emp);
  } catch (e) {
    res.status(400).json({ error: await saveEmployeeError(e, username) });
  }
});

// requireAuth only — this is an elevated-reauth helper used from many
// different features to validate a *different* employee's PIN (e.g. a
// manager override), not gated by any single permission of its own.
router.post('/validate-pin', requireAuth, async (req, res) => {
  try {
    const { pin, permission } = req.body;
    if (!pin) return res.status(400).json({ error: 'PIN is required' });
    const { rows: employees } = await db.execute({ sql: 'SELECT e.id, e.first_name, e.last_name, e.pin, sg.permissions FROM employees e LEFT JOIN security_groups sg ON e.security_group_id = sg.id WHERE e.active = 1', args: [] });
    const authorizer = employees.find(e => {
      if (e.pin !== String(pin)) return false;
      if (!permission) return true;
      try { const p = JSON.parse(e.permissions || '{}'); return p[permission] === true; } catch { return false; }
    });
    if (!authorizer) return res.status(403).json({ error: 'Invalid PIN or insufficient privilege' });
    res.json({ authorized: true, id: authorizer.id, name: `${authorizer.first_name} ${authorizer.last_name}` });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/login', async (req, res) => {
  try {
    const { username, pin, password } = req.body;
    let emp = null;
    if (password) {
      const { rows: [row] } = await db.execute({ sql: `SELECT e.id, e.first_name, e.last_name, e.username, e.password, e.role, e.must_change_password, e.security_group_id, e.default_branch_id, e.is_driver, e.is_operator, e.is_security, e.is_salesperson, e.portal_supplier_id, sg.name as security_group_name, sg.permissions, b.name as default_branch_name FROM employees e LEFT JOIN security_groups sg ON e.security_group_id = sg.id LEFT JOIN branches b ON e.default_branch_id = b.id WHERE e.username=? AND e.active=1`, args: [username] });
      if (row) {
        // Lazy bcrypt migration: legacy plaintext passwords are compared
        // directly once, then immediately rehashed on success so every
        // subsequent login uses bcrypt.compare — no forced mass reset.
        const stored = row.password;
        let ok = false;
        if (isBcryptHash(stored)) {
          ok = await bcrypt.compare(password, stored);
        } else {
          ok = stored != null && password === stored;
          if (ok) {
            const newHash = await bcrypt.hash(password, 10);
            await db.execute({ sql: 'UPDATE employees SET password = ? WHERE id = ?', args: [newHash, row.id] });
          }
        }
        if (ok) { delete row.password; emp = row; }
      }
    } else if (pin) {
      const { rows: [row] } = await db.execute({ sql: `SELECT e.id, e.first_name, e.last_name, e.username, e.role, e.must_change_password, e.security_group_id, e.default_branch_id, e.is_driver, e.is_operator, e.is_security, e.is_salesperson, e.portal_supplier_id, sg.name as security_group_name, sg.permissions, b.name as default_branch_name FROM employees e LEFT JOIN security_groups sg ON e.security_group_id = sg.id LEFT JOIN branches b ON e.default_branch_id = b.id WHERE e.username=? AND e.pin=? AND e.active=1`, args: [username, pin] });
      emp = row || null;
    }
    if (!emp) {
      // Surfaced on Admin > Active Sessions so repeated bad attempts stand out.
      logActivity({ kind: 'login_failed', detail: String(username || '').slice(0, 100), ip: clientIp(req) });
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    emp.permissions = emp.permissions && !emp.portal_supplier_id ? JSON.parse(emp.permissions) : {};
    await attachBranches(emp);
    const { token, sessionId } = await createSession(emp.id, req, emp.default_branch_id || null);
    logActivity({ sessionId, employeeId: emp.id, kind: 'login', detail: password ? 'password' : 'pin', ip: clientIp(req) });
    setSessionCookie(req, res, token);
    res.json(emp);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Restores a session on page load: sessionAuth already validated the cookie
// and populated req.employee, so this just adds branches to match /login's
// response shape. Frontend calls this once from init() before ever falling
// back to the login screen.
router.get('/me', requireAuth, async (req, res) => {
  try {
    const emp = { ...req.employee };
    await attachBranches(emp);
    res.json(emp);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// The signed-in employee's saved approval signature (null until their first
// approval) — the approve dialogs show it and apply it.
router.get('/me/signature', requireAuth, async (req, res) => {
  try {
    const { rows: [emp] } = await db.execute({ sql: 'SELECT approval_signature FROM employees WHERE id = ?', args: [req.employee.id] });
    res.json({ approval_signature: emp?.approval_signature || null, can_sign: canSignApprovals(req.employee.permissions) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Saving a signature ahead of time (My Profile, or an admin on the Employees
// screen) so approvals just apply it. `signature` is a PNG/JPEG/WebP data URL
// — drawn on the pad or an uploaded picture the browser has already cropped
// and cleaned. A new file is written each time and documents keep the path
// they were stamped with, so replacing or removing it never changes an
// earlier approval.
const SIG_MAX_BYTES = 2 * 1024 * 1024;
async function saveSignature(employeeId, dataUrl) {
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw Object.assign(new Error('Draw the signature or choose a PNG or JPEG picture of it'), { status: 400 });
  if (Buffer.byteLength(m[2], 'base64') > SIG_MAX_BYTES) throw Object.assign(new Error('That picture is too large — use one under 2 MB'), { status: 400 });
  const url = await uploadSignature(dataUrl, `employee-${employeeId}`, 'approval-signatures');
  if (!url) throw Object.assign(new Error("The signature couldn't be read — try again"), { status: 400 });
  await db.execute({ sql: 'UPDATE employees SET approval_signature = ? WHERE id = ?', args: [url, employeeId] });
  return url;
}

const NOT_APPROVER = 'Only employees with approval permissions (purchase orders, purchase requests, payment requests, Special Projects or commissions) keep an approval signature';

router.put('/me/signature', requireAuth, async (req, res) => {
  if (!canSignApprovals(req.employee.permissions)) return res.status(403).json({ error: NOT_APPROVER });
  try { res.json({ approval_signature: await saveSignature(req.employee.id, req.body.signature) }); }
  catch(e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.delete('/me/signature', requireAuth, async (req, res) => {
  try {
    await db.execute({ sql: 'UPDATE employees SET approval_signature = NULL WHERE id = ?', args: [req.employee.id] });
    res.json({ approval_signature: null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// The same for another employee, from the Employees screen.
async function loadEmployeeForSignature(req, res) {
  const id = parseInt(req.params.id, 10);
  if (!(id > 0)) { res.status(400).json({ error: 'Invalid employee' }); return null; }
  const { rows: [emp] } = await db.execute({ sql: `SELECT e.id, e.approval_signature, sg.permissions FROM employees e
      LEFT JOIN security_groups sg ON sg.id = e.security_group_id WHERE e.id = ?`, args: [id] });
  if (!emp) { res.status(404).json({ error: 'Employee not found' }); return null; }
  let perms = {};
  try { perms = emp.permissions ? JSON.parse(emp.permissions) : {}; } catch (e) {}
  emp.can_sign = canSignApprovals(perms);
  return emp;
}

router.get('/:id/signature', requirePermission('employees_edit'), async (req, res) => {
  try {
    const emp = await loadEmployeeForSignature(req, res);
    if (emp) res.json({ approval_signature: emp.approval_signature || null, can_sign: emp.can_sign });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id/signature', requirePermission('employees_edit'), async (req, res) => {
  try {
    const emp = await loadEmployeeForSignature(req, res);
    if (!emp) return;
    if (!emp.can_sign) return res.status(403).json({ error: `${NOT_APPROVER} — give their security group an approval permission first` });
    res.json({ approval_signature: await saveSignature(emp.id, req.body.signature) });
  } catch(e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.delete('/:id/signature', requirePermission('employees_edit'), async (req, res) => {
  try {
    const emp = await loadEmployeeForSignature(req, res);
    if (!emp) return;
    await db.execute({ sql: 'UPDATE employees SET approval_signature = NULL WHERE id = ?', args: [emp.id] });
    res.json({ approval_signature: null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/logout', requireAuth, async (req, res) => {
  try {
    await destroySession(readCookie(req));
    logActivity({ sessionId: req.sessionId || null, employeeId: req.employee?.id || null, kind: 'logout', ip: clientIp(req) });
    clearSessionCookie(req, res);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
