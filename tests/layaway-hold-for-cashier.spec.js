import { test, expect } from './fixtures.js';
import { myDrawerSession, closeOpenedDrawers } from './support/drawer.js';

test.afterEach(async ({ page }) => { await closeOpenedDrawers(page); });

// Layaway money goes through a till: a plan made (or an installment asked for)
// by someone with no open cash drawer waits in POS Hold Recall, and the
// cashier takes it into their drawer. Nothing is set aside until the deposit
// is paid.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);
let n = 0;
const stamp = () => `${Date.now()}${++n}`;

async function setup(page) {
  const s = stamp();
  const home = await page.evaluate(() => App._homeBranch());
  const branch = home || (await api(page, 'GET', '/branches')).find(b => b.active !== 0 && !b.is_warehouse);
  const item = await api(page, 'POST', '/products', { sku: `LHC-${s}`, name: `Held Layaway Bed ${s}`, price: 1000, tax_rate: 0, branch_id: branch.id, stock_qty: 3, is_layaway_eligible: 1 });
  const customer = await api(page, 'POST', '/customers', { address: '1 Test Road', phone: `8${String(Math.random()).slice(2, 11)}`, first_name: 'Held', last_name: `Lay ${s}`, customer_type: 'cash', force: true });
  const stock = async () => (await api(page, 'GET', `/products/${item.id}?branch_id=${branch.id}`)).stock_qty;
  const newPlan = (extra = {}) => api(page, 'POST', '/layaway/plans', { customer_id: customer.id, branch_id: branch.id, items: [{ product_id: item.id, quantity: 1 }], amount_tendered: 300, payment_frequency: 'monthly', hold_for_cashier: true, ...extra });
  return { s, branch, item, customer, stock, newPlan };
}

test('a layaway made without a drawer waits in Hold Recall; the cashier takes the deposit into the till', async ({ page }) => {
  const { branch, customer, stock, newPlan } = await setup(page);
  const before = await stock();

  const plan = await newPlan();
  expect(plan.sent_to_cashier).toBe(true);
  expect(plan.status).toBe('pending_deposit');
  expect(plan.amount_paid).toBe(0);
  expect(plan.deposit_transaction_id).toBeNull();
  expect(plan.pending_amount).toBe(300);
  expect(await stock()).toBe(before); // nothing set aside yet
  // No installment can be recorded before the deposit.
  expect(await attempt(page, 'PATCH', `/layaway/plans/${plan.id}/payments`, { amount: 100, payment_method: 'cash' })).toContain('waiting for its deposit');

  const waiting = await api(page, 'GET', `/layaway/plans?view=awaiting_payment&customer_id=${customer.id}`);
  expect(waiting.map(p => p.id)).toEqual([plan.id]);

  const session = await myDrawerSession(page, branch.id);
  expect(await attempt(page, 'POST', `/layaway/plans/${plan.id}/collect`, { amount: 50, payment_method: 'cash', drawer_session_id: session.id })).toContain('minimum deposit');
  const paid = await api(page, 'POST', `/layaway/plans/${plan.id}/collect`, { amount: 300, payment_method: 'cash', drawer_session_id: session.id });
  expect(paid.status).toBe('active');
  expect(paid.amount_paid).toBe(300);
  expect(paid.pending_amount).toBeNull();
  expect(paid.next_due_date).toBeTruthy();
  expect(await stock()).toBe(before - 1);
  const tx = await api(page, 'GET', `/transactions/${paid.collected_transaction_id}`);
  expect(tx.drawer_session_id).toBe(session.id);
  expect(tx.total).toBe(300);
  expect(tx.layaway.kind).toBe('deposit');
  expect(paid.deposit_transaction_id).toBe(paid.collected_transaction_id);

  // Taken once only.
  expect(await attempt(page, 'POST', `/layaway/plans/${plan.id}/collect`, { amount: 300, payment_method: 'cash', drawer_session_id: session.id })).toContain('nothing waiting');
  expect((await api(page, 'GET', `/layaway/plans?view=awaiting_payment&customer_id=${customer.id}`))).toHaveLength(0);
});

