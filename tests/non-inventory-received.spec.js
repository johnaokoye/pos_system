import { test, expect } from './fixtures.js';

// Retail Inventory → Non-Inventory Items → Received on Purchase Orders:
// typed-in / internal-use lines received on a PO that were never added to
// inventory, with the department whose purchase request asked for them.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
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

test('received typed-in PO lines are listed with the ordering department', async ({ page }) => {
  const s = `${Date.now()}`;
  const dept = `IT ${s}`;
  const groups = await api(page, 'GET', '/security-groups');
  const approver = `nir${s}`;
  await api(page, 'POST', '/employees', { first_name: 'Nir', last_name: 'Approver', username: approver, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: groups.find(g => g.name === 'Administrator').id, active: 1 });
  const sup = await api(page, 'POST', '/suppliers', { name: `NI Supplier ${s}` });

  const pr = await api(page, 'POST', '/purchase-requests', { branch_id: 1, department: dept, supplier_id: sup.id, items: [
    { product_name: `USB Mouse ${s}`, quantity: 6, unit_cost: 1500, item_type: 'internal', tax_exempt: 1 },
    { product_name: `Keyboard ${s}`, quantity: 2, unit_cost: 3000, item_type: 'internal', tax_exempt: 1 },
  ] });
  await api(page, 'PATCH', `/purchase-requests/${pr.id}/status`, { status: 'submitted' });
  await api(page, 'PATCH', `/purchase-requests/${pr.id}/status`, { status: 'approved', signature: SIG });
  const conv = await api(page, 'POST', `/purchase-requests/${pr.id}/convert`, { supplier_id: sup.id });
  const poId = conv.id || conv.po_id;
  await api(page, 'PATCH', `/purchase-orders/${poId}/status`, { status: 'sent' });
  await login(page, approver);
  await api(page, 'PATCH', `/purchase-orders/${poId}/approve`, { signature: SIG });
  await login(page, 'admin', '123456');
  const po = await api(page, 'GET', `/purchase-orders/${poId}`);
  const mouse = po.items.find(i => i.product_name === `USB Mouse ${s}`);
  expect(mouse.product_id).toBeNull();
  // Only the mouse arrives so far: the keyboard isn't listed.
  await api(page, 'PATCH', `/purchase-orders/${poId}/receive`, { items: [{ item_id: mouse.id, quantity_received: 6 }] });

  const rows = await api(page, 'GET', `/products/non-inventory-received?q=${encodeURIComponent(s)}`);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ product_name: `USB Mouse ${s}`, department: dept, po_number: po.po_number, pr_number: pr.pr_number, quantity_received: 6, supplier_name: `NI Supplier ${s}` });
  expect(rows[0].received_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  // Searching by department finds it too.
  expect((await api(page, 'GET', `/products/non-inventory-received?q=${encodeURIComponent(dept)}`)).map(r => r.id)).toEqual([mouse.id]);

  // On the Non-Inventory Items tab.
  await page.evaluate(() => App.showSection('inventory'));
  await page.evaluate(() => App.renderInventory('non-inventory'));
  const wrap = page.locator('#noninv-received-wrap');
  await expect(wrap).toContainText(`USB Mouse ${s}`);
  await page.fill('#noninv-search', s);
  await expect(wrap.locator('tbody tr')).toHaveCount(1);
  const row = wrap.locator('tbody tr').first();
  await expect(row).toContainText(dept);
  await expect(row).toContainText(po.po_number);
  await expect(row).toContainText('6 Each');
  await expect(wrap).not.toContainText(`Keyboard ${s}`);
});
