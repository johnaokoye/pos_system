import { test, expect } from './fixtures.js';

test.describe('Dashboard', () => {
  // Home is the first screen after login; the dashboard is one click on.
  test.beforeEach(async ({ page }) => {
    await page.click('.nav-item[data-section="dashboard"]');
    await page.locator('.stat-card').first().waitFor();
  });

  test('shows four stat cards', async ({ page }) => {
    const cards = page.locator('.stat-card');
    await expect(cards).toHaveCount(4);
  });

  test('stat cards have expected labels', async ({ page }) => {
    // CSS applies text-transform:uppercase visually; raw text content is title-cased
    const labels = await page.locator('.stat-label').allTextContents();
    const normalized = labels.map(l => l.trim().toLowerCase());
    expect(normalized).toEqual(
      expect.arrayContaining(["today's sales", 'month to date', 'total customers', 'low stock items'])
    );
  });

  test('recent transactions table is present', async ({ page }) => {
    await expect(page.locator('text=Recent Transactions')).toBeVisible();
  });

  test('sales by location section renders', async ({ page }) => {
    await expect(page.locator('text=Sales by Location')).toBeVisible();
  });

  // The location cards are on the same store day and month as the headline
  // (they used the UTC day, so they didn't add up from 7pm Jamaica time on).
  test('sales by location add up to today\'s and month-to-date sales', async ({ page }) => {
    const d = await page.evaluate(() => App.api('GET', '/reports/dashboard'));
    const sum = k => Math.round(d.byLocation.reduce((s, l) => s + l[k], 0) * 100) / 100;
    expect(sum('today_sales')).toBeCloseTo(d.todayStats.sales, 2);
    expect(sum('today_transactions')).toBe(d.todayStats.transactions);
    expect(sum('month_sales')).toBeCloseTo(d.monthStats.sales, 2);
    expect(sum('month_transactions')).toBe(d.monthStats.transactions);
  });

  // A refund or credit note comes off Today's Sales, Month to Date, the
  // location and the 7-day chart on the day it's processed.
  test('refunds come off the sales figures', async ({ page }) => {
    const api = (m, u, d) => page.evaluate(([m, u, d]) => App.api(m, u, d), [m, u, d]);
    const before = await api('GET', '/reports/dashboard');
    const group = (await api('GET', '/security-groups')).find(g => g.name === 'Manager');
    const s = `${Date.now()}`, pin = s.slice(-6);
    await api('POST', '/employees', { first_name: 'Dash', last_name: 'Refund', username: `dsh${s}`, pin, password: 'pw-123456', must_change_password: 0, security_group_id: group.id, active: 1 });
    const p = (await api('GET', '/products')).find(p => !p.is_rental && !p.has_variations && p.stock_qty > 5 && p.price > 0);
    const tx = await api('POST', '/transactions', { items: [{ product_id: p.id, quantity: 1 }], branch_id: 1, employee_id: 1, payment_method: 'credit_card' });
    const full = await api('GET', `/transactions/${tx.id}`);
    const mid = await api('GET', '/reports/dashboard');
    expect(mid.todayStats.sales).toBeCloseTo(before.todayStats.sales + full.total, 2);
    const ret = await api('POST', `/transactions/${tx.id}/return`, { items: [{ transaction_item_id: full.items[0].id, quantity: 1 }], resolution: 'refund', refund_method: 'card', notes: 'Dashboard test', override_pin: pin });
    const after = await api('GET', '/reports/dashboard');
    expect(after.todayStats.sales).toBeCloseTo(mid.todayStats.sales - ret.total, 2);
    expect(after.todayStats.returns).toBeCloseTo((before.todayStats.returns || 0) + ret.total, 2);
    expect(after.todayStats.transactions).toBe(mid.todayStats.transactions);
    expect(after.monthStats.sales).toBeCloseTo(mid.monthStats.sales - ret.total, 2);
    const loc = d => d.byLocation.find(l => l.id === 1);
    expect(loc(after).today_sales).toBeCloseTo(loc(mid).today_sales - ret.total, 2);
    const today = await page.evaluate(() => App._storeDay(new Date()));
    const day = d => (d.last7Days.find(x => x.date === today) || { sales: 0 }).sales;
    expect(day(after)).toBeCloseTo(day(mid) - ret.total, 2);
    // Locations still add up to the headline.
    const sum = k => Math.round(after.byLocation.reduce((n, l) => n + l[k], 0) * 100) / 100;
    expect(sum('today_sales')).toBeCloseTo(after.todayStats.sales, 2);
    expect(sum('month_sales')).toBeCloseTo(after.monthStats.sales, 2);
    await page.click('.nav-item[data-section="home"]');
    await page.click('.nav-item[data-section="dashboard"]');
    await expect(page.locator('.stat-card').first()).toContainText('refunds');
  });
});
