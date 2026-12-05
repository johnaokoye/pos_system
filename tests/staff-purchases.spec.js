import { test, expect } from './fixtures.js';
import { request } from '@playwright/test';

// Staff purchases (lib/staffPurchases.js): an employee's staff account gets
// the staff discount, is cash or card only, can't be rung up by the employee, and
// stops at their limit for the period; returns free the limit up again.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);

test('staff purchases: 15% off, cash or card, not your own, within the limit', async ({ page }) => {
  const stamp = Date.now();
  const settings = await api(page, 'GET', '/settings');
  const pct = parseFloat(settings.staff_discount_pct);
  expect(pct).toBe(15);

  const p = await api(page, 'POST', '/products', { sku: `STAFF-${stamp}`, name: `Staff Drill ${stamp}`, price: 100, cost: 40, tax_rate: 0 });
  await api(page, 'PATCH', `/products/${p.id}/stock`, { adjustment: 20, branch_id: 1, reason: 'test' });
  const groups = await api(page, 'GET', '/security-groups');
  const cashier = groups.find(g => g.name === 'Cashier'), manager = groups.find(g => g.name === 'Manager');
  const pw = 'pw-123456';
  const staffEmp = await api(page, 'POST', '/employees', { first_name: 'Sam', last_name: `Staff${stamp}`, username: `sam${stamp}`, pin: `${stamp}`.slice(-6), password: pw, must_change_password: 0, security_group_id: cashier.id, default_branch_id: 1, active: 1 });
  const mgrEmp = await api(page, 'POST', '/employees', { first_name: 'Max', last_name: `Mgr${stamp}`, username: `max${stamp}`, pin: `${stamp + 1}`.slice(-6), password: pw, must_change_password: 0, security_group_id: manager.id, default_branch_id: 1, active: 1 });

  // Staff account created from the employee; the manager is a named person on the Manager tier.
  const acct = await api(page, 'POST', `/employees/${staffEmp.id}/staff-account`, {});
  expect(acct.customer.customer_number).toMatch(/^CUST-/);
  expect(acct.status.limit).toBe(45000);
  expect(await attempt(page, 'POST', `/employees/${staffEmp.id}/staff-account`, {})).toContain('already has staff account');
  await api(page, 'POST', `/employees/${mgrEmp.id}/staff-account`, {});
  const mgrAcct = await api(page, 'PUT', `/employees/${mgrEmp.id}/staff-purchase`, { tier: 'manager', limit: '' });
  expect(mgrAcct.status.limit).toBe(150000);
  // A personal limit replaces the tier's — 200 here so the test can reach it.
  const small = await api(page, 'PUT', `/employees/${staffEmp.id}/staff-purchase`, { tier: 'staff', limit: 200 });
  expect(small.status.limit).toBe(200);

  const custId = acct.customer.id;
  const cust = await api(page, 'GET', `/customers/${custId}`);
  expect(cust.staff_purchase.remaining).toBe(200);
  const sell = (qty, extra = {}) => api(page, 'POST', '/transactions', { customer_id: custId, items: [{ product_id: p.id, quantity: qty }], branch_id: 1, employee_id: 1, payment_method: 'cash', amount_tendered: 10000, ...extra });

  // The server works out the staff discount itself, whatever the till sent.
  const s1 = await sell(2, { discount_amount: 0 });
  expect(s1.discount_amount).toBe(30);
  expect(s1.total).toBe(170);
  expect(s1.promotion_name).toBe('Staff Discount');

  // Cash or card only (not on account / cheque); no line discounts; no layaway.
  expect(await attempt(page, 'POST', '/transactions', { customer_id: custId, items: [{ product_id: p.id, quantity: 1 }], branch_id: 1, employee_id: 1, payment_method: 'check' })).toContain('cash or card');
  expect(await attempt(page, 'POST', '/transactions', { customer_id: custId, items: [{ product_id: p.id, quantity: 1 }], branch_id: 1, employee_id: 1, payment_method: 'split', tenders: [{ method: 'cash', amount: 40 }, { method: 'gift_card', amount: 45, approval_code: 'G1' }] })).toContain('cash or card');
  expect(await attempt(page, 'POST', '/transactions', { customer_id: custId, items: [{ product_id: p.id, quantity: 1, discount_percent: 5 }], branch_id: 1, employee_id: 1, payment_method: 'cash', amount_tendered: 1000 })).toContain('staff discount only');
  expect(await attempt(page, 'POST', '/layaway/plans', { customer_id: custId, branch_id: 1, employee_id: 1, items: [{ product_id: p.id, quantity: 1 }], payment_method: 'cash', amount_tendered: 50 })).toContain('cash or card');

  // 170 used of 200 — another 85 is over.
  expect(await attempt(page, 'POST', '/transactions', { customer_id: custId, items: [{ product_id: p.id, quantity: 1 }], branch_id: 1, employee_id: 1, payment_method: 'cash', amount_tendered: 1000 })).toContain('over their monthly staff purchase limit of 200.00 (before tax)');

  // A return frees up the limit in the month it's made.
  const group = groups.find(g => g.name === 'Manager');
  const pin = `${stamp + 2}`.slice(-6);
  await api(page, 'POST', '/employees', { first_name: 'Ret', last_name: `Ok${stamp}`, username: `retok${stamp}`, pin, password: pw, must_change_password: 0, security_group_id: group.id, active: 1 });
  const full = await api(page, 'GET', `/transactions/${s1.id}`);
  await api(page, 'POST', `/transactions/${s1.id}/return`, { items: [{ transaction_item_id: full.items[0].id, quantity: 1 }], resolution: 'credit_note', notes: 'Wrong size', override_pin: pin });
  const after = (await api(page, 'GET', `/customers/${custId}`)).staff_purchase;
  expect(after.used).toBe(85);
  expect(after.remaining).toBe(115);
  // A debit card is fine; a credit card isn't, because the staff discount is a
  // discount (owner's rule: no credit card on a discounted sale).
  expect(await attempt(page, 'POST', '/transactions', { customer_id: custId, items: [{ product_id: p.id, quantity: 1 }], branch_id: 1, employee_id: 1, payment_method: 'credit_card', approval_code: '4321' })).toContain("can't be paid by credit card");
  const s2 = await sell(1, { payment_method: 'debit_card', approval_code: '4321', amount_tendered: undefined });
  expect(s2.total).toBe(85);
  expect(s2.payment_method).toBe('debit_card');

  // The employee can't ring up their own staff purchase.
  const ctx = await request.newContext({ baseURL: process.env.POS_TEST_URL });
  try {
    expect((await ctx.post('/api/employees/login', { data: { username: `sam${stamp}`, password: pw } })).ok()).toBeTruthy();
    const own = await ctx.post('/api/transactions', { data: { customer_id: custId, items: [{ product_id: p.id, quantity: 1 }], branch_id: 1, employee_id: staffEmp.id, payment_method: 'cash', amount_tendered: 1000 } });
    expect(own.status()).toBe(400);
    expect((await own.json()).code).toBe('staff_self_sale');
  } finally { await ctx.dispose(); }

  // The report: this month, per staff account.
  const report = await api(page, 'GET', '/employees/staff-purchases');
  const row = report.accounts.find(a => a.employee_id === staffEmp.id);
  expect(row).toMatchObject({ sales: 2, purchases: 255, returns: 85, used: 170, remaining: 30, discount_given: 45, tier: 'staff', own_limit: true });
  expect(report.accounts.find(a => a.employee_id === mgrEmp.id)).toMatchObject({ tier: 'manager', limit: 150000, used: 0 });

  // An inactive employee's account is closed.
  const emp = (await api(page, 'GET', '/employees')).find(e => e.id === staffEmp.id);
  await api(page, 'PUT', `/employees/${staffEmp.id}`, { ...emp, active: 0 });
  expect(await attempt(page, 'POST', '/transactions', { customer_id: custId, items: [{ product_id: p.id, quantity: 1 }], branch_id: 1, employee_id: 1, payment_method: 'cash', amount_tendered: 1000 })).toContain('no longer an active employee');
});

