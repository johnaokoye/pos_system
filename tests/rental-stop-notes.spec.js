import { test, expect } from './fixtures.js';

// Notations on stopping and starting a rental (owner's request, 2026-12-08):
// a note to resume early or after shop work, a reason to cancel a booked or
// repeating stop, notes on missed-pickup contacts and decisions, a reason and
// (when paid) a manager PIN to cancel a rental, and the signed-in person
// recorded rather than whatever the request names.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SIG = 'data:image/png;base64,' + PNG;
const ADMIN_PIN = '1234';
// Booked and repeating stops are signed by the customer and the manager.
const SIGNED = { customer_signed_name: 'Site Foreman', customer_signature: SIG, manager_signature: SIG };

async function drawSig(page, id) {
  await page.locator(`#${id}`).scrollIntoViewIfNeeded();
  const box = await page.locator(`#${id}`).boundingBox();
  await page.mouse.move(box.x + 10, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 30, { steps: 5 });
  await page.mouse.up();
}

async function setup(page) {
  const s = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const day = n => page.evaluate(k => App._storeDay(new Date(Date.now() + k * 86400000)), n);
  const branch = (await api(page, 'GET', '/branches')).find(b => b.active !== 0 && !b.is_warehouse && !b.is_rental_yard);
  const guard = await api(page, 'POST', '/employees', { first_name: 'Stop', last_name: `Guard ${s}`, username: `sg${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Manager').id, active: 1, is_security: 1 });
  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Stella', last_name: `Stopper ${s}`, phone: `874${s.slice(-7)}`, customer_type: 'cash', is_rental_customer: '1', rental_preapproved: '1' }] });
  const customer = (await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(`Stopper ${s}`)}`))[0];
  const item = await api(page, 'POST', '/products', { sku: `STP-${s}`, name: `Stop Saw ${s}`, is_rental: 1, rental_rate: 50, branch_id: branch.id, stock_qty: 10 });
  const due = await day(5);
  const hold = () => api(page, 'POST', '/rentals/agreements', { customer_id: customer.id, branch_id: branch.id, due_date: due, items: [{ product_id: item.id, quantity: 1 }] });
  // An active (issued, paid) rental.
  async function active() {
    const ag = await hold();
    await api(page, 'PATCH', `/rentals/agreements/${ag.id}/checkout`, { payment_method: 'cash', amount_tendered: 100000 });
    await page.evaluate(async ([id, b64]) => {
      const fd = new FormData(); fd.append('stage', 'issue');
      fd.append('photo', new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type: 'image/png' }), 'out.png');
      await fetch(`/api/rentals/agreements/${id}/photos`, { method: 'POST', body: fd, headers: { 'X-Pos-User': String(App.currentUser.id) } });
    }, [ag.id, PNG]);
    await api(page, 'PATCH', `/rentals/agreements/${ag.id}/issue`, { manager_pin: '1234', security_employee_id: guard.id, customer_signature: SIG, security_signature: SIG });
    return api(page, 'GET', `/rentals/agreements/${ag.id}`);
  }
  return { hold, active, me: await page.evaluate(() => App.currentUser.id) };
}

test('resuming needs a note when ended early or after shop work; who paused and resumed is the signed-in person', async ({ page }) => {
  const { active, me } = await setup(page);

  // Repair: the item goes into the shop — resuming says what was done.
  const a = await active();
  await api(page, 'POST', `/rentals/agreements/${a.id}/pause`, { reason: 'repair', notes: 'Engine cutting out', override_pin: ADMIN_PIN, maintenance_item_ids: [a.items[0].id], employee_id: 999999 });
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${a.id}/resume`, {})).toContain('what was done');
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/resume`, { notes: 'Carburettor cleaned and tested', employee_id: 999999 });
  let view = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  const p = view.pauses.at(-1);
  expect(p.resume_notes).toBe('Carburettor cleaned and tested');
  expect(p.paused_by).toBe(me);
  expect(p.resumed_by).toBe(me);
  expect(view.maintenance[0].status).toBe('completed');

  // Relocation booked to resume later: ending it now needs a reason…
  const later = new Date(Date.now() + 3 * 86400000).toISOString();
  await api(page, 'POST', `/rentals/agreements/${a.id}/pause`, { reason: 'relocation', notes: 'Moving to the second site', override_pin: ADMIN_PIN, resume_at: later });
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${a.id}/resume`, { notes: '  ' })).toContain('resumed early');
  await api(page, 'PATCH', `/rentals/agreements/${a.id}/resume`, { notes: 'Move finished a day early' });
  // …but a plain stop with no booked end resumes without one.
  await api(page, 'POST', `/rentals/agreements/${a.id}/pause`, { reason: 'relocation', notes: 'Moving again', override_pin: ADMIN_PIN });
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${a.id}/resume`, {})).toBe('accepted');

  // The Resume dialog asks for it too.
  await api(page, 'POST', `/rentals/agreements/${a.id}/pause`, { reason: 'servicing', notes: 'Due a service', override_pin: ADMIN_PIN, maintenance_item_ids: [a.items[0].id] });
  await page.evaluate(id => App.resumeRentalAgreement(id), a.id);
  await expect(page.locator('.modal label:has-text("What was done")')).toBeVisible();
  await page.click('.modal button:has-text("Resume Rental")');
  await expect(page.locator('.modal label:has-text("What was done")')).toBeVisible();
  await page.fill('#rental-note-text', 'Oil and filters changed');
  await page.click('.modal button:has-text("Resume Rental")');
  await expect.poll(async () => (await api(page, 'GET', `/rentals/agreements/${a.id}`)).is_paused).toBe(0);
  view = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  expect(view.pauses.at(-1).resume_notes).toBe('Oil and filters changed');
});

