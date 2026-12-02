import { test, expect } from './fixtures.js';

// Gift Me: a third-party gift card taken at the POS (card # + amount, alone
// or as one leg of a split tender; never change; receipts show the last 4),
// recorded as owed by Gift Me, then gathered into a claim → submitted →
// settled when Gift Me pays (less their fee). Voided sales drop out.
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);
const attempt = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d).then(() => 'accepted', e => e.message), [method, url, data]);

test('Gift Me is taken alone or in a split, owed by Gift Me, claimed and settled', async ({ page }) => {
  const stamp = Date.now();
  const p = await api(page, 'POST', '/products', { sku: `GM-${stamp}`, name: `Gift Me Lamp ${stamp}`, price: 1000, cost: 400, tax_rate: 0 });
  await api(page, 'PATCH', `/products/${p.id}/stock`, { adjustment: 20, branch_id: 1, reason: 'test' });
  const sale = body => api(page, 'POST', '/transactions', { items: [{ product_id: p.id, quantity: 1 }], branch_id: 1, employee_id: 1, ...body });

  // Card number required and sane; no change.
  expect(await attempt(page, 'POST', '/transactions', { items: [{ product_id: p.id, quantity: 1 }], branch_id: 1, employee_id: 1, payment_method: 'gift_me' })).toContain('card number');
  expect(await attempt(page, 'POST', '/transactions', { items: [{ product_id: p.id, quantity: 1 }], branch_id: 1, employee_id: 1, payment_method: 'gift_me', gift_me: { card_number: '12' } })).toContain('6 to 32');
  expect(await attempt(page, 'POST', '/transactions', { items: [{ product_id: p.id, quantity: 1 }], branch_id: 1, employee_id: 1, payment_method: 'gift_me', amount_tendered: 1500, gift_me: { card_number: '5000111122223333' } })).toContain("doesn't give change");

  // The whole sale on Gift Me: the receipt keeps only the last 4.
  const whole = await sale({ payment_method: 'gift_me', gift_me: { card_number: '5000 1111 2222 3333', reference: 'RDM-1' } });
  expect(whole.payment_method).toBe('gift_me');
  expect(whole.approval_code).toBe('••••3333');
  expect(whole.change_amount).toBe(0);

  // Split: 400 from Gift Me, the rest cash.
  const split = await sale({ payment_method: 'split', tenders: [{ method: 'gift_me', amount: 400, card_number: '5000-4444-5555-6666' }, { method: 'cash', amount: 600 }] });
  const full = await api(page, 'GET', `/transactions/${split.id}`);
  expect(full.payments.find(x => x.payment_method === 'gift_me')).toMatchObject({ amount: 400, approval_code: '••••6666' });
  expect(await attempt(page, 'POST', '/transactions', { items: [{ product_id: p.id, quantity: 1 }], branch_id: 1, employee_id: 1, payment_method: 'split', tenders: [{ method: 'gift_me', amount: 400 }, { method: 'cash', amount: 600 }] })).toContain('card number');

  // A third one, voided: not owed.
  const voided = await sale({ payment_method: 'gift_me', gift_me: { card_number: '5000777788889999' } });
  const group = await api(page, 'POST', '/security-groups', { name: `GM ${stamp}`, permissions: { void_transactions: true } });
  const pin = `${stamp}`.slice(-6);
  await api(page, 'POST', '/employees', { first_name: 'Gm', last_name: `Mgr${stamp}`, username: `gm${stamp}`, pin, password: 'pw-123456', must_change_password: 0, security_group_id: group.id, active: 1 });

  let owed = await api(page, 'GET', '/gift-me/tenders');
  const mine = owed.tenders.filter(t => [whole.id, split.id, voided.id].includes(t.transaction_id));
  expect(mine).toHaveLength(3);
  expect(mine.find(t => t.transaction_id === whole.id)).toMatchObject({ card_number: '5000111122223333', reference: 'RDM-1', amount: 1000 });
  await api(page, 'PATCH', `/transactions/${voided.id}/void`, { pin, reason: 'test' });
  owed = await api(page, 'GET', '/gift-me/tenders');
  expect(owed.tenders.some(t => t.transaction_id === voided.id)).toBe(false);
  expect(owed.summary.unclaimed_amount).toBeGreaterThanOrEqual(1400);

  // A claim gathers them; one is taken off and goes back to unclaimed.
  let claim = await api(page, 'POST', '/gift-me/claims', {});
  expect(claim.claim_number).toMatch(/^GMC-/);
  expect(claim.tenders.some(t => t.transaction_id === voided.id)).toBe(false);
  const splitTender = claim.tenders.find(t => t.transaction_id === split.id);
  claim = await api(page, 'DELETE', `/gift-me/claims/${claim.id}/tenders/${splitTender.id}`);
  expect(claim.tenders.some(t => t.transaction_id === split.id)).toBe(false);
  expect((await api(page, 'GET', '/gift-me/tenders')).tenders.some(t => t.transaction_id === split.id)).toBe(true);
  expect(await attempt(page, 'POST', `/gift-me/claims/${claim.id}/settle`, { received_amount: 1 })).toContain('draft');

  claim = await api(page, 'POST', `/gift-me/claims/${claim.id}/submit`, { reference: 'GM-BATCH-7' });
  expect(claim.status).toBe('submitted');
  const owedOnClaim = claim.expected_amount;
  expect(claim.claimed_amount).toBe(owedOnClaim);
  // Paid less: a note is needed; more is refused.
  expect(await attempt(page, 'POST', `/gift-me/claims/${claim.id}/settle`, { received_amount: owedOnClaim + 1 })).toContain('more than');
  expect(await attempt(page, 'POST', `/gift-me/claims/${claim.id}/settle`, { received_amount: owedOnClaim - 50 })).toContain('add a note');
  claim = await api(page, 'POST', `/gift-me/claims/${claim.id}/settle`, { received_amount: owedOnClaim - 50, reference: 'BNS-123', note: 'Gift Me commission' });
  expect(claim).toMatchObject({ status: 'settled', received_amount: owedOnClaim - 50, fee_amount: 50, received_reference: 'BNS-123' });

  // A cancelled claim lets its tenders go back.
  const second = await api(page, 'POST', '/gift-me/claims', {});
  expect(second.tenders.some(t => t.transaction_id === split.id)).toBe(true);
  expect(await attempt(page, 'POST', `/gift-me/claims/${second.id}/cancel`, {})).toContain('reason');
  await api(page, 'POST', `/gift-me/claims/${second.id}/cancel`, { reason: 'Redo by branch' });
  expect((await api(page, 'GET', '/gift-me/tenders')).tenders.some(t => t.transaction_id === split.id)).toBe(true);

  // Accounts → Gift Me shows the claim.
  await page.evaluate(() => App.showSection('accounts-hub'));
  await page.locator('.hub-tile[data-section="gift-me"]').click();
  await expect(page.locator('#gm-summary')).toContainText('Not yet claimed');
  await page.evaluate(() => App.renderGiftMe('claims'));
  await expect(page.locator('#gm-body')).toContainText(claim.claim_number);
  await page.evaluate(id => App.viewGiftMeClaim(id), claim.id);
  await expect(page.locator('.modal')).toContainText('Gift Me commission');
});

