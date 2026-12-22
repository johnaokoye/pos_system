import { test, expect } from './fixtures.js';
import { request } from '@playwright/test';

// A manager signs off on a rental going out, next to the customer and security
// (owner's request, 2026-12-22; rentals_issue_authorize): PIN + signature at
// the handover, or ahead of time — which a delivery needs before a driver
// takes it.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const addPhoto = (page, id) => page.evaluate(async ([id, sig]) => {
  const fd = new FormData(); fd.append('stage', 'issue');
  fd.append('photo', await (await fetch(sig)).blob(), 'p.png');
  const r = await fetch(`/api/rentals/agreements/${id}/photos`, { method: 'POST', body: fd });
  if (!r.ok) throw new Error((await r.json()).error);
}, [id, SIG]);

test('issuing a rental needs a manager sign-off, shown on the agreement', async ({ page }) => {
  const s = `${Date.now()}`;
  const branch = (await api(page, 'GET', '/branches')).find(b => b.active !== 0 && !b.is_warehouse && !b.is_rental_yard);
  const group = (name, permissions) => api(page, 'POST', '/security-groups', { name: `${name} ${s}`, permissions });
  const managers = await group('Rental managers', { rentals_issue_authorize: true });
  const desk = await group('Rental desk', { rentals_issue: true, rentals_confirm_delivery: true });
  const person = (tag, n, g, extra = {}) => api(page, 'POST', '/employees', { first_name: tag, last_name: `Sign ${s}`, username: `${tag}${s}`.toLowerCase(), pin: `${s.slice(-6)}${n}`, password: 'pw-123456', must_change_password: 0, security_group_id: g.id, active: 1, default_branch_id: branch.id, ...extra });
  const boss = await person('Boss', 1, managers);
  await person('Clerk', 2, desk);
  const guard = await person('Guard', 3, desk, { is_security: 1 });
  const driver = await person('Driver', 4, desk, { is_driver: 1 });
  const bossPin = `${s.slice(-6)}1`;

  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Sign', last_name: `Renter ${s}`, phone: `876${s.slice(-7)}`, customer_type: 'cash', is_rental_customer: '1', rental_preapproved: '1' }] });
  const customer = (await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(`Renter ${s}`)}`))[0];
  const item = await api(page, 'POST', '/products', { sku: `SGN-${s}`, name: `Sign Saw ${s}`, is_rental: 1, rental_rate: 40, branch_id: branch.id, stock_qty: 4 });
  const due = await page.evaluate(() => App._storeDay(new Date(Date.now() + 2 * 86400000)));
  const mk = async extra => {
    const a = await api(page, 'POST', '/rentals/agreements', { customer_id: customer.id, branch_id: branch.id, due_date: due, items: [{ product_id: item.id, quantity: 1 }], ...extra });
    await api(page, 'PATCH', `/rentals/agreements/${a.id}/checkout`, { payment_method: 'cash', amount_tendered: 100000 });
    await addPhoto(page, a.id);
    return a;
  };

  // At the counter: a manager's PIN, and their signature.
  const a = await mk({});
  const body = extra => ({ security_employee_id: guard.id, customer_signature: SIG, security_signature: SIG, ...extra });
  const issue = `/rentals/agreements/${a.id}/issue`;
  expect(await attempt(page, 'PATCH', issue, body())).toMatch(/manager must sign off/);
  expect(await attempt(page, 'PATCH', issue, body({ manager_pin: `${s.slice(-6)}2` }))).toMatch(/isn't a manager/);
  expect(await attempt(page, 'PATCH', issue, body({ manager_pin: bossPin }))).toMatch(/no saved signature/);
  expect((await api(page, 'GET', `/rentals/agreements/${a.id}`)).status).toBe('awaiting_issue');
  await api(page, 'PATCH', issue, body({ manager_pin: bossPin, manager_signature: SIG }));
  const full = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  expect(full).toMatchObject({ status: 'active', issue_manager_id: boss.id, issue_manager_name: `Boss Sign ${s}` });
  expect(full.issue_manager_signature).toBeTruthy();
  await page.evaluate(id => App.viewRentalAgreement(id), a.id);
  await expect(page.locator('.modal-body')).toContainText(`Manager: Boss Sign ${s}`);
  // Signed, so the printed agreement has no blank manager line.
  expect(await page.evaluate(() => App._invoiceSignatureLinesHtml(true, true))).toBe('');
  expect(await page.evaluate(() => App._invoiceSignatureLinesHtml(true, false))).toContain('Manager Signature');
  await page.evaluate(() => App.closeModal());

  // A delivery: no driver takes it until a manager has signed.
  const d = await mk({ delivery_required: true, delivery_cost: 10, delivery_address: '1 Test Road' });
  const as = async username => {
    const ctx = await request.newContext({ baseURL: new URL(page.url()).origin });
    await ctx.post('/api/employees/login', { data: { username, password: 'pw-123456' } });
    return async (method, url, data) => { const r = await ctx.fetch(`/api${url}`, { method, data }); return r.json(); };
  };
  const asDriver = await as(driver.username);
  expect((await asDriver('PATCH', `/rentals/agreements/${d.id}/manager-signoff`, { signature: SIG })).error).toMatch(/permission/i);
  // Security first (signed on the agreement directly: the guard screen has its own test).
  const asGuard = await as((await person('Gate', 5, await group('Gate', { rentals_security_signoff: true }), { is_security: 1 })).username);
  expect((await asGuard('PATCH', `/rentals/agreements/${d.id}/security-signoff`, { security_signature: SIG })).error).toBeUndefined();
  expect((await asDriver('PATCH', `/rentals/agreements/${d.id}/claim-delivery`, { driver_signature: SIG })).error).toMatch(/manager must sign off/);

  // Signed ahead from the rental with the saved signature, then not asked again.
  await page.evaluate(() => App.showSection('rentals'));
  await page.evaluate(id => App.viewRentalAgreement(id), d.id);
  await page.locator('.modal-footer button', { hasText: 'Manager Sign-Off' }).click();
  await page.locator('#approval-btn').click();
  await expect.poll(async () => !!(await api(page, 'GET', `/rentals/agreements/${d.id}`)).issue_manager_confirmed_at).toBe(true);
  await page.evaluate(id => App.showIssueRentalModal(id), d.id);
  await expect(page.locator('.modal-body')).toContainText('signed off as manager');
  await expect(page.locator('#ri-manager-pin')).toHaveCount(0);
  expect((await asDriver('PATCH', `/rentals/agreements/${d.id}/claim-delivery`, { driver_signature: SIG })).error).toBeUndefined();
  expect((await asDriver('PATCH', `/rentals/agreements/${d.id}/issue`, { customer_name: 'Pat', customer_signature: SIG })).error).toBeUndefined();
  expect((await api(page, 'GET', `/rentals/agreements/${d.id}`)).status).toBe('active');
});
