import { test, expect } from './fixtures.js';

// Accounts → Lodgments: money from counted drawers and elsewhere is lodged
// once, checked to the statement by someone else, and followed in the report.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);
let n = 0;
const stamp = () => `${Date.now()}${++n}`;
const today = page => page.evaluate(() => App._storeDay(new Date()));

async function login(page, username, password) {
  await page.goto('about:blank'); await page.context().clearCookies(); await page.goto('/');
  await page.fill('#login-user', username); await page.fill('#login-pass', password);
  await page.click('button.login-btn');
  await page.waitForFunction(() => App.currentUser && document.querySelector('#content').innerHTML.length > 0);
}
async function person(page, permissions) {
  const s = stamp(), username = `ldg${s}`;
  const g = await api(page, 'POST', '/security-groups', { name: `Ldg ${s}`, permissions });
  const e = await api(page, 'POST', '/employees', { first_name: 'Ldg', last_name: s, username, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: g.id, active: 1 });
  return { username, id: e.id };
}

// Someone with everything the admin has, who can also count anyone's drawer.
test.beforeEach(async ({ page }) => {
  // Notices from other specs' records would cover the buttons.
  await page.addInitScript(() => addEventListener('DOMContentLoaded', () => { const s = document.createElement('style'); s.textContent = '#notify-stack{display:none!important}'; document.head.append(s); }));
  const admin = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Administrator').permissions;
  const p = await person(page, { ...admin, drawers_reconcile_all: true });
  await login(page, p.username, 'pw-123456');
});

// Bank accounts in the base currency and a foreign one (100 base per unit).
async function setup(page) {
  const s = stamp(), base = (await api(page, 'GET', '/settings/currency')).base, fx = base === 'USD' ? 'JMD' : 'USD';
  await api(page, 'PUT', '/settings', { alt_currencies: JSON.stringify([{ code: fx, base_per_unit: 100, rate: 0.01 }]) });
  const key = (await api(page, 'POST', '/api-keys', { name: `Books ${s}`, scopes: ['payables:read', 'payables:write'] })).key;
  const id = Number(s.slice(-9));
  const put = await page.request.put('/api/payables/bank-accounts', { headers: { 'X-API-Key': key }, data: [
    { id, name: `Main ${s}`, bank_name: 'NCB', last4: '1111', currency: base, active: true }, { id: id + 1, name: `Foreign ${s}`, bank_name: 'NCB', last4: '2222', currency: fx, active: true }] });
  expect(put.ok()).toBeTruthy();
  const { banks } = await api(page, 'GET', '/lodgments/setup');
  return { base, fx, bank: banks.find(b => b.name === `Main ${s}`), fxBank: banks.find(b => b.name === `Foreign ${s}`), booksKey: key };
}

// A drawer of someone's, with a cash, debit, credit and cheque sale in it.
async function drawer(page, { count = true, counted = {}, notes = [] } = {}) {
  const who = await person(page, { pos: true });
  const d = await api(page, 'POST', '/drawers', { name: `Ldg till ${stamp()}`, branch_id: 1 });
  const session = await api(page, 'POST', '/drawers/sessions', { drawer_id: d.id, branch_id: 1, employee_id: who.id, opening_float: 50 });
  const p = await page.evaluate(() => App.api('GET', '/products').then(ps => ps.find(x => !x.is_rental && !x.has_variations && x.stock_qty > 20 && x.price > 0)));
  let total;
  for (const m of ['cash', 'debit_card', 'credit_card', 'check']) total = (await api(page, 'POST', '/transactions', { items: [{ product_id: p.id, quantity: 1 }], branch_id: 1, employee_id: who.id, payment_method: m, amount_tendered: 100000, drawer_session_id: session.id })).total;
  await api(page, 'PATCH', `/drawers/sessions/${session.id}/close`, {});
  if (count) await api(page, 'POST', `/drawers/sessions/${session.id}/reconcile`, { float_returned: 50, cash_counted: total, debit_card_counted: total, credit_card_counted: total, check_counted: total, note_counts: notes, ...counted });
  await api(page, 'DELETE', `/drawers/${d.id}`);
  return { id: session.id, total };
}
const fundsOf = async (page, id) => (await api(page, 'GET', '/lodgments/funds')).funds.filter(f => f.source_type === 'drawer' && f.source_id === id);
const pick = (funds, method) => funds.find(f => f.method === method);
const report = (page, q = '') => api(page, 'GET', `/reports/lodgments?${q}`);

