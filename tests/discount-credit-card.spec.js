import { test, expect } from './fixtures.js';

// Owner's rule (2026-12-05): a discounted sale can't be paid by credit card,
// alone or as a split leg. Every discount counts (line, ticket, promotion,
// discount card, staff, quote); an exchange's return credit doesn't.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => null, e => e.message), [method, url, data]);

test('a discounted sale is refused on a credit card, alone or split', async ({ page }) => {
  const s = `${Date.now()}`;
  const branchId = await page.evaluate(() => ((App.currentUser.branches || []).find(b => b.is_default) || App.currentUser.branches[0]).id);
  const product = await api(page, 'POST', '/products', { sku: `DCC-${s}`, name: `No Card Discount Item ${s}`, price: 100, cost: 50, branch_id: branchId, stock_qty: 50, tax_rate: 0 });
  const base = { branch_id: branchId, items: [{ product_id: product.id, quantity: 1 }] };
  const line = { ...base, items: [{ product_id: product.id, quantity: 1, discount_percent: 5 }] };
  const refused = "can't be paid by credit card";

  // Refused: a line discount, a cashier ticket discount, a promotion / card discount.
  expect(await attempt(page, 'POST', '/transactions', { ...line, payment_method: 'credit_card', approval_code: 'A1' })).toContain(refused);
  expect(await attempt(page, 'POST', '/transactions', { ...base, discount_amount: 5, payment_method: 'credit_card', approval_code: 'A1' })).toContain(refused);
  expect(await attempt(page, 'POST', '/transactions', { ...base, discount_amount: 5, promotion_name: `Gold ${s} Discount Card`, payment_method: 'credit_card', approval_code: 'A1' })).toContain(refused);
  // Refused as a split leg too.
  expect(await attempt(page, 'POST', '/transactions', { ...base, discount_amount: 5, payment_method: 'split',
    tenders: [{ method: 'cash', amount: 45 }, { method: 'credit_card', amount: 50, approval_code: 'A1' }] })).toContain(refused);

  // Allowed: the same discounts by cash, debit card or a split without a credit card.
  expect((await api(page, 'POST', '/transactions', { ...line, payment_method: 'cash', amount_tendered: 100 })).id).toBeTruthy();
  expect((await api(page, 'POST', '/transactions', { ...base, discount_amount: 5, payment_method: 'debit_card', approval_code: 'D1' })).id).toBeTruthy();
  expect((await api(page, 'POST', '/transactions', { ...base, discount_amount: 5, payment_method: 'split',
    tenders: [{ method: 'cash', amount: 45 }, { method: 'debit_card', amount: 50, approval_code: 'D1' }] })).id).toBeTruthy();
  // Allowed: no discount on a credit card.
  const full = await api(page, 'POST', '/transactions', { ...base, payment_method: 'credit_card', approval_code: 'A1' });
  expect(full.payment_method).toBe('credit_card');

  // The POS: Credit Card is offered only on a ticket with no discount.
  const offered = await page.evaluate(() => {
    const saved = { cart: App.cart, cartDiscount: App.cartDiscount, rc: App._returnCredit };
    try {
      const item = { product_id: 1, name: 'x', price: 100, quantity: 1, tax_rate: 0, discountPercent: 0, discountFixed: 0 };
      App._returnCredit = null;
      App.cart = [{ ...item }]; App.cartDiscount = 0;
      const plain = App._posTicketDiscounted();
      App.cart = [{ ...item, discountPercent: 10 }];
      const lineDisc = App._posTicketDiscounted();
      App.cart = [{ ...item }]; App.cartDiscount = 5;
      const ticketDisc = App._posTicketDiscounted();
      App._returnCredit = { amount: 5 };
      const exchange = App._posTicketDiscounted();
      return { plain, lineDisc, ticketDisc, exchange };
    } finally { App.cart = saved.cart; App.cartDiscount = saved.cartDiscount; App._returnCredit = saved.rc; }
  });
  expect(offered).toEqual({ plain: false, lineDisc: true, ticketDisc: true, exchange: false });
});
