import { test, expect } from './fixtures.js';
import { readFileSync } from 'node:fs';
import { PERMISSION_TREE, reportKeysFor } from '../lib/permissions.js';

// Every report has its own permission key: the server refuses the others and
// the screens show only what's ticked.
const KEYS = PERMISSION_TREE.find(m => m.key === 'reports').subs.map(s => s.key).filter(k => k.startsWith('report_'));
const ROUTES = [...readFileSync('routes/reports.js', 'utf8').matchAll(/router\.get\('([^']+)', (.+?), /g)].map(m => ({ path: m[1], key: m[2].match(/requireReport\('(\w+)'\)/)?.[1], gate: m[2] }));
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const status = (page, url) => page.evaluate(u => fetch(`/api${u}`).then(r => r.status), url);

async function signInWith(page, permissions) {
  const s = `${Date.now()}${Math.floor(Math.random() * 90 + 10)}`;
  const g = await api(page, 'POST', '/security-groups', { name: `Rpt ${s}`, permissions });
  await api(page, 'POST', '/employees', { first_name: 'Rpt', last_name: s, username: `rpt${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: g.id, active: 1 });
  await page.goto('about:blank'); await page.context().clearCookies(); await page.goto('/');
  await page.fill('#login-user', `rpt${s}`); await page.fill('#login-pass', 'pw-123456');
  await page.click('button.login-btn');
  await page.waitForFunction(() => App.currentUser && document.querySelector('#content').innerHTML.length > 0);
}

test('every report route has a key, and both permission trees list the same ones', async ({ page }) => {
  for (const r of ROUTES) {
    if (r.path === '/dashboard') expect(r.gate).toBe('requireAuth');
    else if (r.path.startsWith('/salesperson-performance')) expect(r.gate).toContain('requirePerformance');
    else expect(KEYS, r.path).toContain(r.key);
  }
  const subs = await page.evaluate(() => App._permissionTree.find(m => m.key === 'reports').subs);
  expect(subs.map(s => s.key).filter(k => k.startsWith('report_'))).toEqual(KEYS);
  expect(subs.filter(s => !s.group)).toEqual([]);
});

test('only the ticked reports open', async ({ page }) => {
  const allowed = ['report_items_sold', 'report_tax_collected'];
  await signInWith(page, { reports: true, inventory: true, ...Object.fromEntries(KEYS.map(k => [k, allowed.includes(k)])) });
  for (const r of ROUTES.filter(x => x.key)) expect(await status(page, `/reports${r.path}`) === 403, r.path).toBe(!allowed.includes(r.key));
  expect(await status(page, '/sales-budgets')).toBe(403);
  expect(await status(page, '/reports/salesperson-performance')).toBe(403);
  await page.evaluate(() => App.showSection('reports-hub'));
  await expect(page.locator('.hub-tile span')).toHaveText(['Inventory', 'Accounts']);
  const cards = page.locator('#content button', { hasText: 'View Report' });
  await page.locator('.hub-tile', { hasText: 'Inventory' }).click();
  await expect(cards).toHaveCount(1);
  await cards.click();
  await expect(page.locator('.modal-title')).toHaveText('Items Sold');
  await page.evaluate(() => { App.closeModal(); App.showSection('reports-accounts'); });
  await expect(cards).toHaveCount(1);
  await expect(page.locator('#content')).toContainText('Tax Collected');
  // Not reachable by going there directly either.
  await page.evaluate(() => App.showSection('reports-sales'));
  expect(await page.evaluate(() => App.section)).toBe('reports-accounts');
});

test('a group is given single reports in the editor', async ({ page }) => {
  const name = `Editor ${Date.now()}`;
  await page.evaluate(() => App.showSecurityGroupForm());
  await page.fill('#sg-name', name);
  await page.check('#perm-report_hourly_sales');
  await page.locator('#perm-report_hourly_sales').scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('editor.png') });
  await page.getByRole('button', { name: 'Save Group' }).click();
  await expect(page.locator('.modal')).toHaveCount(0);
  const saved = (await api(page, 'GET', '/security-groups')).find(g => g.name === name).permissions;
  expect(KEYS.filter(k => saved[k])).toEqual(['report_hourly_sales']);
});

test('existing groups start with the reports they had', async () => {
  const on = p => { const k = reportKeysFor(p); return KEYS.filter(x => k[x]); };
  expect(on({ pos: true })).toEqual([]);
  expect(on({ inventory_view: true })).toEqual(['report_items_sold', 'report_items_returned', 'report_item_history', 'report_zero_stock']);
  expect(on({ accounts: true })).toEqual(['report_receivables']);
  expect(on({ special_projects_approve: true })).toEqual(['report_sp_margin']);
  expect(KEYS.filter(k => !on({ reports: true }).includes(k))).toEqual(['report_sp_margin', 'report_writeoffs', 'report_lodgments']);
  expect(on({ reports: true, accounts: true, special_projects: true })).toEqual(KEYS);
  // Once set they're left alone, however many are off.
  expect(reportKeysFor({ reports: true, report_items_sold: true })).toEqual({});
});
