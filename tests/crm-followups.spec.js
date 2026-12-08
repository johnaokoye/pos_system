import { test, expect } from './fixtures.js';
import { createClient } from '@libsql/client';
import os from 'os';
import path from 'path';

// CRM follow-up prompts (GET /crm/inbox, public/js/crm-followups.js): a lead
// assigned to a salesperson until they open it, their follow-ups due today or
// overdue, leads still at New with nothing logged after the set days, and
// leads with no salesperson for Sales Managers.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);
const testDb = () => createClient({ url: `file:${path.join(os.tmpdir(), 'pos-playwright', 'test.db')}` });
let n = 0;
const stamp = () => `${Date.now()}${++n}`;
const ids = list => list.map(x => x.id);

async function salesperson(page) {
  const s = stamp();
  const group = await api(page, 'POST', '/security-groups', { name: `CRM rep ${s}`, description: '', permissions: { crm: true, crm_leads: true, crm_opportunities: true } });
  const username = `crmrep${s}`;
  const emp = await api(page, 'POST', '/employees', { first_name: 'Rep', last_name: `Follow${s}`, username, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: group.id, active: 1, is_salesperson: 1, email: `rep${s}@example.com` });
  return { ...emp, username };
}

async function signIn(browser, username) {
  const context = await browser.newContext();
  const p = await context.newPage();
  await p.goto('/');
  await p.fill('#login-user', username);
  await p.fill('#login-pass', 'pw-123456');
  await p.click('button.login-btn');
  await p.waitForFunction(() => App.currentUser && document.querySelector('#content').innerHTML.length > 0);
  return { p, context };
}

test.beforeEach(async ({ page }) => { await page.unroute('**/api/crm/inbox'); });

test('employees carry a work email, checked when given', async ({ page }) => {
  const rep = await salesperson(page);
  const row = (await api(page, 'GET', '/employees')).find(e => e.id === rep.id);
  expect(row.email).toMatch(/@example\.com$/);
  expect(await attempt(page, 'PUT', `/employees/${rep.id}`, { ...row, email: 'not-an-email' })).toContain('valid email');
  await api(page, 'PUT', `/employees/${rep.id}`, { ...row, email: '' });
  expect((await api(page, 'GET', '/employees')).find(e => e.id === rep.id).email).toBeNull();
});

test('a new lead with no salesperson goes to Sales Managers; assigning it prompts the salesperson until they open it', async ({ page, browser }) => {
  const rep = await salesperson(page);
  const lead = await api(page, 'POST', '/crm/leads', { first_name: 'Web', last_name: `Lead${stamp()}`, phone: '876-555-0101', source: 'website' });

  let mine = await api(page, 'GET', '/crm/inbox');
  expect(mine.manager).toBe(true);
  expect(ids(mine.unassigned)).toContain(lead.id);
  expect((await api(page, 'GET', '/crm/leads?assigned_to=none')).map(l => l.id)).toContain(lead.id);

  const full = await api(page, 'GET', `/crm/leads/${lead.id}`);
  await api(page, 'PUT', `/crm/leads/${lead.id}`, { ...full, assigned_to: rep.id });
  mine = await api(page, 'GET', '/crm/inbox');
  expect(ids(mine.unassigned)).not.toContain(lead.id);

  const { p, context } = await signIn(browser, rep.username);
  const theirs = await api(p, 'GET', '/crm/inbox');
  expect(theirs.manager).toBe(false);
  expect(theirs.unassigned).toEqual([]);
  const a = theirs.assigned.find(l => l.id === lead.id);
  expect(a).toMatchObject({ lead_number: lead.lead_number, assigned_by_name: expect.stringContaining('') });
  expect(a.assigned_by_name).toBeTruthy();
  // The notice and the count.
  await expect(p.locator('.notify-card', { hasText: `New lead assigned to you — ${lead.lead_number}` })).toBeVisible();
  await expect(p.locator('.count-pill.crm-due').first()).toBeAttached();
  await expect(p.locator('#home-crm')).toContainText('New leads assigned to you');

  // Opening it answers it.
  await p.locator('.notify-card', { hasText: lead.lead_number }).getByRole('button', { name: 'View Lead' }).click();
  await expect(p.locator('.modal-title', { hasText: lead.lead_number })).toBeVisible();
  expect(ids((await api(p, 'GET', '/crm/inbox')).assigned)).not.toContain(lead.id);

  // Someone assigning a lead to themselves isn't told about it.
  const own = await api(p, 'POST', '/crm/leads', { first_name: 'Own', last_name: `Lead${stamp()}`, assigned_to: rep.id });
  expect(ids((await api(p, 'GET', '/crm/inbox')).assigned)).not.toContain(own.id);
  await context.close();
});

