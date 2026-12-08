import { test, expect } from './fixtures.js';

// Special Project rental lines from another location (owner's request,
// 2026-12-08; quotation_items.rental_branch_id): any active store or the
// rental yard. The hold is made there; the project is still billed at its own
// branch. The item search lists the line's location: free items first,
// accessories last, the whole list to scroll.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('a Special Project rental line can come from the rental yard, held there and billed at the project branch', async ({ page }) => {
  const s = `${Date.now()}`;
  const home = await page.evaluate(() => App.currentUser.default_branch_id || 1);
  const yard = await api(page, 'POST', '/branches', { name: `SP Yard ${s}` });
  await api(page, 'PUT', `/branches/${yard.id}`, { ...(await api(page, 'GET', `/branches/${yard.id}`)), is_rental_yard: 1 });
  const wh = await api(page, 'POST', '/branches', { name: `SP Warehouse ${s}` });
  await api(page, 'PUT', `/branches/${wh.id}`, { ...(await api(page, 'GET', `/branches/${wh.id}`)), is_warehouse: 1 });

  const mk = (n, branch, extra = {}) => api(page, 'POST', '/products', { sku: `SPL${n}-${s}`, name: `Loc ${n} ${s}`, is_rental: 1, rental_rate: 40, branch_id: branch, stock_qty: 2, ...extra });
  const lift = await mk('Lift', yard.id);
  const mixer = await mk('Mixer', home);
  const hose = await mk('Hose', home, { is_accessory: 1 });

  const avail = await api(page, 'GET', `/quotations/rental-availability?branch_id=${yard.id}`);
  expect(avail.branches.map(b => b.id)).toContain(yard.id);
  expect(avail.branches.map(b => b.id)).not.toContain(wh.id);
  expect(avail.items.find(i => i.product_id === lift.id)).toMatchObject({ on_hand: 2, available: 2 });

  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Loc', last_name: `Renter ${s}`, phone: `873${s.slice(-7)}`, customer_type: 'cash', is_rental_customer: '1', rental_preapproved: '1' }] });
  const customer = (await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(`Renter ${s}`)}`))[0];
  const day = n => page.evaluate(k => App._storeDay(new Date(Date.now() + k * 86400000)), n);
  const line = (p, branch) => ({ product_id: p.id, product_name: p.name, quantity: 1, unit_price: 300, is_rental_line: 1, rental_start: '', rental_end: '', rental_branch_id: branch });
  const [start, end] = [await day(1), await day(4)];
  const withDates = l => ({ ...l, rental_start: start, rental_end: end });

  // Not from a warehouse.
  expect(await attempt(page, 'POST', '/quotations', { quote_type: 'special_project', employee_id: 1, branch_id: home, customer_id: customer.id, items: [withDates(line(lift, wh.id))] })).toMatch(/warehouse/);

  const project = await api(page, 'POST', '/quotations', { quote_type: 'special_project', employee_id: 1, branch_id: home, customer_id: customer.id, items: [withDates(line(lift, yard.id)), withDates(line(mixer, null))] });
  const full = await api(page, 'GET', `/quotations/${project.id}`);
  expect(full.items.find(i => i.product_id === lift.id)).toMatchObject({ rental_branch_id: yard.id, rental_branch_name: `SP Yard ${s}` });
  expect(full.items.find(i => i.product_id === mixer.id).rental_branch_id).toBeNull();

  await api(page, 'PATCH', `/quotations/${project.id}/submit-for-approval`, {});
  await api(page, 'PATCH', `/quotations/${project.id}/approve`, { signature: SIG });
  const held = await api(page, 'GET', `/quotations/${project.id}`);
  const liftRa = await api(page, 'GET', `/rentals/agreements/${held.items.find(i => i.product_id === lift.id).rental_agreement_id}`);
  const mixerRa = await api(page, 'GET', `/rentals/agreements/${held.items.find(i => i.product_id === mixer.id).rental_agreement_id}`);
  expect([liftRa.branch_id, liftRa.billing_branch_id]).toEqual([yard.id, home]);
  expect([mixerRa.branch_id, mixerRa.billing_branch_id]).toEqual([home, home]);
  expect((await api(page, 'GET', `/quotations/rental-availability?branch_id=${yard.id}`)).items.find(i => i.product_id === lift.id)).toMatchObject({ held: 1, available: 1 });

  // On screen: the line's Location box, and the item list for that location.
  await page.evaluate(() => App.showSection('special-projects'));
  await page.evaluate(() => App.showQuoteForm(null, 'special_project'));
  if (await page.locator('#qt-branch').isEnabled()) await page.locator('#qt-branch').selectOption(String(home));
  await page.locator('#qt-add-rental-item-btn').click();
  const loc = page.locator('[id^="qti-rbranch-"]').first();
  await expect(loc.locator(`option[value="${yard.id}"]`)).toHaveText(`SP Yard ${s} (yard)`);
  await expect(loc.locator(`option[value="${wh.id}"]`)).toHaveCount(0);
  await expect(loc).toHaveValue(String(home));
  const search = page.locator('[id^="qti-rprod-search-"]').first();
  const dd = page.locator('[id^="qti-rprod-dd-"]').first();
  await search.fill(s);
  // At the project branch: the mixer is free there, the hose is an accessory
  // (last), the lift is kept only at the yard.
  await expect(dd.locator('div[style*="sticky"]').first()).toBeVisible();
  const heads = await dd.locator('div[style*="sticky"]').allTextContents();
  expect(heads[0]).toMatch(/^Available at/);
  expect(heads[heads.length - 1]).toMatch(/^Accessories/);
  expect(heads.some(h => /^Not kept at/.test(h))).toBe(true);
  await expect(dd).toContainText(hose.name);
  // Switch the line to the yard: the lift is available there.
  await loc.selectOption(String(yard.id));
  await search.fill(`Lift ${s}`);
  await expect(dd.locator('div[style*="sticky"]').first()).toHaveText(`Available at SP Yard ${s} (1)`);
  await dd.locator('.nav-item', { hasText: lift.name }).click();
  await expect(page.locator('[id^="qti-rinfo-"]').first()).toContainText(`available at SP Yard ${s} now`);
  await expect(page.locator('[id^="qti-rinfo-"]').first()).toContainText('billed on the project at its own branch');
});
