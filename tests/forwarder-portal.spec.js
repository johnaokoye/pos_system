import { test, expect } from './fixtures.js';

// Owner's request (2026-12-23): a supplier / freight forwarder signs in, sees
// only their own POs, records what was bought, pending, unavailable or shipped,
// uploads documents and captures costs, payments, freight and fees in USD.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const err = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => null, e => e.message), [method, url, data]);
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function setup(page, s) {
  const agent = await api(page, 'POST', '/suppliers', { name: `Agent ${s}` });
  const store = await api(page, 'POST', '/suppliers', { name: `US Store ${s}` });
  const items = [];
  for (const [n, cost] of [['Drill', 50], ['Blade', 4]]) items.push(await api(page, 'POST', '/products', { sku: `${n}-${s}`, name: `${n} ${s}`, price: 9999, cost: 777, branch_id: 1, stock_qty: 0 }));
  const mkPo = async (supplier_id, approve = true) => {
    const po = await api(page, 'POST', '/purchase-orders', { supplier_id, branch_id: 1, currency: 'EUR', exchange_rate: 2, notes: 'For the supplier', internal_notes: 'SECRET margin', items: [{ product_id: items[0].id, quantity: 10, unit_cost: 50 }, { product_id: items[1].id, quantity: 4, unit_cost: 4 }] });
    if (approve) {
      await api(page, 'PATCH', `/purchase-orders/${po.id}/status`, { status: 'sent' });
      await api(page, 'PATCH', `/purchase-orders/${po.id}/approve`, { signature: SIG });
    }
    return po;
  };
  return { agent, store, mkPo };
}

async function signIn(browser, page, username) {
  const ctx = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const p = await ctx.newPage();
  p.on('dialog', d => d.accept());
  const errors = [];
  p.on('pageerror', e => errors.push(e.message));
  await p.goto('/');
  await p.fill('#login-user', username); await p.fill('#login-pass', 'pw-123456'); await p.click('button.login-btn');
  await p.locator('.nav-item.active[data-section="forwarder-orders"]').waitFor();
  return { ctx, p, errors };
}

