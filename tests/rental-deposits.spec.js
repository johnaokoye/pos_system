import { test, expect, refundsDueRoute } from './fixtures.js';
import { request } from '@playwright/test';
import { fakeSmtp } from './support/fake-smtp.js';

// Rental deposits aren't sales (lib/rentalDeposits.js, owner's rule
// 2026-12-01): the checkout counts only the rental fees, charges taken from the
// deposit at return (damage, extra time) count as sales that day, the refund
// left over is a payout, and the till still counts the deposit cash it took.
// Finance's refund rules: all or part as store credit; the rest in cash from
// the office till (the default) or another till, which then comes off its
// expected cash — only on a cash / debit card deposit, J$10,000 or less;
// everything else by bank transfer through a Payables customer refund
// request.
// The shared login answers the refunds-to-request list empty; this file reads the real one.
test.beforeEach(async ({ page }) => { await page.unroute(refundsDueRoute); });

const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const SIG = 'data:image/png;base64,' + PNG;
const r2 = n => Math.round(n * 100) / 100;

// A second Administrator, in its own session (no one approves their own request).
async function asOther(page, username) {
  const origin = new URL(page.url()).origin;
  const ctx = await request.newContext({ baseURL: origin });
  const r = await ctx.post('/api/employees/login', { data: { username, password: 'pw-123456' } });
  if (!r.ok()) throw new Error(`login ${username}: ${(await r.json()).error}`);
  return ctx;
}

const addPhoto = (page, id, stage) => page.evaluate(async ([id, stage, png]) => {
  const fd = new FormData(); fd.append('stage', stage);
  fd.append('photo', new Blob([new Uint8Array(atob(png).split('').map(c => c.charCodeAt(0)))], { type: 'image/png' }), 'p.png');
  const r = await fetch(`/api/rentals/agreements/${id}/photos`, { method: 'POST', body: fd });
  if (!r.ok) throw new Error((await r.json()).error);
}, [id, stage, PNG]);

