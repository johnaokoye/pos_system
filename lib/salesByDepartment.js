// Sales by branch & department (Reports → Sales): the summary, each branch's
// days, the sales behind any figure, and the Excel export. All four read the
// same rows (SALES_SQL), so they always agree. Every amount comes as
// { total (GCT included), tax, net (total − tax), transaction_count }.
//
// A sale's department comes from what it is linked to: a converted special
// project quote, a rental's checkout / settlement, a work order's assessment /
// deposit / final payment; everything else is Retail. Rental deposits aren't
// sales (lib/rentalDeposits.js). Before returns.
const { db } = require('../database');
const { saleTotalSql } = require('./rentalDeposits');
const { storeToday, storeOffsetModifier } = require('./storeTime');
const { toCsv, toXlsx } = require('./spreadsheet');

const DEPARTMENTS = { retail: 'Retail', rental: 'Rental', work_order: 'Repairs', special_project: 'Special Projects' };
const MAX_DAYS = 731;
const LIST_LIMIT = 1000;
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const dayNumber = d => Date.parse(`${d}T00:00:00Z`) / 86400000;
const isDay = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(dayNumber(d)) && new Date(dayNumber(d) * 86400000).toISOString().slice(0, 10) === d;

// start / end (store days, default this month), branch_id (an id, 'none' =
// sales with no branch, blank = all), department (blank = all).
async function readFilters(query) {
  const today = storeToday();
  const [y, m] = today.split('-').map(Number);
  const start = query.start || `${today.slice(0, 7)}-01`;
  const end = query.end || (query.start ? today : new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10));
  if (!isDay(start) || !isDay(end)) throw bad('Choose a start and end date');
  if (end < start) throw bad('The end date is before the start date');
  if (dayNumber(end) - dayNumber(start) >= MAX_DAYS) throw bad('Choose a range of two years or less');
  const department = query.department || null;
  if (department && !Object.hasOwn(DEPARTMENTS, department)) throw bad('Unknown department');
  const branchId = query.branch_id || null;
  let branchName = branchId === 'none' ? 'No Branch' : 'All Branches';
  if (branchId && branchId !== 'none') {
    const { rows: [b] } = await db.execute({ sql: 'SELECT name FROM branches WHERE id = ?', args: [branchId] });
    if (!b) throw bad('Branch not found', 404);
    branchName = b.name;
  }
  return { start, end, today, branchId, branchName, department, departments: department ? [department] : Object.keys(DEPARTMENTS) };
}

// The CASE that names a sale's department (t = transactions). IN over the
// linked ids, not a lookup per sale: those columns have no index.
const DEPARTMENT_SQL = `CASE
          WHEN t.id IN (SELECT converted_to_tx FROM quotations WHERE quote_type = 'special_project' AND converted_to_tx IS NOT NULL) THEN 'special_project'
          WHEN t.id IN (SELECT checkout_transaction_id FROM rental_agreements WHERE checkout_transaction_id IS NOT NULL
                        UNION SELECT settlement_transaction_id FROM rental_agreements WHERE settlement_transaction_id IS NOT NULL) THEN 'rental'
          WHEN t.id IN (SELECT assessment_transaction_id FROM work_orders WHERE assessment_transaction_id IS NOT NULL
                        UNION SELECT deposit_transaction_id FROM work_orders WHERE deposit_transaction_id IS NOT NULL
                        UNION SELECT final_transaction_id FROM work_orders WHERE final_transaction_id IS NOT NULL) THEN 'work_order'
          ELSE 'retail'
        END`;
const REP_SQL = 'COALESCE(t.salesperson_id, t.created_by, t.employee_id)';

// One row per completed sale in the filters. f.returns (the sales budget
// report) adds each refund and credit note as a minus row, on the day and at
// the branch it was processed, under the original sale's department and rep;
// exchanges are left out, the replacement sale already carries the credit.
// A return on a sale since voided is left out: the void already took the whole
// sale off. f.saleStatus = 'voided' reads the voided sales instead.
// f.reps = { ids, not } keeps sales credited to (or not to) those employees.
function salesSql(f) {
  const day = col => `date(${col}, '${storeOffsetModifier()}')`;
  const args = [], part = (cols, from, where, dayCol, branchCol) => {
    args.push(f.start, f.end);
    let w = `${where} AND ${day(dayCol)} BETWEEN ? AND ?`;
    if (f.branchId === 'none') w += ` AND ${branchCol} IS NULL`;
    else if (f.branchId) { w += ` AND ${branchCol} = ?`; args.push(f.branchId); }
    return `SELECT ${cols}, t.customer_id, ${REP_SQL} AS rep_id, ${branchCol} AS branch_id, ${day(dayCol)} AS day, ${DEPARTMENT_SQL} AS department FROM ${from} WHERE ${w}`;
  };
  const parts = [part(`t.id, 0 AS is_return, t.transaction_number, COALESCE(t.tax_amount, 0) AS tax, ${saleTotalSql('t')} AS total`, 'transactions t', `t.status = '${f.saleStatus === 'voided' ? 'voided' : 'completed'}'`, 't.created_at', 't.branch_id')];
  if (f.returns) {
    parts.push(part('t.id, 1 AS is_return, r.return_number AS transaction_number, -COALESCE(r.tax_amount, 0) AS tax, -r.total AS total', 'returns r JOIN transactions t ON t.id = r.original_transaction_id',
      "t.status = 'completed' AND COALESCE(r.status, '') != 'cancelled' AND COALESCE(r.resolution, 'refund') != 'replacement'", 'r.created_at', 'COALESCE(r.branch_id, t.branch_id)'));
  }
  const keep = [];
  if (f.department) { keep.push('department = ?'); args.push(f.department); }
  if (f.reps) {
    const ids = f.reps.ids.map(Number).join(',') || 'NULL';
    keep.push(f.reps.not ? (f.reps.ids.length ? `(rep_id IS NULL OR rep_id NOT IN (${ids}))` : '1') : `rep_id IN (${ids})`);
  }
  return { sql: `SELECT * FROM (${parts.join(' UNION ALL ')})${keep.length ? ` WHERE ${keep.join(' AND ')}` : ''}`, args };
}

