import { test, expect } from './fixtures.js';

// Special Project rental charges (owner's choice, 2026-12-08;
// lib/spRentalCharges.js): returns put extra time / damage on the project,
// a manager can reduce or waive them, and they're billed as one invoice when
// the last item is back (or with Bill Now) — on account for a credit
// customer, otherwise collected at the POS.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(async ([m, u, d]) => { try { return await App.api(m, u, d); } catch (e) { return { error: e.message }; } }, [method, url, data]);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SIG = 'data:image/png;base64,' + PNG;
const money = n => Math.round(n * 100) / 100;

async function photo(page, id, stage) {
  await page.evaluate(async ([agId, st, b64]) => {
    const fd = new FormData(); fd.append('stage', st);
    fd.append('photo', new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type: 'image/png' }), `${st}.png`);
    const r = await fetch(`/api/rentals/agreements/${agId}/photos`, { method: 'POST', body: fd, headers: { 'X-Pos-User': String(App.currentUser.id) } });
    if (!r.ok) throw new Error(await r.text());
  }, [id, stage, PNG]);
}

async function setup(page, s, { type, items }) {
  const day = n => page.evaluate(k => App._storeDay(new Date(Date.now() + k * 86400000)), n);
  const [start, end] = [await day(0), await day(7)];
  const home = await page.evaluate(() => App.currentUser.default_branch_id || 1);
  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  const last = `Charges ${type} ${s}`;
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Cora', last_name: last, phone: `87${type === 'credit' ? 7 : 6}${s.slice(-7)}`, customer_type: 'credit', is_rental_customer: '1', rental_preapproved: '1', credit_limit: '500000' }] });
  const customer = (await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(last)}`))[0];
  const products = [];
  for (const n of items) products.push(await api(page, 'POST', '/products', { sku: `SPC${n}-${type}-${s}`, name: `Charge ${n} ${type} ${s}`, is_rental: 1, rental_rate: 40, tax_rate: 15, branch_id: home, stock_qty: 5 }));
  const project = await api(page, 'POST', '/quotations', { quote_type: 'special_project', employee_id: 1, branch_id: home, customer_id: customer.id, po_number: `PO-${s}`,
    items: products.map(p => ({ product_id: p.id, product_name: p.name, quantity: 1, unit_price: 500, is_rental_line: 1, rental_start: start, rental_end: end })) });
  await api(page, 'PATCH', `/quotations/${project.id}/submit-for-approval`, {});
  await api(page, 'PATCH', `/quotations/${project.id}/approve`, { signature: SIG });
  const full = await api(page, 'GET', `/quotations/${project.id}`);
  await api(page, 'POST', '/transactions', {
    quote_id: project.id, customer_id: customer.id, branch_id: home, employee_id: 1, payment_method: 'cash', amount_tendered: 100000,
    items: full.items.filter(i => !i.parent_item_id).map(i => ({ product_id: i.product_id, product_name: i.product_name, quantity: i.quantity, unit_price: i.unit_price, tax_rate: 0 })),
  });
  // Charges go on the project only for rentals holding no deposit: the customer
  // is on credit when it's paid (sp-rental-deposit.spec.js has the deposit ones).
  if (type === 'cash') await api(page, 'PUT', `/customers/${customer.id}`, { ...(await api(page, 'GET', `/customers/${customer.id}`)), customer_type: 'cash' });
  const ras = (await api(page, 'GET', `/quotations/${project.id}`)).items.filter(i => i.rental_agreement_id && !i.parent_item_id).map(i => i.rental_agreement_id);
  return { customer, project, ras, home };
}

async function issue(page, id, guard) {
  await photo(page, id, 'issue');
  await api(page, 'PATCH', `/rentals/agreements/${id}/issue`, { manager_pin: '1234', security_employee_id: guard.id, customer_signature: SIG, security_signature: SIG });
}

async function giveBack(page, id, guard, extra = {}) {
  await photo(page, id, 'return');
  const a = await api(page, 'GET', `/rentals/agreements/${id}`);
  const item = a.items.find(i => !i.parent_item_id);
  return api(page, 'PATCH', `/rentals/agreements/${id}/return`, {
    items: [{ item_id: item.id, quantity_returned: 1, condition_in: 'ok', damage_fee: extra.damage || 0 }],
    ...(extra.extraTime != null ? { duration_adjustment_override: extra.extraTime } : {}),
    return_security_employee_id: guard.id, security_signature: SIG,
  });
}

test('Special Project rental charges are billed on the project, not settled on each rental', async ({ page }) => {
  const s = `${Date.now()}`;
  const guard = await api(page, 'POST', '/employees', { first_name: 'Charge', last_name: `Guard ${s}`, username: `cg${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Manager').id, active: 1, is_security: 1 });

  // ── Cash customer: charges wait for the last item, then a bill at the POS.
  const cash = await setup(page, s, { type: 'cash', items: ['Mixer', 'Saw'] });
  const [mixerRa, sawRa] = cash.ras;
  await issue(page, mixerRa, guard);
  await issue(page, sawRa, guard);

  // Returned on time: no charge at all (the quoted price stands — no credit
  // for the days it wasn't used, no true-up to the rate card).
  const back1 = await giveBack(page, sawRa, guard);
  expect(back1.settlement_transaction_id).toBeNull();
  expect(back1.project_charges).toEqual({ added: 0, bill: null });
  expect(back1.duration_adjustment_total).toBe(0);

  // Late (extra time) + damage on the other: recorded on the project, nothing
  // collected on the rental, not on Returned – Not Paid. Still one out → not billed yet.
  let summary = await api(page, 'GET', `/sp-rental-charges/projects/${cash.project.id}`);
  expect(summary.charges).toHaveLength(0);
  expect(summary.rentals_still_out).toBe(1);

  const back2 = await giveBack(page, mixerRa, guard, { extraTime: 60, damage: 50 });
  expect(back2.settlement_transaction_id).toBeNull();
  expect(back2.charges_to_project).toBe(1);
  // Last item back → billed automatically, waiting at the POS for a cash customer.
  expect(back2.project_charges.bill).toMatchObject({ status: 'awaiting_payment', on_account: 0, subtotal: 110, tax_amount: 9, total: 119 });
  const unpaidList = await api(page, 'GET', `/rentals/agreements?view=awaiting_payment&customer_id=${cash.customer.id}`);
  expect(unpaidList).toHaveLength(0);

  summary = await api(page, 'GET', `/sp-rental-charges/projects/${cash.project.id}`);
  expect(summary.charges.map(c => [c.kind, c.amount, c.tax_amount, c.status])).toEqual([['extra_time', 60, 9, 'billed'], ['damage', 50, 0, 'billed']]);
  expect(summary.pending_total).toBe(0);
  const bill = summary.bills[0];
  // A billed charge can't be changed.
  expect((await attempt(page, 'PATCH', `/sp-rental-charges/charges/${summary.charges[0].id}`, { amount: 10, reason: 'x' })).error).toContain('already billed');

  // Unpaid project charges hold the customer back from a new rental.
  const another = await api(page, 'POST', '/products', { sku: `SPCX-${s}`, name: `Charge Extra ${s}`, is_rental: 1, rental_rate: 40, branch_id: cash.home, stock_qty: 5 });
  const blocked = await attempt(page, 'POST', '/rentals/agreements', { customer_id: cash.customer.id, branch_id: cash.home, due_date: await page.evaluate(() => App._storeDay(new Date(Date.now() + 2 * 86400000))), items: [{ product_id: another.id, quantity: 1 }] });
  expect(blocked.error).toContain(bill.bill_number);

  // On Hold Recall and paid there — split tender (cash + card).
  const awaiting = await api(page, 'GET', `/sp-rental-charges/bills?status=awaiting_payment&customer_id=${cash.customer.id}`);
  expect(awaiting.map(b => b.id)).toEqual([bill.id]);
  expect((await attempt(page, 'POST', `/sp-rental-charges/bills/${bill.id}/collect`, { payment_method: 'credit' })).error).toContain("can't be used");
  const paid = await api(page, 'POST', `/sp-rental-charges/bills/${bill.id}/collect`, { payment_method: 'split', tenders: [{ method: 'cash', amount: 100 }, { method: 'debit_card', amount: 19 }] });
  expect(paid).toMatchObject({ total: 119, payment_method: 'split', po_number: `PO-${s}`, customer_id: cash.customer.id });
  const tx = await api(page, 'GET', `/transactions/${paid.id}`);
  expect(tx.items.map(i => [i.sku, i.total, i.product_id])).toEqual([['DURATION-ADJ', 60, null], ['DAMAGE-FEE', 50, null]]);
  expect(tx.payments.map(p => p.amount)).toEqual([100, 19]);
  expect(tx.notes).toContain(bill.bill_number);
  expect((await api(page, 'GET', `/sp-rental-charges/bills/${bill.id}`)).status).toBe('paid');
  expect((await attempt(page, 'POST', `/sp-rental-charges/bills/${bill.id}/collect`, { payment_method: 'cash' })).error).toContain('already paid');

  // ── Credit customer: adjust/waive, Bill Now, on account.
  const credit = await setup(page, s, { type: 'credit', items: ['Lift', 'Drill', 'Pump'] });
  const [liftRa, drillRa, pumpRa] = credit.ras;
  for (const id of credit.ras) await issue(page, id, guard);
  const before = (await api(page, 'GET', `/customers/${credit.customer.id}`)).account_balance || 0;

  await giveBack(page, liftRa, guard, { extraTime: 100, damage: 80 });
  summary = await api(page, 'GET', `/sp-rental-charges/projects/${credit.project.id}`);
  expect(summary.pending_total).toBe(195);
  const [extra, damage] = summary.charges;
  expect((await attempt(page, 'PATCH', `/sp-rental-charges/charges/${extra.id}`, { amount: 40 })).error).toContain('reason');
  expect((await attempt(page, 'PATCH', `/sp-rental-charges/charges/${extra.id}`, { amount: 150, reason: 'more' })).error).toContain('reduced or waived');
  await api(page, 'PATCH', `/sp-rental-charges/charges/${extra.id}`, { amount: 40, reason: 'Agreed with the site manager' });
  summary = await api(page, 'PATCH', `/sp-rental-charges/charges/${damage.id}`, { amount: 0, reason: 'Wear and tear' });
  expect(summary.charges.map(c => [c.amount, c.tax_amount, c.status])).toEqual([[40, 6, 'pending'], [0, 0, 'waived']]);
  expect(summary.pending_total).toBe(46);

  // Bill Now while two are still out: on the customer's account at once.
  const now = await api(page, 'POST', `/sp-rental-charges/projects/${credit.project.id}/bill`, {});
  expect(now).toMatchObject({ status: 'on_account', on_account: 1, total: 46, billed_how: 'manual' });
  const creditTx = await api(page, 'GET', `/transactions/${now.transaction_id}`);
  expect(creditTx).toMatchObject({ payment_method: 'credit', is_credit: 1, total: 46 });
  expect(money(((await api(page, 'GET', `/customers/${credit.customer.id}`)).account_balance || 0) - before)).toBe(46);
  expect((await attempt(page, 'POST', `/sp-rental-charges/projects/${credit.project.id}/bill`, {})).error).toContain('no pending');

  // A later late return goes on a new bill when the last item comes back;
  // a return with no charges bills nothing.
  await giveBack(page, drillRa, guard, { extraTime: 20 });
  const last = await giveBack(page, pumpRa, guard);
  expect(last.project_charges.bill).toMatchObject({ on_account: 1, total: 23 });
  summary = await api(page, 'GET', `/sp-rental-charges/projects/${credit.project.id}`);
  expect(summary.bills.map(b => [b.billed_how, b.total])).toEqual([['manual', 46], ['auto', 23]]);
  expect(money(((await api(page, 'GET', `/customers/${credit.customer.id}`)).account_balance || 0) - before)).toBe(69);

  // On screen: the project's Rental Charges box.
  await page.evaluate(id => App.viewQuote(id), credit.project.id);
  const box = page.locator('#sp-rental-charges');
  await expect(box).toContainText('Rental Charges');
  await expect(box).toContainText('Wear and tear');
  await expect(box).toContainText(now.bill_number);
  await expect(box).toContainText('on account');

  // POS Hold Recall lists a cash bill awaiting payment (from the earlier project,
  // now paid — so make a new one with Bill Now on a third project).
  const cash2 = await setup(page, `${s}b`, { type: 'cash', items: ['Grinder', 'Roller'] });
  for (const id of cash2.ras) await issue(page, id, guard);
  await giveBack(page, cash2.ras[0], guard, { damage: 25 });
  const cashBill = await api(page, 'POST', `/sp-rental-charges/projects/${cash2.project.id}/bill`, {});
  expect(cashBill.status).toBe('awaiting_payment');
  await page.evaluate(() => App.showSection('pos'));
  await page.evaluate(() => App.recallOrder());
  const card = page.locator('.modal', { hasText: cashBill.bill_number });
  await expect(card).toContainText('PROJECT RENTAL CHARGES');
  await card.locator('div', { hasText: cashBill.bill_number }).last().click();
  await expect(page.locator('.modal-title')).toContainText(`Collect Project Rental Charges — ${cashBill.bill_number}`);
});
