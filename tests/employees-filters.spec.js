import { test, expect } from './fixtures.js';
import { request } from '@playwright/test';

// Employees screen: search by name / username / employee #, and filter by
// security group, default branch and status — together.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);

test('employees can be searched by name and filtered by group, default branch and status', async ({ page }) => {
  const s = `${Date.now()}`;
  const groups = await api(page, 'GET', '/security-groups');
  const cashier = groups.find(g => g.name === 'Cashier');
  const manager = groups.find(g => g.name === 'Manager');
  const branches = (await api(page, 'GET', '/branches')).filter(b => b.active !== 0);
  const [b1, b2] = [branches[0], branches[1] || branches[0]];
  const mk = (first, group, branch, active) => api(page, 'POST', '/employees', {
    first_name: first, last_name: `Filt${s}`, username: `${first.toLowerCase()}${s}`, pin: s.slice(-6), password: 'pw-123456',
    must_change_password: 0, security_group_id: group.id, default_branch_id: branch.id, branch_ids: [branch.id], active,
  });
  await mk('Ava', cashier, b1, 1);
  await mk('Ben', manager, b2, 1);
  const cara = await mk('Cara', cashier, b2, 1);
  // Deactivate through a full-row PUT (PUT overwrites every column).
  const caraRow = (await api(page, 'GET', '/employees')).find(e => e.id === cara.id);
  await api(page, 'PUT', `/employees/${cara.id}`, { ...caraRow, active: 0, branch_ids: [b2.id] });

  await page.evaluate(() => { App._empFilters = null; App.showSection('employees'); });
  const rows = page.locator('#emp-rows tr');
  // Opens on active employees only.
  await expect(page.locator('#emp-status-filter')).toHaveValue('active');
  await page.fill('#emp-search', `filt${s}`);
  await expect(rows).toHaveCount(2);
  await page.selectOption('#emp-status-filter', '');
  await expect(rows).toHaveCount(3);
  await expect(page.locator('#emp-count')).toContainText('3 of');

  await page.fill('#emp-search', `ava filt${s}`);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Ava');

  await page.fill('#emp-search', `filt${s}`);
  await page.selectOption('#emp-group-filter', String(cashier.id));
  await expect(rows).toHaveCount(2);
  await page.selectOption('#emp-status-filter', 'active');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Ava');
  await page.selectOption('#emp-status-filter', 'inactive');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Cara');

  await page.selectOption('#emp-status-filter', '');
  await page.selectOption('#emp-group-filter', '');
  await page.selectOption('#emp-branch-filter', String(b2.id));
  await expect(rows).toHaveCount(b1.id === b2.id ? 3 : 2);

  await page.fill('#emp-search', `nobody${s}`);
  await expect(page.locator('#emp-rows')).toContainText('No employees match');

  // Filters are kept when the list is drawn again (e.g. after saving an employee).
  await page.evaluate(() => App.renderEmployees());
  await expect(page.locator('#emp-search')).toHaveValue(`nobody${s}`);
  await expect(page.locator('#emp-branch-filter')).toHaveValue(String(b2.id));
});

