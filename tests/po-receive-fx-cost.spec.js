import { test, expect } from './fixtures.js';
import { request } from '@playwright/test';

// Receiving a foreign-currency PO (owner's report, 2026-12-08): the supplier's
// price stays in the PO's currency, but the receive screen shows — and takes —
// the cost in base currency at the PO's rate, which is what the item's cost
// is recorded at. A base-currency figure typed in the USD box is caught.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('a USD PO is received with the cost shown and entered in JMD, and the item cost recorded in JMD', async ({ page }) => {
  const s = `${Date.now()}`;
  const old = await api(page, 'GET', '/settings');
  await api(page, 'PUT', '/settings', { currency: 'JMD', alt_currencies: JSON.stringify([{ code: 'USD', base_per_unit: 155, rate: 1 / 155 }]) });
  try {
    await page.evaluate(async () => { App.settings = await App.api('GET', '/settings'); });
    const supplier = await api(page, 'POST', '/suppliers', { name: `FX Parts ${s}` });
    const product = await api(page, 'POST', '/products', { sku: `FX-${s}`, name: `FX Drill Switch ${s}`, price: 7782.61, cost: 100, branch_id: 1, stock_qty: 0 });
    const po = await api(page, 'POST', '/purchase-orders', { supplier_id: supplier.id, branch_id: 1, currency: 'USD', exchange_rate: 155, items: [{ product_id: product.id, quantity: 11, unit_cost: 26.46 }] });
    expect(po).toMatchObject({ currency: 'USD', exchange_rate: 155 });
    await api(page, 'PATCH', `/purchase-orders/${po.id}/status`, { status: 'sent' });
    await api(page, 'PATCH', `/purchase-orders/${po.id}/approve`, { signature: SIG });
    const full = await api(page, 'GET', `/purchase-orders/${po.id}`);
    const line = full.items[0];

    // The PO view shows the unit cost in JMD under the USD price.
    await page.evaluate(id => App.viewPO(id), po.id);
    await expect(page.locator('.modal').first()).toContainText('4,101.30');
    await page.evaluate(() => App.closeModal());

    await page.evaluate(id => App.showReceivePO(id), po.id);
    const usd = page.locator(`#recv-cost-${line.id}`), jmd = page.locator(`#recv-costbase-${line.id}`);
    await expect(jmd).toHaveValue('4101.30');
    await expect(page.locator(`#recv-costbase-note-${line.id}`)).toContainText('4,101.30');
    await expect(page.locator(`#recv-margin-${line.id}`)).toContainText('47.3%');

    // A JMD figure typed in the USD box: flagged on the line and at Confirm.
    await usd.fill('4000');
    await expect(jmd).toHaveValue('620000.00');
    await expect(page.locator(`#recv-costbase-note-${line.id}`)).toContainText('A JMD cost goes in this box');
    page.once('dialog', d => { expect(d.message()).toContain('Cost (JMD)'); d.dismiss(); });
    await page.click('.modal button:has-text("Confirm Receipt")');
    await expect(page.locator('.modal-title', { hasText: 'Confirm Counts' })).toHaveCount(0);

    // Typed in the JMD box instead: the USD price follows at 155.
    await jmd.fill('3875');
    await expect(usd).toHaveValue('25');
    await expect(page.locator(`#recv-margin-${line.id}`)).toContainText('50.2%');
    await page.click('.modal button:has-text("Confirm Receipt")');
    await expect(page.locator('.modal').last()).toContainText('USD 26.46');
    await expect(page.locator('.modal').last()).toContainText('3,875.00');
    await page.click('button:has-text("Counts Are Correct — Receive")');
    await expect.poll(async () => (await api(page, 'GET', `/purchase-orders/${po.id}`)).status).toBe('received');

    const p = await api(page, 'GET', `/products/${product.id}`);
    expect(Number(p.cost)).toBeCloseTo(3875, 2);
    const after = await api(page, 'GET', `/purchase-orders/${po.id}`);
    expect(after.items[0].unit_cost).toBe(25);
    expect(after.total).toBe(275);
  } finally {
    await api(page, 'PUT', '/settings', { currency: old.currency || 'USD', alt_currencies: old.alt_currencies || '[]' });
  }
});

