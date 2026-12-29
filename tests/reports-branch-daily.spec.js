import { test, expect } from './fixtures.js';
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

// Sales by Branch & Department: summary → daily sales → the transactions, one
// set of filters, GCT in or out, averages and the Excel export.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const BASE = '/reports/sales-by-department';

// Local file headers → { name: text }.
function unzip(buf) {
  const out = {};
  for (let i = 0; buf.readUInt32LE(i) === 0x04034b50;) {
    const size = buf.readUInt32LE(i + 18), n = buf.readUInt16LE(i + 26), x = buf.readUInt16LE(i + 28), at = i + 30 + n + x;
    out[buf.toString('utf8', i + 30, i + 30 + n)] = inflateRawSync(buf.subarray(at, at + size)).toString('utf8');
    i = at + size;
  }
  return out;
}

// Makes a sale and returns it as saved (the server prices it from the catalogue).
async function sale(page) {
  const p = (await api(page, 'GET', '/products?branch_id=1')).find(x => Number(x.stock_qty) > 5 && Number(x.price) > 0);
  const me = await page.evaluate(() => App.currentUser.id);
  const price = Number(p.price), tax = 0;
  const made = await api(page, 'POST', '/transactions', {
    employee_id: me, branch_id: 1, payment_method: 'card', payment_ref: '1234',
    items: [{ product_id: p.id, product_name: p.name, sku: p.sku, quantity: 1, unit_price: price, tax_amount: tax, total: price }],
    subtotal: price, tax_amount: tax, discount_amount: 0, total: price + tax, amount_tendered: price * 2,
  });
  const t = await api(page, 'GET', `/transactions/${made.id}`);
  expect(t.tax_amount).toBeGreaterThan(0);
  return t;
}
const monthOf = async page => {
  const today = await page.evaluate(() => App._storeDay(new Date()));
  const [y, m] = today.split('-').map(Number);
  return { today, start: `${today.slice(0, 7)}-01`, end: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) };
};

test('summary, days and transactions agree, and nothing is left out', async ({ page }) => {
  const { today, start, end } = await monthOf(page);
  const idle = await api(page, 'POST', '/branches', { branch_code: `IDLE${Date.now()}`, name: 'Idle Branch' });
  const q = `start=${start}&end=${end}`;
  const before = await api(page, 'GET', `${BASE}?${q}&branch_id=1`);
  const t = await sale(page);
  const d = await api(page, 'GET', `${BASE}?${q}&branch_id=1`);
  const at = r => r.days.find(x => x.date === today);
  expect(at(d).departments.retail.total - at(before).departments.retail.total).toBeCloseTo(t.total, 2);
  expect(at(d).departments.retail.net - at(before).departments.retail.net).toBeCloseTo(t.total - t.tax_amount, 2);
  expect(at(d).departments.retail.tax - at(before).departments.retail.tax).toBeCloseTo(t.tax_amount, 2);
  expect(d.days.length).toBe(Number(end.slice(8)));
  expect(d.day_count).toBe(Number(today.slice(8)));

  // Every branch, department and date is there with or without sales, and adds up.
  const all = await api(page, 'GET', `${BASE}?${q}`);
  const none = all.branches.find(b => b.branch_id === idle.id);
  expect(none).toMatchObject({ total: 0, transaction_count: 0, days_with_sales: 0 });
  expect(Object.keys(none.departments)).toEqual(['retail', 'rental', 'work_order', 'special_project']);
  for (const k of ['total', 'tax', 'net', 'transaction_count']) {
    expect(all.branches.reduce((a, b) => a + b[k], 0)).toBeCloseTo(all.totals[k], 1);
    expect(all.days.reduce((a, b) => a + b[k], 0)).toBeCloseTo(all.totals[k], 1);
    expect(Object.values(all.totals.departments).reduce((a, x) => a + x[k], 0)).toBeCloseTo(all.totals[k], 1);
  }
  const list = await api(page, 'GET', `${BASE}/transactions?start=${today}&end=${today}&branch_id=1&department=retail`);
  expect(list.transactions.length).toBe(at(d).departments.retail.transaction_count);
  for (const k of ['total', 'tax', 'net']) expect(list.transactions.reduce((a, r) => a + r[k], 0)).toBeCloseTo(at(d).departments[`retail`][k], 1);
  expect(list.transactions.every(r => r.department === 'retail' && r.branch_name && r.customer_name && r.sales_rep)).toBeTruthy();

  const feb = await api(page, 'GET', `${BASE}?start=2024-02-01&end=2024-02-29&branch_id=1`);
  expect([feb.days.length, feb.totals.total, feb.branches.length]).toEqual([29, 0, 1]);
  for (const [bad, msg] of [['start=2026-02-30&end=2026-03-01', 'Choose a start and end date'], ['start=2026-03-02&end=2026-03-01', 'before the start'], ['start=2020-01-01&end=2026-01-01', 'two years'], ['branch_id=99999', 'Branch not found'], ['department=x', 'Unknown department']]) {
    await expect(api(page, 'GET', `${BASE}?${bad}`)).rejects.toThrow(msg);
  }
  await api(page, 'DELETE', `/branches/${idle.id}`).catch(() => {});
});

