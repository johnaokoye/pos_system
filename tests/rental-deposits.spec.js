import { test, expect } from './fixtures.js';

// Rental deposits aren't sales (lib/rentalDeposits.js, owner's rule
// 2026-12-01): the checkout counts only the rental fees, charges taken from the
// deposit at return (damage, extra time) count as sales that day, the refund
// left over is a payout — from the safe by default, or from a till, which
// then comes off that till's expected cash — and the till still counts the
// deposit cash it took.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const SIG = 'data:image/png;base64,' + PNG;
const r2 = n => Math.round(n * 100) / 100;

const addPhoto = (page, id, stage) => page.evaluate(async ([id, stage, png]) => {
  const fd = new FormData(); fd.append('stage', stage);
  fd.append('photo', new Blob([new Uint8Array(atob(png).split('').map(c => c.charCodeAt(0)))], { type: 'image/png' }), 'p.png');
  const r = await fetch(`/api/rentals/agreements/${id}/photos`, { method: 'POST', body: fd });
  if (!r.ok) throw new Error((await r.json()).error);
}, [id, stage, PNG]);

test('deposits stay out of sales; charges taken from them are sales; refunds come from the safe or a till', async ({ page }) => {
  const s = `${Date.now()}`;
  const branch = (await api(page, 'GET', '/branches')).find(b => b.active !== 0 && !b.is_warehouse);
  const admins = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Administrator');
  const guard = await api(page, 'POST', '/employees', { first_name: 'Dep', last_name: `Guard ${s}`, username: `dg${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: admins.id, active: 1, is_security: 1, default_branch_id: branch.id });
  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Deposit', last_name: `Renter ${s}`, phone: `876${s.slice(-7)}`, customer_type: 'cash', is_rental_customer: '1', rental_preapproved: '1' }] });
  const customer = (await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(`Renter ${s}`)}`))[0];
  const item = await api(page, 'POST', '/products', { sku: `DEP-${s}`, name: `Compactor ${s}`, is_rental: 1, rental_classification: 'tool', rental_rate: 100, branch_id: branch.id, stock_qty: 5 });
  const me = await page.evaluate(() => App.currentUser.id);
  const drawer = await api(page, 'POST', '/drawers', { name: `Deposit till ${s}`, branch_id: branch.id });
  const session = await api(page, 'POST', '/drawers/sessions', { drawer_id: drawer.id, branch_id: branch.id, employee_id: me, opening_float: 0 });
  const due = await page.evaluate(() => App._storeDay(new Date(Date.now() + 3 * 86400000)));
  const today = await page.evaluate(() => App._storeDay(new Date()));
  const sales = async () => api(page, 'GET', `/reports/sales?start=${today}&end=${today}&branch_id=${branch.id}`);

  // Out and back: checkout (cash, into the till), issue, return with a damage fee.
  const rentAndReturn = async damage => {
    const a = await api(page, 'POST', '/rentals/agreements', { customer_id: customer.id, branch_id: branch.id, due_date: due, items: [{ product_id: item.id, quantity: 1 }] });
    const co = await api(page, 'PATCH', `/rentals/agreements/${a.id}/checkout`, { payment_method: 'cash', amount_tendered: 1000000, drawer_session_id: session.id });
    await addPhoto(page, a.id, 'issue');
    await api(page, 'PATCH', `/rentals/agreements/${a.id}/issue`, { security_employee_id: guard.id, customer_signature: SIG, security_signature: SIG });
    const before = await sales();
    const full = await api(page, 'GET', `/rentals/agreements/${a.id}`);
    await addPhoto(page, a.id, 'return');
    await api(page, 'PATCH', `/rentals/agreements/${a.id}/return`, { items: [{ item_id: full.items[0].id, quantity_returned: 1, condition_in: 'damaged', damage_fee: damage }], duration_adjustment_override: 0, drawer_session_id: session.id, return_security_employee_id: guard.id, security_signature: SIG });
    return { a: await api(page, 'GET', `/rentals/agreements/${a.id}`), co, before };
  };

  const start = await sales();
  const { a, before } = await rentAndReturn(30);
  const checkout = await api(page, 'GET', `/transactions/${a.checkout_transaction_id}`);
  const settlement = await api(page, 'GET', `/transactions/${a.settlement_transaction_id}`);
  const deposit = a.deposit_total;
  expect(deposit).toBeGreaterThan(0);
  expect(checkout.rental_deposit).toBe(deposit);
  expect(settlement.rental_deposit).toBe(-deposit);
  // The charges taken from the deposit: the 30 damage fee plus the tax
  // true-up for the time actually used.
  const charges = r2(settlement.total + deposit);
  expect(settlement.items.some(i => i.product_name.startsWith('Damage Fee') && i.total === 30)).toBe(true);
  expect(settlement.payment_method).toBe('refund');

  // Checkout: only the rental fees are sales. Return: the charges are.
  expect(r2(before.summary.gross_sales - (start.summary.gross_sales || 0))).toBe(r2(checkout.total - deposit));
  const after = await sales();
  expect(r2(after.summary.gross_sales - before.summary.gross_sales)).toBe(charges);
  expect(r2(after.deposits.taken - (start.deposits?.taken || 0))).toBe(deposit);
  expect(r2(after.deposits.applied_to_charges - before.deposits.applied_to_charges)).toBe(charges);
  expect(r2(after.deposits.refund_due - before.deposits.refund_due)).toBe(r2(deposit - charges));
  expect(after.byMethod.find(m => m.payment_method === 'refund')).toBeUndefined();

  // The till: the deposit cash is in it; the settlement isn't money through it.
  let report = (await api(page, 'GET', `/drawers/sessions/${session.id}`)).report;
  const cashBefore = report.tenders.find(t => t.key === 'cash').expected;
  expect(cashBefore).toBe(checkout.total);
  expect(report.deposits_taken).toBe(deposit);
  expect(report.tenders.find(t => t.key === 'refund')).toBeUndefined();

  // Refund from the safe (the default): the till doesn't move.
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/deposit-return`, { method: 'cash' });
  report = (await api(page, 'GET', `/drawers/sessions/${session.id}`)).report;
  expect(report.tenders.find(t => t.key === 'cash').expected).toBe(cashBefore);
  expect((await api(page, 'GET', `/rentals/agreements/${a.id}`)).deposit_return_amount).toBe(r2(deposit - charges));
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${a.id}/deposit-return`, { method: 'cash' })).toMatch(/already recorded/);

  // A second rental refunded from the till: off its expected cash, listed as paid from it.
  const b = (await rentAndReturn(10)).a;
  const bCheckout = await api(page, 'GET', `/transactions/${b.checkout_transaction_id}`);
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${b.id}/deposit-return`, { method: 'bank_transfer', drawer_session_id: session.id })).toMatch(/Only a cash refund/);
  await api(page, 'PATCH', `/rentals/agreements/${b.id}/deposit-return`, { method: 'cash', drawer_session_id: session.id });
  report = (await api(page, 'GET', `/drawers/sessions/${session.id}`)).report;
  const bRefund = r2(-(await api(page, 'GET', `/transactions/${b.settlement_transaction_id}`)).total);
  expect(report.tenders.find(t => t.key === 'cash').expected).toBe(r2(cashBefore + bCheckout.total - bRefund));
  expect(report.refunds.find(r => r.kind === 'rental_deposit')).toMatchObject({ return_number: b.agreement_number, total: bRefund });

  // RetailPOS Books' feed: both refunds, each with the checkout that took the deposit.
  const feed = await api(page, 'GET', `/transactions/rental-deposit-refunds?start=${today}&end=${today}`);
  expect(feed.find(f => f.agreement_id === a.id)).toMatchObject({ method: 'cash', amount: r2(deposit - charges), drawer_session_id: null, checkout_transaction_id: a.checkout_transaction_id });
  expect(feed.find(f => f.agreement_id === b.id)).toMatchObject({ method: 'cash', amount: bRefund, drawer_session_id: session.id });
  const list = await api(page, 'GET', `/transactions?start=${today}&end=${today}&limit=500`);
  expect((list.transactions || list).find(t => t.id === a.settlement_transaction_id).rental_checkout_transaction_id).toBe(a.checkout_transaction_id);

  // The Record Refund dialog offers the safe first, then open tills.
  await page.evaluate(() => App.recordDepositReturn(1, 50, 'X', 'cash', ''));
  await expect(page.locator('#dr-from option').first()).toHaveText(/Safe/);
  await expect(page.locator('#dr-from option', { hasText: `Deposit till ${s}` })).toHaveCount(1);
});
