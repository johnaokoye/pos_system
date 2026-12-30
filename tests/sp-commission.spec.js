import { test, expect } from './fixtures.js';
import { myDrawerSession, closeOpenedDrawers } from './support/drawer.js';

// A Special Project sold on account earns commission once, on its invoice:
// paying the invoice off isn't a second one for the rentals on it.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
test.afterEach(async ({ page }) => { await closeOpenedDrawers(page); });

test('a credit project earns one commission; an ordinary credit rental still earns its own', async ({ page }) => {
  const s = `${Date.now()}`, me = await page.evaluate(() => App.currentUser.id);
  const home = await page.evaluate(() => App.currentUser.default_branch_id || 1);
  const plan = await api(page, 'POST', '/commissions/plans', { name: `Project ten ${s}`, type: 'percentage', rate: 10, apply_to: 'all', min_sale_amount: 0 });
  await api(page, 'POST', '/commissions/assignments', { employee_id: me, plan_id: plan.id, effective_from: '2020-01-01' });
  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Proj', last_name: `Commission ${s}`, phone: `875${s.slice(-7)}`, customer_type: 'credit', is_rental_customer: '1', rental_preapproved: '1', credit_limit: '500000' }] });
  const customer = (await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(`Commission ${s}`)}`))[0];
  const p = await api(page, 'POST', '/products', { sku: `SPM-${s}`, name: `Project Mixer ${s}`, is_rental: 1, rental_rate: 40, tax_rate: 15, branch_id: home, stock_qty: 5 });
  const day = n => page.evaluate(k => App._storeDay(new Date(Date.now() + k * 86400000)), n);
  const session = await myDrawerSession(page, home);
  const payOff = async id => {
    const t = await api(page, 'GET', `/transactions/${id}`);
    await api(page, 'POST', '/customer-payments', { customer_id: customer.id, amount: t.total, payment_method: 'cash', payment_mode: 'invoices', allocations: [{ transaction_id: id, amount: t.total }], drawer_session_id: session.id ?? session });
    const inv = (await api(page, 'GET', `/customer-payments/${customer.id}`)).invoices;
    expect(inv.some(i => Number(i.id ?? i.transaction_id) === Number(id))).toBe(false);
  };
  const earned = async id => (await api(page, 'GET', '/commissions/records')).filter(r => Number(r.source_id) === Number(id)).map(r => r.source_type);

  const project = await api(page, 'POST', '/quotations', { quote_type: 'special_project', employee_id: me, branch_id: home, customer_id: customer.id, po_number: `PO-${s}`,
    items: [{ product_id: p.id, product_name: p.name, quantity: 1, unit_price: 500, is_rental_line: 1, rental_start: await day(0), rental_end: await day(7) }] });
  await api(page, 'PATCH', `/quotations/${project.id}/submit-for-approval`, {});
  await api(page, 'PATCH', `/quotations/${project.id}/approve`, { signature: SIG });
  const full = await api(page, 'GET', `/quotations/${project.id}`);
  const invoice = await api(page, 'POST', '/transactions', { quote_id: project.id, customer_id: customer.id, branch_id: home, employee_id: me, payment_method: 'credit', drawer_session_id: session.id ?? session,
    items: full.items.filter(i => !i.parent_item_id).map(i => ({ product_id: i.product_id, product_name: i.product_name, quantity: i.quantity, unit_price: i.unit_price, tax_rate: 0 })) });
  await expect.poll(() => earned(invoice.id)).toEqual(['transaction']);
  await payOff(invoice.id);
  expect(await earned(invoice.id)).toEqual(['transaction']);

  // Not a project: nothing at checkout, the rental's commission once it's paid off.
  const a = await api(page, 'POST', '/rentals/agreements', { customer_id: customer.id, employee_id: me, branch_id: home, due_date: await day(2), items: [{ product_id: p.id, quantity: 1 }] });
  await page.evaluate(async id => {
    const fd = new FormData(); fd.append('file', new Blob(['%PDF-1.4 po'], { type: 'application/pdf' }), 'po.pdf');
    const r = await fetch(`/api/rentals/agreements/${id}/po-attachment`, { method: 'POST', body: fd });
    if (!r.ok) throw new Error(await r.text());
  }, a.id);
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/checkout`, { payment_method: 'credit', employee_id: me, customer_po_number: `PO-R-${s}` });
  const co = (await api(page, 'GET', `/rentals/agreements/${a.id}`)).checkout_transaction_id;
  expect(await earned(co)).toEqual([]);
  await payOff(co);
  expect(await earned(co)).toEqual(['rental']);
});
