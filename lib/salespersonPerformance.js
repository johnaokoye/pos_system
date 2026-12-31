// Salesperson Performance (Reports → Sales): each rep's quotations, sales with
// and without one, sales by category and the transactions behind them. Sales
// are salesSql() rows (lib/salesByDepartment.js) net of refunds and credit
// notes, so they agree with the sales budget report.
//
// A transaction is a completed sale. A rental's return settlement changes the
// rental's value but isn't another sale, so it isn't counted as one.
const { db } = require('../database');
const { readFilters, salesSql, DEPARTMENTS } = require('./salesByDepartment');
const { storeOffsetModifier } = require('./storeTime');
const { toCsv, toXlsx } = require('./spreadsheet');
const { can } = require('./permissions');

const LIST_LIMIT = 1000;
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const NAME_SQL = a => `NULLIF(TRIM(COALESCE(${a}.first_name, '') || ' ' || COALESCE(${a}.last_name, '')), '')`;

// The quotation each sale came from, one per sale: converted straight to it, or
// through a rental agreement, a project's rentals or a project's charge bill.
const QUOTED_SQL = `(SELECT tx_id, MIN(quote_id) AS quote_id FROM (
    SELECT converted_to_tx AS tx_id, id AS quote_id FROM quotations
    UNION ALL SELECT ra.checkout_transaction_id, q.id FROM quotations q JOIN rental_agreements ra ON ra.id = q.converted_to_agreement_id
    UNION ALL SELECT ra.settlement_transaction_id, q.id FROM quotations q JOIN rental_agreements ra ON ra.id = q.converted_to_agreement_id
    UNION ALL SELECT checkout_transaction_id, quotation_id FROM rental_agreements WHERE quotation_id IS NOT NULL
    UNION ALL SELECT settlement_transaction_id, quotation_id FROM rental_agreements WHERE quotation_id IS NOT NULL
    UNION ALL SELECT transaction_id, quotation_id FROM sp_rental_charge_bills
  ) WHERE tx_id IS NOT NULL GROUP BY tx_id)`;
const SETTLEMENT_SQL = 'x.id IN (SELECT settlement_transaction_id FROM rental_agreements WHERE settlement_transaction_id IS NOT NULL)';

// Whose figures someone may see: 'all' for managers (sales_manager) and anyone
// else with Reports, their own employee id for a sales rep — even one whose
// group has Reports — or null for nobody's. Mirrors App._sppScope().
function performanceScope(req) {
  if (req.apiKey) return 'all';
  const e = req.employee;
  if (!e) return null;
  if (can(e.permissions, 'sales_manager')) return 'all';
  if (Number(e.is_salesperson)) return Number(e.id);
  return can(e.permissions, 'reports') ? 'all' : null;
}

function requirePerformance(req, res, next) {
  if (!req.apiKey && !req.employee) return res.status(401).json({ error: 'Authentication required' });
  req.performanceScope = performanceScope(req);
  if (req.performanceScope === null) return res.status(403).json({ error: 'Missing permission: reports' });
  next();
}

// The department filters plus employee_id: an id, 'salespeople' (everyone
// flagged Salesperson) or blank for everybody credited with a sale.
// own = the only rep the caller may see, whatever they asked for.
async function filters(query, own) {
  const f = { ...await readFilters(query), returns: true };
  const { rows } = await db.execute(`SELECT id, active, is_salesperson, COALESCE(${NAME_SQL('e')}, username) AS name FROM employees e WHERE portal_supplier_id IS NULL ORDER BY name`);
  f.staff = rows.map(e => ({ id: Number(e.id), name: e.name, active: !!Number(e.active), is_salesperson: !!Number(e.is_salesperson) }));
  if (own) f.staff = f.staff.filter(e => e.id === own);
  f.employeeId = own || query.employee_id || null;
  f.repName = 'All Staff';
  if (f.employeeId === 'salespeople') {
    f.repName = 'All Sales Representatives';
    f.reps = { ids: f.staff.filter(e => e.is_salesperson).map(e => e.id) };
  } else if (f.employeeId) {
    const e = f.staff.find(x => x.id === Number(f.employeeId));
    if (!e) throw bad('Employee not found', 404);
    f.repName = e.name;
    f.reps = { ids: [e.id] };
  }
  return f;
}

