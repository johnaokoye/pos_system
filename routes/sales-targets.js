const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { requireAuth, requirePermission, canReport } = require('../lib/permissions');
const { sumSalesByPeriod } = require('../lib/salesCredit');
const { refreshStoreTz, toDate } = require('../lib/storeTime');

// "Current sales" per period go to whoever the sale is credited to:
// transactions.salesperson_id (the Salesperson who started the ticket, or the
// one picked on it, or set afterwards by a sales manager — see
// ticketSalesperson in routes/transactions.js), else whoever started the
// ticket (created_by), else whoever rang it up (employee_id) — the same
// person the sale's commission goes to. Periods are on the store clock
// (lib/salesCredit.js). Bounded to the last 32 days so the query never has to
// scan a store's full transaction history; that covers the current month from
// any day within it, on the store clock too.
const CURRENT_SALES_SELECT = `
  SELECT COALESCE(salesperson_id, created_by, employee_id) as employee_id, total - COALESCE(rental_deposit, 0) as total, created_at
  FROM transactions
  WHERE status = 'completed' AND COALESCE(salesperson_id, created_by, employee_id) IS NOT NULL AND date(created_at) >= date('now', '-32 days')`;

// Who sees whose targets: sales_manager or the Salesperson Targets report see every salesperson; a
// Salesperson without them sees only their own numbers, whatever they ask
// for (same "mine" scoping as routes/reports.js's /dashboard); anyone else
// sees none. Returns 'all', an employee id, or null for none.
function targetScope(req) {
  const perms = req.employee && req.employee.permissions;
  if (canReport(perms, 'report_salesperson_targets')) return 'all';
  if (req.employee && req.employee.is_salesperson) return req.employee.id;
  return null;
}

// Every salesperson (is_salesperson=1, active) with their targets (0 if
// never set) and current-period sales, for the CRM dashboard's target
// meters and the Reports → Sales "Salesperson Targets" report.
router.get('/', requireAuth, async (req, res) => {
  try {
    const scope = targetScope(req);
    if (scope == null) return res.json([]);
    const idFilter = scope !== 'all' ? scope : (req.query.employee_id || null);
    const ef = idFilter ? ' AND e.id = ?' : '';
    const ep = idFilter ? [idFilter] : [];

    const { rows: employees } = await db.execute({
      sql: `SELECT e.id, e.first_name || ' ' || e.last_name as employee_name,
              COALESCE(st.hourly_target, 0) as hourly_target,
              COALESCE(st.daily_target, 0) as daily_target,
              COALESCE(st.weekly_target, 0) as weekly_target,
              COALESCE(st.monthly_target, 0) as monthly_target
            FROM employees e
            LEFT JOIN sales_targets st ON st.employee_id = e.id
            WHERE e.is_salesperson = 1 AND e.active = 1${ef}
            ORDER BY e.first_name`,
      args: ep,
    });
    const { rows: salesRows } = await db.execute({ sql: CURRENT_SALES_SELECT, args: [] });
    const salesMap = sumSalesByPeriod(salesRows.map(r => ({ ...r, created_at: toDate(r.created_at) })), new Date(), await refreshStoreTz());

    for (const emp of employees) {
      const sales = salesMap[emp.id] || { hourly_sales: 0, daily_sales: 0, weekly_sales: 0, monthly_sales: 0 };
      emp.hourly_sales = sales.hourly_sales;
      emp.daily_sales = sales.daily_sales;
      emp.weekly_sales = sales.weekly_sales;
      emp.monthly_sales = sales.monthly_sales;
    }
    res.json(employees);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Active salespeople for the POS ticket's Salesperson picker — any
// signed-in POS user can read just the names, unlike /api/employees.
router.get('/salespeople', requireAuth, async (req, res) => {
  try {
    const { rows } = await db.execute({ sql: "SELECT id, first_name, last_name FROM employees WHERE is_salesperson = 1 AND active = 1 ORDER BY first_name, last_name", args: [] });
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Set/update one salesperson's targets — a current-value row, not
// date-ranged history (matches discount_card_types/cash_back_card_types'
// "one current rate" shape). Restricted to sales_manager: targets are set
// by management, not by the salesperson themselves, even though the GET
// above lets a salesperson see their own.
router.put('/:employeeId', requirePermission('sales_manager'), async (req, res) => {
  try {
    const { hourly_target, daily_target, weekly_target, monthly_target } = req.body;
    const { rows: [emp] } = await db.execute({ sql: 'SELECT id, is_salesperson FROM employees WHERE id = ? AND active = 1', args: [req.params.employeeId] });
    if (!emp) return res.status(404).json({ error: 'Employee not found' });
    if (!emp.is_salesperson) return res.status(400).json({ error: 'Targets can only be set for employees flagged as a Salesperson' });

    const hourly = parseFloat(hourly_target) || 0;
    const daily = parseFloat(daily_target) || 0;
    const weekly = parseFloat(weekly_target) || 0;
    const monthly = parseFloat(monthly_target) || 0;
    const updatedBy = req.employee ? req.employee.id : null;

    await db.execute({
      sql: `INSERT INTO sales_targets (employee_id, hourly_target, daily_target, weekly_target, monthly_target, updated_by, updated_at)
            VALUES (?,?,?,?,?,?,CURRENT_TIMESTAMP)
            ON CONFLICT(employee_id) DO UPDATE SET hourly_target=?, daily_target=?, weekly_target=?, monthly_target=?, updated_by=?, updated_at=CURRENT_TIMESTAMP`,
      args: [req.params.employeeId, hourly, daily, weekly, monthly, updatedBy, hourly, daily, weekly, monthly, updatedBy],
    });
    const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM sales_targets WHERE employee_id = ?', args: [req.params.employeeId] });
    res.json(row);
  } catch(e) { res.status(400).json({ error: e.message }); }
});

module.exports = router;