test('deposits stay out of sales; charges taken from them are sales; refunds come from the office till or another till', async ({ page }) => {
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
  const rentAndReturn = async (damage, payment_method = 'cash') => {
    const a = await api(page, 'POST', '/rentals/agreements', { customer_id: customer.id, branch_id: branch.id, due_date: due, items: [{ product_id: item.id, quantity: 1 }] });
    const co = await api(page, 'PATCH', `/rentals/agreements/${a.id}/checkout`, { payment_method, amount_tendered: payment_method === 'cash' ? 1000000 : undefined, drawer_session_id: session.id });
    await addPhoto(page, a.id, 'issue');
    await api(page, 'PATCH', `/rentals/agreements/${a.id}/issue`, { manager_pin: '1234', security_employee_id: guard.id, customer_signature: SIG, security_signature: SIG });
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

  // Refund from the office till (the default): the POS till doesn't move.
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/deposit-return`, { method: 'cash' });
  report = (await api(page, 'GET', `/drawers/sessions/${session.id}`)).report;
  expect(report.tenders.find(t => t.key === 'cash').expected).toBe(cashBefore);
  expect((await api(page, 'GET', `/rentals/agreements/${a.id}`)).deposit_return_amount).toBe(r2(deposit - charges));
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${a.id}/deposit-return`, { method: 'cash' })).toMatch(/already recorded/);

  // A second rental refunded from the till: off its expected cash, listed as paid from it.
  const b = (await rentAndReturn(10)).a;
  const bCheckout = await api(page, 'GET', `/transactions/${b.checkout_transaction_id}`);
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${b.id}/deposit-return`, { method: 'bank_transfer', drawer_session_id: session.id })).toMatch(/through Payables/);
  await api(page, 'PATCH', `/rentals/agreements/${b.id}/deposit-return`, { method: 'cash', drawer_session_id: session.id });
  report = (await api(page, 'GET', `/drawers/sessions/${session.id}`)).report;
  const bRefund = r2(-(await api(page, 'GET', `/transactions/${b.settlement_transaction_id}`)).total);
  expect(report.tenders.find(t => t.key === 'cash').expected).toBe(r2(cashBefore + bCheckout.total - bRefund));
  expect(report.refunds.find(r => r.kind === 'rental_deposit')).toMatchObject({ return_number: b.agreement_number, total: bRefund });

  // RetailPOS Books' feed: both refunds, each with the checkout that took the deposit.
  const feed = await api(page, 'GET', `/transactions/rental-deposit-refunds?start=${today}&end=${today}`);
  expect(feed.find(f => f.agreement_id === a.id)).toMatchObject({ kind: 'refund', method: 'cash', amount: r2(deposit - charges), drawer_session_id: null, checkout_transaction_id: a.checkout_transaction_id });
  expect(feed.find(f => f.agreement_id === b.id)).toMatchObject({ method: 'cash', amount: bRefund, drawer_session_id: session.id });
  const list = await api(page, 'GET', `/transactions?start=${today}&end=${today}&limit=500`);
  expect((list.transactions || list).find(t => t.id === a.settlement_transaction_id).rental_checkout_transaction_id).toBe(a.checkout_transaction_id);

  // The Pay Cash Refund dialog offers the office till first, then open tills.
  await page.evaluate(() => App.recordDepositReturn(1, 50, 'X', 'cash', ''));
  await expect(page.locator('#dr-from option').first()).toHaveText(/Office Till/);
  await expect(page.locator('#dr-from option', { hasText: `Deposit till ${s}` })).toHaveCount(1);
});

test('part store credit, the rest by bank transfer through Payables; the deposits held list', async ({ page }) => {
  const s = `${Date.now()}`;
  const branch = (await api(page, 'GET', '/branches')).find(b => b.active !== 0 && !b.is_warehouse);
  const admins = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Administrator');
  const guard = await api(page, 'POST', '/employees', { first_name: 'Dep', last_name: `Guard ${s}`, username: `dh${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: admins.id, active: 1, is_security: 1, default_branch_id: branch.id });
  const approver = `crr${s}`;
  await api(page, 'POST', '/employees', { first_name: 'Refund', last_name: 'Approver', username: approver, pin: String(Number(s.slice(-6)) + 1).padStart(6, '0').slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: admins.id, active: 1 });
  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Bank', last_name: `Renter ${s}`, phone: `877${s.slice(-7)}`, customer_type: 'cash', is_rental_customer: '1', rental_preapproved: '1' }] });
  const customer = (await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(`Renter ${s}`)}`))[0];
  const item = await api(page, 'POST', '/products', { sku: `DEPB-${s}`, name: `Mixer ${s}`, is_rental: 1, rental_classification: 'tool', rental_rate: 100, branch_id: branch.id, stock_qty: 5 });
  const due = await page.evaluate(() => App._storeDay(new Date(Date.now() + 3 * 86400000)));
  const today = await page.evaluate(() => App._storeDay(new Date()));
  const base = await page.evaluate(() => App._baseCurrency());
  const key = (await api(page, 'POST', '/api-keys', { name: `Books ${s}`, scopes: ['payables:read', 'payables:write'] })).key;
  const booksId = Number(s.slice(-7)) + 7;
  expect((await page.request.put('/api/payables/bank-accounts', { headers: { 'X-API-Key': key }, data: [{ id: booksId, name: `Refunds ${s}`, bank_name: 'NCB', last4: '9876', currency: base, gl_code: '1015', active: true }] })).ok()).toBeTruthy();
  const bank = (await api(page, 'GET', '/payables/payment-requests/bank-accounts')).find(b => b.books_id === booksId);

  // A card deposit: out, so the whole deposit is held.
  const a = await api(page, 'POST', '/rentals/agreements', { customer_id: customer.id, branch_id: branch.id, due_date: due, items: [{ product_id: item.id, quantity: 1 }] });
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/checkout`, { payment_method: 'credit_card' });
  await addPhoto(page, a.id, 'issue');
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/issue`, { manager_pin: '1234', security_employee_id: guard.id, customer_signature: SIG, security_signature: SIG });
  let held = await api(page, 'GET', '/transactions/rental-deposits-held');
  const out = held.deposits.find(d => d.agreement_id === a.id);
  expect(out).toMatchObject({ state: 'out', customer_id: customer.id, checkout_transaction_id: (await api(page, 'GET', `/rentals/agreements/${a.id}`)).checkout_transaction_id });
  expect(out.held).toBe(out.deposit_total);

  const full = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  await addPhoto(page, a.id, 'return');
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/return`, { items: [{ item_id: full.items[0].id, quantity_returned: 1, condition_in: 'good' }], duration_adjustment_override: 0, return_security_employee_id: guard.id, security_signature: SIG });
  const back = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  const refundDue = r2(-back.settlement_total);
  expect(refundDue).toBeGreaterThan(0);
  expect(back.required_deposit_return_method).toBe('bank_transfer');

  // Part as store credit; the rest can't be cash (card deposit).
  const credit = r2(Math.floor(refundDue / 3));
  await api(page, 'POST', `/rentals/agreements/${a.id}/credit-note`, { amount: credit });
  const rest = r2(refundDue - credit);
  const after = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  expect(after.deposit_refund_remaining).toBe(rest);
  expect(after.deposit_return_method).toBeNull();
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${a.id}/deposit-return`, { method: 'cash' })).toMatch(/bank transfer/);
  held = await api(page, 'GET', '/transactions/rental-deposits-held');
  expect(held.deposits.find(d => d.agreement_id === a.id)).toMatchObject({ state: 'refund_due', held: rest });

  // Payables: listed as owed, raised, approved by someone else, paid.
  const owed = (await api(page, 'GET', '/payables/customer-refunds/due')).find(d => d.agreement_id === a.id);
  expect(owed).toMatchObject({ remaining: rest, store_credit: credit, checkout_transaction_id: back.checkout_transaction_id });
  expect(await attempt(page, 'POST', '/payables/customer-refunds', { rental_agreement_id: a.id, payee_name: 'Bank Renter' })).toMatch(/bank/);

  // Emailed to the Payables address once (off while it's blank).
  const smtp = await fakeSmtp();
  const oldSettings = await api(page, 'GET', '/settings');
  const mailed = () => smtp.mails.filter(m => m.body.includes(a.agreement_number));
  expect(await api(page, 'POST', '/payables/customer-refunds/email-due')).toMatchObject({ skipped: 'disabled' });
  await page.evaluate(() => App.showSection('settings'));
  await expect(page.locator('#s-refund-email')).toBeAttached();
  await api(page, 'PUT', '/settings', { payables_refund_email: `pay${s}@example.com, second${s}@example.com`, email_smtp_host: '', email_smtp_user: '' });
  expect(await attempt(page, 'POST', '/payables/customer-refunds/email-due')).toMatch(/SMTP not configured/);
  await api(page, 'PUT', '/settings', { email_smtp_host: '127.0.0.1', email_smtp_port: String(smtp.port), email_smtp_secure: 'false' });
  expect((await api(page, 'POST', '/payables/customer-refunds/email-due')).sent).toBeGreaterThan(0);
  expect(mailed()).toHaveLength(1);
  expect(mailed()[0].to).toEqual([`pay${s}@example.com`, `second${s}@example.com`]);
  expect(mailed()[0].body).toContain(`Bank Renter ${s}`);
  expect(mailed()[0].body).toContain(rest.toLocaleString('en-US', { minimumFractionDigits: 2 }));
  await api(page, 'POST', '/payables/customer-refunds/email-due');
  expect(mailed()).toHaveLength(1);

  // Whoever raises requests is told once, with the form a click away; the
  // badge counts it. A cancelled request announces it again.
  const card = page.locator('#notify-stack .notify-card', { hasText: a.agreement_number });
  const poll = () => page.evaluate(() => App._pollPayablesInbox());
  await page.evaluate(async id => {
    const others = (await App.api('GET', '/payables/customer-refunds/due')).filter(d => d.agreement_id !== id);
    localStorage.setItem(`apRefundsSeen:${App.currentUser.id}`, JSON.stringify(others.map(d => `${d.agreement_id}:${d.last_request_id || 0}`)));
    document.getElementById('notify-stack')?.remove();
  }, a.id);
  await poll();
  await expect(card).toHaveCount(1);
  await expect(card).toContainText(`Bank Renter ${s}`);
  await expect(card).toContainText(await page.evaluate(n => App.fmt(n), rest));
  const counted = await page.evaluate(() => App._apRefundsDue);
  expect(counted).toBeGreaterThan(0);
  await expect(page.locator('.nav-item[data-section="accounts-hub"] .ap-inbox')).toHaveAttribute('title', /rental deposit refunds? to request/);
  await poll();
  await expect(card).toHaveCount(1);
  await card.getByRole('button', { name: 'Raise Request' }).click();
  await expect(page.locator('#crr-payee')).toHaveValue(`Bank Renter ${s}`);
  await expect(card).toHaveCount(0);
  await page.fill('#crr-bank', 'JN');
  await page.fill('#crr-account', '555');
  await page.click('#crr-save');
  await expect.poll(() => page.evaluate(() => App._apRefundsDue)).toBe(counted - 1);
  const first = (await api(page, 'GET', '/payables/customer-refunds?status=submitted')).find(r => r.rental_agreement_id === a.id);
  await api(page, 'POST', `/payables/customer-refunds/${first.id}/cancel`, { reason: 'Wrong account' });
  await poll();
  await expect(card).toContainText(`${first.request_number} was cancelled`);
  await api(page, 'POST', '/payables/customer-refunds/email-due');
  expect(mailed()).toHaveLength(2);
  expect(mailed()[1].body).toContain(`${first.request_number} was cancelled`);
  await api(page, 'PUT', '/settings', { payables_refund_email: '', email_smtp_host: oldSettings.email_smtp_host || '', email_smtp_port: oldSettings.email_smtp_port || '', email_smtp_user: oldSettings.email_smtp_user || '', email_smtp_secure: oldSettings.email_smtp_secure || '' });
  smtp.close();
  // Someone who can't raise requests isn't told.
  await page.evaluate(() => {
    document.getElementById('notify-stack')?.remove();
    localStorage.removeItem(`apRefundsSeen:${App.currentUser.id}`);
    window._can = App.can; App.can = k => k !== 'payables_requests' && window._can.call(App, k);
  });
  await poll();
  await expect(card).toHaveCount(0);
  await page.evaluate(() => { App.can = window._can; });

  const req = await api(page, 'POST', '/payables/customer-refunds', { rental_agreement_id: a.id, payee_name: `Bank Renter ${s}`, bank_name: 'NCB', account_number: '123456789', account_type: 'savings' });
  expect(req).toMatchObject({ status: 'submitted', amount: rest, customer_id: customer.id, agreement_number: a.agreement_number });
  expect(await attempt(page, 'POST', '/payables/customer-refunds', { rental_agreement_id: a.id, payee_name: 'x', bank_name: 'x', account_number: '1' })).toMatch(/already open/);
  expect(await attempt(page, 'POST', `/rentals/agreements/${a.id}/credit-note`, { amount: 1 })).toMatch(/already been issued|cancel it in Payables/);
  expect(await attempt(page, 'POST', `/payables/customer-refunds/${req.id}/approve`, { signature: SIG })).toMatch(/someone else/);
  expect((await api(page, 'GET', `/rentals/agreements/${a.id}`)).refund_request_number).toBe(req.request_number);
  const other = await asOther(page, approver);
  const ok = await other.post(`/api/payables/customer-refunds/${req.id}/approve`, { data: { signature: SIG } });
  expect(ok.ok()).toBeTruthy();
  await other.dispose();
  expect(await attempt(page, 'POST', `/payables/customer-refunds/${req.id}/pay`, { bank_account_id: bank.id, payment_date: today })).toMatch(/reference/);
  const paid = await api(page, 'POST', `/payables/customer-refunds/${req.id}/pay`, { bank_account_id: bank.id, payment_date: today, reference: `TRF-${s}` });
  expect(paid).toMatchObject({ status: 'paid', payment_reference: `TRF-${s}`, bank_account_id: bank.id });

  const done = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  expect(done).toMatchObject({ deposit_return_method: 'bank_transfer', deposit_return_amount: rest, deposit_return_reference: `TRF-${s}`, credit_note_amount: credit });
  expect(done.deposit_refund_remaining).toBeUndefined();
  held = await api(page, 'GET', '/transactions/rental-deposits-held');
  expect(held.deposits.find(d => d.agreement_id === a.id)).toBeUndefined();
  expect((await api(page, 'GET', '/payables/customer-refunds/due')).find(d => d.agreement_id === a.id)).toBeUndefined();

  // Books' feed: the store credit part and the bank transfer part, with the bank's GL code.
  const feed = (await api(page, 'GET', `/transactions/rental-deposit-refunds?start=${today}&end=${today}`)).filter(f => f.agreement_id === a.id);
  expect(feed.find(f => f.kind === 'store_credit')).toMatchObject({ method: 'store_credit', amount: credit });
  expect(feed.find(f => f.kind === 'refund')).toMatchObject({ method: 'bank_transfer', amount: rest, request_number: req.request_number, bank_gl_code: '1015', paid_date: today });

  // The Payables tab lists it.
  await page.evaluate(() => { App._apTab = 'cust-refunds'; App._crrFilter = { status: 'paid', q: '' }; App.showSection('payables'); });
  await expect(page.locator('#ap-tab-body')).toContainText(req.request_number);
});
