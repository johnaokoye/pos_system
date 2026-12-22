import { test, expect } from './fixtures.js';

// Tracking rental items on Special Projects (owner's request, 2026-12-08;
// lib/spRentals.js): the Rentals list's search + Special Project filter, the
// Special Projects list's Rental Items counts + filter, and the Special
// Project Rentals report.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SIG = 'data:image/png;base64,' + PNG;

test('Special Project rental items can be found and followed from Rentals, Special Projects and the report', async ({ page }) => {
  const s = `${Date.now()}`;
  const day = n => page.evaluate(k => App._storeDay(new Date(Date.now() + k * 86400000)), n);
  const [start, end] = [await day(1), await day(8)];
  const home = await page.evaluate(() => App.currentUser.default_branch_id || 1);
  const guard = await api(page, 'POST', '/employees', { first_name: 'Track', last_name: `Guard ${s}`, username: `tg${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Manager').id, active: 1, is_security: 1 });
  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Tracy', last_name: `Projects ${s}`, phone: `876${s.slice(-7)}`, customer_type: 'cash', is_rental_customer: '1', rental_preapproved: '1' }] });
  const customer = (await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(`Projects ${s}`)}`))[0];
  const mk = n => api(page, 'POST', '/products', { sku: `SPT${n}-${s}`, name: `Track ${n} ${s}`, is_rental: 1, rental_rate: 40, branch_id: home, stock_qty: 5 });
  const [mixer, saw, lift] = [await mk('Mixer'), await mk('Saw'), await mk('Lift')];
  const line = it => ({ product_id: it.id, product_name: it.name, quantity: 1, unit_price: 500, is_rental_line: 1, rental_start: start, rental_end: end });

  // Approving the project holds each rental line on its own agreement.
  const project = await api(page, 'POST', '/quotations', { quote_type: 'special_project', employee_id: 1, branch_id: home, customer_id: customer.id, items: [line(mixer), line(saw), line(lift)] });
  await api(page, 'PATCH', `/quotations/${project.id}/submit-for-approval`, {});
  await api(page, 'PATCH', `/quotations/${project.id}/approve`, { signature: SIG });
  const report = async (params = '') => api(page, 'GET', `/reports/special-project-rentals?project_id=${project.id}${params}`);
  let r = await report();
  expect(r.summary).toMatchObject({ items: 3, held: 3, out: 0, projects: 1 });
  const ra = name => r.items.find(i => i.product_name === name).agreement_id;
  const [mixerRa, sawRa, liftRa] = [ra(mixer.name), ra(saw.name), ra(lift.name)];

  // Paying the project's invoice: ready to go out.
  const full = await api(page, 'GET', `/quotations/${project.id}`);
  await api(page, 'POST', '/transactions', {
    quote_id: project.id, customer_id: customer.id, branch_id: home, employee_id: 1, payment_method: 'cash', amount_tendered: 100000,
    items: full.items.filter(i => !i.parent_item_id).map(i => ({ product_id: i.product_id, product_name: i.product_name, quantity: i.quantity, unit_price: i.unit_price, tax_rate: 0 })),
  });
  r = await report();
  expect(r.summary).toMatchObject({ ready: 3, held: 0 });

  // One goes out, one is cancelled (paid: a manager PIN).
  await page.evaluate(async ([id, b64]) => {
    const fd = new FormData(); fd.append('stage', 'issue');
    fd.append('photo', new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type: 'image/png' }), 'out.png');
    await fetch(`/api/rentals/agreements/${id}/photos`, { method: 'POST', body: fd, headers: { 'X-Pos-User': String(App.currentUser.id) } });
  }, [mixerRa, PNG]);
  await api(page, 'PATCH', `/rentals/agreements/${mixerRa}/issue`, { manager_pin: '1234', security_employee_id: guard.id, customer_signature: SIG, security_signature: SIG });
  await api(page, 'PATCH', `/rentals/agreements/${liftRa}/cancel`, { reason: 'Lift not needed after all', override_pin: '1234' });

  r = await report();
  expect(r.summary).toMatchObject({ items: 2, out: 1, ready: 1, cancelled: 0, units_out: 1 });
  const mixerRow = r.items.find(i => i.agreement_id === mixerRa);
  expect(mixerRow).toMatchObject({ state: 'out', project_number: project.quote_number, hire_start: start, hire_end: end, quoted_total: 500 });
  expect(mixerRow.issued_by).toContain('Guard');
  expect(mixerRow.out_day).toBeTruthy();
  expect((await report('&status=all')).summary).toMatchObject({ items: 3, cancelled: 1 });
  expect((await report('&status=out')).items.map(i => i.agreement_id)).toEqual([mixerRa]);
  expect((await report('&status=current')).items).toHaveLength(2);
  // Hire dates filter: the hire overlaps the range.
  expect((await report(`&start=${await day(30)}`)).items).toHaveLength(0);
  expect((await report(`&end=${await day(0)}`)).items.map(i => i.agreement_id)).toEqual([mixerRa]);
  // Search across projects by item SKU, project # or customer.
  expect((await api(page, 'GET', `/reports/special-project-rentals?q=SPTSaw-${s}`)).items.map(i => i.agreement_id)).toEqual([sawRa]);
  expect((await api(page, 'GET', `/reports/special-project-rentals?q=${encodeURIComponent(project.quote_number)}`)).summary.items).toBe(2);

  // Rentals list: search (server side) and the Special Project filter.
  const list = async params => (await api(page, 'GET', `/rentals/agreements?${params}`)).map(a => a.id);
  expect((await list(`q=${encodeURIComponent(project.quote_number)}`)).sort()).toEqual([mixerRa, sawRa, liftRa].sort());
  expect(await list(`q=SPTMixer-${s}`)).toEqual([mixerRa]);
  expect(await list(`q=${encodeURIComponent(`Projects ${s}`)}&special_project=0`)).toEqual([]);
  expect((await list(`special_project=1&view=active`))).toContain(mixerRa);
  expect((await list(`special_project=0`))).not.toContain(mixerRa);

  // Special Projects list: counts and the Rental Items filter.
  const row = async f => (await api(page, 'GET', `/quotations?quote_type=special_project&limit=500&${f}`)).find(p => p.id === project.id);
  expect(await row('')).toMatchObject({ rentals_out: 1, rentals_ready: 1, rentals_held: 0, rentals_overdue: 0, rentals_back: 0 });
  for (const f of ['rentals=any', 'rentals=out', 'rentals=to_go_out']) expect(await row(f)).toBeTruthy();
  for (const f of ['rentals=overdue', 'rentals=all_back']) expect(await row(f)).toBeFalsy();

  // On screen: the Rentals search box.
  await page.evaluate(() => App.showSection('rentals'));
  await page.evaluate(() => App.filterRentals('all'));
  await page.fill('#rental-list-q', `SPTMixer-${s}`);
  await expect(page.locator('#rental-agreements-list tbody tr')).toHaveCount(1);
  await expect(page.locator('#rental-agreements-list tbody tr')).toContainText(`SP ${project.quote_number}`);

  // The Special Projects list's Rental Items cell opens the report for that project.
  await page.evaluate(() => App.showSection('special-projects'));
  await page.fill('#sp-q', project.quote_number);
  await page.locator('#sp-q').press('Enter');
  const cell = page.locator('#sp-tbody tr', { hasText: project.quote_number }).locator('td').nth(6);
  await expect(cell).toContainText('1 out');
  await expect(cell).toContainText('1 ready to go');
  await cell.locator('a').click();
  await expect(page.locator('#rpt-modal-content')).toContainText(mixer.name);
  await expect(page.locator('#rpt-modal-content')).toContainText(saw.name);
  await expect(page.locator('#rpt-modal-content')).not.toContainText(lift.name);
  await expect(page.locator('#rpt-modal-content .stat-card').nth(1)).toContainText('1');
});
