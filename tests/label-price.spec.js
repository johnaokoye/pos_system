import { test, expect } from './fixtures.js';

// Retail item labels show the price the customer pays, tax included.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);

test('product labels print the price after tax', async ({ page }) => {
  const s = `${Date.now()}`;
  const taxed = await api(page, 'POST', '/products', { sku: `LBT-${s}`, name: `Label Taxed ${s}`, price: 1234.5, tax_rate: 15 });
  const untaxed = await api(page, 'POST', '/products', { sku: `LBU-${s}`, name: `Label Untaxed ${s}`, price: 100, tax_rate: 0 });

  await page.evaluate(id => App.showLabelPrint(id), taxed.id);
  await expect(page.locator('#lp-row-price')).toContainText('Price (incl. tax)');
  await expect(page.locator('#lp-preview .lp-label').first()).toContainText('1,419.68');
  await expect(page.locator('#lp-preview .lp-label').first()).not.toContainText('1,234.50');

  // The fixture's page.route leaves a popup's CDN script hanging, so read what's written to the print window.
  const printed = await page.evaluate(() => {
    const open = window.open;
    let html = '';
    window.open = () => ({ document: { write: h => { html += h; }, close() {} } });
    try { App._lpDoPrint(); } finally { window.open = open; }
    return html;
  });
  expect(printed).toContain('1,419.68');
  expect(printed).not.toContain('1,234.50');

  await page.evaluate(id => App.showLabelPrint(id), untaxed.id);
  await expect(page.locator('#lp-preview .lp-label').first()).toContainText('100.00');
});