test('a drawer is available once counted, by payment method and currency', async ({ page }) => {
  const { base, fx } = await setup(page);
  const waiting = await drawer(page, { count: false });
  const before = await api(page, 'GET', '/lodgments/funds');
  expect(before.funds.some(f => f.source_type === 'drawer' && f.source_id === waiting.id)).toBe(false);
  expect(before.awaiting.find(a => a.id === waiting.id).recorded).toBeCloseTo(waiting.total * 4, 2);

  const note = (await api(page, 'GET', '/denominations')).find(d => d.currency === fx && d.value === 10)
    || await api(page, 'POST', '/denominations', { currency: fx, value: 10, label: '$10' });
  // 2 foreign tens are worth 2,000 of the 2,500 cash counted.
  const d = await drawer(page, { counted: { cash_counted: 2500, debit_card_counted: 30, credit_card_counted: 70 }, notes: [{ denomination_id: note.id, quantity: 2 }] });
  const funds = await fundsOf(page, d.id);
  expect(funds.map(f => [f.method_label, f.amount]).sort()).toEqual([[`${base} Cash`, 500], [`${fx} Cash`, 20], ['Cheque', Math.round(d.total * 100) / 100], ['Credit Card', 70], ['Debit Card', 30]].sort());
  expect((await api(page, 'GET', `/drawers/sessions/${d.id}`)).reconciliation.card_counted).toBe(100);
  const behind = await api(page, 'GET', `/lodgments/fund-detail?source_type=drawer&source_id=${d.id}&method=debit_card`);
  expect(behind.map(x => x.amount)).toEqual([d.total]);

  // An older count has one card figure: split by what was sold on debit.
  const old = await drawer(page, { counted: { debit_card_counted: null, credit_card_counted: null, card_counted: 1000 } });
  const f = await fundsOf(page, old.id);
  expect(pick(f, 'debit_card').amount).toBeCloseTo(old.total, 2);
  expect(pick(f, 'credit_card').amount).toBeCloseTo(1000 - old.total, 2);
  expect(pick(f, 'debit_card').note).toContain('worked out from the sales');
});