test('POS shows the staff badge and refuses a cheque for a staff account', async ({ page }) => {
  const stamp = Date.now();
  const cashier = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Cashier');
  const emp = await api(page, 'POST', '/employees', { first_name: 'Pos', last_name: `Staff${stamp}`, username: `pos${stamp}`, pin: `${stamp}`.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: cashier.id, default_branch_id: 1, active: 1 });
  const acct = await api(page, 'POST', `/employees/${emp.id}/staff-account`, {});
  const p = await api(page, 'POST', '/products', { sku: `STAFFPOS-${stamp}`, name: `Staff Saw ${stamp}`, price: 200, cost: 80, tax_rate: 0 });
  await api(page, 'PATCH', `/products/${p.id}/stock`, { adjustment: 5, branch_id: 1, reason: 'test' });
  await page.evaluate(() => App.showSection('pos'));
  await page.waitForFunction(() => document.getElementById('cart-customer-name'));
  await page.evaluate(async ([cid]) => { App.setCartCustomer(cid); }, [acct.customer.id]);
  await expect(page.locator('#cart-customer-name')).toContainText('Staff ·');
  await page.evaluate(([pid]) => App.api('GET', `/products/${pid}`).then(prod => { App.cart.push({ product_id: prod.id, name: prod.name, price: prod.price, quantity: 1, tax_rate: 0, units_per: 1 }); App._checkAutoPromos(); }), [p.id]);
  await page.waitForFunction(() => App.cartDiscount === 30);
  await page.evaluate(() => App.processPayment('check'));
  await expect(page.locator('body')).toContainText('Staff purchases are paid at the till by cash or card');
});

