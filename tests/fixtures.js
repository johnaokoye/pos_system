import { test as base } from '@playwright/test';

export const dueNoticeRoutes = ['**/api/rentals/agreements/returns-due', '**/api/payables/payment-requests/bills-due', '**/api/crm/inbox'];
// Same, for the deposit refunds Payables still has to request (a plain list).
export const refundsDueRoute = '**/api/payables/customer-refunds/due';
const EMPTY_DUE = { overdue: 0, today: 0, tomorrow: 0, soon: 0, days: 7, total: 0, rentals: [], bills: [] };

// Extends base test with a `page` that is already logged in as admin, on Home.
export const test = base.extend({
  page: async ({ page }, use) => {
    // The due-back rentals and vendor-bills-due notices would pile up at
    // sign-in from earlier tests' data and cover buttons: answered empty
    // here. tests/due-notices.spec.js unroutes them (dueNoticeRoutes).
    for (const url of dueNoticeRoutes) await page.route(url, route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(EMPTY_DUE) }));
    await page.route(refundsDueRoute, route => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
    await page.goto('/');
    await page.fill('#login-user', 'admin');
    await page.fill('#login-pass', '123456');
    await page.click('button.login-btn');
    await page.locator('.nav-item.active[data-section="home"]').waitFor({ timeout: 20_000 });
    await page.waitForFunction(() => App.currentUser && document.querySelector('#content').innerHTML.length > 0);
    await use(page);
  },
});

export { expect } from '@playwright/test';
