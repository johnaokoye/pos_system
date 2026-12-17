import { test, expect } from './fixtures.js';

// A quote or sale with a Delivery line must say where it's going: the
// customer's address or a different one (lib/shipTo.js). It's carried from
// quote to sale and printed on both.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);
const OWN = '12 Harbour Street\nKingston, KGN 10';
const mk = (page, s, extra = {}) => api(page, 'POST', '/customers', { first_name: 'Shelly', last_name: `Ship${s}`, phone: `87${Math.random().toString().slice(2, 10)}`, address: '12 Harbour Street', city: 'Kingston', state: 'KGN', zip: '10', customer_type: 'cash', ...extra });
const product = (page, s) => api(page, 'POST', '/products', { sku: `SHP-${s}`, name: `Shipped ${s}`, price: 100, tax_rate: 0, stock_qty: 50, branch_id: 1 });
const openPos = async page => {
  await page.evaluate(() => { App.showPOSDrawerModal = async () => {}; App.showSection('pos'); });
  await page.waitForFunction(() => App.allProducts?.length && document.getElementById('cart-items-list'));
};
const pay = page => page.evaluate(() => { App._salespersonReminderDone = true; return App.processPayment('cash'); });
const tender = async (page, paying) => { await page.fill('#ctm-tendered', '5000'); await page.click('#ctm-confirm'); await paying; return page.evaluate(() => App.api('GET', `/transactions/${App._lastReceiptTx.id}`)); };

test('quote: the form insists on a ship-to; it prints, converts and is on the invoice', async ({ page }) => {
  const s = `${Date.now()}`;
  const c = await mk(page, s), p = await product(page, s);
  const items = [{ product_id: p.id, quantity: 1, unit_price: 100 }, { is_delivery: 1, description: 'Delivery', unit_price: 20, quantity: 1 }];
  expect(await attempt(page, 'POST', '/quotations', { customer_id: c.id, branch_id: 1, items })).toContain('ship-to address');
  // Without a delivery there's none to give, and one sent is dropped.
  expect((await api(page, 'POST', '/quotations', { customer_id: c.id, branch_id: 1, ship_to: 'x', items: items.slice(0, 1) })).ship_to).toBeNull();

  await page.evaluate(() => App.showQuoteForm());
  await page.evaluate(() => { const b = document.getElementById('qt-branch'); if (b) b.value = '1'; });
  await page.evaluate(id => App._selectQuoteItemOption(0, id), p.id);
  await expect(page.locator('#qt-ship-to-box')).toBeHidden();
  await page.evaluate(() => App.addQuoteDeliveryItem());
  await expect(page.locator('#qt-ship-to-box')).toBeVisible();
  await expect(page.locator('input[name="qt-ship-mode"][value="same"]')).toBeDisabled(); // no customer yet
  await page.fill('#qti-price-1', '20');
  await page.evaluate(id => App._selectCustomerPicker('qt-cust', id), c.id);
  await expect(page.locator('#qt-ship')).toContainText('12 Harbour Street, Kingston, KGN 10');
  await expect(page.locator('input[name="qt-ship-mode"]:checked')).toHaveCount(0); // nothing assumed
  await page.evaluate(() => App.saveQuote());
  await expect(page.locator('.toast, .alert, body')).toContainText(['Choose the ship-to address']);
  await expect(page.locator('#qt-ship')).toBeVisible();
  await page.check('input[name="qt-ship-mode"][value="same"]');
  await page.evaluate(() => App.saveQuote());
  await expect(page.locator('#qt-ship')).toHaveCount(0);
  const { id } = (await api(page, 'GET', `/quotations?q=${encodeURIComponent(`Ship${s}`)}`)).sort((x, y) => y.id - x.id)[0];
  expect((await api(page, 'GET', `/quotations/${id}`)).ship_to).toBe(OWN);

  // Edit: shown as chosen; another address instead.
  await page.evaluate(id => App.showQuoteForm(id), id);
  await expect(page.locator('input[name="qt-ship-mode"][value="same"]')).toBeChecked();
  await page.check('input[name="qt-ship-mode"][value="other"]');
  await page.fill('#qt-ship-text', `Site ${s}\nOcho Rios`);
  await page.evaluate(() => App.saveQuote());
  await expect(page.locator('#qt-ship')).toHaveCount(0);
  const html = await (await page.request.get(`/api/email/quote-preview/${id}`)).text();
  expect(html).toContain('Ship To');
  expect(html).toContain(`Site ${s}`);
  await page.evaluate(id => App.viewQuote(id), id);
  await expect(page.locator('.modal')).toContainText(`Ship To: Site ${s}, Ocho Rios`);
  await page.evaluate(() => App.closeModal());

  const conv = await api(page, 'POST', `/quotations/${id}/convert`, {});
  await openPos(page);
  await page.evaluate(id => App.loadHeldOrder(id), conv.transaction_id ?? conv.id);
  await expect(page.locator('.pos-ship-to')).toHaveText(`Ship to: Site ${s}, Ocho Rios`);
  const tx = await tender(page, pay(page));
  expect(tx.ship_to).toBe(`Site ${s}\nOcho Rios`);
  await expect(page.locator('.receipt-ship-to')).toContainText(`Site ${s}`);
  const popup = page.waitForEvent('popup');
  await page.evaluate(() => { App.printReceiptLetter(); });
  const letter = await popup;
  await expect(letter.locator('.bill-to .ship-to')).toContainText(`Site ${s}`);
  if (process.env.SHOT) await letter.screenshot({ path: `${process.env.SHOT}/ship-invoice.png` });
  await letter.close();
});