test('cancelling a booked or repeating stop needs a reason, shown with who did it', async ({ page }) => {
  const { active, me } = await setup(page);
  const a = await active();
  const start = new Date(Date.now() + 2 * 86400000).toISOString();
  const end = new Date(Date.now() + 2 * 86400000 + 4 * 3600000).toISOString();
  await api(page, 'POST', `/rentals/agreements/${a.id}/pause`, { reason: 'operator', notes: 'Operator on leave', override_pin: ADMIN_PIN, starts_at: start, resume_at: end, ...SIGNED });
  let view = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  const sp = view.scheduled_pauses.find(x => x.status === 'scheduled');
  expect(await attempt(page, 'DELETE', `/rentals/agreements/${a.id}/scheduled-pauses/${sp.id}`, {})).toContain('reason');
  await api(page, 'DELETE', `/rentals/agreements/${a.id}/scheduled-pauses/${sp.id}`, { reason: 'Operator back after all' });

  const from = await page.evaluate(() => App._storeDay(new Date(Date.now() + 86400000)));
  const sr = await api(page, 'POST', `/rentals/agreements/${a.id}/pause-series`, { reason: 'negotiated', notes: 'Nights off', frequency: 'daily', start_time: '18:00', end_time: '06:00', from_date: from, override_pin: ADMIN_PIN, ...SIGNED });
  expect(await attempt(page, 'DELETE', `/rentals/agreements/${a.id}/pause-series/${sr.id}`, { reason: '' })).toContain('reason');
  await api(page, 'DELETE', `/rentals/agreements/${a.id}/pause-series/${sr.id}`, { reason: 'Customer now working nights' });

  view = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  const cancelled = view.scheduled_pauses.find(x => x.id === sp.id);
  expect(cancelled).toMatchObject({ status: 'cancelled', cancel_reason: 'Operator back after all', cancelled_by: me });
  expect(view.cancelled_pause_series[0]).toMatchObject({ id: sr.id, cancel_reason: 'Customer now working nights', cancelled_by: me });

  await page.evaluate(id => App.viewRentalAgreement(id), a.id);
  await expect(page.locator('.modal:has-text("Cancelled Stops")')).toContainText('Operator back after all');
  await expect(page.locator('.modal:has-text("Cancelled Stops")')).toContainText('Customer now working nights');
});

test('missed-pickup contacts and decisions need notes', async ({ page }) => {
  const { active } = await setup(page);
  const a = await active();
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${a.id}/missed-pickup-contact`, { contact_method: 'phone', notes: '' })).toContain('what happened on the call');
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${a.id}/missed-pickup-confirm`, { decision: 'stop' })).toContain('what was agreed');
});

test('cancelling a rental needs a reason, and a manager PIN once it has been paid', async ({ page }) => {
  const { hold, active, me } = await setup(page);

  // A hold that was never paid: the reason is enough.
  const h = await hold();
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${h.id}/cancel`, {})).toContain('reason');
  const hc = await api(page, 'PATCH', `/rentals/agreements/${h.id}/cancel`, { reason: 'Booked by mistake' });
  expect(hc).toMatchObject({ status: 'cancelled', cancellation_reason: 'Booked by mistake', cancel_authorized_by: null, cancelled_by: me });

  // A paid rental voids its checkout: a manager authorises it.
  const a = await active();
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${a.id}/cancel`, { reason: 'Site closed' })).toContain('manager PIN');
  expect(await attempt(page, 'PATCH', `/rentals/agreements/${a.id}/cancel`, { reason: 'Site closed', override_pin: '000000' })).toContain('Invalid PIN');

  // Through the dialog: reason + PIN boxes.
  await page.evaluate(id => App.viewRentalAgreement(id), a.id);
  await page.click('.modal button:has-text("Cancel Agreement")');
  await expect(page.locator('#cancel-rental-pin')).toBeVisible();
  await page.click('.modal-footer button.btn-danger:has-text("Cancel Agreement")');
  await expect(page.locator('#cancel-rental-reason')).toBeVisible();
  await page.fill('#cancel-rental-reason', 'Site closed by the parish council');
  await page.fill('#cancel-rental-pin', ADMIN_PIN);
  await page.click('.modal-footer button.btn-danger:has-text("Cancel Agreement")');
  await expect(page.locator('.modal')).toContainText('RENTAL CANCELLATION');
  await expect(page.locator('.modal')).toContainText('Authorized By');

  const view = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  expect(view).toMatchObject({ status: 'cancelled', cancellation_reason: 'Site closed by the parish council', cancel_authorized_by: me, cancelled_by: me });
  expect(view.cancel_authorized_by_name).toBeTruthy();
});