test('full and partial lodgments never take the same money twice', async ({ page }) => {
  const { bank, fxBank } = await setup(page);
  const a = await drawer(page, { counted: { cash_counted: 1000 } }), b = await drawer(page, { counted: { cash_counted: 500 } });
  const [fa, fb] = [await fundsOf(page, a.id), await fundsOf(page, b.id)], cashA = pick(fa, 'cash'), cashB = pick(fb, 'cash');
  const body = (lines, extra) => ({ bank_account_id: bank.id, reference: `S${stamp()}`, lines, lodge: true, ...extra });
  // Two drawers in one lodgment, 400 of the first held back.
  const one = await api(page, 'POST', '/lodgments', body([{ key: cashA.key, amount: 600 }, { key: cashB.key }], { actual_amount: 1100 }));
  expect(one).toMatchObject({ status: 'lodged', expected_amount: 1100, variance: 0 });
  expect(pick(await fundsOf(page, a.id), 'cash').remaining).toBe(400);
  expect(pick(await fundsOf(page, b.id), 'cash')).toBeUndefined();
  expect(await attempt(page, 'POST', '/lodgments', body([{ key: cashB.key }], { actual_amount: 500 }))).toContain('already been lodged');
  expect(await attempt(page, 'POST', '/lodgments', body([{ key: cashA.key, amount: 401 }], { actual_amount: 401 }))).toContain('Only 400.00');
  // Two at once: one of them gets it.
  const both = await page.evaluate(([x, y]) => Promise.all([x, y].map(d => App.api('POST', '/lodgments', d).then(() => 'ok', e => e.message))), [body([{ key: cashA.key }], { actual_amount: 400 }), body([{ key: cashA.key }], { actual_amount: 400 })]);
  expect(both.filter(r => r === 'ok')).toHaveLength(1);

  // Rules on a lodgment.
  const check = pick(fa, 'check'), card = pick(fa, 'credit_card');
  expect(await attempt(page, 'POST', '/lodgments', body([{ key: check.key }, { key: card.key }], { actual_amount: 1 }))).toContain('separately');
  expect(await attempt(page, 'POST', '/lodgments', body([{ key: check.key }], { bank_account_id: fxBank.id, actual_amount: 1 }))).toContain('account');
  expect(await attempt(page, 'POST', '/lodgments', body([{ key: check.key }], { actual_amount: check.amount - 1 }))).toContain('1.00 short');
  expect(await attempt(page, 'POST', '/lodgments', body([{ key: check.key }], { actual_amount: check.amount, reference: one.reference }))).toContain(one.lodgment_number);
  // A void frees the money.
  await api(page, 'POST', `/lodgments/${one.id}/void`, { reason: 'Wrong account' });
  expect(pick(await fundsOf(page, b.id), 'cash').remaining).toBe(500);
});

test('card settlement with charges, verified by someone else, in the report', async ({ page }) => {
  const { bank } = await setup(page);
  const d = await drawer(page, { counted: { cash_counted: 300, debit_card_counted: 400, credit_card_counted: 600 } });
  const f = await fundsOf(page, d.id), day = await today(page);
  const g = await api(page, 'POST', '/lodgments', { bank_account_id: bank.id, reference: `B${stamp()}`, lines: [{ key: pick(f, 'debit_card').key }, { key: pick(f, 'credit_card').key }], actual_amount: 975, bank_charges: 25, lodge: true });
  expect(g).toMatchObject({ kind: 'card_settlement', variance: 0 });
  const statement = { statement_date: day, statement_amount: 965 };
  expect(await attempt(page, 'POST', `/lodgments/${g.id}/verify`, statement)).toContain('someone else');

  const mine = async () => (await report(page, `bank_account_id=${bank.id}`));
  let r = await mine();
  expect(r.summary[0]).toMatchObject({ collections: 1000, lodged: 975, charges: 25, unverified: 975, verified: 0, outstanding: 0 });

  const checker = await person(page, { lodgments_verify: true });
  await login(page, checker.username, 'pw-123456');
  expect(await attempt(page, 'POST', '/lodgments', {})).toContain('lodgments_prepare');
  expect(await attempt(page, 'POST', `/lodgments/${g.id}/verify`, statement)).toContain('10.00 short');
  await page.evaluate(() => App.showSection('lodgments'));
  await page.evaluate(id => App.viewLodgment(id), g.id);
  await page.click('text=Verify Against Statement');
  await page.fill('#ldv-amount', '965');
  await expect(page.locator('#ldv-diff')).toContainText('10.00 short of');
  await page.fill('#ldv-reason', 'Chargeback');
  await page.locator('.modal-footer').getByRole('button', { name: 'Verify' }).click();
  await expect(page.locator('.modal')).toContainText('Chargeback');
  r = await mine();
  expect(r.summary[0]).toMatchObject({ lodged: 965, verified: 965, unverified: 0, short: 10 });
  expect(r.rows.map(x => [x.method, x.expected, x.charges, x.variance, x.actual]).sort()).toEqual([['credit_card', 600, 15, -6, 579], ['debit_card', 400, 10, -4, 386]]);
  expect(await attempt(page, 'POST', `/lodgments/${g.id}/void`, { reason: 'x' })).toContain('lodgments_void');
});

