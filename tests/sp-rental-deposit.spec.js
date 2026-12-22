import { test, expect } from './fixtures.js';

// Refundable deposit on a Special Project's rental lines (owner's request,
// 2026-12-22; lib/projectDeposits.js): a cash customer pays it with the project
// invoice, it's kept on each rental's agreement, and late time / damage come
// out of it at return. Credit customers leave none.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SIG = 'data:image/png;base64,' + PNG;
const r2 = n => Math.round(n * 100) / 100;

const photo = (page, id, stage) => page.evaluate(async ([agId, st, b64]) => {
  const fd = new FormData(); fd.append('stage', st);
  fd.append('photo', new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type: 'image/png' }), `${st}.png`);
  const r = await fetch(`/api/rentals/agreements/${agId}/photos`, { method: 'POST', body: fd, headers: { 'X-Pos-User': String(App.currentUser.id) } });
  if (!r.ok) throw new Error(await r.text());
}, [id, stage, PNG]);

async function makeGuard(page, s) {
  const group = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Administrator');
  return api(page, 'POST', '/employees', { first_name: 'Spd', last_name: `Guard ${s}`, username: `spd${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: group.id, active: 1, is_security: 1 });
}

// A project: two rental lines (500 each, 15% GCT), labour 200, discount 100.
async function makeProject(page, s, { type = 'cash', approve = true } = {}) {
  const day = n => page.evaluate(k => App._storeDay(new Date(Date.now() + k * 86400000)), n);
  const [start, end] = [await day(0), await day(7)];
  const home = await page.evaluate(() => App.currentUser.default_branch_id || 1);
  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  const last = `Spdep ${type} ${s}`;
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Dora', last_name: last, phone: `87${type === 'credit' ? 5 : 4}${s.slice(-7)}`, customer_type: type, is_rental_customer: '1', rental_preapproved: '1', credit_limit: '1000000' }] });
  const customer = (await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(last)}`))[0];
  const items = [];
  for (const n of ['Mixer', 'Saw']) items.push(await api(page, 'POST', '/products', { sku: `SPD${n}-${type}-${s}`, name: `Deposit ${n} ${s}`, is_rental: 1, rental_rate: 40, tax_rate: 15, branch_id: home, stock_qty: 5 }));
  const project = await api(page, 'POST', '/quotations', { quote_type: 'special_project', employee_id: 1, branch_id: home, customer_id: customer.id, discount_amount: 100, items: [
    ...items.map(p => ({ product_id: p.id, product_name: p.name, quantity: 1, unit_price: 500, is_rental_line: 1, rental_start: start, rental_end: end })),
    { description: 'Labour', quantity: 1, unit_price: 200 },
  ] });
  if (approve) await approveProject(page, project.id);
  return { customer, project, home };
}
async function approveProject(page, id) {
  await api(page, 'PATCH', `/quotations/${id}/submit-for-approval`, {});
  await api(page, 'PATCH', `/quotations/${id}/approve`, { signature: SIG });
}
const rentalIds = async (page, id) => (await api(page, 'GET', `/quotations/${id}`)).items.filter(i => i.rental_agreement_id && !i.parent_item_id).map(i => i.rental_agreement_id);

async function issue(page, id, guard) {
  await photo(page, id, 'issue');
  await api(page, 'PATCH', `/rentals/agreements/${id}/issue`, { manager_pin: '1234', security_employee_id: guard.id, customer_signature: SIG, security_signature: SIG });
}
async function giveBack(page, id, guard, { damage = 0, extraTime } = {}) {
  await photo(page, id, 'return');
  const a = await api(page, 'GET', `/rentals/agreements/${id}`);
  return api(page, 'PATCH', `/rentals/agreements/${id}/return`, {
    items: [{ item_id: a.items[0].id, quantity_returned: 1, condition_in: 'ok', damage_fee: damage }],
    ...(extraTime != null ? { duration_adjustment_override: extraTime } : {}), return_security_employee_id: guard.id, security_signature: SIG,
  });
}
const openPos = async page => {
  await page.evaluate(() => { App.showPOSDrawerModal = async () => {}; App.showSection('pos'); });
  await page.waitForFunction(() => App.allProducts?.length && document.getElementById('cart-items-list'));
};