test('a forwarder signs in and works on their own purchase orders only', async ({ page, browser }) => {
  test.setTimeout(90_000);
  const s = `${Date.now()}`;
  const { agent, store, mkPo } = await setup(page, s);
  const assigned = await mkPo(store.id), own = await mkPo(agent.id), other = await mkPo(store.id), draft = await mkPo(agent.id, false);

  // The login is made on the employee form; group, branch and PIN don't apply.
  await page.evaluate(() => App.showSection('employees'));
  await page.click('button:has-text("+ Add Employee")');
  await page.fill('#ef-first', 'Fay'); await page.fill('#ef-last', `Forwarder ${s}`); await page.fill('#ef-user', `fay${s}`);
  await page.evaluate(id => { const el = document.getElementById('ef-portal'); el.value = String(id); el.dispatchEvent(new Event('change')); }, agent.id);
  await expect(page.locator('#ef-sg')).toBeDisabled();
  await page.click('.modal button:has-text("Save")');
  await expect(page.locator('body')).toContainText('Set a login password for the supplier');
  await page.fill('#ef-password', 'pw-123456'); await page.fill('#ef-password2', 'pw-123456');
  await page.click('.modal button:has-text("Save")');
  await expect(page.locator('#emp-rows tr', { hasText: `fay${s}` })).toContainText(`Agent ${s}`);
  // Not staff: left out of the pickers, and no PIN sign-in.
  expect((await api(page, 'GET', '/employees')).some(e => e.username === `fay${s}`)).toBe(false);
  expect(await page.evaluate(async u => (await fetch('/api/employees/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, pin: '0000' }) })).status, `fay${s}`)).toBe(401);

  // Assigned on the PO.
  await page.evaluate(id => App.viewPO(id), assigned.id);
  await expect(page.locator('#po-forwarding')).toBeVisible();
  await expect(page.locator('.modal')).not.toContainText('Mark Received by Forwarder');
  await page.selectOption('#po-forwarder', String(agent.id));
  await expect.poll(async () => (await api(page, 'GET', `/purchase-orders/${assigned.id}/forwarding`)).forwarder_id).toBe(agent.id);

  const { ctx, p, errors } = await signIn(browser, page, `fay${s}`);
  expect(await p.locator('.nav-item:visible').count()).toBe(1);
  await p.evaluate(() => App.showSection('inventory'));
  expect(await p.evaluate(() => App.section)).toBe('forwarder-orders');
  await expect(p.locator('#fwd-list')).toContainText(assigned.po_number);
  await expect(p.locator('#fwd-list')).toContainText(own.po_number);
  await expect(p.locator('#fwd-list')).not.toContainText(other.po_number);
  await expect(p.locator('#fwd-list')).not.toContainText(draft.po_number);

  // The server refuses the rest, whatever the page shows.
  const status = (m, u) => p.evaluate(async ([m, u]) => (await fetch(`/api${u}`, { method: m, headers: { 'Content-Type': 'application/json' }, body: m === 'GET' ? undefined : '{}' })).status, [m, u]);
  for (const u of ['/settings', '/products', '/suppliers', '/employees', '/customers', '/purchase-orders', `/purchase-orders/${assigned.id}`, `/purchase-orders/${assigned.id}/forwarding`, `/purchase-orders/${assigned.id}/attachments`, `/email/po-pdf/${assigned.id}`, '/reports/dashboard']) expect(await status('GET', u), u).toBe(403);
  for (const id of [other.id, draft.id]) {
    expect(await status('GET', `/forwarder/orders/${id}`)).toBe(404);
    expect(await status('POST', `/forwarder/orders/${id}/status`)).toBe(404);
  }
  expect(await status('PUT', '/employees/1/change-password')).toBe(403);
  expect(await status('PUT', `/purchase-orders/${other.id}/forwarder`)).toBe(403);
  expect(await status('GET', '/FORWARDER/../settings')).not.toBe(200);
  // Nothing internal in what they're sent.
  const raw = JSON.stringify(await api(p, 'GET', `/forwarder/orders/${assigned.id}`));
  for (const x of ['SECRET', '9999', '777', 'history', 'usd_rate']) expect(raw).not.toContain(x);

  // Items: 6 of 10 drills bought at 48.50, the rest unavailable; blades outstanding.
  await p.locator('#fwd-list tr', { hasText: assigned.po_number }).getByRole('button', { name: 'Open' }).click();
  const drill = p.locator('[data-fwd-line]', { hasText: 'Drill' }), blade = p.locator('[data-fwd-line]', { hasText: 'Blade' });
  await drill.locator('.fwd-buy').fill('11');
  await p.click('#fwd-save-lines');
  await expect(p.locator('body')).toContainText('was ordered');
  await drill.locator('.fwd-buy').fill('6');
  await expect(drill.locator('.fwd-rest-qty')).toHaveText('4 not purchased');
  await drill.locator('.fwd-rest').selectOption('unavailable');
  await drill.locator('.fwd-cost').fill('48.50');
  await blade.locator('.fwd-rest').selectOption('outstanding');
  // Typed in another part of the form: kept when the items are saved.
  await p.fill('#fwd-tracking', 'TRK-1');
  await p.click('#fwd-save-lines');
  await expect(p.locator('#fwd-status-badge')).toHaveText('Part purchased');
  await expect(p.locator('#fwd-tracking')).toHaveValue('TRK-1');
  await p.click('#fwd-save-details');
  await expect.poll(async () => (await api(p, 'GET', `/forwarder/orders/${assigned.id}`)).freight_tracking_number).toBe('TRK-1');

  // Money, all USD.
  const add = async (kind, amount, payee) => {
    await p.selectOption('#fwd-e-kind', kind); await p.fill('#fwd-e-amount', amount); await p.fill('#fwd-e-payee', payee);
    await p.click('#fwd-e-save');
    await expect(p.locator('#fwd-body')).toContainText(payee);
  };
  await add('supplier_payment', '200', 'Store card'); await add('freight', '35.25', 'Sea line'); await add('agent_fee', '20', 'My fee'); await add('purchase_extra', '9', 'Sales tax');
  await expect(p.locator('#fwd-totals')).toContainText('USD 355.25'); // 6 × 48.50 + 9 + 35.25 + 20
  await expect(p.locator('#fwd-totals')).toContainText('USD 100.00'); // 300 bought, 200 paid

  await p.locator('tr', { hasText: 'My fee' }).locator('button[title="Change"]').click();
  await p.fill('#fwd-e-amount', '25');
  await p.click('#fwd-e-save');
  await expect(p.locator('#fwd-totals')).toContainText('USD 360.25');
  await p.locator('tr', { hasText: 'Sales tax' }).locator('button[title="Remove"]').click();
  await expect(p.locator('#fwd-totals')).toContainText('USD 351.25');
  expect(await err(p, 'POST', `/forwarder/orders/${assigned.id}/entries`, { kind: 'freight', amount: -5 })).toContain('above 0');
  expect(await err(p, 'POST', `/forwarder/orders/${assigned.id}/entries`, { kind: 'freight', amount: 5, entry_date: '2026-02-31' })).toContain('valid date');

  // Documents: their own only, and a hostile file name is just text to staff.
  await page.evaluate(async id => { const fd = new FormData(); fd.append('file', new File(['x'], 'internal-quote.txt', { type: 'text/plain' })); await fetch(`/api/purchase-orders/${id}/attachments`, { method: 'POST', body: fd }); }, assigned.id);
  const internal = (await api(page, 'GET', `/purchase-orders/${assigned.id}/attachments`))[0];
  await p.selectOption('#fwd-doc-type', 'receipt');
  await p.setInputFiles('#fwd-doc-file', { name: 'r<img src=x onerror=window.__xss=1>.txt', mimeType: 'text/plain', buffer: Buffer.from('receipt') });
  await p.click('#fwd-doc-save');
  await expect(p.locator('#fwd-body')).toContainText('onerror');
  await expect(p.locator('#fwd-body')).not.toContainText('internal-quote');
  expect(await status('GET', `/forwarder/orders/${assigned.id}/attachments/${internal.id}/download`)).toBe(404);
  expect(await status('DELETE', `/forwarder/orders/${assigned.id}/attachments/${internal.id}`)).toBe(404);
  const mine = (await api(p, 'GET', `/forwarder/orders/${assigned.id}`)).attachments[0];
  expect(mine.document_type).toBe('receipt');
  expect(await p.evaluate(async u => (await fetch(u)).text(), `/api/forwarder/orders/${assigned.id}/attachments/${mine.id}/download`)).toBe('receipt');

  // Shipped: what was bought goes; blades still outstanding, then unavailable = all done.
  await p.locator('[data-fwd-set="forwarded"]').click();
  await expect(p.locator('#fwd-status-badge')).toHaveText('Part forwarded');
  await p.locator('[data-fwd-set="unavailable"]').click();
  await expect(p.locator('#fwd-status-badge')).toHaveText('Forwarded (shipped)');
  if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/portal.png` });

  // Staff see it on the PO, in the list filter and in the history.
  await page.evaluate(id => App.viewPO(id), assigned.id);
  const panel = page.locator('#po-forwarding');
  await expect(panel).toContainText('Forwarded (shipped)');
  await expect(panel).toContainText('TRK-1');
  await expect(panel).toContainText('USD 351.25');
  await expect(page.locator('.modal').first()).toContainText('from the freight forwarder');
  if (process.env.SHOTS) { await panel.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${process.env.SHOTS}/staff.png` }); }
  await page.click('#po-fwd-open');
  await expect(page.locator('#fwd-body')).toContainText('Fay Forwarder');
  await expect(page.locator('#fwd-body')).toContainText('rest pending → unavailable');
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  await page.evaluate(() => { App.closeForwarding(); });
  expect((await api(page, 'GET', `/purchase-orders?freight_status=forwarded&q=${assigned.po_number}`)).length).toBe(1);
  expect((await api(page, 'GET', `/purchase-orders?freight_status=pending&q=${assigned.po_number}`)).length).toBe(0);

  // Given to someone else, it leaves their list.
  await api(page, 'PUT', `/purchase-orders/${assigned.id}/forwarder`, { forwarder_id: null });
  expect(await status('GET', `/forwarder/orders/${assigned.id}`)).toBe(404);
  // Cancelled after approval: still there, but nothing more can be bought.
  await api(page, 'PATCH', `/purchase-orders/${own.id}/status`, { status: 'cancelled' });
  expect((await api(p, 'GET', `/forwarder/orders/${own.id}`)).status).toBe('cancelled');
  expect(await err(p, 'POST', `/forwarder/orders/${own.id}/status`, { status: 'purchased' })).toContain('cancelled');
  expect(errors).toEqual([]);
  await ctx.close();
});

test('staff can mark a PO themselves; a line closed short settles its status', async ({ page }) => {
  const s = `${Date.now()}`;
  const { store, mkPo } = await setup(page, s);
  const po = await mkPo(store.id);
  page.on('dialog', d => d.accept());
  await page.evaluate(id => App.viewPO(id), po.id);
  const panel = page.locator('#po-forwarding');
  await expect(panel.locator('[data-fwd-set]')).toHaveText(['Purchased', 'Outstanding', 'Unavailable']);
  await panel.locator('[data-fwd-set="outstanding"]').click();
  await expect(panel.locator('.badge-pill')).toHaveText('Outstanding');
  const lines = (await api(page, 'GET', `/purchase-orders/${po.id}/forwarding`)).lines;
  await api(page, 'PATCH', `/purchase-orders/${po.id}/forwarding/lines`, { lines: [{ id: lines[0].id, purchased: 10, shipped: 10 }] });
  expect((await api(page, 'GET', `/purchase-orders/${po.id}`)).freight_status).toBe('part_forwarded');
  await api(page, 'POST', `/purchase-orders/${po.id}/items/${lines[1].id}/close-short`, { reason: 'Not coming' });
  expect((await api(page, 'GET', `/purchase-orders/${po.id}`)).freight_status).toBe('forwarded');
  await api(page, 'PATCH', `/purchase-orders/${po.id}/status`, { status: 'cancelled' });
  expect(await err(page, 'DELETE', `/purchase-orders/${po.id}`)).toContain('freight forwarder recorded');
  // A supplier login can't also be the one signed in here.
  expect(await err(page, 'PUT', '/employees/1', { first_name: 'System', last_name: 'Admin', username: 'admin', portal_supplier_id: store.id })).toContain('your own login');
});

test('purchasing is told when the forwarder updates a PO, once they have finished', async ({ page, browser }) => {
  const s = `${Date.now()}`;
  const { agent, mkPo } = await setup(page, s);
  const po = await mkPo(agent.id);
  const mk = (u, extra) => api(page, 'POST', '/employees', { first_name: u, last_name: s, username: `${u}${s}`, pin: s.slice(-6), password: 'pw-123456', ...extra });
  await mk('gil', { portal_supplier_id: agent.id });
  // Earlier tests' updates count as opened; only this PO's are looked at.
  const settle = () => page.evaluate(async () => {
    const all = await App.api('GET', '/purchase-orders/forwarder-updates'), ids = Object.fromEntries(all.map(u => [u.po_id, u.last_id]));
    App._fwdSaveSeen({ n: ids, o: { ...ids } }); await App._pollForwarderUpdates(); document.getElementById('notify-stack')?.remove();
  });
  await settle();
  const badge = page.locator('.nav-item[data-section="purchasing-hub"] .fwd-inbox'), card = page.locator('.notify-card', { hasText: po.po_number });
  await expect(badge).toHaveCount(0);

  // Staff's own change: nothing.
  await api(page, 'POST', `/purchase-orders/${po.id}/forwarding/status`, { status: 'outstanding' });
  await page.evaluate(() => { App._fwdQuietMs = 0; return App._pollForwarderUpdates(); });
  await expect(badge).toHaveCount(0);

  const { ctx, p } = await signIn(browser, page, `gil${s}`);
  expect(await p.evaluate(async () => (await fetch('/api/purchase-orders/forwarder-updates')).status)).toBe(403);
  await api(p, 'POST', `/forwarder/orders/${po.id}/status`, { status: 'purchased' });
  await api(p, 'POST', `/forwarder/orders/${po.id}/entries`, { kind: 'freight', amount: 12.5, payee: '<img src=x onerror=window.__xss=1>' });
  // Still busy on it: counted, not announced.
  await page.evaluate(() => { App._fwdQuietMs = 120000; return App._pollForwarderUpdates(); });
  await expect(badge).toHaveText('1');
  await expect(card).toHaveCount(0);
  // Finished: one notice with both changes, and only once.
  await page.evaluate(() => { App._fwdQuietMs = 0; return App._pollForwarderUpdates(); });
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('Purchased');
  await expect(card).toContainText('freight charge, USD 12.50');
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  await page.evaluate(() => App._pollForwarderUpdates());
  await expect(card).toHaveCount(1);
  // Marked in the list; opening the PO clears it.
  await page.evaluate(() => App.showSection('purchasing'));
  await expect(page.locator('#po-list tr', { hasText: po.po_number }).locator('[data-fwd-new]')).toBeVisible();
  await card.getByRole('button', { name: 'Open PO' }).click();
  await expect(page.locator('.modal-title').first()).toContainText(po.po_number);
  await expect(badge).toHaveCount(0);
  await ctx.close();

  // Someone without Purchasing isn't told.
  const cashier = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Cashier');
  expect(await page.evaluate(perms => { const was = App.currentUser.permissions; App.currentUser.permissions = typeof perms === 'string' ? JSON.parse(perms) : perms; App._startForwarderInbox(); const on = !!App._fwdInboxTimer && App.can('purchasing'); App.currentUser.permissions = was; return on; }, cashier.permissions)).toBe(false);
});