test('an installment sent to the cashier is taken at the till; it can be taken off hold', async ({ page }) => {
  const { branch, customer, newPlan } = await setup(page);
  const session = await myDrawerSession(page, branch.id);
  const plan = await newPlan({ hold_for_cashier: false, drawer_session_id: session.id, payment_method: 'cash' });
  expect(plan.status).toBe('active');
  expect(plan.sent_to_cashier).toBe(false);

  const url = `/layaway/plans/${plan.id}/payment-hold`;
  expect(await attempt(page, 'PATCH', url, { amount: 5000 })).toContain('exceeds');
  let held = await api(page, 'PATCH', url, { amount: 200, notes: 'Customer coming Friday' });
  expect(held.pending_amount).toBe(200);
  expect((await api(page, 'GET', `/layaway/plans?view=awaiting_payment&customer_id=${customer.id}`)).map(p => p.id)).toEqual([plan.id]);
  held = await api(page, 'DELETE', url);
  expect(held.pending_amount).toBeNull();
  expect(await attempt(page, 'POST', `/layaway/plans/${plan.id}/collect`, { payment_method: 'cash', drawer_session_id: session.id })).toContain('nothing waiting');

  await api(page, 'PATCH', url, { amount: 200 });
  const paid = await api(page, 'POST', `/layaway/plans/${plan.id}/collect`, { payment_method: 'credit_card', drawer_session_id: session.id });
  expect(paid.amount_paid).toBe(500);
  expect(paid.pending_amount).toBeNull();
  const tx = await api(page, 'GET', `/transactions/${paid.collected_transaction_id}`);
  expect(tx.payment_method).toBe('credit_card');
  expect(tx.drawer_session_id).toBe(session.id);
  expect(tx.layaway.kind).toBe('payment');
});

test('a layaway never paid can be cancelled with nothing to refund; a sold-out item stops the deposit', async ({ page }) => {
  const { branch, item, stock, newPlan } = await setup(page);
  const before = await stock();
  const plan = await newPlan();
  const cancelled = await api(page, 'PATCH', `/layaway/plans/${plan.id}/cancel`, { reason: 'Customer changed mind' });
  expect(cancelled.status).toBe('cancelled');
  expect(cancelled.refunded_amount).toBe(0);
  expect(await stock()).toBe(before); // nothing put back that was never taken

  // Stock sells out before the customer pays: the cashier is told.
  const plan2 = await newPlan();
  await api(page, 'PATCH', `/products/${item.id}/stock`, { branch_id: branch.id, adjustment: -(await stock()), reason: 'Sold out (test)' });
  expect(await stock()).toBe(0);
  const session = await myDrawerSession(page, branch.id);
  expect(await attempt(page, 'POST', `/layaway/plans/${plan2.id}/collect`, { amount: 300, payment_method: 'cash', drawer_session_id: session.id })).toContain('Not enough stock');
  expect((await api(page, 'GET', `/layaway/plans/${plan2.id}`)).status).toBe('pending_deposit');
});

test('New Layaway without a drawer says it goes to the cashier, and Hold Recall takes the deposit', async ({ page }) => {
  // A manager with no drawer open.
  const group = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Manager');
  const s = stamp();
  const username = `lhc${s}`;
  const home = await page.evaluate(() => App._homeBranch());
  await api(page, 'POST', '/employees', { first_name: 'Lay', last_name: `Counter ${s}`, username, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: group.id, active: 1, ...(home ? { default_branch_id: home.id } : {}) });
  const { customer, newPlan } = await setup(page);
  await page.context().clearCookies();
  await page.goto('/');
  await page.fill('#login-user', username);
  await page.fill('#login-pass', 'pw-123456');
  await page.click('button.login-btn');
  await page.waitForFunction(() => App.currentUser && document.querySelector('#content').innerHTML.length > 0);

  await page.evaluate(() => App.showSection('layaway'));
  await page.evaluate(() => App.showLayawayCheckoutModal());
  await expect(page.locator('#lc-till-note')).toBeVisible();
  await expect(page.locator('#lc-create-btn')).toHaveText('Create & Send to Cashier');
  await expect(page.locator('#lc-paymethod-wrap')).toBeHidden();
  await page.evaluate(() => App.closeModal());

  const plan = await newPlan({ hold_for_cashier: undefined });
  expect(plan.status).toBe('pending_deposit'); // no drawer: sent to the cashier anyway

  // The same person opens a till and takes it from Hold Recall.
  const session = await myDrawerSession(page, plan.branch_id);
  await page.evaluate(s => { App.currentDrawerSession = s; }, session);
  await page.evaluate(c => { App.cartCustomer = c; }, customer);
  await page.evaluate(() => App.recallOrder());
  const card = page.locator('.modal-body div', { hasText: plan.plan_number }).filter({ hasText: 'LAYAWAY DEPOSIT' }).first();
  await card.click();
  await expect(page.locator('.modal-title')).toContainText(`Layaway Deposit — ${plan.plan_number}`);
  await page.click('#lcol-btn');
  await expect(page.locator('.receipt')).toContainText(`ITEMS ON LAYAWAY ${plan.plan_number}`);
  expect((await api(page, 'GET', `/layaway/plans/${plan.id}`)).status).toBe('active');
});
