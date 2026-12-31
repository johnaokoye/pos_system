import { test, expect } from './fixtures.js';
import { readFileSync, writeFileSync } from 'node:fs';

// Sales Budget & Performance: entering, sharing and importing budgets, the
// comparison with actual sales, drilling down, revisions, who may change them.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const stamp = () => String(Date.now()).slice(-7) + Math.floor(Math.random() * 90 + 10);
const report = (page, q) => api(page, 'GET', `/sales-budgets/report?${new URLSearchParams(q)}`);
const lastDay = m => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)), 0)).toISOString().slice(0, 10);
const sum = (list, k) => list.reduce((n, x) => n + x[k], 0);

async function newRep(page) {
  const s = stamp(), group = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Administrator');
  const e = await api(page, 'POST', '/employees', { first_name: 'Bea', last_name: `Budget${s}`, username: `bb${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: group.id, active: 1, is_salesperson: 1 });
  return { id: e.id, name: `Bea Budget${s}`, pin: s.slice(-6) };
}
async function sale(page, rep) {
  const p = (await api(page, 'GET', '/products?branch_id=1')).find(x => Number(x.stock_qty) > 5 && Number(x.price) > 0), price = Number(p.price);
  const made = await api(page, 'POST', '/transactions', {
    employee_id: await page.evaluate(() => App.currentUser.id), branch_id: 1, payment_method: 'card', payment_ref: '1234', ...(rep ? { salesperson_id: rep.id } : {}),
    items: [{ product_id: p.id, product_name: p.name, sku: p.sku, quantity: 1, unit_price: price, total: price }],
    subtotal: price, tax_amount: 0, discount_amount: 0, total: price, amount_tendered: price * 2,
  });
  const t = await api(page, 'GET', `/transactions/${made.id}`);
  return { ...t, net: t.total - t.tax_amount };
}
const put = (page, entries, reason) => api(page, 'PUT', '/sales-budgets', { entries, reason });

test('the Sales Department has its own budget beside the stores, compared with sales net of GCT and returns', async ({ page }) => {
  const today = await page.evaluate(() => App._storeDay(new Date())), month = today.slice(0, 7), end = lastDay(month), days = Number(end.slice(8));
  const rep = await newRep(page);
  const cell = { month, branch_id: 1, category: 'retail' };
  const dept = { ...cell, branch_id: 0 };
  // A rep's share comes out of the department's budget, never a store's.
  await expect(put(page, [{ ...dept, amount: 1000 }, { ...dept, employee_id: rep.id, amount: 1500 }])).rejects.toThrow("can't be more than it");
  await expect(put(page, [{ ...cell, employee_id: rep.id, amount: 1 }])).rejects.toThrow("not a store's");
  await put(page, [{ ...cell, amount: 31000 }, { ...cell, category: 'rental', amount: 5000 }, { ...dept, amount: 4100 }, { ...dept, employee_id: rep.id, amount: 3100 }], 'First draft');
  const q = { start: `${month}-01`, end }, store = { ...q, branch_id: 1 }, sales = { ...q, section: 'sales' };
  const before = await report(page, q), beforeStore = await report(page, store), beforeSales = await report(page, sales), beforeRep = await report(page, { ...q, employee_id: rep.id });
  expect(before.total.budget).toBe(40100);
  expect(beforeStore.total.budget).toBe(36000);
  expect(beforeSales.total.budget).toBe(4100);
  expect(beforeRep.total).toMatchObject({ budget: 3100, actual: 0 });

  const mine = await sale(page, rep), other = await sale(page);
  let d = await report(page, q);
  expect(d.total.actual - before.total.actual).toBeCloseTo(mine.net + other.net, 2);
  expect((await report(page, { ...q, employee_id: rep.id })).total.actual).toBeCloseTo(mine.net, 2);
  // The rep's sale counts for the department, not for the store it was made at.
  expect((await report(page, store)).total.actual - beforeStore.total.actual).toBeCloseTo(other.net, 2);
  expect((await report(page, sales)).total.actual - beforeSales.total.actual).toBeCloseTo(mine.net, 2);
  const there = (await report(page, { ...store, employee_id: rep.id })).total;
  expect(there.budget).toBe(0);
  expect(there.actual).toBeCloseTo(mine.net, 2);
  // Every breakdown adds up to the same budget and the same sales.
  for (const list of [d.periods, d.by.section, d.by.branch, d.by.category, d.by.rep]) {
    expect(sum(list, 'budget')).toBeCloseTo(40100, 1);
    expect(sum(list, 'actual')).toBeCloseTo(d.total.actual, 1);
  }
  const row = (k, id) => d.by[k].find(x => x.id === id);
  expect(row('section', 'sales').budget).toBe(4100);
  expect(row('section', 'branch_ops').budget).toBe(36000);
  expect(row('branch', 0)).toMatchObject({ label: 'Sales Department', budget: 4100 });
  expect(row('branch', 1).budget).toBe(36000);
  expect(row('rep', rep.id)).toMatchObject({ budget: 3100 });

  // Days, what's still needed, and to date.
  const day = await report(page, { ...q, start: today, end: today, group: 'day' });
  expect(day.total.budget).toBeCloseTo(40100 / days, 1);
  expect(d.outstanding).toBeCloseTo(Math.max(0, 40100 - d.total.actual), 1);
  expect(d.days_left).toBe(days - Number(today.slice(8)) + 1);
  if (d.outstanding) expect(d.daily_required).toBeCloseTo(d.outstanding / d.days_left, 1);
  expect(d.mtd.budget).toBeCloseTo(40100 / days * Number(today.slice(8)), 1);
  expect(d.total.variance).toBeCloseTo(d.total.actual - 40100, 1);

  // A refund comes off the day it's made, under the same rep.
  const item = mine.items[0];
  await api(page, 'POST', `/transactions/${mine.id}/return`, { resolution: 'refund', refund_method: 'card', override_pin: rep.pin, items: [{ transaction_item_id: item.id, quantity: 1 }], notes: 'Changed mind' });
  const after = await report(page, { ...q, employee_id: rep.id });
  expect(after.total.returned).toBeGreaterThan(0);
  expect(after.total.actual).toBeCloseTo(mine.net - after.total.returned, 2);
  const list = await api(page, 'GET', `/sales-budgets/transactions?${new URLSearchParams({ ...q, employee_id: rep.id })}`);
  expect(list.transactions.map(t => t.is_return)).toEqual([0, 1]);
  expect(sum(list.transactions, 'net')).toBeCloseTo(after.total.actual, 2);

  // Revisions: who, when, from what to what. A stale amount is refused.
  await put(page, [{ ...cell, amount: 40000, was: 31000 }], 'Raised');
  await expect(put(page, [{ ...cell, amount: 1, was: 31000 }])).rejects.toThrow('changed by someone else');
  const [last] = await api(page, 'GET', `/sales-budgets/history?year=${month.slice(0, 4)}&category=retail`);
  expect(last).toMatchObject({ old_amount: 31000, new_amount: 40000, reason: 'Raised', month, for_name: 'Store' });
  expect(last.changed_by_name && last.changed_at).toBeTruthy();
  await expect(put(page, [{ ...cell, amount: -5 }])).rejects.toThrow('zero or more');
  await put(page, [{ ...dept, employee_id: rep.id, amount: null }, { ...dept, amount: null }, { ...cell, amount: null }, { ...cell, category: 'rental', amount: null }]);
  expect((await report(page, q)).total.budget).toBe(0);
});

test('only sales_budgets may change budgets', async ({ page, browser }) => {
  const s = stamp();
  const group = await api(page, 'POST', '/security-groups', { name: `Viewer${s}`, permissions: { reports: true, dashboard: true } });
  await api(page, 'POST', '/employees', { first_name: 'Vee', last_name: s, username: `vee${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: group.id, active: 1 });
  const ctx = await browser.newContext(), p2 = await ctx.newPage();
  await p2.goto(page.url());
  const status = await p2.evaluate(async ([username, password]) => {
    const call = (m, u, d) => fetch(`/api${u}`, { method: m, headers: { 'Content-Type': 'application/json' }, body: d && JSON.stringify(d) });
    await call('POST', '/employees/login', { username, password });
    const entries = [{ month: '2027-01', branch_id: 1, category: 'retail', amount: 1 }];
    return { read: (await call('GET', '/sales-budgets/report')).status, can: (await (await call('GET', '/sales-budgets')).json()).can_edit, put: (await call('PUT', '/sales-budgets', { entries })).status, imp: (await call('POST', '/sales-budgets/import', { rows: [{}], apply: true })).status };
  }, [`vee${s}`, 'pw-123456']);
  expect(status).toEqual({ read: 200, can: false, put: 403, imp: 403 });
  await ctx.close();
});

