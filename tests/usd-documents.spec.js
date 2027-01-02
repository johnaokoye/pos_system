import { test, expect } from './fixtures.js';

// Quotes, sales and rentals made out in USD (lib/docCurrency.js, owner's
// choices 2026-12-17): JMD prices ÷ the Settings rate, rounded to the cent; a
// quote keeps its rate until it expires; everything stays stored in JMD, so
// accounts carry the JMD value. Till and server must agree to the cent.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const SIG = 'data:image/png;base64,' + PNG;
const r2 = n => Math.round(n * 100) / 100;
const usd = (jmd, rate = 155) => r2(jmd / rate);
// Stored JMD that is a whole number of US cents at the rate.
const onCent = (jmd, rate = 155) => expect(Math.abs(jmd / rate * 100 - Math.round(jmd / rate * 100))).toBeLessThan(0.01);

const setRate = (page, rate) => page.evaluate(async r => {
  await App.api('PUT', '/settings', { currency: 'JMD', alt_currencies: JSON.stringify(r ? [{ code: 'USD', base_per_unit: r, rate: 1 / r }] : []) });
  await App.loadSettings();
}, rate);

const photo = (page, id, stage) => page.evaluate(async ([id, stage, png]) => {
  const fd = new FormData(); fd.append('stage', stage);
  fd.append('photo', new Blob([new Uint8Array(atob(png).split('').map(c => c.charCodeAt(0)))], { type: 'image/png' }), 'p.png');
  const r = await fetch(`/api/rentals/agreements/${id}/photos`, { method: 'POST', body: fd });
  if (!r.ok) throw new Error((await r.json()).error);
}, [id, stage, PNG]);

const openPos = async page => {
  // Other specs add drawers; the Open Drawer prompt would cover the page.
  await page.evaluate(() => { App.showPOSDrawerModal = async () => {}; App.showSection('pos'); });
  await page.waitForFunction(() => App.allProducts?.length && document.getElementById('cart-items-list'));
};
// Other specs add salespeople, and then the till asks who made the sale.
const pay = (page, method) => page.evaluate(m => { App._salespersonReminderDone = true; return App.processPayment(m); }, method);
const addToCart = (page, id) => page.evaluate(async id => { await App.addToCart(id, App._unitChoices(App.allProducts.find(p => p.id === id))[0]); App._closeBundleUpsell?.(); }, id);

