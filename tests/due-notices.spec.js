import { test, expect, dueNoticeRoutes } from './fixtures.js';

// Staff notices for things coming due:
// - Rentals due back (GET /rentals/agreements/returns-due, App._pollRentalReturnsInbox):
//   tomorrow / today / overdue, one notice per stage, overdue + today counted
//   on the Rentals tile.
// - Vendor bills coming due (GET /payables/payment-requests/bills-due, part of
//   App._pollPayablesInbox): next 7 days or overdue, less what's already on a
//   payment request; a bill covered in full is left out.
// The shared login answers these empty (tests/fixtures.js); this file reads the real ones.
test.beforeEach(async ({ page }) => { for (const url of dueNoticeRoutes) await page.unroute(url); });

const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('rentals due back tomorrow, today and overdue raise a notice and a count; later ones do not', async ({ page }) => {
  const s = `${Date.now()}`;
  const day = n => page.evaluate(k => App._storeDay(new Date(Date.now() + k * 86400000)), n);
  const [yesterday, today, tomorrow, inThree] = await Promise.all([-1, 0, 1, 3].map(day));
  const branch = (await api(page, 'GET', '/branches')).find(b => b.active !== 0 && !b.is_warehouse);
  const guard = await api(page, 'POST', '/employees', { first_name: 'Due', last_name: `Guard ${s}`, username: `dg${s}`, pin: s.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: (await api(page, 'GET', '/security-groups')).find(g => g.name === 'Manager').id, active: 1, is_security: 1 });
  const { id: batch_id } = await api(page, 'POST', '/customer-imports');
  await api(page, 'POST', '/customers/import', { batch_id, rows: [{ first_name: 'Dana', last_name: `Due ${s}`, phone: `874${s.slice(-7)}`, email: `dana${s}@example.com`, customer_type: 'cash', is_rental_customer: '1', rental_preapproved: '1' }] });
  const customer = (await api(page, 'GET', `/customers?active=1&limit=5&search=${encodeURIComponent(`Due ${s}`)}`))[0];
  const item = await api(page, 'POST', '/products', { sku: `DUE-${s}`, name: `Due Back Drill ${s}`, is_rental: 1, rental_rate: 50, branch_id: branch.id, stock_qty: 5 });
  async function rental(due) {
    const ag = await api(page, 'POST', '/rentals/agreements', { customer_id: customer.id, branch_id: branch.id, due_date: due, items: [{ product_id: item.id, quantity: 1 }] });
    await api(page, 'PATCH', `/rentals/agreements/${ag.id}/checkout`, { payment_method: 'cash', amount_tendered: 100000 });
    await page.evaluate(async ([id, b64]) => {
      const fd = new FormData(); fd.append('stage', 'issue');
      fd.append('photo', new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type: 'image/png' }), 'out.png');
      await fetch(`/api/rentals/agreements/${id}/photos`, { method: 'POST', body: fd, headers: { 'X-Pos-User': String(App.currentUser.id) } });
    }, [ag.id, PNG]);
    const sig = 'data:image/png;base64,' + PNG;
    await api(page, 'PATCH', `/rentals/agreements/${ag.id}/issue`, { manager_pin: '1234', security_employee_id: guard.id, customer_signature: sig, security_signature: sig });
    return ag;
  }
  const dueTomorrow = await rental(tomorrow);
  const dueToday = await rental(today);
  const overdue = await rental(yesterday);
  const later = await rental(inThree);

  const due = await api(page, 'GET', '/rentals/agreements/returns-due');
  const mine = Object.fromEntries(due.rentals.filter(r => [dueTomorrow.id, dueToday.id, overdue.id, later.id].includes(r.id)).map(r => [r.id, r]));
  expect(mine[dueTomorrow.id].bucket).toBe('tomorrow');
  expect(mine[dueToday.id].bucket).toBe('today');
  expect(mine[overdue.id]).toMatchObject({ bucket: 'overdue', days_overdue: 1, customer_name: `Dana Due ${s}` });
  expect(mine[overdue.id].item_summary).toContain(`Due Back Drill ${s}`);
  expect(mine[later.id]).toBeUndefined();
  expect(due.rentals.every(r => r.deposit_amount === undefined && r.total === undefined)).toBe(true);

  // Only these three are new to this browser: one notice each, then quiet.
  await page.evaluate(ids => {
    const key = `rrSeen:${App.currentUser.id}`;
    localStorage.removeItem(key);
    App._rrFirst = false;
    return App.api('GET', '/rentals/agreements/returns-due').then(d => {
      const others = d.rentals.filter(r => !ids.includes(r.id)).map(r => `${r.id}:${r.bucket}:${r.due_date}`);
      localStorage.setItem(key, JSON.stringify(others));
    });
  }, [dueTomorrow.id, dueToday.id, overdue.id]);
  {
    await page.evaluate(() => App._pollRentalReturnsInbox());
    const stack = page.locator('#notify-stack');
    await expect(stack).toContainText(`${overdue.agreement_number} 1 day overdue`);
    await expect(stack).toContainText(`${dueToday.agreement_number} due back today`);
    await expect(stack).toContainText(`${dueTomorrow.agreement_number} due back tomorrow`);
    const before = await stack.locator('.notify-card').count();
    await page.evaluate(() => App._pollRentalReturnsInbox());
    await expect(stack.locator('.notify-card')).toHaveCount(before);
  }

  // The count (overdue + today) on the Rentals tile.
  await page.evaluate(() => App.showSection('sales-hub'));
  const pill = page.locator('.hub-tile[data-section="rentals"] .count-pill.rr-due');
  await expect(pill).toHaveText(String(due.overdue + due.today));
});