// Duty, freight etc. (owner, 2026-12-08): a receiver without PO approval adds
// them as Landed cost — on the item's cost only; the PO and the supplier's
// A/P bill stay at the supplier's price. Raising the supplier price itself
// still needs an approver.
test('landed cost at receiving raises the item cost only, with no approval', async ({ page }) => {
  const s = `${Date.now()}`;
  const old = await api(page, 'GET', '/settings');
  await api(page, 'PUT', '/settings', { currency: 'JMD', alt_currencies: JSON.stringify([{ code: 'USD', base_per_unit: 155, rate: 1 / 155 }]) });
  const ctx = await request.newContext({ baseURL: process.env.POS_TEST_URL });
  try {
    await page.evaluate(async () => { App.settings = await App.api('GET', '/settings'); });
    const supplier = await api(page, 'POST', '/suppliers', { name: `Landed Sup ${s}`, sync_ap: 1 });
    const product = await api(page, 'POST', '/products', { sku: `LC-${s}`, name: `Landed Switch ${s}`, price: 9000, cost: 100, branch_id: 1, stock_qty: 0 });
    const mkPo = async () => {
      const po = await api(page, 'POST', '/purchase-orders', { supplier_id: supplier.id, branch_id: 1, currency: 'USD', exchange_rate: 155, items: [{ product_id: product.id, quantity: 10, unit_cost: 20 }] });
      await api(page, 'PATCH', `/purchase-orders/${po.id}/status`, { status: 'sent' });
      await api(page, 'PATCH', `/purchase-orders/${po.id}/approve`, { signature: SIG });
      return api(page, 'GET', `/purchase-orders/${po.id}`);
    };

    // A receiver who can't approve POs.
    const g = await api(page, 'POST', '/security-groups', { name: `Receiver ${s}`, permissions: { purchasing: true, purchasing_receive: true, purchasing_approve: false } });
    const u = `recv${s}`;
    await api(page, 'POST', '/employees', { first_name: 'Rec', last_name: s, username: u, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: g.id, default_branch_id: 1, active: 1 });
    expect((await ctx.post('/api/employees/login', { data: { username: u, password: 'pw-123456' } })).ok()).toBeTruthy();

    const po = await mkPo();
    // Raising the supplier's price is still refused…
    const raised = await ctx.patch(`/api/purchase-orders/${po.id}/receive`, { data: { items: [{ item_id: po.items[0].id, quantity_received: 10, unit_cost: 25 }] } });
    expect(raised.status()).toBeGreaterThanOrEqual(400);
    expect((await raised.json()).error).toContain('approve POs');
    // …but landed cost goes through: 20 × 155 = 3,100 + 900 duty/freight = 4,000.
    const ok = await ctx.patch(`/api/purchase-orders/${po.id}/receive`, { data: { items: [{ item_id: po.items[0].id, quantity_received: 10, landed_cost: 900 }] } });
    expect(ok.ok()).toBeTruthy();
    expect(Number((await api(page, 'GET', `/products/${product.id}`)).cost)).toBeCloseTo(4000, 2);
    const after = await api(page, 'GET', `/purchase-orders/${po.id}`);
    expect(after.total).toBe(200);
    expect(after.items[0].unit_cost).toBe(20);
    expect(after.receipts[0].items[0]).toMatchObject({ landed_cost: 900, new_cost: 4000 });
    const bills = await api(page, 'GET', `/payables/bills?supplier_id=${supplier.id}`);
    const bill = (bills.bills || bills).find(b => b.po_id === po.id);
    expect(bill.amount).toBe(31000);

    // Negative landed cost refused.
    const po2 = await mkPo();
    const neg = await ctx.patch(`/api/purchase-orders/${po2.id}/receive`, { data: { items: [{ item_id: po2.items[0].id, quantity_received: 1, landed_cost: -5 }] } });
    expect(neg.status()).toBeGreaterThanOrEqual(400);

    // On screen: landed cost shows the item cost and margin, and Confirm Counts lists it.
    await page.evaluate(id => App.showReceivePO(id), po2.id);
    const line = po2.items[0].id;
    await page.fill(`#recv-landed-${line}`, '900');
    await expect(page.locator(`#recv-landed-note-${line}`)).toContainText('4,000.00');
    await expect(page.locator(`#recv-margin-${line}`)).toContainText('55.6%');
    await page.click('.modal button:has-text("Confirm Receipt")');
    await expect(page.locator('.modal').last()).toContainText('Landed costs');
    await expect(page.locator('.modal').last()).toContainText('9,000.00');
    await page.click('button:has-text("Counts Are Correct — Receive")');
    await expect.poll(async () => (await api(page, 'GET', `/purchase-orders/${po2.id}`)).status).toBe('received');
    expect(Number((await api(page, 'GET', `/products/${product.id}`)).cost)).toBeCloseTo(4000, 2);
    // Reversing the receipt puts the cost back.
    const r2 = (await api(page, 'GET', `/purchase-orders/${po2.id}`)).receipts[0];
    await api(page, 'POST', `/purchase-orders/${po2.id}/receipts/${r2.id}/reverse`, { reason: 'test' });
    expect(Number((await api(page, 'GET', `/products/${product.id}`)).cost)).toBeCloseTo(4000, 2);
  } finally {
    await ctx.dispose();
    await api(page, 'PUT', '/settings', { currency: old.currency || 'USD', alt_currencies: old.alt_currencies || '[]' });
  }
});