test('money received outside the POS', async ({ page }) => {
  const { bank, base } = await setup(page);
  const r = await api(page, 'POST', '/lodgments/receipts', { category: 'property_rental', branch_id: 1, received_from: 'Tenant A', received_date: await today(page), method: 'cash', amount: 800 });
  const { funds } = await api(page, 'GET', '/lodgments/funds'), f = funds.find(x => x.source_ref === r.receipt_number);
  expect(f).toMatchObject({ source: 'property_rental', amount: 800, currency: base, received_from: 'Tenant A' });
  const g = await api(page, 'POST', '/lodgments', { bank_account_id: bank.id, lines: [{ key: f.key }] });
  expect(g.status).toBe('draft');
  expect(await attempt(page, 'POST', `/lodgments/receipts/${r.id}/void`, { reason: 'x' })).toContain(g.lodgment_number);
  // On a draft it's held but still outstanding.
  expect((await report(page, `bank_account_id=${bank.id}`)).summary[0]).toMatchObject({ draft: 800, outstanding: 800, lodged: 0, available: 0 });
  await api(page, 'POST', `/lodgments/${g.id}/void`, {});
  await api(page, 'POST', `/lodgments/receipts/${r.id}/void`, { reason: 'Entered twice' });
  expect((await api(page, 'GET', '/lodgments/funds')).funds.some(x => x.source_ref === r.receipt_number)).toBe(false);
});

test('RetailPOS Books reads verified lodgments, posts them once and reverses voided ones', async ({ page }) => {
  const { bank } = await setup(page);
  const today = await page.evaluate(() => App._storeDay(new Date())), s = stamp();
  const receipt = (category, books_reference) => api(page, 'POST', '/lodgments/receipts', { category, method: 'cash', amount: 500, received_from: `Tenant ${s}`, received_date: today, branch_id: 1, books_reference });
  const rent = await receipt('property_rental'), known = await receipt('accounts', 'JE-9');
  const g = await api(page, 'POST', '/lodgments', { bank_account_id: bank.id, lodgment_date: today, reference: `BK-${s}`, actual_amount: 990, variance_reason: 'Torn note', lodge: true, lines: [{ key: `receipt:${rent.id}:cash:${bank.currency}` }, { key: `receipt:${known.id}:cash:${bank.currency}` }] });
  const feed = async () => (await api(page, 'GET', `/lodgments/postings-feed?start=${today}`)).find(x => x.id === g.id);
  const ack = b => attempt(page, 'POST', '/lodgments/postings-ack', { id: g.id, ...b });
  expect(await feed()).toBeUndefined();
  expect(await ack({ status: 'posted', external_ref: 'JE-1' })).toContain('not found');
  const admin = (await api(page, 'GET', '/security-groups')).find(x => x.name === 'Administrator').permissions;
  await login(page, (await person(page, admin)).username, 'pw-123456');
  await api(page, 'POST', `/lodgments/${g.id}/verify`, { statement_date: today, statement_amount: 990 });
  // Only the rent was never posted; the other receipt is already in Books.
  expect(await feed()).toMatchObject({ action: 'post', external_id: `lodgment:${g.id}`, actual: 990, variance: -10, bank_charges: 0, expected: 1000, rate: 1, outside: { property_rental: 500 }, payments: [] });
  await ack({ status: 'waiting', error: 'Set the property rent account' });
  await page.evaluate(id => App.viewLodgment(id), g.id);
  await expect(page.locator('#ldg-print')).toContainText('Not posted yet — Set the property rent account');
  expect((await feed()).status).toBe('waiting');
  expect(await ack({ status: 'posted', external_ref: 'JE-1' })).toBe('accepted');
  expect(await ack({ status: 'posted', external_ref: 'JE-1' })).toBe('accepted');
  expect(await ack({ status: 'posted', external_ref: 'JE-2' })).toContain('duplicate entry JE-2 refused');
  expect(await feed()).toBeUndefined();
  await page.evaluate(id => App.viewLodgment(id), g.id);
  await expect(page.locator('#ldg-print')).toContainText('Posted as JE-1');
  await api(page, 'POST', `/lodgments/${g.id}/void`, { reason: 'Wrong account' });
  expect(await feed()).toMatchObject({ action: 'reverse' });
  expect(await ack({ status: 'reversed' })).toBe('accepted');
  expect(await feed()).toBeUndefined();
});

