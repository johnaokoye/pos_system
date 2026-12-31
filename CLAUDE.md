# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm start               # production start (default port 3001)
npm run dev             # dev with auto-reload via nodemon
PORT=3002 npm start     # run on a custom port
```

### Tests

Playwright end-to-end tests live in `tests/`. `playwright.config.js` always starts its own server on port 3101 (`POS_TEST_PORT`) through `tests/support/start-server.js`, with a throwaway database rebuilt from the seed on every run (never `:3001` or `pos.db`).

```bash
npm test                               # run all tests
npx playwright test tests/auth.spec.js # run a single spec file
npx playwright test --headed           # run with browser visible
npm run check:frontend                 # public/js rules: unique App member names, script tags, file shape
```

There is no linter configured.

## Module notes (`.claude/rules/`)

Each module's rules and design notes, including the owner's rules, are in `.claude/rules/<name>.md`. A file loads by itself when one of the source files under its `paths:` is read with the Read tool. **Before planning or changing a module, read its file yourself if it isn't loaded** — shell reads (`cat`, `grep`), `database.js`, `server.js` and `routes/email.js` don't bring in the right one, and a change can touch more than one module.

Keep new notes there, not here: update the module's file (new spec files go in `tests.md`), and for a new module add a file with `paths:` and a line below. Only what every session needs belongs in this file.

- `tests.md` — Test files: list of every spec file, login helper, config notes
- `home-dashboard.md` — Home screen and Dashboard: Home scenes, weather, holiday theme; dashboard figures net of returns
- `uploads.md` — Attachment privacy, signatures and Cloudinary: protected upload folders, download-only attachments, saved approval signatures
- `work-orders.md` — Work orders: photos, parts source, follow-up calls, cashier hold, item movements, external work, technician performance, invoice layout
- `inventory.md` — Inventory and Warehouse: product images, services, units of measure, inventory access, labels, SKUs per kind, variations, bins, shipping
- `rentals.md` — Rentals: item cost and duplicate, handover photos, FleetHub, online availability, rental yard, deposits and refunds, stops, reminders
- `website.md` — Website and WooCommerce: Online Retail Store branch, WooCommerce sync
- `customers.md` — Customers and staff purchases: required name/phone/address, merge, inactive customers, staff accounts and limits
- `purchasing.md` — Purchasing: PR/PO attachments, currency, receipts, substitutes, close short, receiving without a PO, supplier-priced (fuel), freight forwarding and the supplier / forwarder login
- `doc-currency.md` — Quotes, sales and rentals in USD: locked rate, rounding shared by server and till, showing and typing foreign amounts, tenders
- `quotations.md` — Quotations and Special Projects: quoted prices, list search, custom lines, project rentals and their charges
- `pos-sales.md` — POS, sales, returns and tenders: Hold Recall, exchanges, returns, receipts, Q items, customer P.O. #, promotions, discount rules, Tax Exempt tender, Gift Me, home branch and warehouse sale rules
- `layaway.md` — Layaway: eligibility, deposits through a till, hold for cashier, reopening, receipts
- `drawers.md` — Cash drawers and petty cash: reconciliation, currencies, refunds from a till, petty cash to Books
- `lodgments.md` — Lodgments: money from counted drawers and elsewhere to the bank, verification, Lodgment Report
- `receivables.md` — Accounts receivable: customer payments, credit block, aging, statements, legacy invoices and credit notes
- `payables.md` — Accounts payable: bills, vendor payment requests, foreign currency, contra / barter
- `crm-sales-credit.md` — CRM, commissions and sales credit: leads, follow-up prompts, salesperson credit, targets, commissions
- `shop-use.md` — Shop Use: company-use stock requests, approval routing, issue, Books postings
- `transfers.md` — Branch transfers and collections: request/send/receive, drivers, reopening, sell now collect later
- `reports.md` — Reports: every report tile, its endpoint, permission and figures; sales budgets
- `consignment.md` — Consignment: agreements, orders, GRNs, stock lots, reconciliation, settlement, Books
- `permissions.md` — Permission keys: every module key, sub-key and standalone key
- `backups.md` — Database backups: schedule, off-site copy, restore

## Architecture

### Backend
- **`server.js`** — Express app. Mounts all routes under `/api/<resource>`, serves `public/` as static files, and falls back to `public/index.html` for all non-API routes (SPA routing). Starts listening on `PORT` and runs the background timers (backups, WooCommerce sync, rental overdue / missed-pickup / scheduled-pause checks) when loaded.
- **`database.js`** — Single source of truth for the schema. Uses `@libsql/client` which targets `file:pos.db` locally or a Turso remote DB when `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` are set. `ensureReady()` runs `_init()` once per process (promise-cached); all tables and schema migrations live there, including seed data and additive `ALTER TABLE` migrations for columns added post-launch.
- **`routes/`** — One file per resource (33 files). Each imports `{ db }` from `../database` and uses `db.execute({ sql, args })`. All route files apply `requireAuth`/`requirePermission` from `lib/permissions.js` (backed by the cookie session set up in `lib/sessionAuth.js` — see Auth below); access control is enforced server-side, not just in the frontend. Notable non-obvious routes: `categories.js` (product categories, used in inventory filter dropdowns), `denominations.js` (currency note/coin values for drawer reconciliation), `email.js` (SMTP send, credentials from `settings` table). Cross-route exports: `routes/commissions.js` exports `calcCommission` (called by `routes/transactions.js` after every completed sale); `routes/customers.js` exports `runCreditCheck` (called by `routes/accounts.js` after credit payments).

### Frontend
- **`public/index.html`** — the page shell of a vanilla JS SPA: static login/app markup plus plain `<link>`/`<script>` tags, no build step. Styles are in `public/css/app.css`. The app code is in `public/js/`, loaded in order: `core.js` declares `const App = {…}`, every other file adds to it with `Object.assign(App, {…})`, and `boot.js` (last) calls `App.init()`. A new file needs a `<script>` tag before `boot.js`. Rules, enforced by `npm run check:frontend`: member names must be unique across files (a repeat silently overrides the earlier one), and no `get`/`set` members outside `core.js` (`Object.assign` would freeze them to a value). Files: `core` (state, init, auth, profile, notifications, hubs, `showSection`, `api`, formatting), `store-time`, `security` (`_permissionTree`, `can`), `units` (unit pickers, order-only units, units manager), `signatures` (signature pad, approval dialog, saved signature editor), `documents` (Bill To box, P.O. #, signature lines, `_printServerDocument`, `showEmailModal`), `home`, `home-season`, `dashboards`, `pos`, `tenders`, `transactions`, `customers`, `customer-salespeople`, `inventory`, `variations`, `import-labels`, `rentals`, `work-orders`, `wo-performance`, `wo-movements`, `layaway`, `quotations`, `purchasing`, `suppliers`, `transfers`, `receivables`, `payables`, `reports`, `sales-by-department`, `sales-budgets`, `salesperson-performance`, `employees`, `settings`, `admin`, `sessions`, `shop-use`, `commissions`, `crm`, `warehouse`, `shipping`, `drawers`, `cycle-counts`, `promotions`, `collections`, `crm-followups`, `sp-rental-charges`, `doc-currency` (USD documents: `_inCurrencyOf`, `_docMoney`, rounders), `ship-to` (ship-to address for a Delivery line), `lodgments` (Accounts → Lodgments and its report), `forwarder` (freight forwarding form and the supplier / forwarder login's page), `photo-viewer` (`App._zoomThumbHtml(url, group, caption)` — a thumbnail link that opens the full-screen viewer `_zoomPhoto`, stepping through every link on the page with the same `group`: `rental-<agreement id>`, `wo-<wo id>`); each opens with a one-line summary. Find a member with `grep -n '^  _myMethod\|^  async _myMethod' public/js/*.js`. The entire application is one `App` object with `render<Section>()` methods (e.g. `renderPOS()`, `renderInventory()`, `renderCRM()`). `App.showSection(name)` is the router.
- **Times** — database timestamps are UTC (`CURRENT_TIMESTAMP` text with no zone, or ISO with `Z`); the frontend shows them on the store clock, `settings.store_timezone` (default America/Jamaica, no DST), whatever the device zone: `fmtDate`/`fmtDateTime`/`_storeTime`/`_storeDateTime` parse via `_toDate`/`_utcDate`; a bare `YYYY-MM-DD` is a calendar date shown as that day. Never `new Date(dbText).toLocale…()` directly (reads it as local time), and don't pass `date + 'T00:00:00'` to the formatters. A datetime-local input is saved with `_storeLocalToUtc()` (or `new Date(v).toISOString()`); `_storeDay()` gives the store-clock day. Report and list date filters are store days too: routes/reports.js wraps every timestamp day in `sd(col)` (`date(col, '<offset>')`) and defaults with `storeToday()`/`storeDay()`; the list filters (transactions, returns, customer payments, quotes, POs, PRs, direct receipts, A/R payments, shop use) bind `date(col, ?)` with `storeOffsetModifier()` — never `date(created_at)` (the UTC day: a sale after 7pm Jamaica time lands on the next day). Comparing a calendar date column with today (rental/layaway overdue, the half-hourly overdue CRM activity in server.js) uses `storeTodaySql()` from lib/storeTime.js, never `date('now')`; a date computed from today in SQL (WO `pickup_due_date`) adds the `storeOffsetModifier()` first. Server side (emails, PDFs, statements/aging, A/P and Shop Use "today") uses `lib/storeTime.js` — `fmtDate`/`fmtDateTime`/`storeDay`/`storeToday` (the email router awaits `refreshStoreTz()` first); never `String(created_at).slice(0, 10)` for a day (that's the UTC day).
- **Money on documents** — always with thousands separators: frontend `App.fmt` ($1,234.50) or `App._n2` (1,234.50, no sign — foreign-currency amounts, text only, never an input's value); server documents (email/print/PDF) use `fmt`/`num2` in `routes/email.js`. CSV downloads keep plain numbers.
- **`App.api(method, url, data)`** — central fetch wrapper (`/api` prefix, JSON in/out, throws on non-2xx).
- **`App.can(key)`** — permission helper; reads `App.currentUser.permissions` (JSON blob from `security_groups`). Bidirectional: `can('inventory')` returns true if the user has `inventory` OR any of its sub-permissions (`inventory_add`, `inventory_edit`, …); `can('inventory_add')` returns true if the user has `inventory_add` OR the parent `inventory`. Use sub-permission keys to gate fine-grained features without granting the full module.
- **Auth** — `POST /api/employees/login` returns the employee record and also issues a session: `lib/sessionAuth.js` creates a random token, stores its SHA-256 hash in a `sessions` table, and sets it as an `HttpOnly`/`SameSite=Lax` cookie via `setSessionCookie`, named by `cookieName(req)`: `pos_session_<port>` from the Host the browser used (cookies ignore ports, so two POS copies on one machine would otherwise share it), plain `pos_session` with no port, `SESSION_COOKIE_NAME` overrides. `App.api` sends `X-Pos-User` (the signed-in id); `sessionAuth` answers 401 `code: 'session_user_mismatch'` when the cookie belongs to someone else (not on login/logout), and the page returns to the login screen. `App.logout()` stops the polls and waits for `POST /employees/logout`. Sessions last 8 hours with a sliding expiry — refreshed on every authenticated request, both the `sessions.expires_at` row and the cookie's `Max-Age` (re-sent by `sessionAuth`) — and are enforced per-route with `requireAuth`/`requirePermission` from `lib/permissions.js`; the frontend additionally keeps the returned employee record as `App.currentUser` in memory. Passwords are hashed with bcrypt (`bcryptjs`); legacy plaintext passwords are compared once on login and lazily rehashed to bcrypt on success. Default admin credentials on first run: username `admin`, password `123456` (forced password change on first login).

### Adding schema columns
New columns must be appended to the `migrations` array in `database.js:_init()` as `ALTER TABLE … ADD COLUMN` statements. Each runs inside an empty `try/catch` so duplicate-column errors are silently swallowed on re-runs — this is intentional, not a bug.

### Stock tracking duality
`products.stock_qty` is the global stock level. `branch_inventory (product_id, branch_id)` tracks per-branch stock separately. When `GET /api/products` is called with `?branch_id=`, the query joins `branch_inventory` and returns branch-level `stock_qty`; without that param it returns the global value. Always update both tables when stock changes.

### Key data relationships

- `employees` → `security_groups` (permissions JSON blob), `branches` (default branch + `employee_branches` join table)
- `transactions` / `transaction_items` → `products`, `customers`, `employees`, `branches`; returns stored in `returns` / `return_items` (linked via `original_transaction_id`)
- `purchase_orders` / `purchase_order_items` → `suppliers`, `branches`; PO attachments in `po_attachments` table
- `branch_inventory` tracks per-branch stock separately from `products.stock_qty`

### Permissions

`security_groups.permissions` is a JSON blob of booleans: module keys grant full access, sub-keys gate actions within a module, and some keys are standalone (checked on their own, never inherited). The full list and which is which: `.claude/rules/permissions.md`.

### Environment variables
| Variable | Purpose | Default |
|---|---|---|
| `PORT` | HTTP listen port | `3001` |
| `TURSO_DATABASE_URL` | Remote Turso DB URL | local `file:pos.db` |
| `TURSO_AUTH_TOKEN` | Turso auth token | (none) |
| `FLEETHUB_URL` | FleetHub base URL; turns on the fleet checklist gate (lib/fleethub.js) | (off) |
| `FLEETHUB_API_KEY` | Bearer key for FleetHub's `/api/pos/*` (FleetHub Admin → POS connection) | (none) |

Email/SMTP is configured through the Settings UI and persisted in the `settings` table — not via env vars.

### Deployment
Not deployed to Vercel: the Vercel project and `vercel.json` were removed (2026-11-13), so pushes to GitHub deploy nowhere. The app runs as a long-lived Node server (`npm start`, or the Docker stack) on a local `pos.db`. The Vercel-only code paths (serverless export, `process.env.VERCEL` checks) were removed too; `TURSO_DATABASE_URL` stays, as the Docker stack uses it for its `file:` database.