test('a booked or repeating stop is signed by the customer and the authorising manager; a pause starting now is not', async ({ page }) => {
  const { active, me } = await setup(page);
  const a = await active();
  const start = new Date(Date.now() + 2 * 86400000).toISOString();
  const end = new Date(Date.now() + 2 * 86400000 + 4 * 3600000).toISOString();
  const book = extra => attempt(page, 'POST', `/rentals/agreements/${a.id}/pause`, { reason: 'negotiated', notes: 'Agreed weekend stop', override_pin: ADMIN_PIN, starts_at: start, resume_at: end, ...extra });

  expect(await book({})).toContain('name of the person signing');
  expect(await book({ customer_signed_name: 'Site Foreman' })).toContain('customer must sign');
  // A manager with no saved signature has to draw one; it's then kept for next time.
  const saved = await api(page, 'GET', '/employees/me/signature').catch(() => null);
  if (!saved?.approval_signature) expect(await book({ customer_signed_name: 'Site Foreman', customer_signature: SIG })).toContain('Draw your signature');
  expect(await book(SIGNED)).toBe('accepted');
  expect(await book({ customer_signed_name: 'Site Foreman', customer_signature: SIG, starts_at: new Date(Date.now() + 5 * 86400000).toISOString(), resume_at: new Date(Date.now() + 5 * 86400000 + 3600000).toISOString() })).toBe('accepted');

  let view = await api(page, 'GET', `/rentals/agreements/${a.id}`);
  const booked = view.scheduled_pauses.filter(x => x.status === 'scheduled');
  expect(booked).toHaveLength(2);
  for (const b of booked) {
    expect(b).toMatchObject({ customer_signed_name: 'Site Foreman', authorized_by: me });
    expect(b.customer_signature).toMatch(/rental-signatures/);
    expect(b.manager_signature).toMatch(/approval-signatures/);
  }

  // Recurring stops too.
  const from = await page.evaluate(() => App._storeDay(new Date(Date.now() + 7 * 86400000)));
  const series = { reason: 'operator', notes: 'Operator off Sundays', frequency: 'weekdays', days: [0], start_time: '07:00', end_time: '18:00', from_date: from, override_pin: ADMIN_PIN };
  expect(await attempt(page, 'POST', `/rentals/agreements/${a.id}/pause-series`, series)).toContain('name of the person signing');
  const sr = await api(page, 'POST', `/rentals/agreements/${a.id}/pause-series`, { ...series, ...SIGNED });
  expect(sr).toMatchObject({ customer_signed_name: 'Site Foreman' });

  await page.evaluate(id => App.viewRentalAgreement(id), a.id);
  await expect(page.locator('.modal:has-text("Scheduled stops")')).toContainText('Agreed by Site Foreman');
  await expect(page.locator('.modal:has-text("Recurring stops")').locator('button:has-text("Manager Signature")').first()).toBeVisible();
  await page.evaluate(() => App.closeModal());

  // A pause starting now needs no signatures.
  const b = await active();
  expect(await attempt(page, 'POST', `/rentals/agreements/${b.id}/pause`, { reason: 'relocation', notes: 'Moving site', override_pin: ADMIN_PIN })).toBe('accepted');

  // The dialog: the signing boxes appear only for a booked / repeating stop.
  const c = await active();
  await page.evaluate(id => App.showPauseRentalModal(id), c.id);
  await expect(page.locator('#pr-sign-wrap')).toBeHidden();
  await page.selectOption('#pr-reason', 'negotiated');
  await expect(page.locator('#pr-sign-wrap')).toBeHidden();
  await page.check('#pr-start-later');
  await expect(page.locator('#pr-sign-wrap')).toBeVisible();
  await page.fill('#pr-notes', 'Customer site closed for the holiday');
  await page.fill('#pr-pin', ADMIN_PIN);
  await page.click('#pr-submit');
  await expect(page.locator('#pr-err')).toContainText('customer must sign');
  await page.fill('#pr-pin', ADMIN_PIN);
  await drawSig(page, 'pr-cust-sig');
  await page.click('#pr-submit');
  await expect(page.locator('#pr-sign-wrap')).toHaveCount(0);
});