test('a deposit refund paid from the office till comes off the cash to lodge', async ({ page }) => {
  const { bank } = await setup(page);
  const s = stamp(), PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', SIG = `data:image/png;base64,${PNG}`;
  const guard = await api(page, 'POST', '/employees', { first_name: 'Ldg', last_name: `Guard ${s}`, username: `lg${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, active: 1, is_security: 1, default_branch_id: 1 });
  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Lodge', last_name: `Renter ${s}`, phone: `876${s.slice(-7)}`, customer_type: 'cash', is_rental_customer: '1', rental_preapproved: '1' }] });
  const customer = (await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(`Renter ${s}`)}`))[0];
  const item = await api(page, 'POST', '/products', { sku: `LDG-${s}`, name: `Mixer ${s}`, is_rental: 1, rental_classification: 'tool', rental_rate: 100, branch_id: 1, stock_qty: 5 });
  const photo = (id, stage) => page.evaluate(async ([id, stage, png]) => {
    const fd = new FormData(); fd.append('stage', stage);
    fd.append('photo', new Blob([new Uint8Array(atob(png).split('').map(c => c.charCodeAt(0)))], { type: 'image/png' }), 'p.png');
    const r = await fetch(`/api/rentals/agreements/${id}/photos`, { method: 'POST', body: fd });
    if (!r.ok) throw new Error((await r.json()).error);
  }, [id, stage, PNG]);
  const due = await page.evaluate(() => App._storeDay(new Date(Date.now() + 3 * 86400000)));
  const a = await api(page, 'POST', '/rentals/agreements', { customer_id: customer.id, branch_id: 1, due_date: due, items: [{ product_id: item.id, quantity: 1 }] });
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/checkout`, { payment_method: 'cash', amount_tendered: 1000000 });
  await photo(a.id, 'issue');
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/issue`, { manager_pin: '1234', security_employee_id: guard.id, customer_signature: SIG, security_signature: SIG });
  await photo(a.id, 'return');
  const full = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/return`, { items: [{ item_id: full.items[0].id, quantity_returned: 1, condition_in: 'good' }], return_security_employee_id: guard.id, security_signature: SIG });
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/deposit-return`, { method: 'cash' });
  const paid = (await api(page, 'GET', `/rentals/agreements/${a.id}`));
  const { funds } = await api(page, 'GET', '/lodgments/funds');
  // Taken with no drawer, so the rental itself is listed; the settlement isn't money in.
  const taken = funds.filter(f => f.source_type === 'transaction' && [paid.checkout_transaction_id, paid.settlement_transaction_id].includes(f.source_id));
  expect(taken).toHaveLength(1);
  expect(taken[0]).toMatchObject({ source: 'rental', source_id: paid.checkout_transaction_id });
  const refund = funds.find(f => f.source_type === 'office_refund' && f.source_id === a.id);
  expect(refund.amount).toBe(-paid.deposit_return_amount);
  expect(await attempt(page, 'POST', '/lodgments', { bank_account_id: bank.id, lines: [{ key: refund.key }] })).toContain('more than 0');
  // The form points out a refund that's been left out, and takes it off.
  await page.evaluate(() => App.showSection('lodgments'));
  await page.check(`[data-ldg="${taken[0].key}"]`);
  await page.click('text=Lodge These');
  await page.click('text=Take it off');
  await expect(page.locator(`[data-ldg-amt="${refund.key}"]`)).toHaveValue(refund.amount.toFixed(2));
  await expect(page.locator('#ldg-expected')).toHaveText(await page.evaluate(n => App._n2(n), taken[0].amount + refund.amount));
});

