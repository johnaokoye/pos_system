import { test, expect } from './fixtures.js';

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