test('Staff Purchases is a tile under Accounts with a searchable, filterable list', async ({ page }) => {
  const s = `${Date.now()}`;
  const branches = (await api(page, 'GET', '/branches')).filter(b => b.active !== 0);
  const cashier = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Cashier');
  const mk = async (first, tier) => {
    const e = await api(page, 'POST', '/employees', { first_name: first, last_name: `Stf${s}`, username: `${first.toLowerCase()}stf${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: cashier.id, default_branch_id: branches[0].id, active: 1 });
    await api(page, 'POST', `/employees/${e.id}/staff-account`, {});
    await api(page, 'PUT', `/employees/${e.id}/staff-purchase`, { tier });
    return e;
  };
  await mk('Dee', 'staff');
  await mk('Eli', 'manager');

  // Not on Employees or Accounts Receivable any more.
  await page.evaluate(() => App.showSection('employees'));
  await page.locator('#emp-rows').waitFor();
  await expect(page.locator('#content').getByRole('button', { name: 'Staff Purchases' })).toHaveCount(0);

  await page.evaluate(() => App.showSection('accounts-hub'));
  await page.locator('.hub-tile[data-section="staff-purchases"]').click();
  await expect(page.locator('#content h2')).toContainText('Staff Purchases');
  const rows = page.locator('#spr-rows tr');
  await page.fill('#spr-search', `stf${s}`);
  await expect(rows).toHaveCount(2);
  await expect(page.locator('#spr-count')).toContainText(/^2 (of|staff)/);
  await page.selectOption('#spr-tier', 'manager');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Eli');
  await page.selectOption('#spr-tier', '');
  await page.selectOption('#spr-usage', 'bought');
  await expect(page.locator('#spr-rows')).toContainText('No staff accounts match');
  await page.selectOption('#spr-usage', 'none');
  await expect(rows).toHaveCount(2);
  await page.selectOption('#spr-branch', String(branches[0].id));
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText(branches[0].name);
});

test('a username already in use names the employee who has it', async ({ page }) => {
  const s = `${Date.now()}`;
  const body = { first_name: 'Taken', last_name: `Name ${s}`, username: `taken${s}`, pin: s.slice(-6) };
  const save = (m, u, d) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(r => r, e => ({ error: e.message })), [m, u, d]);
  const emp = await save('POST', '/employees', body);
  expect((await save('POST', '/employees', body)).error).toContain(`already belongs to Taken Name ${s} (${emp.employee_number})`);
  await save('PUT', `/employees/${emp.id}`, { ...body, active: 0 });
  expect((await save('POST', '/employees', body)).error).toMatch(/inactive\)\. Set the status filter to Inactive/);
});

// Owner's rule (2026-12-22): no security group = the Home page only.
test('an employee with no security group gets the Home page and nothing else', async ({ page, browser }) => {
  const s = `${Date.now()}`;
  const mk = (tag, extra) => api(page, 'POST', '/employees', { first_name: tag, last_name: `Group ${s}`, username: `${tag}${s}`.toLowerCase(), pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, default_branch_id: 1, ...extra });
  const none = await mk('None', { is_driver: 1, is_security: 1 });
  const ctx = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const p = await ctx.newPage();
  const signIn = async () => {
    await p.goto('/');
    await p.fill('#login-user', none.username); await p.fill('#login-pass', 'pw-123456'); await p.click('button.login-btn');
    await p.locator('.nav-item.active[data-section="home"]').waitFor();
  };
  const status = (m, u, d) => p.evaluate(async ([m, u, d]) => (await fetch(`/api${u}`, { method: m, headers: { 'Content-Type': 'application/json' }, body: d ? JSON.stringify(d) : undefined })).status, [m, u, d]);
  const onlyHome = async () => {
    await expect(p.locator('#home-no-group')).toBeVisible();
    await expect(p.locator('.home-link')).toHaveCount(0);
    expect(await p.locator('.nav-item[data-section]:visible').evaluateAll(els => els.map(e => e.dataset.section))).toEqual(['home']);
    for (const x of ['pos', 'dashboard', 'sales-hub', 'settings', 'employees', 'driver-dashboard', 'guard-dashboard', 'rentals', 'transfers', 'drawers']) {
      await p.evaluate(x => App.showSection(x), x);
      expect(await p.evaluate(() => App.section), x).toBe('home');
    }
  };
  await signIn();
  await onlyHome();
  await p.reload(); // the session restored from its cookie
  await p.locator('.nav-item.active[data-section="home"]').waitFor();
  await onlyHome();

  // The server refuses the rest, whatever the page shows.
  for (const u of ['/customers', '/products', '/employees', '/branches', '/reports/dashboard', '/transactions', '/rentals/agreements/driver-queue']) expect(await status('GET', u), u).toBe(403);
  expect(await status('POST', '/email/send-receipt/1', { to: 'a@example.com' })).toBe(403);
  expect(await status('PUT', '/employees/1/change-password', { password: 'x' })).toBe(403);
  expect(await p.evaluate(async () => (await fetch('/uploads/rental-signatures/none.png')).status)).toBe(403);
  expect(await status('GET', '/settings')).toBe(200);
  expect(await status('PUT', `/employees/${none.id}/change-password`, { password: 'pw-123456' })).toBe(200);

  // Given a group, they get its access.
  const cashier = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Cashier');
  await api(page, 'PUT', `/employees/${none.id}`, { first_name: 'None', last_name: `Group ${s}`, username: none.username, active: 1, must_change_password: 0, default_branch_id: 1, security_group_id: cashier.id });
  await p.reload();
  await p.locator('.nav-item[data-section="sales-hub"]').waitFor({ state: 'visible' });
  await p.evaluate(() => App.showSection('pos'));
  expect(await p.evaluate(() => App.section)).toBe('pos');
  await expect(p.locator('#home-no-group')).toHaveCount(0);
  expect(await status('GET', '/products?limit=1')).toBe(200);
  await ctx.close();
});

// Owner's rule (2026-12-22): your own password, or anyone's with Edit Employees.
test("only Edit Employees can change someone else's password", async ({ page }) => {
  const s = `${Date.now()}`;
  const baseURL = new URL(page.url()).origin;
  const mk = async (tag, permissions) => {
    const g = await api(page, 'POST', '/security-groups', { name: `${tag} ${s}`, permissions });
    const body = { first_name: tag, last_name: `Pw ${s}`, username: `${tag}${s}`.toLowerCase(), active: 1, must_change_password: 0, default_branch_id: 1, security_group_id: g.id };
    return { ...body, id: (await api(page, 'POST', '/employees', { ...body, pin: s.slice(-6), password: 'pw-123456' })).id };
  };
  const signIn = async (who, password) => {
    const ctx = await request.newContext({ baseURL });
    return { ctx, ok: (await ctx.post('/api/employees/login', { data: { username: who.username, password } })).ok() };
  };
  const target = await mk('Target', { pos: true });
  const cashier = await mk('Till', { pos: true });
  const payroll = await mk('Payroll', { employees: true, employees_edit: false, employees_salaries: true });
  const editor = await mk('Editor', { employees: true, employees_edit: true });
  const put = async (ctx, url, data) => (await ctx.put(`/api/employees/${url}`, { data })).status();
  const row = ({ id, ...body }) => body;

  const c = (await signIn(cashier, 'pw-123456')).ctx;
  expect(await put(c, `${target.id}/change-password`, { password: 'stolen-1' })).toBe(403);
  expect(await put(c, '1/change-password', { password: 'stolen-1' })).toBe(403);
  const pr = (await signIn(payroll, 'pw-123456')).ctx;
  expect(await put(pr, `${target.id}/change-password`, { password: 'stolen-1' })).toBe(403);
  expect(await put(pr, `${target.id}`, { ...row(target), password: 'stolen-1' })).toBe(403);
  expect((await signIn(target, 'pw-123456')).ok).toBe(true); // unchanged

  expect(await put(c, `${cashier.id}/change-password`, { password: 'my-own-2' })).toBe(200);
  expect((await signIn(cashier, 'my-own-2')).ok).toBe(true);
  const e = (await signIn(editor, 'pw-123456')).ctx;
  expect(await put(e, `${target.id}/change-password`, { password: 'reset-3' })).toBe(200);
  expect((await signIn(target, 'reset-3')).ok).toBe(true);
  expect(await put(e, `${target.id}`, { ...row(target), password: 'reset-4' })).toBe(200);
  expect((await signIn(target, 'reset-4')).ok).toBe(true);
});

// Owner's rule (2026-12-22): Add Employees to add, Edit Employees to change.
test('adding and changing employees need their own permissions; others only view', async ({ page, browser }) => {
  const s = `${Date.now()}`;
  const mk = async (tag, permissions) => {
    const g = await api(page, 'POST', '/security-groups', { name: `${tag}s ${s}`, permissions });
    return api(page, 'POST', '/employees', { first_name: tag, last_name: `Acc ${s}`, username: `${tag}${s}`.toLowerCase(), pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, default_branch_id: 1, security_group_id: g.id });
  };
  const off = { employees_add: false, employees_edit: false, employees_staff_accounts: false };
  const viewer = await mk('Viewer', { employees: true, ...off, employees_salaries: true, employees_staff_accounts: true });
  const adder = await mk('Adder', { employees: true, ...off, employees_add: true });
  const editor = await mk('Changer', { employees: true, ...off, employees_edit: true });
  const admins = (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Administrator');
  const open = async who => {
    const p = await (await browser.newContext({ baseURL: new URL(page.url()).origin })).newPage();
    await p.goto('/');
    await p.fill('#login-user', who.username); await p.fill('#login-pass', 'pw-123456'); await p.click('button.login-btn');
    await p.locator('.nav-item.active[data-section="home"]').waitFor();
    await p.evaluate(() => App.showSection('employees'));
    await p.fill('#emp-search', s);
    const status = (m, u, d) => p.evaluate(async ([m, u, d]) => (await fetch(`/api${u}`, { method: m, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d) })).status, [m, u, d]);
    return { p, status, add: p.locator('button', { hasText: '+ Add Employee' }), row: n => p.locator('tr', { hasText: viewer.username }).locator('button', { hasText: n }) };
  };
  const self = who => ({ first_name: who.first_name, last_name: who.last_name, username: who.username, active: 1, must_change_password: 0, default_branch_id: 1, security_group_id: admins.id });
  const fresh = tag => ({ first_name: tag, last_name: `New ${s}`, username: `${tag}new${s}`.toLowerCase(), pin: '482913' });

  const v = await open(viewer);
  await expect(v.row('View')).toBeVisible();
  await expect(v.add).toHaveCount(0);
  await expect(v.row('Copy')).toHaveCount(0);
  await v.row('View').click();
  await expect(v.p.locator('#ef-first')).toBeDisabled();
  await expect(v.p.locator('#ef-sg')).toBeDisabled();
  await expect(v.p.locator('.modal-footer button', { hasText: 'Save' })).toHaveCount(0);
  await expect(v.p.locator('#ef-staff-box')).not.toContainText('Loading');
  await expect(v.p.locator('#ef-staff-box').locator('button:enabled, input:enabled, select:enabled').first()).toBeVisible();
  expect(await v.status('PUT', `/employees/${viewer.id}`, self(viewer))).toBe(403); // not into Administrator
  expect(await v.status('POST', '/employees', fresh('Viewer'))).toBe(403);

  const a = await open(adder);
  await expect(a.row('View')).toBeVisible();
  await expect(a.add).toBeVisible();
  await expect(a.row('Copy')).toBeVisible();
  expect(await a.status('PUT', `/employees/${adder.id}`, self(adder))).toBe(403);
  await a.add.click();
  await expect(a.p.locator('#ef-first')).toBeEnabled();
  expect(await a.status('POST', '/employees', fresh('Adder'))).toBe(201);

  const e = await open(editor);
  await expect(e.row('Edit')).toBeVisible();
  await expect(e.add).toHaveCount(0);
  expect(await e.status('POST', '/employees', fresh('Changer'))).toBe(403);
  await e.row('Edit').click();
  await e.p.fill('#ef-first', 'Renamed');
  await e.p.locator('.modal-footer button', { hasText: 'Save' }).click();
  await expect.poll(async () => (await api(page, 'GET', '/employees')).find(x => x.id === viewer.id).first_name).toBe('Renamed');
});