const figure = () => ({ total: 0, tax: 0, net: 0, transaction_count: 0 });
const bucket = (f, fields) => ({ ...fields, departments: Object.fromEntries(f.departments.map(d => [d, figure()])), ...figure() });
function add(to, r) {
  for (const x of [to, to.departments[r.department]]) {
    x.total += Number(r.total); x.tax += Number(r.tax); x.transaction_count += Number(r.transaction_count);
  }
}
function finish(b) {
  for (const x of [b, ...Object.values(b.departments)]) { x.total = r2(x.total); x.tax = r2(x.tax); x.net = r2(x.total - x.tax); }
  return b;
}

// Totals per branch, per day and overall. Every selling branch is listed with
// or without sales (a warehouse or rental yard never sells, so only when it
// has some), and so is every date.
async function salesFigures(f) {
  const q = salesSql(f);
  const [{ rows }, { rows: all }] = await Promise.all([
    db.execute({ sql: `SELECT branch_id, day, department, COUNT(*) AS transaction_count, SUM(total) AS total, SUM(tax) AS tax FROM (${q.sql}) GROUP BY 1, 2, 3`, args: q.args }),
    db.execute('SELECT id, name, active, is_warehouse, is_rental_yard FROM branches'),
  ]);
  const branches = new Map(), days = new Map(), totals = bucket(f, {});
  const names = new Map(all.map(b => [Number(b.id), b.name]));
  const branch = id => {
    if (!branches.has(id)) branches.set(id, bucket(f, { branch_id: id, branch_name: id === null ? 'No Branch' : names.get(id) || `Branch ${id}`, days: new Set() }));
    return branches.get(id);
  };
  if (f.branchId) branch(f.branchId === 'none' ? null : Number(f.branchId));
  else for (const b of all) if (Number(b.active) && !Number(b.is_warehouse) && !Number(b.is_rental_yard)) branch(Number(b.id));
  for (let n = dayNumber(f.start); n <= dayNumber(f.end); n++) {
    const date = new Date(n * 86400000).toISOString().slice(0, 10);
    days.set(date, bucket(f, { date }));
  }
  const traded = new Set();
  for (const r of rows) {
    const b = branch(r.branch_id === null ? null : Number(r.branch_id));
    b.days.add(r.day); traded.add(r.day);
    for (const x of [b, days.get(r.day), totals]) add(x, r);
  }
  // Averages are over the days gone by so far: dates still to come don't count.
  const last = f.end < f.today ? f.end : f.today;
  const dayCount = Math.max(0, dayNumber(last) - dayNumber(f.start) + 1);
  const list = [...branches.values()].map(b => ({ ...finish(b), days: undefined, days_with_sales: b.days.size }))
    .sort((a, b) => b.total - a.total || a.branch_name.localeCompare(b.branch_name));
  return {
    start: f.start, end: f.end, today: f.today, branch_id: f.branchId, branch_name: f.branchName, department: f.department,
    departments: f.departments, labels: DEPARTMENTS, day_count: dayCount,
    branches: list, days: [...days.values()].map(finish), totals: { ...finish(totals), days_with_sales: traded.size },
  };
}

