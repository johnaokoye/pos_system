import { test, expect } from './fixtures.js';
import { request } from '@playwright/test';

// Rental yard (owner's rule, 2026-12-04; branches.is_rental_yard): heavy
// equipment lives at the yard, which issues, receives, dispatches and services
// it but never sells. A rental of its equipment is credited to the booker's
// default location (rental_agreements.sales_branch_id) and paid at a till
// there; yard staff don't book rentals.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);

async function loginAs(page, username) {
  const ctx = await request.newContext({ baseURL: new URL(page.url()).origin });
  const r = await ctx.post('/api/employees/login', { data: { username, password: 'pw-123456' } });
  if (!r.ok()) throw new Error(`login ${username}: ${(await r.json()).error}`);
  return ctx;
}
const call = async (ctx, method, url, data) => {
  const r = await ctx.fetch(`/api${url}`, { method, data });
  const body = await r.json();
  return r.ok() ? body : { error: body.error, status: r.status() };
};

test('rental yard: equipment there, sale and payment at the salesperson\'s location', async ({ page }) => {
  const s = `${Date.now()}`;
  const store = (await api(page, 'GET', '/branches')).find(b => b.active !== 0 && !b.is_warehouse && !b.is_rental_yard);
  const yard = await api(page, 'POST', '/branches', { name: `Industrial Yard ${s}` });
  const yardFull = await api(page, 'GET', `/branches/${yard.id}`);
  await api(page, 'PUT', `/branches/${yard.id}`, { ...yardFull, is_rental_yard: 1 });
  expect(await attempt(page, 'PUT', `/branches/${yard.id}`, { ...yardFull, is_warehouse: 1, is_rental_yard: 1 })).toMatch(/not both/);

  const admins = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Administrator');
  const person = (tag, branchId) => api(page, 'POST', '/employees', { first_name: 'Yard', last_name: `${tag} ${s}`, username: `${tag}${s}`, pin: `${s.slice(-5)}${tag === 'ys' ? 1 : 2}`, password: 'pw-123456', must_change_password: 0, security_group_id: admins.id, active: 1, default_branch_id: branchId });
  const seller = await person('ys', store.id);
  const yardHand = await person('yh', yard.id);
  const sellerCtx = await loginAs(page, seller.username);
  const yardCtx = await loginAs(page, yardHand.username);

  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Yard', last_name: `Renter ${s}`, phone: `876${s.slice(-7)}`, customer_type: 'cash', is_rental_customer: '1', rental_preapproved: '1' }] });
  const customer = (await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(`Renter ${s}`)}`))[0];
  const excavator = await api(page, 'POST', '/products', { sku: `YRD-${s}`, name: `Excavator ${s}`, is_rental: 1, rental_classification: 'equipment', rental_rate: 5000, branch_id: yard.id, stock_qty: 2 });
  const due = await page.evaluate(() => App._storeDay(new Date(Date.now() + 2 * 86400000)));

  // Nothing is sold or held at the yard.
  const nails = await api(page, 'POST', '/products', { sku: `YRN-${s}`, name: `Nails ${s}`, price: 10, cost: 5, stock_qty: 0, track_stock: 0 });
  const line = [{ product_id: nails.id, quantity: 1, unit_price: 10 }];
  expect((await call(yardCtx, 'POST', '/transactions/hold', { branch_id: yard.id, employee_id: yardHand.id, items: line })).error).toMatch(/rental yard/);
  expect((await call(yardCtx, 'POST', '/transactions', { branch_id: yard.id, employee_id: yardHand.id, items: line, payment_method: 'cash', amount_tendered: 100 })).error).toMatch(/rental yard/);

  // Yard staff don't book rentals.
  const refused = await call(yardCtx, 'POST', '/rentals/agreements', { customer_id: customer.id, branch_id: yard.id, due_date: due, items: [{ product_id: excavator.id, quantity: 1 }] });
  expect(refused.error).toMatch(/booked by a salesperson at one of the stores/);

  // A store salesperson rents the yard's excavator: equipment at the yard, sale at the store.
  const a = await call(sellerCtx, 'POST', '/rentals/agreements', { customer_id: customer.id, branch_id: yard.id, due_date: due, items: [{ product_id: excavator.id, quantity: 1 }] });
  expect(a.error).toBeUndefined();
  const full = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  expect(full).toMatchObject({ branch_id: yard.id, sales_branch_id: store.id, billing_branch_id: store.id, sales_branch_name: store.name, branch_is_rental_yard: 1 });
  // The store sees the rental it sold; the yard sees the equipment out.
  expect((await api(page, 'GET', `/rentals/agreements?view=pending&branch_id=${store.id}`)).some(r => r.id === a.id)).toBe(true);
  expect((await api(page, 'GET', `/rentals/agreements?view=pending&branch_id=${yard.id}`)).some(r => r.id === a.id)).toBe(true);

  // Paid at a till at the store, not anywhere else.
  const yardTill = await api(page, 'POST', '/drawers', { name: `Yard till ${s}`, branch_id: yard.id });
  const yardSession = await api(page, 'POST', '/drawers/sessions', { drawer_id: yardTill.id, branch_id: yard.id, employee_id: yardHand.id, opening_float: 0 });
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${a.id}/checkout`, { payment_method: 'cash', amount_tendered: 10000000, drawer_session_id: yardSession.id }))
    .toMatch(new RegExp(`billed at ${store.name}`));
  const storeTill = await api(page, 'POST', '/drawers', { name: `Store till ${s}`, branch_id: store.id });
  const storeSession = await api(page, "POST", "/drawers/sessions", { drawer_id: storeTill.id, branch_id: store.id, employee_id: seller.id, opening_float: 0 });
  expect(storeSession.id).not.toBe(yardSession.id);
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/checkout`, { payment_method: 'cash', amount_tendered: 10000000, drawer_session_id: storeSession.id });
  const paid = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  const checkout = await api(page, 'GET', `/transactions/${paid.checkout_transaction_id}`);
  expect(checkout.branch_id).toBe(store.id);
  expect(paid.status).toBe('awaiting_issue');

  // A rental of the store's own equipment is the store's, as before.
  const shovel = await api(page, 'POST', '/products', { sku: `YRS-${s}`, name: `Shovel ${s}`, is_rental: 1, rental_classification: 'tool', rental_rate: 50, branch_id: store.id, stock_qty: 2 });
  const b = await call(sellerCtx, 'POST', '/rentals/agreements', { customer_id: customer.id, branch_id: store.id, due_date: due, items: [{ product_id: shovel.id, quantity: 1 }] });
  expect(await api(page, 'GET', `/rentals/agreements/${b.id}`)).toMatchObject({ branch_id: store.id, sales_branch_id: store.id });

  await call(yardCtx, 'PATCH', `/drawers/sessions/${yardSession.id}/close`, {});
  await call(sellerCtx, 'PATCH', `/drawers/sessions/${storeSession.id}/close`, {});
  await sellerCtx.dispose(); await yardCtx.dispose();
});

// Owner's request, 2026-12-22: New Rental searches every location, the sale
// stays with the booker's branch, and the equipment is issued where it is.
test('new rental finds an item at another location; only staff there issue it', async ({ page, browser }) => {
  const s = `${Date.now()}`;
  const stores = (await api(page, 'GET', '/branches')).filter(b => b.active !== 0 && !b.is_warehouse && !b.is_rental_yard);
  const [store, other] = stores;
  const yard = await api(page, 'POST', '/branches', { name: `Hire Yard ${s}` });
  await api(page, 'PUT', `/branches/${yard.id}`, { ...(await api(page, 'GET', `/branches/${yard.id}`)), is_rental_yard: 1 });
  // One location only: no multi_branch_access.
  const group = await api(page, 'POST', '/security-groups', { name: `Rental desk ${s}`, permissions: { rentals: true, rentals_checkout: true, rentals_issue: true, rentals_view_agreements: true } });
  const person = (tag, n, branchId, extra = {}) => api(page, 'POST', '/employees', { first_name: 'Desk', last_name: `${tag} ${s}`, username: `${tag}${s}`, pin: `${s.slice(-5)}${n}`, password: 'pw-123456', must_change_password: 0, security_group_id: group.id, active: 1, default_branch_id: branchId, ...extra });
  const seller = await person('ds', 5, store.id);
  const yardHand = await person('dy', 6, yard.id, { is_security: 1 });
  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Hire', last_name: `Renter ${s}`, phone: `876${s.slice(-7)}`, customer_type: 'cash', is_rental_customer: '1', rental_preapproved: '1' }] });
  const customer = (await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(`Renter ${s}`)}`))[0];
  const item = (name, branch_id) => api(page, 'POST', '/products', { sku: `${name.slice(0, 3)}-${branch_id}-${s}`, name: `${name} ${s}`, is_rental: 1, rental_classification: 'tool', rental_rate: 100, branch_id, stock_qty: 2 });
  const comp = await item('Compressor Big', yard.id);
  await item('Compressor Small', store.id);
  const third = await item('Compressor Mid', other.id);

  const ctx = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const p = await ctx.newPage();
  await ctx.request.post('/api/employees/login', { data: { username: seller.username, password: 'pw-123456' } });
  await p.goto('/');
  await p.waitForFunction(() => window.App ? !!App.currentUser : typeof App !== 'undefined' && !!App.currentUser);
  await p.evaluate(() => App.showSection('rentals'));
  await p.evaluate(() => App.showRentalCheckoutModal());
  await p.locator('#rl-prod-btn-0').click();
  await p.fill('#rl-picker-search', `compressor ${s}`);
  const rows = p.locator('#rl-picker-list .nav-item');
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText(store.name); // own location first
  await expect(p.locator('#rl-picker-list')).toContainText(other.name);
  await rows.filter({ hasText: yard.name }).click();
  await expect(p.locator('#rl-prod-btn-0')).toContainText(`${yard.name} (2 available)`);
  await expect(p.locator('#rc-yard-note')).toContainText(`credited to ${store.name}`);
  // A second item has to come from the same place.
  await p.evaluate(() => App.addRentalCheckoutLine());
  await p.locator('#rl-prod-btn-1').click();
  await p.fill('#rl-picker-search', `compressor ${s}`);
  await expect(p.locator('#rl-picker-list .nav-item[aria-disabled="true"]')).toHaveCount(2);
  await p.evaluate(() => App._closeRentalItemPicker());
  await p.evaluate(id => { document.getElementById('rc-customer').value = id; }, customer.id);
  const [saved] = await Promise.all([
    p.waitForResponse(r => r.url().endsWith('/api/rentals/agreements') && r.request().method() === 'POST'),
    p.evaluate(() => App.holdRentalCheckout()),
  ]);
  const a = await saved.json();
  expect(a.error).toBeUndefined();
  expect(a).toMatchObject({ branch_id: yard.id, sales_branch_id: store.id });

  // Another store's item is the booker's sale too, whatever the request says.
  const b = await p.evaluate(d => App.api('POST', '/rentals/agreements', d), { customer_id: customer.id, branch_id: other.id, sales_branch_id: other.id, due_date: a.due_date, items: [{ product_id: third.id, quantity: 1 }] });
  expect(b).toMatchObject({ branch_id: other.id, sales_branch_id: store.id });

  // Paid; the store can't issue it, the yard can (as far as the photo step).
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/checkout`, { payment_method: 'cash', amount_tendered: 1000000 });
  const body = { security_employee_id: yardHand.id, customer_signature: 'x', security_signature: 'x' };
  expect(await attempt(p, 'PATCH', `/rentals/agreements/${a.id}/issue`, body)).toMatch(new RegExp(`at ${yard.name} — it has to be issued by staff there`));
  await p.evaluate(id => App.showIssueRentalModal(id), a.id);
  await expect(p.locator('#ri-issued-at')).toHaveCount(0);
  const yardCtx = await loginAs(page, yardHand.username);
  expect((await call(yardCtx, 'PATCH', `/rentals/agreements/${a.id}/issue`, body)).error).toMatch(/at least one photo/);
  await yardCtx.dispose(); await ctx.close();
});

// The same for rental quotes: the quote and its sale stay with the salesperson's
// branch, the equipment is held and issued where it is.
test('a rental quote takes an item from another location, through edit and convert', async ({ page }) => {
  const s = `${Date.now()}`;
  const store = (await page.evaluate(() => App._homeBranch())) || (await api(page, 'GET', '/branches')).find(b => b.active !== 0 && !b.is_warehouse && !b.is_rental_yard);
  const yard = await api(page, 'POST', '/branches', { name: `Quote Yard ${s}` });
  await api(page, 'PUT', `/branches/${yard.id}`, { ...(await api(page, 'GET', `/branches/${yard.id}`)), is_rental_yard: 1 });
  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Quote', last_name: `Renter ${s}`, phone: `876${s.slice(-7)}`, customer_type: 'cash', is_rental_customer: '1', rental_preapproved: '1' }] });
  const customer = (await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(`Renter ${s}`)}`))[0];
  const item = (name, branch_id) => api(page, 'POST', '/products', { sku: `${name}-${s}`, name: `Lift ${name} ${s}`, is_rental: 1, rental_classification: 'tool', rental_rate: 100, branch_id, stock_qty: 2 });
  const far = await item('Far', yard.id);
  const near = await item('Near', store.id);
  const due = await page.evaluate(() => App._storeDay(new Date(Date.now() + 2 * 86400000)));

  await page.evaluate(() => App.showSection('quotations'));
  await page.evaluate(() => App.showQuoteForm(null, 'rental'));
  if (await page.locator('#qt-branch').isEnabled()) await page.selectOption('#qt-branch', String(store.id));
  await page.fill('#rql-prod-search-0', `lift ${s}`);
  const rows = page.locator('#rql-prod-dd-0 .nav-item');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText(store.name);
  await rows.filter({ hasText: yard.name }).click();
  await expect(page.locator('#rql-prod-search-0')).toHaveValue(`Lift Far ${s} — ${yard.name} (2 available)`);
  await expect(page.locator('#qt-rental-stock-note')).toContainText(`credited to ${store.name}`);
  await page.evaluate(() => App.addRentalQuoteLine());
  await page.fill('#rql-prod-search-1', `lift near ${s}`);
  await expect(page.locator('#rql-prod-dd-1 .nav-item')).toHaveAttribute('aria-disabled', 'true');
  await page.evaluate(id => { document.getElementById('qt-cust').value = id; }, customer.id);
  await page.fill('#qt-duedate', due);
  const [saved] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/quotations') && r.request().method() === 'POST'),
    page.evaluate(() => App.saveQuote()),
  ]);
  const q = await saved.json();
  expect(q.error).toBeUndefined();
  let full = await api(page, 'GET', `/quotations/${q.id}`);
  expect(full.branch_id).toBe(store.id);
  expect(full.items[0]).toMatchObject({ rental_branch_id: yard.id, rental_branch_name: yard.name });

  // Mixed locations are refused by the server too.
  expect(await attempt(page, 'POST', '/quotations', { quote_type: 'rental', customer_id: customer.id, branch_id: store.id, due_date: due, items: [{ product_id: far.id, quantity: 1, rental_branch_id: yard.id }, { product_id: near.id, quantity: 1 }] })).toMatch(/all come from one location/);

  // Editing keeps the location; the view and the printed quote name it.
  await page.evaluate(id => App.showQuoteForm(id), q.id);
  await expect(page.locator('#rql-prod-search-0')).toHaveValue(`Lift Far ${s} — ${yard.name} (2 available)`);
  await page.fill('#rql-qty-0', '2');
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith(`/api/quotations/${q.id}`) && r.request().method() === 'PUT'),
    page.evaluate(() => App.saveQuote()),
  ]);
  full = await api(page, 'GET', `/quotations/${q.id}`);
  expect(full.items[0]).toMatchObject({ quantity: 2, rental_branch_id: yard.id });
  await page.evaluate(id => App.viewQuote(id), q.id);
  await expect(page.locator('.modal-body')).toContainText(`Equipment At: ${yard.name}`);
  expect(await (await page.request.get(`/api/email/quote-preview/${q.id}`)).text()).toContain(yard.name);

  const a = await api(page, 'POST', `/quotations/${q.id}/convert`, {});
  expect(a).toMatchObject({ branch_id: yard.id, sales_branch_id: store.id, status: 'pending' });
});