test('POS: adding Delivery asks for the address; changing customer or an old hold asks again', async ({ page }) => {
  const s = `${Date.now()}`;
  const c = await mk(page, s), other = await mk(page, `${s}b`, { address: '9 Hill Road', city: 'Mandeville', state: '', zip: '' }), p = await product(page, s);
  const line = [{ product_id: p.id, quantity: 1 }, { is_delivery: 1, product_name: 'Delivery', unit_price: 20, quantity: 1 }];
  expect(await attempt(page, 'POST', '/transactions', { employee_id: 1, branch_id: 1, payment_method: 'cash', amount_tendered: 5000, items: line })).toContain('ship-to address');

  await openPos(page);
  const choose = id => page.evaluate(async id => { App.cartCustomer = await App.api('GET', `/customers/${id}`); App._renderCartCustomer(); }, id);
  await page.evaluate(async id => { await App.addToCart(id, App._unitChoices(App.allProducts.find(x => x.id === id))[0]); App._closeBundleUpsell?.(); }, p.id);
  await choose(c.id);
  await page.evaluate(() => App.showDeliveryItemModal());
  await page.fill('#pos-delivery-price', '20');
  await page.evaluate(() => App.saveDeliveryItem(null));
  expect(await page.evaluate(() => App.cart.length)).toBe(1); // refused until chosen
  await page.check('input[name="pos-ship-mode"][value="same"]');
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/ship-pos.png` });
  await page.evaluate(() => App.saveDeliveryItem(null));
  await expect(page.locator('.pos-ship-to')).toHaveText('Ship to: 12 Harbour Street, Kingston, KGN 10');

  // Hold and recall keep it.
  await page.evaluate(() => App.holdOrder());
  await expect.poll(() => page.evaluate(() => App.cart.length)).toBe(0);
  const held = (await api(page, 'GET', '/transactions?status=hold&limit=500')).sort((x, y) => y.id - x.id)[0];
  expect(held.ship_to).toBe(OWN);
  await page.evaluate(id => App.loadHeldOrder(id), held.id);
  await expect(page.locator('.pos-ship-to')).toContainText('12 Harbour Street');

  // Another customer: the address isn't theirs, so payment asks.
  await choose(other.id);
  await expect(page.locator('.pos-ship-to')).toHaveText('Ship-to address needed');
  let paying = pay(page);
  await page.click('#psa-cancel');
  await paying;
  expect(await page.evaluate(() => App.cart.length)).toBe(2);
  paying = pay(page);
  await page.check('input[name="psa-ship-mode"][value="other"]');
  await page.fill('#psa-ship-text', 'Lot 4 Bay Road');
  await page.click('#psa-use');
  expect((await tender(page, paying)).ship_to).toBe('Lot 4 Bay Road');
  await page.evaluate(() => App.closeModal());

  // Create Quote carries the ticket's delivery and address.
  await choose(c.id);
  await page.evaluate(() => { App.cart.push({ product_id: null, is_delivery: 1, name: 'Delivery', price: 20, quantity: 1, tax_rate: 0, is_service: 1 }); App._setTicketShipTo('Shed 3, Port Antonio'); return App.posCreateQuoteFromCart(); });
  await expect(page.locator('#qt-ship-text')).toHaveValue('Shed 3, Port Antonio');
  await page.waitForFunction(id => document.getElementById('qt-cust')?.value === String(id), c.id);
  await expect(page.locator('#qt-ship-text')).toHaveValue('Shed 3, Port Antonio');
});

test("a rental quote's delivery address can be the customer's, and prints as Ship To", async ({ page }) => {
  const s = `${Date.now()}`;
  const c = await mk(page, s);
  const item = await api(page, 'POST', '/products', { sku: `SHR-${s}`, name: `Ship Rental ${s}`, is_rental: 1, rental_rate: 100, tax_rate: 0, branch_id: 1, stock_qty: 5 });
  await page.evaluate(() => App.showQuoteForm(null, 'rental'));
  await page.evaluate(id => { document.getElementById('qt-cust').value = id; document.getElementById('qt-delivery').checked = true; App._toggleQuoteService('delivery'); }, c.id);
  await page.locator('#qt-delivery-fields a').click();
  await expect(page.locator('#qt-delivery-address')).toHaveValue(OWN);
  await page.evaluate(() => App.closeModal());
  const due = await page.evaluate(() => App._storeDay(new Date(Date.now() + 3 * 86400000)));
  const q = await api(page, 'POST', '/quotations', { quote_type: 'rental', customer_id: c.id, branch_id: 1, due_date: due, items: [{ product_id: item.id, quantity: 1 }], delivery_required: 1, delivery_cost: 50, delivery_address: 'Pier 1, Montego Bay' });
  const html = await (await page.request.get(`/api/email/quote-preview/${q.id}`)).text();
  expect(html).toMatch(/Ship To[\s\S]{0,60}Pier 1, Montego Bay/);
});
