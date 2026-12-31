require('dotenv').config({ quiet: true });
const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const compression = require('compression');
const path = require('path');

const { ensureReady, db } = require('./database');
const { storeTodaySql } = require('./lib/storeTime');
const { router: woocommerceRouter, runSyncAll: wooSyncAll } = require('./routes/woocommerce');
const { apiKeyAuth } = require('./lib/apiKeyAuth');
const { sessionAuth } = require('./lib/sessionAuth');
const { hasSecurityGroup, homeOnlyWithoutGroup } = require('./lib/permissions');
const { PROTECTED_UPLOAD_DIRS } = require('./lib/protectedUploads');
const { activityLogger } = require('./lib/sessionActivity');
const { logActivity } = require('./routes/crm');
const rentalsRouter = require('./routes/rentals');

// Without these, any unhandled rejection (e.g. a bug in one request's async
// code) crashes the entire Node process per Node's default behavior since
// v15 — taking down every other in-flight request and, with no supervisor
// restarting `npm start`, leaving the app looking "frozen" until someone
// notices and manually restarts it. Log and keep serving instead.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
});

const app = express();
const PORT = process.env.PORT || 3001;

// Needed so req.secure reflects X-Forwarded-Proto from a TLS-terminating
// reverse proxy in front of the app — the session cookie's Secure flag
// depends on this being accurate (see lib/sessionAuth.js's setSessionCookie).
app.set('trust proxy', true);

app.use(cors());
// Gzips every response this app sends — API JSON, the SPA's
// ~2.4MB of public/js and public/css, and other static assets — before anything else so it
// covers the whole pipeline. Cheap CPU cost, large win on the wire for the
// SPA payload and any sizeable API response (e.g. product/transaction lists).
app.use(compression());
// Default 100kb limit is too small for bulk CSV imports (inventory/rental
// item lists, PO line items, etc.) serialized to JSON — bump it so those
// requests don't get rejected before reaching the route handler.
app.use(bodyParser.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Slow API requests go to the server log. The database driver is
// synchronous, so one slow request holds up every till until it finishes —
// this names the one behind a "the app froze" report.
app.use('/api', (req, res, next) => {
  const t0 = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - t0;
    if (ms >= 3000) console.warn(`[slow] ${ms}ms ${req.method} ${req.baseUrl}${req.path} → ${res.statusCode}${req.employee ? ` (employee ${req.employee.id})` : ''}`);
  });
  next();
});

// Initialize DB before handling any request
app.use(async (req, res, next) => {
  try { await ensureReady(); next(); } catch(e) { res.status(500).json({ error: 'Database initialization failed' }); }
});

// Document attachments are only ever served through their authenticated
// /api/.../download routes — never hand them out as public static files,
// even to someone holding the stored filename.
app.use(['/uploads/quote-attachments', '/uploads/wo-attachments', '/uploads/po-attachments', '/uploads/pr-attachments', '/uploads/rental-po-attachments', '/uploads/payment-request-attachments', '/uploads/shop-use-attachments', '/uploads/ap-payment-attachments', '/uploads/lodgment-attachments', '/uploads/payment-advices'], (req, res) => res.status(404).json({ error: 'Not found' }));
// Customer ID/address-proof scans and captured signatures are shown by the
// SPA straight from their /uploads path (<img src>), so they stay static
// files — but only for a signed-in session (the pos_session cookie is
// Path=/, so the app's own image requests carry it). A logged-out browser
// is sent to the login screen and brought back afterwards (see
// App._resumeDownloadAfterLogin). Emailed documents embed signatures inline
// instead of linking here (lib/protectedUploads.js). Product images and the
// branding logo stay public — WooCommerce and the login screen need them.
app.use(PROTECTED_UPLOAD_DIRS.map(d => `/uploads/${d}`), sessionAuth, (req, res, next) => {
  if (hasSecurityGroup(req.employee)) return next();
  if (req.employee) return res.status(403).json({ error: 'Your account has no security group yet. Ask a manager to assign one.' });
  if (req.method === 'GET' && req.accepts(['json', 'html']) === 'html') return res.redirect(`/?next=${encodeURIComponent(req.originalUrl)}`);
  res.status(401).json({ error: 'Authentication required' });
});
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// API key authentication — validates X-API-Key / Authorization: Bearer headers.
// Requests without a key pass through unchanged (frontend browser sessions).
app.use('/api', apiKeyAuth);

