import { test, expect } from './fixtures.js';

// Sales → Accounts Receivable (GET /reports/receivables): one row per credit
// invoice, by customer, sales agent, status and age; it agrees with the A/R
// Aging Report and the customer's own aging detail, and prints.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const r2 = n => Math.round(n * 100) / 100;

test('receivables by customer, agent and status; agrees with aging; prints', async ({ page }) => {
  const s = `${Date.now()}`;
  const groups = await api(page, 'GET', '/security-groups');
  const agent = await api(page, 'POST', '/employees', { first_name: 'Agnes', last_name: `Agent${s}`, username: `ag${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: groups.find(g => g.name === 'Administrator').id, active: 1, is_salesperson: 1 });
  const mk = (name, extra = {}) => api(page, 'POST', '/customers', { address: '1 Test Road', first_name: name, last_name: `Rcv${s}`, phone: `87${Math.random().toString().slice(2, 10)}`, customer_type: 'credit', credit_enabled: 1, credit_limit: 1000000, credit_terms_days: 30, ...extra });
  const a = await mk('Alpha', { salesperson_id: agent.id }), b = await mk('Beta');
  const p = await api(page, 'POST', '/products', { sku: `RCV-${s}`, name: `Receivable ${s}`, price: 100, tax_rate: 0, stock_qty: 50, branch_id: 1 });
  const sell = (c, quantity, po_number) => api(page, 'POST', '/transactions', { customer_id: c.id, employee_id: 1, branch_id: 1, payment_method: 'credit', po_number, items: [{ product_id: p.id, quantity }] });
  const a1 = await sell(a, 3, `PO-${s}`), a2 = await sell(a, 2), b1 = await sell(b, 5);
  const get = (q = {}) => api(page, 'GET', `/reports/receivables?${new URLSearchParams({ q: s, ...q })}`);
  const numbers = d => d.invoices.map(i => i.number).sort();

  // Old-system invoices: one well overdue, aged over 90 days.
  const old = new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10);
  await api(page, 'POST', '/accounts/legacy-invoices', { external_id: `x${s}`, customer_id: a.id, invoice_number: `OLD-${s}`, invoice_date: old, amount: 700 });
  // Paid in full, and partly, by write-off-free allocations.
  await api(page, 'POST', '/accounts/writeoff', { customer_id: a.id, amount: 200, reason: 'test', allocations: [{ transaction_id: a2.id, amount: 200 }] });
  await api(page, 'POST', '/accounts/writeoff', { customer_id: b.id, amount: 100, reason: 'test', allocations: [{ transaction_id: b1.id, amount: 100 }] });

  const open = await get();
  expect(numbers(open)).toEqual([`OLD-${s}`, a1.transaction_number, b1.transaction_number].sort());
  expect(open.totals).toMatchObject({ invoices: 3, customers: 2, amount: 1500, applied: 100, balance: 1400, overdue: 700, current: 700, over_90: 700 });
  expect(open.by_agent.find(g => g.agent_id === agent.id)).toMatchObject({ balance: 1000, customers: 1 });

  expect(numbers(await get({ agent_id: agent.id }))).toEqual([`OLD-${s}`, a1.transaction_number].sort());
  expect(numbers(await get({ status: 'overdue' }))).toEqual([`OLD-${s}`]);
  expect(numbers(await get({ status: 'not_due' }))).toEqual([a1.transaction_number, b1.transaction_number].sort());
  expect(numbers(await get({ status: 'partial' }))).toEqual([b1.transaction_number]);
  expect(numbers(await get({ status: 'written_off' }))).toEqual([a2.transaction_number, b1.transaction_number].sort());
  expect((await get({ status: 'all' })).totals.invoices).toBe(4);
  expect(numbers(await get({ bucket: 'over_90' }))).toEqual([`OLD-${s}`]);
  expect(numbers(await get({ branch_id: 'none' }))).toEqual([`OLD-${s}`]);
  expect(numbers(await get({ end: old }))).toEqual([`OLD-${s}`]);
  expect(numbers(await get({ q: `PO-${s}` }))).toEqual([a1.transaction_number]);
  expect(numbers(await get({ q: `alpha rcv${s}` }))).toHaveLength(2);

  // The same figures as the customer's aging detail and the A/R Aging Report.
  const detail = await api(page, 'GET', `/accounts/customer/${a.id}/detail`);
  const row = open.by_customer.find(c => c.customer_id === a.id);
  expect(row.balance).toBe(detail.totals.open_invoices);
  const aging = (await api(page, 'GET', '/accounts/aging')).find(x => x.id === a.id);
  expect([row.current, row.over_90]).toEqual([aging.current_30, aging.over_90]);
  const whole = await api(page, 'GET', '/reports/receivables');
  expect(whole.totals.balance).toBe(r2(whole.by_customer.reduce((n, c) => n + c.balance, 0)));

  // The screen: Reports → Sales → Accounts Receivable.
  await page.evaluate(() => App.showSection('reports-sales'));
  await page.locator('.card').filter({ has: page.getByText('Accounts Receivable', { exact: true }) }).getByRole('button', { name: 'View Report' }).click();
  const box = page.locator('#rpt-modal-content');
  await expect(box).toContainText('Still Owing');
  await page.fill('#arr-q', s);
  await page.press('#arr-q', 'Enter');
  await expect(box.locator('.arr-total').last()).toContainText('1,400.00');
  await expect(box).toContainText(`Total — Alpha Rcv${s}`);
  await page.selectOption('#arr-agent', String(agent.id));
  await expect(box.locator('.arr-total').last()).toContainText('1,000.00');
  await expect(box).not.toContainText('Beta');
  await expect(page.locator('#arr-agent')).toHaveValue(String(agent.id));
  await page.selectOption('#arr-group', 'agent');
  await expect(box).toContainText(`Total — Agnes Agent${s}`);

  const popup = page.waitForEvent('popup');
  await page.evaluate(() => { const open = window.open; window.open = (...a) => { const w = open(...a); w.print = () => {}; return w; }; App.printReport('rpt-modal-content'); });
  const printed = await popup;
  await expect(printed.locator('h2')).toHaveText('Accounts Receivable');
  await expect(printed.locator('body')).toContainText(`OLD-${s}`);
  await expect(printed.locator('body')).toContainText(`Agnes Agent${s}`);
  if (process.env.SHOT) { await page.screenshot({ path: `${process.env.SHOT}/arr.png` }); await printed.pdf({ path: `${process.env.SHOT}/arr.pdf`, preferCSSPageSize: true }).catch(e => console.log(e.message)); }
  await printed.close();

  await page.selectOption('#arr-view', 'summary');
  await expect(box).not.toContainText('P.O. / Reference');
});