// Quotations made in the period, by the rep they belong to, and how many of
// those became a sale. One whose sale was voided is no longer converted.
async function quoteCounts(f) {
  if (f.department === 'work_order') return []; // repairs are never quoted here
  const args = [f.start, f.end];
  let where = `date(q.created_at, '${storeOffsetModifier()}') BETWEEN ? AND ?`;
  if (f.department) { where += " AND COALESCE(q.quote_type, 'retail') = ?"; args.push(f.department); }
  if (f.branchId === 'none') where += ' AND q.branch_id IS NULL';
  else if (f.branchId) { where += ' AND q.branch_id = ?'; args.push(f.branchId); }
  if (f.reps) where += ` AND COALESCE(q.original_employee_id, q.employee_id) IN (${f.reps.ids.join(',') || 'NULL'})`;
  const { rows } = await db.execute({
    sql: `SELECT COALESCE(q.original_employee_id, q.employee_id) AS rep_id, COUNT(*) AS created,
            SUM(CASE WHEN q.status = 'converted' AND COALESCE(t.status, '') != 'voided' THEN 1 ELSE 0 END) AS converted
          FROM quotations q LEFT JOIN transactions t ON t.id = q.converted_to_tx WHERE ${where} GROUP BY 1`,
    args,
  });
  return rows;
}

const amount = () => ({ total: 0, tax: 0, net: 0 });
const line = (f, fields) => ({
  ...fields, quotes_created: 0, quotes_converted: 0, conversion_rate: null,
  with_quote: amount(), without_quote: amount(), returns: amount(), ...amount(), transaction_count: 0,
  departments: Object.fromEntries(f.departments.map(d => [d, { ...amount(), transaction_count: 0 }])),
});
function finish(l) {
  for (const x of [l, l.with_quote, l.without_quote, l.returns, ...Object.values(l.departments)]) { x.total = r2(x.total); x.tax = r2(x.tax); x.net = r2(x.total - x.tax); }
  l.conversion_rate = l.quotes_created ? Math.round(l.quotes_converted / l.quotes_created * 1000) / 10 : null;
  return l;
}

// One line per rep and the totals. Every active Salesperson is listed with or
// without sales; anyone else only if they have some.
async function figures(f) {
  const q = salesSql(f);
  const [{ rows }, quotes] = await Promise.all([
    db.execute({
      sql: `SELECT x.rep_id, x.department, x.is_return, qt.quote_id IS NOT NULL AS quoted, SUM(x.total) AS total, SUM(x.tax) AS tax,
              SUM(CASE WHEN x.is_return = 1 OR ${SETTLEMENT_SQL} THEN 0 ELSE 1 END) AS transaction_count
            FROM (${q.sql}) x LEFT JOIN ${QUOTED_SQL} qt ON qt.tx_id = x.id GROUP BY 1, 2, 3, 4`,
      args: q.args,
    }),
    quoteCounts(f),
  ]);
  const staff = new Map(f.staff.map(e => [e.id, e])), reps = new Map(), totals = line(f, {});
  const rep = raw => {
    const id = raw === null ? null : Number(raw), e = staff.get(id);
    if (!reps.has(id)) reps.set(id, line(f, { employee_id: id, name: e?.name || (id === null ? 'Not assigned' : `Employee ${id}`), is_salesperson: !!e?.is_salesperson }));
    return reps.get(id);
  };
  for (const e of f.staff) if (f.reps ? f.reps.ids.includes(e.id) && (e.active || f.employeeId !== 'salespeople') : e.active && e.is_salesperson) rep(e.id);
  for (const r of rows) for (const l of [rep(r.rep_id), totals]) {
    const n = Number(r.transaction_count), d = l.departments[r.department];
    for (const x of [l, d, Number(r.quoted) ? l.with_quote : l.without_quote]) { x.total += Number(r.total); x.tax += Number(r.tax); }
    if (Number(r.is_return)) { l.returns.total -= Number(r.total); l.returns.tax -= Number(r.tax); }
    l.transaction_count += n; d.transaction_count += n;
  }
  for (const r of quotes) for (const l of [rep(r.rep_id), totals]) { l.quotes_created += Number(r.created); l.quotes_converted += Number(r.converted); }
  return {
    start: f.start, end: f.end, branch_id: f.branchId, branch_name: f.branchName, department: f.department, departments: f.departments, labels: DEPARTMENTS,
    employee_id: f.employeeId, rep_name: f.repName, staff: f.staff.filter(e => e.active || e.is_salesperson),
    reps: [...reps.values()].map(finish).sort((a, b) => b.is_salesperson - a.is_salesperson || b.net - a.net || a.name.localeCompare(b.name)), totals: finish(totals),
  };
}

