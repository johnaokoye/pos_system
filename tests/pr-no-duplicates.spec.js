import { test, expect } from './fixtures.js';

// A purchase request is created once per form: a second click while its
// documents upload, or a retry after the submit step failed, used to raise a
// second request. The form locks while saving, a request it already made is
// updated on a retry, and the server returns the existing request for the
// same form key (client_key).
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const find = async (page, tag) => api(page, 'GET', `/purchase-requests?q=${encodeURIComponent(tag)}&limit=50`);

async function fillForm(page, tag, supplierId) {
  await page.evaluate(() => App.showPRForm());
  await page.fill('#pri-name-0', `Gloves ${tag}`);
  await page.fill('#pri-qty-0', '2');
  await page.fill('#pri-cost-0', '150');
  if (supplierId) await page.evaluate(id => { const el = document.getElementById('pr-supplier'); el.value = String(id); el.dispatchEvent(new Event('change')); }, supplierId);
}

test('the same form key never makes two requests, even sent at the same moment', async ({ page }) => {
  const tag = `KEY${Date.now()}`;
  const body = { client_key: `pr-test-${tag}`, items: [{ product_name: `Tape ${tag}`, quantity: 1, unit_cost: 10 }] };
  const [a, b] = await page.evaluate(d => Promise.all([App.api('POST', '/purchase-requests', d), App.api('POST', '/purchase-requests', d)]), body);
  expect(a.id).toBe(b.id);
  const c = await api(page, 'POST', '/purchase-requests', body);
  expect(c).toMatchObject({ id: a.id, already_created: true });
  expect(await find(page, `Tape ${tag}`)).toHaveLength(1);
  // No key (older callers): each POST is its own request, as before.
  const d1 = await api(page, 'POST', '/purchase-requests', { items: body.items });
  expect(d1.id).not.toBe(a.id);
});

test('clicking Save again while a document uploads makes one request with one document', async ({ page }) => {
  const tag = `DBL${Date.now()}`;
  await fillForm(page, tag);
  await page.setInputFiles('#pr-files', { name: `quote-${tag}.pdf`, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 test') });
  // A slow upload, like a large file going to the cloud.
  await page.route('**/api/purchase-requests/*/attachments', async route => { await new Promise(r => setTimeout(r, 1500)); await route.continue(); });
  const save = page.getByRole('button', { name: 'Save Draft' });
  await save.click();
  await expect(page.locator('.pr-save-btn').first()).toBeDisabled();
  await expect(page.locator('.pr-save-btn').first()).toContainText('Uploading 1 document');
  await page.locator('.pr-save-btn').first().evaluate(b => b.click()); // a second click on the locked button
  await page.evaluate(() => App.savePR('draft')); // even a call that gets past the disabled button
  await expect(page.locator('.modal')).toHaveCount(0, { timeout: 10000 });
  await page.unroute('**/api/purchase-requests/*/attachments');

  const list = await find(page, `Gloves ${tag}`);
  expect(list).toHaveLength(1);
  expect(list[0].attachment_count).toBe(1);
});

test('when the submit step fails, trying again submits the same request', async ({ page }) => {
  const tag = `RTY${Date.now()}`;
  const sup = await api(page, 'POST', '/suppliers', { name: `Retry Supplier ${tag}` });
  await fillForm(page, tag, sup.id);
  let failed = false;
  await page.route('**/api/purchase-requests/*/status', async route => {
    if (!failed) { failed = true; return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Network hiccup' }) }); }
    return route.continue();
  });
  await page.getByRole('button', { name: 'Submit Request' }).click();
  await expect(page.locator('.pr-save-btn').first()).toHaveText('Save Changes');
  await expect(page.locator('.pr-save-btn').last()).toBeEnabled();
  let list = await find(page, `Gloves ${tag}`);
  expect(list).toHaveLength(1);
  expect(list[0].status).toBe('draft');

  await page.getByRole('button', { name: 'Submit Request' }).click();
  await expect(page.locator('.modal')).toHaveCount(0);
  await page.unroute('**/api/purchase-requests/*/status');
  list = await find(page, `Gloves ${tag}`);
  expect(list).toHaveLength(1);
  expect(list[0].status).toBe('submitted');
});

test('editing a request and adding a document keeps one request', async ({ page }) => {
  const tag = `EDT${Date.now()}`;
  await fillForm(page, tag);
  await page.getByRole('button', { name: 'Save Draft' }).click();
  await expect(page.locator('.modal')).toHaveCount(0);
  const [pr] = await find(page, `Gloves ${tag}`);

  await page.evaluate(id => App.showPRForm(id), pr.id);
  await page.fill('#pri-qty-0', '5');
  await page.setInputFiles('#pr-files', { name: `spec-${tag}.pdf`, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 spec') });
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await expect(page.locator('.modal')).toHaveCount(0);

  const list = await find(page, `Gloves ${tag}`);
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ id: pr.id, attachment_count: 1 });
  expect((await api(page, 'GET', `/purchase-requests/${pr.id}`)).items[0].quantity).toBe(5);
});