test('POS: Gift Me for part of the total opens Split Tender with the Gift Me leg filled in', async ({ page }) => {
  const stamp = Date.now();
  const p = await api(page, 'POST', '/products', { sku: `GMP-${stamp}`, name: `Gift Me Fan ${stamp}`, price: 500, cost: 200, tax_rate: 0 });
  await api(page, 'PATCH', `/products/${p.id}/stock`, { adjustment: 5, branch_id: 1, reason: 'test' });
  await page.evaluate(() => App.showSection('pos'));
  await page.waitForFunction(() => document.getElementById('cart-customer-name'));
  await page.evaluate(([pid]) => App.api('GET', `/products/${pid}`).then(prod => { App.cart.push({ product_id: prod.id, name: prod.name, price: prod.price, quantity: 1, tax_rate: 0, units_per: 1 }); App.renderCart(); }), [p.id]);
  page.evaluate(() => App.processPayment('gift_me'));
  await page.fill('#gmm-card', '6000 1234 5678 4321');
  await page.fill('#gmm-amount', '200');
  await page.click('#gmm-confirm');
  const rows = page.locator('#stm-rows .stm-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).locator('.stm-method')).toHaveValue('gift_me');
  await expect(rows.nth(0).locator('.stm-ref')).toHaveValue('6000123456784321');
  await expect(rows.nth(1).locator('.stm-amount')).toHaveValue('300.00');
  await rows.nth(1).locator('.stm-method').selectOption('cash');
  await page.click('#stm-confirm');
  await expect(page.locator('body')).toContainText('Gift Me Card #');
  await expect(page.locator('body')).toContainText('••••4321');
  const { tenders } = await api(page, 'GET', '/gift-me/tenders?q=6000123456784321');
  expect(tenders).toHaveLength(1);
  expect(tenders[0].amount).toBe(200);
});

test('Gift Me Transactions report lists every Gift Me sale with its other tenders and claim status', async ({ page }) => {
  const stamp = Date.now();
  const p = await api(page, 'POST', '/products', { sku: `GMR-${stamp}`, name: `Gift Me Rake ${stamp}`, price: 800, cost: 300, tax_rate: 0 });
  await api(page, 'PATCH', `/products/${p.id}/stock`, { adjustment: 10, branch_id: 1, reason: 'test' });
  const card = `7${String(stamp).slice(-11)}`;
  const sale = body => api(page, 'POST', '/transactions', { items: [{ product_id: p.id, quantity: 1 }], branch_id: 1, employee_id: 1, ...body });
  const whole = await sale({ payment_method: 'gift_me', gift_me: { card_number: card, reference: 'RPT-1' } });
  const split = await sale({ payment_method: 'split', tenders: [{ method: 'gift_me', amount: 300, card_number: card }, { method: 'cash', amount: 500 }] });

  const d = await api(page, 'GET', `/reports/gift-me?q=${card}`);
  expect(d.totals).toMatchObject({ tenders: 2, sales: 2, amount: 1100, sale_total: 1600, whole: 1, split: 1, other_tenders: 500, voided: 0 });
  const s = d.tenders.find(t => t.transaction_id === split.id);
  expect(s).toMatchObject({ card_number: card, amount: 300, sale_total: 800, split: true, claim_state: 'unclaimed' });
  expect(s.other_tenders).toEqual([{ method: 'cash', amount: 500 }]);
  expect(d.tenders.find(t => t.transaction_id === whole.id).reference).toBe('RPT-1');
  expect(d.by_claim.find(c => c.status === 'unclaimed').amount).toBe(1100);

  // Reports → Accounts → Gift Me Transactions.
  await page.evaluate(() => App.showSection('reports-accounts'));
  await page.locator('.card', { hasText: 'Gift Me Transactions' }).getByRole('button', { name: 'View Report' }).click();
  await page.fill('#gmr-q', card);
  await page.getByRole('button', { name: 'Generate' }).click();
  await expect(page.locator('#rpt-modal-content')).toContainText(split.transaction_number);
  await expect(page.locator('#rpt-modal-content')).toContainText('Cash');
  await expect(page.locator('#rpt-modal-content')).toContainText('Not yet claimed');
});