test('drill down on screen, switch GCT, open a sale and come back, export', async ({ page }) => {
  const { today, start, end } = await monthOf(page);
  const made = await sale(page);
  const d = await api(page, 'GET', `${BASE}?start=${start}&end=${end}&branch_id=1`);
  const branch = d.branches[0], fmt = n => page.evaluate(v => App.fmt(v), n);
  await page.evaluate(() => App.showSalesByDepartmentReport());
  await expect(page.locator('#sbd-average tbody tr').last()).toContainText('All Branches');
  const row = page.locator('#sbd-by-branch tbody tr', { hasText: branch.branch_name }).first();
  await expect(row.locator('td').last()).toHaveText(await fmt(branch.total));
  // The buttons stay inside the window on a short screen.
  const [win, close] = [await page.locator('.modal').boundingBox(), await page.locator('.modal-footer .btn').last().boundingBox()];
  expect(close.y + close.height).toBeLessThanOrEqual(win.y + win.height);
  await page.screenshot({ path: test.info().outputPath('summary.png') });
  await page.locator('#sbd-basis').selectOption('net');
  await expect(row.locator('td').last()).toHaveText(await fmt(branch.net));
  const avg = page.locator('#sbd-average tbody tr', { hasText: branch.branch_name }).first();
  await expect(avg.locator('td').nth(5)).toHaveText(await fmt(branch.net / d.day_count));
  await page.locator('#sbd-basis').selectOption('total');

  // Branch → days.
  await row.getByRole('link', { name: branch.branch_name }).click();
  const days = page.locator('#sbd-daily-table');
  await expect(days.locator('thead th')).toHaveText(['Date', 'Retail', 'Rental', 'Repairs', 'Special Projects', 'Total Sales']);
  await expect(days.locator('tbody tr')).toHaveCount(d.days.length + 1);
  await expect(days.locator('tbody tr').last()).toContainText('Monthly Total');
  await expect(page.locator('#sbd-branch')).toHaveValue('1');

  // A day's department figure → its transactions.
  const label = new Date(`${today}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  await days.locator('tbody tr').filter({ has: page.getByRole('link', { name: label, exact: true }) }).locator('td').nth(1).getByRole('link').click();
  const list = page.locator('#sbd-transactions');
  await expect(list.locator('thead th')).toHaveText(['Date', 'Transaction #', 'Customer', 'Sales Rep', 'Branch', 'Department', 'Excl. GCT', 'GCT', 'Incl. GCT']);
  await expect(page.locator('#sbd-dept')).toHaveValue('retail');
  await expect(page.locator('#sbd-start')).toHaveValue(today);
  const mine = list.locator('tbody tr', { hasText: made.transaction_number });
  await expect(mine.locator('td').nth(6)).toHaveText(await fmt(made.total - made.tax_amount));
  await expect(mine.locator('td').nth(8)).toHaveText(await fmt(made.total));
  const overflow = await page.locator('.modal-body').evaluate(e => e.scrollWidth - e.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await page.screenshot({ path: test.info().outputPath('transactions.png') });
  await mine.getByRole('link').click();
  await expect(page.locator('.modal-title')).toContainText(made.transaction_number);
  await page.getByRole('button', { name: 'Back to Report' }).click();
  await expect(list.locator('tbody tr', { hasText: made.transaction_number })).toBeVisible();

  const download = async name => { const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name }).click()]); return { name: dl.suggestedFilename(), body: readFileSync(await dl.path()) }; };
  const csv = await download('Export CSV');
  expect(csv.name).toBe(`sales-by-branch-transactions-${today}-to-${today}.csv`);
  expect(csv.body.toString()).toContain(made.transaction_number);

  // Back to the days, then to the summary; Excel holds every sheet.
  await page.getByRole('button', { name: '← Back', exact: true }).click();
  await expect(days).toBeVisible();
  await expect(page.locator('#sbd-month')).toHaveValue(today.slice(0, 7));
  await page.getByRole('button', { name: '← Back', exact: true }).click();
  await expect(page.locator('#sbd-branch')).toHaveValue('');
  await expect(page.locator('#sbd-back')).toBeHidden();
  const xlsx = await download('Export Excel');
  expect(xlsx.name).toBe(`sales-by-branch-${start}-to-${end}.xlsx`);
  const files = unzip(xlsx.body);
  expect([...files['xl/workbook.xml'].matchAll(/<sheet name="([^"]+)"/g)].map(m => m[1])).toEqual(['Summary', 'Daily average', 'Branch by department', 'Daily sales', 'Transactions', 'About']);
  expect(files['xl/worksheets/sheet5.xml']).toContain(made.transaction_number);
});