// The rows behind the figures, oldest first, refunds and credit notes as minus
// rows. voided = the voided sales and cancelled rentals of the period, which no
// figure includes. A settlement that changed nothing is left out.
async function list(f, { voided, limit } = {}) {
  const q = salesSql(voided ? { ...f, returns: false, saleStatus: 'voided' } : f);
  const { rows } = await db.execute({
    sql: `SELECT * FROM (SELECT x.id, x.is_return, x.day AS date, x.transaction_number, x.department, x.total, x.tax, qt.quote_id, qu.quote_number,
            ${SETTLEMENT_SQL} AS settlement, b.name AS branch_name, COALESCE(${NAME_SQL('c')}, c.business_name) AS customer_name, ${NAME_SQL('e')} AS sales_rep,
            ot.transaction_number AS original_number, ot.void_reason,
            CASE WHEN x.is_return = 1 THEN (SELECT resolution FROM returns WHERE return_number = x.transaction_number) END AS resolution,
            (SELECT SUM(r.total) FROM returns r WHERE r.original_transaction_id = x.id AND COALESCE(r.status, '') != 'cancelled') AS returned
          FROM (${q.sql}) x JOIN transactions ot ON ot.id = x.id
            LEFT JOIN ${QUOTED_SQL} qt ON qt.tx_id = x.id LEFT JOIN quotations qu ON qu.id = qt.quote_id
            LEFT JOIN branches b ON b.id = x.branch_id LEFT JOIN customers c ON c.id = x.customer_id LEFT JOIN employees e ON e.id = x.rep_id)
          WHERE NOT (settlement AND ABS(total) < 0.005 AND ABS(tax) < 0.005)
          ORDER BY date, id, is_return${limit ? ' LIMIT ?' : ''}`,
    args: limit ? [...q.args, limit] : q.args,
  });
  const status = r => {
    if (voided) return r.department === 'rental' ? 'Cancelled' : 'Voided';
    if (Number(r.is_return)) return `${r.resolution === 'credit_note' ? 'Credit note' : 'Refund'} on ${r.original_number}`;
    if (Number(r.settlement)) return 'Rental return settlement';
    if (r.returned === null) return 'Completed';
    return Number(r.returned) >= Number(r.total) - 0.01 ? 'Returned' : 'Partly returned';
  };
  return rows.map(r => ({
    id: Number(r.id), is_return: Number(r.is_return), date: r.date, transaction_number: r.transaction_number, department: r.department,
    quote_id: r.quote_id, quote_number: r.quote_number, branch_name: r.branch_name || 'No Branch', customer_name: r.customer_name || 'Walk-in',
    sales_rep: r.sales_rep || 'Not assigned', status: status(r), void_reason: r.void_reason, total: r2(r.total), tax: r2(r.tax), net: r2(r.total - r.tax),
  }));
}

const money = n => ({ money: r2(n) });

