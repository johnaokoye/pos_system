import { test, expect } from './fixtures.js';

// Warehouse → Bins → Items / Move: filter by location and bin, tick items (or
// Select all) and move them to another bin at the same location.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);

test('selected items, or all of them, move to another bin', async ({ page }) => {
  const s = `${Date.now()}`.slice(-7);
  const [branch, other] = (await api(page, 'GET', '/branches')).filter(b => b.active);
  const [p1, p2, p3] = (await api(page, 'GET', '/products')).filter(p => !p.is_rental && !p.has_variations && p.product_type !== 'service');
  const mk = (code, b = branch, zone = `Bay ${s}`) => api(page, 'POST', '/warehouse/bins/locate', { branch_id: b.id, zone, shelf: '1', bin_code: `${code}${s}` });
  const A = await mk('MA'), B = await mk('MB'), C = await mk('MC'), D = await mk('MD'), far = await mk('MF', other, `Far ${s}`);
  const put = (p, bin, quantity, is_primary = false) => api(page, 'POST', '/warehouse/assignments', { product_id: p.id, bin_id: bin.id, branch_id: branch.id, quantity, is_primary });
  const a1 = await put(p1, A, 10, true);
  await put(p2, A, 4);
  await put(p3, A, 0);
  await put(p2, B, 1);
  const inBin = async bin => Object.fromEntries((await api(page, 'GET', `/warehouse/assignments?bin_id=${bin.id}`)).map(r => [r.product_id, r]));

  await page.evaluate(() => { App.warehouseTab = 'bins'; return App.showSection('warehouse'); });
  await page.waitForSelector('#bin-filter-bin');
  await page.selectOption('#bin-filter-branch', String(other.id));
  await expect(page.locator(`#bin-filter-bin option[value="${A.id}"]`)).toHaveCount(0);
  await expect(page.locator(`#bin-filter-bin option[value="${far.id}"]`)).toHaveCount(1);
  await page.selectOption('#bin-filter-branch', String(branch.id));
  await page.selectOption('#bin-filter-bin', String(A.id));
  await expect(page.locator('#bins-tbody tr')).toHaveCount(1);

  // Part of one item: the rest, and the Primary mark, stay behind.
  await page.click('#bins-tbody button:has-text("Move Items")');
  const rows = page.locator('#bin-items-tbody tr[data-asn]');
  await expect(rows).toHaveCount(3);
  await expect(page.locator('#bin-items-move')).toBeDisabled();
  const row1 = page.locator(`#bin-items-tbody tr[data-asn="${a1.id}"]`);
  await row1.locator('.bin-item-cb').check();
  await row1.locator('.bin-item-qty').fill('3');
  await page.click('#bin-items-move');
  await expect(page.locator(`#mv-bin option[value="${far.id}"]`)).toHaveCount(0);
  await expect(page.locator(`#mv-bin option[value="${A.id}"]`)).toHaveCount(0);
  await page.fill('#mv-bin-search', `MB${s}`);
  await page.selectOption('#mv-bin', String(B.id));
  await page.click('#mv-save');
  await expect(page.locator('.modal-overlay')).toHaveCount(0);
  await expect(row1.locator('.bin-item-qty')).toHaveValue('7');
  expect((await inBin(A))[p1.id]).toMatchObject({ quantity: 7, is_primary: 1 });
  expect((await inBin(B))[p1.id]).toMatchObject({ quantity: 3, is_primary: 0 });

  // Everything shown: adds to what bin B already holds.
  await page.check('#bin-items-all');
  await expect(page.locator('#bin-items-selected')).toHaveText('3 of 3 selected');
  await page.click('#bin-items-move');
  await page.selectOption('#mv-bin', String(B.id));
  await page.click('#mv-save');
  await expect(rows).toHaveCount(0);
  const b = await inBin(B);
  expect(b[p1.id]).toMatchObject({ quantity: 10, is_primary: 1, branch_id: branch.id });
  expect(b[p2.id].quantity).toBe(5);
  expect(b[p3.id].quantity).toBe(0);

  // Move History: who moved what, newest first, and nothing for refused moves.
  await page.selectOption('#bin-filter-bin', String(A.id));
  await page.click('#bin-view-moves');
  const hist = page.locator('#bin-moves-tbody tr');
  await expect(hist).toHaveCount(7); // 4 moves + the 3 assignments
  await page.selectOption('#bin-moves-action', 'move');
  await expect(hist).toHaveCount(4);
  const { moves } = await api(page, 'GET', `/warehouse/bin-moves?bin_id=${B.id}&action=move`);
  const me = await page.evaluate(() => ({ id: App.currentUser.id, name: `${App.currentUser.first_name} ${App.currentUser.last_name}` }));
  expect(moves).toHaveLength(4);
  expect(moves[3]).toMatchObject({ product_id: p1.id, from_bin_code: A.bin_code, to_bin_code: B.bin_code, quantity: 3, left_in_bin: 7, employee_id: me.id, employee_name: me.name, branch_id: branch.id });
  expect(moves.slice(0, 3).find(m => m.product_id === p1.id)).toMatchObject({ quantity: 7, left_in_bin: 0 });
  await expect(hist.last()).toContainText(me.name);
  await page.fill('#bin-moves-q', p1.sku);
  await expect(hist).toHaveCount(2);
  const today = await page.evaluate(() => App._storeDay());
  expect((await api(page, 'GET', `/warehouse/bin-moves?bin_id=${A.id}&action=move&start=${today}&end=${today}`)).total).toBe(4);
  expect((await api(page, 'GET', `/warehouse/bin-moves?bin_id=${A.id}&end=2020-01-01`)).total).toBe(0);
  await page.fill('#bin-moves-q', '');
  await expect(hist).toHaveCount(4);

  // Assigning, typing over a quantity and removing are in it too; saving the
  // same quantity (a Primary change) isn't.
  const d = await put(p1, D, 5);
  await api(page, 'PUT', `/warehouse/assignments/${d.id}`, { quantity: 5, is_primary: true });
  await page.evaluate(id => App.updateAssignmentQty(id, '2', 1), d.id);
  await api(page, 'DELETE', `/warehouse/assignments/${d.id}`);
  const log = (await api(page, 'GET', `/warehouse/bin-moves?bin_id=${D.id}`)).moves;
  expect(log.map(m => m.action)).toEqual(['remove', 'quantity', 'assign']);
  expect(log[0]).toMatchObject({ from_bin_code: D.bin_code, to_bin_code: null, quantity: 2, employee_name: me.name });
  expect(log[1]).toMatchObject({ from_bin_code: D.bin_code, quantity: -3, left_in_bin: 2, sku: p1.sku });
  expect(log[2]).toMatchObject({ from_bin_code: null, to_bin_code: D.bin_code, quantity: 5, branch_id: branch.id });
  expect(await attempt(page, 'PUT', `/warehouse/assignments/${d.id}`, { quantity: 9 })).toContain('no longer in that bin');
  await page.selectOption('#bin-moves-action', '');
  await page.selectOption('#bin-filter-bin', String(D.id));
  await expect(hist).toHaveCount(3);
  await expect(hist.nth(1)).toContainText('5 → 2');
  await page.selectOption('#bin-filter-bin', String(A.id));
  await page.click('#bin-view-items');

  // Select all ticks only what the search shows.
  await page.selectOption('#bin-filter-bin', String(B.id));
  await expect(rows).toHaveCount(3);
  await page.fill('#bin-item-search', p1.sku);
  await page.check('#bin-items-all');
  const shown = await page.locator('#bin-items-tbody tr[data-asn]:visible').count();
  await expect(page.locator('#bin-items-selected')).toHaveText(`${shown} of 3 selected`);

  // Refused, with nothing moved: another location, too many, inactive bin.
  const move = (bin, items) => attempt(page, 'POST', '/warehouse/assignments/move', { bin_id: bin.id, items });
  expect(await move(far, [{ id: b[p1.id].id }])).toContain('branch transfer');
  expect(await move(C, [{ id: b[p2.id].id }, { id: b[p1.id].id, quantity: 11 }])).toContain('Only 10');
  await api(page, 'PUT', `/warehouse/bins/${C.id}`, { ...C, active: 0 });
  expect(await move(C, [{ id: b[p1.id].id }])).toContain('inactive');
  expect(await inBin(C)).toEqual({});
  expect((await api(page, 'GET', `/warehouse/bin-moves?bin_id=${C.id}`)).total).toBe(0);
  expect((await inBin(B))[p1.id].quantity).toBe(10);
});

