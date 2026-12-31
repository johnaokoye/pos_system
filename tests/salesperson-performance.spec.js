import { test, expect } from './fixtures.js';
import { readFileSync } from 'node:fs';

// Salesperson Performance: quotations and conversion, sales with and without
// one, returns and voids, the drill-down and the exports.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const BASE = '/reports/salesperson-performance';
const sum = (list, k) => list.reduce((n, x) => n + x[k], 0);

async function newRep(page) {
  const s = String(Date.now()).slice(-7) + Math.floor(Math.random() * 90 + 10), group = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Administrator');
  const e = await api(page, 'POST', '/employees', { first_name: 'Rae', last_name: `Perf${s}`, username: `rp${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: group.id, active: 1, is_salesperson: 1 });
  return { id: e.id, name: `Rae Perf${s}`, pin: s.slice(-6) };
}
const product = async page => (await api(page, 'GET', '/products?branch_id=1')).find(x => Number(x.stock_qty) > 10 && Number(x.price) > 0);
async function sale(page, rep, p, extra = {}) {
  const price = Number(p.price), quantity = 2;
  const made = await api(page, 'POST', '/transactions', {
    employee_id: await page.evaluate(() => App.currentUser.id), branch_id: 1, payment_method: 'card', payment_ref: '1234', salesperson_id: rep.id,
    items: [{ product_id: p.id, product_name: p.name, sku: p.sku, quantity, unit_price: price, total: price * quantity }],
    subtotal: price * quantity, tax_amount: 0, discount_amount: 0, total: price * quantity, amount_tendered: price * 4, ...extra,
  });
  return api(page, 'GET', `/transactions/${made.id}`);
}
const quote = (page, rep, p) => api(page, 'POST', '/quotations', { employee_id: rep.id, branch_id: 1, items: [{ product_id: p.id, quantity: 2 }] });

test('quotations, returns and voids count once', async ({ page }) => {
  const rep = await newRep(page), p = await product(page);
  const today = await page.evaluate(() => App._storeDay(new Date()));
  const q = `start=${today}&end=${today}&employee_id=${rep.id}`;
  const line = async (more = '') => { const d = await api(page, 'GET', `${BASE}?${q}${more}`); expect(d.reps).toHaveLength(1); return d.reps[0]; };
  // Listed with nothing sold yet.
  expect(await line()).toMatchObject({ quotes_created: 0, conversion_rate: null, total: 0, transaction_count: 0 });

  const won = await quote(page, rep, p);
  await quote(page, rep, p);
  const quoted = await sale(page, rep, p, { quote_id: won.id }), plain = await sale(page, rep, p);
  let r = await line();
  expect(r).toMatchObject({ quotes_created: 2, quotes_converted: 1, conversion_rate: 50, transaction_count: 2 });
  expect(r.with_quote.total).toBeCloseTo(quoted.total, 2);
  expect(r.without_quote.total).toBeCloseTo(plain.total, 2);
  expect(r.total).toBeCloseTo(quoted.total + plain.total, 2);
  expect(r.net).toBeCloseTo(r.total - quoted.tax_amount - plain.tax_amount, 2);
  expect(r.departments.retail).toMatchObject({ total: r.total, transaction_count: 2 });
  expect(await line('&department=work_order')).toMatchObject({ quotes_created: 0, total: 0, transaction_count: 0 });

  // Half of the plain sale comes back: less value, still two sales.
  await api(page, 'POST', `/transactions/${plain.id}/return`, { resolution: 'refund', refund_method: 'card', override_pin: rep.pin, items: [{ transaction_item_id: plain.items[0].id, quantity: 1 }], notes: 'Changed mind' });
  r = await line();
  expect(r.returns.total).toBeCloseTo(plain.total / 2, 1);
  expect(r.without_quote.total).toBeCloseTo(plain.total - r.returns.total, 2);
  expect(r.transaction_count).toBe(2);
  let d = await api(page, 'GET', `${BASE}/transactions?${q}`);
  expect(d.transactions.map(t => t.status)).toEqual(['Completed', 'Partly returned', `Refund on ${plain.transaction_number}`]);
  expect(d.transactions.map(t => t.quote_number)).toEqual([won.quote_number, null, null]);
  expect(sum(d.transactions, 'total')).toBeCloseTo(r.total, 2);

  // Voiding it takes the whole sale off once, not the refund again.
  await api(page, 'PATCH', `/transactions/${plain.id}/void`, { pin: rep.pin, reason: 'Rung twice' });
  expect(await line()).toMatchObject({ total: quoted.total, transaction_count: 1, returns: { total: 0 } });
  d = await api(page, 'GET', `${BASE}/transactions?${q}`);
  expect(d.transactions).toHaveLength(1);
  expect(d.voided).toMatchObject([{ transaction_number: plain.transaction_number, status: 'Voided', void_reason: 'Rung twice' }]);
  // Nor is a quotation converted once its sale is voided.
  await api(page, 'PATCH', `/transactions/${quoted.id}/void`, { pin: rep.pin, reason: 'Rung twice' });
  expect(await line()).toMatchObject({ quotes_created: 2, quotes_converted: 0, conversion_rate: 0, total: 0 });

  // Everyone's lines add up to the totals, and to the sales by category.
  const all = await api(page, 'GET', `${BASE}?start=${today}&end=${today}`);
  for (const k of ['total', 'tax', 'transaction_count', 'quotes_created', 'quotes_converted']) expect(sum(all.reps, k)).toBeCloseTo(all.totals[k], 1);
  expect(sum(Object.values(all.totals.departments), 'total')).toBeCloseTo(all.totals.total, 1);
  expect(all.totals.with_quote.total + all.totals.without_quote.total).toBeCloseTo(all.totals.total, 1);
  await expect(api(page, 'GET', `${BASE}?employee_id=999999`)).rejects.toThrow('Employee not found');
});

test('drill down to a rep, open a sale and come back, export', async ({ page }) => {
  const rep = await newRep(page), p = await product(page);
  const won = await quote(page, rep, p), made = await sale(page, rep, p, { quote_id: won.id });
  const fmt = n => page.evaluate(v => App.fmt(v), n);
  await page.evaluate(() => App.showSection('reports-sales'));
  await page.locator('[onclick="App.showSalespersonPerformanceReport()"]').first().click();
  const row = page.locator('#spp-summary tbody tr', { hasText: rep.name });
  await expect(row.locator('td')).toHaveText([rep.name, '1', '1', '100%', await fmt(made.total), await fmt(0), await fmt(made.total), '1']);
  await page.screenshot({ path: test.info().outputPath('summary.png') });
  // Nothing cut off, in the window or inside a table's own scroll box.
  const over = () => page.locator('.modal-body').evaluate(e => Math.max(...[e, ...e.querySelectorAll('.table-wrap')].map(x => x.scrollWidth - x.clientWidth)));
  expect(await over()).toBeLessThanOrEqual(1);
  // Still so with amounts in the millions.
  await page.evaluate(() => { const f = App.fmt; App.fmt = () => 'JMD\u00a012,345,678.90'; return App.loadSalespersonPerformanceReport().finally(() => { App.fmt = f; }); });
  await page.screenshot({ path: test.info().outputPath('wide.png') });
  expect(await over()).toBeLessThanOrEqual(1);
  await page.evaluate(() => App.loadSalespersonPerformanceReport());
  await page.locator('#spp-categories tbody tr', { hasText: rep.name }).locator('td').nth(1).getByRole('link').click();
  await expect(page.locator('#spp-rep')).toHaveValue(String(rep.id));
  await expect(page.locator('#spp-dept')).toHaveValue('retail');
  await page.locator('#spp-dept').selectOption('');
  await expect(page.locator('#spp-split tbody tr')).toHaveCount(5);
  const list = page.locator('#spp-transactions tbody tr', { hasText: made.transaction_number });
  await expect(list).toContainText(won.quote_number);
  await expect(list).toContainText('Completed');
  expect(await over()).toBeLessThanOrEqual(1);
  await page.screenshot({ path: test.info().outputPath('transactions.png') });
  await page.locator('#spp-basis').selectOption('net');
  await expect(list.locator('td').last()).toHaveText(await fmt(made.total - made.tax_amount));
  await list.getByRole('link').click();
  await page.getByRole('button', { name: 'Back to Report' }).click();
  await expect(list).toBeVisible();

  const download = async name => { const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name }).click()]); return { name: dl.suggestedFilename(), body: readFileSync(await dl.path()) }; };
  const csv = await download('Transactions CSV');
  expect(csv.body.toString()).toContain(`"${won.quote_number}"`);
  const xlsx = await download('Export Excel');
  expect(xlsx.name).toMatch(/^salesperson-performance-.*\.xlsx$/);
  expect(xlsx.body.subarray(0, 2).toString()).toBe('PK');
  await page.locator('#spp-back').click();
  await expect(page.locator('#spp-summary')).toBeVisible();
});

test('a sales rep sees only their own figures; managers see everyone', async ({ page }) => {
  const s = String(Date.now()).slice(-8), p = await product(page), other = await newRep(page);
  const staff = async (tag, permissions, is_salesperson) => {
    const g = await api(page, 'POST', '/security-groups', { name: `SPP ${tag} ${s}`, permissions });
    const pin = String(Math.floor(Math.random() * 900000) + 100000);
    const e = await api(page, 'POST', '/employees', { first_name: tag, last_name: `Spp${s}`, username: `${tag}${s}`.toLowerCase(), pin, password: 'pw-123456', must_change_password: 0, security_group_id: g.id, active: 1, is_salesperson });
    return { id: e.id, name: `${tag} Spp${s}`, username: `${tag}${s}`.toLowerCase() };
  };
  const rep = await staff('Rep', { pos: true, quotations: true }, 1);
  const repWithReports = await staff('Repr', { reports: true }, 1);
  const manager = await staff('Mgr', { reports: true, sales_manager: true }, 1);
  const nobody = await staff('Csh', { pos: true, reports: true }, 0);
  const mine = await sale(page, rep, p), theirs = await sale(page, other, p);
  await quote(page, other, p);

  const login = async who => {
    await page.goto('about:blank'); await page.context().clearCookies(); await page.goto('/');
    await page.fill('#login-user', who.username); await page.fill('#login-pass', 'pw-123456');
    await page.click('button.login-btn');
    await page.waitForFunction(() => App.currentUser && document.querySelector('#content').innerHTML.length > 0);
  };

  await login(rep);
  // Asking for someone else, all reps or everyone still gives their own.
  for (const id of ['', 'salespeople', other.id]) {
    const d = await api(page, 'GET', `${BASE}?employee_id=${id}`);
    expect(d.reps.map(r => r.employee_id)).toEqual([rep.id]);
    expect(d.staff.map(e => e.id)).toEqual([rep.id]);
    expect(d.totals).toMatchObject({ total: mine.total, quotes_created: 0 });
    const t = await api(page, 'GET', `${BASE}/transactions?employee_id=${id}`);
    expect(t.transactions.map(x => x.transaction_number)).toEqual([mine.transaction_number]);
    const csv = await page.evaluate(u => fetch(u).then(r => r.text()), `/api${BASE}/export?format=csv&employee_id=${id}`);
    expect(csv).toContain(mine.transaction_number);
    expect(csv).not.toContain(theirs.transaction_number);
  }
  // From the Sales hub: their name fixed, and their sale opens.
  await page.evaluate(() => App.showSection('sales-hub'));
  await page.locator('.hub-tile[data-section="salesperson-performance"]').click();
  await expect(page.locator('.modal-title')).toHaveText('My Performance');
  await expect(page.locator('#spp-rep')).toBeDisabled();
  await expect(page.locator('#spp-rep option')).toHaveText([rep.name]);
  await expect(page.locator('#spp-summary tbody tr')).toHaveCount(1);
  await page.screenshot({ path: test.info().outputPath('own.png') });
  await page.locator('#spp-summary').getByRole('link', { name: rep.name }).click();
  await page.locator('#spp-transactions').getByRole('link', { name: mine.transaction_number }).click();
  await page.getByRole('button', { name: 'Back to Report' }).click();
  await expect(page.locator('#spp-transactions')).toContainText(mine.transaction_number);

  // Reports in the group doesn't open the others to a rep.
  await login(repWithReports);
  expect((await api(page, 'GET', `${BASE}?employee_id=${other.id}`)).reps.map(r => r.employee_id)).toEqual([repWithReports.id]);

  // Nor does Reports open it to anyone who isn't a manager.
  await login(nobody);
  await expect(api(page, 'GET', BASE)).rejects.toThrow('Missing permission');
  await page.evaluate(() => App.showSection('reports-sales'));
  await expect(page.locator('#content')).toContainText('Hourly Sales by Day');
  await expect(page.locator('#content')).not.toContainText('Salesperson Performance');

  // A manager, even one flagged Salesperson, filters and drills into anyone.
  await login(manager);
  const all = await api(page, 'GET', BASE);
  expect(all.reps.map(r => r.employee_id)).toEqual(expect.arrayContaining([rep.id, other.id]));
  await page.evaluate(() => App.showSection('reports-sales'));
  await page.locator('[onclick="App.showSalespersonPerformanceReport()"]').first().click();
  await expect(page.locator('#spp-rep')).toBeEnabled();
  await page.locator('#spp-summary').getByRole('link', { name: other.name }).click();
  await expect(page.locator('#spp-rep')).toHaveValue(String(other.id));
  await expect(page.locator('#spp-transactions')).toContainText(theirs.transaction_number);
});