test('the staff discount only applies from the minimum purchase (before tax)', async ({ page }) => {
  const stamp = Date.now();
  const cashier = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Cashier');
  const emp = await api(page, 'POST', '/employees', { first_name: 'Min', last_name: `Staff${stamp}`, username: `min${stamp}`, pin: `${stamp}`.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: cashier.id, default_branch_id: 1, active: 1 });
  const acct = await api(page, 'POST', `/employees/${emp.id}/staff-account`, {});
  const p = await api(page, 'POST', '/products', { sku: `STAFFMIN-${stamp}`, name: `Staff Bit ${stamp}`, price: 100, cost: 40, tax_rate: 15 });
  await api(page, 'PATCH', `/products/${p.id}/stock`, { adjustment: 10, branch_id: 1, reason: 'test' });
  const prev = (await api(page, 'GET', '/settings')).staff_discount_min ?? '0';
  await api(page, 'PUT', '/settings', { staff_discount_min: '250' });
  try {
    const sell = qty => api(page, 'POST', '/transactions', { customer_id: acct.customer.id, items: [{ product_id: p.id, quantity: qty }], branch_id: 1, employee_id: 1, payment_method: 'cash', amount_tendered: 10000, discount_amount: 999 });
    // 200 before tax (230 with GCT) is under 250: full price, whatever the till sent.
    const small = await sell(2);
    expect(small.discount_amount).toBe(0);
    expect(small.promotion_name).toBeNull();
    expect(small.total).toBe(230);
    // 300 before tax reaches it: 15% off, taxed after the discount.
    const big = await sell(3);
    expect(big.discount_amount).toBe(45);
    expect(big.total).toBe(293.25);
    expect((await api(page, 'GET', `/customers/${acct.customer.id}`)).staff_purchase.discount_min).toBe(250);
  } finally {
    await api(page, 'PUT', '/settings', { staff_discount_min: String(prev) });
  }
});

test('limits are before tax', async ({ page }) => {
  const stamp = Date.now();
  const cashier = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Cashier');
  const emp = await api(page, 'POST', '/employees', { first_name: 'Tax', last_name: `Staff${stamp}`, username: `tax${stamp}`, pin: `${stamp}`.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: cashier.id, default_branch_id: 1, active: 1 });
  const acct = await api(page, 'POST', `/employees/${emp.id}/staff-account`, {});
  await api(page, 'PUT', `/employees/${emp.id}/staff-purchase`, { tier: 'staff', limit: 170 });
  const p = await api(page, 'POST', '/products', { sku: `STAFFTAX-${stamp}`, name: `Staff Tape ${stamp}`, price: 100, cost: 40, tax_rate: 15 });
  await api(page, 'PATCH', `/products/${p.id}/stock`, { adjustment: 10, branch_id: 1, reason: 'test' });
  const sale = { customer_id: acct.customer.id, items: [{ product_id: p.id, quantity: 2 }], branch_id: 1, employee_id: 1, payment_method: 'cash', amount_tendered: 10000 };
  // 2 × 100 − 15% = 170 before tax (195.50 with GCT) — exactly the limit.
  const s = await api(page, 'POST', '/transactions', sale);
  expect(s.total).toBe(195.5);
  const st = (await api(page, 'GET', `/customers/${acct.customer.id}`)).staff_purchase;
  expect(st).toMatchObject({ used: 170, remaining: 0 });
  expect(await attempt(page, 'POST', '/transactions', { ...sale, items: [{ product_id: p.id, quantity: 1 }] })).toContain('(85.00 before tax)');
});

test('assigning a staff account needs employees_staff_accounts', async ({ page }) => {
  const stamp = Date.now();
  const target = await api(page, 'POST', '/employees', { first_name: 'Perm', last_name: `Target${stamp}`, username: `pt${stamp}`, pin: `${stamp}`.slice(-6), password: 'pw-123456', must_change_password: 0, default_branch_id: 1, active: 1 });
  const mk = async (name, perms) => {
    const g = await api(page, 'POST', '/security-groups', { name: `${name} ${stamp}`, permissions: perms });
    const u = `${name.toLowerCase()}${stamp}`;
    await api(page, 'POST', '/employees', { first_name: name, last_name: `${stamp}`, username: u, pin: `${stamp + name.length}`.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: g.id, default_branch_id: 1, active: 1 });
    const ctx = await request.newContext({ baseURL: process.env.POS_TEST_URL });
    await ctx.post('/api/employees/login', { data: { username: u, password: 'pw-123456' } });
    return ctx;
  };
  const without = await mk('NoStaff', { employees_edit: true });
  const withKey = await mk('Staffer', { employees_staff_accounts: true });
  try {
    // Seeing it is fine (Employees access); changing it isn't.
    expect((await without.get(`/api/employees/${target.id}/staff-account`)).ok()).toBeTruthy();
    expect((await without.post(`/api/employees/${target.id}/staff-account`, { data: {} })).status()).toBe(403);
    expect((await without.put(`/api/employees/${target.id}/staff-purchase`, { data: { tier: 'manager' } })).status()).toBe(403);
    const made = await withKey.post(`/api/employees/${target.id}/staff-account`, { data: {} });
    expect(made.status()).toBe(201);
    expect((await withKey.put(`/api/employees/${target.id}/staff-purchase`, { data: { tier: 'manager' } })).ok()).toBeTruthy();
    expect((await withKey.delete(`/api/employees/${target.id}/staff-account`)).ok()).toBeTruthy();
  } finally { await without.dispose(); await withKey.dispose(); }
});