test('a bin moves with its items to a new bay and shelf', async ({ page }) => {
  const s = `${Date.now()}`.slice(-7);
  const branch = (await api(page, 'GET', '/branches')).find(b => b.active);
  const p = (await api(page, 'GET', '/products')).find(x => !x.is_rental && !x.has_variations && x.product_type !== 'service');
  const bin = await api(page, 'POST', '/warehouse/bins/locate', { branch_id: branch.id, zone: `Old ${s}`, shelf: 'SHELF 11', bin_code: `TT${s}` });
  const asn = await api(page, 'POST', '/warehouse/assignments', { product_id: p.id, bin_id: bin.id, branch_id: branch.id, quantity: 14, is_primary: true });

  await page.evaluate(() => { App.warehouseTab = 'bins'; return App.showSection('warehouse'); });
  await page.waitForSelector('#bin-filter-bin');
  await page.selectOption('#bin-filter-bin', String(bin.id));
  await page.click('#bins-tbody button:has-text("Move Bin")');
  await expect(page.locator('.modal-body')).toContainText(`Old ${s}, SHELF 11`);
  await page.selectOption('#mb-zone', 'new');
  await page.fill('#mb-zone-new', `New ${s}`);
  await expect(page.locator('#mb-hint')).toContainText('will be created');
  await page.fill('#mb-zone-new', `old ${s}`);
  await expect(page.locator('#mb-hint')).toContainText('already exists');
  await page.fill('#mb-zone-new', `New ${s}`);
  await page.fill('#mb-shelf', '3');
  await page.click('#mb-save');
  await expect(page.locator('.modal-overlay')).toHaveCount(0);
  await expect(page.locator('#bins-tbody tr')).toHaveCount(1);
  await expect(page.locator('#bins-tbody tr')).toContainText(`New ${s}`);

  const [line] = await api(page, 'GET', `/warehouse/assignments?bin_id=${bin.id}`);
  expect(line).toMatchObject({ id: asn.id, quantity: 14, is_primary: 1, zone_name: `New ${s}`, shelf: '3' });

  // In the history, and found from the bay it left.
  await page.click('#bin-view-moves');
  await page.selectOption('#bin-moves-action', 'relocate');
  await expect(page.locator('#bin-moves-tbody tr')).toHaveCount(1);
  await expect(page.locator('#bin-moves-tbody tr')).toContainText(`New ${s}, Shelf 3`);
  const old = await api(page, 'GET', `/warehouse/bin-moves?zone_id=${bin.zone_id}&shelf=SHELF%2011&action=relocate`);
  expect(old.moves).toHaveLength(1);
  expect(old.moves[0]).toMatchObject({ from_place: `Old ${s}, SHELF 11`, to_place: `New ${s}, Shelf 3`, quantity: 14, branch_id: branch.id });
  expect(old.moves[0].product_name).toContain(p.name);

  // The same place, whatever the case, is refused; an existing bay is reused.
  const move = (zone, shelf) => attempt(page, 'POST', '/warehouse/bins/move', { bin_ids: [bin.id], zone, shelf });
  expect(await move(`NEW ${s}`, '3')).toContain('already there');
  expect(await move('', '3')).toContain('Choose the bay');
  expect(await move(`old ${s}`, '4')).toBe('accepted');
  expect((await api(page, 'GET', '/warehouse/zones')).filter(z => z.name.toLowerCase() === `old ${s}`)).toHaveLength(1);

  // Edit Bin is logged only when it changes the place.
  const [b] = (await api(page, 'GET', '/warehouse/bins')).filter(x => x.id === bin.id);
  await api(page, 'PUT', `/warehouse/bins/${bin.id}`, { ...b, description: 'x' });
  const count = async () => (await api(page, 'GET', `/warehouse/bin-moves?bin_id=${bin.id}&action=relocate`)).total;
  expect(await count()).toBe(2);
  await api(page, 'PUT', `/warehouse/bins/${bin.id}`, { ...b, shelf: '5' });
  expect(await count()).toBe(3);
});