// The sales behind the figures, oldest first.
async function salesList(f, limit) {
  const q = salesSql(f);
  const { rows } = await db.execute({
    sql: `SELECT x.id, x.is_return, x.day AS date, x.transaction_number, x.department, x.total, x.tax, b.name AS branch_name,
            COALESCE(NULLIF(TRIM(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')), ''), c.business_name) AS customer_name,
            NULLIF(TRIM(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '')), '') AS sales_rep
          FROM (${q.sql}) x LEFT JOIN branches b ON b.id = x.branch_id LEFT JOIN customers c ON c.id = x.customer_id LEFT JOIN employees e ON e.id = x.rep_id
          ORDER BY x.day, x.id, x.is_return${limit ? ' LIMIT ?' : ''}`,
    args: limit ? [...q.args, limit] : q.args,
  });
  return rows.map(r => ({ ...r, total: r2(r.total), tax: r2(r.tax), net: r2(r.total - r.tax), branch_name: r.branch_name || 'No Branch', customer_name: r.customer_name || 'Walk-in' }));
}

const money = n => ({ money: r2(n) });

function listTable(f, rows, totals) {
  return {
    name: 'Transactions',
    headers: ['Date', 'Transaction / invoice #', 'Customer', 'Sales representative', 'Branch', 'Department', 'Sales excl. GCT', 'GCT', 'Total incl. GCT'],
    rows: [
      ...rows.map(r => [{ date: r.date }, r.transaction_number, r.customer_name, r.sales_rep, r.branch_name, DEPARTMENTS[r.department], money(r.net), money(r.tax), money(r.total)]),
      ['Total', `${totals.transaction_count} transactions`, null, null, null, null, money(totals.net), money(totals.tax), money(totals.total)],
    ],
  };
}

function workbook(f, d, rows, basis) {
  const key = basis === 'net' ? 'net' : 'total', gct = basis === 'net' ? 'excluding GCT' : 'including GCT';
  const heads = f.departments.map(k => DEPARTMENTS[k]);
  const grid = b => [...f.departments.map(k => money(b.departments[k][key])), money(b[key])];
  const avg = (n, by) => money(by ? n / by : 0);
  const totalRow = f.branchId ? [] : [{ ...d.totals, branch_name: 'All Branches' }];
  return [
    { name: 'Summary', headers: ['Branch', ...heads, 'Total sales'], rows: [...d.branches, ...totalRow].map(b => [b.branch_name, ...grid(b)]) },
    {
      name: 'Daily average', headers: ['Branch', ...heads, 'Total sales', 'Days with sales', 'Average per day with sales'],
      rows: [...d.branches, ...totalRow].map(b => [b.branch_name, ...f.departments.map(k => avg(b.departments[k][key], d.day_count)), avg(b[key], d.day_count), b.days_with_sales, avg(b[key], b.days_with_sales)]),
    },
    {
      name: 'Branch by department', headers: ['Branch', 'Department', 'Transactions', 'Sales excl. GCT', 'GCT', 'Total incl. GCT'],
      rows: [...d.branches, ...totalRow].flatMap(b => f.departments.map(k => { const x = b.departments[k]; return [b.branch_name, DEPARTMENTS[k], x.transaction_count, money(x.net), money(x.tax), money(x.total)]; })),
    },
    {
      name: 'Daily sales', headers: ['Date', ...heads, 'Total sales', 'Transactions'],
      rows: [...d.days.filter(x => x.date <= d.today).map(x => [{ date: x.date }, ...grid(x), x.transaction_count]), ['Total', ...grid(d.totals), d.totals.transaction_count]],
    },
    listTable(f, rows, d.totals),
    {
      name: 'About', headers: ['Report', 'Sales by Branch & Department'],
      rows: [['Period', `${f.start} to ${f.end}`], ['Branch', f.branchName], ['Department', f.department ? DEPARTMENTS[f.department] : 'All'],
        ['Summary, Daily average and Daily sales are', gct], ['Days averaged over', d.day_count],
        ['Counted', 'Completed sales, before returns; rental security deposits left out']],
    },
  ];
}

const route = fn => async (req, res) => {
  try { await fn(await readFilters(req.query), req, res); }
  catch (e) { res.removeHeader('Content-Disposition'); res.status(e.status || 500).json({ error: e.message }); }
};

const summaryHandler = route(async (f, req, res) => res.json(await salesFigures(f)));

const listHandler = route(async (f, req, res) => {
  const [d, transactions] = await Promise.all([salesFigures(f), salesList(f, LIST_LIMIT)]);
  const { branches, days, ...rest } = d;
  res.json({ ...rest, transactions });
});

// Excel: every sheet. format=csv: the transactions only.
const exportHandler = route(async (f, req, res) => {
  const [d, rows] = await Promise.all([salesFigures(f), salesList(f)]);
  const csv = req.query.format === 'csv';
  res.set('Content-Disposition', `attachment; filename="sales-by-branch-${csv ? 'transactions-' : ''}${f.start}-to-${f.end}.${csv ? 'csv' : 'xlsx'}"`);
  if (csv) return res.type('text/csv; charset=utf-8').send(toCsv(listTable(f, rows, d.totals)));
  res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(toXlsx(workbook(f, d, rows, req.query.basis)));
});

module.exports = { readFilters, summaryHandler, listHandler, exportHandler, DEPARTMENTS, salesSql, salesList, listTable, isDay, dayNumber };
