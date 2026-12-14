import { test, expect } from './fixtures.js';

// Reopening a cancelled branch transfer: it goes back to a request under the
// same number (nothing moves), is sent and received as usual, and the
// cancellation + reopening are recorded. Refused once part was received.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const apiErr = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => null, e => e.message), [method, url, data]);

test('reopen a cancelled transfer: back to a request, sent again, history kept', async ({ page }) => {
  const stamp = Date.now();
  const [main, other] = (await api(page, 'GET', '/branches')).filter(b => b.active !== 0 && !Number(b.is_warehouse));
  const p = await api(page, 'POST', '/products', { sku: `TRO-${stamp}`, name: `Reopen Item ${stamp}`, price: 10, cost: 5, tax_rate: 0 });
  await api(page, 'PATCH', `/products/${p.id}/stock`, { adjustment: 10, branch_id: main.id, reason: 'test' });
  const stockAt = async id => Number((await api(page, 'GET', `/products?branch_id=${id}&search=${encodeURIComponent(p.sku)}`)).find(x => x.id === p.id)?.stock_qty || 0);

  // Asked 5, sent 4, then cancelled: the 4 go back to the source.
  const tr = await api(page, 'POST', '/transfers', { from_branch_id: main.id, to_branch_id: other.id, items: [{ product_id: p.id, quantity: 5 }] });
  const line = (await api(page, 'GET', `/transfers/${tr.id}`)).items[0];
  await api(page, 'PATCH', `/transfers/${tr.id}/send`, { items: [{ item_id: line.id, quantity: 4 }] });
  expect(await stockAt(main.id)).toBe(6);
  expect(await apiErr(page, 'PATCH', `/transfers/${tr.id}/reopen`, { reason: 'x' })).toMatch(/Only a cancelled transfer/);
  await api(page, 'PATCH', `/transfers/${tr.id}/cancel`, {});
  expect(await stockAt(main.id)).toBe(10);
  const cancelled = await api(page, 'GET', `/transfers/${tr.id}`);
  expect(cancelled.status).toBe('cancelled');
  expect(cancelled.cancelled_from_status).toBe('pending');
  expect(cancelled.cancelled_by_name).toBeTruthy();

  expect(await apiErr(page, 'PATCH', `/transfers/${tr.id}/reopen`, { reason: '  ' })).toMatch(/why/);

  // Reopen from the transfer view.
  await page.evaluate(id => App.viewTransfer(id), tr.id);
  await expect(page.locator('.modal')).toContainText('Cancelled by');
  await page.getByRole('button', { name: '↺ Reopen Transfer' }).click();
  await page.fill('#treopen-reason', 'Cancelled by mistake');
  await page.click('#treopen-btn');
  await expect(page.locator('#treopen-btn')).toHaveCount(0);

  const reopened = await api(page, 'GET', `/transfers/${tr.id}`);
  expect(reopened.status).toBe('requested');
  expect(reopened.transfer_number).toBe(tr.transfer_number);
  expect(reopened.sent_at).toBeNull();
  expect(reopened.items[0].quantity_requested).toBe(5); // the original ask
  expect(reopened.reopenings).toHaveLength(1);
  expect(reopened.reopenings[0].reason).toBe('Cancelled by mistake');
  expect(reopened.reopenings[0].cancelled_from_status).toBe('pending');
  expect(await stockAt(main.id)).toBe(10); // nothing moved
  expect(await apiErr(page, 'PATCH', `/transfers/${tr.id}/reopen`, { reason: 'again' })).toMatch(/Only a cancelled transfer/);

  // Sent and received as usual.
  await api(page, 'PATCH', `/transfers/${tr.id}/send`, { items: [{ item_id: line.id, quantity: 5 }] });
  expect(await stockAt(main.id)).toBe(5);
  const me = await page.evaluate(() => App.currentUser.id);
  await api(page, 'PATCH', `/transfers/${tr.id}/receive`, { items: [{ item_id: line.id, quantity_received: 5 }], delivered_by_id: me });
  expect((await api(page, 'GET', `/transfers/${tr.id}`)).status).toBe('received');
  expect(await stockAt(other.id)).toBe(5);
});

test('reopen is refused once part of the transfer was received', async ({ page }) => {
  const stamp = Date.now();
  const [main, other] = (await api(page, 'GET', '/branches')).filter(b => b.active !== 0 && !Number(b.is_warehouse));
  const p = await api(page, 'POST', '/products', { sku: `TRP-${stamp}`, name: `Reopen Part ${stamp}`, price: 10, cost: 5, tax_rate: 0 });
  await api(page, 'PATCH', `/products/${p.id}/stock`, { adjustment: 6, branch_id: main.id, reason: 'test' });
  const tr = await api(page, 'POST', '/transfers', { from_branch_id: main.id, to_branch_id: other.id, items: [{ product_id: p.id, quantity: 4 }] });
  const line = (await api(page, 'GET', `/transfers/${tr.id}`)).items[0];
  await api(page, 'PATCH', `/transfers/${tr.id}/send`, {});
  const me = await page.evaluate(() => App.currentUser.id);
  await api(page, 'PATCH', `/transfers/${tr.id}/receive`, { items: [{ item_id: line.id, quantity_received: 1 }], delivered_by_id: me });
  await api(page, 'PATCH', `/transfers/${tr.id}/cancel`, {});
  expect(await apiErr(page, 'PATCH', `/transfers/${tr.id}/reopen`, { reason: 'need it' })).toMatch(/Part of this transfer was received/);

  await page.evaluate(id => App.viewTransfer(id), tr.id);
  await expect(page.locator('.modal')).toContainText("can't be reopened");
  await expect(page.getByRole('button', { name: '↺ Reopen Transfer' })).toHaveCount(0);
});