function listTable(rows, totals, name = 'Transactions') {
  return {
    name,
    headers: ['Date', 'Transaction / invoice #', 'Customer', 'Sales representative', 'Branch', 'Sales category', 'Quotation', 'Status', 'Value excl. GCT', 'GCT', 'Value incl. GCT', ...(totals ? [] : ['Reason'])],
    rows: [
      ...rows.map(r => [{ date: r.date }, r.transaction_number, r.customer_name, r.sales_rep, r.branch_name, DEPARTMENTS[r.department], r.quote_number, r.status, money(r.net), money(r.tax), money(r.total), ...(totals ? [] : [r.void_reason])]),
      ...(totals ? [['Total', `${totals.transaction_count} transactions`, null, null, null, null, null, null, money(totals.net), money(totals.tax), money(totals.total)]] : []),
    ],
  };
}

function workbook(f, d, rows, voided, basis) {
  const key = basis === 'net' ? 'net' : 'total', gct = basis === 'net' ? 'Excluding GCT' : 'Including GCT';
  const lines = [...d.reps, ...(d.reps.length > 1 ? [{ ...d.totals, name: 'Total' }] : [])];
  return [
    {
      name: 'Summary',
      headers: ['Sales representative', 'Quotations created', 'Quotations converted', 'Conversion rate %', 'Sales through quotations', 'Sales without quotations', 'Total sales', 'Transactions', 'Returns taken off'],
      rows: lines.map(l => [l.name, l.quotes_created, l.quotes_converted, l.conversion_rate, money(l.with_quote[key]), money(l.without_quote[key]), money(l[key]), l.transaction_count, money(l.returns[key])]),
    },
    {
      name: 'Sales by category',
      headers: ['Sales representative', ...f.departments.flatMap(k => [`${DEPARTMENTS[k]} sales`, `${DEPARTMENTS[k]} transactions`]), 'Total sales', 'Total transactions'],
      rows: lines.map(l => [l.name, ...f.departments.flatMap(k => [money(l.departments[k][key]), l.departments[k].transaction_count]), money(l[key]), l.transaction_count]),
    },
    listTable(rows, d.totals),
    listTable(voided, null, 'Voided (not counted)'),
    {
      name: 'About', headers: ['Report', 'Salesperson Performance'],
      rows: [['Period', `${f.start} to ${f.end}`], ['Sales representative', f.repName], ['Sales category', f.department ? DEPARTMENTS[f.department] : 'All'], ['Branch', f.branchName],
        ['Summary and Sales by category are', gct],
        ['Sales', 'Completed sales less refunds and credit notes on the day processed; voided sales and rental deposits left out'],
        ['Transactions', 'Completed sales; a rental counts once, its return settlement only changes the value'],
        ['Quotations', 'Made in the period, by the rep they belong to; converted = those that have since become a sale'],
        ['Sales representative', "Who the sale is credited to: the salesperson, or whoever made the sale if none was picked; a rental or repair to the customer's salesperson, or whoever arranged it"]],
    },
  ];
}

const route = fn => async (req, res) => {
  try { await fn(await filters(req.query, req.performanceScope === 'all' ? null : req.performanceScope), req, res); }
  catch (e) { res.removeHeader('Content-Disposition'); res.status(e.status || 500).json({ error: e.message }); }
};

const summaryHandler = route(async (f, req, res) => res.json(await figures(f)));

const listHandler = route(async (f, req, res) => {
  const [d, rows, voided] = await Promise.all([figures(f), list(f, { limit: LIST_LIMIT + 1 }), list(f, { voided: true, limit: LIST_LIMIT })]);
  res.json({ ...d, transactions: rows.slice(0, LIST_LIMIT), cut: rows.length > LIST_LIMIT, voided });
});

// Excel: every sheet. format=csv: the transactions only.
const exportHandler = route(async (f, req, res) => {
  const [d, rows, voided] = await Promise.all([figures(f), list(f), list(f, { voided: true })]);
  const csv = req.query.format === 'csv';
  res.set('Content-Disposition', `attachment; filename="salesperson-performance-${csv ? 'transactions-' : ''}${f.start}-to-${f.end}.${csv ? 'csv' : 'xlsx'}"`);
  if (csv) return res.type('text/csv; charset=utf-8').send(toCsv(listTable(rows, d.totals)));
  res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(toXlsx(workbook(f, d, rows, voided, req.query.basis)));
});

module.exports = { requirePerformance, summaryHandler, listHandler, exportHandler };
