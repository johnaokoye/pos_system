import { test, expect } from './fixtures.js';
import { approveConsOrder } from './consignment-order-approval.js';

// Items added to an approved consignment agreement: same terms, each with its
// unit, agreed cost and start date; they wait for Finance (someone other than
// whoever added them, with a signature), then are ordered and received like
// the original items. A turned-down item can be put forward again.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const apiErr = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => null, e => e.message), [method, url, data]);
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

async function login(page, username, password = 'pw-123456') {
  await page.goto('about:blank');
  await page.context().clearCookies();
  await page.goto('/');
  await page.fill('#login-user', username);
  await page.fill('#login-pass', password);
  await page.click('button.login-btn');
  await page.waitForFunction(() => App.currentUser && document.querySelector('#content').innerHTML.length > 0);
}

test('an approved agreement takes more items, which can then be ordered and received', async ({ page }) => {
  const s = `${Date.now()}`;
  const [main] = (await api(page, 'GET', '/branches')).filter(b => b.active !== 0);
  if (!(await api(page, 'GET', '/consignment/status')).go_live) await api(page, 'POST', '/consignment/go-live', { confirm: 'START' });
  const admin = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Administrator');
  const approver = `cai${s}`;
  await api(page, 'POST', '/employees', { first_name: 'Add', last_name: 'Approver', username: approver, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: admin.id, active: 1 });
  const mk = n => api(page, 'POST', '/products', { name: `${n} ${s}`, sku: `${n.slice(0, 3).toUpperCase()}${s}`, price: 500, cost: 300, tax_rate: 0, stock_qty: 0, active: 1 });
  const first = await mk('Grout');
  const added = await mk('Trowel');
  const later = await mk('Spacer');
  const sup = await api(page, 'POST', '/suppliers', { name: `Add Items Supplier ${s}` });
  const today = await page.evaluate(() => App._storeDay(new Date()));

  const agr = await api(page, 'POST', '/consignment/agreements', { supplier_id: sup.id, start_date: today, ownership_terms: "Supplier's until sold", items: [{ product_id: first.id, cost: 250 }], submit: true });
  // Not until it's approved: a submitted agreement is waiting on Finance.
  expect(await apiErr(page, 'POST', `/consignment/agreements/${agr.id}/items`, { items: [{ product_id: added.id, cost: 200 }] })).toContain("once it's approved");

  await login(page, approver);
  await api(page, 'POST', `/consignment/agreements/${agr.id}/finance`, { revenue_treatment: 'principal', output_gct_treatment: 'Standard' });
  await api(page, 'POST', `/consignment/agreements/${agr.id}/approve`, { signature: SIG });
  await login(page, 'admin', '123456');

  // Refused: already on it, a cost before the agreement starts, no cost.
  expect(await apiErr(page, 'POST', `/consignment/agreements/${agr.id}/items`, { items: [{ product_id: first.id, cost: 1 }] })).toContain('already on');
  expect(await apiErr(page, 'POST', `/consignment/agreements/${agr.id}/items`, { items: [{ product_id: added.id, cost: 200 }], effective_from: '2000-01-01' })).toContain("can't start before");
  expect(await apiErr(page, 'POST', `/consignment/agreements/${agr.id}/items`, { items: [{ product_id: added.id }] })).toContain('agreed cost');

  // Through the screen: + Add Items on the agreement view.
  await page.evaluate(id => App.viewConsAgreement(id), agr.id);
  await page.getByRole('button', { name: '+ Add Items' }).click();
  await expect(page.locator('.modal-title')).toHaveText(`Add Items to ${agr.agreement_number}`);
  // The item already on it isn't offered.
  expect(await page.locator('.ca-prod').first().locator(`option[value="${first.id}"]`).count()).toBe(0);
  await page.locator('.ca-prod').first().evaluate((el, id) => { el.value = String(id); el.dispatchEvent(new Event('change')); }, added.id);
  await page.locator('.ca-cost').first().fill('200');
  await page.getByRole('button', { name: 'Send to Finance' }).click();
  await expect(page.locator('.modal-title')).toHaveText(`Consignment Agreement ${agr.agreement_number}`);
  await expect(page.locator('.modal')).toContainText(`Trowel ${s}`);
  await expect(page.locator('.modal')).toContainText('AWAITING FINANCE');
  await expect(page.locator('.modal')).toContainText('you added it');

  let full = await api(page, 'GET', `/consignment/agreements/${agr.id}`);
  let line = full.items.find(i => i.product_id === added.id);
  expect(line).toMatchObject({ active: 0, approval_status: 'pending', current_unit_cost: 200, added_by_name: expect.any(String) });
  expect(line.costs[0].effective_from).toBe(today);
  expect(full).toMatchObject({ status: 'approved', pending_item_count: 1 });
  expect((await api(page, 'GET', '/consignment/agreements?pending_items=1')).map(r => r.id)).toContain(agr.id);

  // Waiting: can't be ordered, have its cost changed, or be approved by whoever added it.
  expect(await apiErr(page, 'POST', '/consignment/orders', { agreement_id: agr.id, branch_id: main.id, items: [{ product_id: added.id, quantity: 1 }] })).toContain('waiting for Finance');
  expect(await apiErr(page, 'POST', `/consignment/agreements/${agr.id}/costs`, { product_id: added.id, cost: 1, effective_from: today })).toContain('waiting for Finance');
  expect(await apiErr(page, 'POST', `/consignment/agreements/${agr.id}/items`, { items: [{ product_id: added.id, cost: 1 }] })).toContain('already waiting');
  expect(await apiErr(page, 'POST', `/consignment/agreements/${agr.id}/items/approve`, { signature: SIG })).toContain('someone else has to approve');

  // Finance (another person) approves it on the screen, with a signature.
  await login(page, approver);
  await page.evaluate(id => App.viewConsAgreement(id), agr.id);
  await expect(page.locator('.cai-pick')).toHaveCount(1);
  expect(await apiErr(page, 'POST', `/consignment/agreements/${agr.id}/items/reject`, { item_ids: [line.id] })).toContain('reason');
  await api(page, 'POST', `/consignment/agreements/${agr.id}/items/approve`, { item_ids: [line.id], signature: SIG });
  await login(page, 'admin', '123456');
  full = await api(page, 'GET', `/consignment/agreements/${agr.id}`);
  line = full.items.find(i => i.product_id === added.id);
  expect(line).toMatchObject({ active: 1, approval_status: 'approved', item_approved_by_name: 'Add Approver' });
  expect(full.pending_item_count).toBe(0);

  // Ordered and received like any item on the agreement.
  const o = await approveConsOrder(page, await api(page, 'POST', '/consignment/orders', { agreement_id: agr.id, branch_id: main.id, items: [{ product_id: added.id, quantity: 4 }] }));
  expect(o.items[0]).toMatchObject({ product_id: added.id, quantity_ordered: 4 });
  const g = await api(page, 'POST', `/consignment/orders/${o.id}/grns`, { delivery_note_number: `DN${s}`, items: [{ order_item_id: o.items[0].id, quantity: 4 }] });
  await api(page, 'POST', `/consignment/grns/${g.id}/approve`, {});
  const stock = await api(page, 'GET', `/consignment/stock?agreement_id=${agr.id}`);
  const rows = (stock.rows || stock).filter(r => r.product_id === added.id);
  expect(rows.reduce((t, r) => t + Number(r.qty ?? r.qty_on_hand ?? 0), 0)).toBe(4);

  // Turned down, then put forward again.
  await api(page, 'POST', `/consignment/agreements/${agr.id}/items`, { items: [{ product_id: later.id, cost: 30 }] });
  await login(page, approver);
  await api(page, 'POST', `/consignment/agreements/${agr.id}/items/reject`, { reason: 'Not this one yet' });
  await login(page, 'admin', '123456');
  full = await api(page, 'GET', `/consignment/agreements/${agr.id}`);
  expect(full.items.find(i => i.product_id === later.id)).toMatchObject({ active: 0, approval_status: 'rejected', rejection_reason: 'Not this one yet' });
  full = await api(page, 'POST', `/consignment/agreements/${agr.id}/items`, { items: [{ product_id: later.id, cost: 35 }] });
  expect(full.items.find(i => i.product_id === later.id)).toMatchObject({ approval_status: 'pending', current_unit_cost: 35 });
  await login(page, approver);
  await api(page, 'POST', `/consignment/agreements/${agr.id}/items/reject`, { reason: 'Still no' });
  await login(page, 'admin', '123456');

  // Not on a second agreement with the same supplier.
  const agr2 = await api(page, 'POST', '/consignment/agreements', { supplier_id: sup.id, start_date: today, ownership_terms: 'x', items: [{ product_id: later.id, cost: 10 }], submit: true });
  await login(page, approver);
  await api(page, 'POST', `/consignment/agreements/${agr2.id}/finance`, { revenue_treatment: 'principal', output_gct_treatment: 'Standard' });
  await api(page, 'POST', `/consignment/agreements/${agr2.id}/approve`, { signature: SIG });
  await login(page, 'admin', '123456');
  expect(await apiErr(page, 'POST', `/consignment/agreements/${agr2.id}/items`, { items: [{ product_id: added.id, cost: 1 }] })).toContain(`already on ${agr.agreement_number}`);

  // Not once ended.
  await api(page, 'POST', `/consignment/agreements/${agr2.id}/end`, {});
  expect(await apiErr(page, 'POST', `/consignment/agreements/${agr2.id}/items`, { items: [{ product_id: first.id, cost: 1 }] })).toContain('ended');
});