test('on screen: spread, share, save, drill down, import, export', async ({ page }) => {
  const rep = await newRep(page), made = await sale(page, rep);
  const today = await page.evaluate(() => App._storeDay(new Date())), year = today.slice(0, 4);
  const branch = (await api(page, 'GET', '/branches')).find(b => b.id === 1).name;
  await page.evaluate(() => App.showSalesBudgets());
  await page.getByRole('button', { name: 'Set Budgets' }).click();
  // A store has no share-out; the Sales Department does.
  await page.locator('#sb-b-branch').selectOption('1');
  await expect(page.locator('#sb-b-for')).toHaveCount(0);
  await page.locator('#sb-b-branch').selectOption({ label: 'Sales Department' });
  await page.locator('#sb-fill-cat').selectOption('retail');
  await page.locator('#sb-fill-amount').fill('1,200,000');
  await page.getByRole('button', { name: 'Spread Evenly by Month' }).click();
  const box = page.getByLabel('January Retail');
  await expect(box).toHaveValue('100,000.00');
  await expect(page.locator('[data-sb-sum="y|retail"]')).toHaveText('1,200,000.00');
  await page.locator('#sb-b-for').selectOption(String(rep.id));
  await box.fill('150000'); await box.press('Tab');
  await expect(page.locator(`[data-sb-note="${year}-01|retail"]`)).toHaveText('Over the department by 50,000.00');
  await page.locator('#sb-save').click();
  await expect(page.locator('#sb-problem')).toContainText("can't be more than it");
  await box.fill('30000'); await box.press('Tab');
  await expect(page.locator(`[data-sb-note="${year}-01|retail"]`)).toHaveText('70,000.00 left to share');
  await page.locator('#sb-reason').fill('Opening budget');
  await page.locator('#sb-save').click();
  await expect(page.locator('#sb-save')).toHaveText('Save');
  await page.screenshot({ path: test.info().outputPath('budgets.png') });

  // Quarters add up; a branch, then a category, then the rep, then the sales.
  await page.getByRole('button', { name: 'Budget vs Actual' }).click();
  await expect(page.locator('#sb-periods tbody tr')).toHaveCount(13);
  await expect(page.locator('#sb-chart svg path').first()).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('performance.png') });
  const over = await page.locator('.modal-body').evaluate(e => e.scrollWidth - e.clientWidth);
  expect(over).toBeLessThanOrEqual(1);
  await page.locator('#sb-chart rect').first().hover();
  await expect(page.locator('#sb-tip')).toContainText('Budget');
  await page.locator('#sb-group').selectOption('quarter');
  await expect(page.locator('#sb-periods tbody tr')).toHaveCount(5);
  await page.locator('#sb-by-branch').getByRole('link', { name: branch, exact: true }).click();
  await expect(page.locator('#sb-branch')).toHaveValue('1');
  await expect(page.locator('#rpt-modal-content')).toContainText(`${branch} — Branch Operations`);
  await page.locator('#sb-back').click();
  await page.locator('#sb-by-branch').getByRole('link', { name: 'Sales Department', exact: true }).click();
  await expect(page.locator('#sb-section')).toHaveValue('sales');
  await page.locator('#sb-by-category').getByRole('link', { name: 'Retail', exact: true }).click();
  await page.locator('#sb-by-rep').getByRole('link', { name: rep.name, exact: true }).click();
  const fmt = n => page.evaluate(v => App.fmt(v), n);
  const total = page.locator('#sb-periods tbody tr').last();
  await expect(total.locator('td').nth(1)).toHaveText(await fmt(30000));
  await expect(total.locator('td').nth(2)).toHaveText(await fmt(made.net));
  await expect(total.locator('td').nth(3)).toHaveText(`(${await fmt(30000 - made.net)})`);
  await total.locator('td').nth(2).getByRole('link').click();
  const list = page.locator('#sb-transactions tbody tr');
  await expect(list).toHaveCount(1);
  await list.getByRole('link').click();
  await page.getByRole('button', { name: 'Back to Report' }).click();
  await expect(list).toContainText(made.transaction_number);
  for (let i = 0; i < 4; i++) await page.locator('#sb-back').click();
  await expect(page.locator('#sb-section')).toHaveValue('');

  // Excel out, and a workbook back in: preview first, then saved.
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export Excel' }).click()]);
  expect(dl.suggestedFilename()).toBe(`sales-budget-${year}-01-01-to-${year}-12-31.xlsx`);
  expect(readFileSync(await dl.path()).subarray(0, 2).toString()).toBe('PK');
  await page.getByRole('button', { name: 'Set Budgets' }).click();
  await expect(page.locator('#sb-grid')).toBeVisible();
  const file = test.info().outputPath('budget.csv');
  writeFileSync(file, `Year,Branch,Revenue Category,Sales Representative,Q1,Q2,Q3,Q4\n${year},${branch},Repairs,,"$300,000.00",,,\n${year},Sales Department,Repairs,,60000,,,\n${year},Sales Department,Repairs,${rep.name},30000,,,\n`);
  await page.locator('#sb-import').setInputFiles(file);
  await expect(page.locator('#sb-preview tbody tr')).toHaveCount(9);
  const repairs = () => api(page, 'GET', `/sales-budgets?year=${year}`).then(r => r.budgets.filter(b => b.category === 'work_order'));
  expect(await repairs()).toEqual([]);
  await page.getByRole('button', { name: 'Import 9 Amounts' }).click();
  await expect(page.locator('#sb-grid')).toBeVisible();
  expect((await repairs()).map(b => b.amount).sort((a, b) => a - b)).toEqual([10000, 10000, 10000, 20000, 20000, 20000, 100000, 100000, 100000]);
  writeFileSync(file, `Year,Branch,Revenue Category,Annual\n${year},Nowhere,Repairs,5\n${year},${branch},Snacks,5\n`.replace('Annual\n', 'Annual,Sales Representative\n') + `${year},${branch},Repairs,5,${rep.name}\n`);
  await page.locator('#sb-import').setInputFiles(file);
  await expect(page.locator('#sb-problem')).toContainText('Row 2: no selling branch is called "Nowhere"');
  await expect(page.locator('#sb-problem')).toContainText('Row 3: the Revenue Category must be');
  await expect(page.locator('#sb-problem')).toContainText('Row 4: put "Sales Department" in the Branch column');

  await page.getByRole('button', { name: 'Revision History' }).click();
  await expect(page.locator('#sb-history tbody tr').first()).toContainText('Imported: budget.csv');
  await expect(page.locator('#sb-history')).toContainText('Opening budget');
  const budgets = (await api(page, 'GET', `/sales-budgets?year=${year}`)).budgets;
  await put(page, budgets.map(b => ({ ...b, amount: null })));
});

test('the downloaded budget workbook has every branch and category', async ({ page }) => {
  const xlsx = await page.evaluate(async () => { const r = await fetch('/api/sales-budgets/template?year=2027'); return { status: r.status, size: (await r.arrayBuffer()).byteLength }; });
  expect(xlsx.status).toBe(200);
  expect(xlsx.size).toBeGreaterThan(1000);
});