test('a cash customer pays the deposit with the project invoice and it settles each rental', async ({ page }) => {
  const s = `${Date.now()}`;
  const guard = await makeGuard(page, s);
  const { customer, project, home } = await makeProject(page, s, { approve: false });

  // Draft: 500 + 15% on each of two rental lines, before the discount; not on labour.
  let q = await api(page, 'GET', `/quotations/${project.id}`);
  expect(q.rental_deposit).toBe(1150);
  await approveProject(page, project.id);
  q = await api(page, 'GET', `/quotations/${project.id}`);
  expect(q.rental_deposit).toBe(1150);
  const [mixer, saw] = await rentalIds(page, project.id);
  expect(await api(page, 'GET', `/rentals/agreements/${mixer}`)).toMatchObject({ status: 'pending', estimated_deposit_total: 575 });

  // On the quote: on screen and the printed/emailed copy.
  await page.evaluate(id => App.viewQuote(id), project.id);
  await expect(page.locator('.modal')).toContainText('Refundable Deposit (rental items): $1,150.00');
  await expect(page.locator('.modal')).toContainText(`Total Due: ${await page.evaluate(n => App.fmt(n), q.total + 1150)}`);
  const html = await page.evaluate(async id => (await fetch(`/api/email/quote-preview/${id}`)).text(), project.id);
  expect(html).toContain('Refundable Deposit (rental items)');
  expect(html).toContain('TOTAL DUE');
  await page.evaluate(() => App.closeModal());

  // Sent to the cashier, opened from Hold Recall: the till adds the deposit.
  const hold = await api(page, 'POST', `/quotations/${project.id}/convert`, {});
  await openPos(page);
  await page.evaluate(id => App.loadHeldOrder(id), hold.id);
  const due = r2(q.total + 1150);
  const totals = await page.evaluate(() => App.getCartTotals());
  expect(totals).toMatchObject({ deposit: 1150, total: due });
  await expect(page.locator('#pos-rental-deposit')).toContainText('$1,150.00');
  await page.evaluate(() => App.showPOSPaymentModal());
  await expect(page.locator('#pay-gift-me')).toHaveCount(0);
  await page.evaluate(() => App.closeModal());

  const before = await api(page, 'GET', `/customers/${customer.id}`);
  const paying = page.evaluate(() => { App._salespersonReminderDone = true; return App.processPayment('cash'); });
  await page.fill('#ctm-tendered', String(due));
  await page.click('#ctm-confirm');
  await paying;
  const receipt = page.locator('.receipt');
  await expect(receipt).toContainText('Refundable Deposit');
  const txId = await page.evaluate(() => App._lastReceiptTx.id);
  const tx = await api(page, 'GET', `/transactions/${txId}`);
  expect(tx).toMatchObject({ rental_deposit: 1150, total: due, tax_amount: q.tax_amount, subtotal: r2(q.subtotal + 1150) });
  const dep = tx.items.find(i => i.sku === 'DEPOSIT');
  expect(dep).toMatchObject({ product_name: 'Refundable Deposit', total: 1150, tax_amount: 0 });
  // Not part of what they've bought.
  expect(r2((await api(page, 'GET', `/customers/${customer.id}`)).total_spent - before.total_spent)).toBe(q.total);
  expect((await api(page, 'GET', `/quotations/${project.id}`)).rental_deposit).toBe(1150);
  await page.evaluate(() => App.closeModal());
  // The letter-size invoice: the sale, the deposit on its own row, the total.
  const popup = page.waitForEvent('popup');
  await page.evaluate(id => App.api('GET', `/transactions/${id}`).then(t => { App._lastReceiptTx = t; window.print = () => {}; App.printReceiptLetter(); }), txId);
  const letter = await popup;
  await expect(letter.locator('.totals')).toContainText('Refundable Deposit');
  await expect(letter.locator('.totals')).toContainText(await page.evaluate(n => App.fmt(n), q.subtotal));
  await letter.close();

  // It can't be handed back as a POS return.
  expect(await attempt(page, 'POST', `/transactions/${txId}/return`, { items: [{ transaction_item_id: dep.id, quantity: 1 }], notes: 'Changed mind', override_pin: '1234', resolution: 'refund', refund_method: 'cash', employee_id: 1, branch_id: home })).toMatch(/deposit/i);

  // Damage comes out of the deposit; the rest is a refund due. Back early: no credit.
  for (const id of [mixer, saw]) {
    expect((await api(page, 'GET', `/rentals/agreements/${id}`)).deposit_total).toBe(575);
    await issue(page, id, guard);
  }
  const back = await giveBack(page, mixer, guard, { damage: 75 });
  expect(back).toMatchObject({ charges_to_project: 0, duration_adjustment_total: 0, deposit_refunded: 500, deposit_return_method: null });
  expect(back.project_charges).toBeUndefined();
  expect(await api(page, 'GET', `/transactions/${back.settlement_transaction_id}`)).toMatchObject({ total: -500, rental_deposit: -575, payment_method: 'refund' });
  // The invoice can't be voided under a settled deposit.
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${saw}/cancel`, { reason: 'x', override_pin: '1234' })).toMatch(/deposit settled/);
  await api(page, 'PATCH', `/rentals/agreements/${mixer}/deposit-return`, { method: 'cash' });
  expect((await api(page, 'GET', `/rentals/agreements/${mixer}`)).deposit_return_method).toBe('cash');

  // More than the deposit: late 400 + 15% + damage 200 = 660 − 575 = 85, collected at the POS.
  const short = await giveBack(page, saw, guard, { damage: 200, extraTime: 400 });
  expect(short).toMatchObject({ settlement_transaction_id: null, tax_adjustment_total: 60, deposit_refunded: 0 });
  expect((await api(page, 'GET', `/rentals/agreements?view=awaiting_payment&customer_id=${customer.id}`)).map(a => a.id)).toEqual([saw]);
  expect(await api(page, 'PATCH', `/rentals/agreements/${saw}/collect-balance`, { payment_method: 'cash', amount_tendered: 85 })).toMatchObject({ total: 85, rental_deposit: -575 });
  // Nothing left for the project's own charges invoice.
  expect(await api(page, 'GET', `/sp-rental-charges/projects/${project.id}`)).toMatchObject({ charges: [], bills: [] });
});

test('no gift card on a deposit; cancelling gives every deposit back; credit customers leave none', async ({ page }) => {
  const s = `${Date.now()}`;
  const { customer, project, home } = await makeProject(page, s);
  const q = await api(page, 'GET', `/quotations/${project.id}`);
  const sale = extra => ({ quote_id: q.id, customer_id: q.customer_id, branch_id: home, employee_id: 1, discount_amount: 100, items: q.items.map(i => ({ product_id: i.product_id, product_name: i.product_name, quantity: i.quantity, unit_price: i.unit_price, tax_rate: 15 })), ...extra });
  expect(await attempt(page, 'POST', '/transactions', sale({ payment_method: 'gift_card' }))).toMatch(/gift card/);
  const tx = await api(page, 'POST', '/transactions', sale({ payment_method: 'cash', amount_tendered: 100000 }));
  expect(tx.rental_deposit).toBe(1150);
  const [a, b] = await rentalIds(page, project.id);
  await api(page, 'PATCH', `/rentals/agreements/${a}/cancel`, { reason: 'Not needed', override_pin: '1234' });
  expect((await api(page, 'GET', `/transactions/${tx.id}`)).status).toBe('voided');
  expect((await api(page, 'GET', `/rentals/agreements/${b}`)).deposit_total).toBe(0);
  expect(customer.id).toBe(q.customer_id);

  const credit = await makeProject(page, `${s}`, { type: 'credit' });
  const cq = await api(page, 'GET', `/quotations/${credit.project.id}`);
  expect(cq.rental_deposit).toBe(0);
  await openPos(page);
  await page.evaluate(id => App.loadQuoteToCart(id), cq.id);
  expect(await page.evaluate(() => App.getCartTotals())).toMatchObject({ deposit: 0, total: cq.total });
});
