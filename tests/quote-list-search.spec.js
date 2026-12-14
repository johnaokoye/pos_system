import { test, expect } from './fixtures.js';

// The Quotations screen searches every quote on the server. It used to load
// only the latest 100 and filter those in the browser, so an older quote
// never showed in the list (only Quote Recall, which searches the server,
// found it).
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);

test('an older quote is found by quote # and customer beyond the latest 100', async ({ page }) => {
  test.setTimeout(120000);
  const stamp = Date.now();
  const product = await page.evaluate(() => App.api('GET', '/products').then(ps => ps.find(p => !p.is_rental && !p.has_variations && p.price > 0)));
  const cust = await api(page, 'POST', '/customers', { first_name: 'Oldquote', last_name: `Cust${stamp}`, phone: `876${String(stamp).slice(-7)}`, address: '1 Test Rd' });
  const old = await api(page, 'POST', '/quotations', { employee_id: 1, branch_id: 1, customer_id: cust.id, items: [{ product_id: product.id, quantity: 1 }] });
  // 101 newer quotes push it out of the latest 100.
  await page.evaluate(async ([pid]) => {
    for (let i = 0; i < 101; i++) await App.api('POST', '/quotations', { employee_id: 1, branch_id: 1, items: [{ product_id: pid, quantity: 1 }] });
  }, [product.id]);

  await page.evaluate(() => { App._qtFilters = {}; App.quoteTab = 'all'; App.showSection('quotations'); });
  await expect(page.locator('#quotes-tbody tr').first()).not.toContainText('Loading');
  // The unfiltered list goes back to the latest 500, so it's there too.
  const total = (await api(page, 'GET', '/quotations?types=retail,rental&limit=1000')).length;
  if (total < 500) await expect(page.locator('#quotes-tbody')).toContainText(old.quote_number);
  await page.fill('#qt-list-number', old.quote_number);
  await expect(page.locator('#quotes-tbody tr')).toHaveCount(1);
  await expect(page.locator('#quotes-tbody')).toContainText(old.quote_number);

  await page.fill('#qt-list-number', '');
  await page.fill('#qt-list-customer', `Cust${stamp}`);
  await expect(page.locator('#quotes-tbody tr')).toHaveCount(1);
  await expect(page.locator('#quotes-tbody')).toContainText(old.quote_number);
  await page.fill('#qt-list-customer', cust.phone);
  await expect(page.locator('#quotes-tbody')).toContainText(old.quote_number);

  // Filters are kept when coming back to the screen.
  await page.evaluate(() => App.showSection('pos'));
  await page.evaluate(() => App.showSection('quotations'));
  await expect(page.locator('#qt-list-customer')).toHaveValue(cust.phone);
  await expect(page.locator('#quotes-tbody')).toContainText(old.quote_number);
  await page.evaluate(() => { App._qtFilters = {}; });
});
