const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { requirePermission, requireReport, can } = require('../lib/permissions');
const { refreshStoreTz, storeToday } = require('../lib/storeTime');
const { toXlsx } = require('../lib/spreadsheet');
const B = require('../lib/salesBudgets');

// Reading needs this report's key (or the budgets key); entering, importing and changing
// budgets needs sales_budgets alone.
const view = requireReport('report_sales_budgets'), edit = requirePermission('sales_budgets');
const LIST_LIMIT = 1000;
router.use(async (req, res, next) => { await refreshStoreTz(); next(); });
const route = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (e) { res.removeHeader('Content-Disposition'); res.status(e.status || 500).json({ error: e.message }); }
};
const sendXlsx = (res, name, tables) => {
  res.set('Content-Disposition', `attachment; filename="${name}.xlsx"`);
  res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(toXlsx(tables));
};
const yearOf = q => { const y = q.year || storeToday().slice(0, 4); if (!/^20\d{2}$/.test(y)) throw Object.assign(new Error('Choose a year'), { status: 400 }); return y; };

router.get('/report', view, route(async (req, res) => res.json(await B.performance(await B.readFilters(req.query)))));

router.get('/transactions', view, route(async (req, res) => {
  const f = await B.readFilters(req.query);
  const [p, transactions] = await Promise.all([B.performance({ ...f, group: 'year' }), B.transactions(f, LIST_LIMIT + 1)]);
  res.json({ scope: p.scope, start: f.start, end: f.end, labels: B.CATEGORIES, total: p.total, more: transactions.length > LIST_LIMIT, transactions: transactions.slice(0, LIST_LIMIT) });
}));

router.get('/export', view, route(async (req, res) => {
  const f = await B.readFilters(req.query);
  const [p, detail, list] = await Promise.all([B.performance(f), B.detail(f), B.transactions(f)]);
  const m = n => ({ money: n }), status = { met: 'On target', close: 'Within 10%', below: 'Below target' };
  const line = x => [m(x.budget), x.state === 'future' ? null : m(x.actual), x.state === 'future' ? null : m(x.variance), x.achievement, m(x.budget_to_date), status[x.status] || null];
  const heads = ['Budgeted sales', 'Actual sales', 'Variance', 'Achievement %', 'Budget to date', 'Status'];
  const table = (name, first, rows) => ({ name, headers: [first, ...heads], rows: [...rows.map(r => [r.label, ...line(r)]), ['Total', ...line(p.total)]] });
  const names = { section: ['By department', 'Department'], branch: ['By store and department', 'Store'], category: ['By revenue category', 'Revenue category'], rep: ['By sales rep', 'Sales representative'] };
  const net = list.reduce((n, r) => n + r.net, 0), tax = list.reduce((n, r) => n + r.tax, 0);
  sendXlsx(res, `sales-budget-${f.start}-to-${f.end}`, [
    table('Budget vs actual', 'Reporting period', p.periods),
    ...Object.entries(names).filter(([k]) => p.by[k]).map(([k, [n, h]]) => table(n, h, p.by[k])),
    { name: 'Detail', headers: ['Month', 'Branch', 'Revenue category', ...heads], rows: detail.map(d => [d.month, d.branch, d.category, ...line(d)]) },
    {
      name: 'Transactions', headers: ['Date', 'Transaction / return #', 'Type', 'Customer', 'Sales representative', 'Branch', 'Revenue category', 'Sales excl. GCT', 'GCT', 'Total incl. GCT'],
      rows: [...list.map(r => [{ date: r.date }, r.transaction_number, r.is_return ? 'Return' : 'Sale', r.customer_name, r.sales_rep, r.branch_name, B.CATEGORIES[r.department], m(r.net), m(r.tax), m(r.total)]), ['Total', null, null, null, null, null, null, m(net), m(tax), m(net + tax)]],
    },
    {
      name: 'About', headers: ['Report', 'Sales Budget and Performance'],
      rows: [['Period', `${f.start} to ${f.end}`], ['Showing', p.scope], ['GCT', 'Budgets and actual sales both exclude GCT'], ['Actual sales', 'Completed sales less refunds and credit notes; rental security deposits left out'],
        ['Outstanding to reach the budget', m(p.outstanding)], ['Average needed per day for the rest of the period', p.daily_required === null ? null : m(p.daily_required)], ['Days left, today included', p.days_left],
        ['Status', 'Sales so far against the budget up to today: on target 100% or more, within 10%, or below']],
    },
  ]);
}));

// What the entry screen needs for a year.
router.get('/', view, route(async (req, res) => {
  const year = yearOf(req.query);
  const [{ rows }, reps, branches] = await Promise.all([
    db.execute({ sql: 'SELECT month, branch_id, category, employee_id, amount FROM sales_budgets WHERE month LIKE ?', args: [`${year}-%`] }), B.salespeople(), B.sellingBranches()]);
  res.json({ year, budgets: rows, reps, branches: branches.filter(b => b.sells || rows.some(r => Number(r.branch_id) === b.id)), categories: B.CATEGORIES, can_edit: can(req.employee?.permissions, 'sales_budgets') });
}));

router.put('/', edit, route(async (req, res) => {
  const { changes, ...out } = await B.saveBudgets(req.body.entries, { by: req.employee?.id ?? null, reason: String(req.body.reason || '').trim().slice(0, 500) });
  res.json(out);
}));

// apply false = the preview: what would change, or what's wrong with the file.
router.post('/import', edit, route(async (req, res) => {
  const { entries, errors } = await B.importEntries(req.body.rows);
  if (errors.length) return res.status(400).json({ error: `Nothing was imported.\n${errors.slice(0, 15).join('\n')}${errors.length > 15 ? `\n…and ${errors.length - 15} more` : ''}` });
  if (!entries.length) return res.status(400).json({ error: 'The file has no budget amounts' });
  const out = await B.saveBudgets(entries, { by: req.employee?.id ?? null, source: 'import', reason: String(req.body.file_name || '').slice(0, 200), apply: !!req.body.apply });
  res.json({ ...out, changes: out.changes.slice(0, 200) });
}));

router.get('/template', view, route(async (req, res) => { const year = yearOf(req.query); sendXlsx(res, `sales-budgets-${year}`, [await B.sheet(year)]); }));

router.get('/history', view, route(async (req, res) => res.json(await B.history(req.query))));

router.get('/history/export', view, route(async (req, res) => {
  const rows = await B.history(req.query, 50000);
  const m = n => (n === null ? null : { money: Number(n) });
  sendXlsx(res, `sales-budget-revisions-${storeToday()}`, [{
    name: 'Budget revisions', headers: ['Changed (UTC)', 'Changed by', 'Month', 'Branch', 'Revenue category', 'For', 'Previous amount', 'Revised amount', 'How', 'Reason'],
    rows: rows.map(r => [r.changed_at, r.changed_by_name, r.month_label, r.branch_name, r.category_label, r.for_name, m(r.old_amount), m(r.new_amount), r.source === 'import' ? 'Imported' : 'Entered', r.reason]),
  }]);
}));

module.exports = router;