test('lodging from the screen: draft, change, slip, record, report', async ({ page }) => {
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const { bank, base } = await setup(page);
  const a = await drawer(page, { counted: { cash_counted: 1000 } }), b = await drawer(page, { counted: { cash_counted: 200 } });
  await page.evaluate(() => App.showSection('accounts-hub'));
  await page.locator('.hub-tile', { hasText: 'Lodgments' }).click();
  await page.selectOption('#ldg-method', `cash:${base}`);
  await page.check(`[data-ldg="drawer:${a.id}:cash:${base}"]`);
  await page.locator(`tr:has([data-ldg="drawer:${a.id}:cash:${base}"]) a`).click();
  await expect(page.locator('.ldg-detail')).toContainText('Recorded');
  await page.screenshot({ path: test.info().outputPath('to-lodge.png') });
  await page.click('text=Lodge These');
  await page.selectOption('#ldg-bank', String(bank.id));
  await page.click('text=Save as Draft');
  await page.click('text=Change or Lodge');
  await expect(page.locator('#ldg-expected')).toHaveText('1,000.00');
  await page.locator('.modal-close').click();
  await page.check(`[data-ldg="drawer:${b.id}:cash:${base}"]`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.fill('#ldg-ref', 'SLIP-9');
  await page.fill('#ldg-actual', '1190');
  await expect(page.locator('#ldg-diff')).toHaveText('10.00 short');
  await page.fill('#ldg-reason', 'Torn note');
  await page.setInputFiles('#ldg-files', { name: 'slip.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 slip') });
  await page.screenshot({ path: test.info().outputPath('form.png') });
  await page.click('text=Record Lodgment');
  await expect(page.locator('.modal')).toContainText('slip.pdf');
  await expect(page.locator('.modal')).toContainText('Torn note');
  const link = await page.locator('.modal a', { hasText: 'slip.pdf' }).getAttribute('href');
  expect(await (await page.request.get(link)).text()).toContain('slip');
  await page.screenshot({ path: test.info().outputPath('view.png') });

  await page.evaluate(() => App.showSection('reports-accounts'));
  await page.locator('.card', { hasText: 'Lodgment Report' }).getByRole('button').click();
  await page.selectOption('#ldr-bank', String(bank.id));
  await page.click('text=Generate');
  await expect(page.locator('#ldr-rows tbody tr')).toHaveCount(2);
  await expect(page.locator('#rpt-modal-content')).toContainText('SLIP-9');
  await page.locator('#ldr-rows tbody a').first().click();
  await expect(page.locator('.ldg-detail')).toContainText('Recorded');
  await page.selectOption('#ldr-bank', '');
  await page.click('text=Generate');
  await expect(page.locator('#ldr-rows tbody tr').nth(2)).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('report.png') });
  expect(errors).toEqual([]);
});

test('counting debit and credit cards apart', async ({ page }) => {
  const d = await drawer(page, { count: false });
  await page.evaluate(id => App.showReconcileModal(id), d.id);
  await expect(page.locator('#rc-card')).toHaveValue((d.total * 2).toFixed(2));
  await page.fill('#rc-debit_card', (d.total - 1).toFixed(2));
  await expect(page.locator('#rcv-card')).toHaveText('-1.00');
  await page.locator('#rc-card').scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('count.png') });
  await page.uncheck('#rc-email-on');
  await page.click('text=Save Reconciliation');
  await expect(page.locator('.modal')).toHaveCount(0);
  const s = await api(page, 'GET', `/drawers/sessions/${d.id}`);
  expect(s.reconciliation.debit_card_counted).toBeCloseTo(d.total - 1, 2);
  expect(s.report.tenders.find(t => t.key === 'card').variance).toBe(-1);
});
