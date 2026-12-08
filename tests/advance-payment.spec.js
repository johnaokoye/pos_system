import { test, expect } from './fixtures.js';

// A credit customer with nothing owing can pay in advance (owner's request,
// 2026-12-08): the payment stays on account as unapplied credit and is
// applied to the next invoice once it's issued. A cash customer with nothing
// owing still has no account to pay toward.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
let n = 0;

// Each test closes its drawer: the admin's open session would otherwise be
// reused by later specs and carry this cash into their counts.
test.afterEach(async ({ page }) => {
  const s = await page.evaluate(() => App.currentDrawerSession);
  if (s) await api(page, 'PATCH', `/drawers/sessions/${s.id}/close`, {}).catch(() => {});
});

async function openDrawer(page) {
  const drawer = await api(page, 'POST', '/drawers', { name: `Advance drawer ${Date.now()}${++n}`, branch_id: 1 });
  const session = await page.evaluate(id => App.api('POST', '/drawers/sessions', { drawer_id: id, branch_id: 1, employee_id: App.currentUser.id, opening_float: 0 }), drawer.id);
  await page.evaluate(s => { App.currentDrawerSession = s; }, session);
  return session;
}
const newCustomer = (page, type) => {
  const stamp = `${Date.now()}${++n}`;
  return api(page, 'POST', '/customers', { address: '1 Test Road', first_name: 'Advance', last_name: `P${stamp}`, phone: stamp.slice(-10), customer_type: type, credit_limit: type === 'credit' ? 100000 : 0, credit_terms_days: 30, force: true });
};

test('a credit account with nothing owing takes a payment, kept as unapplied credit and applied to a later invoice', async ({ page }) => {
  const c = await newCustomer(page, 'credit');
  expect(Number(c.account_balance || 0)).toBe(0);
  await openDrawer(page);

  await page.evaluate(() => App.showReceivePaymentModal());
  await page.evaluate(id => App._rpLoad(id), c.id);
  await expect(page.locator('#rp-body')).toContainText('Nothing is owing on this account');
  await expect(page.locator('input[name="rp-mode"][value="invoices"]')).toBeDisabled();
  await page.fill('#rp-amount', '5000');
  await page.click('#rp-submit');
  await expect(page.locator('#rp-submit')).toHaveCount(0);

  let summary = await api(page, 'GET', `/customer-payments/${c.id}`);
  expect(Number(summary.customer.account_balance)).toBeCloseTo(-5000, 2);
  expect(summary.open_payments).toHaveLength(1);
  expect(summary.unapplied_total).toBeCloseTo(5000, 2);

  // An invoice is issued later; the advance is applied to it from the same screen.
  const product = await page.evaluate(() => App.api('GET', '/products').then(ps => ps.find(p => !p.is_rental && !p.has_variations && p.stock_qty > 5 && p.price > 0 && p.price < 4000)));
  const sale = await api(page, 'POST', '/transactions', { customer_id: c.id, items: [{ product_id: product.id, quantity: 1 }], branch_id: 1, employee_id: 1, payment_method: 'credit', amount_tendered: 0 });
  await page.evaluate(() => App.closeModal());
  await page.evaluate(() => App.showReceivePaymentModal());
  await page.evaluate(id => App._rpLoad(id), c.id);
  await page.click('button:has-text("Apply to Invoices")');
  await page.locator('.rpa-pick').first().check();
  await page.click('#rpa-submit');
  await expect.poll(async () => (await api(page, 'GET', `/customer-payments/${c.id}`)).invoices.length).toBe(0);
  summary = await api(page, 'GET', `/customer-payments/${c.id}`);
  expect(summary.unapplied_total).toBeCloseTo(5000 - sale.total, 2);
  expect(Number(summary.customer.account_balance)).toBeCloseTo(sale.total - 5000, 2);
});

test('a cash customer with nothing owing still has no account to pay toward', async ({ page }) => {
  const c = await newCustomer(page, 'cash');
  const session = await openDrawer(page);
  await page.evaluate(() => App.showReceivePaymentModal());
  await page.evaluate(id => App._rpLoad(id), c.id);
  await expect(page.locator('#rp-body')).toContainText('no payment to receive');
  await expect(page.locator('#rp-submit')).toHaveCount(0);
  const refused = await page.evaluate(([cid, s]) => App.api('POST', '/customer-payments', { customer_id: cid, amount: 100, payment_method: 'cash', payment_mode: 'open', drawer_session_id: s }).then(() => 'accepted', e => e.message), [c.id, session.id]);
  expect(refused).toContain('no account to pay toward');
});

test('Receive Payment from a credit customer\'s History view, into the open drawer', async ({ page }) => {
  const c = await newCustomer(page, 'credit');
  const drawer = await api(page, 'POST', '/drawers', { name: `History drawer ${Date.now()}${++n}`, branch_id: 1 });
  const session = await page.evaluate(id => App.api('POST', '/drawers/sessions', { drawer_id: id, branch_id: 1, employee_id: App.currentUser.id, opening_float: 0 }), drawer.id);
  await page.evaluate(() => { App.currentDrawerSession = null; });

  await page.evaluate(id => App.viewCustomer(id), c.id);
  await page.click('button:has-text("💵 Receive Payment")');
  await expect(page.locator('.modal-title', { hasText: 'Receive Payment' })).toBeVisible();
  await expect(page.locator('#rp-body')).toContainText('Nothing is owing on this account');
  await page.fill('#rp-amount', '1200');
  await page.click('#rp-submit');
  await expect(page.locator('#rp-submit')).toHaveCount(0);

  const summary = await api(page, 'GET', `/customer-payments/${c.id}`);
  expect(summary.unapplied_total).toBeCloseTo(1200, 2);
  const { report } = await api(page, 'GET', `/drawers/sessions/${session.id}`);
  expect(report.tenders.find(t => t.key === 'cash').expected).toBeCloseTo(1200, 2);
  // The History view shows the account in credit.
  await page.evaluate(() => App.closeModal());
  await page.evaluate(id => App.viewCustomer(id), c.id);
  await expect(page.locator('.modal').last()).toContainText('in credit — paid in advance');
});
