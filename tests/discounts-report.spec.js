import { test, expect } from './fixtures.js';

// Sales → Discounts as a % of Sales (GET /reports/discounts): gross sales
// before discounts and tax vs line + ticket discounts, split by kind
// (cashier line / cashier ticket / discount card …), by category, with the
// largest discounts listed.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);

test('discounts report: gross, line and ticket discounts, kinds and category', async ({ page }) => {
  const s = `${Date.now()}`;
  const today = await page.evaluate(() => App._storeDay(new Date()));
  const branchId = await page.evaluate(() => ((App.currentUser.branches || []).find(b => b.is_default) || App.currentUser.branches[0]).id);
  const category = await api(page, 'POST', '/categories', { name: `Disc Rpt ${s}` });
  const product = await api(page, 'POST', '/products', { sku: `DSR-${s}`, name: `Discount Report Item ${s}`, price: 100, cost: 50, branch_id: branchId, stock_qty: 50, category_id: category.id });
  const report = () => api(page, 'GET', `/reports/discounts?start=${today}&end=${today}&branch_id=${branchId}`);
  const sell = (item, extra) => api(page, 'POST', '/transactions', { items: [{ product_id: product.id, quantity: 1, ...item }], branch_id: branchId, payment_method: 'cash', amount_tendered: 1000, ...extra });
  const kind = (r, t) => r.by_type.find(x => x.type === t)?.amount || 0;

  const before = await report();
  await sell({}, {});                                                  // full price
  await sell({ discount_percent: 10 }, {});                            // line discount 10
  const manual = await sell({}, { discount_amount: 5 });               // cashier ticket discount 5
  await sell({}, { discount_amount: 8, promotion_name: `Gold ${s} Discount Card` }); // discount card 8
  const after = await report();

  const d = k => Math.round((after.summary[k] - before.summary[k]) * 100) / 100;
  expect(d('tickets')).toBe(4);
  expect(d('discounted')).toBe(3);
  expect(d('gross')).toBe(400);
  expect(d('line_disc')).toBe(10);
  expect(d('ticket_disc')).toBe(13);
  expect(d('discount')).toBe(23);
  expect(after.summary.discount_pct).toBeCloseTo(after.summary.discount / after.summary.gross * 100, 1);
  expect(kind(after, 'line') - kind(before, 'line')).toBeCloseTo(10, 2);
  expect(kind(after, 'manual') - kind(before, 'manual')).toBeCloseTo(5, 2);
  expect(kind(after, 'card') - kind(before, 'card')).toBeCloseTo(8, 2);

  const cat = after.by_category.find(c => c.category_id === category.id);
  expect(cat).toMatchObject({ gross: 400, line_disc: 10, ticket_disc: 13, discount: 23, net: 377, discount_pct: 5.75 });
  const big = after.largest.find(t => t.id === manual.id);
  if (big) expect(big).toMatchObject({ discount: 5, gross: 100, discount_pct: 5, ticket_type: 'manual' });
  expect(after.periods.find(p => p.period === today)).toBeTruthy();

  // The screen: Reports → Sales → Discounts as a % of Sales.
  await page.evaluate(() => App.showSection('reports-sales'));
  await page.locator('.card', { hasText: 'Discounts as a % of Sales' }).getByRole('button', { name: 'View Report' }).click();
  await page.selectOption('#dsr-range', 'custom');
  await page.fill('#dsr-start', today);
  await page.fill('#dsr-end', today);
  await page.selectOption('#dsr-branch', String(branchId));
  await page.getByRole('button', { name: 'Generate' }).click();
  const content = page.locator('#rpt-modal-content');
  await expect(content).toContainText('Discounts as % of Sales');
  await expect(content).toContainText('By Kind of Discount');
  await expect(content).toContainText('Discount cards / customer category');
  await expect(content).toContainText(`Disc Rpt ${s}`);
});
