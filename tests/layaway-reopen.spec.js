import { test, expect } from './fixtures.js';
import { myDrawerSession, closeOpenedDrawers } from './support/drawer.js';

test.afterEach(async ({ page }) => { await closeOpenedDrawers(page); });

// A layaway completed by mistake is reopened: the payment that completed it is
// refunded (a manager with layaway_reverse authorizes with their PIN), the plan
// goes back to Active with that amount owing, the items stay held, and the
// customer's spend comes back off.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);
let n = 0;
const stamp = () => `${Date.now()}${++n}`;

async function employeeIn(page, groupName) {
  const group = (await api(page, 'GET', '/security-groups')).find(g => g.name === groupName);
  const s = stamp();
  const pin = s.slice(-6);
  await api(page, 'POST', '/employees', { first_name: 'Lay', last_name: `Reopener ${s}`, username: `lro${s}`, pin, password: 'pw-123456', must_change_password: 0, security_group_id: group.id, active: 1 });
  return pin;
}

async function completedPlan(page) {
  const s = stamp();
  const home = await page.evaluate(() => App._homeBranch());
  const branch = home || (await api(page, 'GET', '/branches')).find(b => b.active !== 0 && !b.is_warehouse);
  const item = await api(page, 'POST', '/products', { sku: `LRO-${s}`, name: `Reopen Chair ${s}`, price: 1000, tax_rate: 0, branch_id: branch.id, stock_qty: 3, is_layaway_eligible: 1 });
  const customer = await api(page, 'POST', '/customers', { address: '1 Test Road', phone: `8${String(Math.random()).slice(2, 11)}`, first_name: 'Re', last_name: `Open ${s}`, customer_type: 'cash', force: true });
  const session = await myDrawerSession(page, branch.id);
  const plan = await api(page, 'POST', '/layaway/plans', { drawer_session_id: session.id, customer_id: customer.id, branch_id: branch.id, items: [{ product_id: item.id, quantity: 1 }], payment_method: 'cash', amount_tendered: 400, payment_frequency: 'monthly' });
  const done = await api(page, 'PATCH', `/layaway/plans/${plan.id}/payments`, { amount: plan.total - 400, payment_method: 'credit_card' });
  expect(done.status).toBe('completed');
  return { plan: done, item, customer, branch };
}

test('reopening a completed layaway refunds the completing payment and puts the plan back to Active', async ({ page }) => {
  const adminPin = await employeeIn(page, 'Administrator');
  const managerPin = await employeeIn(page, 'Manager');
  const { plan, item, customer, branch } = await completedPlan(page);
  const finalPay = plan.payments.find(p => !p.is_deposit);
  const stockBefore = (await api(page, 'GET', `/products/${item.id}?branch_id=${branch.id}`)).stock_qty;
  const spentBefore = (await api(page, 'GET', `/customers/${customer.id}`)).total_spent;

  const url = `/layaway/plans/${plan.id}/reopen`;
  expect(await attempt(page, 'PATCH', url, { pin: adminPin, refund_method: 'credit_card' })).toContain('reason');
  expect(await attempt(page, 'PATCH', url, { reason: 'Wrong plan', refund_method: 'credit_card' })).toContain('PIN');
  // Manager group doesn't have layaway_reverse by default.
  expect(await attempt(page, 'PATCH', url, { reason: 'Wrong plan', pin: managerPin, refund_method: 'credit_card' })).toContain("isn't someone who can reopen");
  expect(await attempt(page, 'PATCH', url, { reason: 'Wrong plan', pin: adminPin, refund_method: 'gift' })).toContain('Choose how the payment is refunded');

  const reopened = await api(page, 'PATCH', url, { reason: 'Final payment keyed on the wrong plan', pin: adminPin, refund_method: 'credit_card' });
  expect(reopened.status).toBe('active');
  expect(reopened.amount_paid).toBe(400);
  expect(reopened.completion_transaction_id).toBeNull();
  expect(reopened.next_due_date).toBeTruthy();
  expect(reopened.payments.find(p => p.id === finalPay.id).reversed_at).toBeTruthy();
  expect(reopened.reopenings).toHaveLength(1);
  expect(reopened.reopenings[0].reason).toBe('Final payment keyed on the wrong plan');
  expect(reopened.reopenings[0].amount).toBe(finalPay.amount);

  // The refund is its own transaction, negative, on the card tender.
  const refund = await api(page, 'GET', `/transactions/${reopened.reopened.refund_transaction_id}`);
  expect(refund.total).toBe(-finalPay.amount);
  expect(refund.payment_method).toBe('credit_card');
  expect(refund.layaway.kind).toBe('reopen_refund');
  expect(refund.layaway.paid_to_date).toBe(400);
  expect(refund.layaway.balance).toBe(plan.total - 400);

  // Items stay held — no stock moves; the customer's spend comes back off.
  expect((await api(page, 'GET', `/products/${item.id}?branch_id=${branch.id}`)).stock_qty).toBe(stockBefore);
  expect((await api(page, 'GET', `/customers/${customer.id}`)).total_spent).toBeCloseTo(spentBefore - plan.total, 2);

  // Can't reopen it twice; it can be paid off again, and the new payment's
  // receipt doesn't count the refunded one.
  expect(await attempt(page, 'PATCH', url, { reason: 'again', pin: adminPin, refund_method: 'credit_card' })).toContain('Only a completed layaway');
  const again = await api(page, 'PATCH', `/layaway/plans/${plan.id}/payments`, { amount: plan.total - 400, payment_method: 'cash' });
  expect(again.status).toBe('completed');
  const newPay = again.payments.filter(p => !p.is_deposit).sort((a, b) => b.id - a.id)[0];
  const newTx = await api(page, 'GET', `/transactions/${newPay.transaction_id}`);
  expect(newTx.layaway.paid_to_date).toBe(plan.total);
  expect(newTx.layaway.completed).toBe(true);
});

test('Reopen Plan on a completed layaway asks for a reason, refund method and PIN', async ({ page }) => {
  const adminPin = await employeeIn(page, 'Administrator');
  const { plan } = await completedPlan(page);
  await page.evaluate(() => App.showSection('layaway'));
  await page.evaluate(id => App.viewLayawayPlan(id), plan.id);
  await page.locator('.modal-footer button:has-text("Reopen Plan")').click();
  await expect(page.locator('.modal-title')).toContainText(`Reopen Layaway ${plan.plan_number}`);
  await expect(page.locator('#lr-method')).toHaveValue('credit_card');
  await page.fill('#lr-reason', 'Paid off by mistake');
  await page.fill('#lr-pin', adminPin);
  await page.click('#lr-save');
  await expect(page.locator('.receipt')).toContainText('Payment Refunded');

  const after = await api(page, 'GET', `/layaway/plans/${plan.id}`);
  expect(after.status).toBe('active');
  await page.evaluate(id => App.viewLayawayPlan(id), plan.id);
  await expect(page.locator('.modal-body')).toContainText('Reopened');
  await expect(page.locator('.modal-body')).toContainText('Paid off by mistake');
  await expect(page.locator('.modal-footer')).toContainText('Record Payment');
});