// Session cookie authentication for the browser frontend. If apiKeyAuth already
// authenticated this request (req.apiKey set), this no-ops. Otherwise, a valid
// session cookie attaches req.employee; an absent/invalid one just passes
// through with req.employee unset — enforcement happens per-route via
// requireAuth()/requirePermission() (lib/permissions.js), not here.
app.use('/api', sessionAuth);
// No security group = the Home page only.
app.use('/api', homeOnlyWithoutGroup);
// A document download link opened in a browser with no (or an expired)
// session — e.g. pasted into a new tab — goes to the login screen instead of
// a bare JSON 401; the SPA re-opens the download after sign-in (see
// App._resumeDownloadAfterLogin). The route itself still enforces auth.
const DOWNLOAD_PATH = /^(\/[\w-]+){1,2}\/\d+\/attachments\/\d+\/download$/;
const RENTAL_DOWNLOAD_PATH = /^\/rentals\/agreements\/\d+\/po-attachment\/download$/;
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' && !req.employee && !req.apiKey
      && (DOWNLOAD_PATH.test(req.path) || RENTAL_DOWNLOAD_PATH.test(req.path))
      && req.accepts(['json', 'html']) === 'html') {
    return res.redirect(`/?next=${encodeURIComponent(req.originalUrl)}`);
  }
  next();
});
// Records mutating requests by logged-in employees for Admin > Active
// Sessions (see lib/sessionActivity.js). Must come after sessionAuth.
app.use('/api', activityLogger);

app.use('/api/products',         require('./routes/products'));
app.use('/api/product-imports',  require('./routes/product-imports'));
app.use('/api/categories',       require('./routes/categories'));
app.use('/api/brands',           require('./routes/brands'));
app.use('/api/units',            require('./routes/units'));
app.use('/api/catalogues',       require('./routes/catalogues'));
app.use('/api/customers',        require('./routes/customers'));
app.use('/api/customer-salespeople', require('./routes/customer-salespeople'));
app.use('/api/customer-imports', require('./routes/customer-imports'));
app.use('/api/supplier-imports', require('./routes/supplier-imports'));
app.use('/api/payables/payment-requests', require('./routes/payment-requests'));
app.use('/api/payables/customer-refunds', require('./routes/customer-refunds'));
app.use('/api/payables/contras', require('./routes/contras'));
app.use('/api/gift-me', require('./routes/gift-me'));
app.use('/api/payables', require('./routes/payables'));
app.use('/api/transactions',     require('./routes/transactions'));
app.use('/api/employees',        require('./routes/employees'));
app.use('/api/reports',          require('./routes/reports'));
app.use('/api/sales-budgets',    require('./routes/sales-budgets'));
app.use('/api/settings',         require('./routes/settings'));
app.use('/api/backups',          require('./routes/backups'));
app.use('/api/branches',         require('./routes/branches'));
app.use('/api/suppliers',        require('./routes/suppliers'));
app.use('/api/purchase-orders',   require('./routes/purchase-orders'));
app.use('/api/forwarder',         require('./routes/forwarder'));
app.use('/api/direct-receipts',   require('./routes/direct-receipts'));
app.use('/api/consignment',       require('./routes/consignment'));
app.use('/api/purchase-requests', require('./routes/purchase-requests'));
app.use('/api/security-groups',  require('./routes/security-groups'));
app.use('/api/quotations',       require('./routes/quotations'));
app.use('/api/accounts',         require('./routes/accounts'));
app.use('/api/customer-payments', require('./routes/customer-payments'));
app.use('/api/transfers',        require('./routes/transfers'));
app.use('/api/crm',              require('./routes/crm'));
app.use('/api/commissions',      require('./routes/commissions'));
app.use('/api/email',           require('./routes/email'));
app.use('/api/warehouse',       require('./routes/warehouse'));
app.use('/api/lodgments',       require('./routes/lodgments'));
app.use('/api/drawers',         require('./routes/drawers'));
app.use('/api/promotions',      require('./routes/promotions'));
app.use('/api/discount-cards',  require('./routes/discount-cards'));
app.use('/api/cash-back-cards', require('./routes/cash-back-cards'));
app.use('/api/customer-categories', require('./routes/customer-categories'));
app.use('/api/denominations',   require('./routes/denominations'));
app.use('/api/woocommerce',    woocommerceRouter);
app.use('/api/api-keys',       require('./routes/api-keys'));
app.use('/api/rentals',        rentalsRouter);
app.use('/api/sp-rental-charges', require('./routes/sp-rental-charges'));
app.use('/api/layaway',        require('./routes/layaway'));
app.use('/api/work-orders',    require('./routes/work-orders'));
app.use('/api/sales-targets',  require('./routes/sales-targets'));
app.use('/api/sessions',       require('./routes/sessions'));
app.use('/api/assessment',     require('./routes/assessment'));
app.use('/api/shop-use',       require('./routes/shop-use'));

// Any error under /api (oversized body, malformed JSON, etc.) must come back
// as JSON — App.api()'s res.json() call otherwise chokes on Express's default
// HTML error page (starts with "<!DOCTYPE", which isn't valid JSON).
app.use('/api', (err, req, res, next) => {
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: err.message || 'Request failed' });
});

// An /api path no route matched is a 404, not the SPA — serving index.html
// there made a missing endpoint (e.g. a server running older code than the
// frontend it serves) look like a login page instead of an error.
app.all('/api/*', (req, res) => {
  res.status(404).json({ error: `API endpoint not found: ${req.method} ${req.path}` });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`\n  POS System running at http://localhost:${PORT}\n`);
});

