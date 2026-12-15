import { test, expect } from './fixtures.js';

// Uploading or removing a rental item's image used to reload the whole form
// from the database, wiping anything typed but not yet saved (Detailed
// Description, Brand…). Only the image box is redrawn now.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
// 1×1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

test('uploading a rental item image keeps unsaved form fields', async ({ page }) => {
  const s = `${Date.now()}`;
  const branch = (await api(page, 'GET', '/branches')).find(b => b.active !== 0 && !b.is_warehouse);
  const item = await api(page, 'POST', '/products', { sku: `IMG-${s}`, name: `Img Drill ${s}`, is_rental: 1, rental_rate: 40, branch_id: branch.id, stock_qty: 1 });

  await page.evaluate(id => App.showRentalItemForm(id), item.id);
  await page.fill('#rf-long-desc', 'Cordless, 2 batteries, charger and case included');
  await page.fill('#rf-brand', 'DeWalt');

  await page.setInputFiles('#rf-img-input', { name: 'drill.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.locator('img#rf-img-preview')).toBeVisible();
  await expect(page.locator('#rf-long-desc')).toHaveValue('Cordless, 2 batteries, charger and case included');
  await expect(page.locator('#rf-brand')).toHaveValue('DeWalt');

  // Removing it keeps them too.
  page.once('dialog', d => d.accept());
  await page.click('#rf-img-box .btn-danger');
  await expect(page.locator('div#rf-img-preview')).toBeVisible();
  await expect(page.locator('#rf-brand')).toHaveValue('DeWalt');

  await page.setInputFiles('#rf-img-input', { name: 'drill.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.locator('img#rf-img-preview')).toBeVisible();
  await page.click('.modal-footer .btn-primary');
  await expect(page.locator('.modal')).toHaveCount(0);
  const saved = await api(page, 'GET', `/products/${item.id}`);
  expect(saved).toMatchObject({ long_description: 'Cordless, 2 batteries, charger and case included', brand: 'DeWalt' });
  expect(saved.image_path).toBeTruthy();
});

test('uploading a retail product image keeps unsaved form fields', async ({ page }) => {
  const s = `${Date.now()}`;
  const brand = `Brand ${s}`;
  await api(page, 'POST', '/brands', { name: brand });
  const item = await api(page, 'POST', '/products', { sku: `PIMG-${s}`, name: `Img Hammer ${s}`, price: 25 });

  await page.evaluate(id => App.showProductForm(id), item.id);
  await page.fill('#pf-long-desc', 'Fibreglass handle, 16 oz head');
  await page.selectOption('#pf-brand', brand);

  await page.setInputFiles('#pf-img-input', { name: 'hammer.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.locator('img#pf-img-preview')).toBeVisible();
  await expect(page.locator('#pf-long-desc')).toHaveValue('Fibreglass handle, 16 oz head');
  await expect(page.locator('#pf-brand')).toHaveValue(brand);

  page.once('dialog', d => d.accept());
  await page.click('#pf-img-box .btn-danger');
  await expect(page.locator('div#pf-img-preview')).toBeVisible();
  await expect(page.locator('#pf-brand')).toHaveValue(brand);

  await page.setInputFiles('#pf-img-input', { name: 'hammer.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.locator('img#pf-img-preview')).toBeVisible();
  await page.click('#pf-save-btn');
  await expect(page.locator('.modal')).toHaveCount(0);
  const saved = await api(page, 'GET', `/products/${item.id}`);
  expect(saved).toMatchObject({ long_description: 'Fibreglass handle, 16 oz head', brand });
  expect(saved.image_path).toBeTruthy();
});
