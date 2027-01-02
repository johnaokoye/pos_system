import { test, expect } from './fixtures.js';

// Quotes are valid for 30 days; any other Valid Until needs the PIN of someone
// with quotations_validity_override and a reason (lib/quoteValidity.js).
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);
const day = (page, n) => page.evaluate(k => { const d = new Date(`${App._storeDay(new Date())}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + k); return d.toISOString().slice(0, 10); }, n);
const body = (extra = {}) => ({ employee_id: 1, branch_id: 1, items: [{ description: 'Validity thing', quantity: 1, unit_price: 100 }], ...extra });
const ok = { validity_override_pin: '1234', validity_override_reason: 'Tender needs longer' };

test('the server holds retail and Special Project quotes to 30 days without an override', async ({ page }) => {
  for (const type of [{}, { quote_type: 'special_project' }]) {
    expect((await api(page, 'POST', '/quotations', body(type))).valid_until).toBe(await day(page, 30));
    expect((await api(page, 'POST', '/quotations', body({ ...type, valid_until: await day(page, 30) }))).validity_override_by).toBeNull();
    for (const n of [60, 90, 45, 7]) {
      expect(await attempt(page, 'POST', '/quotations', body({ ...type, valid_until: await day(page, n) }))).toContain('valid for 30 days');
    }
  }
  const d60 = await day(page, 60);
  expect(await attempt(page, 'POST', '/quotations', body({ valid_until: d60, ...ok, validity_override_pin: '000001' }))).toContain("isn't someone");
  expect(await attempt(page, 'POST', '/quotations', body({ valid_until: d60, validity_override_pin: '1234' }))).toContain('Enter why');

  // Full Quotations access isn't enough: the key stands alone.
  const s = `${Date.now()}`;
  const group = await api(page, 'POST', '/security-groups', { name: `Quote all ${s}`, permissions: { quotations: true } });
  await api(page, 'POST', '/employees', { first_name: 'Quote', last_name: 'Rep', username: `qv${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: group.id, active: 1 });
  expect(await attempt(page, 'POST', '/quotations', body({ valid_until: d60, ...ok, validity_override_pin: s.slice(-6) }))).toContain("isn't someone");

  const q = await api(page, 'POST', '/quotations', body({ valid_until: d60, ...ok }));
  expect(q).toMatchObject({ valid_until: d60, validity_override_by: 1, validity_override_reason: ok.validity_override_reason });
});

test('an edit keeps an authorized date, needs a new override to change it, and drops it at 30 days', async ({ page }) => {
  const d60 = await day(page, 60), d90 = await day(page, 90), d30 = await day(page, 30);
  const q = await api(page, 'POST', '/quotations', body({ valid_until: d60, ...ok }));
  expect(await api(page, 'PUT', `/quotations/${q.id}`, body({ valid_until: d60, notes: 'x' }))).toMatchObject({ valid_until: d60, validity_override_by: 1, notes: 'x' });
  expect(await attempt(page, 'PUT', `/quotations/${q.id}`, body({ valid_until: d90 }))).toContain('valid for 30 days');
  expect((await api(page, 'GET', `/quotations/${q.id}`)).valid_until).toBe(d60);
  expect(await api(page, 'PUT', `/quotations/${q.id}`, body({ valid_until: d90, ...ok, validity_override_reason: 'Longer still' }))).toMatchObject({ valid_until: d90, validity_override_reason: 'Longer still' });
  expect(await api(page, 'PUT', `/quotations/${q.id}`, body({ valid_until: d30 }))).toMatchObject({ valid_until: d30, validity_override_by: null, validity_override_reason: null });
});

test('the form asks for the PIN and reason only when the period is not 30 days', async ({ page }) => {
  await page.evaluate(() => App.showQuoteForm());
  const box = page.locator('#qt-validity-override');
  await expect(page.locator('#qt-valid-preset')).toHaveValue('30');
  await expect(page.locator('#qt-valid')).toHaveValue(await day(page, 30));
  await expect(box).toBeHidden();
  await page.fill('#qt-valid', await day(page, 41));
  await expect(page.locator('#qt-valid-preset')).toHaveValue('');
  await expect(box).toBeVisible();
  await page.selectOption('#qt-valid-preset', '30');
  await expect(box).toBeHidden();
  await page.selectOption('#qt-valid-preset', '90');
  await expect(box).toBeVisible();
  await page.evaluate(() => App.setQuoteType('rental'));
  await expect(box).toBeHidden();
  await page.evaluate(() => App.setQuoteType('retail'));
  await expect(box).toBeVisible();

  const name = `Validity ${Date.now()}`;
  await page.evaluate(() => App.addQuoteCustomItem());
  await page.locator('[id^="qti-desc-"]').last().fill(name);
  await page.locator('[id^="qti-price-"]').last().fill('50');
  await page.evaluate(() => App.saveQuote());
  await expect(page.locator('#qt-validity-pin')).toBeFocused();
  await page.fill('#qt-validity-pin', '1234');
  await page.evaluate(() => App.saveQuote());
  await expect(page.locator('#qt-validity-reason')).toBeFocused();
  await page.fill('#qt-validity-reason', 'Hotel <b>tender</b>');
  await page.evaluate(() => App.saveQuote());
  await expect(page.locator('#qt-valid')).toHaveCount(0);

  const [row] = (await api(page, 'GET', `/quotations?q=${encodeURIComponent(name)}`));
  await page.evaluate(id => App.viewQuote(id), row.id);
  await expect(page.locator('#qv-validity-override')).toContainText('Hotel <b>tender</b>');
  await page.evaluate(() => App.closeModal());
  // Editing it again asks for nothing while the date stays.
  await page.evaluate(id => App.showQuoteForm(id), row.id);
  await expect(page.locator('#qt-valid-preset')).toHaveValue('90');
  await expect(page.locator('#qt-validity-override')).toBeHidden();
});

test('a new Special Project starts at 30 days', async ({ page }) => {
  await page.evaluate(() => App.showQuoteForm(null, 'special_project'));
  await expect(page.locator('#qt-valid')).toHaveValue(await day(page, 30));
  await expect(page.locator('#qt-validity-override')).toBeHidden();
});