// One-time: website CRM leads from before the website linked its signed-in
// customer and sent the request form get both, read from their notes.
setTimeout(async () => {
  try {
    await ensureReady();
    const r = await require('./lib/crmLeads').backfillWebsiteLeads();
    if (!r.skipped) console.log('[crm] website leads backfilled:', JSON.stringify(r));
  } catch (e) { console.error('[crm] website lead backfill:', e.message); }
}, 3000);

// Scheduled database backups (Settings → Backups, lib/backups.js) —
// checked every minute; a no-op unless the schedule is on and due.
setInterval(async () => {
  try {
    await ensureReady();
    await require('./lib/backups').tick();
  } catch (e) { console.error('[backup] scheduler:', e.message); }
}, 60000);

// WooCommerce auto-sync — check every 60 s, fire when interval has elapsed
setInterval(async () => {
  try {
    await ensureReady();
    const { rows: [iRow] } = await db.execute({ sql: "SELECT value FROM settings WHERE key='woo_sync_interval'", args: [] });
    const mins = parseInt(iRow?.value || '0');
    if (!mins) return;
    const { rows: [lRow] } = await db.execute({ sql: "SELECT value FROM settings WHERE key='woo_last_auto_sync'", args: [] });
    const last = lRow?.value ? new Date(lRow.value) : new Date(0);
    if ((Date.now() - last.getTime()) / 60000 >= mins) {
      wooSyncAll().catch(() => {});
    }
  } catch (e) {}
}, 60000);

// Rental reminder emails to customers (day before, due day, overdue) —
// off until Settings → Website → Email rental reminders; lib/rentalReminders.js.
setInterval(async () => {
  try {
    await ensureReady();
    const r = await require('./lib/rentalReminders').runRentalReminders(db);
    if (r.sent?.length || r.failed?.length) console.log(`[rental-reminders] sent ${r.sent.length}, failed ${r.failed.length}`);
  } catch (e) { console.error('[rental-reminders]', e.message); }
}, 30 * 60000);

// Rental deposit refunds Payables has to request by bank transfer, emailed to
// settings.payables_refund_email (blank = off); lib/refundDueEmails.js.
setInterval(async () => {
  try {
    await ensureReady();
    const r = await require('./lib/refundDueEmails').runRefundDueEmails(db);
    if (r.sent) console.log(`[refund-due] emailed ${r.sent} refund(s)`);
    if (r.error) console.error(`[refund-due] email failed: ${r.error}`);
  } catch (e) { console.error('[refund-due]', e.message); }
}, 5 * 60000);

// Rental overdue detection — "overdue" is only ever computed live at read
// time (see rental_agreements' display_status in routes/rentals.js), so
// this is the one place that turns "due_date has passed" into a one-time
// CRM activity per rental, guarded by overdue_notified_at so it only
// fires once per rental. Not time-critical, checked every 30 minutes.
setInterval(async () => {
  try {
    await ensureReady();
    const { rows: overdue } = await db.execute({
      sql: `SELECT * FROM rental_agreements WHERE status='active' AND due_date < ${storeTodaySql()} AND overdue_notified_at IS NULL`,
      args: [],
    });
    for (const agreement of overdue) {
      try {
        await db.execute({ sql: 'UPDATE rental_agreements SET overdue_notified_at = CURRENT_TIMESTAMP WHERE id = ?', args: [agreement.id] });
        // completed:false + a past due_date makes this surface in the CRM
        // Activities tab's existing Overdue bucket automatically, no new
        // frontend code needed (public/js/crm.js's renderCrmActivities).
        await logActivity({
          customerId: agreement.customer_id, employeeId: agreement.employee_id,
          type: 'rental', subject: `Rental ${agreement.agreement_number} is overdue (due ${agreement.due_date})`,
          dueDate: agreement.due_date, completed: false,
        });
      } catch(e) {}
    }
  } catch (e) {}
}, 30 * 60000);

// Missed-pickup auto-pause — pickup_required rentals are due down to the
// hour (due_date + checkout time-of-day, see lib/rentals.js's
// dueDateTime), not just the day, so this runs far more often than the
// day-granularity overdue check above. Checked every 5 minutes.
setInterval(async () => {
  try {
    await ensureReady();
    await rentalsRouter.checkMissedPickups();
  } catch (e) {}
}, 5 * 60000);

// FleetHub (lib/fleethub.js): a return never waits on FleetHub, so any unit
// whose return/cancel didn't reach it is sent again here.
setInterval(async () => {
  try {
    await ensureReady();
    await require('./lib/fleethub').syncPending(db);
  } catch (e) {}
}, 5 * 60000);

// Scheduled rental stops/resumptions (operator / negotiated stops) — the
// pause records use the booked times regardless of when this notices them;
// running every minute just keeps the Paused status on screen current.
setInterval(async () => {
  try {
    await ensureReady();
    await rentalsRouter.runScheduledPauses();
  } catch (e) {}
}, 60000);
