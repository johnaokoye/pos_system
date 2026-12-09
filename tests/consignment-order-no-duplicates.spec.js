import { test, expect } from './fixtures.js';

// A consignment order is created once per form: a second click on Create
// Order while the first was still saving used to raise a second order. The
// button locks while saving and the server returns the order already made for
// the same form key (client_key).
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

async function login(page, username, password = 'pw-123456') {
  await page.goto('about:blank');
  await page.context().clearCookies();
  await page.goto('/');
  await page.fill('#login-user', username);
  await page.fill('#login-pass', password);
  await page.click('button.login-btn');
  await page.waitForFunction(() => App.currentUser && document.querySelector('#content').innerHTML.length > 0);
}

// An approved agreement (Finance approves someone else's agreement).
async function approvedAgreement(page, s) {
  const admin = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Administrator');
  const finance = `cnd${s}`;
  await api(page, 'POST', '/employees', { first_name: 'Dup', last_name: 'Finance', username: finance, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: admin.id, active: 1 });
  const supplier = await api(page, 'POST', '/suppliers', { name: `No Dup Consignor ${s}` });
  const item = await api(page, 'POST', '/products', { name: `No Dup Saw ${s}`, sku: `NDS${s}`, price: 90, cost: 40, tax_rate: 0, stock_qty: 0, active: 1 });
  const agr = await api(page, 'POST', '/consignment/agreements', { supplier_id: supplier.id, start_date: '2026-11-01', ownership_terms: "Supplier's until sold", shortage_responsibility: 'total_tools', items: [{ product_id: item.id, cost: 50 }], submit: true });
  await login(page, finance);
  await api(page, 'POST', `/consignment/agreements/${agr.id}/finance`, { revenue_treatment: 'principal', output_gct_treatment: 'Standard GCT on the full selling price' });
  await api(page, 'POST', `/consignment/agreements/${agr.id}/approve`, { signature: SIG });
  await login(page, 'admin', '123456');
  return { agr, item };
}

test('the same form key never makes two orders; a double click on Create Order makes one', async ({ page }) => {
  const s = `${Date.now()}`;
  const { agr, item } = await approvedAgreement(page, s);
  const orders = async () => api(page, 'GET', `/consignment/orders?agreement_id=${agr.id}`);

  // Two at the same moment with one key → one order; again later → the same one back.
  const body = { client_key: `co-test-${s}`, agreement_id: agr.id, branch_id: 1, items: [{ product_id: item.id, quantity: 4 }] };
  const [a, b] = await page.evaluate(d => Promise.all([App.api('POST', '/consignment/orders', d), App.api('POST', '/consignment/orders', d)]), body);
  expect(a.id).toBe(b.id);
  expect(await api(page, 'POST', '/consignment/orders', body)).toMatchObject({ id: a.id, already_created: true });
  expect(await orders()).toHaveLength(1);
  // No key (older callers): each POST is its own order, as before.
  const c = await api(page, 'POST', '/consignment/orders', { ...body, client_key: undefined });
  expect(c.id).not.toBe(a.id);
  expect(await orders()).toHaveLength(2);

  // On the screen, with a slow save: the button locks and extra clicks do nothing.
  await page.evaluate(() => App.showSection('consignment'));
  await page.evaluate(() => App.showConsOrderForm());
  await page.selectOption('#co-agr', String(agr.id));
  await page.fill(`.co-qty[data-product="${item.id}"]`, '3');
  await page.route('**/api/consignment/orders', async route => {
    if (route.request().method() === 'POST') await new Promise(r => setTimeout(r, 1500));
    await route.continue();
  });
  await page.click('#co-save');
  await expect(page.locator('#co-save')).toBeDisabled();
  await page.locator('#co-save').evaluate(btn => btn.click()); // a click on the locked button
  await page.evaluate(() => App._consSaveOrder()); // even a call that gets past it
  await expect(page.locator('.modal-title')).toContainText('Consignment Order CON-', { timeout: 10000 });
  await page.unroute('**/api/consignment/orders');
  const list = await orders();
  expect(list).toHaveLength(3);
  expect(list.filter(o => Number(o.id) !== a.id && Number(o.id) !== c.id)).toHaveLength(1);
});