test('vendor bills due within 7 days or overdue raise a notice, less what is already requested', async ({ page }) => {
  const s = `${Date.now()}`;
  const day = n => page.evaluate(k => App._storeDay(new Date(Date.now() + k * 86400000)), n);
  const [lastWeek, today, inThree, inTwenty] = await Promise.all([-7, 0, 3, 20].map(day));
  const supplier = await api(page, 'POST', '/suppliers', { name: `Due Vendor ${s}`, email: `due${s}@vendor.test`, sync_ap: 1 });
  const bill = (inv, due, amount) => api(page, 'POST', '/payables/bills', { supplier_id: supplier.id, vendor_invoice_number: `${inv}-${s}`, bill_date: lastWeek, due_date: due, amount, tax_amount: 0 });
  const late = await bill('LATE', lastWeek, 1000);
  const soon = await bill('SOON', inThree, 600);
  const far = await bill('FAR', inTwenty, 400);
  const covered = await bill('COVERED', today, 300);
  const part = await bill('PART', today, 800);
  // A request covering all of one bill and part of another.
  await api(page, 'POST', '/payables/payment-requests', { supplier_id: supplier.id, request_type: 'invoice', required_date: today, submit: true,
    lines: [{ bill_id: covered.id, amount: 300 }, { bill_id: part.id, amount: 500 }] });

  const due = await api(page, 'GET', '/payables/payment-requests/bills-due');
  const mine = Object.fromEntries(due.bills.filter(b => b.supplier_name === `Due Vendor ${s}`).map(b => [b.id, b]));
  expect(mine[late.id]).toMatchObject({ bucket: 'overdue', days_left: -7, unrequested: 1000 });
  expect(mine[soon.id]).toMatchObject({ bucket: 'soon', days_left: 3, unrequested: 600 });
  expect(mine[part.id]).toMatchObject({ bucket: 'today', requested: 500, unrequested: 300 });
  expect(mine[covered.id]).toBeUndefined();
  expect(mine[far.id]).toBeUndefined();

  await page.evaluate(() => { localStorage.removeItem(`apBillsSeen:${App.currentUser.id}`); App._apBillsFirst = false; });
  await page.evaluate(ids => {
    // Leave only this test's bills new to this browser.
    return App.api('GET', '/payables/payment-requests/bills-due').then(d => localStorage.setItem(`apBillsSeen:${App.currentUser.id}`,
      JSON.stringify(d.bills.filter(b => !ids.includes(b.id)).map(b => `${b.id}:${b.bucket}:${b.due_date}`))));
  }, [late.id, soon.id, part.id]);
  await page.evaluate(() => App._pollPayablesInbox());
  const stack = page.locator('#notify-stack');
  await expect(stack).toContainText(`Bill ${late.bill_number} 7 days overdue`);
  await expect(stack).toContainText(`Bill ${part.bill_number} due today`);
  await expect(stack).toContainText(`Bill ${soon.bill_number} due in 3 days`);
  await expect(stack).toContainText('already requested');
});
