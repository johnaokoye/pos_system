import { test, expect } from './fixtures.js';

// Owner's request (2026-12-11): an item on a supplier's consignment agreement
// that was bought outright on a normal PO (or a receipt without a PO) can be
// received as our own stock past the consignment receive block — a reason and
// the PIN of someone with consignment_receive_owned (Administrator only to
// start). Logged per item; the agreement is untouched.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => `${e.data?.code || ''} ${e.message}`), [method, url, data]);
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

test('a manager PIN lets consignment items bought on a PO in as our own stock', async ({ page }) => {
  const s = `${Date.now()}`;
  const adminPin = `7${s.slice(-5)}`, managerPin = `8${s.slice(-5)}`;
  const groups = await api(page, 'GET', '/security-groups');
  const group = name => groups.find(g => g.name === name);
  expect(group('Administrator').permissions.consignment_receive_owned ?? JSON.parse(group('Administrator').permissions || '{}').consignment_receive_owned).toBe(true);
  const approver = `cro${s}`;
  await api(page, 'POST', '/employees', { first_name: 'Cro', last_name: 'Boss', username: approver, pin: adminPin, password: 'pw-123456', must_change_password: 0, security_group_id: group('Administrator').id, active: 1 });
  await api(page, 'POST', '/employees', { first_name: 'Cro', last_name: 'Manager', username: `crm${s}`, pin: managerPin, password: 'pw-123456', must_change_password: 0, security_group_id: group('Manager').id, active: 1 });
  if (!(await api(page, 'GET', '/consignment/status')).go_live) await api(page, 'POST', '/consignment/go-live', { confirm: 'START' });

  const sup = await api(page, 'POST', '/suppliers', { name: `Owned Supplier ${s}`, sync_ap: 1 });
  const oil = await api(page, 'POST', '/products', { name: `Hydraulic Oil ${s}`, sku: `HO${s}`, price: 200, cost: 80, tax_rate: 0, stock_qty: 0, active: 1 });
  const a = await api(page, 'POST', '/consignment/agreements', { supplier_id: sup.id, start_date: '2026-01-01', ownership_terms: "Supplier's until sold", items: [{ product_id: oil.id, cost: 75 }], submit: true });
  const po = await api(page, 'POST', '/purchase-orders', { supplier_id: sup.id, branch_id: 1, items: [{ product_id: oil.id, quantity: 5, unit_cost: 90 }] });
  await api(page, 'PATCH', `/purchase-orders/${po.id}/status`, { status: 'sent' });
  await login(page, approver);
  await api(page, 'PATCH', `/purchase-orders/${po.id}/approve`, { signature: SIG });
  await api(page, 'POST', `/consignment/agreements/${a.id}/finance`, { revenue_treatment: 'principal', output_gct_treatment: 'Standard' });
  await api(page, 'POST', `/consignment/agreements/${a.id}/approve`, { signature: SIG });
  await login(page, 'admin', '123456');
  const lineId = (await api(page, 'GET', `/purchase-orders/${po.id}`)).items[0].id;
  const receive = (owned, qty = 2) => attempt(page, 'PATCH', `/purchase-orders/${po.id}/receive`, { items: [{ item_id: lineId, quantity_received: qty }], ...(owned ? { receive_as_owned: owned } : {}) });

  // Still refused without the override, and it says the override exists.
  const refused = await page.evaluate(([id, line]) => App.api('PATCH', `/purchase-orders/${id}/receive`, { items: [{ item_id: line, quantity_received: 2 }] }).catch(e => e.data), [po.id, lineId]);
  expect(refused).toMatchObject({ code: 'consignment_item', override_allowed: true, items: [{ product_id: oil.id, agreement_number: a.agreement_number }] });
  expect(refused.error).toMatch(/manager can receive it as our own stock/);
  expect(await receive({ reason: '', pin: adminPin })).toMatch(/^owned_reason_required/);
  expect(await receive({ reason: 'Bought outright', pin: '' })).toMatch(/^override_required/);
  expect(await receive({ reason: 'Bought outright', pin: managerPin })).toMatch(/^override_invalid/);
  expect((await api(page, 'GET', `/products/${oil.id}`)).stock_qty).toBe(0);

  // With an Administrator's PIN: in as our stock, costed, billed and logged.
  expect(await receive({ reason: 'Bought outright on this PO', pin: adminPin })).toBe('accepted');
  const after = await api(page, 'GET', `/purchase-orders/${po.id}`);
  const r = after.receipts[0];
  expect(r.bill_id).toBeTruthy();
  expect(r.received_as_owned).toHaveLength(1);
  expect(r.received_as_owned[0]).toMatchObject({ product_id: oil.id, quantity: 2, agreement_number: a.agreement_number, reason: 'Bought outright on this PO', authorized_by_name: 'Cro Boss' });
  const p = (await api(page, 'GET', `/products?search=HO${s}&branch_id=1`)).find(x => x.id === oil.id);
  expect(p).toMatchObject({ stock_qty: 2, consignment_qty: 0 });
  expect((await api(page, 'GET', `/products/${oil.id}`)).cost).toBe(90);
  // The agreement is untouched: the next delivery is refused again.
  expect(await receive(null, 1)).toMatch(/^consignment_item /);

  // Receipt without a PO: same.
  expect(await attempt(page, 'POST', '/direct-receipts', { supplier_id: sup.id, branch_id: 1, items: [{ product_id: oil.id, quantity: 1, unit_cost: 90 }] })).toMatch(/^consignment_item /);
  const dr = await api(page, 'POST', '/direct-receipts', { supplier_id: sup.id, branch_id: 1, items: [{ product_id: oil.id, quantity: 1, unit_cost: 90 }], receive_as_owned: { reason: 'Cash purchase', pin: adminPin } });
  expect(dr.received_as_owned[0]).toMatchObject({ product_id: oil.id, quantity: 1, reason: 'Cash purchase' });
  const log = await api(page, 'GET', `/consignment/owned-receipts?supplier_id=${sup.id}`);
  expect(log.map(x => [x.source_type, x.receipt_number, x.quantity])).toEqual([['direct_receipt', dr.receipt_number, 1], ['po_receipt', r.receipt_number, 2]]);

  // Through the receive screen: the prompt, a wrong PIN, then the right one.
  await page.evaluate(id => App.showReceivePO(id), po.id);
  await page.fill(`#recv-${lineId}`, '3');
  await page.click('button:has-text("Confirm Receipt")');
  await page.click('button:has-text("Counts Are Correct")');
  await expect(page.locator('.modal-title:has-text("Consignment Item on This Delivery")')).toBeVisible();
  await expect(page.locator('#secondary-modal-overlay')).toContainText(`Hydraulic Oil ${s}`);
  await page.fill('#cor-reason', 'Rest of the outright purchase');
  await page.fill('#cor-pin', managerPin);
  await page.click('#cor-submit');
  await expect(page.locator('#cor-submit')).toBeEnabled();
  await page.fill('#cor-pin', adminPin);
  await page.click('#cor-submit');
  await expect.poll(async () => (await api(page, 'GET', `/purchase-orders/${po.id}`)).status).toBe('received');
  await expect(page.locator('#secondary-modal-overlay')).toHaveCount(0);
  expect((await api(page, 'GET', `/products/${oil.id}`)).stock_qty).toBe(6);

  // The PO view and the Consignment log show it.
  await page.evaluate(id => App.viewPO(id), po.id);
  await expect(page.locator('text=Rest of the outright purchase')).toBeVisible();
  await page.evaluate(() => App.showConsOwnedReceipts());
  await expect(page.locator('.modal-title:has-text("Received as Our Own Stock")')).toBeVisible();
  await expect(page.locator('.modal')).toContainText('Rest of the outright purchase');
});
