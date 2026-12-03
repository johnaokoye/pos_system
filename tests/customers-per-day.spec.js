import { test, expect } from './fixtures.js';

// Marketing → Customers per Day (GET /reports/customers-per-day): a customer
// is a completed sale ticket (walk-ins included, voided not); named =
// different customers on account that day, first-time = first ever purchase.
// Averages over every day in the range and over days with sales.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);

test('customers per day counts tickets, named customers, walk-ins and first-time buyers', async ({ page }) => {
  const s = `${Date.now()}`;
  const today = await page.evaluate(() => App._storeDay(new Date()));
  const weekAgo = await page.evaluate(() => App._storeDay(new Date(Date.now() - 6 * 86400000)));
  const branchId = await page.evaluate(() => ((App.currentUser.branches || []).find(b => b.is_default) || App.currentUser.branches[0]).id);
  const product = await api(page, 'POST', '/products', { sku: `CPD-${s}`, name: `Per Day Item ${s}`, price: 100, cost: 50, branch_id: branchId, stock_qty: 50 });
  const customer = await api(page, 'POST', '/customers', { first_name: 'Per', last_name: `Day ${s}`, phone: `875${s.slice(-7)}`, address: '1 Test Road' });
  const report = () => api(page, 'GET', `/reports/customers-per-day?start=${weekAgo}&end=${today}&branch_id=${branchId}`);
  const sell = extra => api(page, 'POST', '/transactions', { items: [{ product_id: product.id, quantity: 1 }], branch_id: branchId, payment_method: 'cash', amount_tendered: 1000, ...extra });

  const before = await report();
  await sell({ customer_id: customer.id });
  await sell({ customer_id: customer.id });
  await sell({});
  const voided = await sell({});
  const pin = s.slice(-6);
  const group = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Administrator');
  await api(page, 'POST', '/employees', { first_name: 'Cpd', last_name: `Mgr${s}`, username: `cpd${s}`, pin, password: 'pw-123456', must_change_password: 0, security_group_id: group.id, active: 1 });
  await api(page, 'PATCH', `/transactions/${voided.id}/void`, { pin, reason: 'test' });
  const after = await report();

  const day = r => r.days.find(d => d.day === today);
  expect(after.days).toHaveLength(7);
  expect(day(after).tickets - day(before).tickets).toBe(3);
  expect(day(after).named_customers - day(before).named_customers).toBe(1);
  expect(day(after).walk_ins - day(before).walk_ins).toBe(1);
  expect(day(after).new_customers - day(before).new_customers).toBe(1);
  expect(after.summary.tickets - before.summary.tickets).toBe(3);
  expect(after.summary.avg_per_day).toBeCloseTo(after.summary.tickets / 7, 1);
  expect(after.summary.avg_per_trading_day).toBeCloseTo(after.summary.tickets / after.summary.trading_days, 1);
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
  expect(after.weekdays[dow].tickets).toBe(day(after).tickets);

  // The screen: Reports → Marketing → Customers per Day.
  await page.evaluate(() => App.showSection('reports-marketing'));
  await page.locator('.card', { hasText: 'Customers per Day' }).getByRole('button', { name: 'View Report' }).click();
  await page.selectOption('#cpd-range', 'custom');
  await page.fill('#cpd-start', weekAgo);
  await page.fill('#cpd-end', today);
  await page.selectOption('#cpd-branch', String(branchId));
  await page.getByRole('button', { name: 'Generate' }).click();
  await expect(page.locator('#rpt-modal-content')).toContainText('Avg Customers / Day');
  await expect(page.locator('#rpt-modal-content')).toContainText('By Day of the Week');
  await expect(page.locator('#rpt-modal-content table').nth(1).locator('tbody tr')).toHaveCount(7);
});
