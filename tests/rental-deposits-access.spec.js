import { test, expect } from './fixtures.js';

// Rental Deposits & Credit Notes is for people who handle deposit money (full
// Rentals, Check Out, Returns, Deposit Refunds, Credit Notes) — not Issue /
// Dispatch alone (owner's rule, 2026-12-02).
const api = (page, method, url, data) => page.evaluate(([m, u, d]) => App.api(m, u, d), [method, url, data]);

test('Issue / Dispatch alone has no Rental Deposits; a deposit key does', async ({ page, browser, baseURL }) => {
  const stamp = Date.now();
  const make = async (tag, permissions) => {
    const group = await api(page, 'POST', '/security-groups', { name: `RD ${tag} ${stamp}`, permissions });
    const username = `rd${tag}${stamp}`;
    await api(page, 'POST', '/employees', { first_name: 'Rd', last_name: `${tag}${stamp}`, username, pin: `${stamp}`.slice(-6), password: 'pw-123456', must_change_password: 0, security_group_id: group.id, active: 1 });
    const ctx = await browser.newContext({ baseURL });
    const p = await ctx.newPage();
    await p.goto('/');
    await p.fill('#login-user', username);
    await p.fill('#login-pass', 'pw-123456');
    await p.click('button.login-btn');
    await p.waitForFunction(() => App.currentUser);
    return { ctx, p };
  };

  // As the group editor saves it: Rentals ticked because a box under it is,
  // the other boxes stored unticked.
  const issuer = await make('iss', { rentals: true, rentals_issue: true, rentals_checkout: false, rentals_returns: false, rentals_deposit_refund: false, rentals_credit_note: false });
  expect(await issuer.p.evaluate(() => App.api('GET', '/rentals/deposits/summary').then(() => 'ok', e => e.message))).toContain('rental deposits');
  expect(await issuer.p.evaluate(() => App._hubTileAllowed('rental-deposits'))).toBe(false);
  expect(await issuer.p.evaluate(() => App._hubTileAllowed('rental-dispatch'))).toBe(true);
  await issuer.ctx.close();

  const refunder = await make('ref', { rentals_issue: true, rentals_deposit_refund: true });
  expect(await refunder.p.evaluate(() => App.api('GET', '/rentals/deposits/summary').then(() => 'ok', e => e.message))).toBe('ok');
  expect(await refunder.p.evaluate(() => App._hubTileAllowed('rental-deposits'))).toBe(true);
  await refunder.ctx.close();
});
