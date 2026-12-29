import { test, expect } from './fixtures.js';

// Sales by Branch & Department → click a branch: its sales day by day for a
// month, per department, agreeing with the summary.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);

test('a branch drills down to its daily sales for a month', async ({ page }) => {
  const today = await page.evaluate(() => App._storeDay(new Date()));
  const month = today.slice(0, 7);
  const p = (await api(page, 'GET', '/products?branch_id=1')).find(x => Number(x.stock_qty) > 5 && Number(x.price) > 0);
  const before = await api(page, 'GET', `/reports/sales-by-department/daily?month=${month}&branch_id=1`);
  const me = await page.evaluate(() => App.currentUser.id);
  await api(page, 'POST', '/transactions', {
    employee_id: me, branch_id: 1, payment_method: 'card', payment_ref: '1234',
    items: [{ product_id: p.id, product_name: p.name, sku: p.sku, quantity: 1, unit_price: p.price, total: p.price }],
    subtotal: p.price, tax_amount: 0, discount_amount: 0, total: p.price, amount_tendered: p.price,
  });
  const d = await api(page, 'GET', `/reports/sales-by-department/daily?month=${month}&branch_id=1`);

  // Every date of the month, the sale on today's row under Retail, totals that add up.
  const [y, m] = month.split('-').map(Number);
  expect(d.days.length).toBe(new Date(Date.UTC(y, m, 0)).getUTCDate());
  const at = r => r.days.find(x => x.date === today);
  expect(at(d).departments.retail - at(before).departments.retail).toBeGreaterThan(0);
  expect(at(d).transaction_count).toBe(at(before).transaction_count + 1);
  for (const r of [...d.days, d.totals]) expect(Object.values(r.departments).reduce((a, b) => a + b, 0)).toBeCloseTo(r.total, 1);
  expect(d.days.reduce((a, r) => a + r.total, 0)).toBeCloseTo(d.totals.total, 1);

  // Same figures as the summary, for the branch and for all branches.
  const sum = await api(page, 'GET', `/reports/sales-by-department?start=${d.days[0].date}&end=${d.days.at(-1).date}`);
  const branch = sum.branches.find(b => b.branch_id === 1);
  expect(d.totals.total).toBe(branch.total);
  for (const k of sum.departments) expect(d.totals.departments[k]).toBe(branch.departments[k].total);
  expect((await api(page, 'GET', `/reports/sales-by-department/daily?month=${month}`)).totals.total).toBe(sum.totals.total);
  const feb = await api(page, 'GET', '/reports/sales-by-department/daily?month=2024-02&branch_id=1');
  expect(feb.days.length).toBe(29);
  expect(feb.totals.total).toBe(0);
  await expect(api(page, 'GET', '/reports/sales-by-department/daily?month=2026-13')).rejects.toThrow('Choose a month');
  await expect(api(page, 'GET', '/reports/sales-by-department/daily?branch_id=99999')).rejects.toThrow('Branch not found');

  // On screen: click the branch, change month, export, go back.
  await page.evaluate(() => App.showSalesByDepartmentReport());
  await page.locator('.sbd-branch-row', { hasText: branch.branch_name }).first().click();
  const table = page.locator('#sbd-daily-table');
  await expect(table.locator('thead th')).toHaveText(['Date', 'Retail', 'Rental', 'Repairs', 'Special Projects', 'Total Sales']);
  await expect(table.locator('tbody tr')).toHaveCount(d.days.length + 1);
  await expect(page.locator('#sbd-month')).toHaveValue(month);
  await expect(page.locator('#sbd-branch')).toHaveValue('1');
  const fmt = n => page.evaluate(v => App.fmt(v), n);
  await expect(table.locator('tbody tr').last()).toContainText('Monthly Total');
  await expect(table.locator('tbody tr').last().locator('td').last()).toHaveText(await fmt(d.totals.total));
  await page.screenshot({ path: test.info().outputPath('daily.png') });
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()]);
  expect(dl.suggestedFilename()).toContain('daily-sales');
  await page.locator('#sbd-month').fill('2024-02');
  await expect(table.locator('tbody tr')).toHaveCount(30);
  await expect(table.locator('tbody tr').first()).toContainText('Feb 1');
  await page.getByRole('button', { name: /All Branches Summary/ }).click();
  await expect(page.locator('#sbd-start')).toBeVisible();
  await expect(page.locator('.sbd-branch-row').last()).toContainText('All Branches');
});
