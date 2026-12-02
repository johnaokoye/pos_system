import { test, expect } from './fixtures.js';
import { approveConsOrder } from './consignment-order-approval.js';

// Correct Agreed Costs (Finance): when the supplier's recommended selling
// prices were entered as the agreed costs, they're corrected in place while
// nothing has been priced at them — optionally becoming the shelf prices —
// and logged. Once an item is sold at its cost (or a period is reconciled),
// it can't be corrected any more.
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

test('agreed costs entered as selling prices are corrected in place until something is priced at them', async ({ page }) => {
  const s = `${Date.now()}`;
  const [main] = (await api(page, 'GET', '/branches')).filter(b => b.active !== 0);
  if (!(await api(page, 'GET', '/consignment/status')).go_live) await api(page, 'POST', '/consignment/go-live', { confirm: 'START' });
  const groups = await api(page, 'GET', '/security-groups');
  const approver = `cx${s}`;
  await api(page, 'POST', '/employees', { first_name: 'Fix', last_name: 'Approver', username: approver, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: groups.find(g => g.name === 'Administrator').id, active: 1 });

  const today = await page.evaluate(() => App._storeDay(new Date()));
  const start = addDays(today, -20); // fortnightly: period 1 has ended
  const caseUnit = await api(page, 'POST', '/units', { name: `Box${s}`, abbreviation: 'bx' });
  const drill = await api(page, 'POST', '/products', { name: `RRP Drill ${s}`, sku: `RD${s}`, price: 500, cost: 0, tax_rate: 0, stock_qty: 0, active: 1 });
  const bits = await api(page, 'POST', '/products', { name: `RRP Bits ${s}`, sku: `RB${s}`, price: 100, cost: 0, tax_rate: 0, stock_qty: 0, active: 1, units: [{ unit_id: caseUnit.id, factor: 10, price: 900 }] });
  const sup = await api(page, 'POST', '/suppliers', { name: `RRP Supplier ${s}` });
  // The supplier's selling prices went in as costs: 1,000 a drill, 1,200 a box of bits.
  const agr = await api(page, 'POST', '/consignment/agreements', { supplier_id: sup.id, start_date: start, ownership_terms: "Supplier's until sold", settlement_frequency: 'fortnightly', submit: true,
    items: [{ product_id: drill.id, cost: 1000 }, { product_id: bits.id, uom_id: caseUnit.id, cost: 1200 }] });
  await login(page, approver);
  await api(page, 'POST', `/consignment/agreements/${agr.id}/finance`, { revenue_treatment: 'principal', output_gct_treatment: 'Standard' });
  await api(page, 'POST', `/consignment/agreements/${agr.id}/approve`, { signature: SIG });
  await login(page, 'admin', '123456');

  // Drills received (a supplier-owned lot at the wrong cost).
  const o = await approveConsOrder(page, await api(page, 'POST', '/consignment/orders', { agreement_id: agr.id, branch_id: main.id, items: [{ product_id: drill.id, quantity: 4 }] }));
  const g = await api(page, 'POST', `/consignment/orders/${o.id}/grns`, { delivery_note_number: `DN${s}`, items: [{ order_item_id: o.items[0].id, quantity: 4 }] });
  await api(page, 'POST', `/consignment/grns/${g.id}/approve`, {});

  let full = await api(page, 'GET', `/consignment/agreements/${agr.id}`);
  expect(full.can_correct_costs).toBe(true);
  expect(full.items.every(i => !i.cost_correction_blocked)).toBe(true);
  const costOf = (f, pid) => f.items.find(i => i.product_id === pid).costs[0];

  // Refused: no reason; an unchanged figure only.
  expect(await attempt(page, 'POST', `/consignment/agreements/${agr.id}/correct-costs`, { lines: [{ cost_id: costOf(full, drill.id).id, cost: 700 }] })).toContain('reason');
  expect(await attempt(page, 'POST', `/consignment/agreements/${agr.id}/correct-costs`, { reason: 'x', lines: [{ cost_id: costOf(full, drill.id).id, cost: 1000 }] })).toContain('None of the costs');

  // Through the screen: fill every line at 30% off, keep the old figures as shelf prices.
  await page.evaluate(id => App.viewConsAgreement(id), agr.id);
  await page.getByRole('button', { name: 'Correct Agreed Costs' }).click();
  await page.fill('#cc-pct', '30');
  await page.getByRole('button', { name: 'Fill', exact: true }).click();
  await expect(page.locator(`.cc-cost[data-cost-id="${costOf(full, bits.id).id}"]`)).toHaveValue('840.00');
  await page.check('#cc-shelf');
  await page.fill('#cc-reason', "Supplier's recommended selling prices were entered as costs");
  page.once('dialog', d => d.accept());
  await page.getByRole('button', { name: 'Correct Costs' }).click();
  await expect(page.locator('.modal')).toContainText('corrected from');

  full = await api(page, 'GET', `/consignment/agreements/${agr.id}`);
  const d = full.items.find(i => i.product_id === drill.id), b = full.items.find(i => i.product_id === bits.id);
  expect(d.current_unit_cost).toBe(700);
  expect(b.current_unit_cost).toBe(840);
  expect(b.current_cost).toBeCloseTo(84, 4);
  expect(d.costs).toHaveLength(1); // corrected in place, not a new version
  expect(d.cost_corrections[0]).toMatchObject({ old_unit_cost: 1000, new_unit_cost: 700, price_set: 1000, reason: "Supplier's recommended selling prices were entered as costs" });
  expect(d.cost_corrections[0].corrected_by_name).toBeTruthy();
  // Shelf prices: the drill's own price, the box price for the bits.
  expect((await api(page, 'GET', `/products/${drill.id}`)).price).toBe(1000);
  const bp = await api(page, 'GET', `/products/${bits.id}`);
  expect(bp.price).toBe(100);
  expect(bp.units.find(u => u.unit_id === caseUnit.id).price).toBe(1200);

  // A drill sold now is owed at the corrected cost; after that its cost can't be corrected.
  const sale = await api(page, 'POST', '/transactions', { items: [{ product_id: drill.id, quantity: 1 }], branch_id: main.id, employee_id: 1, payment_method: 'cash', amount_tendered: 5000 });
  const allocs = await api(page, 'GET', `/consignment/allocations?transaction_id=${sale.id}`);
  const consAlloc = (allocs.allocations || allocs).find(x => x.owner === 'consignment');
  expect(consAlloc.unit_cost).toBe(700);
  full = await api(page, 'GET', `/consignment/agreements/${agr.id}`);
  expect(full.items.find(i => i.product_id === drill.id).cost_correction_blocked).toContain('priced');
  expect(full.items.find(i => i.product_id === bits.id).cost_correction_blocked).toBeNull();
  expect(await attempt(page, 'POST', `/consignment/agreements/${agr.id}/correct-costs`, { reason: 'x', lines: [{ cost_id: costOf(full, drill.id).id, cost: 650 }] })).toContain('already been sold');

  // Once a period is reconciled and approved, nothing on the agreement can be.
  await login(page, approver);
  const recon = await api(page, 'POST', '/consignment/reconciliations', { agreement_id: agr.id, period: start });
  for (const l of recon.lines.filter(x => x.line_type === 'stock')) await api(page, 'PATCH', `/consignment/reconciliations/${recon.id}/lines/${l.id}`, { physical_count: 0 });
  await api(page, 'POST', `/consignment/reconciliations/${recon.id}/approve`, { signature: SIG });
  await login(page, 'admin', '123456');
  full = await api(page, 'GET', `/consignment/agreements/${agr.id}`);
  expect(full.can_correct_costs).toBe(false);
  expect(await attempt(page, 'POST', `/consignment/agreements/${agr.id}/correct-costs`, { reason: 'x', lines: [{ cost_id: costOf(full, bits.id).id, cost: 800 }] })).toContain('has been approved');
});
