import { test, expect } from './fixtures.js';

// Duplicate on a rental item: a new item filled from it (own SKU, stock and
// acquisition date), its accessories and its own copy of the image.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

test('duplicating a rental item copies its details, accessories and image', async ({ page }) => {
  const s = `${Date.now()}`;
  const branch = (await api(page, 'GET', '/branches')).find(b => b.active !== 0 && !b.is_warehouse);
  const mand = await api(page, 'POST', '/products', { sku: `DUPM-${s}`, name: `Dup Blade ${s}`, is_rental: 1, is_accessory: 1, rental_rate: 5, branch_stock: [{ branch_id: branch.id, stock_qty: 3 }] });
  const opt = await api(page, 'POST', '/products', { sku: `DUPO-${s}`, name: `Dup Guard ${s}`, is_rental: 1, is_accessory: 1, rental_rate: 4, branch_stock: [{ branch_id: branch.id, stock_qty: 3 }] });
  const src = await api(page, 'POST', '/products', {
    sku: `DUP-${s}`, name: `Dup Mixer ${s}`, description: 'Cement mixer', long_description: 'Electric, 3.5 cu ft drum',
    brand: 'Belle', model_number: 'M-35', size: '3.5', is_rental: 1, rental_classification: 'equipment',
    rental_rate: 80, rental_weekly_rate: 400, rental_monthly_rate: 1200, rental_hourly_rate: 15, replacement_value: 2500,
    rental_deposit: 300, branch_id: branch.id, stock_qty: 2, acquisition_date: '2025-01-15', cost: 1800, online_available: 1,
  });
  await api(page, 'POST', `/products/${src.id}/accessories`, { accessory_product_id: mand.id, is_mandatory: true });
  await api(page, 'POST', `/products/${src.id}/accessories`, { accessory_product_id: opt.id, is_mandatory: false });
  const fd = await page.request.post(`/api/products/${src.id}/image`, { multipart: { image: { name: 'mixer.png', mimeType: 'image/png', buffer: PNG } } });
  expect(fd.ok()).toBeTruthy();
  const srcImage = (await fd.json()).image_path;

  await page.evaluate(id => App.duplicateRentalItem(id), src.id);
  await expect(page.locator('.modal-title')).toHaveText('Duplicate Rental Item');
  await expect(page.locator('#rf-copy-note')).toContainText(`DUP-${s}`);
  await expect(page.locator('#rf-sku')).toHaveValue('');
  await expect(page.locator('#rf-stock')).toHaveValue('0');
  await expect(page.locator('#rf-acq-date')).toHaveValue('');
  await expect(page.locator('#rf-name')).toHaveValue(`Dup Mixer ${s}`);
  await expect(page.locator('#rf-long-desc')).toHaveValue('Electric, 3.5 cu ft drum');
  await expect(page.locator('#rf-brand')).toHaveValue('Belle');
  await expect(page.locator('#rf-classification')).toHaveValue('equipment');
  await expect(page.locator('#rf-hourly')).toHaveValue('15');
  await expect(page.locator('#rf-branch')).toHaveValue(String(branch.id));
  await expect(page.locator(`.rf-mandatory-acc[value="${mand.id}"]`)).toBeChecked();
  await expect(page.locator('#rf-img-copy')).toBeVisible();

  // The same SKU is refused; its own SKU saves.
  await page.fill('#rf-sku', `DUP-${s}`);
  await page.fill('#rf-stock', '1');
  await page.click('.modal-footer .btn-primary');
  await expect(page.locator('.modal')).toHaveCount(1);
  await page.fill('#rf-sku', `DUP2-${s}`);
  await page.click('.modal-footer .btn-primary');
  await expect(page.locator('.modal')).toHaveCount(0);

  const found = await api(page, 'GET', `/products?is_rental=1&search=DUP2-${s}`);
  const copy = await api(page, 'GET', `/products/${found.find(p => p.sku === `DUP2-${s}`).id}`);
  expect(copy).toMatchObject({
    name: `Dup Mixer ${s}`, description: 'Cement mixer', long_description: 'Electric, 3.5 cu ft drum', brand: 'Belle',
    model_number: 'M-35', size: '3.5', rental_classification: 'equipment', rental_rate: 80, rental_weekly_rate: 400,
    rental_monthly_rate: 1200, rental_hourly_rate: 15, replacement_value: 2500, rental_deposit: 300, cost: 1800,
    online_available: 1, assigned_branch_id: branch.id, acquisition_date: null,
  });
  const scoped = await api(page, 'GET', `/products/${copy.id}?branch_id=${branch.id}`);
  expect(scoped.branch_stock_qty).toBe(1);
  const accs = await api(page, 'GET', `/products/${copy.id}/accessories`);
  expect(accs.map(a => [a.accessory_product_id, a.is_mandatory]).sort()).toEqual([[mand.id, 1], [opt.id, 0]].sort());

  // Its own image file: replacing the original's leaves the copy's in place.
  expect(copy.image_path).toBeTruthy();
  expect(copy.image_path).not.toBe(srcImage);
  await page.request.delete(`/api/products/${src.id}/image`);
  expect((await page.request.get(copy.image_path)).ok()).toBeTruthy();

  // The original is untouched.
  const orig = await api(page, 'GET', `/products/${src.id}`);
  expect(orig).toMatchObject({ sku: `DUP-${s}`, acquisition_date: '2025-01-15' });
});

test('Duplicate on the edit form carries over unsaved changes', async ({ page }) => {
  const s = `${Date.now()}`;
  const branch = (await api(page, 'GET', '/branches')).find(b => b.active !== 0 && !b.is_warehouse);
  const src = await api(page, 'POST', '/products', { sku: `DUPF-${s}`, name: `Dup Ladder ${s}`, brand: 'Werner', is_rental: 1, rental_rate: 20, branch_id: branch.id, stock_qty: 1 });

  await page.evaluate(id => App.showRentalItemForm(id), src.id);
  await page.fill('#rf-brand', 'Little Giant');
  await page.fill('#rf-rate', '25');
  await page.click('#rf-duplicate-btn');
  await expect(page.locator('.modal-title')).toHaveText('Duplicate Rental Item');
  await expect(page.locator('#rf-brand')).toHaveValue('Little Giant');
  await expect(page.locator('#rf-rate')).toHaveValue('25');
  await expect(page.locator('#rf-sku')).toHaveValue('');
  await expect(page.locator('#rf-img-copy')).toHaveCount(0);

  await page.fill('#rf-sku', `DUPF2-${s}`);
  await page.fill('#rf-stock', '1');
  await page.click('.modal-footer .btn-primary');
  await expect(page.locator('.modal')).toHaveCount(0);
  const found = await api(page, 'GET', `/products?is_rental=1&search=DUPF2-${s}`);
  expect(found.find(p => p.sku === `DUPF2-${s}`)).toMatchObject({ brand: 'Little Giant', rental_rate: 25 });
  // The original keeps what was saved.
  expect(await api(page, 'GET', `/products/${src.id}`)).toMatchObject({ brand: 'Werner', rental_rate: 20 });
});
