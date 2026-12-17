import { test, expect } from './fixtures.js';

// A blocked credit customer still buys COD — at the POS, from a quote, a rental.
// Only Charge to Account is refused (with the block notice), until the account
// is cleared or accounting (customers_credit_block) releases that quote.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);
const product = page => page.evaluate(() => App.api('GET', '/products').then(ps => ps.find(p => !p.is_rental && !p.has_variations && p.stock_qty > 5 && p.price > 0)));

test('the quote of a blocked credit customer converts, but is charged to account only once released', async ({ page }) => {
  const s = String(Date.now());
  const cust = await api(page, 'POST', '/customers', { address: '1 Test Road', first_name: 'Blocked', last_name: `Quote${s}`, phone: `876${s.slice(-7)}`, customer_type: 'credit', credit_enabled: 1, credit_limit: 1000000, credit_terms_days: 30 });
  await api(page, 'PATCH', `/customers/${cust.id}/credit-block`, { blocked: true, reason: 'test hold' });
  const p = await product(page);

  // Quoting is fine.
  const q = await api(page, 'POST', '/quotations', { employee_id: 1, branch_id: 1, customer_id: cust.id, items: [{ product_id: p.id, quantity: 1 }] });
  const fetched = await api(page, 'GET', `/quotations/${q.id}`);
  expect(fetched.customer_credit_blocked).toBe(1);

  // Charging it to the account is refused.
  const sale = { items: [{ product_id: p.id, quantity: 1 }], customer_id: cust.id, quote_id: q.id, branch_id: 1, employee_id: 1, payment_method: 'credit' };
  expect(await attempt(page, 'POST', '/transactions', sale)).toContain('account is blocked');

  // The quote view says so and offers accounting the release.
  await page.evaluate(() => App.showSection('quotations'));
  await page.evaluate(id => App.viewQuote(id), q.id);
  await expect(page.locator('.modal')).toContainText('not charged to the account until');
  await page.getByRole('button', { name: 'Release for Charge to Account' }).click();
  expect(await attempt(page, 'POST', `/quotations/${q.id}/credit-release`, {})).toContain('reason is required');
  await page.fill('#qcr-reason', 'Payment arrangement agreed');
  await page.getByRole('button', { name: 'Release', exact: true }).click();
  await expect(page.locator('.modal')).toContainText('released for charge to account');

  // Released: it sells on account despite the block; the account stays blocked.
  const done = await api(page, 'POST', '/transactions', sale);
  expect(done.status).toBe('completed');
  expect((await api(page, 'GET', `/customers/${cust.id}`)).account_blocked).toBe(1);
  expect((await api(page, 'GET', `/quotations/${q.id}`)).status).toBe('converted');

  // Another quote still can't be charged, but converts and sells COD.
  const q2 = await api(page, 'POST', '/quotations', { employee_id: 1, branch_id: 1, customer_id: cust.id, items: [{ product_id: p.id, quantity: 1 }] });
  expect(await attempt(page, 'POST', `/quotations/${q2.id}/convert`, { employee_id: 1, branch_id: 1 })).toBe('accepted');
  expect(await attempt(page, 'POST', '/transactions', { ...sale, quote_id: q2.id })).toContain('account is blocked');
  const cod = await api(page, 'POST', '/transactions', { ...sale, quote_id: q2.id, payment_method: 'cash' });
  expect(cod.status).toBe('completed');
});

test('editing a released quote\'s total cancels the release', async ({ page }) => {
  const s = String(Date.now());
  const cust = await api(page, 'POST', '/customers', { address: '1 Test Road', first_name: 'Blocked', last_name: `Edit${s}`, phone: `875${s.slice(-7)}`, customer_type: 'credit', credit_enabled: 1, credit_limit: 1000000, credit_terms_days: 30 });
  await api(page, 'PATCH', `/customers/${cust.id}/credit-block`, { blocked: true, reason: 'test hold' });
  const p = await product(page);
  const q = await api(page, 'POST', '/quotations', { employee_id: 1, branch_id: 1, customer_id: cust.id, items: [{ product_id: p.id, quantity: 1 }] });
  await api(page, 'POST', `/quotations/${q.id}/credit-release`, { reason: 'ok for this one' });
  await api(page, 'PUT', `/quotations/${q.id}`, { employee_id: 1, branch_id: 1, customer_id: cust.id, items: [{ product_id: p.id, quantity: 3 }] });
  const after = await api(page, 'GET', `/quotations/${q.id}`);
  expect(after.credit_released_at).toBeNull();
  expect(await attempt(page, 'POST', '/transactions', { items: [{ product_id: p.id, quantity: 3 }], customer_id: cust.id, quote_id: q.id, branch_id: 1, employee_id: 1, payment_method: 'credit' })).toContain('account is blocked');
});

