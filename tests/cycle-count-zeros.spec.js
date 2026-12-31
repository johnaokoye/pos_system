import { test, expect } from './fixtures.js';

// A cycle count import only changes what was counted: items missing from the
// file, blank, or 0 (unless the user says the zeros are real) keep their stock.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);

async function setup(page) {
  const s = `${Date.now()}`;
  const branch = (await api(page, 'GET', '/branches')).find(b => b.active !== 0);
  const cat = await api(page, 'POST', '/categories', { name: `CC ${s}` });
  const skus = ['A', 'B', 'C', 'D'].map(k => `CC${k}-${s}`);
  const ids = [];
  for (const sku of skus) {
    const p = await api(page, 'POST', '/products', { name: `Count ${sku}`, sku, price: 100, cost: 50, category_id: cat.id, stock_qty: 10, branch_id: branch.id });
    ids.push(p.id);
  }
  const session = await api(page, 'POST', '/warehouse/cycle-counts', { branch_id: branch.id, scope_type: 'category', scope_id: cat.id });
  const before = (await api(page, 'GET', `/warehouse/cycle-counts/${session.id}`)).items;
  expect(before.map(i => i.expected_qty)).toEqual([10, 10, 10, 10]);
  const stock = async () => {
    const list = await api(page, 'GET', `/products?branch_id=${branch.id}&search=${s}`);
    const rows = Array.isArray(list) ? list : list.products || list.rows;
    return ids.map(id => rows.find(r => r.id === id).stock_qty);
  };
  await page.evaluate(() => App.showSection('cycle-counts'));
  await page.waitForSelector('#cc-content');
  await page.waitForLoadState('networkidle');
  await page.evaluate(id => App.viewCycleCount(id), session.id);
  // A counted 7, B written as 0, C blank, D not in the file.
  const file = { name: 'scan.csv', mimeType: 'text/csv', buffer: Buffer.from(`SKU,Qty\n${skus[0]},7\n${skus[1]},0\n${skus[2]},\n`) };
  await page.setInputFiles('#cc-content input[type=file]', file);
  return { session, skus, stock };
}

async function commit(page) {
  await page.locator('#cc-content button', { hasText: 'Commit Adjustments' }).first().click();
  await expect(page.locator('#cc-zero-uncounted')).not.toBeChecked();
  await page.locator('.modal-footer .btn-success').click();
  await expect(page.locator('#cc-content .badge-success')).toBeVisible();
}

test('zeros in the file are skipped by default and uncounted items keep their stock', async ({ page }) => {
  const { skus, stock } = await setup(page);
  await expect(page.locator('#cc-imp-zeros')).toContainText('1 item has a count of 0');
  await expect(page.locator('#cc-imp-zeros')).toContainText(`${skus[1]} — Count ${skus[1]}: 10 in system`);
  await expect(page.locator('#cc-imp-go')).toHaveText('Import 1 Count');
  await page.click('#cc-imp-go');
  await expect(page.locator('#cc-content')).toContainText('Imports (1 active)');
  await commit(page);
  expect(await stock()).toEqual([7, 10, 10, 10]);
});

test('zeros are imported when confirmed as real counts', async ({ page }) => {
  const { stock } = await setup(page);
  await page.check('#cc-imp-zeros-real');
  await expect(page.locator('#cc-imp-go')).toHaveText('Import 2 Counts');
  await page.click('#cc-imp-go');
  await expect(page.locator('#cc-content')).toContainText('Imports (1 active)');
  await commit(page);
  expect(await stock()).toEqual([7, 0, 10, 10]);
});
