import { test, expect } from './fixtures.js';

// Agreed costs on an approved agreement: a version that hasn't taken effect
// yet can be corrected or removed (nothing has been priced at it); one in
// effect can't — a change is a new version. No cost may start on or before the
// end of a reconciled (locked) period, since it would run into that period.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const addDays = (day, n) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

async function login(page, username, password = 'pw-123456') {
  await page.goto('about:blank');
  await page.context().clearCookies();
  await page.goto('/');
  await page.fill('#login-user', username);
  await page.fill('#login-pass', password);
  await page.click('button.login-btn');
  await page.waitForFunction(() => App.currentUser && document.querySelector('#content').innerHTML.length > 0);
}

test('future costs can be corrected or removed; no cost starts inside a locked period', async ({ page }) => {
  const s = `${Date.now()}`;
  if (!(await api(page, 'GET', '/consignment/status')).go_live) await api(page, 'POST', '/consignment/go-live', { confirm: 'START' });
  const groups = await api(page, 'GET', '/security-groups');
  const approver = `cc${s}`;
  await api(page, 'POST', '/employees', { first_name: 'Cost', last_name: 'Approver', username: approver, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: groups.find(g => g.name === 'Administrator').id, active: 1 });

  const today = await page.evaluate(() => App._storeDay(new Date()));
  const start = addDays(today, -20); // period 1 = start..start+13, ended
  const item = await api(page, 'POST', '/products', { name: `Cost Fix Item ${s}`, sku: `CF${s}`, price: 250, cost: 60, tax_rate: 0, stock_qty: 0, active: 1 });
  const sup = await api(page, 'POST', '/suppliers', { name: `Cost Fix Supplier ${s}` });
  const agr = await api(page, 'POST', '/consignment/agreements', { supplier_id: sup.id, start_date: start, ownership_terms: "Supplier's until sold", settlement_frequency: 'fortnightly', items: [{ product_id: item.id, cost: 100 }], submit: true });
  await login(page, approver);
  await api(page, 'POST', `/consignment/agreements/${agr.id}/finance`, { revenue_treatment: 'principal', output_gct_treatment: 'Standard' });
  await api(page, 'POST', `/consignment/agreements/${agr.id}/approve`, { signature: SIG });

  // Lock period 1.
  const recon = await api(page, 'POST', '/consignment/reconciliations', { agreement_id: agr.id, period: start });
  for (const l of recon.lines.filter(x => x.line_type === 'stock')) await api(page, 'PATCH', `/consignment/reconciliations/${recon.id}/lines/${l.id}`, { physical_count: 0 });
  await api(page, 'POST', `/consignment/reconciliations/${recon.id}/approve`, { signature: SIG });
  await login(page, 'admin', '123456');

  let full = await api(page, 'GET', `/consignment/agreements/${agr.id}`);
  expect(full.costs_locked_through).toBe(addDays(start, 13));
  expect(full.costs_earliest_from).toBe(addDays(start, 14));

  // Backdating into (or before the end of) the locked period is refused; the day after is fine.
  expect(await attempt(page, 'POST', `/consignment/agreements/${agr.id}/costs`, { product_id: item.id, cost: 90, effective_from: addDays(start, 5) })).toContain('locked');
  expect(await attempt(page, 'POST', `/consignment/agreements/${agr.id}/costs`, { product_id: item.id, cost: 90, effective_from: addDays(start, 13) })).toContain('locked');
  full = await api(page, 'POST', `/consignment/agreements/${agr.id}/costs`, { product_id: item.id, cost: 95, effective_from: addDays(start, 14) });

  // A future cost: corrected (cost + date), then removed.
  full = await api(page, 'POST', `/consignment/agreements/${agr.id}/costs`, { product_id: item.id, cost: 1200, effective_from: addDays(today, 10) });
  let future = full.items[0].costs.find(c => c.effective_from === addDays(today, 10));
  expect(future).toMatchObject({ not_started: true, unit_cost: 1200 });
  full = await api(page, 'PATCH', `/consignment/agreements/${agr.id}/costs/${future.id}`, { cost: 120, effective_from: addDays(today, 12) });
  future = full.items[0].costs.find(c => c.id === future.id);
  expect(future).toMatchObject({ cost: 120, effective_from: addDays(today, 12), not_started: true });
  expect(future.updated_by_name).toBeTruthy();
  expect(await attempt(page, 'PATCH', `/consignment/agreements/${agr.id}/costs/${future.id}`, { effective_from: today })).toContain('after today');
  expect(await attempt(page, 'PATCH', `/consignment/agreements/${agr.id}/costs/${future.id}`, { cost: '' })).toContain('Enter the agreed cost');

  // Costs in effect stay as they are.
  const inEffect = full.items[0].costs.find(c => c.effective_from === addDays(start, 14));
  expect(inEffect.not_started).toBe(false);
  expect(await attempt(page, 'PATCH', `/consignment/agreements/${agr.id}/costs/${inEffect.id}`, { cost: 1 })).toContain('took effect');
  expect(await attempt(page, 'DELETE', `/consignment/agreements/${agr.id}/costs/${inEffect.id}`)).toContain('took effect');
  expect(full.items[0].current_unit_cost).toBe(95);

  // The screen marks it and offers Edit / Remove only on the future one.
  await page.evaluate(id => App.viewConsAgreement(id), agr.id);
  const modal = page.locator('.modal');
  await expect(modal).toContainText('(not started)');
  await expect(modal).toContainText('corrected');
  await expect(modal).toContainText('Reconciled and locked through');
  await expect(modal.getByRole('link', { name: 'Edit' })).toHaveCount(1);
  await expect(page.locator('#cac-date')).toHaveAttribute('min', addDays(start, 14));
  page.once('dialog', d => d.accept('Supplier withdrew the increase'));
  await modal.getByRole('link', { name: 'Remove' }).click();
  await expect(modal).not.toContainText('(not started)');
  await expect(modal).toContainText('Supplier withdrew the increase');
  full = await api(page, 'GET', `/consignment/agreements/${agr.id}`);
  expect(full.items[0].costs.map(c => c.effective_from)).toEqual([addDays(start, 14), start]);
  // The removal is logged: what it was, who entered it, who removed it and why.
  expect(full.items[0].removed_costs).toHaveLength(1);
  expect(full.items[0].removed_costs[0]).toMatchObject({ cost_id: future.id, unit_cost: 120, effective_from: addDays(today, 12), reason: 'Supplier withdrew the increase' });
  expect(full.items[0].removed_costs[0].removed_by_name).toBeTruthy();
  expect(full.items[0].removed_costs[0].created_by_name).toBeTruthy();
});