test('ticked bins, or every bin in a bay, move to a bay picked from the list', async ({ page }) => {
  const s = `${Date.now()}`.slice(-7);
  const [branch, other] = (await api(page, 'GET', '/branches')).filter(b => b.active);
  const mk = (code, zone, shelf, b = branch) => api(page, 'POST', '/warehouse/bins/locate', { branch_id: b.id, zone, shelf, bin_code: `${code}${s}` });
  const A = await mk('BA', `From ${s}`, '1'), B = await mk('BB', `From ${s}`, '2'), C = await mk('BC', `From ${s}`, '3');
  const T = await mk('BT', `To ${s}`, 'Top'), far = await mk('BF', `Far ${s}`, '1', other);
  const places = async () => Object.fromEntries((await api(page, 'GET', '/warehouse/bins')).map(b => [b.id, `${b.zone_name}/${b.shelf}`]));

  await page.evaluate(() => { App.warehouseTab = 'bins'; return App.showSection('warehouse'); });
  await page.waitForSelector('#bin-filter-zone');
  await expect(page.locator('#bins-move')).toBeDisabled();
  await page.selectOption('#bin-filter-zone', String(A.zone_id));
  const rows = page.locator('#bins-tbody tr');
  await expect(rows).toHaveCount(3);

  // One ticked bin, to a bay from the list; its shelf stays when left blank.
  await page.check(`#bins-tbody .bin-cb[value="${A.id}"]`);
  await expect(page.locator('#bins-selected')).toHaveText('1 of 3 selected');
  await page.click('#bins-move');
  await expect(page.locator(`#mb-zone option[value="${far.zone_id}"]`)).toHaveCount(0);
  await page.selectOption('#mb-zone', String(T.zone_id));
  await page.click('#mb-save');
  await expect(rows).toHaveCount(2);
  expect((await places())[A.id]).toBe(`To ${s}/1`);

  // The rest of the bay, onto one shelf (spelled as the bay already has it).
  await page.check('#bins-all');
  await expect(page.locator('#bins-selected')).toHaveText('2 of 2 selected');
  await page.click('#bins-move');
  await page.selectOption('#mb-zone', String(T.zone_id));
  await page.fill('#mb-shelf', 'TOP');
  await page.click('#mb-save');
  await expect(page.locator('.modal-overlay')).toHaveCount(0);
  await expect(page.locator(`#bins-tbody .bin-cb[value="${B.id}"]`)).toHaveCount(0);
  await expect(page.locator('#bins-move')).toBeDisabled();
  const now = await places();
  expect([now[B.id], now[C.id]]).toEqual([`To ${s}/Top`, `To ${s}/Top`]);
  expect((await api(page, 'GET', `/warehouse/bin-moves?zone_id=${A.zone_id}&action=relocate`)).total).toBe(3);

  // Refused with nothing moved, not even the new bay made.
  const move = (bin_ids, zone) => attempt(page, 'POST', '/warehouse/bins/move', { bin_ids, zone });
  expect(await move([A.id, far.id], `Mixed ${s}`)).toContain('different locations');
  expect(await move([A.id, 99999999], `Mixed ${s}`)).toContain('no longer exist');
  expect(await move([], `Mixed ${s}`)).toContain('Select the bins');
  expect(await move([A.id, B.id], `To ${s}`)).toContain('already there');
  expect(await places()).toEqual(now);
  expect((await api(page, 'GET', '/warehouse/zones')).some(z => z.name === `Mixed ${s}`)).toBe(false);
});
