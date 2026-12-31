// Sales budgets against actual sales (Reports → Sales → Sales Budget & Performance).
//
// A budget is an amount per month × branch × revenue category, excluding GCT.
// Quarters, years and any date range are sums of months; part of a month is
// its share by calendar day.
//
// The Sales Department has a budget of its own, beside the stores' and not part
// of any of them (owner's rule, 2026-12-31): it's kept under branch_id DEPT (0).
// A salesperson's budget is a share of the Sales Department's (never more than
// it), so the leaves — each store's, each share, and what's left of the
// department's — add up to the company total on every view, counted once.
//
// Actual sales are lib/salesByDepartment.js's, net of refunds and credit notes
// and always excluding GCT, so both sides are on the same footing.
//
// Two departments: the Sales Department is everyone flagged as a Salesperson
// (or ever given a budget), whichever branch they sell at; Branch Operations is
// everything else at a branch. So a store's budget is compared with the store's
// own sales, and never with a sale the Sales Department is credited with.
const { db } = require('../database');
const { storeToday } = require('./storeTime');
const { DEPARTMENTS: CATEGORIES, salesSql, salesList, isDay, dayNumber } = require('./salesByDepartment');

const SECTIONS = { sales: 'Sales Department', branch_ops: 'Branch Operations' };
const WHOLE = 0, POOL = -1, DEPT = 0;
const GROUPS = ['day', 'month', 'quarter', 'year'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MAX_AMOUNT = 1e12;
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const toDay = n => new Date(n * 86400000).toISOString().slice(0, 10);
const lastDay = month => { const [y, m] = month.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const money = n => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const monthLabel = m => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;

// Everyone whose sales are the Sales Department's.
async function salespeople(executor = db) {
  const { rows } = await executor.execute(`SELECT id, first_name || ' ' || last_name AS name, employee_number, active, is_salesperson FROM employees
    WHERE is_salesperson = 1 OR id IN (SELECT employee_id FROM sales_budgets WHERE employee_id > 0) ORDER BY first_name, last_name`);
  return rows.map(r => ({ id: Number(r.id), name: String(r.name).trim(), number: r.employee_number, active: !!Number(r.active) && !!Number(r.is_salesperson) }));
}
// Every branch that sells: no warehouses or rental yards.
async function sellingBranches() {
  const { rows } = await db.execute('SELECT id, name, active, is_warehouse, is_rental_yard FROM branches ORDER BY name');
  return rows.map(b => ({ id: Number(b.id), name: b.name, sells: !!Number(b.active) && !Number(b.is_warehouse) && !Number(b.is_rental_yard) }));
}

// start / end (store days, default this year), group day|month|quarter|year,
// branch_id | 'none', category, section (sales | branch_ops), employee_id.
async function readFilters(query) {
  const today = storeToday();
  const start = query.start || `${today.slice(0, 4)}-01-01`, end = query.end || `${start.slice(0, 4)}-12-31`;
  if (!isDay(start) || !isDay(end)) throw bad('Choose a start and end date');
  if (end < start) throw bad('The end date is before the start date');
  if (dayNumber(end) - dayNumber(start) > 1830) throw bad('Choose a range of five years or less');
  const group = query.group || 'month';
  if (!GROUPS.includes(group)) throw bad('Unknown reporting period');
  if (group === 'day' && dayNumber(end) - dayNumber(start) > 366) throw bad('Choose a year or less to see it by day');
  if (query.category && !Object.hasOwn(CATEGORIES, query.category)) throw bad('Unknown revenue category');
  if (query.section && !Object.hasOwn(SECTIONS, query.section)) throw bad('Unknown department');
  const [reps, branches] = await Promise.all([salespeople(), sellingBranches()]);
  const branchId = query.branch_id || null;
  const branch = branchId && branchId !== 'none' ? branches.find(b => b.id === Number(branchId)) : null;
  if (branchId && branchId !== 'none' && !branch) throw bad('Branch not found', 404);
  const employeeId = query.employee_id ? Number(query.employee_id) : null;
  const rep = reps.find(r => r.id === employeeId);
  if (employeeId && !rep) throw bad('Sales representative not found', 404);
  // A branch on its own means the store: its budget and its own sales. With the
  // Sales Department or a rep chosen it's what they sold there (no budget).
  const section = query.section || (branchId && !employeeId ? 'branch_ops' : null);
  return {
    today, start, end, group, reps, branches, branchId: branchId === 'none' ? 'none' : branch ? branch.id : null,
    category: query.category || null, section, employeeId,
    scope: [branchId === 'none' ? 'No Branch' : branch ? branch.name : 'Company', section && SECTIONS[section], query.category && CATEGORIES[query.category], rep && rep.name].filter(Boolean).join(' — '),
  };
}

// The same filters for salesSql.
function salesFilter(f, start = f.start, end = f.end) {
  const ids = f.reps.map(r => r.id);
  let reps = null;
  if (f.employeeId) reps = { ids: f.section === 'branch_ops' ? [] : [f.employeeId] };
  else if (f.section) reps = { ids, not: f.section === 'branch_ops' };
  return { start, end, branchId: f.branchId, department: f.category, reps, returns: true };
}

// Budget leaves for the months touched, already narrowed to the filters.
async function leaves(f, from, to) {
  const { rows } = await db.execute({ sql: 'SELECT month, branch_id, category, employee_id, amount FROM sales_budgets WHERE month BETWEEN ? AND ?', args: [from.slice(0, 7), to.slice(0, 7)] });
  const out = [], left = new Map();
  for (const r of rows) {
    const branch = Number(r.branch_id), rep = Number(r.employee_id), amount = Number(r.amount), base = { month: r.month, branch, category: r.category };
    if (branch !== DEPT) { out.push({ ...base, rep: WHOLE, section: 'branch_ops', amount }); continue; }
    const key = `${r.month}|${r.category}`;
    if (!left.has(key)) left.set(key, { ...base, rep: POOL, section: 'sales', amount: 0 });
    const l = left.get(key);
    if (rep === WHOLE) l.amount += amount; else { l.amount -= amount; out.push({ ...base, rep, section: 'sales', amount }); }
  }
  for (const l of left.values()) out.push({ ...l, amount: r2(l.amount) });
  return out.filter(l => (!f.branchId || l.branch === f.branchId) && (!f.category || l.category === f.category)
    && (!f.section || l.section === f.section) && (!f.employeeId || l.rep === f.employeeId));
}

async function actuals(f, start, end) {
  const q = salesSql(salesFilter(f, start, end));
  const { rows } = await db.execute({ sql: `SELECT day, branch_id, department, rep_id, SUM(total - tax) AS amount, SUM(1 - is_return) AS sales, SUM(CASE WHEN is_return = 1 THEN tax - total ELSE 0 END) AS returned FROM (${q.sql}) GROUP BY 1, 2, 3, 4`, args: q.args });
  const ids = new Set(f.reps.map(r => r.id));
  return rows.map(r => {
    const rep = ids.has(Number(r.rep_id)) ? Number(r.rep_id) : WHOLE;
    return { day: r.day, branch: rep ? DEPT : r.branch_id === null ? null : Number(r.branch_id), category: r.department, rep, section: rep ? 'sales' : 'branch_ops', amount: Number(r.amount), sales: Number(r.sales), returned: Number(r.returned) };
  });
}

// A month's budget falls evenly on its calendar days.
function budgetIn(list, start, end) {
  if (end < start) return 0;
  let sum = 0;
  for (const l of list) {
    const first = `${l.month}-01`, last = lastDay(l.month);
    const from = start > first ? start : first, to = end < last ? end : last;
    if (to >= from) sum += l.amount * (dayNumber(to) - dayNumber(from) + 1) / Number(last.slice(8));
  }
  return sum;
}

// One line of the report. to_date compares sales with the budget up to today
// (the whole budget once the period is over): that is what the status colour
// goes by, so a month half gone isn't red for being half sold.
function compare(list, rows, start, end, today) {
  const upTo = end < today ? end : today;
  const mine = rows.filter(r => r.day >= start && r.day <= end);
  const budget = budgetIn(list, start, end), soFar = budgetIn(list, start, upTo), actual = mine.reduce((n, r) => n + r.amount, 0);
  const state = start > today ? 'future' : end < today ? 'past' : 'current';
  const ratio = (a, b) => (b > 0 ? Math.round(a / b * 1000) / 10 : null);
  const pace = state === 'future' ? null : ratio(actual, soFar);
  return {
    start, end, state, budget: r2(budget), budget_to_date: r2(soFar), actual: r2(actual), variance: r2(actual - budget), variance_to_date: r2(actual - soFar),
    achievement: state === 'future' ? null : ratio(actual, budget), pace,
    status: pace === null ? null : pace >= 100 ? 'met' : pace >= 90 ? 'close' : 'below',
    sales: mine.reduce((n, r) => n + r.sales, 0), returned: r2(mine.reduce((n, r) => n + r.returned, 0)),
  };
}

function periods(start, end, group) {
  const out = [];
  for (let at = start; at <= end;) {
    const y = at.slice(0, 4), m = Number(at.slice(5, 7)), q = Math.ceil(m / 3);
    const last = group === 'day' ? at : group === 'month' ? lastDay(at.slice(0, 7)) : group === 'quarter' ? lastDay(`${y}-${String(q * 3).padStart(2, '0')}`) : `${y}-12-31`;
    const to = last < end ? last : end;
    const whole = group === 'day' || (to === last && at.slice(8) === '01' && (group === 'month' || (group === 'quarter' ? m % 3 === 1 : m === 1)));
    const label = group === 'day' ? `${MONTHS[m - 1]} ${Number(at.slice(8))}, ${y}` : group === 'month' ? monthLabel(at.slice(0, 7)) : group === 'quarter' ? `Q${q} ${y}` : y;
    out.push({ label: whole ? label : `${label} (part)`, start: at, end: to });
    at = toDay(dayNumber(to) + 1);
  }
  return out;
}

async function performance(f) {
  // Month and year to date run up to today, or to the end of a range that's over.
  const asAt = f.end < f.today ? f.end : f.today;
  const yearStart = `${asAt.slice(0, 4)}-01-01`, monthStart = `${asAt.slice(0, 7)}-01`;
  const from = yearStart < f.start ? yearStart : f.start, to = asAt > f.end ? asAt : f.end;
  const [list, rows] = await Promise.all([leaves(f, from, to), actuals(f, from, to)]);
  const line = (l, r, s = f.start, e = f.end) => compare(l, r, s, e, f.today);
  const total = line(list, rows);
  const outstanding = Math.max(0, r2(total.budget - total.actual));
  const nextDay = f.start > f.today ? f.start : f.today;
  const daysLeft = f.end >= f.today ? dayNumber(f.end) - dayNumber(nextDay) + 1 : 0;

  const unit = id => (id === null ? 'No Branch' : id === DEPT ? SECTIONS.sales : f.branches.find(b => b.id === id)?.name || `Branch ${id}`);
  const by = (options, key) => {
    const seen = new Map(options.map(o => [o.id, o]));
    for (const r of rows) if (r.day >= f.start && r.day <= f.end && !seen.has(r[key])) seen.set(r[key], { id: r[key], label: key === 'branch' ? unit(r.branch) : String(r[key]) });
    for (const l of list) if (!seen.has(l[key])) seen.set(l[key], { id: l[key], label: key === 'branch' ? unit(l.branch) : String(l[key]) });
    return [...seen.values()].map(o => ({ id: o.id, label: o.label, ...line(list.filter(l => l[key] === o.id), rows.filter(r => r[key] === o.id)) }))
      .filter(o => !options.find(x => x.id === o.id)?.optional || o.budget || o.actual || o.sales);
  };
  const names = o => Object.entries(o).map(([id, label]) => ({ id, label }));
  return {
    start: f.start, end: f.end, today: f.today, as_at: asAt, group: f.group, scope: f.scope,
    periods: periods(f.start, f.end, f.group).map(p => ({ label: p.label, ...line(list, rows, p.start, p.end) })),
    total, mtd: line(list, rows, monthStart, asAt), ytd: line(list, rows, yearStart, asAt),
    outstanding, days_left: daysLeft, daily_required: daysLeft && outstanding ? r2(outstanding / daysLeft) : null,
    by: {
      section: f.section ? null : by(names(SECTIONS), 'section'),
      branch: f.branchId || f.employeeId || f.section === 'sales' ? null : by([...(f.section ? [] : [{ id: DEPT, label: SECTIONS.sales }]), ...f.branches.filter(b => b.sells).map(b => ({ id: b.id, label: b.name }))], 'branch'),
      category: f.category ? null : by(names(CATEGORIES), 'category'),
      rep: f.employeeId || f.section === 'branch_ops' ? null : by([
        ...f.reps.map(r => ({ id: r.id, label: r.name, optional: !r.active })),
        { id: POOL, label: 'Sales Department, no rep named', optional: true },
        { id: WHOLE, label: 'Branch Operations (not by rep)', optional: true },
      ], 'rep'),
    },
  };
}

const transactions = (f, limit) => salesList(salesFilter(f), limit);

// Month × branch × category, for the detailed export.
async function detail(f) {
  const [list, rows] = await Promise.all([leaves(f, f.start, f.end), actuals(f, f.start, f.end)]);
  const out = [];
  for (const p of periods(f.start, f.end, 'month')) {
    const keys = new Map();
    for (const x of [...list.filter(l => l.month === p.start.slice(0, 7)), ...rows.filter(r => r.day >= p.start && r.day <= p.end)]) keys.set(`${x.branch}|${x.category}`, x);
    for (const k of [...keys.values()].sort((a, b) => (a.branch ?? 1e9) - (b.branch ?? 1e9) || a.category.localeCompare(b.category))) {
      const own = x => x.branch === k.branch && x.category === k.category;
      out.push({ month: p.label, branch: k.branch === null ? 'No Branch' : k.branch === DEPT ? SECTIONS.sales : f.branches.find(b => b.id === k.branch)?.name || `Branch ${k.branch}`, category: CATEGORIES[k.category], ...compare(list.filter(own), rows.filter(own), p.start, p.end, f.today) });
    }
  }
  return out;
}

// ── Entering budgets ──

const shareName = (id, reps) => (id === POOL ? SECTIONS.sales : reps.find(r => r.id === id)?.name || `Employee ${id}`);

// entries: [{ month, branch_id, category, employee_id, amount (null = none), was? }].
// All or nothing. `was` is what the person saw: if someone changed it since,
// nothing is saved. apply false = check only, for the import preview.
async function saveBudgets(entries, { by, reason, source = 'entry', apply = true }) {
  if (!Array.isArray(entries) || !entries.length) throw bad('Nothing to save');
  if (entries.length > 20000) throw bad('Too many amounts at once');
  const [reps, branches] = await Promise.all([salespeople(), sellingBranches()]);
  const unitOf = id => (id === DEPT ? { id: DEPT, name: SECTIONS.sales } : branches.find(z => z.id === id));
  const clean = [], seen = new Set();
  for (const e of entries) {
    const x = { month: String(e.month || ''), branch: e.branch_id === null || e.branch_id === '' ? NaN : Number(e.branch_id), category: e.category, rep: Number(e.employee_id || 0), amount: e.amount === null || e.amount === '' || e.amount === undefined ? null : Number(e.amount), was: e.was };
    if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(x.month)) throw bad('Choose a month');
    const b = unitOf(x.branch);
    if (!b) throw bad('Choose the Sales Department or a store');
    if (!Object.hasOwn(CATEGORIES, x.category)) throw bad('Unknown revenue category');
    if (x.rep !== WHOLE && x.branch !== DEPT) throw bad("Sales representatives' budgets come out of the Sales Department's budget, not a store's");
    if (x.rep !== WHOLE && !reps.some(r => r.id === x.rep)) throw bad('Budgets can only be given to employees marked as a Salesperson');
    const at = `${b.name}, ${CATEGORIES[x.category]}, ${monthLabel(x.month)}${x.rep === WHOLE ? '' : `, ${shareName(x.rep, reps)}`}`;
    if (x.amount !== null && (!Number.isFinite(x.amount) || x.amount < 0 || x.amount > MAX_AMOUNT)) throw bad(`${at}: enter an amount of zero or more`);
    if (x.amount !== null) x.amount = r2(x.amount);
    const key = [x.month, x.branch, x.category, x.rep].join('|');
    if (seen.has(key)) throw bad(`${at} is there twice`);
    seen.add(key);
    clean.push({ ...x, at, key });
  }
  const tx = await db.transaction('write');
  let done = false;
  try {
    const months = clean.map(x => x.month).sort();
    const { rows } = await tx.execute({ sql: 'SELECT month, branch_id, category, employee_id, amount FROM sales_budgets WHERE month BETWEEN ? AND ?', args: [months[0], months[months.length - 1]] });
    const now = new Map(rows.map(r => [[r.month, r.branch_id, r.category, r.employee_id].join('|'), Number(r.amount)]));
    const changes = [];
    for (const x of clean) {
      const old = now.get(x.key) ?? null;
      if (x.was !== undefined && (x.was === null ? null : r2(x.was)) !== old) throw bad(`${x.at} was changed by someone else meanwhile (now ${old === null ? 'no budget' : money(old)}). Reload the budgets and try again`, 409);
      if (old === x.amount) continue;
      changes.push({ ...x, old });
      if (x.amount === null) now.delete(x.key); else now.set(x.key, x.amount);
    }
    // Reps' shares come out of the Sales Department's budget, so they can't be more than it.
    const shares = new Map();
    for (const [key, amount] of now) { const [m, b, c, rep] = key.split('|'); if (Number(rep) !== WHOLE) shares.set(`${m}|${b}|${c}`, (shares.get(`${m}|${b}|${c}`) || 0) + amount); }
    const over = [];
    for (const cell of new Set(changes.map(c => c.key.split('|').slice(0, 3).join('|')))) {
      const given = r2(shares.get(cell) || 0), whole = now.get(`${cell}|${WHOLE}`) ?? 0;
      if (given > whole + 0.005) { const [m, b, c] = cell.split('|'); over.push(`${unitOf(Number(b)).name}, ${CATEGORIES[c]}, ${monthLabel(m)}: ${money(given)} is given to the reps but the department's budget is ${money(whole)}`); }
    }
    if (over.length) throw bad(`Sales representatives' budgets are part of the Sales Department's, so they can't be more than it.\n${over.slice(0, 8).join('\n')}${over.length > 8 ? `\n…and ${over.length - 8} more` : ''}`);
    if (apply) {
      const stmts = changes.flatMap(c => [
        c.amount === null
          ? { sql: 'DELETE FROM sales_budgets WHERE month = ? AND branch_id = ? AND category = ? AND employee_id = ?', args: [c.month, c.branch, c.category, c.rep] }
          : { sql: `INSERT INTO sales_budgets (month, branch_id, category, employee_id, amount, updated_by) VALUES (?,?,?,?,?,?)
              ON CONFLICT(month, branch_id, category, employee_id) DO UPDATE SET amount = excluded.amount, updated_by = excluded.updated_by, updated_at = CURRENT_TIMESTAMP`, args: [c.month, c.branch, c.category, c.rep, c.amount, by] },
        { sql: 'INSERT INTO sales_budget_changes (month, branch_id, category, employee_id, old_amount, new_amount, source, reason, changed_by) VALUES (?,?,?,?,?,?,?,?,?)', args: [c.month, c.branch, c.category, c.rep, c.old, c.amount, source, reason || null, by] },
      ]);
      for (let i = 0; i < stmts.length; i += 400) await tx.batch(stmts.slice(i, i + 400));
      await tx.commit();
    } else await tx.rollback();
    done = true;
    return { saved: changes.length, unchanged: clean.length - changes.length, changes: changes.map(c => ({ label: c.at, old_amount: c.old, new_amount: c.amount })) };
  } catch (e) { if (!done) { try { await tx.rollback(); } catch (_) { /* already ended */ } } throw e; }
}

// A quarter's or year's amount split evenly, the odd cents on the last month.
function spread(amount, n) { const each = Math.floor(amount * 100 / n) / 100; return Array.from({ length: n }, (_, i) => (i === n - 1 ? r2(amount - each * (n - 1)) : each)); }

const SHEET_HEADERS = ['Year', 'Branch', 'Revenue Category', 'Sales Representative', ...MONTHS];

// Rows of a budget workbook → entries. A row holds twelve months, or quarters
// (Q1–Q4), or one Annual amount. Blank cells are left as they are.
async function importEntries(rows) {
  if (!Array.isArray(rows) || !rows.length) throw bad('The file has no rows');
  if (rows.length > 5000) throw bad('The file has more than 5,000 rows');
  const [reps, branches] = await Promise.all([salespeople(), sellingBranches()]);
  const norm = v => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const cats = new Map([...Object.entries(CATEGORIES).map(([k, l]) => [norm(l), k]), ['work orders', 'work_order'], ['repair', 'work_order'], ['special project', 'special_project'], ['rentals', 'rental']]);
  const entries = [], errors = [];
  rows.forEach((raw, i) => {
    const row = Object.fromEntries(Object.entries(raw).map(([k, v]) => [norm(k), v]));
    const pick = (...names) => names.map(n => row[n]).find(v => String(v ?? '').trim() !== '');
    const fail = msg => errors.push(`Row ${i + 2}: ${msg}`);
    const amount = name => {
      const text = String(row[name] ?? '').trim();
      if (!text) return null;
      const n = Number(text.replace(/[$,\s]|JMD|J\$/gi, ''));
      if (!Number.isFinite(n) || n < 0) { fail(`"${text}" under ${name.toUpperCase()} isn't an amount`); return null; }
      return n;
    };
    const year = String(pick('year') ?? '').replace(/[,\s]/g, '');
    if (!/^20\d{2}$/.test(year)) return fail('needs a Year, such as 2027');
    const dept = norm(pick('branch')) === norm(SECTIONS.sales);
    const branch = dept ? { id: DEPT } : branches.find(b => b.sells && norm(b.name) === norm(pick('branch')));
    if (!branch) return fail(pick('branch') ? `no selling branch is called "${pick('branch')}"` : 'needs a Branch');
    const category = cats.get(norm(pick('revenue category', 'category')));
    if (!category) return fail(`the Revenue Category must be ${Object.values(CATEGORIES).join(', ')}`);
    const who = norm(pick('sales representative', 'sales rep', 'salesperson'));
    let rep = WHOLE;
    if (who && !dept) return fail(`put "${SECTIONS.sales}" in the Branch column: its budget and its reps' are separate from the stores'`);
    if (who && who !== norm(SECTIONS.sales)) {
      const found = reps.filter(r => r.active && (norm(r.name) === who || norm(r.number) === who));
      if (found.length !== 1) return fail(found.length ? `more than one salesperson is called "${who}"; use the employee number` : `no active salesperson is called "${pick('sales representative', 'sales rep', 'salesperson')}"`);
      rep = found[0].id;
    }
    const before = errors.length;
    const long = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
    const months = MONTHS.map((m, k) => amount(m.toLowerCase()) ?? (long[k] === m.toLowerCase() ? null : amount(long[k])));
    const quarters = ['q1', 'q2', 'q3', 'q4'].map(amount), annual = amount('annual') ?? amount('annual budget');
    if (errors.length > before) return;
    const ways = [months, quarters, [annual]].filter(w => w.some(v => v !== null));
    if (ways.length > 1) return fail('use months, quarters or Annual, not more than one of them');
    if (!ways.length) return;
    const by = annual !== null ? spread(annual, 12) : ways[0] === quarters ? quarters.flatMap(q => (q === null ? [null, null, null] : spread(q, 3))) : months;
    by.forEach((a, k) => { if (a !== null) entries.push({ month: `${year}-${String(k + 1).padStart(2, '0')}`, branch_id: branch.id, category, employee_id: rep, amount: a }); });
  });
  return { entries, errors };
}

// A year's budgets in the import layout: the Sales Department, then every
// branch, with every category to fill in, plus the reps' shares already given.
async function sheet(year) {
  const [reps, branches, { rows }] = await Promise.all([salespeople(), sellingBranches(), db.execute({ sql: 'SELECT * FROM sales_budgets WHERE month LIKE ?', args: [`${year}-%`] })]);
  const out = [];
  for (const b of [{ id: DEPT, name: SECTIONS.sales }, ...branches.filter(x => x.sells || rows.some(r => Number(r.branch_id) === x.id))]) {
    for (const [cat, label] of Object.entries(CATEGORIES)) {
      const mine = rows.filter(r => Number(r.branch_id) === b.id && r.category === cat);
      for (const id of [WHOLE, ...new Set(mine.map(r => Number(r.employee_id)).filter(x => x !== WHOLE))]) {
        out.push([year, b.name, label, id === WHOLE ? null : shareName(id, reps), ...MONTHS.map((_, k) => { const r = mine.find(x => Number(x.employee_id) === id && Number(x.month.slice(5)) === k + 1); return r ? { money: Number(r.amount) } : null; })]);
      }
    }
  }
  return { name: `Budgets ${year}`, headers: SHEET_HEADERS, rows: out };
}

async function history(query, limit = 500) {
  const where = [], args = [];
  if (/^20\d{2}$/.test(query.year || '')) { where.push('c.month LIKE ?'); args.push(`${query.year}-%`); }
  if (query.branch_id) { where.push('c.branch_id = ?'); args.push(query.branch_id); }
  if (query.category) { where.push('c.category = ?'); args.push(query.category); }
  if (query.employee_id) { where.push('c.employee_id = ?'); args.push(query.employee_id); }
  const [reps, { rows }] = await Promise.all([salespeople(), db.execute({
    sql: `SELECT c.*, b.name AS branch_name, e.first_name || ' ' || e.last_name AS changed_by_name FROM sales_budget_changes c
          LEFT JOIN branches b ON b.id = c.branch_id LEFT JOIN employees e ON e.id = c.changed_by
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY c.id DESC LIMIT ?`, args: [...args, limit],
  })]);
  return rows.map(r => ({ ...r, branch_name: Number(r.branch_id) === DEPT ? SECTIONS.sales : r.branch_name, category_label: CATEGORIES[r.category] || r.category, month_label: monthLabel(r.month), for_name: Number(r.employee_id) === WHOLE ? (Number(r.branch_id) === DEPT ? 'Whole department' : 'Store') : shareName(Number(r.employee_id), reps) }));
}

module.exports = { CATEGORIES, SECTIONS, WHOLE, POOL, DEPT, readFilters, performance, transactions, detail, saveBudgets, importEntries, sheet, history, salespeople, sellingBranches };