test('Reports → Sales → Staff Purchases shows staff transactions', async ({ page }) => {
  const stamp = Date.now();
  const cashier = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Cashier');
  const emp = await api(page, 'POST', '/employees', { first_name: 'Rpt', last_name: `Staff${stamp}`, username: `rpt${stamp}`, pin: `${stamp}`.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: cashier.id, default_branch_id: 1, active: 1 });
  const acct = await api(page, 'POST', `/employees/${emp.id}/staff-account`, {});
  await api(page, 'PUT', `/employees/${emp.id}/staff-purchase`, { tier: 'manager', limit: '' });
  const p = await api(page, 'POST', '/products', { sku: `STAFFRPT-${stamp}`, name: `Staff Ladder ${stamp}`, price: 100, cost: 40, tax_rate: 15 });
  await api(page, 'PATCH', `/products/${p.id}/stock`, { adjustment: 10, branch_id: 1, reason: 'test' });
  const sale = (qty, extra = {}) => api(page, 'POST', '/transactions', { customer_id: acct.customer.id, items: [{ product_id: p.id, quantity: qty }], branch_id: 1, employee_id: 1, payment_method: 'cash', amount_tendered: 10000, ...extra });
  const s1 = await sale(2);                                                         // 200 − 30 = 170 pre-tax, 195.50 paid
  await sale(1, { payment_method: 'debit_card', approval_code: '77', amount_tendered: undefined }); // 85 pre-tax, 97.75 paid
  const v = await sale(1);
  const mgrGroup = await api(page, 'POST', '/security-groups', { name: `Void Ret ${stamp}`, permissions: { void_transactions: true, returns_override: true } });
  const pin = `${stamp + 3}`.slice(-6);
  await api(page, 'POST', '/employees', { first_name: 'Rpt', last_name: `Mgr${stamp}`, username: `rptm${stamp}`, pin, password: 'pw-123456', must_change_password: 0, security_group_id: mgrGroup.id, active: 1 });
  await api(page, 'PATCH', `/transactions/${v.id}/void`, { pin, reason: 'test' });
  const full = await api(page, 'GET', `/transactions/${s1.id}`);
  await api(page, 'POST', `/transactions/${s1.id}/return`, { items: [{ transaction_item_id: full.items[0].id, quantity: 1 }], resolution: 'credit_note', notes: 'Bent', override_pin: pin });

  const d = await api(page, 'GET', `/reports/staff-purchases?employee_id=${emp.id}`);
  expect(d.totals).toMatchObject({ transactions: 2, voided: 1, gross: 300, staff_discount: 45, net: 255, tax: 38.25, paid: 293.25, returns: 1, returns_pretax: 85, net_after_returns: 170 });
  expect(d.transactions).toHaveLength(3);
  const row = d.by_employee[0];
  expect(row).toMatchObject({ staff_id: emp.id, tier: 'manager', transactions: 2, net: 255, net_after_returns: 170, limit: 150000, period_used: 170 });
  expect(d.by_payment.map(x => x.method).sort()).toEqual(['cash', 'debit_card']);
  expect(d.top_items[0]).toMatchObject({ product_id: p.id, units: 3, net: 255 });

  // On screen.
  await page.evaluate(() => App.showSection('reports-sales'));
  await page.getByText('Staff Purchases', { exact: true }).waitFor();
  await page.evaluate(() => App.showStaffSalesReport());
  await page.locator('#ssr-employee option', { hasText: `Rpt Staff${stamp}` }).waitFor({ state: 'attached' });
  await page.selectOption('#ssr-employee', String(emp.id));
  await page.evaluate(() => App.loadStaffSalesReport());
  await expect(page.locator('#rpt-modal-content')).toContainText(s1.transaction_number);
  await expect(page.locator('#rpt-modal-content')).toContainText('Net After Returns');
});