async function customer(page, s, type, extra = {}) {
  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Dolly', last_name: `Usd ${type} ${s}`, phone: `876${s.slice(-7)}`, customer_type: type, is_rental_customer: '1', rental_preapproved: '1', ...extra }] });
  return (await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(`Usd ${type} ${s}`)}`))[0];
}

let before;
test.beforeEach(async ({ page }) => {
  before = await api(page, 'GET', '/settings');
  await setRate(page, 155);
});
test.afterEach(async ({ page }) => {
  await api(page, 'PUT', '/settings', { currency: before.currency || 'USD', alt_currencies: before.alt_currencies || '[]' });
});

test('a ticket switched to USD at the till: discounts, cash, split, account', async ({ page }) => {
  const s = `${Date.now()}`;
  const a = await api(page, 'POST', '/products', { sku: `UA-${s}`, name: `Usd A ${s}`, price: 1234.56, cost: 500, tax_rate: 15, stock_qty: 50, branch_id: 1 });
  const b = await api(page, 'POST', '/products', { sku: `UB-${s}`, name: `Usd B ${s}`, price: 99.99, cost: 10, tax_rate: 15, stock_qty: 50, branch_id: 1 });
  await openPos(page);
  await addToCart(page, a.id); await addToCart(page, b.id);
  await page.evaluate(() => App.setCartQty(1, 7));
  const jmd = await page.evaluate(() => App.getCartTotals());

  await page.click('#pos-currency-btn');
  await expect(page.locator('#pos-currency-btn')).toHaveText('Currency: USD');
  await expect(page.locator('#cart-totals')).toContainText('USD');
  await expect(page.locator('#pos-base-total')).toContainText('1 USD = J$155.00');
  // A US cent is worth J$1.55, so prices move by less than that each.
  const t = await page.evaluate(() => App.getCartTotals());
  expect(Math.abs(t.total - jmd.total)).toBeLessThan(8);
  for (const n of [t.subtotal, t.tax, t.total]) onCent(n);

  // Line discount of USD 1.25 and a ticket discount of USD 0.50, typed in USD.
  await page.evaluate(() => App.showLineDiscountModal(0, 'fixed'));
  await page.fill('#line-disc-amt', '1.25');
  await page.evaluate(() => App.confirmLineDiscount(0, 0, 'fixed'));
  await page.evaluate(() => App.showTicketDiscountModal());
  await page.fill('#discount-input', '0.50');
  await page.evaluate(() => App.applyDiscount());
  await expect(page.locator('#discount-display')).toContainText('-USD 0.50');
  await page.evaluate(() => App.closeModal());
  const d = await page.evaluate(() => App.getCartTotals());
  expect(usd(t.subtotal) - usd(d.subtotal)).toBeCloseTo(1.25, 5);
  expect(usd(d.discount)).toBe(0.5);

  // Cash: USD is offered first at the sale's rate; exact money is enough.
  let paying = pay(page, 'cash');
  await expect(page.locator('#ctm-currency')).toHaveValue('USD');
  await page.fill('#ctm-tendered', usd(d.total).toFixed(2));
  await page.click('#ctm-confirm');
  await paying;
  const receipt = page.locator('.receipt');
  await expect(receipt).toContainText(`USD ${usd(d.total).toFixed(2)}`);
  await expect(receipt.locator('.doc-currency-note')).toContainText('Amounts are in USD. 1 USD = J$155.00');
  const cash = await page.evaluate(() => App.api('GET', `/transactions/${App._lastReceiptTx.id}`));
  expect(cash).toMatchObject({ currency: 'USD', exchange_rate: 155, change_amount: 0 });
  expect(cash.total).toBe(d.total);
  expect(cash.tax_amount).toBe(d.tax);
  // Letter-size print.
  const popup = page.waitForEvent('popup');
  await page.evaluate(() => { App.printReceiptLetter(); });
  const letter = await popup;
  await expect(letter.locator('.total-row').last()).toContainText(`USD ${usd(d.total).toFixed(2)}`);
  await expect(letter.locator('.doc-currency-note')).toContainText('1 USD = J$155.00');
  await letter.close();
  // The next ticket is back in JMD.
  expect(await page.evaluate(() => App._ticketCurrency)).toBeNull();
  await page.evaluate(() => App.closeModal());

  // Split in USD legs: half a cent of rounding each can't leave it short.
  await addToCart(page, a.id);
  await page.click('#pos-currency-btn');
  await expect(page.locator('#cart-totals')).toContainText('USD');
  const total = (await page.evaluate(() => App.getCartTotals())).total;
  paying = pay(page, 'split');
  const rows = page.locator('#stm-rows .stm-row');
  await rows.nth(0).locator('.stm-method').selectOption('cash');
  await rows.nth(0).locator('.stm-amount').fill('3.33');
  await rows.nth(1).locator('.stm-method').selectOption('debit_card');
  await expect(rows.nth(1).locator('.stm-currency')).toHaveValue('USD');
  await rows.nth(1).locator('.stm-amount').fill((usd(total) - 3.33).toFixed(2));
  await rows.nth(1).locator('.stm-ref').fill('A1');
  await page.click('#stm-confirm');
  await paying;
  const split = await page.evaluate(() => App.api('GET', `/transactions/${App._lastReceiptTx.id}`));
  expect(split.total).toBe(total);
  expect(r2(split.payments.reduce((n, p) => n + p.amount, 0))).toBe(total);
  await page.evaluate(() => App.closeModal());

  // On account: the invoice is in USD, the account owes its JMD value.
  const c = await customer(page, s, 'credit', { credit_limit: '500000' });
  const sale = await api(page, 'POST', '/transactions', { currency: 'USD', exchange_rate: 155, customer_id: c.id, employee_id: 1, branch_id: 1, payment_method: 'credit', items: [{ product_id: a.id, quantity: 2 }] });
  expect(sale.currency).toBe('USD');
  onCent(sale.total);
  expect((await api(page, 'GET', `/customers/${c.id}`)).account_balance).toBe(sale.total);

  // A rate changed since the ticket was opened is refused.
  expect(await attempt(page, 'POST', '/transactions', { currency: 'USD', exchange_rate: 150, employee_id: 1, branch_id: 1, payment_method: 'cash', amount_tendered: 1e6, items: [{ product_id: a.id, quantity: 1 }] })).toContain('exchange rate has changed');
  // No rate for a currency: refused. JMD tickets carry no currency.
  expect(await attempt(page, 'POST', '/transactions', { currency: 'EUR', employee_id: 1, branch_id: 1, payment_method: 'cash', amount_tendered: 1e6, items: [{ product_id: a.id, quantity: 1 }] })).toContain('no EUR exchange rate');
  const plain = await api(page, 'POST', '/transactions', { employee_id: 1, branch_id: 1, payment_method: 'cash', amount_tendered: 1e6, items: [{ product_id: a.id, quantity: 1 }] });
  expect(plain.currency ?? null).toBeNull();
  expect(plain.total).toBe(r2(1234.56 + 185.18));
});

test('switching a ticket to USD and back, and through Hold, keeps the JMD prices', async ({ page }) => {
  const s = `${Date.now()}`;
  const a = await api(page, 'POST', '/products', { sku: `UH-${s}`, name: `Usd Hold ${s}`, price: 1000, tax_rate: 0, stock_qty: 50, branch_id: 1 });
  await openPos(page);
  await addToCart(page, a.id);
  await page.evaluate(() => App.switchTicketCurrency());
  expect(await page.evaluate(() => App.cart[0].price)).toBeCloseTo(6.45 * 155, 5);
  await page.evaluate(() => App.switchTicketCurrency());
  expect(await page.evaluate(() => App.cart[0].price)).toBe(1000);

  await page.evaluate(() => App.switchTicketCurrency());
  await page.evaluate(() => App.holdOrder());
  await expect.poll(() => page.evaluate(() => App.cart.length)).toBe(0);
  const held = (await api(page, 'GET', '/transactions?status=hold&limit=500')).sort((x, y) => y.id - x.id)[0];
  expect(held).toMatchObject({ currency: 'USD', exchange_rate: 155 });
  await page.evaluate(() => App.recallOrder());
  await expect(page.locator('.modal').filter({ hasText: 'Recall Held Order' })).toContainText('USD 6.45');
  await page.evaluate(id => App.loadHeldOrder(id), held.id);
  expect(await page.evaluate(() => App._ticketCurrency)).toEqual({ currency: 'USD', exchange_rate: 155 });
  await page.evaluate(() => App.switchTicketCurrency());
  expect(await page.evaluate(() => App.cart[0].price)).toBe(1000);
  await page.evaluate(() => App._dropRecalledHold());
});

test('a USD quote keeps its rate until it expires, through edit, convert and payment', async ({ page }) => {
  const s = `${Date.now()}`;
  const c = await customer(page, s, 'cash');
  const p = await api(page, 'POST', '/products', { sku: `UQ-${s}`, name: `Usd Quoted ${s}`, price: 1000, tax_rate: 15, stock_qty: 50, branch_id: 1 });
  const day = n => page.evaluate(k => App._storeDay(new Date(Date.now() + k * 86400000)), n);

  // Made on the form: amounts typed in USD.
  await page.evaluate(() => App.showQuoteForm());
  await page.evaluate(id => App._selectCustomerPicker('qt-cust', id), c.id);
  await page.evaluate(() => { const b = document.getElementById('qt-branch'); if (b) b.value = '1'; });
  await page.evaluate(id => App._selectQuoteItemOption(0, id), p.id);
  await expect(page.locator('#qti-price-0')).toHaveValue('1000');
  await page.selectOption('#qt-currency', 'USD');
  await expect(page.locator('#qti-price-0')).toHaveValue('6.45');
  await expect(page.locator('#qt-rate-note')).toContainText('1 USD = J$155.00');
  // Back and forth doesn't drift.
  await page.selectOption('#qt-currency', '');
  await expect(page.locator('#qti-price-0')).toHaveValue('1000');
  await page.selectOption('#qt-currency', 'USD');
  await page.fill('#qti-qty-0', '3');
  await page.fill('#qt-disc', '1.10');
  await expect(page.locator('#qt-total')).toHaveText('USD 18.25');
  await page.fill('#qt-valid', await day(30));
  await page.evaluate(() => App.saveQuote());
  await expect(page.locator('#qt-currency')).toHaveCount(0);
  const { id } = (await api(page, 'GET', `/quotations?q=${encodeURIComponent(`Usd cash ${s}`)}`)).sort((x, y) => y.id - x.id)[0];
  let q = await api(page, 'GET', `/quotations/${id}`);
  expect(q).toMatchObject({ currency: 'USD', exchange_rate: 155 });
  expect([usd(q.subtotal), usd(q.discount_amount), usd(q.tax_amount), usd(q.total)]).toEqual([19.35, 1.1, 2.74, 20.99]);

  // The rate moves: the quote, an edit and the conversion keep 155.
  await setRate(page, 160);
  await page.evaluate(id => App.showQuoteForm(id), id);
  await expect(page.locator('#qt-rate-note')).toContainText('J$155.00');
  await expect(page.locator('#qti-price-0')).toHaveValue('6.45');
  await page.evaluate(() => App.saveQuote());
  await expect(page.locator('#qt-currency')).toHaveCount(0);
  q = await api(page, 'GET', `/quotations/${id}`);
  expect(q.exchange_rate).toBe(155);
  expect(usd(q.total)).toBe(20.99);
  await page.evaluate(id => App.viewQuote(id), id);
  await expect(page.locator('.modal')).toContainText('Total: USD 20.99');
  await expect(page.locator('.modal .doc-currency-note')).toContainText('1 USD = J$155.00');
  await page.evaluate(() => App.closeModal());

  const printed = await (await page.request.get(`/api/email/quote-preview/${id}`)).text();
  expect(printed).toContain('USD 20.99');
  expect(printed).toContain('1 USD = J$155.00');

  const conv = await api(page, 'POST', `/quotations/${id}/convert`, {});
  await openPos(page);
  await page.evaluate(id => App.loadHeldOrder(id), conv.transaction_id ?? conv.id);
  expect(await page.evaluate(() => App._ticketCurrency)).toEqual({ currency: 'USD', exchange_rate: 155 });
  // The quote decides the currency.
  await page.evaluate(() => App.switchTicketCurrency());
  expect(await page.evaluate(() => App._ticketCurrency?.currency)).toBe('USD');
  const due = await page.evaluate(() => App.getCartTotals().total);
  expect(due).toBe(q.total);
  const paying = pay(page, 'cash');
  await page.fill('#ctm-tendered', '25');
  await page.click('#ctm-confirm');
  await paying;
  const tx = await page.evaluate(() => App.api('GET', `/transactions/${App._lastReceiptTx.id}`));
  expect(tx).toMatchObject({ currency: 'USD', exchange_rate: 155, total: q.total });
  expect(usd(tx.change_amount)).toBe(4.01);
  await page.evaluate(() => App.closeModal());

  // Expired: today's rate, on the ticket and on the sale.
  const old = await api(page, 'POST', '/quotations', { currency: 'USD', customer_id: c.id, branch_id: 1, employee_id: 1, valid_until: await day(-1), validity_override_pin: '1234', validity_override_reason: 'Expired on purpose', items: [{ product_id: p.id, quantity: 1, unit_price: 1000 }] });
  await setRate(page, 150);
  await page.evaluate(id => App.loadQuoteToCart(id), old.id);
  expect(await page.evaluate(() => App._ticketCurrency)).toEqual({ currency: 'USD', exchange_rate: 150 });
  const now = await page.evaluate(() => App.getCartTotals().total);
  const card = pay(page, 'debit_card');
  await page.fill('#cam-code', 'X1');
  await page.click('#cam-confirm');
  await card;
  expect(await page.evaluate(() => App._lastReceiptTx)).toMatchObject({ exchange_rate: 150, total: now });
});

test('a USD return shows USD, and hands back what was paid', async ({ page }) => {
  const s = `${Date.now()}`;
  const p = await api(page, 'POST', '/products', { sku: `UR-${s}`, name: `Usd Return ${s}`, price: 1000, tax_rate: 15, stock_qty: 50, branch_id: 1 });
  const sale = await api(page, 'POST', '/transactions', { currency: 'USD', employee_id: 1, branch_id: 1, payment_method: 'cash', amount_tendered: 1e6, items: [{ product_id: p.id, quantity: 2 }] });
  await page.evaluate(id => App.processReturn(id), sale.id);
  await page.locator('.ret-chk').check();
  await page.fill('.ret-qty', '2');
  await expect(page.locator('#ret-total-display')).toHaveText(`USD ${usd(sale.total).toFixed(2)}`);
  await page.evaluate(() => document.getElementById('return-overlay').remove());
  await page.evaluate(id => App.viewTransaction(id), sale.id);
  await expect(page.locator('.modal .doc-currency-note')).toContainText('Amounts are in USD');
});

test('a rental in USD: checkout, damage and refund at the rate it was taken at', async ({ page }) => {
  const s = `${Date.now()}`;
  const c = await customer(page, s, 'cash');
  const admins = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Administrator');
  const guard = await api(page, 'POST', '/employees', { first_name: 'Usd', last_name: `Guard ${s}`, username: `ug${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: admins.id, active: 1, is_security: 1 });
  const item = await api(page, 'POST', '/products', { sku: `URT-${s}`, name: `Usd Roller ${s}`, is_rental: 1, rental_classification: 'tool', rental_rate: 1000, tax_rate: 15, branch_id: 1, stock_qty: 5 });
  const due = await page.evaluate(() => App._storeDay(new Date(Date.now() + 3 * 86400000)));
  // New Rental: the delivery fee is typed in USD, the estimate shows USD.
  await page.evaluate(() => App.showRentalCheckoutModal());
  await page.selectOption('#rc-currency', 'USD');
  await expect(page.locator('#rc-rate-note')).toContainText('1 USD = J$155.00, kept for the whole rental');
  await page.evaluate(([cid, pid]) => {
    document.getElementById('rc-customer').value = cid;
    document.getElementById('rl-prod-0').value = pid;
    document.getElementById('rl-qty-0').value = 1;
  }, [c.id, item.id]);
  await page.fill('#rc-duedate', due);
  await page.evaluate(() => { document.getElementById('rc-delivery').checked = true; App._toggleRentalCreateService('delivery'); });
  await page.fill('#rc-delivery-cost', '3.50');
  await page.fill('#rc-delivery-address', 'Here');
  await expect(page.locator('#rc-total-summary')).toContainText('Delivery FeeUSD 3.50');
  const [saved] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/rentals/agreements') && r.request().method() === 'POST'),
    page.evaluate(() => App.holdRentalCheckout()),
  ]);
  const a = await saved.json();
  expect(a.error).toBeUndefined();
  expect(usd(a.delivery_cost)).toBe(3.5);
  expect(a).toMatchObject({ currency: 'USD', exchange_rate: 155 });

  await setRate(page, 170); // the rental keeps 155
  await page.evaluate(id => App.showFinalizeRentalModal(id), a.id);
  await expect(page.locator('.modal')).toContainText('Grand Total USD');
  const est = (await api(page, 'GET', `/rentals/agreements/${a.id}`)).estimated_total;
  onCent(est);
  await page.fill('#rf-tendered', String(Math.ceil(usd(est)) + 10));
  await expect(page.locator('#rf-change-info')).toContainText('Change Due: USD');
  await page.selectOption('#pay-currency', ''); // the same number in JMD is far short
  await expect(page.locator('#rf-change-info')).toContainText('Short');
  await page.selectOption('#pay-currency', 'USD');
  await page.evaluate(id => App.finalizeRentalCheckout(id), a.id);
  let full = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  const co = await api(page, 'GET', `/transactions/${full.checkout_transaction_id}`);
  expect(co).toMatchObject({ currency: 'USD', exchange_rate: 155 });
  for (const n of [co.subtotal, co.tax_amount, co.total]) onCent(n);
  await page.evaluate(() => App.closeModal());

  await photo(page, a.id, 'issue');
  const driver = await api(page, 'POST', '/employees', { first_name: 'Usd', last_name: `Driver ${s}`, username: `ud${s}`, pin: `1${s.slice(-5)}`, password: 'pw-123456', must_change_password: 0, security_group_id: admins.id, active: 1, is_driver: 1 });
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/issue`, { manager_pin: '1234', security_employee_id: guard.id, delivery_driver_id: driver.id, customer_signature: SIG, security_signature: SIG, driver_signature: SIG });
  await photo(page, a.id, 'return');
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/return`, { items: [{ item_id: full.items[0].id, quantity_returned: 1, condition_in: 'ok', damage_fee: 310 }], duration_adjustment_override: 0, return_security_employee_id: guard.id, security_signature: SIG });
  full = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  expect(usd(full.damage_fee_total)).toBe(2);
  const settle = await api(page, 'GET', `/transactions/${full.settlement_transaction_id}`);
  expect(settle).toMatchObject({ currency: 'USD', exchange_rate: 155 });
  // The refund is the deposit less the damage (and the unused time's GCT, which the override leaves alone).
  onCent(settle.total);
  expect(usd(-settle.total)).toBeCloseTo(usd(full.deposit_total) - 2 - usd(full.tax_adjustment_total), 2);
});

