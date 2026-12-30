import { test, expect } from './fixtures.js';
import { createClient } from '@libsql/client';
import os from 'node:os';
import path from 'node:path';

// Rentals and repairs: credited to the customer's salesperson, else to whoever
// arranged them — not to the person who took the payment.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const addPhoto = (page, id, stage) => page.evaluate(async ([id, stage, sig]) => {
  const fd = new FormData(); fd.append('stage', stage);
  fd.append('photo', await (await fetch(sig)).blob(), 'p.png');
  const r = await fetch(`/api/rentals/agreements/${id}/photos`, { method: 'POST', body: fd });
  if (!r.ok) throw new Error((await r.json()).error);
}, [id, stage, SIG]);

async function people(page, s) {
  const group = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Administrator');
  const out = [];
  for (const [i, n] of ['Owner', 'Arranger', 'Other'].entries()) out.push((await api(page, 'POST', '/employees', { first_name: n, last_name: `Arr${s}`, username: `${n}${s}`.toLowerCase(), pin: `${s.slice(-6)}${i}`, password: 'pw-123456', must_change_password: 0, security_group_id: group.id, active: 1, is_salesperson: 1 })).id);
  return out;
}
async function customers(page, s, owner) {
  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  const row = (n, i) => ({ first_name: n, last_name: `Arr ${s}`, phone: `876${i}${s.slice(-6)}`, customer_type: 'cash', is_rental_customer: '1', rental_preapproved: '1' });
  await api(page, 'POST', '/customers/import', { batch_id, rows: [row('Free', 1), row('Owned', 2)] });
  const list = await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(`Arr ${s}`)}`);
  const free = list.find(c => c.first_name === 'Free'), owned = list.find(c => c.first_name === 'Owned');
  await api(page, 'PUT', `/customers/${owned.id}`, { ...await api(page, 'GET', `/customers/${owned.id}`), address: '1 Test Road', salesperson_id: owner });
  expect((await api(page, 'GET', `/customers/${owned.id}`)).salesperson_id).toBe(owner);
  return { free: free.id, owned: owned.id };
}
const credit = async (page, id) => { const t = await api(page, 'GET', `/transactions/${id}`); return { to: t.salesperson_id ?? t.created_by ?? t.employee_id, cashier: t.employee_id }; };

// Everyone earns 10%, so a commission paid to the wrong person would show.
async function plans(page, s, ids) {
  const plan = await api(page, 'POST', '/commissions/plans', { name: `Ten ${s}`, type: 'percentage', rate: 10, apply_to: 'all', min_sale_amount: 0 });
  for (const employee_id of ids) await api(page, 'POST', '/commissions/assignments', { employee_id, plan_id: plan.id, effective_from: '2020-01-01' });
}
const commissions = async (page, ...refs) => (await api(page, 'GET', '/commissions/records')).filter(r => refs.includes(r.source_ref)).map(r => ({ to: r.employee_id, type: r.source_type, amount: r.commission_amount }));

test('rentals go to the arranging rep unless the customer has a salesperson', async ({ page }) => {
  const s = `${Date.now()}`, [owner, arranger, other] = await people(page, s), who = await customers(page, s, owner);
  const cashier = await page.evaluate(() => App.currentUser.id);
  await plans(page, s, [owner, arranger, other, cashier]);
  const item = await api(page, 'POST', '/products', { sku: `ARR-${s}`, name: `Arranged Saw ${s}`, is_rental: 1, rental_rate: 40, branch_id: 1, stock_qty: 9 });
  const due = await page.evaluate(() => App._storeDay(new Date(Date.now() + 2 * 86400000)));
  const items = [{ product_id: item.id, quantity: 1 }];
  const pay = async id => {
    await api(page, 'PATCH', `/rentals/agreements/${id}/checkout`, { payment_method: 'cash', amount_tendered: 100000, employee_id: cashier });
    return credit(page, (await api(page, 'GET', `/rentals/agreements/${id}`)).checkout_transaction_id);
  };
  const rent = customer_id => api(page, 'POST', '/rentals/agreements', { customer_id, employee_id: arranger, branch_id: 1, due_date: due, items });
  expect(await pay((await rent(who.free)).id)).toEqual({ to: arranger, cashier });
  const owned = await rent(who.owned);
  expect(await pay(owned.id)).toEqual({ to: owner, cashier });

  // From a quotation: its rep, whoever converts it or took it over.
  const q = await api(page, 'POST', '/quotations', { quote_type: 'rental', customer_id: who.free, employee_id: arranger, branch_id: 1, due_date: due, items });
  await api(page, 'PATCH', `/quotations/${q.id}/reassign`, { employee_id: other });
  const a = await api(page, 'POST', `/quotations/${q.id}/convert`, { employee_id: cashier, branch_id: 1 });
  expect(await pay(a.id)).toEqual({ to: arranger, cashier });
  // Back again: the settlement follows, refunded at the desk or collected by a cashier.
  const group = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Administrator');
  const guard = await api(page, 'POST', '/employees', { first_name: 'Guard', last_name: `Arr${s}`, username: `guard${s}`, pin: `${s.slice(-6)}9`, password: 'pw-123456', must_change_password: 0, security_group_id: group.id, active: 1, is_security: 1 });
  const giveBack = async (id, damage_fee) => {
    await addPhoto(page, id, 'issue');
    await api(page, 'PATCH', `/rentals/agreements/${id}/issue`, { manager_pin: '1234', security_employee_id: guard.id, customer_signature: SIG, security_signature: SIG });
    await addPhoto(page, id, 'return');
    const out = (await api(page, 'GET', `/rentals/agreements/${id}`)).items[0];
    await api(page, 'PATCH', `/rentals/agreements/${id}/return`, { items: [{ item_id: out.id, quantity_returned: 1, condition_in: 'damaged', damage_fee }], duration_adjustment_override: 0, return_security_employee_id: guard.id, security_signature: SIG });
    return api(page, 'GET', `/rentals/agreements/${id}`);
  };
  expect((await credit(page, (await giveBack(a.id, 1)).settlement_transaction_id)).to).toBe(arranger);
  const owing = await rent(who.free);
  await pay(owing.id);
  expect((await giveBack(owing.id, 5000)).settlement_transaction_id).toBeNull();
  await api(page, 'PATCH', `/rentals/agreements/${owing.id}/collect-balance`, { payment_method: 'cash', amount_tendered: 100000, employee_id: cashier });
  expect(await credit(page, (await api(page, 'GET', `/rentals/agreements/${owing.id}`)).settlement_transaction_id)).toEqual({ to: arranger, cashier });

  // Commission goes to the same person, once a rental, never to the cashier.
  const only = async (ag, to) => {
    const full = await api(page, 'GET', `/rentals/agreements/${ag.id}`), numbers = [];
    for (const id of [full.checkout_transaction_id, full.settlement_transaction_id].filter(Boolean)) numbers.push((await api(page, 'GET', `/transactions/${id}`)).transaction_number);
    const got = await commissions(page, full.agreement_number, ...numbers);
    expect(got.map(({ to, type }) => ({ to, type }))).toEqual(to ? [{ to, type: 'rental' }] : []);
    return got[0]?.amount;
  };
  const earned = await only(a, arranger);
  await only(owing, arranger);
  const checkoutOf = async ag => (await api(page, 'GET', `/rentals/agreements/${ag.id}`)).checkout_transaction_id;
  const move = async (ids, salesperson_id) => api(page, 'PATCH', '/transactions/salesperson', { ids, salesperson_id, reason: 'test' });
  // Credited to someone else afterwards: it moves, for the same amount.
  const both = [await checkoutOf(a), (await api(page, 'GET', `/rentals/agreements/${a.id}`)).settlement_transaction_id];
  expect((await move(both, other)).commissions_moved).toBe(1);
  expect(await only(a, other)).toBe(earned);
  await move(both, arranger);
  expect(await only(a, arranger)).toBe(earned);
  // Before it's returned nothing is earned yet; the return then pays the new person, once.
  await move([await checkoutOf(owned)], other);
  await only(owned, null);
  await giveBack(owned.id, 1);
  await only(owned, other);

  // Three rentals, five tickets: counted as three.
  const today = await page.evaluate(() => App._storeDay(new Date()));
  const { reps: [r] } = await api(page, 'GET', `/reports/salesperson-performance?start=${today}&end=${today}&employee_id=${arranger}`);
  expect(r).toMatchObject({ quotes_created: 1, quotes_converted: 1, transaction_count: 3 });
  expect(r.departments.rental.transaction_count).toBe(3);
  expect(r.with_quote.total).toBeGreaterThan(0);
  expect(r.with_quote.total + r.without_quote.total).toBeCloseTo(r.total, 2);
});

test('repairs go to whoever opened the work order unless the customer has a salesperson', async ({ page }) => {
  const s = `${Date.now()}`, [owner, arranger] = await people(page, s), who = await customers(page, s, owner);
  const cashier = await page.evaluate(() => App.currentUser.id);
  const fee = await api(page, 'POST', '/products', { sku: `ARF-${s}`, name: `Assessment ${s}`, price: 50, is_service: 1, is_non_inventory: 1 });
  const db = createClient({ url: `file:${path.join(os.tmpdir(), 'pos-playwright', 'test.db')}` });
  await db.execute('PRAGMA busy_timeout = 10000');
  for (const [customer_id, to] of [[who.free, arranger], [who.owned, owner]]) {
    const wo = await api(page, 'POST', '/work-orders', { customer_id, employee_id: arranger, branch_id: 1, description: 'Sparks', item_label: 'Grinder', assessment_fee_product_id: fee.id });
    // The Service Center checkpoint is covered in wo-movements.spec.js.
    await db.execute({ sql: 'UPDATE work_orders SET movement_tracked = 0 WHERE id = ?', args: [wo.id] });
    await api(page, 'PATCH', `/work-orders/${wo.id}/assessment-paid`, { payment_method: 'cash', employee_id: cashier, branch_id: 1 });
    expect(await credit(page, (await api(page, 'GET', `/work-orders/${wo.id}`)).assessment_transaction_id)).toEqual({ to, cashier });
    await api(page, 'PATCH', `/work-orders/${wo.id}/estimate`, { estimate_labor: 200, estimate_consumables: 0, deposit_amount: 100, employee_id: cashier });
    await api(page, 'PATCH', `/work-orders/${wo.id}/deposit-paid`, { payment_method: 'cash', employee_id: cashier, branch_id: 1 });
    expect(await credit(page, (await api(page, 'GET', `/work-orders/${wo.id}`)).deposit_transaction_id)).toEqual({ to, cashier });
    await db.execute({ sql: "UPDATE work_orders SET status = 'awaiting_pickup', cashier_hold_at = CURRENT_TIMESTAMP WHERE id = ?", args: [wo.id] });
    await api(page, 'PATCH', `/work-orders/${wo.id}/final-payment`, { payment_method: 'cash', amount_tendered: 100000, employee_id: cashier, branch_id: 1 });
    expect(await credit(page, (await api(page, 'GET', `/work-orders/${wo.id}`)).final_transaction_id)).toEqual({ to, cashier });
  }
});