test('follow-ups due today or overdue are the salesperson\'s; later ones and done ones aren\'t', async ({ page, browser }) => {
  const rep = await salesperson(page);
  const lead = await api(page, 'POST', '/crm/leads', { first_name: 'Due', last_name: `Lead${stamp()}`, assigned_to: rep.id });
  const day = offset => page.evaluate(o => App._storeDay(new Date(Date.now() + o * 86400000)), offset);
  const yesterday = await api(page, 'POST', '/crm/activities', { lead_id: lead.id, employee_id: rep.id, type: 'call', subject: 'Call back about quote', due_date: await day(-1) });
  const today = await api(page, 'POST', '/crm/activities', { lead_id: lead.id, employee_id: rep.id, type: 'call', subject: 'Second call', due_date: new Date(Date.now() - 60000).toISOString() });
  const later = await api(page, 'POST', '/crm/activities', { lead_id: lead.id, employee_id: rep.id, type: 'call', subject: 'Next week', due_date: await day(3) });
  const done = await api(page, 'POST', '/crm/activities', { lead_id: lead.id, employee_id: rep.id, type: 'call', subject: 'Done one', due_date: await day(-2) });
  await api(page, 'PATCH', `/crm/activities/${done.id}/complete`, {});
  // Rentals' automatic overdue entries aren't follow-up prompts.
  const rental = await api(page, 'POST', '/crm/activities', { employee_id: rep.id, type: 'rental', subject: 'Rental RA-1 is overdue', due_date: await day(-1) });

  const { p, context } = await signIn(browser, rep.username);
  const inbox = await api(p, 'GET', '/crm/inbox');
  const due = Object.fromEntries(inbox.due.map(a => [a.id, a]));
  expect(due[yesterday.id]).toMatchObject({ bucket: 'overdue', days_overdue: 1, lead_number: lead.lead_number });
  expect(due[today.id]).toMatchObject({ bucket: 'today' });
  expect(due[later.id]).toBeUndefined();
  expect(due[done.id]).toBeUndefined();
  expect(due[rental.id]).toBeUndefined();
  expect(inbox.summary).toMatchObject({ overdue: 1, due_today: 1 });
  await expect(p.locator('.notify-card', { hasText: 'Call back about quote' })).toContainText('1 day overdue');
  await expect(p.locator('#home-crm')).toContainText('Follow-ups overdue');
  // Not anyone else's.
  expect(ids((await api(page, 'GET', '/crm/inbox')).due)).not.toContain(yesterday.id);
  await context.close();
});

test('a lead still at New with nothing logged after the set days is flagged to its salesperson and Sales Managers', async ({ page, browser }) => {
  const rep = await salesperson(page);
  const lead = await api(page, 'POST', '/crm/leads', { first_name: 'Stale', last_name: `Lead${stamp()}`, assigned_to: rep.id });
  const fresh = await api(page, 'POST', '/crm/leads', { first_name: 'Fresh', last_name: `Lead${stamp()}`, assigned_to: rep.id });
  const db = testDb();
  await db.execute('PRAGMA busy_timeout = 10000');
  await db.execute({ sql: "UPDATE crm_leads SET created_at = datetime('now', '-3 days') WHERE id = ?", args: [lead.id] });
  await db.execute({ sql: "UPDATE crm_leads SET created_at = datetime('now', '-1 days') WHERE id = ?", args: [fresh.id] });
  db.close();

  const { p, context } = await signIn(browser, rep.username);
  let theirs = await api(p, 'GET', '/crm/inbox');
  expect(theirs.stale_days).toBe(2);
  expect(theirs.stale.find(l => l.id === lead.id)).toMatchObject({ days_old: 3 });
  expect(ids(theirs.stale)).not.toContain(fresh.id);
  expect(ids((await api(page, 'GET', '/crm/inbox')).stale)).toContain(lead.id);
  await expect(p.locator('.notify-card', { hasText: `Lead not followed up — ${lead.lead_number}` })).toBeVisible();

  // The setting moves the line: at 0.5 days the 1-day-old one is flagged too.
  await api(page, 'PUT', '/settings', { crm_lead_stale_days: '0.5' });
  expect(ids((await api(p, 'GET', '/crm/inbox')).stale)).toContain(fresh.id);
  await api(page, 'PUT', '/settings', { crm_lead_stale_days: '2' });

  // Logging a call clears it.
  await api(p, 'POST', '/crm/activities', { lead_id: lead.id, employee_id: rep.id, type: 'call', subject: 'Called, left message' });
  await api(p, 'PATCH', `/crm/activities/${(await api(p, 'GET', `/crm/leads/${lead.id}`)).activities[0].id}/complete`, {});
  theirs = await api(p, 'GET', '/crm/inbox');
  expect(ids(theirs.stale)).not.toContain(lead.id);
  await context.close();
});

test('Settings: the follow-up days and the assignment email', async ({ page }) => {
  await page.evaluate(() => App.showSection('settings'));
  await expect(page.locator('#s-crm-stale-days')).toHaveValue('2');
  await expect(page.locator('#s-crm-assign-email')).toBeChecked();
});