test('a USD Special Project: its rentals and their charges are billed in USD', async ({ page }) => {
  const s = `${Date.now()}`;
  const c = await customer(page, s, 'credit', { credit_limit: '1000000' }); // no deposit, so its charges go on the project
  const admins = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Administrator');
  const guard = await api(page, 'POST', '/employees', { first_name: 'Usdp', last_name: `Guard ${s}`, username: `up${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: admins.id, active: 1, is_security: 1 });
  const item = await api(page, 'POST', '/products', { sku: `UP-${s}`, name: `Usd Mixer ${s}`, is_rental: 1, rental_rate: 400, tax_rate: 15, branch_id: 1, stock_qty: 5 });
  const day = n => page.evaluate(k => App._storeDay(new Date(Date.now() + k * 86400000)), n);
  const project = await api(page, 'POST', '/quotations', { currency: 'USD', quote_type: 'special_project', employee_id: 1, branch_id: 1, customer_id: c.id, items: [
    { product_id: item.id, product_name: item.name, quantity: 1, unit_price: 5000, is_rental_line: 1, rental_start: await day(0), rental_end: await day(7) },
    { description: 'Labour', quantity: 3, unit_price: 777, rent_period: 2, rent_period_unit: 'Day(s)', discount: 10, discount_type: 'percent' },
  ] });
  await api(page, 'PATCH', `/quotations/${project.id}/submit-for-approval`, {});
  await api(page, 'PATCH', `/quotations/${project.id}/approve`, { signature: SIG });
  const full = await api(page, 'GET', `/quotations/${project.id}`);
  for (const i of full.items) { onCent(i.unit_price); onCent(i.total); }
  onCent(full.total);

  // Sold at the POS: the till's total is the quote's.
  await openPos(page);
  await page.evaluate(id => App.loadQuoteToCart(id), project.id);
  expect(await page.evaluate(() => App.getCartTotals().total)).toBe(full.total);
  const paying = pay(page, 'cash');
  await page.fill('#ctm-tendered', usd(full.total).toFixed(2));
  await page.click('#ctm-confirm');
  await paying;
  expect(await page.evaluate(() => App._lastReceiptTx)).toMatchObject({ currency: 'USD', total: full.total });
  await page.evaluate(() => App.closeModal());

  await setRate(page, 170);
  const raId = (await api(page, 'GET', `/quotations/${project.id}`)).items.find(i => i.rental_agreement_id).rental_agreement_id;
  await photo(page, raId, 'issue');
  await api(page, 'PATCH', `/rentals/agreements/${raId}/issue`, { manager_pin: '1234', security_employee_id: guard.id, customer_signature: SIG, security_signature: SIG });
  await photo(page, raId, 'return');
  await api(page, 'PUT', `/customers/${c.id}`, { ...(await api(page, 'GET', `/customers/${c.id}`)), customer_type: 'cash' }); // paid at the POS, not on account
  const ra = await api(page, 'GET', `/rentals/agreements/${raId}`);
  const back = await api(page, 'PATCH', `/rentals/agreements/${raId}/return`, { items: [{ item_id: ra.items[0].id, quantity_returned: 1, condition_in: 'ok', damage_fee: 1550 }], duration_adjustment_override: 310, return_security_employee_id: guard.id, security_signature: SIG });
  const bill = back.project_charges.bill;
  expect(bill).toMatchObject({ currency: 'USD', exchange_rate: 155 });
  expect(usd(bill.total)).toBe(12.3);

  await page.evaluate(id => App.showSpChargesPayModal(id), bill.id);
  await expect(page.locator('.modal')).toContainText('USD 12.30');
  await page.fill('#rb-tendered', '20');
  await expect(page.locator('#rb-change-info')).toHaveText('Change Due: USD 7.70');
  await page.evaluate(([id, total]) => App._confirmSpChargesPayment(id, total), [bill.id, bill.total]);
  const tx = await page.evaluate(() => App._lastReceiptTx);
  expect(tx).toMatchObject({ currency: 'USD', exchange_rate: 155, total: bill.total });
  expect(usd(tx.change_amount)).toBe(7.7);
});

test("a USD Special Project's deposit is to the US cent and the till's total matches the server's", async ({ page }) => {
  const s = `${Date.now()}`;
  const c = await customer(page, s, 'cash');
  const item = await api(page, 'POST', '/products', { sku: `UD-${s}`, name: `Usd Tiller ${s}`, is_rental: 1, rental_rate: 400, tax_rate: 15, branch_id: 1, stock_qty: 5 });
  const day = n => page.evaluate(k => App._storeDay(new Date(Date.now() + k * 86400000)), n);
  const project = await api(page, 'POST', '/quotations', { currency: 'USD', quote_type: 'special_project', employee_id: 1, branch_id: 1, customer_id: c.id, items: [
    { product_id: item.id, product_name: item.name, quantity: 1, unit_price: 5000, is_rental_line: 1, rental_start: await day(0), rental_end: await day(7) },
  ] });
  await api(page, 'PATCH', `/quotations/${project.id}/submit-for-approval`, {});
  await api(page, 'PATCH', `/quotations/${project.id}/approve`, { signature: SIG });
  const q = await api(page, 'GET', `/quotations/${project.id}`);
  onCent(q.rental_deposit);
  expect(q.rental_deposit).toBe(q.total); // one rental line, no discount: fee + GCT again
  await openPos(page);
  await page.evaluate(id => App.loadQuoteToCart(id), project.id);
  const due = await page.evaluate(() => App.getCartTotals());
  expect(due).toMatchObject({ deposit: q.rental_deposit, total: Math.round((q.total + q.rental_deposit) * 100) / 100 });
  const paying = pay(page, 'cash');
  await page.fill('#ctm-tendered', usd(due.total).toFixed(2));
  await page.click('#ctm-confirm');
  await paying;
  expect(await page.evaluate(() => App._lastReceiptTx)).toMatchObject({ currency: 'USD', total: due.total, rental_deposit: due.deposit });
});
