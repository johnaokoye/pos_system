import { test, expect } from './fixtures.js';
import fs from 'fs';

// Rental Items → Export CSV gives the items on screen, whatever is filtered.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);

test('the export has the same items as the filtered list', async ({ page }) => {
  const s = `${Date.now()}`;
  const b2 = await api(page, 'POST', '/branches', { name: `Export Yard ${s}` });
  const make = (k, extra) => api(page, 'POST', '/products', { sku: `REX-${k}-${s}`, name: `Export ${k} ${s}`, is_rental: 1, rental_rate: 5, stock_qty: 1, ...extra });
  await make('EQ1', { branch_id: 1, rental_classification: 'equipment' });
  await make('EQ2', { branch_id: b2.id, rental_classification: 'equipment' });
  await make('TL2', { branch_id: b2.id, rental_classification: 'tool' });
  await make('ACC', { is_accessory: 1, branch_stock: [{ branch_id: 1, stock_qty: 4 }, { branch_id: b2.id, stock_qty: 7 }] });

  await page.evaluate(() => App.renderRentalItems());
  await expect(page.locator('#ri-tbody')).toBeVisible();
  const exported = async () => {
    const [dl] = await Promise.all([page.waitForEvent('download'), page.evaluate(() => App.exportRentalItemsCsv())]);
    const [head, ...lines] = fs.readFileSync(await dl.path(), 'utf8').split('\r\n').map(l => l.split(','));
    return lines.map(l => ({ sku: l[0], branch: l[head.indexOf('branch_name')], qty: l[head.indexOf('stock_qty')] }));
  };
  const check = async ({ search = '', branch = '', type = '', cls = '' }, keys) => {
    await page.evaluate(f => {
      document.getElementById('ri-search').value = f.search;
      document.getElementById('ri-branch-filter').value = f.branch;
      document.getElementById('ri-type-filter').value = f.type;
      document.getElementById('ri-class-filter').value = f.cls;
      App._filterRentalItemsTable();
    }, { search, branch: String(branch), type, cls });
    const rows = await exported();
    const shown = await page.evaluate(() => App._riTable.rows.map(p => p.sku));
    expect([...new Set(rows.map(r => r.sku))].sort()).toEqual([...shown].sort());
    if (keys) expect(shown.sort()).toEqual(keys.map(k => `REX-${k}-${s}`).sort());
    return rows;
  };

  await check({});
  await check({ branch: 'unassigned' });
  await check({ type: 'accessory' });
  expect(await check({ search: ` rex-acc-${s} ` }, ['ACC'])).toHaveLength(2);
  await check({ search: `EXPORT eq1 ${s}` }, ['EQ1']);
  await check({ search: s, type: 'item' }, ['EQ1', 'EQ2', 'TL2']);
  await check({ branch: b2.id, type: 'item', cls: 'equipment' }, ['EQ2']);
  const atYard = await check({ branch: b2.id }, ['EQ2', 'TL2', 'ACC']);
  expect(atYard.filter(r => r.sku.includes('ACC'))).toEqual([{ sku: `REX-ACC-${s}`, branch: `Export Yard ${s}`, qty: '7' }]);
});