test('POS: a blocked customer pays COD; the notice comes only with Charge to Account', async ({ page }) => {
  const s = String(Date.now());
  const cust = await api(page, 'POST', '/customers', { address: '1 Test Road', first_name: 'Blocked', last_name: `Cod${s}`, phone: `874${s.slice(-7)}`, customer_type: 'credit', credit_enabled: 1, credit_limit: 1000000, credit_terms_days: 30 });
  await api(page, 'PATCH', `/customers/${cust.id}/credit-block`, { blocked: true, reason: 'test hold' });
  // Other specs add drawers; the till's Open Drawer prompt would cover the page.
  await page.evaluate(() => { App.showPOSDrawerModal = async () => {}; App.showSection('pos'); });
  await page.waitForFunction(() => App.allProducts?.length && App.posBranch);
  const p = await page.evaluate(() => App.allProducts.find(p => !p.is_rental && !p.has_variations && p.stock_qty > 5 && p.price > 0));
  await page.evaluate(() => { window.__alerts = []; const a = App.alert; App.alert = function (m, ...r) { window.__alerts.push(String(m)); return a.call(this, m, ...r); }; });
  const alerts = () => page.evaluate(() => window.__alerts.filter(m => /blocked/i.test(m)));

  // Picked in the lookup like anyone else.
  await page.evaluate(() => { App.selectCustomer(); });
  await page.fill('#cust-search-modal', `Cod${s}`);
  const row = page.locator('#cust-list .nav-item', { hasText: `Cod${s}` });
  await expect(row).not.toContainText('BLOCKED');
  await row.click();
  await page.waitForFunction(id => App.cartCustomer?.id === id, cust.id);
  await page.evaluate(id => App.addToCart(id, App._unitChoices(App.allProducts.find(x => x.id === id))[0]), p.id);
  expect(await alerts()).toEqual([]);

  // Charge to Account: the notice, and nothing is sold.
  await page.evaluate(() => { App._salespersonReminderDone = true; return App.processPayment('credit'); });
  expect((await alerts()).join()).toContain("can't be charged to the account");
  expect(await page.evaluate(() => App.cart.length)).toBe(1);
  const sale = { items: [{ product_id: p.id, quantity: 1 }], customer_id: cust.id, branch_id: 1, employee_id: 1 };
  expect(await attempt(page, 'POST', '/transactions', { ...sale, payment_method: 'credit' })).toContain('account is blocked');

  // Cash goes on to the tender window with no further notice, and the sale is accepted.
  await page.evaluate(() => { App.processPayment('cash'); });
  await expect(page.locator('.modal').last()).toContainText(/tender/i);
  expect(await alerts()).toHaveLength(1);
  expect((await api(page, 'POST', '/transactions', { ...sale, payment_method: 'cash' })).status).toBe('completed');
});

test('a blocked customer rents COD, but not on account', async ({ page }) => {
  const s = String(Date.now());
  const branch = (await api(page, 'GET', '/branches')).find(b => b.active !== 0 && !b.is_warehouse);
  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Blocked', last_name: `Renter${s}`, phone: `873${s.slice(-7)}`, customer_type: 'credit', is_rental_customer: '1', rental_preapproved: '1' }] });
  const cust = (await api(page, 'GET', `/customers?active=1&limit=5&search=Renter${s}`))[0];
  await api(page, 'PATCH', `/customers/${cust.id}/credit-block`, { blocked: true, reason: 'test hold' });
  const item = await api(page, 'POST', '/products', { sku: `BLK-${s}`, name: `Breaker ${s}`, is_rental: 1, rental_classification: 'tool', rental_rate: 100, branch_id: branch.id, stock_qty: 5 });
  const due = await page.evaluate(() => App._storeDay(new Date(Date.now() + 3 * 86400000)));
  const a = await api(page, 'POST', '/rentals/agreements', { customer_id: cust.id, branch_id: branch.id, due_date: due, items: [{ product_id: item.id, quantity: 1 }] });
  await page.evaluate(id => App.showFinalizeRentalModal(id), a.id);
  await page.selectOption('#rf-paymethod', 'credit');
  await expect(page.getByText("This rental can't be charged to the account")).toBeVisible();
  await expect(page.locator('#rf-paymethod')).toHaveValue('cash');
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${a.id}/checkout`, { payment_method: 'credit', customer_po_number: 'PO1' })).toContain('account is blocked');
  await page.click('#rf-complete-btn');
  await expect.poll(async () => (await api(page, 'GET', `/rentals/agreements/${a.id}`)).status).not.toBe('pending');
});
