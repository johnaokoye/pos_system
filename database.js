const { createClient } = require('@libsql/client');

// A restore staged from Settings → Database Backups swaps the database file
// in now, before it's opened (lib/restore.js).
require('./lib/restore').applyPendingRestore();

const _rawDb = createClient({
  url: process.env.TURSO_DATABASE_URL || 'file:pos.db',
  authToken: process.env.TURSO_AUTH_TOKEN,
});

// A pooled HTTP connection to Turso can go stale while the server sits idle,
// and the first queries after the pause fail with "fetch failed" — which
// broke whole screens (and, in the session lookup, logged people out).
// Reads are retried; writes aren't, since a write that reached Turso before
// the connection dropped would be applied twice.
const READ_SQL = /^\s*(SELECT|WITH|PRAGMA)\b/i;
function isNetworkError(e) {
  const code = e && e.cause && (e.cause.code || (e.cause.cause && e.cause.cause.code));
  return /fetch failed|socket hang up|other side closed/i.test(String(e && e.message))
    || ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_CONNECT_TIMEOUT'].includes(code);
}
async function executeWithRetry(target, args) {
  const stmt = args[0];
  const sql = typeof stmt === 'string' ? stmt : stmt && stmt.sql;
  for (let attempt = 0; ; attempt++) {
    try {
      return await target.execute(...args);
    } catch (e) {
      if (attempt >= 2 || !READ_SQL.test(sql || '') || !isNetworkError(e)) throw e;
      const cause = e.cause && (e.cause.code || e.cause.message);
      console.warn(`[db] read failed (${e.message}${cause ? ' / ' + cause : ''}), retrying`);
      await new Promise(r => setTimeout(r, 150 * (attempt + 1)));
    }
  }
}

// Turso remote requires args:[] on every batch statement; local SQLite is lenient.
const db = new Proxy(_rawDb, {
  get(target, prop) {
    if (prop === 'execute') return (...args) => executeWithRetry(target, args);
    if (prop === 'batch') {
      return (stmts, mode) => target.batch(
        stmts.map(s => typeof s === 'string' ? { sql: s, args: [] } : { args: [], ...s }),
        mode
      );
    }
    return typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop];
  },
});

let initPromise = null;

async function ensureReady() {
  if (!initPromise) initPromise = _init().catch(e => { initPromise = null; throw e; });
  return initPromise;
}

// Local-file SQLite only (not Turso remote, which manages this server-side
// and doesn't support changing it per-connection). Without these, every
// write briefly locks the whole file against readers on this app's single
// shared connection, and any contention (e.g. a request landing mid-write,
// or the WooCommerce auto-sync in server.js touching the DB concurrently)
// throws SQLITE_BUSY immediately instead of waiting — this is what the
// rollback-after-commit hardening earlier had to work around defensively;
// this fixes the underlying contention instead. WAL also lets reads proceed
// concurrently with a write, rather than blocking behind it.
async function _tuneLocalSqlite() {
  if (process.env.TURSO_DATABASE_URL) return;
  try {
    await db.execute({ sql: 'PRAGMA journal_mode=WAL', args: [] });
    await db.execute({ sql: 'PRAGMA busy_timeout=5000', args: [] });
  } catch(e) {}
}

async function _init() {
  await _tuneLocalSqlite();
  // Create all tables
  await db.batch([
    { sql: `CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // products.brand (below) stays a free-text column rather than a brand_id
    // FK — promotions.js and pos_discount_excluded_brands already match
    // brands by name text, so this table is just the managed picklist behind
    // the Inventory "Brands" UI and the WooCommerce brand sync; renaming a
    // brand here cascades into products.brand (see routes/brands.js) so
    // those name-based lookups keep matching.
    { sql: `CREATE TABLE IF NOT EXISTS brands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      description TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // sku is unique per kind (retail / rental), not overall: see
    // lib/productKinds.js, which adds idx_products_sku_kind after migrations.
    { sql: `CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT NOT NULL,
      barcode TEXT UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      category_id INTEGER REFERENCES categories(id),
      price REAL NOT NULL DEFAULT 0,
      cost REAL NOT NULL DEFAULT 0,
      tax_rate REAL NOT NULL DEFAULT 8.5,
      stock_qty INTEGER NOT NULL DEFAULT 0,
      min_stock INTEGER NOT NULL DEFAULT 5,
      active INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_number TEXT UNIQUE,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      address TEXT,
      city TEXT,
      state TEXT,
      zip TEXT,
      loyalty_points INTEGER DEFAULT 0,
      total_spent REAL DEFAULT 0,
      notes TEXT,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS employees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_number TEXT UNIQUE,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      username TEXT UNIQUE NOT NULL,
      pin TEXT NOT NULL,
      password TEXT,
      must_change_password INTEGER DEFAULT 0,
      role TEXT NOT NULL DEFAULT 'cashier',
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transaction_number TEXT UNIQUE NOT NULL,
      customer_id INTEGER REFERENCES customers(id),
      employee_id INTEGER REFERENCES employees(id),
      subtotal REAL NOT NULL DEFAULT 0,
      tax_amount REAL NOT NULL DEFAULT 0,
      discount_amount REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      payment_method TEXT NOT NULL DEFAULT 'cash',
      amount_tendered REAL DEFAULT 0,
      change_amount REAL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'completed',
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS transaction_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transaction_id INTEGER NOT NULL REFERENCES transactions(id),
      product_id INTEGER REFERENCES products(id),
      product_name TEXT NOT NULL,
      sku TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_price REAL NOT NULL,
      discount_amount REAL DEFAULT 0,
      tax_amount REAL DEFAULT 0,
      total REAL NOT NULL
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS transaction_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transaction_id INTEGER NOT NULL REFERENCES transactions(id),
      payment_method TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      approval_code TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      description TEXT
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS branches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      branch_code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      address TEXT,
      city TEXT,
      state TEXT,
      zip TEXT,
      phone TEXT,
      email TEXT,
      manager TEXT,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supplier_number TEXT UNIQUE,
      name TEXT NOT NULL,
      contact_name TEXT,
      email TEXT,
      phone TEXT,
      address TEXT,
      city TEXT,
      state TEXT,
      zip TEXT,
      payment_terms TEXT DEFAULT 'Net 30',
      notes TEXT,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS purchase_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      po_number TEXT UNIQUE NOT NULL,
      supplier_id INTEGER REFERENCES suppliers(id),
      branch_id INTEGER REFERENCES branches(id),
      employee_id INTEGER REFERENCES employees(id),
      status TEXT NOT NULL DEFAULT 'draft',
      subtotal REAL DEFAULT 0,
      tax_amount REAL DEFAULT 0,
      total REAL DEFAULT 0,
      notes TEXT,
      expected_date DATE,
      received_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS purchase_order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
      product_id INTEGER REFERENCES products(id),
      product_name TEXT NOT NULL,
      sku TEXT,
      quantity_ordered INTEGER NOT NULL DEFAULT 1,
      quantity_received INTEGER DEFAULT 0,
      unit_cost REAL NOT NULL,
      total REAL NOT NULL
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS security_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      description TEXT,
      permissions TEXT NOT NULL DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS employee_branches (
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      branch_id INTEGER NOT NULL REFERENCES branches(id),
      is_default INTEGER DEFAULT 0,
      PRIMARY KEY (employee_id, branch_id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS quotations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      quote_number TEXT UNIQUE NOT NULL,
      customer_id INTEGER REFERENCES customers(id),
      employee_id INTEGER REFERENCES employees(id),
      branch_id INTEGER REFERENCES branches(id),
      status TEXT NOT NULL DEFAULT 'draft',
      subtotal REAL DEFAULT 0,
      tax_amount REAL DEFAULT 0,
      discount_amount REAL DEFAULT 0,
      total REAL DEFAULT 0,
      valid_until DATE,
      notes TEXT,
      converted_to_tx INTEGER REFERENCES transactions(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS quotation_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      quote_id INTEGER NOT NULL REFERENCES quotations(id),
      product_id INTEGER REFERENCES products(id),
      product_name TEXT NOT NULL,
      sku TEXT,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_price REAL NOT NULL,
      discount_amount REAL DEFAULT 0,
      tax_amount REAL DEFAULT 0,
      total REAL NOT NULL
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS work_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wo_number TEXT UNIQUE NOT NULL,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      employee_id INTEGER REFERENCES employees(id),
      branch_id INTEGER REFERENCES branches(id),
      status TEXT NOT NULL DEFAULT 'intake',
      description TEXT NOT NULL,
      item_label TEXT,
      assessment_fee REAL NOT NULL DEFAULT 0,
      assessment_transaction_id INTEGER REFERENCES transactions(id),
      estimate_labor REAL NOT NULL DEFAULT 0,
      estimate_consumables REAL NOT NULL DEFAULT 0,
      estimate_notes TEXT,
      deposit_amount REAL NOT NULL DEFAULT 0,
      deposit_transaction_id INTEGER REFERENCES transactions(id),
      pickup_due_date DATE,
      completed_at DATETIME,
      completed_by INTEGER REFERENCES employees(id),
      notification_method TEXT,
      notified_at DATETIME,
      notified_by INTEGER REFERENCES employees(id),
      picked_up_at DATETIME,
      cancelled_at DATETIME,
      cancellation_reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // What the customer handed in with the item (charger, case, remote…),
    // numbered A1, A2… per work order so each can be tagged and matched at pickup
    { sql: `CREATE TABLE IF NOT EXISTS work_order_accessories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id INTEGER NOT NULL REFERENCES work_orders(id),
      line_no INTEGER NOT NULL,
      name TEXT NOT NULL,
      serial_number TEXT,
      description TEXT NOT NULL,
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Intake photos of the item (accessory_id NULL) or of one accessory
    { sql: `CREATE TABLE IF NOT EXISTS work_order_photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id INTEGER NOT NULL REFERENCES work_orders(id),
      accessory_id INTEGER REFERENCES work_order_accessories(id),
      stored_name TEXT NOT NULL,
      original_name TEXT,
      mime_type TEXT,
      file_size INTEGER,
      uploaded_by INTEGER REFERENCES employees(id),
      uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Rental check-out / check-in photos (stage issue | pickup | return).
    // Taken before the step completes (used_at NULL = not yet part of a
    // completed step, still removable); the step stamps used_at.
    // Reminder emails to the customer (lib/rentalReminders.js): kind
    // due_soon | due_today | overdue, for that due_date; status sent | failed.
    { sql: `CREATE TABLE IF NOT EXISTS rental_reminder_emails (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_id INTEGER NOT NULL REFERENCES rental_agreements(id),
      kind TEXT NOT NULL,
      due_date TEXT NOT NULL,
      sent_to TEXT,
      status TEXT NOT NULL,
      error TEXT,
      sent_day TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Deposit refunds Payables was emailed about (lib/refundDueEmails.js):
    // after_request_id = the request that fell through before it, 0 = none.
    { sql: `CREATE TABLE IF NOT EXISTS refund_due_emails (
      agreement_id INTEGER NOT NULL REFERENCES rental_agreements(id),
      after_request_id INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      sent_to TEXT,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 1,
      last_attempt_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (agreement_id, after_request_id)
    )` },
    // FleetHub units (lib/fleethub.js): which physical unit went out on each
    // rental line. status out (checked out in FleetHub at a delivery's
    // security sign-off, not yet issued) → issued → returned, or cancelled
    // (never left). sync_pending = FleetHub not yet told of the return/cancel.
    { sql: `CREATE TABLE IF NOT EXISTS rental_fleet_units (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_id INTEGER NOT NULL REFERENCES rental_agreements(id),
      item_id INTEGER NOT NULL REFERENCES rental_agreement_items(id),
      unit_number TEXT NOT NULL,
      pos_ref TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'out',
      sync_pending INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      odometer INTEGER,
      meter_hours REAL,
      checked_out_by INTEGER REFERENCES employees(id),
      returned_by INTEGER REFERENCES employees(id),
      issued_at DATETIME,
      returned_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: 'CREATE INDEX IF NOT EXISTS idx_rental_fleet_units_agreement ON rental_fleet_units(agreement_id)' },
    // SKUs FleetHub has said it has units for (lib/fleethub.js rememberTracked):
    // while FleetHub can't be reached only these are blocked from going out.
    { sql: `CREATE TABLE IF NOT EXISTS fleethub_tracked_skus (
      sku TEXT PRIMARY KEY,
      unit_count INTEGER NOT NULL DEFAULT 0,
      seen_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS rental_agreement_photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_id INTEGER NOT NULL REFERENCES rental_agreements(id),
      stage TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      original_name TEXT,
      mime_type TEXT,
      file_size INTEGER,
      uploaded_by INTEGER REFERENCES employees(id),
      uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      used_at DATETIME
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS work_order_status_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id INTEGER NOT NULL REFERENCES work_orders(id),
      status TEXT NOT NULL,
      comment TEXT,
      employee_id INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS account_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_number TEXT UNIQUE NOT NULL,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      employee_id INTEGER REFERENCES employees(id),
      branch_id INTEGER REFERENCES branches(id),
      amount REAL NOT NULL,
      payment_method TEXT NOT NULL DEFAULT 'cash',
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS payment_allocations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_id INTEGER NOT NULL REFERENCES account_payments(id),
      transaction_id INTEGER NOT NULL REFERENCES transactions(id),
      amount REAL NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // A/R invoices carried over from the old system. The accounts team enters
    // them in RetailPOS Books (~/accounting), which pushes each one here
    // (POST /api/accounts/legacy-invoices) — external_id is Books' invoice id,
    // so a re-sent push is a no-op. Kept out of `transactions` so they never
    // count as sales, revenue, commissions or drawer takings; the A/R screens
    // (routes/accounts.js) list, age and take payments against them alongside
    // credit-sale invoices. status is 'open' or 'void' — paid/partial comes
    // from legacy_invoice_allocations.
    // Contact people at a business customer (customers.customer_kind =
    // 'business') — name and job title, plus how to reach them. Replaced as
    // a set on each save of the customer form (routes/customers.js).
    // Each number in a customer's phone field as a 10-digit key, for
    // duplicate checks (lib/phoneKeys.js). customers.phone_keys_src is the
    // phone the keys were last built from.
    { sql: `CREATE TABLE IF NOT EXISTS customer_phone_keys (
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      phone_key TEXT NOT NULL
    )` },
    { sql: 'CREATE INDEX IF NOT EXISTS idx_customer_phone_keys_key ON customer_phone_keys(phone_key)' },
    { sql: 'CREATE INDEX IF NOT EXISTS idx_customer_phone_keys_customer ON customer_phone_keys(customer_id)' },
    // Groups the Find Duplicates screen was told aren't duplicates (e.g.
    // family members sharing a phone). group_key is the sorted customer ids,
    // so a group that gains a new member shows up again.
    { sql: `CREATE TABLE IF NOT EXISTS customer_duplicate_dismissals (
      group_key TEXT PRIMARY KEY,
      dismissed_by INTEGER REFERENCES employees(id),
      dismissed_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS customer_contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      name TEXT NOT NULL,
      job_title TEXT,
      phone TEXT,
      email TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Every change to which invoices a customer payment is applied to —
    // allocating an open payment or reallocating between invoices
    // (lib/customerPayments.js setPaymentAllocations). The payment itself
    // never changes. before/after are JSON lists of {transaction_id |
    // legacy_invoice_id, amount}; changed_by is the POS employee or, for
    // RetailPOS Books, the Books user's name.
    { sql: `CREATE TABLE IF NOT EXISTS payment_allocation_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_id INTEGER NOT NULL REFERENCES account_payments(id),
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      before_json TEXT NOT NULL,
      after_json TEXT NOT NULL,
      changed_by TEXT,
      source TEXT NOT NULL DEFAULT 'pos',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS ar_legacy_invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      invoice_number TEXT NOT NULL,
      invoice_date DATE NOT NULL,
      due_date DATE,
      amount REAL NOT NULL,
      memo TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      external_id TEXT UNIQUE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      voided_at DATETIME
    )` },
    // payment_allocations for legacy invoices (that table's transaction_id is
    // NOT NULL and references transactions, so these get their own).
    { sql: `CREATE TABLE IF NOT EXISTS legacy_invoice_allocations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_id INTEGER NOT NULL REFERENCES account_payments(id),
      legacy_invoice_id INTEGER NOT NULL REFERENCES ar_legacy_invoices(id),
      amount REAL NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS branch_inventory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id),
      branch_id INTEGER NOT NULL REFERENCES branches(id),
      stock_qty INTEGER NOT NULL DEFAULT 0,
      min_stock INTEGER NOT NULL DEFAULT 5,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(product_id, branch_id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS stock_movements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id),
      branch_id INTEGER REFERENCES branches(id),
      quantity_change INTEGER NOT NULL,
      type TEXT NOT NULL DEFAULT 'adjustment',
      reference TEXT,
      reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS branch_transfers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transfer_number TEXT UNIQUE NOT NULL,
      from_branch_id INTEGER REFERENCES branches(id),
      to_branch_id INTEGER REFERENCES branches(id),
      employee_id INTEGER REFERENCES employees(id),
      status TEXT NOT NULL DEFAULT 'pending',
      notes TEXT,
      received_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS branch_transfer_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transfer_id INTEGER NOT NULL REFERENCES branch_transfers(id),
      product_id INTEGER REFERENCES products(id),
      product_name TEXT NOT NULL,
      sku TEXT,
      quantity_requested INTEGER NOT NULL DEFAULT 1,
      quantity_received INTEGER DEFAULT 0
    )` },
    // One row per delivery received on a transfer (receiving can be split
    // over several drop-offs): who brought it — an employee (delivered_by_id)
    // or, for an outside courier, a typed name (delivered_by_name) — who
    // received it (the signed-in employee), and the quantities in it.
    { sql: `CREATE TABLE IF NOT EXISTS branch_transfer_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transfer_id INTEGER NOT NULL REFERENCES branch_transfers(id),
      received_by INTEGER REFERENCES employees(id),
      received_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      delivered_by_id INTEGER REFERENCES employees(id),
      delivered_by_name TEXT,
      notes TEXT
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS branch_transfer_receipt_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id INTEGER NOT NULL REFERENCES branch_transfer_receipts(id) ON DELETE CASCADE,
      transfer_item_id INTEGER NOT NULL REFERENCES branch_transfer_items(id),
      quantity INTEGER NOT NULL
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS quotation_item_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      quotation_item_id INTEGER NOT NULL REFERENCES quotation_items(id) ON DELETE CASCADE,
      branch_id INTEGER REFERENCES branches(id),
      quantity INTEGER NOT NULL,
      transfer_id INTEGER REFERENCES branch_transfers(id),
      purchase_request_item_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS work_order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id INTEGER NOT NULL REFERENCES work_orders(id),
      product_id INTEGER REFERENCES products(id),
      product_name TEXT NOT NULL,
      sku TEXT,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_cost REAL DEFAULT 0,
      unit_price REAL DEFAULT 0,
      total REAL DEFAULT 0,
      purchase_request_id INTEGER REFERENCES purchase_requests(id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS work_order_item_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_item_id INTEGER NOT NULL REFERENCES work_order_items(id) ON DELETE CASCADE,
      branch_id INTEGER REFERENCES branches(id),
      quantity INTEGER NOT NULL,
      transfer_id INTEGER REFERENCES branch_transfers(id),
      purchase_request_item_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS work_order_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id INTEGER NOT NULL REFERENCES work_orders(id),
      description TEXT NOT NULL,
      allotted_minutes INTEGER NOT NULL DEFAULT 0,
      technician_id INTEGER REFERENCES employees(id),
      status TEXT NOT NULL DEFAULT 'pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS work_order_task_time_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES work_order_tasks(id),
      technician_id INTEGER REFERENCES employees(id),
      started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ended_at DATETIME
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS technician_skills (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      active INTEGER DEFAULT 1
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS employee_skills (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      skill_id INTEGER NOT NULL REFERENCES technician_skills(id),
      UNIQUE(employee_id, skill_id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS work_order_task_skills (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES work_order_tasks(id),
      skill_id INTEGER NOT NULL REFERENCES technician_skills(id),
      UNIQUE(task_id, skill_id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS technician_schedule (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      work_order_task_id INTEGER REFERENCES work_order_tasks(id),
      scheduled_date DATE NOT NULL,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS crm_leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_number TEXT UNIQUE NOT NULL,
      company TEXT,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      source TEXT DEFAULT 'other',
      status TEXT NOT NULL DEFAULT 'new',
      estimated_value REAL DEFAULT 0,
      assigned_to INTEGER REFERENCES employees(id),
      customer_id INTEGER REFERENCES customers(id),
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS crm_opportunities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      opp_number TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      lead_id INTEGER REFERENCES crm_leads(id),
      customer_id INTEGER REFERENCES customers(id),
      employee_id INTEGER REFERENCES employees(id),
      stage TEXT NOT NULL DEFAULT 'qualification',
      probability INTEGER DEFAULT 50,
      value REAL DEFAULT 0,
      expected_close DATE,
      quote_id INTEGER REFERENCES quotations(id),
      notes TEXT,
      won INTEGER DEFAULT 0,
      won_at DATETIME,
      lost_reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS crm_activities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER REFERENCES crm_leads(id),
      opportunity_id INTEGER REFERENCES crm_opportunities(id),
      customer_id INTEGER REFERENCES customers(id),
      employee_id INTEGER REFERENCES employees(id),
      type TEXT NOT NULL DEFAULT 'task',
      subject TEXT NOT NULL,
      description TEXT,
      due_date DATETIME,
      completed INTEGER DEFAULT 0,
      completed_at DATETIME,
      outcome TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS commission_plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'percentage',
      rate REAL DEFAULT 0,
      tiers TEXT,
      apply_to TEXT DEFAULT 'all',
      min_sale_amount REAL DEFAULT 0,
      active INTEGER DEFAULT 1,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS employee_commission_plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      plan_id INTEGER NOT NULL REFERENCES commission_plans(id),
      effective_from DATE NOT NULL,
      effective_to DATE
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS commission_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      plan_id INTEGER REFERENCES commission_plans(id),
      source_type TEXT NOT NULL DEFAULT 'transaction',
      source_id INTEGER NOT NULL DEFAULT 0,
      source_ref TEXT,
      sale_amount REAL NOT NULL DEFAULT 0,
      commission_rate REAL NOT NULL DEFAULT 0,
      commission_amount REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      period TEXT NOT NULL,
      notes TEXT,
      approved_at DATETIME,
      paid_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS warehouse_zones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      branch_id INTEGER REFERENCES branches(id),
      code TEXT,
      name TEXT NOT NULL,
      description TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS storage_bins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_id INTEGER REFERENCES warehouse_zones(id),
      branch_id INTEGER REFERENCES branches(id),
      bin_code TEXT UNIQUE NOT NULL,
      description TEXT,
      capacity INTEGER,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS product_bin_assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id),
      bin_id INTEGER NOT NULL REFERENCES storage_bins(id),
      branch_id INTEGER REFERENCES branches(id),
      quantity INTEGER NOT NULL DEFAULT 0,
      is_primary INTEGER DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(product_id, bin_id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS shipments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shipment_number TEXT UNIQUE NOT NULL,
      from_branch_id INTEGER REFERENCES branches(id),
      customer_id INTEGER REFERENCES customers(id),
      carrier TEXT,
      tracking_number TEXT,
      ship_date DATE,
      estimated_delivery DATE,
      status TEXT NOT NULL DEFAULT 'draft',
      notes TEXT,
      shipped_at DATETIME,
      delivered_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS shipment_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shipment_id INTEGER NOT NULL REFERENCES shipments(id),
      product_id INTEGER REFERENCES products(id),
      product_name TEXT NOT NULL,
      sku TEXT,
      quantity INTEGER NOT NULL DEFAULT 1,
      bin_id INTEGER REFERENCES storage_bins(id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS rental_agreements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_number TEXT UNIQUE NOT NULL,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      employee_id INTEGER REFERENCES employees(id),
      branch_id INTEGER REFERENCES branches(id),
      status TEXT NOT NULL DEFAULT 'active',
      checkout_date DATE NOT NULL DEFAULT (date('now')),
      checkout_datetime DATETIME DEFAULT CURRENT_TIMESTAMP,
      due_date DATE NOT NULL,
      returned_at DATETIME,
      checkout_transaction_id INTEGER REFERENCES transactions(id),
      settlement_transaction_id INTEGER REFERENCES transactions(id),
      deposit_total REAL NOT NULL DEFAULT 0,
      deposit_refunded REAL NOT NULL DEFAULT 0,
      late_fee_total REAL NOT NULL DEFAULT 0,
      damage_fee_total REAL NOT NULL DEFAULT 0,
      duration_adjustment_total REAL NOT NULL DEFAULT 0,
      tax_adjustment_total REAL NOT NULL DEFAULT 0,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS rental_agreement_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_id INTEGER NOT NULL REFERENCES rental_agreements(id),
      parent_item_id INTEGER REFERENCES rental_agreement_items(id),
      product_id INTEGER REFERENCES products(id),
      product_name TEXT NOT NULL,
      sku TEXT,
      quantity INTEGER NOT NULL DEFAULT 1,
      rate_type TEXT NOT NULL DEFAULT 'daily',
      rate_amount REAL NOT NULL DEFAULT 0,
      rental_classification TEXT DEFAULT 'tool',
      daily_rate REAL DEFAULT 0,
      weekly_rate REAL DEFAULT 0,
      monthly_rate REAL DEFAULT 0,
      hourly_rate REAL DEFAULT 0,
      tax_rate REAL DEFAULT 0,
      is_mandatory INTEGER NOT NULL DEFAULT 0,
      rental_fee REAL NOT NULL DEFAULT 0,
      final_rental_fee REAL NOT NULL DEFAULT 0,
      deposit_amount REAL NOT NULL DEFAULT 0,
      replacement_value REAL DEFAULT 0,
      late_fee_rate REAL DEFAULT 0,
      quantity_returned INTEGER NOT NULL DEFAULT 0,
      condition_out TEXT,
      condition_in TEXT,
      damage_notes TEXT,
      damage_fee REAL DEFAULT 0,
      returned_at DATETIME
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS rental_agreement_pauses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_id INTEGER NOT NULL REFERENCES rental_agreements(id),
      reason TEXT NOT NULL,
      notes TEXT,
      started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ended_at DATETIME,
      due_date_before DATE,
      due_date_after DATE,
      paused_by INTEGER REFERENCES employees(id),
      authorized_by INTEGER REFERENCES employees(id),
      resumed_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // A pause booked ahead of time (operator stop, negotiated stop) — turned
    // into a real rental_agreement_pauses row when starts_at arrives, and
    // that pause is resumed at ends_at (routes/rentals.js runScheduledPauses).
    // status: scheduled -> started, or cancelled.
    { sql: `CREATE TABLE IF NOT EXISTS rental_scheduled_pauses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_id INTEGER NOT NULL REFERENCES rental_agreements(id),
      reason TEXT NOT NULL,
      notes TEXT,
      starts_at DATETIME NOT NULL,
      ends_at DATETIME,
      status TEXT NOT NULL DEFAULT 'scheduled',
      pause_id INTEGER REFERENCES rental_agreement_pauses(id),
      cancel_reason TEXT,
      created_by INTEGER REFERENCES employees(id),
      authorized_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // A repeating stop (daily or weekly window, store-local times) — its
    // occurrences are booked as rental_scheduled_pauses rows (series_id) a
    // couple of weeks ahead on a rolling basis (routes/rentals.js
    // materializePauseSeries). status: active -> cancelled / ended.
    { sql: `CREATE TABLE IF NOT EXISTS rental_pause_series (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_id INTEGER NOT NULL REFERENCES rental_agreements(id),
      reason TEXT NOT NULL,
      notes TEXT,
      frequency TEXT NOT NULL,
      start_day INTEGER,
      start_time TEXT NOT NULL,
      end_day INTEGER,
      end_time TEXT NOT NULL,
      from_date TEXT NOT NULL,
      until_date TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_by INTEGER REFERENCES employees(id),
      authorized_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Swapping a faulty rental unit for another while the agreement is
    // paused for replacement (POST /rentals/agreements/:id/replace-item). One
    // row per swap — the audit trail. item_id is the line now holding the
    // replacement; original_item_id is the line it was split from when only
    // some of a line's units were swapped (equal to item_id otherwise). The
    // billing side of a swap lives on the line itself (rate_segments).
    { sql: `CREATE TABLE IF NOT EXISTS rental_item_replacements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_id INTEGER NOT NULL REFERENCES rental_agreements(id),
      pause_id INTEGER REFERENCES rental_agreement_pauses(id),
      item_id INTEGER NOT NULL REFERENCES rental_agreement_items(id),
      original_item_id INTEGER NOT NULL REFERENCES rental_agreement_items(id),
      quantity INTEGER NOT NULL,
      old_product_id INTEGER REFERENCES products(id),
      old_product_name TEXT,
      old_sku TEXT,
      new_product_id INTEGER REFERENCES products(id),
      new_product_name TEXT,
      new_sku TEXT,
      billable_ms_before INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      replaced_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Rental units held out of service (e.g. the faulty unit swapped out by
    // a replacement) — counted as unavailable at branch_id until someone
    // returns them to service. See lib/rentalAvailability.js.
    { sql: `CREATE TABLE IF NOT EXISTS rental_out_of_service (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id),
      branch_id INTEGER REFERENCES branches(id),
      quantity INTEGER NOT NULL DEFAULT 1,
      reason TEXT,
      agreement_id INTEGER REFERENCES rental_agreements(id),
      replacement_id INTEGER REFERENCES rental_item_replacements(id),
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      returned_to_service_at DATETIME,
      returned_to_service_by INTEGER REFERENCES employees(id)
    )` },
    // History of pickup changes made after a rental was created (added,
    // address/fee changed, cancelled) — shown on the agreement.
    { sql: `CREATE TABLE IF NOT EXISTS rental_pickup_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_id INTEGER NOT NULL REFERENCES rental_agreements(id),
      action TEXT NOT NULL,
      old_required INTEGER, new_required INTEGER,
      old_cost REAL, new_cost REAL,
      old_address TEXT, new_address TEXT,
      fee_adjustment REAL,
      reason TEXT,
      employee_id INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Rental items taken in for maintenance/repair/servicing while their
    // rental is paused (POST /rentals/agreements/:id/pause) — one row per
    // agreement line, with a running log of the issues found and work done.
    // 'open' while it's in the shop; 'completed' when the work is signed off
    // or the rental is resumed.
    { sql: `CREATE TABLE IF NOT EXISTS rental_maintenance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_id INTEGER NOT NULL REFERENCES rental_agreements(id),
      agreement_item_id INTEGER REFERENCES rental_agreement_items(id),
      pause_id INTEGER REFERENCES rental_agreement_pauses(id),
      product_id INTEGER REFERENCES products(id),
      branch_id INTEGER REFERENCES branches(id),
      quantity INTEGER NOT NULL DEFAULT 1,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      opened_by INTEGER REFERENCES employees(id),
      opened_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      completed_by INTEGER REFERENCES employees(id),
      completed_at DATETIME
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS rental_maintenance_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      maintenance_id INTEGER NOT NULL REFERENCES rental_maintenance(id),
      entry_type TEXT NOT NULL DEFAULT 'note',
      notes TEXT NOT NULL,
      cost REAL,
      employee_id INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS product_accessories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id),
      accessory_product_id INTEGER NOT NULL REFERENCES products(id),
      is_mandatory INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(product_id, accessory_product_id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS layaway_plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_number TEXT UNIQUE NOT NULL,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      employee_id INTEGER REFERENCES employees(id),
      branch_id INTEGER REFERENCES branches(id),
      status TEXT NOT NULL DEFAULT 'active',
      subtotal REAL NOT NULL DEFAULT 0,
      tax_amount REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      deposit_required REAL NOT NULL DEFAULT 0,
      deposit_percent REAL NOT NULL DEFAULT 0,
      amount_paid REAL NOT NULL DEFAULT 0,
      payment_frequency TEXT NOT NULL DEFAULT 'monthly',
      next_due_date DATE,
      deposit_transaction_id INTEGER REFERENCES transactions(id),
      completion_transaction_id INTEGER REFERENCES transactions(id),
      cancellation_reason TEXT,
      cancelled_by INTEGER REFERENCES employees(id),
      cancelled_at DATETIME,
      forfeited_amount REAL NOT NULL DEFAULT 0,
      refunded_amount REAL NOT NULL DEFAULT 0,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      completed_at DATETIME
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS layaway_plan_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id INTEGER NOT NULL REFERENCES layaway_plans(id),
      product_id INTEGER REFERENCES products(id),
      product_name TEXT NOT NULL,
      sku TEXT,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_price REAL NOT NULL DEFAULT 0,
      tax_rate REAL NOT NULL DEFAULT 0,
      line_total REAL NOT NULL DEFAULT 0
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS layaway_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id INTEGER NOT NULL REFERENCES layaway_plans(id),
      payment_number TEXT UNIQUE NOT NULL,
      employee_id INTEGER REFERENCES employees(id),
      branch_id INTEGER REFERENCES branches(id),
      amount REAL NOT NULL,
      payment_method TEXT NOT NULL DEFAULT 'cash',
      transaction_id INTEGER REFERENCES transactions(id),
      is_deposit INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS cycle_count_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_number TEXT UNIQUE NOT NULL,
      branch_id INTEGER REFERENCES branches(id),
      employee_id INTEGER REFERENCES employees(id),
      scope_type TEXT NOT NULL DEFAULT 'all',
      scope_id INTEGER,
      status TEXT NOT NULL DEFAULT 'open',
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      committed_at DATETIME
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS cycle_count_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES cycle_count_sessions(id),
      product_id INTEGER REFERENCES products(id),
      product_name TEXT NOT NULL,
      sku TEXT,
      bin_id INTEGER REFERENCES storage_bins(id),
      bin_code TEXT,
      expected_qty INTEGER NOT NULL DEFAULT 0,
      counted_qty INTEGER,
      variance INTEGER DEFAULT 0
    )` },
    // Each scanner/device file imported into a count session. An item's
    // counted_qty is replayed from its active (not undone) upload lines in id
    // order: 'replace' sets the count, 'add' adds to it — so several scanners
    // counting the same SKU in different spots sum, and undoing one upload is
    // just marking it undone and replaying the items it touched.
    { sql: `CREATE TABLE IF NOT EXISTS cycle_count_uploads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES cycle_count_sessions(id),
      device_label TEXT,
      file_name TEXT,
      mode TEXT NOT NULL DEFAULT 'add',
      content_hash TEXT,
      line_count INTEGER NOT NULL DEFAULT 0,
      total_qty INTEGER NOT NULL DEFAULT 0,
      employee_id INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      undone_at DATETIME,
      undone_by INTEGER REFERENCES employees(id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS cycle_count_upload_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      upload_id INTEGER NOT NULL REFERENCES cycle_count_uploads(id),
      item_id INTEGER NOT NULL REFERENCES cycle_count_items(id),
      qty INTEGER NOT NULL
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS cash_drawers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      branch_id INTEGER REFERENCES branches(id),
      name TEXT NOT NULL,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS drawer_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      drawer_id INTEGER REFERENCES cash_drawers(id),
      branch_id INTEGER REFERENCES branches(id),
      employee_id INTEGER REFERENCES employees(id),
      opening_float REAL DEFAULT 0,
      status TEXT DEFAULT 'open',
      opened_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      closed_at DATETIME
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS drawer_reconciliations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER REFERENCES drawer_sessions(id) UNIQUE,
      cash_counted REAL DEFAULT 0,
      card_counted REAL DEFAULT 0,
      check_counted REAL DEFAULT 0,
      gift_card_counted REAL DEFAULT 0,
      credit_counted REAL DEFAULT 0,
      notes TEXT,
      reconciled_by INTEGER REFERENCES employees(id),
      reconciled_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS drawer_employee_access (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      drawer_id INTEGER NOT NULL REFERENCES cash_drawers(id) ON DELETE CASCADE,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      can_use INTEGER DEFAULT 1,
      can_reconcile INTEGER DEFAULT 0,
      UNIQUE(drawer_id, employee_id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS promotions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      type TEXT NOT NULL DEFAULT 'percentage',
      value REAL NOT NULL DEFAULT 0,
      min_purchase REAL DEFAULT 0,
      applies_to TEXT NOT NULL DEFAULT 'all',
      start_date DATE,
      end_date DATE,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS promotion_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      promotion_id INTEGER NOT NULL REFERENCES promotions(id) ON DELETE CASCADE,
      item_type TEXT NOT NULL,
      item_id INTEGER NOT NULL,
      UNIQUE(promotion_id, item_type, item_id)
    )` },
    // One row per brand assigned to a promotion. excluded=0 rows are the
    // inclusion set used when promotions.applies_to='brands' (like
    // promotion_items scopes to specific products/categories); excluded=1
    // rows carve a brand OUT of an otherwise-qualifying promotion regardless
    // of applies_to (e.g. "10% off everything except Brand X"). A brand can't
    // be both at once for the same promotion — see the UNIQUE constraint.
    { sql: `CREATE TABLE IF NOT EXISTS promotion_brands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      promotion_id INTEGER NOT NULL REFERENCES promotions(id) ON DELETE CASCADE,
      brand TEXT NOT NULL COLLATE NOCASE,
      excluded INTEGER DEFAULT 0,
      UNIQUE(promotion_id, brand)
    )` },
    // Saved product catalogues (Inventory > Catalogues): a named selection of
    // products by category and/or brand, rendered to PDF on demand by
    // routes/catalogues.js with current prices. category_ids/brands/
    // excluded_product_ids are JSON arrays.
    { sql: `CREATE TABLE IF NOT EXISTS product_catalogues (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      category_ids TEXT,
      brands TEXT,
      excluded_product_ids TEXT,
      show_prices INTEGER NOT NULL DEFAULT 1,
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // The products (and how many of each) that make up one set of a
    // type='bundle' promotion — e.g. 1 drill + 2 batteries. See
    // lib/promotions.js's computeBundleDiscount.
    { sql: `CREATE TABLE IF NOT EXISTS promotion_bundle_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      promotion_id INTEGER NOT NULL REFERENCES promotions(id) ON DELETE CASCADE,
      product_id INTEGER NOT NULL REFERENCES products(id),
      quantity INTEGER NOT NULL DEFAULT 1,
      UNIQUE(promotion_id, product_id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS promotion_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      promotion_id INTEGER NOT NULL REFERENCES promotions(id) ON DELETE CASCADE,
      code TEXT UNIQUE NOT NULL COLLATE NOCASE,
      usage_limit INTEGER DEFAULT NULL,
      times_used INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Brands a manual POS line-item discount can never be applied to (e.g.
    // MAP-protected or vendor-restricted brands) — independent of any
    // specific promotion's own brand rules (promotion_brands above), and
    // checked regardless of whether a promotion is even involved. Managed
    // from Settings; see POST /transactions' server-side re-check and
    // GET /promotions/discount-eligibility/:productId for the client-side one.
    { sql: `CREATE TABLE IF NOT EXISTS pos_discount_excluded_brands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      brand TEXT UNIQUE NOT NULL COLLATE NOCASE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS discount_card_types (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      discount_percent REAL NOT NULL DEFAULT 0,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // A Settings-managed classification for customers (Individual, Company,
    // Contractor, ...) — same shape as discount_card_types (name + a
    // discount_percent that auto-applies at checkout), but assigned directly
    // on the customer record rather than requiring a card number. Named
    // "customer_categories" (not "customer_types") to avoid colliding with
    // the existing customers.customer_type column (cash/credit, an
    // unrelated AR concept) — the UI labels this "Customer Category".
    { sql: `CREATE TABLE IF NOT EXISTS customer_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      discount_percent REAL NOT NULL DEFAULT 0,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS cash_back_card_types (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      points_threshold INTEGER NOT NULL DEFAULT 500,
      reward_amount REAL NOT NULL DEFAULT 0,
      min_redeem_amount REAL NOT NULL DEFAULT 0,
      min_redeem_days INTEGER NOT NULL DEFAULT 0,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS po_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      po_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
      document_type TEXT NOT NULL DEFAULT 'other',
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT,
      file_size INTEGER,
      uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // One row per PATCH /purchase-orders/:id/receive, so a receipt can be
    // reversed as a unit (POST /:id/receipts/:rid/reverse): its lines, the
    // A/P bill it raised, and each product's cost before it was received.
    // Receipts from before this table existed aren't logged — that quantity
    // is reversed per line instead (POST /:id/reverse-unlogged).
    { sql: `CREATE TABLE IF NOT EXISTS po_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_number TEXT UNIQUE NOT NULL,
      po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
      branch_id INTEGER REFERENCES branches(id),
      bill_id INTEGER REFERENCES ap_bills(id),
      status TEXT NOT NULL DEFAULT 'received',
      received_by INTEGER REFERENCES employees(id),
      received_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      reversed_by INTEGER REFERENCES employees(id),
      reversed_at DATETIME,
      reverse_reason TEXT
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS po_receipt_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id INTEGER NOT NULL REFERENCES po_receipts(id),
      po_item_id INTEGER NOT NULL REFERENCES purchase_order_items(id),
      product_id INTEGER REFERENCES products(id),
      quantity REAL NOT NULL,
      stock_units REAL NOT NULL DEFAULT 0,
      prev_cost REAL,
      new_cost REAL
    )` },
    // Supplier invoices recorded on a PO whose goods were received before
    // receipts were logged (no po_receipts row to carry them). Receipts
    // logged since carry their own invoice # on po_receipts.
    { sql: `CREATE TABLE IF NOT EXISTS po_invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
      vendor_invoice_number TEXT NOT NULL,
      invoice_date TEXT,
      received_date TEXT,
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_by INTEGER REFERENCES employees(id),
      updated_at DATETIME
    )` },
    // Cost / selling price changes made while receiving a PO (the vendor
    // dropped the price after the PO went out, or the shelf price moves with
    // it). One row per line per change; receipt_id ties it to the receipt.
    { sql: `CREATE TABLE IF NOT EXISTS po_receipt_price_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
      po_item_id INTEGER NOT NULL REFERENCES purchase_order_items(id),
      receipt_id INTEGER REFERENCES po_receipts(id),
      product_id INTEGER REFERENCES products(id),
      uom_id INTEGER,
      old_unit_cost REAL,
      new_unit_cost REAL,
      old_price REAL,
      new_price REAL,
      changed_by INTEGER REFERENCES employees(id),
      changed_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Goods received with no purchase order (routes/direct-receipts.js):
    // stock goes on hand at once, entered cost becomes products.cost, and an
    // A/P bill is raised on the same rule as PO receipts. Reversible as a unit.
    { sql: `CREATE TABLE IF NOT EXISTS direct_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_number TEXT UNIQUE NOT NULL,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      branch_id INTEGER REFERENCES branches(id),
      vendor_invoice_number TEXT,
      notes TEXT,
      subtotal REAL NOT NULL DEFAULT 0,
      tax_amount REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      bill_id INTEGER REFERENCES ap_bills(id),
      status TEXT NOT NULL DEFAULT 'received',
      received_by INTEGER REFERENCES employees(id),
      received_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      reversed_by INTEGER REFERENCES employees(id),
      reversed_at DATETIME,
      reverse_reason TEXT
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS direct_receipt_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id INTEGER NOT NULL REFERENCES direct_receipts(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      product_name TEXT NOT NULL,
      sku TEXT,
      uom_id INTEGER,
      purchase_unit TEXT,
      units_per REAL NOT NULL DEFAULT 1,
      quantity REAL NOT NULL,
      stock_units REAL NOT NULL,
      unit_cost REAL NOT NULL DEFAULT 0,
      tax_option TEXT NOT NULL DEFAULT 'none',
      tax_rate REAL NOT NULL DEFAULT 0,
      tax_amount REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      prev_cost REAL,
      new_cost REAL
    )` },
    // Supporting documents on a quotation (retail, rental or Special
    // Project) — customer POs, supplier quotes, drawings/specs. Same
    // Cloudinary-or-local storage pattern as po_attachments.
    { sql: `CREATE TABLE IF NOT EXISTS quote_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      quote_id INTEGER NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
      document_type TEXT NOT NULL DEFAULT 'other',
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT,
      file_size INTEGER,
      uploaded_by INTEGER REFERENCES employees(id),
      uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Deleted documents (POs / purchase requests): who removed what, with a
    // JSON snapshot of the row and its lines. lib/nextNumber.js also reads it
    // so a deleted document's number is never issued again.
    { sql: `CREATE TABLE IF NOT EXISTS deleted_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_table TEXT NOT NULL,
      doc_id INTEGER NOT NULL,
      doc_number TEXT NOT NULL,
      snapshot TEXT,
      deleted_by INTEGER REFERENCES employees(id),
      deleted_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`, args: [] },
    // Supporting documents on a purchase request — supplier quotes, briefs/
    // specs, anything backing the ask. Same storage pattern as quote_attachments.
    { sql: `CREATE TABLE IF NOT EXISTS pr_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_id INTEGER NOT NULL REFERENCES purchase_requests(id) ON DELETE CASCADE,
      document_type TEXT NOT NULL DEFAULT 'other',
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT,
      file_size INTEGER,
      uploaded_by INTEGER REFERENCES employees(id),
      uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS purchase_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_number TEXT UNIQUE NOT NULL,
      branch_id INTEGER REFERENCES branches(id),
      employee_id INTEGER REFERENCES employees(id),
      department TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      notes TEXT,
      required_date DATE,
      converted_to_po_id INTEGER REFERENCES purchase_orders(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS purchase_request_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_id INTEGER NOT NULL REFERENCES purchase_requests(id) ON DELETE CASCADE,
      product_id INTEGER REFERENCES products(id),
      product_name TEXT NOT NULL,
      sku TEXT,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_cost REAL DEFAULT 0,
      notes TEXT,
      total REAL DEFAULT 0
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS currency_denominations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      currency TEXT NOT NULL DEFAULT 'USD',
      value REAL NOT NULL,
      label TEXT NOT NULL,
      sort_order INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS reconciliation_note_counts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reconciliation_id INTEGER NOT NULL REFERENCES drawer_reconciliations(id) ON DELETE CASCADE,
      denomination_id INTEGER NOT NULL REFERENCES currency_denominations(id),
      quantity INTEGER NOT NULL DEFAULT 0,
      UNIQUE(reconciliation_id, denomination_id)
    )` },
    // Petty cash paid out of an open drawer at the POS (permission
    // pos_petty_cash), against a numbered petty cash request slip
    // (voucher_number, unique among payouts not voided). Payouts come off
    // the drawer's expected cash at reconciliation (lib/drawerReport.js).
    { sql: `CREATE TABLE IF NOT EXISTS drawer_payouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES drawer_sessions(id),
      amount REAL NOT NULL,
      voucher_number TEXT NOT NULL,
      paid_to TEXT,
      reason TEXT,
      employee_id INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      voided_at DATETIME,
      voided_by INTEGER REFERENCES employees(id),
      void_reason TEXT
    )` },
    // Sales credit changed after the sale by a sales manager (PATCH
    // /transactions/salesperson) — one row per sale changed, old and new
    // being who the sale was credited to (COALESCE(salesperson_id,
    // created_by, employee_id)) before and after.
    { sql: `CREATE TABLE IF NOT EXISTS salesperson_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transaction_id INTEGER NOT NULL REFERENCES transactions(id),
      old_salesperson_id INTEGER REFERENCES employees(id),
      new_salesperson_id INTEGER REFERENCES employees(id),
      changed_by INTEGER REFERENCES employees(id),
      reason TEXT,
      changed_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Pick-list for purchase_requests.department (still stored as text on
    // the PR). Added to from the PR form when a department isn't listed.
    { sql: `CREATE TABLE IF NOT EXISTS pr_departments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // How an opportunity came in (Bid, Email, WhatsApp…) — the pick-list for
    // crm_opportunities.lead_type, added to from the opportunity form.
    { sql: `CREATE TABLE IF NOT EXISTS crm_lead_types (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS returns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      return_number TEXT UNIQUE NOT NULL,
      original_transaction_id INTEGER NOT NULL REFERENCES transactions(id),
      customer_id INTEGER REFERENCES customers(id),
      employee_id INTEGER REFERENCES employees(id),
      branch_id INTEGER REFERENCES branches(id),
      resolution TEXT NOT NULL DEFAULT 'refund',
      subtotal REAL NOT NULL DEFAULT 0,
      tax_amount REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'processed',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // An exchange return turned into a refund or credit note before any
    // replacement was sold (returns.resolution is changed to match). Books
    // reads this to clear its Exchange Credits Outstanding.
    { sql: `CREATE TABLE IF NOT EXISTS exchange_conversions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      return_id INTEGER NOT NULL UNIQUE REFERENCES returns(id),
      to_resolution TEXT NOT NULL,
      amount REAL NOT NULL,
      credit_note_payment_id INTEGER REFERENCES account_payments(id),
      reason TEXT NOT NULL,
      employee_id INTEGER REFERENCES employees(id),
      override_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // A credit-note return on a paid sale turned into a refund (the customer
    // wanted their money back): the credit note (account_payments) is removed —
    // snapshot in deleted_documents — and the return becomes a refund paid
    // from a drawer. Books reads this (GET /transactions/credit-note-refunds)
    // to book the refund once, whether or not it had posted the credit note.
    { sql: `CREATE TABLE IF NOT EXISTS credit_note_refunds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      return_id INTEGER NOT NULL UNIQUE REFERENCES returns(id),
      payment_id INTEGER NOT NULL,
      payment_number TEXT NOT NULL,
      customer_id INTEGER REFERENCES customers(id),
      amount REAL NOT NULL,
      refund_method TEXT NOT NULL,
      drawer_session_id INTEGER REFERENCES drawer_sessions(id),
      reason TEXT NOT NULL,
      employee_id INTEGER REFERENCES employees(id),
      override_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS return_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      return_id INTEGER NOT NULL REFERENCES returns(id),
      transaction_item_id INTEGER REFERENCES transaction_items(id),
      product_id INTEGER REFERENCES products(id),
      product_name TEXT NOT NULL,
      sku TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_price REAL NOT NULL,
      tax_amount REAL DEFAULT 0,
      total REAL NOT NULL
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS product_variation_types (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      attr_values TEXT NOT NULL DEFAULT '[]',
      sort_order INTEGER DEFAULT 0
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS product_variations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      sku TEXT UNIQUE NOT NULL,
      barcode TEXT,
      attributes TEXT NOT NULL DEFAULT '{}',
      price REAL,
      price_modifier REAL NOT NULL DEFAULT 0,
      cost REAL,
      stock_qty INTEGER NOT NULL DEFAULT 0,
      min_stock INTEGER NOT NULL DEFAULT 5,
      active INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS woo_sync_map (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      local_id INTEGER NOT NULL,
      woo_id INTEGER NOT NULL,
      last_synced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(entity_type, local_id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS woo_sync_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sync_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      records_processed INTEGER DEFAULT 0,
      records_created INTEGER DEFAULT 0,
      records_updated INTEGER DEFAULT 0,
      records_failed INTEGER DEFAULT 0,
      error_details TEXT,
      started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      completed_at DATETIME
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      scopes TEXT NOT NULL DEFAULT '["*"]',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_used_at DATETIME,
      is_active INTEGER NOT NULL DEFAULT 1
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT NOT NULL UNIQUE,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      expires_at DATETIME NOT NULL,
      revoked_at DATETIME
    )` },
    // Per-session activity feed for the Admin > Active Sessions dashboard.
    // Written by lib/sessionActivity.js: login/logout events, section views
    // reported by the SPA, and every mutating (non-GET) API call. GETs are
    // deliberately not logged — the SPA fires dozens per screen and they'd
    // drown out the actions an admin actually cares about. Pruned to 90 days.
    { sql: `CREATE TABLE IF NOT EXISTS session_activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER REFERENCES sessions(id),
      employee_id INTEGER REFERENCES employees(id),
      kind TEXT NOT NULL,
      method TEXT,
      path TEXT,
      status INTEGER,
      detail TEXT,
      ip_address TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // One row per salesperson — current-value targets, not date-ranged
    // history (matches how e.g. discount_card_types/cash_back_card_types
    // hold a current rate, not a log). "Current sales" for each period is
    // computed live from transactions.salesperson_id (picked on the POS
    // ticket), else employee_id (who rang up the sale), not the commission-credit chain (quotations.
    // original_employee_id) — a target is about a salesperson's own
    // activity, a distinct question from who a sale's commission credits.
    // See routes/sales-targets.js.
    // Customers' salesperson changes, by batch (lib/customerSalespeople.js).
    { sql: `CREATE TABLE IF NOT EXISTS customer_salesperson_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      file_name TEXT,
      employee_id INTEGER REFERENCES employees(id),
      change_count INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      undone_at DATETIME,
      undone_by INTEGER REFERENCES employees(id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS customer_salesperson_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id INTEGER NOT NULL REFERENCES customer_salesperson_batches(id),
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      old_salesperson_id INTEGER REFERENCES employees(id),
      new_salesperson_id INTEGER REFERENCES employees(id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS sales_targets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL UNIQUE REFERENCES employees(id),
      hourly_target REAL NOT NULL DEFAULT 0,
      daily_target REAL NOT NULL DEFAULT 0,
      weekly_target REAL NOT NULL DEFAULT 0,
      monthly_target REAL NOT NULL DEFAULT 0,
      updated_by INTEGER REFERENCES employees(id),
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // One row per CSV import run (see routes/product-imports.js). The
    // frontend's batched importProductsCsv() opens one of these before
    // POSTing its row-chunks, so every chunk's product_import_batch_items
    // rows below share a single id to review or reverse the whole import as
    // one unit, even though it was sent to the server in many small requests.
    { sql: `CREATE TABLE IF NOT EXISTS product_import_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER REFERENCES employees(id),
      status TEXT NOT NULL DEFAULT 'running',
      started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      finished_at DATETIME,
      reversed_at DATETIME,
      reversed_by INTEGER REFERENCES employees(id)
    )` },
    // One row per CSV row processed by an import batch. previous_values is a
    // JSON snapshot of the full product row *before* an 'updated' row
    // overwrote it — the only way Reverse can restore it later, since the
    // import itself doesn't otherwise keep any history. product_id has ON
    // DELETE SET NULL (not the usual REFERENCES products(id) used
    // elsewhere) because Reverse's whole job is to delete the very products
    // these rows point at — a normal FK would make that delete fail; sku is
    // stored redundantly so the row still means something once product_id
    // goes null.
    { sql: `CREATE TABLE IF NOT EXISTS product_import_batch_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id INTEGER NOT NULL REFERENCES product_import_batches(id),
      product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
      sku TEXT NOT NULL,
      action TEXT NOT NULL,
      previous_values TEXT,
      error_message TEXT,
      reverse_outcome TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Rental items the retail import wrote a retail item's details over
    // (before SKUs were unique per kind), taken apart once at startup by
    // splitRetailFromRentalImports in lib/productKinds.js. outcome 'split' =
    // retail_product_id was created with the same SKU; 'existing_retail' =
    // staff had already made it under another spelling (existing_retail_id).
    // rental_before is the rental row as it was before.
    { sql: `CREATE TABLE IF NOT EXISTS product_kind_splits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rental_product_id INTEGER NOT NULL UNIQUE REFERENCES products(id),
      retail_product_id INTEGER REFERENCES products(id),
      existing_retail_id INTEGER REFERENCES products(id),
      sku TEXT NOT NULL,
      outcome TEXT NOT NULL,
      rental_before TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // One row per database backup run (lib/backups.js) — scheduled or made
    // with Back up now; a failed run keeps its error. deleted_at once the
    // file was removed (by hand or by the keep-the-last-N rule).
    { sql: `CREATE TABLE IF NOT EXISTS backups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT,
      size_bytes INTEGER,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      copy_status TEXT,
      copy_error TEXT,
      copied_path TEXT,
      employee_id INTEGER REFERENCES employees(id),
      duration_ms INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      deleted_at DATETIME
    )` },
    // Same reviewable/reversible batch pattern as product_import_batches,
    // for CSV customer imports (routes/customer-imports.js).
    { sql: `CREATE TABLE IF NOT EXISTS customer_import_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER REFERENCES employees(id),
      status TEXT NOT NULL DEFAULT 'running',
      started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      finished_at DATETIME,
      reversed_at DATETIME,
      reversed_by INTEGER REFERENCES employees(id)
    )` },
    // One row per CSV row processed. Unlike the product import, there's no
    // stable business key to upsert by, so a row either creates a new
    // customer or is skipped as a likely duplicate (matched on email/phone/
    // full name, same check as POST /customers) — never updates an existing
    // one. duplicate_of_customer_id records which existing customer a
    // skipped row matched, for review. Unlike product_id above, customer_id
    // stays a normal FK (no ON DELETE SET NULL needed): Reverse only
    // deactivates the customers it created (same soft-delete DELETE
    // /customers/:id already uses), it never hard-deletes them.
    { sql: `CREATE TABLE IF NOT EXISTS customer_import_batch_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id INTEGER NOT NULL REFERENCES customer_import_batches(id),
      customer_id INTEGER REFERENCES customers(id),
      row_label TEXT NOT NULL,
      action TEXT NOT NULL,
      duplicate_of_customer_id INTEGER REFERENCES customers(id),
      error_message TEXT,
      reverse_outcome TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Same reviewable/reversible batch pattern for CSV vendor imports
    // (routes/supplier-imports.js). Reverse hard-deletes a created supplier
    // nothing references yet (so its vendor number can be re-imported) and
    // only deactivates one already used on a PO/product/purchase request —
    // hence ON DELETE SET NULL on supplier_id, with supplier_number kept
    // alongside so the row stays readable after the supplier is gone.
    { sql: `CREATE TABLE IF NOT EXISTS supplier_import_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER REFERENCES employees(id),
      status TEXT NOT NULL DEFAULT 'running',
      started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      finished_at DATETIME,
      reversed_at DATETIME,
      reversed_by INTEGER REFERENCES employees(id)
    )` },
    // Accounts payable (routes/payables.js). A bill is what a vendor
    // invoices us — created automatically when a PO is received (vendor has
    // Sync with A/P on), from a PO by hand, or standalone (utilities,
    // services). status is only 'open' or 'void'; paid/partial/overdue are
    // derived from payment allocations and due_date at read time so they can
    // never drift out of sync.
    { sql: `CREATE TABLE IF NOT EXISTS ap_bills (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bill_number TEXT UNIQUE NOT NULL,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      vendor_invoice_number TEXT,
      po_id INTEGER REFERENCES purchase_orders(id),
      branch_id INTEGER REFERENCES branches(id),
      bill_date DATE NOT NULL,
      due_date DATE NOT NULL,
      amount REAL NOT NULL,
      description TEXT,
      source TEXT NOT NULL DEFAULT 'manual',
      status TEXT NOT NULL DEFAULT 'open',
      void_reason TEXT,
      voided_by INTEGER REFERENCES employees(id),
      voided_at DATETIME,
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // A payment to a vendor, split across one or more of its bills by
    // ap_payment_allocations (the allocations always sum to amount). Voiding
    // a payment keeps its allocations for the record but they stop counting
    // toward any bill's paid amount.
    // ── Consignment (supplier-owned stock) ─────────────────────────────
    // Agreement with a supplier (CAG-): items with agreed costs (versioned by
    // effective date — the cost in effect on the day a sale qualifies is what
    // the supplier is owed, decision A8), ownership terms, what makes a
    // quantity billable, who bears shortages/damage, settlement frequency,
    // payment terms, and Finance's revenue / output GCT treatment (F3, set per
    // agreement before approval). draft → submitted → approved | rejected; ended.
    { sql: `CREATE TABLE IF NOT EXISTS consignment_agreements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_number TEXT UNIQUE NOT NULL,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      status TEXT NOT NULL DEFAULT 'draft',
      start_date TEXT,
      end_date TEXT,
      ownership_terms TEXT,
      billing_trigger TEXT NOT NULL DEFAULT 'sale',
      billable_rule TEXT,
      shortage_responsibility TEXT NOT NULL DEFAULT 'supplier',
      damage_responsibility TEXT NOT NULL DEFAULT 'supplier',
      allow_work_orders INTEGER NOT NULL DEFAULT 0,
      allow_shop_use INTEGER NOT NULL DEFAULT 0,
      settlement_frequency TEXT NOT NULL DEFAULT 'monthly',
      payment_terms TEXT,
      revenue_treatment TEXT,
      output_gct_treatment TEXT,
      finance_notes TEXT,
      finance_set_by INTEGER REFERENCES employees(id),
      finance_set_at DATETIME,
      notes TEXT,
      created_by INTEGER REFERENCES employees(id),
      submitted_at DATETIME,
      approved_by INTEGER REFERENCES employees(id),
      approved_at DATETIME,
      approval_signature TEXT,
      rejected_by INTEGER REFERENCES employees(id),
      rejected_at DATETIME,
      rejection_reason TEXT,
      ended_by INTEGER REFERENCES employees(id),
      ended_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS consignment_agreement_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_id INTEGER NOT NULL REFERENCES consignment_agreements(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      active INTEGER NOT NULL DEFAULT 1,
      UNIQUE (agreement_id, product_id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS consignment_agreement_costs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_item_id INTEGER NOT NULL REFERENCES consignment_agreement_items(id),
      cost REAL NOT NULL,
      effective_from TEXT NOT NULL,
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // A cost version removed before it took effect (DELETE /consignment/agreements/:id/costs/:costId):
    // what it was, who entered / last corrected it, and who removed it and why.
    // Agreed costs corrected in place by Finance (POST /consignment/agreements/:id/correct-costs)
    // — only allowed while nothing has been priced at them (e.g. the supplier's
    // selling prices were entered as costs). One row per cost version changed.
    { sql: `CREATE TABLE IF NOT EXISTS consignment_cost_corrections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_id INTEGER NOT NULL REFERENCES consignment_agreements(id),
      agreement_item_id INTEGER NOT NULL REFERENCES consignment_agreement_items(id),
      cost_id INTEGER NOT NULL,
      effective_from TEXT,
      old_cost REAL NOT NULL,
      new_cost REAL NOT NULL,
      reason TEXT NOT NULL,
      price_before REAL,
      price_set REAL,
      corrected_by INTEGER REFERENCES employees(id),
      corrected_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS consignment_cost_removals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_item_id INTEGER NOT NULL REFERENCES consignment_agreement_items(id),
      cost_id INTEGER NOT NULL,
      cost REAL NOT NULL,
      effective_from TEXT NOT NULL,
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME,
      updated_by INTEGER REFERENCES employees(id),
      updated_at DATETIME,
      reason TEXT,
      removed_by INTEGER REFERENCES employees(id),
      removed_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Order to a supplier for consignment stock (CON-), received in part or
    // whole by Consignment GRNs.
    { sql: `CREATE TABLE IF NOT EXISTS consignment_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT UNIQUE NOT NULL,
      agreement_id INTEGER NOT NULL REFERENCES consignment_agreements(id),
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      branch_id INTEGER NOT NULL REFERENCES branches(id),
      status TEXT NOT NULL DEFAULT 'open',
      expected_date TEXT,
      notes TEXT,
      created_by INTEGER REFERENCES employees(id),
      cancelled_by INTEGER REFERENCES employees(id),
      cancelled_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS consignment_order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES consignment_orders(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      quantity_ordered REAL NOT NULL,
      quantity_received REAL NOT NULL DEFAULT 0
    )` },
    // Consignment GRN (CGRN-): Warehouse enters the supplier's delivery note
    // and quantities (pending); approval puts the stock on hand at the
    // branch as supplier-owned lots (stock_lots), saleable at the POS.
    { sql: `CREATE TABLE IF NOT EXISTS consignment_grns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grn_number TEXT UNIQUE NOT NULL,
      order_id INTEGER NOT NULL REFERENCES consignment_orders(id),
      agreement_id INTEGER NOT NULL REFERENCES consignment_agreements(id),
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      branch_id INTEGER NOT NULL REFERENCES branches(id),
      delivery_note_number TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      notes TEXT,
      received_by INTEGER REFERENCES employees(id),
      received_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      approved_by INTEGER REFERENCES employees(id),
      approved_at DATETIME,
      rejected_by INTEGER REFERENCES employees(id),
      rejected_at DATETIME,
      rejection_reason TEXT
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS consignment_grn_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grn_id INTEGER NOT NULL REFERENCES consignment_grns(id),
      order_item_id INTEGER NOT NULL REFERENCES consignment_order_items(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      quantity REAL NOT NULL
    )` },
    // Stock receipts under the branch quantity (lib/stockLots.js): owner
    // 'owned' | 'consignment' (supplier_id + agreement_id), what received it
    // (source_type opening | po_receipt | direct_receipt | consignment_grn …,
    // source_number), when, and what's left on hand / reserved.
    { sql: `CREATE TABLE IF NOT EXISTS stock_lots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id),
      branch_id INTEGER NOT NULL REFERENCES branches(id),
      owner TEXT NOT NULL DEFAULT 'owned',
      supplier_id INTEGER REFERENCES suppliers(id),
      agreement_id INTEGER REFERENCES consignment_agreements(id),
      source_type TEXT NOT NULL,
      source_id INTEGER,
      source_number TEXT,
      received_at DATETIME NOT NULL,
      qty_received REAL NOT NULL,
      qty_on_hand REAL NOT NULL,
      qty_reserved REAL NOT NULL DEFAULT 0,
      unit_cost REAL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS stock_lot_moves (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lot_id INTEGER NOT NULL REFERENCES stock_lots(id),
      qty_change REAL NOT NULL,
      kind TEXT NOT NULL,
      reference TEXT,
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Which stock receipts a sale line drew from (oldest receipt first, A1):
    // owner, supplier, agreement, quantity (stock units) and the cost — the
    // agreed cost in effect the day the sale qualified for supplier-owned
    // stock (A8), the item's cost for owned. returned_qty grows as it's
    // returned; returns and voids put stock back on the same receipt.
    { sql: `CREATE TABLE IF NOT EXISTS sale_lot_allocations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transaction_id INTEGER NOT NULL REFERENCES transactions(id),
      transaction_item_id INTEGER NOT NULL REFERENCES transaction_items(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      branch_id INTEGER REFERENCES branches(id),
      lot_id INTEGER REFERENCES stock_lots(id),
      owner TEXT NOT NULL,
      supplier_id INTEGER REFERENCES suppliers(id),
      agreement_id INTEGER REFERENCES consignment_agreements(id),
      qty REAL NOT NULL,
      returned_qty REAL NOT NULL DEFAULT 0,
      unit_cost REAL,
      qualified_on TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Each return (or void) of an allocated sale quantity — the supplier's
    // settlement is adjusted from these (A3), with the goods' condition.
    { sql: `CREATE TABLE IF NOT EXISTS stock_lot_returns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      allocation_id INTEGER NOT NULL REFERENCES sale_lot_allocations(id),
      return_id INTEGER REFERENCES returns(id),
      kind TEXT NOT NULL,
      qty REAL NOT NULL,
      goods_condition TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Which receipts a branch transfer took from the sending branch, so
    // ownership travels with the goods: received_qty become receipts at the
    // destination with the same owner/supplier/agreement; while sent and not
    // received they're In Transit.
    { sql: `CREATE TABLE IF NOT EXISTS transfer_lot_allocations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transfer_id INTEGER NOT NULL REFERENCES branch_transfers(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      lot_id INTEGER REFERENCES stock_lots(id),
      owner TEXT NOT NULL,
      supplier_id INTEGER REFERENCES suppliers(id),
      agreement_id INTEGER REFERENCES consignment_agreements(id),
      unit_cost REAL,
      received_at DATETIME,
      qty REAL NOT NULL,
      received_qty REAL NOT NULL DEFAULT 0,
      returned_qty REAL NOT NULL DEFAULT 0
    )` },
    // A layaway's stock receipts (decision A4): taken off when the layaway is
    // made (the goods are set aside) but only billable to a supplier once it's
    // paid off — qualified_on / unit_cost (agreed cost that day, A8) /
    // transaction_id are set then. Cancelling puts them back (released_qty).
    { sql: `CREATE TABLE IF NOT EXISTS layaway_lot_allocations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id INTEGER NOT NULL REFERENCES layaway_plans(id),
      plan_item_id INTEGER NOT NULL REFERENCES layaway_plan_items(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      branch_id INTEGER REFERENCES branches(id),
      lot_id INTEGER REFERENCES stock_lots(id),
      owner TEXT NOT NULL,
      supplier_id INTEGER REFERENCES suppliers(id),
      agreement_id INTEGER REFERENCES consignment_agreements(id),
      qty REAL NOT NULL,
      released_qty REAL NOT NULL DEFAULT 0,
      unit_cost REAL,
      qualified_on TEXT,
      transaction_id INTEGER REFERENCES transactions(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Each handover of a collect-later sale's goods to the customer (stock
    // units per line), recorded once — issue_key (from the screen) stops a
    // double-click recording it twice. The sale is collected when nothing is
    // still due.
    { sql: `CREATE TABLE IF NOT EXISTS collection_issues (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transaction_id INTEGER NOT NULL REFERENCES transactions(id),
      transaction_item_id INTEGER NOT NULL REFERENCES transaction_items(id),
      qty REAL NOT NULL,
      issue_key TEXT,
      note TEXT,
      issued_by INTEGER REFERENCES employees(id),
      issued_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (issue_key, transaction_item_id)
    )` },
    // Month-end consignment reconciliation (CREC-), one per agreement per
    // month (Jamaica-time calendar month, A6). Draft lines are worked out from
    // the stock receipt moves and sale/layaway/return allocations
    // (lib/consignmentRecon.js); the physical count is entered and Finance
    // approves chargeable shortages/damage (only where the agreement makes
    // Total Tools responsible), then approves — which locks it. Reopening is
    // an Administrator's, on documented Finance approval (log).
    { sql: `CREATE TABLE IF NOT EXISTS consignment_reconciliations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recon_number TEXT UNIQUE NOT NULL,
      agreement_id INTEGER NOT NULL REFERENCES consignment_agreements(id),
      period TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      prepared_by INTEGER REFERENCES employees(id),
      prepared_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      refreshed_at DATETIME,
      approved_by INTEGER REFERENCES employees(id),
      approved_at DATETIME,
      approval_signature TEXT,
      totals_json TEXT,
      notes TEXT,
      UNIQUE (agreement_id, period)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS consignment_reconciliation_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recon_id INTEGER NOT NULL REFERENCES consignment_reconciliations(id),
      line_type TEXT NOT NULL DEFAULT 'stock',
      branch_id INTEGER REFERENCES branches(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      opening REAL NOT NULL DEFAULT 0,
      receipts REAL NOT NULL DEFAULT 0,
      transfers_in REAL NOT NULL DEFAULT 0,
      transfers_out REAL NOT NULL DEFAULT 0,
      sales REAL NOT NULL DEFAULT 0,
      returns REAL NOT NULL DEFAULT 0,
      layaways REAL NOT NULL DEFAULT 0,
      shop_use REAL NOT NULL DEFAULT 0,
      damaged REAL NOT NULL DEFAULT 0,
      adjustments REAL NOT NULL DEFAULT 0,
      expected_closing REAL NOT NULL DEFAULT 0,
      physical_count REAL,
      discrepancy REAL NOT NULL DEFAULT 0,
      in_transit REAL NOT NULL DEFAULT 0,
      pos_sales_qty REAL NOT NULL DEFAULT 0,
      pos_sales_value REAL NOT NULL DEFAULT 0,
      layaway_qty REAL NOT NULL DEFAULT 0,
      layaway_value REAL NOT NULL DEFAULT 0,
      returns_qty REAL NOT NULL DEFAULT 0,
      returns_value REAL NOT NULL DEFAULT 0,
      prior_returns_qty REAL NOT NULL DEFAULT 0,
      prior_returns_value REAL NOT NULL DEFAULT 0,
      shop_use_value REAL NOT NULL DEFAULT 0,
      shortage_qty REAL NOT NULL DEFAULT 0,
      damage_qty REAL NOT NULL DEFAULT 0,
      approved_shortage_qty REAL NOT NULL DEFAULT 0,
      approved_damage_qty REAL NOT NULL DEFAULT 0,
      unit_cost_end REAL,
      billable_qty REAL NOT NULL DEFAULT 0,
      billable_value REAL NOT NULL DEFAULT 0
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS consignment_reconciliation_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recon_id INTEGER NOT NULL REFERENCES consignment_reconciliations(id),
      action TEXT NOT NULL,
      reason TEXT,
      finance_approver TEXT,
      approval_reference TEXT,
      details TEXT,
      employee_id INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Supplier-owned stock that was already on hand when consignment tracking
    // started (mode 'go_live', entered on the Start screen) or found after it
    // ('after_go_live', moved off Total Tools-owned receipts with a reason).
    // lot_id is the supplier-owned receipt it became.
    // A consignment-agreement item received from its supplier on a PO or a
    // receipt without a PO as Total Tools' own stock, past the consignment
    // receive block, with a manager's PIN (lib/consignmentOwnedReceipts.js).
    // One row per item per receipt; quantity in stock units.
    { sql: `CREATE TABLE IF NOT EXISTS consignment_owned_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_type TEXT NOT NULL,
      receipt_id INTEGER NOT NULL,
      po_id INTEGER REFERENCES purchase_orders(id),
      supplier_id INTEGER REFERENCES suppliers(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      agreement_id INTEGER REFERENCES consignment_agreements(id),
      agreement_number TEXT,
      quantity REAL NOT NULL DEFAULT 0,
      reason TEXT NOT NULL,
      authorized_by INTEGER REFERENCES employees(id),
      received_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS consignment_opening_stock (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agreement_id INTEGER NOT NULL REFERENCES consignment_agreements(id),
      supplier_id INTEGER REFERENCES suppliers(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      branch_id INTEGER NOT NULL REFERENCES branches(id),
      qty REAL NOT NULL,
      unit_cost REAL,
      lot_id INTEGER REFERENCES stock_lots(id),
      mode TEXT NOT NULL,
      note TEXT,
      entered_by INTEGER REFERENCES employees(id),
      entered_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Settlement statement (CST-) from an approved month-end reconciliation:
    // what's owed to the supplier per item — sales, layaways paid off, work
    // order parts, returns (earlier months' ones listed as referenced
    // adjustments, A3), shop use and approved shortages/damage — at the agreed
    // costs. A/P enters the supplier's invoice against it
    // (consignment_invoices); differences go to Finance, who correct the
    // settlement or approve them to Consignment Variance (F2); accepting
    // raises the A/P bill (bill_id), paid through a payment request.
    // open → in_review → matched → billed; cancelled when the month reopens.
    { sql: `CREATE TABLE IF NOT EXISTS consignment_settlements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      settlement_number TEXT UNIQUE NOT NULL,
      recon_id INTEGER NOT NULL REFERENCES consignment_reconciliations(id),
      agreement_id INTEGER NOT NULL REFERENCES consignment_agreements(id),
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      period TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      subtotal REAL NOT NULL DEFAULT 0,
      expected_tax REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      adjustments_json TEXT,
      bill_id INTEGER REFERENCES ap_bills(id),
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      cancelled_at DATETIME,
      cancel_reason TEXT
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS consignment_settlement_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      settlement_id INTEGER NOT NULL REFERENCES consignment_settlements(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      sales_qty REAL NOT NULL DEFAULT 0,
      sales_value REAL NOT NULL DEFAULT 0,
      layaway_qty REAL NOT NULL DEFAULT 0,
      layaway_value REAL NOT NULL DEFAULT 0,
      work_order_qty REAL NOT NULL DEFAULT 0,
      work_order_value REAL NOT NULL DEFAULT 0,
      returns_qty REAL NOT NULL DEFAULT 0,
      returns_value REAL NOT NULL DEFAULT 0,
      prior_returns_qty REAL NOT NULL DEFAULT 0,
      prior_returns_value REAL NOT NULL DEFAULT 0,
      shop_use_qty REAL NOT NULL DEFAULT 0,
      shop_use_value REAL NOT NULL DEFAULT 0,
      chargeable_qty REAL NOT NULL DEFAULT 0,
      chargeable_value REAL NOT NULL DEFAULT 0,
      billable_qty REAL NOT NULL DEFAULT 0,
      billable_value REAL NOT NULL DEFAULT 0,
      tax_rate REAL NOT NULL DEFAULT 0,
      expected_tax REAL NOT NULL DEFAULT 0,
      original_qty REAL,
      original_value REAL,
      original_tax REAL,
      corrected_by INTEGER REFERENCES employees(id),
      corrected_at DATETIME,
      correction_reason TEXT
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS consignment_settlement_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      settlement_id INTEGER NOT NULL REFERENCES consignment_settlements(id),
      action TEXT NOT NULL,
      details TEXT,
      employee_id INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // The supplier's invoice entered by A/P against a settlement, line by
    // line, with the differences worked out (quantity, cost, tax, total).
    // Each flagged line is resolved by Finance: 'corrected' (the settlement
    // line takes the invoice's figures) or 'variance' (the difference goes to
    // Consignment Variance). Nothing goes to variance automatically.
    // in_review → matched → accepted (bill_id) | rejected.
    { sql: `CREATE TABLE IF NOT EXISTS consignment_invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      settlement_id INTEGER NOT NULL REFERENCES consignment_settlements(id),
      supplier_invoice_number TEXT NOT NULL,
      invoice_date TEXT NOT NULL,
      supplier_trn TEXT,
      tax_invoice INTEGER NOT NULL DEFAULT 0,
      subtotal REAL NOT NULL DEFAULT 0,
      tax_amount REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      variance_amount REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'in_review',
      notes TEXT,
      entered_by INTEGER REFERENCES employees(id),
      entered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      accepted_by INTEGER REFERENCES employees(id),
      accepted_at DATETIME,
      bill_id INTEGER REFERENCES ap_bills(id),
      rejected_by INTEGER REFERENCES employees(id),
      rejected_at DATETIME,
      reject_reason TEXT
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS consignment_invoice_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id INTEGER NOT NULL REFERENCES consignment_invoices(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      qty REAL NOT NULL DEFAULT 0,
      unit_cost REAL NOT NULL DEFAULT 0,
      amount REAL NOT NULL DEFAULT 0,
      tax_amount REAL NOT NULL DEFAULT 0,
      settlement_qty REAL NOT NULL DEFAULT 0,
      settlement_value REAL NOT NULL DEFAULT 0,
      settlement_tax REAL NOT NULL DEFAULT 0,
      qty_diff REAL NOT NULL DEFAULT 0,
      cost_diff REAL NOT NULL DEFAULT 0,
      value_diff REAL NOT NULL DEFAULT 0,
      tax_diff REAL NOT NULL DEFAULT 0,
      flagged INTEGER NOT NULL DEFAULT 0,
      resolution TEXT,
      resolution_reason TEXT,
      resolved_by INTEGER REFERENCES employees(id),
      resolved_at DATETIME
    )` },
    // Consignment accounting entries for RetailPOS Books (F1, F4): the
    // obligation accrued when a sale / paid-off layaway / work-order issue
    // qualifies (Dr Consignment Cost of Sales / Cr Accrued Consignment
    // Obligation, at the cost saved on it), reversed by a return, and at
    // month-end approval the approved chargeable shortages/damage (Dr
    // Shortages and Damage Chargeable) and shop use (Dr inventory_account_code)
    // against the obligation. Accounts are roles Books maps in its Settings —
    // entries wait there until they're filled in. source_key is unique, so an
    // entry is queued once (GET /consignment/postings-feed → postings-ack).
    { sql: `CREATE TABLE IF NOT EXISTS consignment_postings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_key TEXT UNIQUE NOT NULL,
      source_type TEXT NOT NULL,
      source_id INTEGER,
      recon_id INTEGER REFERENCES consignment_reconciliations(id),
      agreement_id INTEGER REFERENCES consignment_agreements(id),
      supplier_id INTEGER REFERENCES suppliers(id),
      product_id INTEGER REFERENCES products(id),
      posting_date TEXT NOT NULL,
      debit_role TEXT NOT NULL,
      credit_role TEXT NOT NULL,
      inventory_account_code TEXT,
      amount REAL NOT NULL,
      reference TEXT,
      memo TEXT,
      reverses_id INTEGER REFERENCES consignment_postings(id),
      reversed INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      external_ref TEXT,
      posted_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Follow-up calls on a work order (append-only log): who called, how,
    // the outcome, notes, a promised pickup date and when to call next.
    // Reaching the customer on a complete job is its ready-for-pickup
    // notification (owner's choice, 2026-11-23).
    { sql: `CREATE TABLE IF NOT EXISTS work_order_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id INTEGER NOT NULL REFERENCES work_orders(id),
      employee_id INTEGER REFERENCES employees(id),
      called_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      method TEXT NOT NULL DEFAULT 'phone',
      contact TEXT,
      outcome TEXT NOT NULL,
      promised_date DATE,
      next_follow_up DATE,
      notes TEXT,
      counted_as_notification INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: 'CREATE INDEX IF NOT EXISTS idx_wo_calls_wo ON work_order_calls(work_order_id)' },
    // The item's trip store → Warehouse → service center and back (lib/woMovements.js):
    // a send (from/to, who carried it) or a receive checkpoint at to_location
    // with photos (work_order_photos.movement_id) and each accessory's condition
    { sql: `CREATE TABLE IF NOT EXISTS work_order_movements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id INTEGER NOT NULL REFERENCES work_orders(id),
      kind TEXT NOT NULL,
      from_location TEXT NOT NULL,
      to_location TEXT NOT NULL,
      send_id INTEGER REFERENCES work_order_movements(id),
      carried_by TEXT,
      notes TEXT,
      employee_id INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: 'CREATE INDEX IF NOT EXISTS idx_wo_movements_wo ON work_order_movements(work_order_id)' },
    { sql: `CREATE TABLE IF NOT EXISTS work_order_movement_accessories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      movement_id INTEGER NOT NULL REFERENCES work_order_movements(id),
      accessory_id INTEGER NOT NULL REFERENCES work_order_accessories(id),
      condition TEXT NOT NULL,
      note TEXT
    )` },
    // Documents attached to a work order — a signed service contract or
    // anything else. Local files in uploads/wo-attachments (served only via
    // the authenticated download route), Cloudinary when configured.
    { sql: `CREATE TABLE IF NOT EXISTS work_order_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id INTEGER NOT NULL REFERENCES work_orders(id),
      document_type TEXT NOT NULL DEFAULT 'other',
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT,
      file_size INTEGER,
      notes TEXT,
      uploaded_by INTEGER REFERENCES employees(id),
      uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Technician incentive targets per store-clock month (period YYYY-MM):
    // employee_id NULL = the default for every technician without their own.
    // A target is met when completed ≥ target_completed and the on-time
    // share ≥ target_on_time_pct (each only when set).
    { sql: `CREATE TABLE IF NOT EXISTS technician_incentive_targets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      period TEXT NOT NULL,
      employee_id INTEGER REFERENCES employees(id),
      target_completed INTEGER,
      target_on_time_pct REAL,
      reward_amount REAL,
      reward_note TEXT,
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_by INTEGER REFERENCES employees(id),
      updated_at DATETIME
    )` },
    { sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_tech_targets_period_emp ON technician_incentive_targets(period, COALESCE(employee_id, 0))` },
    // Sales budgets (lib/salesBudgets.js), excluding GCT, one amount per store
    // month × branch × revenue category. employee_id 0 = the whole budget for
    // that cell; a salesperson's id, or -1 (the Sales Department, no rep named
    // yet), is a share of it — never added on top. Every change is kept in
    // sales_budget_changes (NULL = no budget).
    { sql: `CREATE TABLE IF NOT EXISTS sales_budgets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      month TEXT NOT NULL,
      branch_id INTEGER NOT NULL,
      category TEXT NOT NULL,
      employee_id INTEGER NOT NULL DEFAULT 0,
      amount REAL NOT NULL,
      updated_by INTEGER REFERENCES employees(id),
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (month, branch_id, category, employee_id)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS sales_budget_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      month TEXT NOT NULL,
      branch_id INTEGER NOT NULL,
      category TEXT NOT NULL,
      employee_id INTEGER NOT NULL DEFAULT 0,
      old_amount REAL,
      new_amount REAL,
      source TEXT NOT NULL DEFAULT 'entry',
      reason TEXT,
      changed_by INTEGER REFERENCES employees(id),
      changed_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: 'CREATE INDEX IF NOT EXISTS idx_sales_budget_changes_month ON sales_budget_changes(month)' },
    // Work done on a work order by an outside technician or company: who did
    // it, what they did and what it cost us (internal cost — not added to
    // the customer's bill, which is the estimate + parts). With a supplier on
    // file it raises an A/P bill (ap_bill_id, source 'work_order').
    { sql: `CREATE TABLE IF NOT EXISTS work_order_external_work (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id INTEGER NOT NULL REFERENCES work_orders(id),
      supplier_id INTEGER REFERENCES suppliers(id),
      company_name TEXT,
      technician_name TEXT,
      phone TEXT,
      email TEXT,
      description TEXT NOT NULL,
      cost REAL NOT NULL DEFAULT 0,
      reference TEXT,
      sent_date DATE,
      returned_date DATE,
      notes TEXT,
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_by INTEGER REFERENCES employees(id),
      updated_at DATETIME
    )` },
    // A work order's parts issued from stock (Issue from Stock): per item
    // (not per part line — the parts list is rewritten when edited), from the
    // WO's branch, recorded once (issue_key). Takes the stock off then.
    { sql: `CREATE TABLE IF NOT EXISTS work_order_part_issues (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id INTEGER NOT NULL REFERENCES work_orders(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      branch_id INTEGER REFERENCES branches(id),
      qty REAL NOT NULL,
      issue_key TEXT,
      note TEXT,
      issued_by INTEGER REFERENCES employees(id),
      issued_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (work_order_id, issue_key)
    )` },
    // The stock receipts an issued part came from: supplier-owned only where
    // the agreement allows work-order use, billable when issued (A4) at that
    // day's agreed cost.
    { sql: `CREATE TABLE IF NOT EXISTS work_order_lot_allocations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      issue_id INTEGER NOT NULL REFERENCES work_order_part_issues(id),
      work_order_id INTEGER NOT NULL REFERENCES work_orders(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      branch_id INTEGER REFERENCES branches(id),
      lot_id INTEGER REFERENCES stock_lots(id),
      owner TEXT NOT NULL,
      supplier_id INTEGER REFERENCES suppliers(id),
      agreement_id INTEGER REFERENCES consignment_agreements(id),
      qty REAL NOT NULL,
      unit_cost REAL,
      qualified_on TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Stock held at the sending branch for a transfer request raised by a
    // sale (decision A5): taken out of what can be sold until it's sent or
    // the request is cancelled.
    { sql: `CREATE TABLE IF NOT EXISTS lot_reservations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lot_id INTEGER NOT NULL REFERENCES stock_lots(id),
      transfer_id INTEGER NOT NULL REFERENCES branch_transfers(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      qty REAL NOT NULL,
      released_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Bank accounts vendors are paid from — RetailPOS Books' own list, sent
    // here on every sync (PUT /api/payables/bank-accounts), so Process
    // Payment can say which one paid and Books posts to it.
    { sql: `CREATE TABLE IF NOT EXISTS ap_bank_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      books_id INTEGER NOT NULL UNIQUE,
      name TEXT NOT NULL,
      bank_name TEXT,
      last4 TEXT,
      currency TEXT NOT NULL,
      gl_code TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      synced_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Gift Me (third-party gift cards) taken as a POS tender: one row per
    // Gift Me leg of a sale — the card number in full (receipts show only
    // its last 4), the amount, and the claim it's reimbursed on. Gift Me owes
    // us these amounts; a sale voided later drops out (lib/giftMe.js).
    { sql: `CREATE TABLE IF NOT EXISTS gift_me_tenders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transaction_id INTEGER NOT NULL REFERENCES transactions(id),
      transaction_payment_id INTEGER REFERENCES transaction_payments(id),
      card_number TEXT NOT NULL,
      reference TEXT,
      amount REAL NOT NULL,
      branch_id INTEGER REFERENCES branches(id),
      employee_id INTEGER REFERENCES employees(id),
      drawer_session_id INTEGER,
      claim_id INTEGER REFERENCES gift_me_claims(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Reimbursement claims to Gift Me (GMC-): draft → submitted → settled, or
    // cancelled (its tenders go back to unclaimed). Settling records what
    // Gift Me paid; anything short of the claim is their fee/short-pay.
    { sql: `CREATE TABLE IF NOT EXISTS gift_me_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      claim_number TEXT NOT NULL UNIQUE,
      period_start TEXT,
      period_end TEXT NOT NULL,
      branch_id INTEGER REFERENCES branches(id),
      status TEXT NOT NULL DEFAULT 'draft',
      claimed_amount REAL,
      tender_count INTEGER,
      notes TEXT,
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      submitted_by INTEGER REFERENCES employees(id),
      submitted_at DATETIME,
      submitted_reference TEXT,
      received_amount REAL,
      fee_amount REAL,
      received_date TEXT,
      received_reference TEXT,
      bank_account_id INTEGER REFERENCES ap_bank_accounts(id),
      settle_note TEXT,
      settled_by INTEGER REFERENCES employees(id),
      settled_at DATETIME,
      cancelled_by INTEGER REFERENCES employees(id),
      cancelled_at DATETIME,
      cancel_reason TEXT
    )` },
    // Proof of payment on a vendor payment (bank confirmation, cheque copy).
    // Download-only (uploads/ap-payment-attachments is blocked statically).
    { sql: `CREATE TABLE IF NOT EXISTS ap_payment_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_id INTEGER NOT NULL REFERENCES ap_payments(id),
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT,
      size INTEGER,
      uploaded_by INTEGER REFERENCES employees(id),
      uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Each payment advice emailed to a vendor: who to, when, by whom, and the
    // PDF exactly as sent (uploads/payment-advices, download-only).
    { sql: `CREATE TABLE IF NOT EXISTS payment_advice_sends (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_id INTEGER NOT NULL REFERENCES ap_payments(id),
      sent_to TEXT NOT NULL,
      cc TEXT,
      subject TEXT,
      stored_name TEXT,
      sent_by INTEGER REFERENCES employees(id),
      sent_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS ap_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_number TEXT UNIQUE NOT NULL,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      payment_date DATE NOT NULL,
      amount REAL NOT NULL,
      method TEXT NOT NULL,
      reference TEXT,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'posted',
      void_reason TEXT,
      voided_by INTEGER REFERENCES employees(id),
      voided_at DATETIME,
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Contra / barter offsets (routes/contras.js): a business that's both a
    // customer and a supplier (suppliers.contra_customer_id) settles what we
    // owe them (A/P bills) against what they owe us (A/R invoices) with no
    // cash. draft → submitted → approved → posted (or rejected / cancelled).
    // Posting writes a 'contra' account_payments row (ar_payment_id) and a
    // 'contra' ap_payments row (ap_payment_id), both allocated to the lines,
    // and queues one GL entry for RetailPOS Books: Dr A/P / Cr A/R (gl_*).
    { sql: `CREATE TABLE IF NOT EXISTS contras (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contra_number TEXT UNIQUE NOT NULL,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      amount REAL NOT NULL,
      contra_date DATE,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      submitted_by INTEGER REFERENCES employees(id),
      submitted_at DATETIME,
      approved_by INTEGER REFERENCES employees(id),
      approved_at DATETIME,
      approval_signature TEXT,
      rejected_by INTEGER REFERENCES employees(id),
      rejected_at DATETIME,
      rejection_reason TEXT,
      posted_by INTEGER REFERENCES employees(id),
      posted_at DATETIME,
      cancelled_by INTEGER REFERENCES employees(id),
      cancelled_at DATETIME,
      cancel_reason TEXT,
      ar_payment_id INTEGER REFERENCES account_payments(id),
      ap_payment_id INTEGER REFERENCES ap_payments(id),
      gl_status TEXT,
      gl_ref TEXT,
      gl_error TEXT,
      gl_posted_at DATETIME
    )` },
    // One invoice or bill being offset. side 'ar' = our invoice to them
    // (transaction_id or legacy_invoice_id), 'ap' = their bill to us
    // (bill_id). balance_before/after are snapshotted when it's posted.
    { sql: `CREATE TABLE IF NOT EXISTS contra_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contra_id INTEGER NOT NULL REFERENCES contras(id),
      side TEXT NOT NULL,
      transaction_id INTEGER REFERENCES transactions(id),
      legacy_invoice_id INTEGER REFERENCES ar_legacy_invoices(id),
      bill_id INTEGER REFERENCES ap_bills(id),
      amount REAL NOT NULL,
      balance_before REAL,
      balance_after REAL
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS contra_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contra_id INTEGER NOT NULL REFERENCES contras(id),
      action TEXT NOT NULL,
      employee_id INTEGER REFERENCES employees(id),
      details TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS ap_payment_allocations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_id INTEGER NOT NULL REFERENCES ap_payments(id),
      bill_id INTEGER NOT NULL REFERENCES ap_bills(id),
      amount REAL NOT NULL
    )` },
    // Customer refund requests (routes/customer-refunds.js): a rental deposit
    // refund paid by bank transfer goes through Payables (Finance's rule,
    // 2026-12-01) — raised against the customer and the rental agreement
    // (+ the checkout that took the deposit), submitted → approved | rejected
    // → paid, or cancelled. Paying it records the refund on the agreement.
    { sql: `CREATE TABLE IF NOT EXISTS customer_refund_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_number TEXT UNIQUE NOT NULL,
      customer_id INTEGER REFERENCES customers(id),
      rental_agreement_id INTEGER NOT NULL REFERENCES rental_agreements(id),
      checkout_transaction_id INTEGER REFERENCES transactions(id),
      amount REAL NOT NULL,
      payee_name TEXT NOT NULL,
      bank_name TEXT NOT NULL,
      bank_branch TEXT,
      account_number TEXT NOT NULL,
      account_type TEXT,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'submitted',
      requested_by INTEGER REFERENCES employees(id),
      requested_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      approved_by INTEGER REFERENCES employees(id),
      approved_at DATETIME,
      approval_signature TEXT,
      rejected_by INTEGER REFERENCES employees(id),
      rejected_at DATETIME,
      rejection_reason TEXT,
      cancelled_by INTEGER REFERENCES employees(id),
      cancelled_at DATETIME,
      cancel_reason TEXT,
      paid_by INTEGER REFERENCES employees(id),
      paid_at DATETIME,
      payment_date TEXT,
      bank_account_id INTEGER REFERENCES ap_bank_accounts(id),
      payment_reference TEXT
    )` },
    { sql: 'CREATE INDEX IF NOT EXISTS idx_customer_refund_requests_agreement ON customer_refund_requests(rental_agreement_id, status)' },
    // Payment requests (routes/paymentRequests.js): the only way a vendor
    // gets paid. A request is for one vendor and one kind of payment —
    // 'invoice' (lines against open bills), 'quick' (described lines with no
    // bill; paying creates a bill per line) or 'advance' (against po_id; paid
    // as an unapplied ap_payments row that settles the PO's bills as they
    // come in). draft → submitted → approved | rejected → paid, or cancelled.
    // Only an approved request can be paid; payment_id is the ap_payments
    // row it became.
    { sql: `CREATE TABLE IF NOT EXISTS payment_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_number TEXT UNIQUE NOT NULL,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      request_type TEXT NOT NULL,
      po_id INTEGER REFERENCES purchase_orders(id),
      amount REAL NOT NULL DEFAULT 0,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      requested_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      submitted_at DATETIME,
      approved_by INTEGER REFERENCES employees(id),
      approved_at DATETIME,
      approval_signature TEXT,
      rejected_by INTEGER REFERENCES employees(id),
      rejected_at DATETIME,
      rejection_reason TEXT,
      payment_id INTEGER REFERENCES ap_payments(id),
      paid_by INTEGER REFERENCES employees(id),
      paid_at DATETIME,
      cancelled_by INTEGER REFERENCES employees(id),
      cancelled_at DATETIME,
      cancel_reason TEXT
    )` },
    // bill_id for an invoice line; description for a quick or advance line.
    { sql: `CREATE TABLE IF NOT EXISTS payment_request_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id INTEGER NOT NULL REFERENCES payment_requests(id) ON DELETE CASCADE,
      bill_id INTEGER REFERENCES ap_bills(id),
      description TEXT,
      amount REAL NOT NULL
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS payment_request_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id INTEGER NOT NULL REFERENCES payment_requests(id) ON DELETE CASCADE,
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT,
      file_size INTEGER,
      uploaded_by INTEGER REFERENCES employees(id),
      uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Lodgments (lib/lodgments.js): money taken to the bank. A line points at
    // where the money was collected (a counted drawer, a sale with no drawer,
    // an other receipt…) and how much of it this lodgment covers.
    { sql: `CREATE TABLE IF NOT EXISTS lodgments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lodgment_number TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL DEFAULT 'deposit',
      status TEXT NOT NULL DEFAULT 'draft',
      bank_account_id INTEGER NOT NULL REFERENCES ap_bank_accounts(id),
      currency TEXT NOT NULL,
      lodgment_date TEXT NOT NULL,
      reference TEXT,
      expected_amount REAL NOT NULL,
      actual_amount REAL,
      bank_charges REAL NOT NULL DEFAULT 0,
      variance_reason TEXT,
      remarks TEXT,
      statement_date TEXT,
      prepared_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      lodged_by INTEGER REFERENCES employees(id),
      lodged_at DATETIME,
      verified_by INTEGER REFERENCES employees(id),
      verified_at DATETIME,
      voided_by INTEGER REFERENCES employees(id),
      voided_at DATETIME,
      void_reason TEXT
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS lodgment_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lodgment_id INTEGER NOT NULL REFERENCES lodgments(id) ON DELETE CASCADE,
      source_type TEXT NOT NULL,
      source_id INTEGER NOT NULL,
      method TEXT NOT NULL,
      currency TEXT NOT NULL,
      amount REAL NOT NULL,
      fund_amount REAL NOT NULL,
      source TEXT,
      source_ref TEXT,
      cashier TEXT,
      received_from TEXT,
      collection_date TEXT,
      branch_id INTEGER,
      branch_name TEXT
    )` },
    // Money received outside the POS (by Accounts, property rent, other), so
    // it can be lodged. Posted to Books with its lodgment, to the account set
    // there for its category; books_reference is the entry it's already under,
    // if any, and then it isn't posted again.
    { sql: `CREATE TABLE IF NOT EXISTS lodgment_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_number TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL,
      received_date TEXT NOT NULL,
      branch_id INTEGER REFERENCES branches(id),
      received_from TEXT NOT NULL,
      method TEXT NOT NULL,
      currency TEXT NOT NULL,
      amount REAL NOT NULL,
      reference TEXT,
      description TEXT,
      books_reference TEXT,
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      voided_by INTEGER REFERENCES employees(id),
      voided_at DATETIME,
      void_reason TEXT
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS lodgment_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lodgment_id INTEGER NOT NULL REFERENCES lodgments(id) ON DELETE CASCADE,
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT,
      file_size INTEGER,
      uploaded_by INTEGER REFERENCES employees(id),
      uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS lodgment_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lodgment_id INTEGER NOT NULL REFERENCES lodgments(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      detail TEXT,
      employee_id INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS supplier_import_batch_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id INTEGER NOT NULL REFERENCES supplier_import_batches(id),
      supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
      supplier_number TEXT,
      row_label TEXT NOT NULL,
      action TEXT NOT NULL,
      duplicate_of_supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
      error_message TEXT,
      reverse_outcome TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // ── Shop Use (stock taken for company use — routes/shop-use.js, lib/shopUse.js) ──
    // A request moves through approval (approval_status) and, once approved,
    // fulfilment (fulfillment_status, from its lines' issued/cancelled
    // quantities). branch_id + department benefit from the items;
    // source_branch_id is the stock location supplying them. version goes up
    // on every amendment that needs reapproval.
    { sql: `CREATE TABLE IF NOT EXISTS shop_use_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_number TEXT UNIQUE NOT NULL,
      requested_by INTEGER REFERENCES employees(id),
      branch_id INTEGER REFERENCES branches(id),
      department TEXT,
      source_branch_id INTEGER REFERENCES branches(id),
      category TEXT NOT NULL,
      reason TEXT,
      equipment_ref TEXT,
      project_ref TEXT,
      notes TEXT,
      approval_status TEXT NOT NULL DEFAULT 'draft',
      fulfillment_status TEXT NOT NULL DEFAULT 'not_issued',
      total_estimated REAL NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      routed_rule_id INTEGER,
      routed_approvers TEXT,
      submitted_at DATETIME,
      decided_by INTEGER REFERENCES employees(id),
      decided_at DATETIME,
      decision_comment TEXT,
      approval_signature TEXT,
      cancelled_by INTEGER REFERENCES employees(id),
      cancelled_at DATETIME,
      cancel_reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // An inventory line (product_id) or the loan of a tool already on the
    // tool register (tool_id). Quantities are in the line's unit
    // (units_per stock units each); unit_cost is per line unit at the time
    // of the request — an estimate, the issue costs it again.
    { sql: `CREATE TABLE IF NOT EXISTS shop_use_request_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id INTEGER NOT NULL REFERENCES shop_use_requests(id) ON DELETE CASCADE,
      product_id INTEGER REFERENCES products(id),
      tool_id INTEGER,
      sku TEXT,
      description TEXT NOT NULL,
      uom_id INTEGER,
      unit_name TEXT,
      units_per REAL NOT NULL DEFAULT 1,
      qty_requested REAL NOT NULL DEFAULT 0,
      qty_approved REAL,
      approve_reason TEXT,
      qty_issued REAL NOT NULL DEFAULT 0,
      qty_cancelled REAL NOT NULL DEFAULT 0,
      cancel_reason TEXT,
      unit_cost REAL NOT NULL DEFAULT 0,
      equipment_ref TEXT,
      notes TEXT
    )` },
    // Decision history — every submit, approve, reject, return, amendment
    // and cancellation, with the request version it applied to.
    { sql: `CREATE TABLE IF NOT EXISTS shop_use_approvals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id INTEGER NOT NULL REFERENCES shop_use_requests(id) ON DELETE CASCADE,
      version INTEGER,
      action TEXT NOT NULL,
      employee_id INTEGER REFERENCES employees(id),
      comments TEXT,
      rule_id INTEGER,
      amount REAL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Approval routing (set by management): a rule matches a request when its
    // branch / department / category are blank or equal, and covers it when
    // max_amount is blank (no limit) or at least the request total.
    { sql: `CREATE TABLE IF NOT EXISTS shop_use_approval_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      branch_id INTEGER REFERENCES branches(id),
      department TEXT,
      category TEXT,
      max_amount REAL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS shop_use_rule_approvers (
      rule_id INTEGER NOT NULL REFERENCES shop_use_approval_rules(id) ON DELETE CASCADE,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      PRIMARY KEY (rule_id, employee_id)
    )` },
    // Finance's account mapping per category: the debit account (expense, or
    // an asset account for asset treatment) and the inventory account credited.
    // Petty cash categories: what a drawer payout was for, and the GL expense
    // account RetailPOS Books debits for it (credit: settings
    // petty_cash_cash_account, default 1000 Cash on Hand). See routes/drawers.js.
    { sql: `CREATE TABLE IF NOT EXISTS petty_cash_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      account_code TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS shop_use_accounts (
      category TEXT PRIMARY KEY,
      treatment TEXT NOT NULL DEFAULT 'expense',
      debit_account_code TEXT,
      debit_account_name TEXT,
      credit_account_code TEXT,
      credit_account_name TEXT,
      updated_by INTEGER REFERENCES employees(id),
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // One confirmed issue against a request. issue_key (sent by the client
    // per Confirm) makes a resubmitted issue return the first one instead of
    // issuing twice. Costs are inventory cost (products.cost) at issue.
    { sql: `CREATE TABLE IF NOT EXISTS shop_use_issues (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      issue_number TEXT UNIQUE NOT NULL,
      issue_key TEXT UNIQUE,
      request_id INTEGER NOT NULL REFERENCES shop_use_requests(id),
      request_version INTEGER,
      source_branch_id INTEGER REFERENCES branches(id),
      issued_by INTEGER REFERENCES employees(id),
      issued_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      recipient_employee_id INTEGER REFERENCES employees(id),
      recipient_name TEXT,
      acknowledged INTEGER NOT NULL DEFAULT 0,
      recipient_signature TEXT,
      comments TEXT,
      total_cost REAL NOT NULL DEFAULT 0
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS shop_use_issue_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      issue_id INTEGER NOT NULL REFERENCES shop_use_issues(id),
      request_line_id INTEGER NOT NULL REFERENCES shop_use_request_lines(id),
      product_id INTEGER REFERENCES products(id),
      tool_id INTEGER,
      quantity REAL NOT NULL,
      stock_units REAL NOT NULL DEFAULT 0,
      unit_cost REAL NOT NULL DEFAULT 0,
      line_cost REAL NOT NULL DEFAULT 0,
      condition TEXT,
      qty_returned REAL NOT NULL DEFAULT 0
    )` },
    // Returns of unused items (kind 'return') and authorized reversals of a
    // wrong issue (kind 'reversal', which also puts the quantity back as
    // outstanding on the request). Both go back at the original issue cost.
    { sql: `CREATE TABLE IF NOT EXISTS shop_use_returns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      return_number TEXT UNIQUE NOT NULL,
      return_key TEXT UNIQUE,
      kind TEXT NOT NULL DEFAULT 'return',
      issue_id INTEGER NOT NULL REFERENCES shop_use_issues(id),
      request_id INTEGER NOT NULL REFERENCES shop_use_requests(id),
      received_by INTEGER REFERENCES employees(id),
      received_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      reason TEXT,
      total_cost REAL NOT NULL DEFAULT 0
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS shop_use_return_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      return_id INTEGER NOT NULL REFERENCES shop_use_returns(id),
      issue_line_id INTEGER NOT NULL REFERENCES shop_use_issue_lines(id),
      quantity REAL NOT NULL,
      stock_units REAL NOT NULL DEFAULT 0,
      condition TEXT NOT NULL DEFAULT 'good',
      restocked INTEGER NOT NULL DEFAULT 1,
      line_cost REAL NOT NULL DEFAULT 0,
      notes TEXT
    )` },
    // The accounting entry for one issue or return, delivered to RetailPOS
    // Books (GET /shop-use/postings-feed → POST /shop-use/postings-ack).
    // UNIQUE(source_type, source_id) keeps it to one entry per document.
    // Reconciliation (Finance) is recorded on the same row.
    { sql: `CREATE TABLE IF NOT EXISTS shop_use_postings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_type TEXT NOT NULL,
      source_id INTEGER NOT NULL,
      reference TEXT NOT NULL,
      request_id INTEGER NOT NULL REFERENCES shop_use_requests(id),
      posting_date DATE NOT NULL,
      branch_id INTEGER REFERENCES branches(id),
      department TEXT,
      category TEXT,
      debit_account_code TEXT,
      credit_account_code TEXT,
      amount REAL NOT NULL DEFAULT 0,
      memo TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      external_ref TEXT,
      posted_amount REAL,
      posted_at DATETIME,
      recon_status TEXT NOT NULL DEFAULT 'unreconciled',
      reconciled_by INTEGER REFERENCES employees(id),
      reconciled_at DATETIME,
      recon_comment TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(source_type, source_id)
    )` },
    // Custody register for reusable tools. source 'inventory' = taken out of
    // saleable stock for good by a Shop Use issue; 'register' = a company
    // tool entered on the register directly, which is lent out and returned.
    { sql: `CREATE TABLE IF NOT EXISTS shop_use_tools (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tool_number TEXT UNIQUE NOT NULL,
      description TEXT NOT NULL,
      serial_number TEXT,
      product_id INTEGER REFERENCES products(id),
      source TEXT NOT NULL DEFAULT 'register',
      status TEXT NOT NULL DEFAULT 'available',
      custodian_employee_id INTEGER REFERENCES employees(id),
      custodian_name TEXT,
      branch_id INTEGER REFERENCES branches(id),
      department TEXT,
      location TEXT,
      condition TEXT,
      issued_at DATETIME,
      request_id INTEGER REFERENCES shop_use_requests(id),
      issue_id INTEGER REFERENCES shop_use_issues(id),
      issue_line_id INTEGER REFERENCES shop_use_issue_lines(id),
      unit_cost REAL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS shop_use_tool_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tool_id INTEGER NOT NULL REFERENCES shop_use_tools(id),
      event TEXT NOT NULL,
      custodian_employee_id INTEGER REFERENCES employees(id),
      custodian_name TEXT,
      branch_id INTEGER REFERENCES branches(id),
      department TEXT,
      location TEXT,
      condition TEXT,
      notes TEXT,
      request_id INTEGER,
      issue_id INTEGER,
      employee_id INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS shop_use_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id INTEGER NOT NULL REFERENCES shop_use_requests(id) ON DELETE CASCADE,
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT,
      file_size INTEGER,
      uploaded_by INTEGER REFERENCES employees(id),
      uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
    // Append-only trail of every Shop Use action (never updated or deleted).
    { sql: `CREATE TABLE IF NOT EXISTS shop_use_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id INTEGER,
      entity TEXT NOT NULL,
      entity_id INTEGER,
      action TEXT NOT NULL,
      details TEXT,
      employee_id INTEGER REFERENCES employees(id),
      employee_name TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )` },
  ], 'write');

  // Migrations — each in its own try/catch
  const migrations = [
    'ALTER TABLE employees ADD COLUMN security_group_id INTEGER REFERENCES security_groups(id)',
    'ALTER TABLE employees ADD COLUMN default_branch_id INTEGER REFERENCES branches(id)',
    'ALTER TABLE customers ADD COLUMN credit_limit REAL DEFAULT 0',
    'ALTER TABLE customers ADD COLUMN account_balance REAL DEFAULT 0',
    'ALTER TABLE customers ADD COLUMN credit_enabled INTEGER DEFAULT 0',
    "ALTER TABLE customers ADD COLUMN customer_type TEXT DEFAULT 'cash'",
    'ALTER TABLE customers ADD COLUMN credit_terms_days INTEGER DEFAULT 30',
    'ALTER TABLE customers ADD COLUMN account_blocked INTEGER DEFAULT 0',
    'ALTER TABLE transactions ADD COLUMN branch_id INTEGER REFERENCES branches(id)',
    'ALTER TABLE transactions ADD COLUMN is_credit INTEGER DEFAULT 0',
    'ALTER TABLE employees ADD COLUMN password TEXT',
    'ALTER TABLE employees ADD COLUMN must_change_password INTEGER DEFAULT 0',
    'ALTER TABLE products ADD COLUMN supplier_id INTEGER REFERENCES suppliers(id)',
    'ALTER TABLE branches ADD COLUMN currency TEXT',
    'ALTER TABLE branches ADD COLUMN is_warehouse INTEGER DEFAULT 0',
    'ALTER TABLE transactions ADD COLUMN drawer_session_id INTEGER REFERENCES drawer_sessions(id)',
    'ALTER TABLE transactions ADD COLUMN voided_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE transactions ADD COLUMN voided_at DATETIME',
    'ALTER TABLE transactions ADD COLUMN promotion_code TEXT',
    'ALTER TABLE transactions ADD COLUMN promotion_name TEXT',
    'ALTER TABLE transaction_items ADD COLUMN variation_id INTEGER REFERENCES product_variations(id)',
    'ALTER TABLE transaction_items ADD COLUMN variation_name TEXT',
    'ALTER TABLE products ADD COLUMN image_path TEXT',
    "ALTER TABLE purchase_requests ADD COLUMN request_type TEXT DEFAULT 'sale_items'",
    'ALTER TABLE purchase_requests ADD COLUMN approved_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE purchase_requests ADD COLUMN approved_at DATETIME',
    'ALTER TABLE purchase_requests ADD COLUMN rejection_reason TEXT',
    "ALTER TABLE purchase_request_items ADD COLUMN item_type TEXT DEFAULT 'sale'",
    'ALTER TABLE suppliers ADD COLUMN is_local INTEGER DEFAULT 0',
    'ALTER TABLE purchase_requests ADD COLUMN supplier_id INTEGER REFERENCES suppliers(id)',
    'ALTER TABLE purchase_requests ADD COLUMN currency TEXT',
    'ALTER TABLE purchase_requests ADD COLUMN is_online_purchase INTEGER DEFAULT 0',
    'ALTER TABLE purchase_requests ADD COLUMN tax_rate REAL DEFAULT 0',
    'ALTER TABLE purchase_requests ADD COLUMN tax_amount REAL DEFAULT 0',
    'ALTER TABLE purchase_request_items ADD COLUMN product_url TEXT',
    'ALTER TABLE products ADD COLUMN is_service INTEGER DEFAULT 0',
    'ALTER TABLE products ADD COLUMN unit TEXT',
    'ALTER TABLE transactions ADD COLUMN source_return_id INTEGER REFERENCES returns(id)',
    'ALTER TABLE transactions ADD COLUMN store_credit_applied REAL DEFAULT 0',
    'ALTER TABLE customers ADD COLUMN tax_exempt INTEGER DEFAULT 0',
    'ALTER TABLE customers ADD COLUMN tax_exemption_number TEXT',
    'ALTER TABLE transactions ADD COLUMN tax_exempt INTEGER DEFAULT 0',
    'ALTER TABLE transactions ADD COLUMN tax_exemption_number TEXT',
    'ALTER TABLE transactions ADD COLUMN approval_code TEXT',
    'ALTER TABLE drawer_reconciliations ADD COLUMN direct_deposit_counted REAL DEFAULT 0',
    // The opening float, counted out and handed back before the cash count —
    // so cash_counted is takings only. NULL on older reconciliations, whose
    // cash_counted still includes the float (lib/drawerReport.js).
    'ALTER TABLE drawer_reconciliations ADD COLUMN float_returned REAL',
    // Exchange rates ({"USD":0.0064} — units per 1 base) used to value the
    // foreign notes counted, so the report keeps the rate of that day.
    'ALTER TABLE drawer_reconciliations ADD COLUMN fx_rates TEXT',
    'ALTER TABLE drawer_reconciliations ADD COLUMN tax_exempt_tender_counted REAL DEFAULT 0',
    // card_counted by kind, for lodgments (they settle separately). NULL = a
    // count from before the split; card_counted stays their sum.
    'ALTER TABLE drawer_reconciliations ADD COLUMN debit_card_counted REAL',
    'ALTER TABLE drawer_reconciliations ADD COLUMN credit_card_counted REAL',
    // RetailPOS Books' answer for a verified lodgment: posted (gl_ref = its
    // entry), waiting / failed (gl_error, tried again each sync), reversed.
    'ALTER TABLE lodgments ADD COLUMN gl_status TEXT',
    'ALTER TABLE lodgments ADD COLUMN gl_ref TEXT',
    'ALTER TABLE lodgments ADD COLUMN gl_error TEXT',
    'ALTER TABLE lodgments ADD COLUMN gl_posted_at DATETIME',
    'ALTER TABLE products ADD COLUMN online_available INTEGER DEFAULT 0',
    'ALTER TABLE products ADD COLUMN web_allotment INTEGER',
    "ALTER TABLE transactions ADD COLUMN source TEXT DEFAULT 'pos'",
    "ALTER TABLE transactions ADD COLUMN fulfillment_status TEXT DEFAULT 'pending'",
    'ALTER TABLE purchase_order_items ADD COLUMN quantity_damaged INTEGER DEFAULT 0',
    'ALTER TABLE purchase_order_items ADD COLUMN damage_notes TEXT',
    'ALTER TABLE purchase_orders ADD COLUMN grn_sent_at DATETIME',
    'ALTER TABLE shipments ADD COLUMN transaction_id INTEGER REFERENCES transactions(id)',
    'ALTER TABLE products ADD COLUMN is_rental INTEGER DEFAULT 0',
    "ALTER TABLE products ADD COLUMN rental_rate_type TEXT DEFAULT 'daily'", // superseded by the daily/weekly/monthly/hourly rate columns below — dead column, kept for additive-migration compat
    'ALTER TABLE products ADD COLUMN rental_rate REAL DEFAULT 0', // now means "daily rate"
    'ALTER TABLE products ADD COLUMN rental_deposit REAL DEFAULT 0', // dead — deposit is now derived (= computed rental fee), not a catalog value
    'ALTER TABLE products ADD COLUMN rental_late_fee_rate REAL DEFAULT 0', // dead — overage is now billed via the tiered rate columns, not a flat late fee
    'ALTER TABLE products ADD COLUMN replacement_value REAL DEFAULT 0',
    "ALTER TABLE products ADD COLUMN rental_classification TEXT DEFAULT 'tool'",
    'ALTER TABLE products ADD COLUMN rental_weekly_rate REAL DEFAULT 0',
    'ALTER TABLE products ADD COLUMN rental_monthly_rate REAL DEFAULT 0',
    'ALTER TABLE products ADD COLUMN rental_hourly_rate REAL DEFAULT 0',
    'ALTER TABLE products ADD COLUMN is_accessory INTEGER DEFAULT 0',
    'ALTER TABLE rental_agreements ADD COLUMN checkout_datetime DATETIME DEFAULT CURRENT_TIMESTAMP',
    'ALTER TABLE rental_agreements ADD COLUMN duration_adjustment_total REAL NOT NULL DEFAULT 0',
    'ALTER TABLE rental_agreements ADD COLUMN tax_adjustment_total REAL NOT NULL DEFAULT 0',
    'ALTER TABLE rental_agreement_items ADD COLUMN parent_item_id INTEGER REFERENCES rental_agreement_items(id)',
    "ALTER TABLE rental_agreement_items ADD COLUMN rental_classification TEXT DEFAULT 'tool'",
    'ALTER TABLE rental_agreement_items ADD COLUMN daily_rate REAL DEFAULT 0',
    'ALTER TABLE rental_agreement_items ADD COLUMN weekly_rate REAL DEFAULT 0',
    'ALTER TABLE rental_agreement_items ADD COLUMN monthly_rate REAL DEFAULT 0',
    'ALTER TABLE rental_agreement_items ADD COLUMN hourly_rate REAL DEFAULT 0',
    'ALTER TABLE rental_agreement_items ADD COLUMN tax_rate REAL DEFAULT 0',
    'ALTER TABLE rental_agreement_items ADD COLUMN is_mandatory INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE rental_agreement_items ADD COLUMN final_rental_fee REAL NOT NULL DEFAULT 0',
    'ALTER TABLE quotation_items ADD COLUMN is_temp_item INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE quotation_items ADD COLUMN purchase_request_id INTEGER REFERENCES purchase_requests(id)',
    'ALTER TABLE purchase_request_items ADD COLUMN quotation_item_id INTEGER REFERENCES quotation_items(id)',
    'ALTER TABLE purchase_order_items ADD COLUMN quotation_item_id INTEGER REFERENCES quotation_items(id)',
    'ALTER TABLE transactions ADD COLUMN void_reason TEXT',
    'ALTER TABLE rental_agreements ADD COLUMN cancellation_reason TEXT',
    'ALTER TABLE rental_agreements ADD COLUMN cancelled_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE rental_agreements ADD COLUMN cancelled_at DATETIME',
    'ALTER TABLE branch_transfers ADD COLUMN quote_id INTEGER REFERENCES quotations(id)',
    // Rental quotes: quote_type distinguishes a rental quote from a retail
    // one; due_date is the rental period end (distinct from valid_until,
    // which is the quote's price-expiry date); converted_to_agreement_id
    // mirrors converted_to_tx but points at the pending rental_agreements
    // row created on convert (rentals never repoint this after convert,
    // since the agreement's row id never changes across its lifecycle).
    "ALTER TABLE quotations ADD COLUMN quote_type TEXT DEFAULT 'retail'",
    'ALTER TABLE quotations ADD COLUMN due_date DATE',
    'ALTER TABLE quotations ADD COLUMN converted_to_agreement_id INTEGER REFERENCES rental_agreements(id)',
    // Rental-quote item structure — mirrors rental_agreement_items' grouping
    // (parent_item_id links an accessory to its parent line) and condition
    // tracking, without the rate-snapshot columns since real rates are
    // always re-read fresh from products at both estimate and convert time.
    'ALTER TABLE quotation_items ADD COLUMN parent_item_id INTEGER REFERENCES quotation_items(id)',
    'ALTER TABLE quotation_items ADD COLUMN is_mandatory INTEGER DEFAULT 0',
    'ALTER TABLE quotation_items ADD COLUMN condition_out TEXT',
    // Deposits & Credit Notes tab: when a return leaves a refund due (the
    // deposit exceeded actual fees+damage — see routes/rentals.js's return
    // handler) and the rental wasn't billed to a credit account (those
    // already settle automatically via account_balance), staff can issue
    // that amount as a credit note instead of a cash/card refund. Recorded
    // here rather than inferred, since it's a one-time deliberate action —
    // not something to re-derive from the settlement transaction each time.
    'ALTER TABLE rental_agreements ADD COLUMN credit_note_amount REAL DEFAULT 0',
    'ALTER TABLE rental_agreements ADD COLUMN credit_note_issued_at DATETIME',
    'ALTER TABLE rental_agreements ADD COLUMN credit_note_issued_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE products ADD COLUMN is_layaway_eligible INTEGER DEFAULT 0',
    // Settings → Layaway "Markup (%)" in effect when the plan was created —
    // snapshotted so a later settings change can't reprice an open plan.
    // layaway_plan_items.unit_price already includes it; base_unit_price is
    // the regular shelf price it was marked up from.
    'ALTER TABLE layaway_plans ADD COLUMN markup_percent REAL NOT NULL DEFAULT 0',
    'ALTER TABLE layaway_plan_items ADD COLUMN base_unit_price REAL',
    // Reopening a completed layaway (PATCH /layaway/plans/:id/reopen): the
    // payment that completed it is refunded and marked reversed, and stops
    // counting towards amount_paid; layaway_reopenings logs each one.
    // Layaway money goes through a till (2026-12-09): a plan made, or an
    // installment asked for, by someone with no open drawer waits in POS Hold
    // Recall — status 'pending_deposit' (nothing set aside yet), or an active
    // plan with pending_amount set — until a cashier takes it.
    'ALTER TABLE layaway_plans ADD COLUMN pending_amount REAL',
    'ALTER TABLE layaway_plans ADD COLUMN pending_requested_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE layaway_plans ADD COLUMN pending_requested_at DATETIME',
    'ALTER TABLE layaway_plans ADD COLUMN pending_note TEXT',
    'ALTER TABLE layaway_payments ADD COLUMN reversed_at DATETIME',
    'ALTER TABLE layaway_payments ADD COLUMN reversed_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE layaway_payments ADD COLUMN reopening_id INTEGER',
    `CREATE TABLE IF NOT EXISTS layaway_reopenings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id INTEGER NOT NULL REFERENCES layaway_plans(id),
      payment_id INTEGER NOT NULL REFERENCES layaway_payments(id),
      completion_transaction_id INTEGER REFERENCES transactions(id),
      amount REAL NOT NULL,
      refund_method TEXT,
      refund_transaction_id INTEGER REFERENCES transactions(id),
      drawer_session_id INTEGER REFERENCES drawer_sessions(id),
      amount_paid_after REAL NOT NULL,
      reason TEXT NOT NULL,
      authorized_by INTEGER REFERENCES employees(id),
      employee_id INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    // Rental issue/dispatch phase — an agreement now sits at 'awaiting_issue'
    // between payment (checkout) and the rental clock actually starting;
    // checkout_datetime/checkout_date are left unset until PATCH .../issue
    // writes them for real (see routes/rentals.js). Delivery (to the
    // customer) is captured at issue time; pickup (from the customer) at
    // return time; both plus an optional equipment operator fee are folded
    // into the return-time settlement rather than collected separately.
    'ALTER TABLE employees ADD COLUMN is_driver INTEGER DEFAULT 0',
    'ALTER TABLE employees ADD COLUMN is_operator INTEGER DEFAULT 0',
    'ALTER TABLE rental_agreements ADD COLUMN issued_at DATETIME',
    'ALTER TABLE rental_agreements ADD COLUMN issued_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE rental_agreements ADD COLUMN delivery_required INTEGER DEFAULT 0',
    'ALTER TABLE rental_agreements ADD COLUMN delivery_cost REAL DEFAULT 0',
    'ALTER TABLE rental_agreements ADD COLUMN delivery_driver_id INTEGER REFERENCES employees(id)',
    'ALTER TABLE rental_agreements ADD COLUMN pickup_required INTEGER DEFAULT 0',
    'ALTER TABLE rental_agreements ADD COLUMN pickup_cost REAL DEFAULT 0',
    'ALTER TABLE rental_agreements ADD COLUMN pickup_driver_id INTEGER REFERENCES employees(id)',
    'ALTER TABLE rental_agreements ADD COLUMN operator_required INTEGER DEFAULT 0',
    'ALTER TABLE rental_agreements ADD COLUMN operator_id INTEGER REFERENCES employees(id)',
    'ALTER TABLE rental_agreements ADD COLUMN operator_fee REAL DEFAULT 0',
    // Delivery address is captured at hold-creation time (alongside the
    // existing generic `notes` column) — blank means "use the customer's
    // address on file," only set when delivery is somewhere else.
    'ALTER TABLE rental_agreements ADD COLUMN delivery_address TEXT',
    // Rental quotations now capture the same delivery/pickup/operator
    // selections as the New Rental form, at quote-creation time — carried
    // through to the rental_agreements row when the quote is converted
    // (see POST /quotations/:id/convert), so a converted quote behaves
    // identically to an agreement created directly from New Rental.
    'ALTER TABLE quotations ADD COLUMN delivery_required INTEGER DEFAULT 0',
    'ALTER TABLE quotations ADD COLUMN delivery_cost REAL DEFAULT 0',
    'ALTER TABLE quotations ADD COLUMN delivery_address TEXT',
    'ALTER TABLE quotations ADD COLUMN pickup_required INTEGER DEFAULT 0',
    'ALTER TABLE quotations ADD COLUMN pickup_cost REAL DEFAULT 0',
    'ALTER TABLE quotations ADD COLUMN operator_required INTEGER DEFAULT 0',
    'ALTER TABLE quotations ADD COLUMN operator_fee REAL DEFAULT 0',
    // Rental customer compliance docs — only meaningful when
    // is_rental_customer is set; captured on the same Add/Edit Customer form
    // (checking "Rental Customer" reveals these fields). The ID scan is an
    // uploaded file (POST /customers/:id/id-scan, same Cloudinary-or-local
    // pattern as product images); proof of address and the reference are
    // plain data entry — no upload requested for those.
    'ALTER TABLE customers ADD COLUMN is_rental_customer INTEGER DEFAULT 0',
    'ALTER TABLE customers ADD COLUMN rental_id_type TEXT',
    'ALTER TABLE customers ADD COLUMN rental_id_number TEXT',
    'ALTER TABLE customers ADD COLUMN rental_id_scan_path TEXT',
    'ALTER TABLE customers ADD COLUMN rental_address_proof_type TEXT',
    'ALTER TABLE customers ADD COLUMN rental_address_proof_details TEXT',
    'ALTER TABLE customers ADD COLUMN rental_reference_name TEXT',
    'ALTER TABLE customers ADD COLUMN rental_reference_phone TEXT',
    'ALTER TABLE customers ADD COLUMN rental_reference_relationship TEXT',
    'ALTER TABLE products ADD COLUMN model_number TEXT',
    'ALTER TABLE products ADD COLUMN size TEXT',
    'ALTER TABLE products ADD COLUMN brand TEXT',
    'ALTER TABLE products ADD COLUMN taxable INTEGER DEFAULT 1',
    // Explicit "the customer will collect this themselves" flag on the New
    // Rental form — mutually exclusive with delivery_required in the UI, but
    // stored as its own column rather than inferred from delivery being off,
    // so dispatch/issue screens can show a deliberate "Customer Pickup" state
    // instead of just blank/not-applicable.
    'ALTER TABLE rental_agreements ADD COLUMN customer_pickup INTEGER DEFAULT 0',
    // One active discount card per customer, entered on their profile — the
    // card is "activated" simply by having both fields set. Uniqueness of
    // discount_card_number across customers and existence of the referenced
    // type are enforced in routes/customers.js rather than at the schema
    // level (SQLite's ALTER TABLE ADD COLUMN can't add a UNIQUE constraint).
    'ALTER TABLE customers ADD COLUMN discount_card_type_id INTEGER REFERENCES discount_card_types(id)',
    'ALTER TABLE customers ADD COLUMN discount_card_number TEXT',
    // Products created by linking a received PO item back to a quotation's
    // "Q" item (see routes/purchase-orders.js link-product) were purchased to
    // fulfill one specific quote, not stocked for general sale — keep them
    // out of the normal Inventory list until someone explicitly promotes
    // them via PATCH /products/:id/promote-to-inventory.
    'ALTER TABLE products ADD COLUMN is_non_inventory INTEGER NOT NULL DEFAULT 0',
    // One active cash-back card per customer, same shape/reasoning as the
    // discount-card columns above — uniqueness/existence enforced in
    // routes/customers.js. cash_back_last_redeemed_at drives the optional
    // redemption cooldown (see cash_back_card_types.min_redeem_days).
    'ALTER TABLE customers ADD COLUMN cash_back_card_type_id INTEGER REFERENCES cash_back_card_types(id)',
    'ALTER TABLE customers ADD COLUMN cash_back_card_number TEXT',
    'ALTER TABLE customers ADD COLUMN cash_back_last_redeemed_at DATETIME',
    // Mirrors store_credit_applied — how much of this sale was paid with
    // redeemed cash-back value, for the receipt line and audit trail.
    'ALTER TABLE transactions ADD COLUMN cash_back_applied REAL DEFAULT 0',
    // Who started the ticket, when that's someone other than the cashier who
    // rang it up (employee_id) — e.g. a salesperson who built and held the
    // cart, or the quote's creator. NULL on older rows means "same as
    // employee_id"; readers COALESCE the two.
    'ALTER TABLE transactions ADD COLUMN created_by INTEGER REFERENCES employees(id)',
    // The Salesperson picked on the POS ticket (an is_salesperson employee),
    // when it isn't the cashier — the sale counts toward their targets
    // (routes/sales-targets.js). NULL = the cashier (employee_id) made it.
    'ALTER TABLE transactions ADD COLUMN salesperson_id INTEGER REFERENCES employees(id)',
    // Raw serial number on an "SN" line (see lib/serialNumber.js) — the line's
    // product_name already reads "SN: <serial>"; this copy is for lookups.
    'ALTER TABLE transaction_items ADD COLUMN serial_number TEXT',
    'ALTER TABLE quotation_items ADD COLUMN serial_number TEXT',
    // "Overdue" is otherwise computed live (due_date vs today) with no
    // stored status — this column only exists to stop the overdue-rental
    // poller (server.js) from re-logging the same CRM activity on every
    // tick once a rental has already been flagged.
    'ALTER TABLE rental_agreements ADD COLUMN overdue_notified_at DATETIME',
    // Chain-of-custody checkpoints, required (not optional) to complete
    // issue/return — a security guard confirms the item leaving/returning,
    // the customer signs for it at issue, and a driver confirms collecting
    // it at return. is_security mirrors is_driver/is_operator above: a flag
    // that filters the security-employee dropdown in the Issue/Return
    // modals. return_driver_employee_id is deliberately separate from the
    // existing pickup_driver_id (a paid-service assignment, only used when
    // pickup_required) — this one is a security check applied to every
    // return regardless of whether pickup service was purchased.
    'ALTER TABLE employees ADD COLUMN is_security INTEGER DEFAULT 0',
    'ALTER TABLE rental_agreements ADD COLUMN issue_security_employee_id INTEGER REFERENCES employees(id)',
    'ALTER TABLE rental_agreements ADD COLUMN issue_security_confirmed_at DATETIME',
    'ALTER TABLE rental_agreements ADD COLUMN issue_customer_signature TEXT',
    'ALTER TABLE rental_agreements ADD COLUMN return_security_employee_id INTEGER REFERENCES employees(id)',
    'ALTER TABLE rental_agreements ADD COLUMN return_security_confirmed_at DATETIME',
    'ALTER TABLE rental_agreements ADD COLUMN return_driver_employee_id INTEGER REFERENCES employees(id)',
    'ALTER TABLE rental_agreements ADD COLUMN return_driver_confirmed_at DATETIME',
    // The guard's part of the checkpoint was originally just picking their
    // name (a "check off") — upgraded to an actual drawn signature at both
    // Issue and Return, stored separately from issue_customer_signature so
    // the two are never conflated in the UI (each has its own View button).
    'ALTER TABLE rental_agreements ADD COLUMN issue_security_signature TEXT',
    'ALTER TABLE rental_agreements ADD COLUMN return_security_signature TEXT',
    // The driver's signature at return — only collected (and only required)
    // when the rental actually paid for pickup service; return_driver_employee_id
    // now doubles as that same driver (see routes/rentals.js's /return handler),
    // so a walk-in return with no pickup shows no driver field at all.
    'ALTER TABLE rental_agreements ADD COLUMN return_driver_signature TEXT',
    // Customer PO reference for credit-account rentals — required at
    // checkout finalize when payment_method is 'credit' (see routes/rentals.js).
    'ALTER TABLE rental_agreements ADD COLUMN customer_po_number TEXT',
    'ALTER TABLE rental_agreements ADD COLUMN customer_po_attachment_path TEXT',
    'ALTER TABLE rental_agreements ADD COLUMN customer_po_attachment_name TEXT',
    // Whether the agreement is currently paused (maintenance/replacement/
    // other) — full history lives in rental_agreement_pauses; this is a
    // denormalized flag for cheap list/status-badge checks.
    'ALTER TABLE rental_agreements ADD COLUMN is_paused INTEGER NOT NULL DEFAULT 0',
    // Per-branch retail price adjustment — a positive or negative percentage
    // applied to products.price wherever a branch context is known (POS,
    // Quotations, Reports' retail-value figures). See routes/products.js's
    // branch-scoped GET / for where this gets applied.
    'ALTER TABLE branches ADD COLUMN price_tier_percent REAL NOT NULL DEFAULT 0',
    // Links a branch_transfers/purchase_request_items row back to the work
    // order that auto-created it — same pattern as the existing quote_id /
    // quotation_item_id columns on these same two tables.
    'ALTER TABLE branch_transfers ADD COLUMN work_order_id INTEGER REFERENCES work_orders(id)',
    'ALTER TABLE purchase_request_items ADD COLUMN work_order_item_id INTEGER REFERENCES work_order_items(id)',
    // The balance collected when the customer picks up the item — labor +
    // consumables + parts, less the deposit already paid. Mirrors
    // assessment_transaction_id / deposit_transaction_id above.
    'ALTER TABLE work_orders ADD COLUMN final_transaction_id INTEGER REFERENCES transactions(id)',
    // A "Q" line — a part the WO needs that isn't in the catalog yet — mirrors
    // quotation_items.is_temp_item exactly: no product_id, flows through the
    // same PR/PO purchasing pipeline, and gets flipped back to a real
    // product_id once received (see routes/purchase-orders.js's
    // link-product). is_customer_supplied marks the other kind of
    // non-catalog line: the customer brought their own part, so it's tracked
    // for the technician but never sourced, purchased, or charged.
    'ALTER TABLE work_order_items ADD COLUMN is_temp_item INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE work_order_items ADD COLUMN is_customer_supplied INTEGER NOT NULL DEFAULT 0',
    // Same "Q" item close-the-loop link purchase_order_items already has for
    // quotation_item_id, scoped to work_order_items instead.
    'ALTER TABLE purchase_order_items ADD COLUMN work_order_item_id INTEGER REFERENCES work_order_items(id)',
    // Missed-pickup workflow: when a pickup-required rental's due date/time
    // passes without the item having come back, server.js auto-pauses the
    // agreement (reason='missed_pickup', paused_by/authorized_by NULL — no
    // human present to enter the usual manager PIN). These columns live on
    // the pause row itself (not the agreement) so the outreach/decision is
    // tied to that specific missed-pickup incident, same as the rest of that
    // row's history — a rental that misses pickup more than once keeps each
    // incident's own record.
    'ALTER TABLE rental_agreement_pauses ADD COLUMN contact_method TEXT',
    'ALTER TABLE rental_agreement_pauses ADD COLUMN contact_notes TEXT',
    'ALTER TABLE rental_agreement_pauses ADD COLUMN customer_confirmation TEXT',
    'ALTER TABLE rental_agreement_pauses ADD COLUMN confirmed_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE rental_agreement_pauses ADD COLUMN confirmed_at DATETIME',
    // When set, the pause resumes itself at this time (scheduled resumption).
    'ALTER TABLE rental_agreement_pauses ADD COLUMN scheduled_resume_at DATETIME',
    'ALTER TABLE rental_scheduled_pauses ADD COLUMN series_id INTEGER REFERENCES rental_pause_series(id)',
    'ALTER TABLE rental_scheduled_pauses ADD COLUMN occurrence_date TEXT',
    // frequency='weekdays': the days (0 = Sunday) a stop starts on, e.g. '1,2,3,4,5'.
    'ALTER TABLE rental_pause_series ADD COLUMN days TEXT',
    // Notations on stopping/starting a rental (owner's request, 2026-12-08):
    // what was done when a pause ended early or after the shop work, who
    // cancelled a booked/repeating stop and why, and the manager who
    // authorised cancelling a paid rental (rentals_cancel_authorize PIN).
    'ALTER TABLE rental_agreement_pauses ADD COLUMN resume_notes TEXT',
    'ALTER TABLE rental_scheduled_pauses ADD COLUMN cancelled_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE rental_scheduled_pauses ADD COLUMN cancelled_at DATETIME',
    'ALTER TABLE rental_pause_series ADD COLUMN cancel_reason TEXT',
    'ALTER TABLE rental_pause_series ADD COLUMN cancelled_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE rental_pause_series ADD COLUMN cancelled_at DATETIME',
    'ALTER TABLE rental_agreements ADD COLUMN cancel_authorized_by INTEGER REFERENCES employees(id)',
    // Booked and recurring stops are signed (owner's request, 2026-12-08):
    // the customer agreeing to the stop schedule (name + pad) and the
    // authorising manager (their saved approval signature, or one drawn).
    'ALTER TABLE rental_scheduled_pauses ADD COLUMN customer_signature TEXT',
    'ALTER TABLE rental_scheduled_pauses ADD COLUMN customer_signed_name TEXT',
    'ALTER TABLE rental_scheduled_pauses ADD COLUMN manager_signature TEXT',
    'ALTER TABLE rental_pause_series ADD COLUMN customer_signature TEXT',
    'ALTER TABLE rental_pause_series ADD COLUMN customer_signed_name TEXT',
    'ALTER TABLE rental_pause_series ADD COLUMN manager_signature TEXT',
    // Manager sign-off on issuing a rental, next to the guard's and the
    // customer's (owner's request, 2026-12-22): rentals_issue_authorize.
    'ALTER TABLE rental_agreements ADD COLUMN issue_manager_id INTEGER REFERENCES employees(id)',
    'ALTER TABLE rental_agreements ADD COLUMN issue_manager_signature TEXT',
    'ALTER TABLE rental_agreements ADD COLUMN issue_manager_confirmed_at DATETIME',
    // Dispatch schedule: when a rental's delivery / pickup is booked to
    // happen (start, optional end of the window), set from Rental Dispatch →
    // Schedule (PATCH /rentals/agreements/:id/schedule-dispatch). The driver
    // goes in the existing delivery_driver_id / pickup_driver_id.
    'ALTER TABLE rental_agreements ADD COLUMN delivery_scheduled_start DATETIME',
    'ALTER TABLE rental_agreements ADD COLUMN delivery_scheduled_end DATETIME',
    'ALTER TABLE rental_agreements ADD COLUMN delivery_schedule_notes TEXT',
    'ALTER TABLE rental_agreements ADD COLUMN pickup_scheduled_start DATETIME',
    'ALTER TABLE rental_agreements ADD COLUMN pickup_scheduled_end DATETIME',
    'ALTER TABLE rental_agreements ADD COLUMN pickup_schedule_notes TEXT',
    // Where a pickup driver collects the item from — always asked, like
    // delivery_address, never assumed from the customer's address on file.
    'ALTER TABLE rental_agreements ADD COLUMN pickup_address TEXT',
    'ALTER TABLE quotations ADD COLUMN pickup_address TEXT',
    // Pickup changed after payment (PATCH /rentals/agreements/:id/pickup-service):
    // pickup_cost_charged is the pickup fee actually paid at checkout, and
    // service_adjustment_total the difference still to settle at return
    // (+ owed for a pickup added, - credit for one cancelled). It's part of
    // the settlement balance everywhere damage/duration/tax adjustments are.
    'ALTER TABLE rental_agreements ADD COLUMN pickup_cost_charged REAL',
    'ALTER TABLE rental_agreements ADD COLUMN service_adjustment_total REAL NOT NULL DEFAULT 0',
    // Rate chosen when the rental was set up ('daily'/'weekly'/'monthly');
    // NULL = automatic from the rental length. Caps the tier billed — see
    // lib/rentalPricing.js's ratePlan.
    'ALTER TABLE rental_agreements ADD COLUMN rate_plan TEXT',
    'ALTER TABLE quotations ADD COLUMN rate_plan TEXT',
    // Copied onto each line so every fee calculation that reads the line
    // (checkout, return, swaps, documents) applies it.
    'ALTER TABLE rental_agreement_items ADD COLUMN rate_plan TEXT',
    // Special Project rental lines pick their own rate (each has its own period).
    'ALTER TABLE quotation_items ADD COLUMN rate_plan TEXT',
    // Purchase order line tax + vendor discount (lib/poLines.js): tax_option
    // 'local' (GCT at the store's tax_rate, snapshotted in tax_rate) or
    // 'none' (overseas vendor); vendor_discount comes off the line before tax.
    "ALTER TABLE purchase_order_items ADD COLUMN tax_option TEXT NOT NULL DEFAULT 'none'",
    'ALTER TABLE purchase_order_items ADD COLUMN tax_rate REAL NOT NULL DEFAULT 0',
    'ALTER TABLE purchase_order_items ADD COLUMN tax_amount REAL NOT NULL DEFAULT 0',
    'ALTER TABLE purchase_order_items ADD COLUMN vendor_discount REAL NOT NULL DEFAULT 0',
    // Set when the vendor discount was entered as a percentage — vendor_discount
    // then holds that % of the line, recomputed whenever qty/cost change.
    'ALTER TABLE purchase_order_items ADD COLUMN vendor_discount_percent REAL',
    // Pickup driver pre-assignment + field confirmation. pickup_driver_id
    // already existed (set only at return time, as whoever did the pickup);
    // pickup_driver_assigned_at marks that a dispatcher assigned it ahead of
    // the actual pickup (PATCH .../assign-pickup-driver), rather than it
    // just being filled in retroactively during Process Return.
    // pickup_confirmed_at/pickup_customer_name/pickup_customer_signature are
    // captured by the assigned driver from their own login, in the field, at
    // the moment of physical collection (PATCH .../confirm-pickup) — the
    // customer's own sign-off, distinct from return_driver_signature (the
    // driver's chain-of-custody signature, drawn by whoever finalizes the
    // return afterward). See routes/rentals.js.
    'ALTER TABLE rental_agreements ADD COLUMN pickup_driver_assigned_at DATETIME',
    'ALTER TABLE rental_agreements ADD COLUMN pickup_confirmed_at DATETIME',
    'ALTER TABLE rental_agreements ADD COLUMN pickup_customer_name TEXT',
    'ALTER TABLE rental_agreements ADD COLUMN pickup_customer_signature TEXT',
    // How a deposit refund was actually disbursed — 'cash', 'bank_transfer',
    // 'original_card' (manually recorded via PATCH .../deposit-return once a
    // refund is due), 'store_credit' (stamped by POST .../credit-note),
    // 'account_credit' (credit-checkout rentals — already auto-applied to
    // account_balance at return, no manual step), or 'not_applicable' (return
    // left no refund due — deposit fully consumed by fees/damage, or there
    // was no deposit). NULL means a refund is due and still awaiting a
    // manual method — see lib/rentals.js's requiredDepositReturnMethod for
    // the policy this is checked against.
    'ALTER TABLE rental_agreements ADD COLUMN deposit_return_method TEXT',
    'ALTER TABLE rental_agreements ADD COLUMN deposit_return_reference TEXT',
    'ALTER TABLE rental_agreements ADD COLUMN deposit_return_notes TEXT',
    'ALTER TABLE rental_agreements ADD COLUMN deposit_return_recorded_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE rental_agreements ADD COLUMN deposit_return_recorded_at DATETIME',
    // Rental deposits aren't sales (owner's rule, 2026-12-01): the signed
    // deposit on a rental's checkout (+) and settlement (−) ticket, so sales
    // figures use total − rental_deposit (SALE_TOTAL_SQL in lib/rentalDeposits.js).
    'ALTER TABLE transactions ADD COLUMN rental_deposit REAL NOT NULL DEFAULT 0',
    // A refund of what's left of the deposit is a payout: how much, and the
    // till it came out of (NULL = the safe, the default).
    'ALTER TABLE rental_agreements ADD COLUMN deposit_return_amount REAL',
    'ALTER TABLE rental_agreements ADD COLUMN deposit_return_drawer_session_id INTEGER REFERENCES drawer_sessions(id)',
    // Time-of-day window (HH:MM, 24h) a promotion runs within on any day it's
    // eligible — e.g. a 2:00 PM-4:00 PM happy hour. NULL means no time-of-day
    // limit (runs all day). is_recurring=1 repeats that window every day
    // within start_date/end_date (either bound optional/NULL = unbounded);
    // is_recurring=0 treats start_time/end_time as refining only the
    // start_date/end_date boundary days themselves — see lib/promotions.js's
    // promoTimingStatus for the full evaluation.
    'ALTER TABLE promotions ADD COLUMN start_time TEXT',
    'ALTER TABLE promotions ADD COLUMN end_time TEXT',
    'ALTER TABLE promotions ADD COLUMN is_recurring INTEGER DEFAULT 0',
    // Recurrence pattern superseding the daily-only is_recurring above.
    // 'none' = original one-time window (start_time/end_time only refine the
    // start_date/end_date boundary days). 'daily' = same as legacy
    // is_recurring=1. 'weekly' repeats on the day(s) of week listed in
    // recurrence_days (JSON array, 0=Sun..6=Sat) — falls back to start_date's
    // own weekday if empty. 'monthly'/'yearly' repeat on start_date's
    // day-of-month / month-and-day (clamped to the last day of shorter
    // months). All bounded by the optional start_date/end_date range. Rows
    // written before this column existed have recurrence_type NULL — see
    // lib/promotions.js's promoTimingStatus, which falls back to is_recurring
    // for those.
    "ALTER TABLE promotions ADD COLUMN recurrence_type TEXT DEFAULT 'none'",
    'ALTER TABLE promotions ADD COLUMN recurrence_days TEXT',
    // The vendor's own reference for the order (e.g. an Amazon order #, or a
    // supplier's quote #) — distinct from our own po_number. Freight fields
    // track the leg between placing the order and the goods physically
    // landing at a branch, which is handled by many suppliers via a freight
    // forwarder: freight_status is worked out from the lines (lib/poForwarding.js),
    // 'pending' … 'purchased' … 'forwarded' (shipped to us). Orthogonal to
    // purchase_orders.status, which tracks internal approval/receiving.
    'ALTER TABLE purchase_orders ADD COLUMN vendor_order_number TEXT',
    "ALTER TABLE purchase_orders ADD COLUMN freight_status TEXT NOT NULL DEFAULT 'pending'",
    'ALTER TABLE purchase_orders ADD COLUMN freight_forwarder_received_at DATETIME',
    'ALTER TABLE purchase_orders ADD COLUMN freight_forwarded_at DATETIME',
    'ALTER TABLE purchase_orders ADD COLUMN freight_tracking_number TEXT',
    'ALTER TABLE purchase_orders ADD COLUMN freight_notes TEXT',
    // How many of a work order part's assigned quantity were later returned
    // to stock instead of installed (see POST /work-orders/:id/parts/:itemId/return)
    // — quantity stays the original assigned amount for the audit trail; the
    // line's billable `total` is reduced as returns come in.
    'ALTER TABLE work_order_items ADD COLUMN quantity_returned INTEGER NOT NULL DEFAULT 0',
    // Marks a product as the "(Used)" discounted-resale sibling of another
    // product — created on demand when a work order part is returned to
    // stock instead of installed. Kept as a fully separate product (own SKU,
    // price, stock_qty) rather than a variation of the original, since
    // giving a plain product any variation makes the POS force a variant
    // picker and stop selling its own base stock — see POST
    // /work-orders/:id/parts/:itemId/return in routes/work-orders.js.
    'ALTER TABLE products ADD COLUMN used_of_product_id INTEGER REFERENCES products(id)',
    // Lets a rental item also be sold or quoted outright at its regular
    // `price` column (previously always 0 and unreachable from the rental
    // item form), on top of being rentable. GET /products' `for_sale` param
    // and the POS/Quotations product pickers key off this to decide whether
    // to surface a given rental item alongside normal retail products.
    'ALTER TABLE products ADD COLUMN rental_allow_sale INTEGER NOT NULL DEFAULT 0',
    // Set on a "duplicate" product once it's been merged into another (the
    // surviving) product via POST /products/:id/merge — see lib/productMerge.js.
    // The merged row is deactivated and kept, never deleted, so anything that
    // still names it (an old receipt, a stale report) keeps resolving to a
    // real row instead of a dangling id.
    'ALTER TABLE products ADD COLUMN merged_into_product_id INTEGER REFERENCES products(id)',
    'ALTER TABLE products ADD COLUMN merged_at DATETIME',
    // Formal PO approval — a submitted ('sent') PO is approved with a captured
    // signature (see PATCH /purchase-orders/:id/approve) or rejected with a
    // required reason (PATCH .../reject), which drops it back to 'draft' for
    // the requester to fix and resubmit. rejected_* is cleared the next time
    // the PO is re-sent, so a stale rejection banner doesn't linger after the
    // requester has already addressed it.
    'ALTER TABLE purchase_orders ADD COLUMN approved_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE purchase_orders ADD COLUMN approved_at DATETIME',
    'ALTER TABLE purchase_orders ADD COLUMN approval_signature TEXT',
    'ALTER TABLE purchase_orders ADD COLUMN rejected_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE purchase_orders ADD COLUMN rejected_at DATETIME',
    'ALTER TABLE purchase_orders ADD COLUMN rejection_reason TEXT',
    // Carries a retail quote line's discount_amount (see quotation_items)
    // forward onto the PR/PO item it flows into — purely informational, same
    // as everywhere else discount_amount is used, but visible to whoever is
    // deciding whether to approve the purchase (the item may be quoted to
    // the customer below list price, worth knowing before signing off on it).
    'ALTER TABLE purchase_request_items ADD COLUMN discount_amount REAL DEFAULT 0',
    // Local purchase with no GCT on this line (tax-exempt item/supplier); on
    // conversion the PO line gets tax_option 'none'.
    'ALTER TABLE purchase_request_items ADD COLUMN tax_exempt INTEGER DEFAULT 0',
    // Supplier-priced purchases (fuel): the PR authorizes a maximum quantity
    // at no cost; the PO converted from it carries supplier_priced = 1 and
    // each line's authorized_qty, and can't be approved until every line has
    // its invoiced cost and the supplier's invoice is attached.
    'ALTER TABLE purchase_orders ADD COLUMN supplier_priced INTEGER DEFAULT 0',
    'ALTER TABLE purchase_order_items ADD COLUMN authorized_qty REAL',
    // 'service' = a non-physical purchase (promo video, design work…) from a
    // PR's Service line: no product, no stock; receiving it marks it
    // delivered. notes carries the PR line's details/scope onto the PO.
    'ALTER TABLE purchase_order_items ADD COLUMN item_type TEXT',
    'ALTER TABLE purchase_order_items ADD COLUMN notes TEXT',
    'ALTER TABLE purchase_order_items ADD COLUMN discount_amount REAL DEFAULT 0',
    // POS per-line-item discounts (distinct from the existing whole-ticket
    // discount_amount below): the % actually given on that line, and who
    // authorized it if it exceeded the store's per-line limit (see
    // POST /transactions and the pos_discount_override permission).
    'ALTER TABLE transaction_items ADD COLUMN discount_percent REAL DEFAULT 0',
    'ALTER TABLE transaction_items ADD COLUMN discount_override_by INTEGER REFERENCES employees(id)',
    // Mirrors is_driver/is_operator/is_security above: a flag rather than a
    // security group, so it composes with whatever group (Cashier, Manager,
    // ...) the employee already has. Routes that list transactions, CRM
    // leads/opportunities/activities, and commission records force an
    // employee_id/assigned_to scope to this employee when the flag is set,
    // regardless of query params — see routes/transactions.js, routes/crm.js,
    // routes/commissions.js, routes/reports.js.
    'ALTER TABLE employees ADD COLUMN is_salesperson INTEGER DEFAULT 0',
    // Captures who the quote is credited to for commission purposes,
    // independent of quotations.employee_id (who's currently assigned to
    // work/complete it) — see PATCH /quotations/:id/reassign and the
    // sales_manager permission.
    'ALTER TABLE quotations ADD COLUMN original_employee_id INTEGER REFERENCES employees(id)',
    // Rental customer compliance now requires two references instead of one
    // (the original rental_reference_* columns above become "Reference 1"
    // and gain an address; rental_reference2_* is the second, name/phone/
    // relationship only). Proof of address moves from a type+details text
    // description to an actual uploaded file, same Cloudinary-or-local
    // pattern as rental_id_scan_path — rental_address_proof_type is kept as
    // a classification dropdown alongside the file, but the old free-text
    // rental_address_proof_details field is no longer used (left in place,
    // unpopulated, per the additive-only migration convention).
    'ALTER TABLE customers ADD COLUMN rental_reference_address TEXT',
    'ALTER TABLE customers ADD COLUMN rental_reference2_name TEXT',
    'ALTER TABLE customers ADD COLUMN rental_reference2_phone TEXT',
    'ALTER TABLE customers ADD COLUMN rental_reference2_relationship TEXT',
    'ALTER TABLE customers ADD COLUMN rental_address_proof_path TEXT',
    'ALTER TABLE customers ADD COLUMN rental_address_proof_mime TEXT',
    // A third reference (name/phone/relationship, no address — same shape as
    // reference 2), plus a photo ID upload for reference 1 specifically (the
    // "main" reference, the one with an address on file) — same
    // Cloudinary-or-local upload pattern as the customer's own ID scan, see
    // POST /customers/:id/reference-id.
    'ALTER TABLE customers ADD COLUMN rental_reference3_name TEXT',
    'ALTER TABLE customers ADD COLUMN rental_reference3_phone TEXT',
    'ALTER TABLE customers ADD COLUMN rental_reference3_relationship TEXT',
    'ALTER TABLE customers ADD COLUMN rental_reference_id_path TEXT',
    // See customer_categories table above.
    'ALTER TABLE customers ADD COLUMN customer_category_id INTEGER REFERENCES customer_categories(id)',
    // 'individual' or 'business'. A business keeps its name in business_name
    // AND first_name (last_name ''), so every screen/document that shows
    // first_name + last_name shows the business name unchanged. Its people
    // are in customer_contacts.
    "ALTER TABLE customers ADD COLUMN customer_kind TEXT NOT NULL DEFAULT 'individual'",
    // Manual credit block decision on top of the automatic overdue block —
    // 'block' or 'unblock' (see lib/creditBlock.js), with who/when/why.
    'ALTER TABLE customers ADD COLUMN block_override TEXT',
    'ALTER TABLE customers ADD COLUMN block_override_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE customers ADD COLUMN block_override_at DATETIME',
    'ALTER TABLE customers ADD COLUMN block_override_reason TEXT',
    'ALTER TABLE customers ADD COLUMN business_name TEXT',
    'ALTER TABLE customers ADD COLUMN phone_keys_src TEXT',
    // Sell by the case (lib/caseUnits.js): a retail item can also be sold,
    // quoted, ordered and put on layaway as a case of case_qty singles at
    // case_price, scanned by case_barcode. Stock is always counted in
    // singles. Each line records its unit and how many singles it stood for
    // at the time (units_per), so later edits to case_qty don't change
    // history, returns or receiving.
    'ALTER TABLE products ADD COLUMN case_qty INTEGER',
    'ALTER TABLE products ADD COLUMN case_price REAL',
    'ALTER TABLE products ADD COLUMN case_barcode TEXT',
    'ALTER TABLE transaction_items ADD COLUMN sell_unit TEXT',
    'ALTER TABLE transaction_items ADD COLUMN units_per INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE quotation_items ADD COLUMN sell_unit TEXT',
    'ALTER TABLE quotation_items ADD COLUMN units_per INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE layaway_plan_items ADD COLUMN sell_unit TEXT',
    'ALTER TABLE layaway_plan_items ADD COLUMN units_per INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE purchase_order_items ADD COLUMN purchase_unit TEXT',
    'ALTER TABLE purchase_order_items ADD COLUMN units_per INTEGER NOT NULL DEFAULT 1',
    // Units of measure (lib/units.js) — generalises selling by the case: a
    // product has one stock unit (base_unit_id; NULL = Each) and any number
    // of alternate units (product_units), each worth `factor` stock units at
    // its own price/barcode. Lines record the unit they were sold/ordered in
    // (uom_id) alongside sell_unit/purchase_unit (its name) and units_per.
    // The case_* columns above are folded into product_units at startup.
    `CREATE TABLE IF NOT EXISTS units_of_measure (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      abbreviation TEXT,
      allow_decimal INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS product_units (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      unit_id INTEGER NOT NULL REFERENCES units_of_measure(id),
      factor REAL NOT NULL,
      price REAL,
      barcode TEXT,
      UNIQUE(product_id, unit_id)
    )`,
    'CREATE INDEX IF NOT EXISTS idx_product_units_barcode ON product_units(barcode)',
    'ALTER TABLE products ADD COLUMN base_unit_id INTEGER REFERENCES units_of_measure(id)',
    // A purchase request line's unit of measure (lib/units.js) — quantity and
    // cost are per that unit; carried onto the PO line on convert.
    'ALTER TABLE purchase_request_items ADD COLUMN uom_id INTEGER REFERENCES units_of_measure(id)',
    'ALTER TABLE purchase_request_items ADD COLUMN purchase_unit TEXT',
    'ALTER TABLE purchase_request_items ADD COLUMN units_per REAL DEFAULT 1',
    'ALTER TABLE transaction_items ADD COLUMN uom_id INTEGER',
    'ALTER TABLE quotation_items ADD COLUMN uom_id INTEGER',
    'ALTER TABLE layaway_plan_items ADD COLUMN uom_id INTEGER',
    'ALTER TABLE purchase_order_items ADD COLUMN uom_id INTEGER',
    // Customer payments taken at the POS (lib/customerPayments.js): the
    // drawer session the money went into, 'open' (on account, applied to
    // invoices later) or 'invoices' (applied to chosen invoices), and the
    // card approval / cheque / deposit reference.
    'ALTER TABLE account_payments ADD COLUMN drawer_session_id INTEGER REFERENCES drawer_sessions(id)',
    'ALTER TABLE account_payments ADD COLUMN payment_mode TEXT',
    'ALTER TABLE account_payments ADD COLUMN reference TEXT',
    // Legacy credit notes pushed from RetailPOS Books (POST
    // /accounts/legacy-credit-notes) are account_payments with
    // payment_method 'credit_note'; this is Books' id, so a re-send is a no-op.
    'ALTER TABLE account_payments ADD COLUMN external_id TEXT',
    // Set on a duplicate folded into another customer (lib/customerMerge.js).
    'ALTER TABLE customers ADD COLUMN merged_into_customer_id INTEGER REFERENCES customers(id)',
    'ALTER TABLE customers ADD COLUMN merged_at DATETIME',
    'ALTER TABLE customers ADD COLUMN merged_by INTEGER REFERENCES employees(id)',
    // Express same-day service — a supervisor-only surcharge (see the
    // wo_signoff check in PATCH /work-orders/:id/estimate) applied at
    // assessment time. The 25% is baked directly into estimate_labor/
    // estimate_consumables when this is set, so every downstream balance
    // calculation (final payment, POS Hold Recall, the schedule modal)
    // needs no changes of its own — this flag is just the audit/display
    // marker that a surcharge was applied.
    'ALTER TABLE work_orders ADD COLUMN is_express INTEGER NOT NULL DEFAULT 0',
    // Special Projects (quotations.quote_type='special_project'): an internal
    // pricing approval step, separate from the customer's own accept/decline
    // (quotations.status already covers that). Mirrors purchase_orders'
    // approve/reject columns, minus a signature — this is an internal
    // control, not a vendor-facing document. See routes/quotations.js's
    // /:id/submit-for-approval, /:id/approve, /:id/reject.
    'ALTER TABLE quotations ADD COLUMN submitted_at DATETIME',
    'ALTER TABLE quotations ADD COLUMN approved_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE quotations ADD COLUMN approved_at DATETIME',
    'ALTER TABLE quotations ADD COLUMN rejected_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE quotations ADD COLUMN rejected_at DATETIME',
    'ALTER TABLE quotations ADD COLUMN rejection_reason TEXT',
    // Optional cost snapshot per quote line, for margin/markup visibility on
    // Special Projects lines (pre-filled from products.cost for catalog
    // items, typed in for custom lines). Informational only — never affects
    // subtotal/tax/total math.
    'ALTER TABLE quotation_items ADD COLUMN unit_cost REAL',
    // Stage timestamps for the Quote Funnel & Cycle Time report (Reports →
    // Sales). Set once, the first time a quote reaches that status (see
    // PATCH /quotations/:id/status) — a quote bounced back and re-sent
    // doesn't reset its original sent_at, so cycle time always measures
    // from the first time it left Draft. "Converted" has no column of its
    // own — that report derives it from the linked transaction/rental
    // agreement's own created_at instead.
    'ALTER TABLE quotations ADD COLUMN sent_at DATETIME',
    'ALTER TABLE quotations ADD COLUMN accepted_at DATETIME',
    // Assessment fee is now picked at intake from a Service-type catalog
    // product (different machine types carry different flat fees) instead
    // of always pulling the one storewide settings.wo_assessment_fee value.
    // assessment_fee (existing column) stays the snapshotted price actually
    // charged; assessment_fee_name snapshots the service's name at intake
    // time so PATCH /:id/assessment-paid's transaction line item reads
    // correctly even if the product is later renamed or deactivated. NULL
    // on a pre-existing work order created before this — those keep
    // whatever flat fee they already have.
    'ALTER TABLE work_orders ADD COLUMN assessment_fee_product_id INTEGER REFERENCES products(id)',
    'ALTER TABLE work_orders ADD COLUMN assessment_fee_name TEXT',
    // Tax on work orders — snapshotted rates, same reasoning as
    // assessment_fee_name above: a later change to a product's tax_rate (or
    // the company default) shouldn't retroactively change what an
    // already-quoted/charged work order shows. assessment_fee_tax_rate comes
    // from the chosen fee service's own tax_rate at intake; estimate_tax_rate
    // comes from the company's default tax_rate setting at the moment the
    // estimate is entered (labor/consumables are free-typed amounts with no
    // catalog product of their own to carry a rate). Parts get their own
    // per-line rate — see work_order_items.tax_rate below.
    'ALTER TABLE work_orders ADD COLUMN assessment_fee_tax_rate REAL NOT NULL DEFAULT 0',
    'ALTER TABLE work_orders ADD COLUMN estimate_tax_rate REAL NOT NULL DEFAULT 0',
    'ALTER TABLE work_orders ADD COLUMN item_serial TEXT',
    // One-off fix for POs received before approval was required: sent back
    // for approval without touching the receipt (see /reinstate-for-approval)
    // Order currency (NULL = base) + base-per-unit rate; online item link carried from the PR
    // Quick transfer: sent and received in one step (POST /transfers/quick)
    'ALTER TABLE branch_transfers ADD COLUMN is_quick INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE purchase_orders ADD COLUMN currency TEXT',
    'ALTER TABLE purchase_orders ADD COLUMN exchange_rate REAL',
    'ALTER TABLE purchase_order_items ADD COLUMN product_url TEXT',
    'ALTER TABLE purchase_orders ADD COLUMN reinstated_from_status TEXT',
    'ALTER TABLE purchase_orders ADD COLUMN reinstated_at DATETIME',
    'ALTER TABLE purchase_orders ADD COLUMN reinstated_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE purchase_orders ADD COLUMN reinstate_reason TEXT',
    // Pickup checklist: which accessories went back, and why any didn't
    'ALTER TABLE work_order_accessories ADD COLUMN returned_at DATETIME',
    'ALTER TABLE work_order_accessories ADD COLUMN returned_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE work_orders ADD COLUMN accessories_pickup_note TEXT',
    // Item handed back without a pickup sale — Not Worth Fixing or Cancelled
    'ALTER TABLE work_orders ADD COLUMN returned_to_customer_at DATETIME',
    'ALTER TABLE work_orders ADD COLUMN returned_to_customer_by INTEGER REFERENCES employees(id)',
    // Awaiting-pickup job put on the cashier's Hold Recall by hand when the customer comes in to collect
    'ALTER TABLE work_orders ADD COLUMN cashier_hold_at DATETIME',
    'ALTER TABLE work_orders ADD COLUMN cashier_hold_by INTEGER REFERENCES employees(id)',
    // Checkpoint photos taken when the item is received along its trip
    'ALTER TABLE work_order_photos ADD COLUMN movement_id INTEGER REFERENCES work_order_movements(id)',
    // Work orders opened from 2026-11-23 must reach the Warehouse before assessment
    'ALTER TABLE work_orders ADD COLUMN movement_tracked INTEGER NOT NULL DEFAULT 0',
    // Pickup window now runs 30 days from completion, not from intake — re-date open WOs (no-op once applied)
    "UPDATE work_orders SET pickup_due_date = CASE WHEN completed_at IS NOT NULL THEN date(completed_at,'+30 days') END WHERE status NOT IN ('picked_up','cancelled','not_worth_fixing')",
    // A real catalog part's own tax_rate at the time it was added; a "Q" item
    // (not yet in the catalog) falls back to the company default instead
    // (see lib/workOrders.js's processWorkOrderItems) since it has no
    // product row to draw a rate from. Customer-supplied items stay 0 — never
    // charged, so never taxed either.
    'ALTER TABLE work_order_items ADD COLUMN tax_rate REAL NOT NULL DEFAULT 0',
    // Delivery-leg field confirmation, mirroring the pickup-leg split above
    // (pickup_driver_assigned_at / pickup_confirmed_at / pickup_customer_*)
    // but for issuing a delivery rather than returning one, and with the
    // security guard's sign-off split out too. Before this, PATCH .../issue
    // captured the security guard's AND the customer's signature together in
    // one office-side step, which doesn't work for a delivery — the customer
    // isn't at the counter. Now: security signs off first (self-service, see
    // PATCH .../security-signoff — reuses the existing issue_security_*
    // columns), then a driver claims the job and signs for custody
    // (delivery_driver_confirmed_at/delivery_driver_signature, PATCH
    // .../claim-delivery — delivery_driver_id already existed but was only
    // ever set at issue time before), then the driver captures the
    // customer's signature in the field to actually complete the issue and
    // start the rental clock (PATCH .../issue, unchanged endpoint).
    // issue_customer_name is the customer's typed name at that moment —
    // .../issue never needed this before (it trusted customer_id, fine when
    // the customer signed in person at the counter) but a field signature
    // benefits from the same "who actually signed" record confirm-pickup
    // already keeps via pickup_customer_name.
    'ALTER TABLE rental_agreements ADD COLUMN delivery_driver_confirmed_at DATETIME',
    'ALTER TABLE rental_agreements ADD COLUMN delivery_driver_signature TEXT',
    'ALTER TABLE rental_agreements ADD COLUMN issue_customer_name TEXT',
    // Discount agreed on a rental quote — carried onto the agreement at
    // conversion and taken off the total at checkout.
    'ALTER TABLE rental_agreements ADD COLUMN discount_amount REAL DEFAULT 0',
    // Lets a rental customer with an incomplete compliance record (typically
    // one bulk-imported from a previous system — see routes/customers.js
    // POST /import) still be rented to: lib/rentals.js's
    // assertRentalCustomerEligible() only blocks on missing fields when this
    // is false, so a preapproved customer's gaps stop being a hard block but
    // still show up on the Missing Rental Info report (GET
    // /customers/rental-incomplete) and the New Rental customer picker, so
    // staff know to go collect them. by/at capture who granted it and when,
    // for the same reason credit terms changes and similar overrides get
    // attributed elsewhere in this schema — set together, see PUT
    // /customers/:id and POST /customers/import.
    'ALTER TABLE customers ADD COLUMN rental_preapproved INTEGER DEFAULT 0',
    'ALTER TABLE customers ADD COLUMN rental_preapproved_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE customers ADD COLUMN rental_preapproved_at DATETIME',
    // Website rental application (the storefront's /rentals/apply): the
    // customer fills in the same rental compliance fields above, which marks
    // the application 'submitted' but deliberately does NOT set
    // is_rental_customer — only a staff review (POST
    // /customers/:id/rental-application/review, permission
    // customers_rental_review) does that, on 'approve'. Unrelated to
    // rental_preapproved (the legacy-migration paperwork waiver).
    // status: NULL (never applied) | submitted | changes_requested | approved | declined.
    // note: the reason sent to the customer for changes_requested/declined.
    'ALTER TABLE customers ADD COLUMN rental_application_status TEXT',
    'ALTER TABLE customers ADD COLUMN rental_application_submitted_at DATETIME',
    'ALTER TABLE customers ADD COLUMN rental_application_reviewed_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE customers ADD COLUMN rental_application_reviewed_at DATETIME',
    'ALTER TABLE customers ADD COLUMN rental_application_note TEXT',
    // Shelf within a zone (bay) for a bin: Location → Zone / Bay → Shelf → Bin.
    // Bins can be made from the product's Bin Locations tab
    // (POST /warehouse/bins/locate).
    'ALTER TABLE storage_bins ADD COLUMN shelf TEXT',
    // Where a session was opened from and what it's doing now, for the
    // Admin > Active Sessions dashboard (see lib/sessionActivity.js).
    // ip_address/user_agent are captured at login and refreshed on each
    // request (a laptop can change networks mid-shift); last_section is the
    // SPA screen last reported via POST /sessions/section.
    'ALTER TABLE sessions ADD COLUMN ip_address TEXT',
    'ALTER TABLE sessions ADD COLUMN user_agent TEXT',
    'ALTER TABLE sessions ADD COLUMN last_section TEXT',
    'ALTER TABLE sessions ADD COLUMN branch_id INTEGER REFERENCES branches(id)',
    // Vendor fields carried over from the previous system's vendor records
    // (see POST /suppliers/import): a second contact, fax/website, country,
    // and our account number with the vendor ("Vendor's ref #").
    'ALTER TABLE suppliers ADD COLUMN country TEXT',
    'ALTER TABLE suppliers ADD COLUMN fax TEXT',
    'ALTER TABLE suppliers ADD COLUMN website TEXT',
    'ALTER TABLE suppliers ADD COLUMN contact2_name TEXT',
    'ALTER TABLE suppliers ADD COLUMN phone2 TEXT',
    'ALTER TABLE suppliers ADD COLUMN email2 TEXT',
    'ALTER TABLE suppliers ADD COLUMN account_number TEXT',
    // The rest of the previous system's vendor screen (Main / Address /
    // Contacts tabs), so the supplier form and import carry every field.
    // Stored for reference only; none of these drive app behavior.
    "ALTER TABLE suppliers ADD COLUMN name_type TEXT DEFAULT 'Business'",
    'ALTER TABLE suppliers ADD COLUMN salutation TEXT',
    'ALTER TABLE suppliers ADD COLUMN first_name TEXT',
    'ALTER TABLE suppliers ADD COLUMN last_name TEXT',
    'ALTER TABLE suppliers ADD COLUMN category TEXT',
    'ALTER TABLE suppliers ADD COLUMN ship_via TEXT',
    'ALTER TABLE suppliers ADD COLUMN sync_ap INTEGER DEFAULT 1',
    'ALTER TABLE suppliers ADD COLUMN ap_vendor_number TEXT',
    'ALTER TABLE suppliers ADD COLUMN voucher_default TEXT',
    'ALTER TABLE suppliers ADD COLUMN address2 TEXT',
    'ALTER TABLE suppliers ADD COLUMN address3 TEXT',
    'ALTER TABLE suppliers ADD COLUMN comment1 TEXT',
    'ALTER TABLE suppliers ADD COLUMN comment2 TEXT',
    'ALTER TABLE suppliers ADD COLUMN comment3 TEXT',
    'ALTER TABLE suppliers ADD COLUMN fax2 TEXT',
    'ALTER TABLE suppliers ADD COLUMN website2 TEXT',
    "ALTER TABLE suppliers ADD COLUMN report_email TEXT DEFAULT 'email1'",
    // JSON array of the rate periods before each replacement swap on this
    // line — see lib/rentals.js's blendedFeePerUnit.
    'ALTER TABLE rental_agreement_items ADD COLUMN rate_segments TEXT',
    // Long-form product copy for the e-commerce site (retail and rental
    // items) — `description` stays the short one-liner used in the POS.
    'ALTER TABLE products ADD COLUMN long_description TEXT',
    // Rental items: when the unit was bought (store day), its cost and the most recent purchase cost.
    'ALTER TABLE products ADD COLUMN acquisition_date TEXT',
    'ALTER TABLE products ADD COLUMN last_cost REAL',
    // A Special Project custom line the user added as a "Q" item (to be
    // ordered by Purchasing), as opposed to a labour/fee line — only these
    // go into the auto-created Purchase Request when the project is
    // accepted. Retail quotes ignore it: every custom line there is a Q item.
    'ALTER TABLE quotation_items ADD COLUMN is_q_item INTEGER NOT NULL DEFAULT 0',
    // Bundle promotions (type='bundle'): 'percent' takes `value`% off the
    // bundle's regular price; 'price' sells each complete set for
    // bundle_price instead.
    'ALTER TABLE promotions ADD COLUMN bundle_pricing TEXT',
    'ALTER TABLE promotions ADD COLUMN bundle_price REAL',
    // Rental items on a Special Project: the line's rental period, billed as
    // part of the project invoice. Approving the project holds the item by
    // creating a pending rental agreement (rental_agreement_id, and
    // rental_agreements.quotation_id back the other way) that is issued and
    // returned through the normal Rentals screens once the invoice is paid.
    'ALTER TABLE quotation_items ADD COLUMN is_rental_line INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE quotation_items ADD COLUMN rental_start TEXT',
    'ALTER TABLE quotation_items ADD COLUMN rental_end TEXT',
    'ALTER TABLE quotation_items ADD COLUMN rental_agreement_id INTEGER REFERENCES rental_agreements(id)',
    'ALTER TABLE rental_agreements ADD COLUMN quotation_id INTEGER REFERENCES quotations(id)',
    // Charges on a returned Special Project rental (extra time past the due
    // date, damage, a pickup added later) go on the project's charges
    // invoice, not the agreement's own settlement (lib/spRentalCharges.js,
    // owner's choice 2026-12-08). 1 = this agreement's charges were put there.
    'ALTER TABLE rental_agreements ADD COLUMN charges_to_project INTEGER NOT NULL DEFAULT 0',
    // 1 = a Special Project rental that takes a deposit from a cash customer
    // (lib/projectDeposits.js, 2026-12-22); 0 on ones approved before that.
    'ALTER TABLE rental_agreements ADD COLUMN project_deposit INTEGER NOT NULL DEFAULT 0',
    // Where a Special Project rental line's item comes from (owner's request,
    // 2026-12-08): any active store or the rental yard, not just the
    // project's branch. NULL = the project's branch. The project is still
    // billed at its own branch (the agreement's sales_branch_id). Rental
    // quotes use it the same way (2026-12-22).
    'ALTER TABLE quotation_items ADD COLUMN rental_branch_id INTEGER REFERENCES branches(id)',
    `CREATE TABLE IF NOT EXISTS sp_rental_charges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      quotation_id INTEGER NOT NULL REFERENCES quotations(id),
      agreement_id INTEGER NOT NULL REFERENCES rental_agreements(id),
      agreement_item_id INTEGER REFERENCES rental_agreement_items(id),
      kind TEXT NOT NULL,
      description TEXT NOT NULL,
      amount REAL NOT NULL,
      tax_rate REAL NOT NULL DEFAULT 0,
      tax_amount REAL NOT NULL DEFAULT 0,
      original_amount REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      adjusted_by INTEGER REFERENCES employees(id),
      adjusted_at DATETIME,
      adjust_reason TEXT,
      bill_id INTEGER REFERENCES sp_rental_charge_bills(id),
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS sp_rental_charge_bills (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bill_number TEXT UNIQUE NOT NULL,
      quotation_id INTEGER NOT NULL REFERENCES quotations(id),
      customer_id INTEGER REFERENCES customers(id),
      branch_id INTEGER REFERENCES branches(id),
      subtotal REAL NOT NULL,
      tax_amount REAL NOT NULL,
      total REAL NOT NULL,
      status TEXT NOT NULL,
      on_account INTEGER NOT NULL DEFAULT 0,
      transaction_id INTEGER REFERENCES transactions(id),
      billed_by INTEGER REFERENCES employees(id),
      billed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      billed_how TEXT NOT NULL DEFAULT 'auto',
      paid_at DATETIME
    )`,
    'CREATE INDEX IF NOT EXISTS idx_sp_rental_charges_quote ON sp_rental_charges(quotation_id, status)',
    'CREATE INDEX IF NOT EXISTS idx_sp_rental_charge_bills_quote ON sp_rental_charge_bills(quotation_id)',
    // Branch is closed on Sundays and the public holidays in Settings: a
    // rental due back on one of those days may be returned by the return-by
    // time (default 8:00 AM) on the next open day without a late charge
    // (lib/closedDays.js).
    'ALTER TABLE branches ADD COLUMN closed_day_grace INTEGER NOT NULL DEFAULT 0',
    // Ticket discounts come off before tax (lib/ticketDiscount.js): each
    // line's share of the sale's discount_amount (NULL on older sales, which
    // took it off after tax), and a flag on the sale for the tax report.
    'ALTER TABLE transaction_items ADD COLUMN ticket_discount REAL',
    'ALTER TABLE transactions ADD COLUMN discount_pre_tax INTEGER NOT NULL DEFAULT 0',
    // "C" (comment) lines on quotes and POS tickets: free text printed on the
    // quote/receipt/invoice — no product, price, tax, stock or Purchasing.
    'ALTER TABLE quotation_items ADD COLUMN is_comment INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE transaction_items ADD COLUMN is_comment INTEGER NOT NULL DEFAULT 0',
    // Delivery line on a retail quote / Special Project: description + pre-tax
    // price, taxed at the store rate; no product and never sent to Purchasing.
    'ALTER TABLE quotation_items ADD COLUMN is_delivery INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE transaction_items ADD COLUMN is_delivery INTEGER NOT NULL DEFAULT 0',
    // Where a quote's or sale's Delivery line is going (lib/shipTo.js).
    'ALTER TABLE quotations ADD COLUMN ship_to TEXT',
    'ALTER TABLE transactions ADD COLUMN ship_to TEXT',
    // POS "Q Item" (pos_q_item): something not in inventory on a ticket. It
    // can be held, but never sold — the ticket goes to a quote (Create Quote).
    'ALTER TABLE transaction_items ADD COLUMN is_q_item INTEGER NOT NULL DEFAULT 0',
    // Vendor payment request "pay by" date (YYYY-MM-DD) — e.g. a supplier's
    // deposit deadline on an advance requested from a PO. NULL = no deadline.
    'ALTER TABLE payment_requests ADD COLUMN required_date TEXT',
    // Requested payment date (required_date, set by the requester) vs the
    // date the approver schedules the payment for — kept separately.
    'ALTER TABLE payment_requests ADD COLUMN scheduled_date TEXT',
    'ALTER TABLE payment_requests ADD COLUMN scheduled_by INTEGER',
    'ALTER TABLE payment_requests ADD COLUMN scheduled_at DATETIME',
    // Petty cash payout → GL: its category and the expense account it maps to
    // (snapshotted), and RetailPOS Books' posting status — gl_status 'pending'
    // (new payouts with a category), 'posted' (gl_ref = journal entry #) or
    // 'failed' (gl_error). Payouts from before categories have NULL and are
    // never posted.
    'ALTER TABLE drawer_payouts ADD COLUMN category_id INTEGER REFERENCES petty_cash_categories(id)',
    'ALTER TABLE drawer_payouts ADD COLUMN account_code TEXT',
    'ALTER TABLE drawer_payouts ADD COLUMN gl_status TEXT',
    'ALTER TABLE drawer_payouts ADD COLUMN gl_ref TEXT',
    'ALTER TABLE drawer_payouts ADD COLUMN gl_error TEXT',
    'ALTER TABLE drawer_payouts ADD COLUMN gl_posted_at DATETIME',
    'ALTER TABLE drawer_payouts ADD COLUMN gl_attempts INTEGER DEFAULT 0',
    // POS "$" line discount: the fixed amount taken off the line (discount_percent
    // then holds the equivalent %, for the limit check and promotions). NULL = a % discount.
    'ALTER TABLE transaction_items ADD COLUMN discount_fixed REAL',
    'ALTER TABLE crm_opportunities ADD COLUMN lead_type TEXT',
    // Approver's saved signature (lib/signatures.js resolveApprovalSignature),
    // and the copy stamped on each approved document.
    'ALTER TABLE employees ADD COLUMN approval_signature TEXT',
    'ALTER TABLE purchase_requests ADD COLUMN approval_signature TEXT',
    'ALTER TABLE quotations ADD COLUMN approval_signature TEXT',
    'ALTER TABLE commission_records ADD COLUMN approved_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE commission_records ADD COLUMN approval_signature TEXT',
    // Where a held ticket's discount came from — 'manual' | 'promo_code' |
    // 'auto_promo' | 'card' — so Hold Recall can put it back the same way
    // (POST /transactions/hold, App.loadHeldOrder).
    'ALTER TABLE transactions ADD COLUMN discount_source TEXT',
    // A held manual Ticket Discount given as a percentage (null = dollar amount).
    'ALTER TABLE transactions ADD COLUMN ticket_discount_percent REAL',
    // Manager who authorized a return with their PIN (returns_override).
    'ALTER TABLE returns ADD COLUMN override_by INTEGER REFERENCES employees(id)',
    // Manager who authorized a manual Ticket Discount past the store's
    // Maximum Discount (pos_discount_override) — the ticket-level twin of
    // transaction_items.discount_override_by. Also kept on a hold so Hold
    // Recall doesn't need a second PIN; checkout re-validates it.
    'ALTER TABLE transactions ADD COLUMN discount_override_by INTEGER REFERENCES employees(id)',
    // Transfer requests (routes/transfers.js): a branch asks, the inventory
    // team sets what's actually sent and sends it. quantity_asked keeps the
    // branch's original ask; quantity_requested becomes the sent quantity
    // (what receive/cancel work from). NULL = made before requests existed.
    'ALTER TABLE branch_transfer_items ADD COLUMN quantity_asked INTEGER',
    'ALTER TABLE branch_transfers ADD COLUMN sent_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE branch_transfers ADD COLUMN sent_at DATETIME',
    // Picked up (in transit): who took it (driver_id, or driver_name for an
    // outside courier) and who marked it picked up, when.
    'ALTER TABLE branch_transfers ADD COLUMN driver_id INTEGER REFERENCES employees(id)',
    'ALTER TABLE branch_transfers ADD COLUMN driver_name TEXT',
    'ALTER TABLE branch_transfers ADD COLUMN dispatched_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE branch_transfers ADD COLUMN dispatched_at DATETIME',
    // Customer's purchase order number, printed on the Retail Tax Invoice
    // (a blank write-in line when empty). Set on the quote or at the POS;
    // a sale from a quote takes the quote's unless the cashier typed one.
    'ALTER TABLE quotations ADD COLUMN po_number TEXT',
    // A website rental request's structured form (items with product/branch/
    // qty/accessories, dates, fulfilment) — the lead's notes are the readable
    // copy; this lets Create Quote fill the quote form (routes/crm.js).
    'ALTER TABLE crm_leads ADD COLUMN request_json TEXT',
    // The CRM lead a quote was made from (Create Quote on the lead).
    'ALTER TABLE quotations ADD COLUMN lead_id INTEGER REFERENCES crm_leads(id)',
    // CRM follow-up prompts (2026-12-07, lib/crmFollowUps.js): when a lead
    // was last assigned and by whom, and when its salesperson first opened it
    // or logged an activity on it (NULL = the "assigned to you" notice is
    // still up). Leads assigned before this count as seen.
    'ALTER TABLE crm_leads ADD COLUMN assigned_at DATETIME',
    'ALTER TABLE crm_leads ADD COLUMN assigned_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE crm_leads ADD COLUMN assignment_seen_at DATETIME',
    "UPDATE crm_leads SET assigned_at = created_at, assignment_seen_at = COALESCE(updated_at, created_at) WHERE assigned_to IS NOT NULL AND assigned_at IS NULL",
    // An employee's work email — the CRM's "lead assigned to you" email.
    'ALTER TABLE employees ADD COLUMN email TEXT',
    // A quote for a blocked credit customer can be made, but not turned into
    // an invoice (Convert, or sold at the POS) until the account is cleared or
    // someone with customers_credit_block releases that one quote
    // (lib/creditBlock.js quoteCreditHold). Cleared when the quote is edited.
    'ALTER TABLE quotations ADD COLUMN credit_released_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE quotations ADD COLUMN credit_released_at DATETIME',
    'ALTER TABLE quotations ADD COLUMN credit_release_reason TEXT',
    'ALTER TABLE transactions ADD COLUMN po_number TEXT',
    // Hold Recall keeps the held ticket until it's sold (POST /transactions
    // with hold_id removes it), re-held or cancelled, so a sale that fails or
    // a browser that freezes doesn't lose it; these show who has it open.
    'ALTER TABLE transactions ADD COLUMN recalled_by INTEGER',
    'ALTER TABLE transactions ADD COLUMN recalled_at DATETIME',
    'ALTER TABLE work_orders ADD COLUMN po_number TEXT',
    // External work cost broken down: labour hours × hourly rate + other
    // charges + GCT on their invoice (cost = the sum); ap_bill_id = the A/P
    // bill raised for a supplier on file.
    // When a task was marked complete and by whom (Technician Performance:
    // the period a completed task counts in). Older ones backfilled below.
    'ALTER TABLE work_order_tasks ADD COLUMN completed_at DATETIME',
    'ALTER TABLE work_order_tasks ADD COLUMN completed_by INTEGER REFERENCES employees(id)',
    `UPDATE work_order_tasks SET completed_at = COALESCE((SELECT MAX(ended_at) FROM work_order_task_time_entries WHERE task_id = work_order_tasks.id), created_at)
       WHERE status = 'complete' AND completed_at IS NULL`,
    'ALTER TABLE work_order_external_work ADD COLUMN labour_hours REAL',
    'ALTER TABLE work_order_external_work ADD COLUMN hourly_rate REAL',
    'ALTER TABLE work_order_external_work ADD COLUMN other_cost REAL',
    'ALTER TABLE work_order_external_work ADD COLUMN tax_amount REAL NOT NULL DEFAULT 0',
    'ALTER TABLE work_order_external_work ADD COLUMN ap_bill_id INTEGER REFERENCES ap_bills(id)',
    'UPDATE work_order_external_work SET other_cost = cost WHERE other_cost IS NULL AND labour_hours IS NULL',
    // GCT included in a bill's amount (input tax, base currency) — RetailPOS
    // Books posts it to GCT Recoverable instead of Inventory. NULL = a bill
    // from before the column, filled in once below.
    'ALTER TABLE ap_bills ADD COLUMN tax_amount REAL',
    // An advance payment is tied to its PO and may be partly unapplied;
    // payment_request_id is the approved request it was paid from.
    'ALTER TABLE ap_payments ADD COLUMN po_id INTEGER REFERENCES purchase_orders(id)',
    'ALTER TABLE ap_payments ADD COLUMN payment_request_id INTEGER REFERENCES payment_requests(id)',
    'ALTER TABLE ap_payments ADD COLUMN contra_id INTEGER REFERENCES contras(id)',
    // Foreign-currency A/P. Amounts (ap_bills.amount, payment amounts and
    // allocations) stay in base currency; these say what currency the
    // document was really in. A bill: currency + exchange_rate (base per
    // unit, its booked rate) + amount_fx (the vendor's figure). A payment
    // request / payment: the currency it's paid in, the payment rate and
    // amount_fx (what's actually paid in that currency); each allocation's
    // amount_fx is its share. A bill paid in its own currency is cleared at
    // its booked rate (amount = amount_fx × bill rate), so paying the USD
    // owed clears it; the gap to the payment rate is a realised FX
    // gain/loss (RetailPOS Books posts it). NULL currency = base.
    'ALTER TABLE ap_bills ADD COLUMN currency TEXT',
    'ALTER TABLE ap_bills ADD COLUMN exchange_rate REAL',
    'ALTER TABLE ap_bills ADD COLUMN amount_fx REAL',
    'ALTER TABLE payment_requests ADD COLUMN currency TEXT',
    'ALTER TABLE payment_requests ADD COLUMN exchange_rate REAL',
    'ALTER TABLE payment_requests ADD COLUMN amount_fx REAL',
    'ALTER TABLE payment_request_lines ADD COLUMN amount_fx REAL',
    'ALTER TABLE ap_payments ADD COLUMN currency TEXT',
    'ALTER TABLE ap_payments ADD COLUMN exchange_rate REAL',
    'ALTER TABLE ap_payments ADD COLUMN amount_fx REAL',
    'ALTER TABLE ap_payment_allocations ADD COLUMN amount_fx REAL',
    // Process Payment (2026-11-12): the bank account it was paid from (a
    // RetailPOS Books bank account, ap_bank_accounts) and posting_mode
    // 'payment' = Books posts the whole payment to that bank once, on the
    // payment date (Dr A/P / Cr bank); applying it to bills, then or later,
    // posts nothing more. NULL = older payments, posted per bill as before.
    'ALTER TABLE ap_payments ADD COLUMN bank_account_id INTEGER REFERENCES ap_bank_accounts(id)',
    'ALTER TABLE ap_payments ADD COLUMN books_bank_account_id INTEGER',
    'ALTER TABLE ap_payments ADD COLUMN bank_account_name TEXT',
    'ALTER TABLE ap_payments ADD COLUMN bank_currency TEXT',
    'ALTER TABLE ap_payments ADD COLUMN posting_mode TEXT',
    // The condition goods came back in on a return (decision A3): good | damaged.
    "ALTER TABLE returns ADD COLUMN goods_condition TEXT DEFAULT 'good'",
    // Work-order parts issued from stock, on the month-end reconciliation.
    'ALTER TABLE consignment_reconciliation_lines ADD COLUMN work_orders REAL NOT NULL DEFAULT 0',
    'ALTER TABLE consignment_reconciliation_lines ADD COLUMN work_order_qty REAL NOT NULL DEFAULT 0',
    'ALTER TABLE consignment_reconciliation_lines ADD COLUMN work_order_value REAL NOT NULL DEFAULT 0',
    // Consignment settlement bills (F2): what clears the accrued obligation and
    // what Finance approved to Consignment Variance. Supplier credit notes are
    // ap_payments rows (method/posting_mode 'credit_note') with their GCT and
    // what they credit ('purchases' or 'consignment').
    'ALTER TABLE ap_bills ADD COLUMN consignment_settlement_id INTEGER REFERENCES consignment_settlements(id)',
    'ALTER TABLE ap_bills ADD COLUMN obligation_amount REAL',
    'ALTER TABLE ap_bills ADD COLUMN variance_amount REAL',
    // PO receiving: the store day the goods came in (may be earlier than when
    // it was keyed — received_at) and the supplier's invoice # / date, which
    // also go on the receipt's A/P bill.
    'ALTER TABLE po_receipts ADD COLUMN received_date TEXT',
    // Goods received without a PO, linked to the PO afterwards
    // (POST /direct-receipts/:id/link-po): the PO lines take the quantities as
    // received — no stock or cost moves — and the receipt's A/P bill goes on the PO.
    // Consignment units: an agreement line's unit (the agreed cost is entered
    // per it, stored per stock unit), and an order line's unit — quantities
    // ordered/received stay in stock units; order_qty is in the line's unit.
    'ALTER TABLE consignment_agreement_items ADD COLUMN uom_id INTEGER',
    'ALTER TABLE consignment_agreement_items ADD COLUMN purchase_unit TEXT',
    'ALTER TABLE consignment_agreement_items ADD COLUMN units_per REAL NOT NULL DEFAULT 1',
    'ALTER TABLE consignment_order_items ADD COLUMN uom_id INTEGER',
    'ALTER TABLE consignment_order_items ADD COLUMN purchase_unit TEXT',
    'ALTER TABLE consignment_order_items ADD COLUMN units_per REAL NOT NULL DEFAULT 1',
    'ALTER TABLE consignment_order_items ADD COLUMN order_qty REAL',
    'ALTER TABLE consignment_orders ADD COLUMN source_po_id INTEGER REFERENCES purchase_orders(id)',
    // Order approval with signature (2026-11-27): a new order waits in
    // pending_approval until someone with consignment_order_approve (not
    // whoever raised it) signs it off → open; rejected needs a reason.
    'ALTER TABLE consignment_orders ADD COLUMN approved_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE consignment_orders ADD COLUMN approved_at DATETIME',
    'ALTER TABLE consignment_orders ADD COLUMN approval_signature TEXT',
    'ALTER TABLE consignment_orders ADD COLUMN rejected_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE consignment_orders ADD COLUMN rejected_at DATETIME',
    'ALTER TABLE consignment_orders ADD COLUMN rejection_reason TEXT',
    'ALTER TABLE consignment_grn_items ADD COLUMN price_before REAL',
    'ALTER TABLE consignment_grn_items ADD COLUMN price_set REAL',
    'ALTER TABLE consignment_order_items ADD COLUMN substitute_for_item_id INTEGER REFERENCES consignment_order_items(id)',
    'ALTER TABLE consignment_order_items ADD COLUMN substitute_grn_id INTEGER REFERENCES consignment_grns(id)',
    'ALTER TABLE consignment_order_items ADD COLUMN quantity_substituted REAL NOT NULL DEFAULT 0',
    'ALTER TABLE consignment_agreement_items ADD COLUMN added_from_grn_id INTEGER REFERENCES consignment_grns(id)',
    'ALTER TABLE consignment_agreement_items ADD COLUMN added_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE consignment_agreement_items ADD COLUMN added_at DATETIME',
    // Items added to an approved agreement wait for Finance (active = 0 until
    // then): approval_status pending|approved|rejected, NULL = on it from the
    // start (approved with the agreement).
    'ALTER TABLE consignment_agreement_items ADD COLUMN approval_status TEXT',
    'ALTER TABLE consignment_agreement_items ADD COLUMN approved_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE consignment_agreement_items ADD COLUMN approved_at DATETIME',
    'ALTER TABLE consignment_agreement_items ADD COLUMN approval_signature TEXT',
    'ALTER TABLE consignment_agreement_items ADD COLUMN rejected_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE consignment_agreement_items ADD COLUMN rejected_at DATETIME',
    'ALTER TABLE consignment_agreement_items ADD COLUMN rejection_reason TEXT',
    // A cost version corrected before it took effect (PATCH /consignment/agreements/:id/costs/:costId).
    'ALTER TABLE consignment_agreement_costs ADD COLUMN updated_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE consignment_agreement_costs ADD COLUMN updated_at DATETIME',
    'ALTER TABLE direct_receipts ADD COLUMN po_id INTEGER REFERENCES purchase_orders(id)',
    'ALTER TABLE direct_receipts ADD COLUMN po_linked_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE direct_receipts ADD COLUMN po_linked_at DATETIME',
    `CREATE TABLE IF NOT EXISTS direct_receipt_po_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id INTEGER NOT NULL REFERENCES direct_receipts(id),
      receipt_item_id INTEGER NOT NULL REFERENCES direct_receipt_items(id),
      po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
      po_item_id INTEGER NOT NULL REFERENCES purchase_order_items(id),
      quantity REAL NOT NULL,
      stock_units REAL NOT NULL,
      bill_linked INTEGER NOT NULL DEFAULT 0,
      linked_by INTEGER REFERENCES employees(id),
      linked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      unlinked_by INTEGER REFERENCES employees(id),
      unlinked_at DATETIME,
      unlink_reason TEXT
    )`,
    'CREATE INDEX IF NOT EXISTS idx_direct_receipt_po_links_po ON direct_receipt_po_links(po_id)',
    'CREATE INDEX IF NOT EXISTS idx_direct_receipt_po_links_receipt ON direct_receipt_po_links(receipt_id)',
    'ALTER TABLE po_receipts ADD COLUMN vendor_invoice_number TEXT',
    'ALTER TABLE po_receipts ADD COLUMN invoice_date TEXT',
    // Who last filled in / changed those details after the receipt (PATCH /purchase-orders/:id/receipts/:rid/details).
    'ALTER TABLE po_receipts ADD COLUMN details_updated_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE po_receipts ADD COLUMN details_updated_at DATETIME',
    // Duty, freight, clearing etc. per line unit in base currency, added to
    // the item's cost at receiving — never to the PO or the supplier's bill.
    'ALTER TABLE po_receipt_items ADD COLUMN landed_cost REAL',
    'ALTER TABLE ap_payments ADD COLUMN tax_amount REAL',
    'ALTER TABLE ap_payments ADD COLUMN credit_account TEXT',
    'ALTER TABLE ap_payments ADD COLUMN consignment_settlement_id INTEGER REFERENCES consignment_settlements(id)',
    'ALTER TABLE account_payments ADD COLUMN contra_id INTEGER REFERENCES contras(id)',
    // The customer account of a business that's also this supplier — the
    // link a contra (routes/contras.js) needs.
    'ALTER TABLE suppliers ADD COLUMN contra_customer_id INTEGER REFERENCES customers(id)',
    // What a request / PO is for, for the approver — kept off everything the
    // supplier sees (unlike notes, which print on the PO and pump authorization).
    'ALTER TABLE purchase_requests ADD COLUMN internal_notes TEXT',
    'ALTER TABLE purchase_orders ADD COLUMN internal_notes TEXT',
    // A credit note made by a return (lib/returnCreditNotes.js).
    'ALTER TABLE account_payments ADD COLUMN return_id INTEGER REFERENCES returns(id)',
    // Store credit spent on a sale, and which credit note / payment it came
    // out of (lib/returnCreditNotes.js useStoreCredit).
    `CREATE TABLE IF NOT EXISTS store_credit_uses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_id INTEGER NOT NULL REFERENCES account_payments(id),
      transaction_id INTEGER NOT NULL REFERENCES transactions(id),
      amount REAL NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    // An old-system credit note entered in the POS on a cash customer's
    // account (routes/customers.js /:id/legacy-credit-notes) — Books posts
    // these from the payments feed (Books-entered ones it posted itself).
    'ALTER TABLE account_payments ADD COLUMN entered_in_pos INTEGER DEFAULT 0',
    'ALTER TABLE account_payments ADD COLUMN legacy_credit_date TEXT',
    // A POS-entered legacy credit note voided before any of it was used —
    // the row is deleted, so this keeps the record and tells Books to
    // reverse its entry (GET /accounts/legacy-credit-voids).
    `CREATE TABLE IF NOT EXISTS legacy_credit_voids (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_id INTEGER NOT NULL,
      payment_number TEXT,
      customer_id INTEGER,
      credit_note_number TEXT,
      amount REAL NOT NULL,
      entered_by INTEGER,
      entered_at DATETIME,
      reason TEXT NOT NULL,
      voided_by INTEGER REFERENCES employees(id),
      voided_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    // A purchase request raised for a Shop Use request's stock shortage.
    'ALTER TABLE purchase_requests ADD COLUMN shop_use_request_id INTEGER REFERENCES shop_use_requests(id)',
    // One key per opened PR form (POST /purchase-requests client_key): a second
    // POST with the same key — a double click while documents upload, or a
    // retry after the submit step failed — returns the request already made.
    'ALTER TABLE purchase_requests ADD COLUMN client_key TEXT',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_purchase_requests_client_key ON purchase_requests(client_key) WHERE client_key IS NOT NULL',
    // Same for a new consignment order (POST /consignment/orders client_key):
    // a double click on Create Order returns the order already made.
    'ALTER TABLE consignment_orders ADD COLUMN client_key TEXT',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_consignment_orders_client_key ON consignment_orders(client_key) WHERE client_key IS NOT NULL',
    // Cycle counts allow for stock that moves while a count is open: each
    // upload line records the system on-hand when it was saved, and the line's
    // variance is measured against that (expected_at_count) rather than the
    // figure copied when the session was created. Commit applies it as a delta,
    // so sales/receipts after the count stay in the stock.
    'ALTER TABLE cycle_count_upload_lines ADD COLUMN stock_snapshot REAL',
    'ALTER TABLE cycle_count_items ADD COLUMN expected_at_count REAL',
    // Special Project custom lines (lib/quoteLines.js): extended = quantity ×
    // rent_period × unit_price. discount_applied = 1 means discount_amount was
    // taken off total; on other lines it's only recorded for reference.
    'ALTER TABLE quotation_items ADD COLUMN rent_period REAL',
    'ALTER TABLE quotation_items ADD COLUMN rent_period_unit TEXT',
    'ALTER TABLE quotation_items ADD COLUMN discount_percent REAL',
    'ALTER TABLE quotation_items ADD COLUMN discount_applied INTEGER NOT NULL DEFAULT 0',
    // The salesperson who owns this customer's transactions (lib/salesCredit.js).
    'ALTER TABLE customers ADD COLUMN salesperson_id INTEGER REFERENCES employees(id)',
    // The branch a customer belongs to, for the A/R branch filter (by home
    // branch; the other way filters by the branch an invoice was raised at).
    // Set on the customer form or in bulk from Accounts Receivable.
    'ALTER TABLE customers ADD COLUMN home_branch_id INTEGER REFERENCES branches(id)',
    // How a refund was paid out and the cash drawer session it came out of
    // (cash always has one; card / check / direct deposit when the person had
    // a drawer open), and when — for a converted exchange that's later than
    // the return. The drawer report takes refunds off each tender's expected.
    'ALTER TABLE returns ADD COLUMN refund_method TEXT',
    'ALTER TABLE returns ADD COLUMN drawer_session_id INTEGER REFERENCES drawer_sessions(id)',
    'ALTER TABLE returns ADD COLUMN refunded_at DATETIME',
    // Sold now, collected later: a ticket line the selling branch is short of
    // can come from another branch (POS "Get from another branch"). The sale is
    // completed and paid as usual; transfer_qty stock units of the line come
    // on a transfer request from transfer_from_branch_id (branch_transfers
    // .transaction_id links it back), and transfer_received_qty of them have
    // arrived — each arrival comes straight off the selling branch's stock,
    // since they're the customer's. transactions.collection_status (not
    // fulfillment_status, which is online orders' pending/ready/shipped):
    // awaiting_transfer → ready (all arrived; staff contact the customer) →
    // collected (handed over). See lib/saleTransfers.js.
    'ALTER TABLE transaction_items ADD COLUMN transfer_from_branch_id INTEGER REFERENCES branches(id)',
    'ALTER TABLE transaction_items ADD COLUMN transfer_qty REAL',
    'ALTER TABLE transaction_items ADD COLUMN transfer_received_qty REAL NOT NULL DEFAULT 0',
    'ALTER TABLE transactions ADD COLUMN collection_status TEXT',
    'ALTER TABLE transactions ADD COLUMN ready_at DATETIME',
    'ALTER TABLE transactions ADD COLUMN contacted_at DATETIME',
    'ALTER TABLE transactions ADD COLUMN contacted_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE transactions ADD COLUMN contact_note TEXT',
    'ALTER TABLE transactions ADD COLUMN collected_at DATETIME',
    'ALTER TABLE transactions ADD COLUMN collected_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE branch_transfers ADD COLUMN transaction_id INTEGER REFERENCES transactions(id)',
    // Staff purchases (lib/staffPurchases.js): an employee's own customer
    // account (one per employee), their limit tier ('staff' | 'manager') and
    // an optional personal limit that replaces the tier's.
    'ALTER TABLE customers ADD COLUMN staff_employee_id INTEGER REFERENCES employees(id)',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_staff_employee ON customers(staff_employee_id) WHERE staff_employee_id IS NOT NULL',
    "ALTER TABLE employees ADD COLUMN staff_purchase_tier TEXT DEFAULT 'staff'",
    'ALTER TABLE employees ADD COLUMN staff_purchase_limit REAL',
    // Shop Use backdating (2026-11-21): the day the items were actually
    // requested, and the issue's transaction date (its Books posting date) —
    // store days; NULL on older rows = created_at / issued_at.
    'ALTER TABLE shop_use_requests ADD COLUMN requested_date TEXT',
    'ALTER TABLE shop_use_issues ADD COLUMN transaction_date TEXT',
    // PO receiving substitutes and close short (2026-11-23). A substitute is
    // its own PO line (another SKU sent in place of part of a line) made at
    // receipt `substitute_receipt_id`; the original line's quantity_ordered
    // and amounts drop by what it took and `quantity_substituted` records it.
    // Close short takes the rest of a line off the PO (amounts kept to undo).
    'ALTER TABLE purchase_order_items ADD COLUMN substitute_for_item_id INTEGER REFERENCES purchase_order_items(id)',
    'ALTER TABLE purchase_order_items ADD COLUMN substitute_receipt_id INTEGER REFERENCES po_receipts(id)',
    'ALTER TABLE purchase_order_items ADD COLUMN quantity_substituted REAL NOT NULL DEFAULT 0',
    'ALTER TABLE purchase_order_items ADD COLUMN quantity_closed_short REAL NOT NULL DEFAULT 0',
    'ALTER TABLE purchase_order_items ADD COLUMN closed_short_total REAL NOT NULL DEFAULT 0',
    'ALTER TABLE purchase_order_items ADD COLUMN closed_short_tax REAL NOT NULL DEFAULT 0',
    'ALTER TABLE purchase_order_items ADD COLUMN closed_short_discount REAL NOT NULL DEFAULT 0',
    'ALTER TABLE purchase_order_items ADD COLUMN closed_short_reason TEXT',
    'ALTER TABLE purchase_order_items ADD COLUMN closed_short_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE purchase_order_items ADD COLUMN closed_short_at DATETIME',
    // Security's return check-in (My Verifications), waiting for the cashier's
    // Process Return: when, who, their signature, and per item
    // [{ item_id, quantity, condition }]. Cleared once the return is processed.
    'ALTER TABLE rental_agreements ADD COLUMN return_checkin_at DATETIME',
    'ALTER TABLE rental_agreements ADD COLUMN return_checkin_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE rental_agreements ADD COLUMN return_checkin_signature TEXT',
    'ALTER TABLE rental_agreements ADD COLUMN return_checkin_items TEXT',
    // Rental yard (owner's rule, 2026-12-04): a location that holds rental
    // equipment and issues/receives/services it but never sells. A rental of
    // its equipment is credited and paid at the booker's own location —
    // rental_agreements.sales_branch_id (NULL = branch_id, every older one).
    'ALTER TABLE branches ADD COLUMN is_rental_yard INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE rental_agreements ADD COLUMN sales_branch_id INTEGER REFERENCES branches(id)',
    // Which item a handover photo shows; SKU/name snapshotted so a later swap doesn't relabel it.
    'ALTER TABLE rental_agreement_photos ADD COLUMN item_id INTEGER REFERENCES rental_agreement_items(id)',
    'ALTER TABLE rental_agreement_photos ADD COLUMN item_sku TEXT',
    'ALTER TABLE rental_agreement_photos ADD COLUMN item_name TEXT',
    // The driver's drop-off at the receiving branch (Branch Transfer Dispatch
    // → Dropped Off); the branch then counts it in with Receive.
    'ALTER TABLE branch_transfers ADD COLUMN dropped_off_at DATETIME',
    'ALTER TABLE branch_transfers ADD COLUMN dropped_off_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE branch_transfers ADD COLUMN dropoff_note TEXT',
    // Who cancelled a transfer, when, and from which stage (PATCH /:id/cancel),
    // and its reopening (PATCH /:id/reopen puts a cancelled transfer back to a
    // request; each reopening logged with what it had before).
    'ALTER TABLE branch_transfers ADD COLUMN cancelled_at DATETIME',
    'ALTER TABLE branch_transfers ADD COLUMN cancelled_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE branch_transfers ADD COLUMN cancelled_from_status TEXT',
    `CREATE TABLE IF NOT EXISTS branch_transfer_reopenings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transfer_id INTEGER NOT NULL REFERENCES branch_transfers(id),
      reopened_by INTEGER REFERENCES employees(id),
      reopened_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      reason TEXT NOT NULL,
      cancelled_at DATETIME,
      cancelled_by INTEGER REFERENCES employees(id),
      cancelled_from_status TEXT,
      previous_json TEXT
    )`,
    'CREATE INDEX IF NOT EXISTS idx_branch_transfer_reopenings_transfer ON branch_transfer_reopenings(transfer_id)',
    // Quotes, sales and rentals in another currency (lib/docCurrency.js): amounts
    // stay in base; NULL = base currency, rate = base per 1 unit.
    'ALTER TABLE quotations ADD COLUMN currency TEXT',
    'ALTER TABLE quotations ADD COLUMN exchange_rate REAL',
    // Who allowed a Valid Until other than the standard 30 days, and why
    // (lib/quoteValidity.js).
    'ALTER TABLE quotations ADD COLUMN validity_override_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE quotations ADD COLUMN validity_override_at DATETIME',
    'ALTER TABLE quotations ADD COLUMN validity_override_reason TEXT',
    'ALTER TABLE transactions ADD COLUMN currency TEXT',
    'ALTER TABLE transactions ADD COLUMN exchange_rate REAL',
    'ALTER TABLE rental_agreements ADD COLUMN currency TEXT',
    'ALTER TABLE rental_agreements ADD COLUMN exchange_rate REAL',
    'ALTER TABLE sp_rental_charge_bills ADD COLUMN currency TEXT',
    'ALTER TABLE sp_rental_charge_bills ADD COLUMN exchange_rate REAL',
    "INSERT OR IGNORE INTO settings (key, value) VALUES ('staff_discount_pct', '15')",
    "INSERT OR IGNORE INTO settings (key, value) VALUES ('staff_purchase_limit_staff', '45000')",
    "INSERT OR IGNORE INTO settings (key, value) VALUES ('staff_purchase_limit_manager', '150000')",
    "INSERT OR IGNORE INTO settings (key, value) VALUES ('staff_purchase_period', 'month')",
    "INSERT OR IGNORE INTO settings (key, value) VALUES ('staff_discount_min', '0')",
    // Supplier / freight forwarder logins (routes/forwarder.js) and what they
    // record on a PO (lib/poForwarding.js), all in USD. forwarder_id = who buys
    // and ships it, when that isn't the supplier it's made out to.
    'ALTER TABLE employees ADD COLUMN portal_supplier_id INTEGER REFERENCES suppliers(id)',
    'ALTER TABLE purchase_orders ADD COLUMN forwarder_id INTEGER REFERENCES suppliers(id)',
    'ALTER TABLE purchase_order_items ADD COLUMN fwd_qty_purchased REAL DEFAULT 0',
    'ALTER TABLE purchase_order_items ADD COLUMN fwd_qty_shipped REAL DEFAULT 0',
    "ALTER TABLE purchase_order_items ADD COLUMN fwd_rest_status TEXT DEFAULT 'pending'",
    'ALTER TABLE purchase_order_items ADD COLUMN fwd_unit_cost REAL',
    'ALTER TABLE purchase_order_items ADD COLUMN fwd_note TEXT',
    'ALTER TABLE po_attachments ADD COLUMN uploaded_by INTEGER REFERENCES employees(id)',
    'ALTER TABLE po_attachments ADD COLUMN forwarder_supplier_id INTEGER REFERENCES suppliers(id)',
    `CREATE TABLE IF NOT EXISTS po_forwarder_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
      supplier_id INTEGER REFERENCES suppliers(id),
      kind TEXT NOT NULL,
      entry_date TEXT NOT NULL,
      amount REAL NOT NULL,
      payee TEXT,
      method TEXT,
      reference TEXT,
      note TEXT,
      created_by INTEGER REFERENCES employees(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      voided_by INTEGER REFERENCES employees(id),
      voided_at DATETIME
    )`,
    'CREATE INDEX IF NOT EXISTS idx_po_forwarder_entries_po ON po_forwarder_entries(po_id)',
    `CREATE TABLE IF NOT EXISTS po_forwarder_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
      employee_id INTEGER REFERENCES employees(id),
      detail TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    'CREATE INDEX IF NOT EXISTS idx_po_forwarder_log_po ON po_forwarder_log(po_id)',
    'CREATE INDEX IF NOT EXISTS idx_purchase_orders_forwarder ON purchase_orders(forwarder_id)',
    // Where a PO line is bought, when the forwarder splits it over several
    // places: quantities in the line's own unit, unit_cost in USD per pack of
    // pack_size (1 = single items). A line with none is one source read from
    // its fwd_ columns (sourcesOf in lib/poForwarding.js).
    `CREATE TABLE IF NOT EXISTS po_item_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
      po_item_id INTEGER NOT NULL REFERENCES purchase_order_items(id),
      source TEXT,
      quantity REAL NOT NULL DEFAULT 0,
      pack_size REAL NOT NULL DEFAULT 1,
      qty_purchased REAL NOT NULL DEFAULT 0,
      qty_shipped REAL NOT NULL DEFAULT 0,
      rest_status TEXT NOT NULL DEFAULT 'pending',
      unit_cost REAL,
      order_number TEXT,
      tracking_number TEXT,
      note TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    'CREATE INDEX IF NOT EXISTS idx_po_item_sources_po ON po_item_sources(po_id)',
    'CREATE INDEX IF NOT EXISTS idx_po_item_sources_item ON po_item_sources(po_item_id)',
    'ALTER TABLE po_forwarder_entries ADD COLUMN card_last4 TEXT',
    'ALTER TABLE po_forwarder_entries ADD COLUMN reimbursable INTEGER DEFAULT 0',
    // Items moved between bins (POST /warehouse/assignments/move). Names and
    // codes are copied and nothing is a foreign key, so the history outlives
    // a deleted bin or item.
    `CREATE TABLE IF NOT EXISTS bin_moves (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER,
      product_name TEXT,
      sku TEXT,
      from_bin_id INTEGER,
      from_bin_code TEXT,
      to_bin_id INTEGER,
      to_bin_code TEXT,
      branch_id INTEGER,
      quantity REAL NOT NULL DEFAULT 0,
      left_in_bin REAL NOT NULL DEFAULT 0,
      employee_id INTEGER,
      employee_name TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    'CREATE INDEX IF NOT EXISTS idx_bin_moves_created ON bin_moves(created_at)',
    // move | assign (to_bin only) | remove (from_bin only) | quantity (typed
    // over: same bin both sides, quantity = the change, left_in_bin = the new figure)
    "ALTER TABLE bin_moves ADD COLUMN action TEXT NOT NULL DEFAULT 'move'",
    // relocate = the bin itself moved to another bay / shelf: same bin both
    // sides, no product_id, product_name / sku list what was in it, quantity =
    // the total in it. The bay and shelf it left are kept for the filters.
    'ALTER TABLE bin_moves ADD COLUMN from_zone_id INTEGER',
    'ALTER TABLE bin_moves ADD COLUMN from_shelf TEXT',
    'ALTER TABLE bin_moves ADD COLUMN from_place TEXT',
    'ALTER TABLE bin_moves ADD COLUMN to_place TEXT',
  ];
  for (const sql of migrations) {
    try { await db.execute({ sql, args: [] }); } catch(e) {}
  }

  // SKUs unique per kind (retail / rental) instead of overall, then take
  // apart the rental items the retail import wrote retail details over.
  // After the migrations so the rebuilt products table has every column.
  {
    const { relaxProductSkuUnique, splitRetailFromRentalImports } = require('./lib/productKinds');
    let skuPerKind = false;
    try { await relaxProductSkuUnique(db); skuPerKind = true; } catch(e) { console.error('[products] SKU-per-kind rebuild failed:', e.message); }
    if (skuPerKind) {
      try { await splitRetailFromRentalImports(db); } catch(e) { console.error('[products] retail/rental split failed:', e.message); }
    }
  }

  // One-time: credit-note returns made before they were recorded as credit
  // notes on the account — each gets its CN- document (dated with the return),
  // applied to its sale's invoice up to what that still owes today.
  try {
    const { rows: pending } = await db.execute(`SELECT r.id, r.return_number, r.customer_id, r.employee_id, r.branch_id, r.total, r.created_at, r.original_transaction_id
      FROM returns r WHERE r.resolution = 'credit_note' AND r.customer_id IS NOT NULL AND r.total > 0
        AND NOT EXISTS (SELECT 1 FROM account_payments ap WHERE ap.return_id = r.id) ORDER BY r.id`);
    if (pending.length) {
      const { nextNumber } = require('./lib/nextNumber');
      const { recordReturnCreditNote } = require('./lib/returnCreditNotes');
      for (const r of pending) {
        const { rows: [t] } = await db.execute({ sql: 'SELECT id, transaction_number, payment_method, is_credit FROM transactions WHERE id = ?', args: [r.original_transaction_id] });
        const tx = await db.transaction('write');
        try {
          await recordReturnCreditNote(tx, { returnId: r.id, returnNumber: r.return_number, transaction: t, customerId: r.customer_id, employeeId: r.employee_id,
            branchId: r.branch_id, amount: r.total, number: await nextNumber(tx, 'account_payments', 'payment_number', 'CN-', 6), createdAt: r.created_at });
          await tx.commit();
        } catch(e) { await tx.rollback(); throw e; }
      }
    }
  } catch(e) { console.error('[db] return credit-note backfill:', e.message); }

  // One-time (after the credit notes above): store credit spent before
  // store_credit_uses existed comes out of the customer's open credits.
  try {
    const { rows: spent } = await db.execute(`SELECT t.id, t.customer_id, t.store_credit_applied FROM transactions t
      WHERE t.store_credit_applied > 0 AND t.customer_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM store_credit_uses s WHERE s.transaction_id = t.id) ORDER BY t.id`);
    if (spent.length) {
      const { useStoreCredit } = require('./lib/returnCreditNotes');
      for (const t of spent) await useStoreCredit(db, { customerId: t.customer_id, transactionId: t.id, amount: t.store_credit_applied });
    }
  } catch(e) { console.error('[db] store credit backfill:', e.message); }

  // One-time: the GCT in bills entered before ap_bills.tax_amount existed.
  // A receipt bill gets its received lines' tax exactly (as receiving now
  // works it out); any other PO bill the PO's tax share of its amount;
  // a bill with no PO none (edit it to enter the GCT).
  try {
    await db.execute(`UPDATE ap_bills SET tax_amount = (
      SELECT ROUND(SUM(ri.quantity * COALESCE(i.tax_amount, 0) / i.quantity_ordered)
               * CASE WHEN COALESCE(po.currency, '') <> '' THEN COALESCE(po.exchange_rate, 0) ELSE 1 END, 2)
      FROM po_receipts r JOIN po_receipt_items ri ON ri.receipt_id = r.id
      JOIN purchase_order_items i ON i.id = ri.po_item_id AND i.quantity_ordered > 0
      JOIN purchase_orders po ON po.id = r.po_id
      WHERE r.bill_id = ap_bills.id)
      WHERE tax_amount IS NULL AND EXISTS (SELECT 1 FROM po_receipts r WHERE r.bill_id = ap_bills.id)`);
    await db.execute(`UPDATE ap_bills SET tax_amount = COALESCE((
      SELECT ROUND(ap_bills.amount * po.tax_amount / po.total, 2) FROM purchase_orders po
      WHERE po.id = ap_bills.po_id AND po.total > 0 AND po.tax_amount > 0), 0)
      WHERE tax_amount IS NULL`);
    await db.execute('UPDATE ap_bills SET tax_amount = amount WHERE tax_amount > amount');
  } catch(e) {}

  // Starting opportunity lead types (more are added from the form).
  for (const name of ['Bid', 'Email', 'WhatsApp', 'Website', 'Site visit']) {
    try { await db.execute({ sql: 'INSERT OR IGNORE INTO crm_lead_types (name) VALUES (?)', args: [name] }); } catch(e) {}
  }

  // Departments typed on PRs before the pick-list existed join the list.
  try {
    await db.execute(`INSERT OR IGNORE INTO pr_departments (name)
      SELECT DISTINCT TRIM(department) FROM purchase_requests WHERE TRIM(COALESCE(department, '')) <> ''`);
  } catch(e) {}

  // quotation_item_sources.purchase_request_item_id originally declared a
  // plain (no ON DELETE action) FK to purchase_request_items — on a DB that
  // enforces foreign keys, that reference blocks the DROP TABLE below from
  // ever rebuilding purchase_request_items. It's just an internal bookkeeping
  // link the app already manages correctly, so it's rebuilt here without a
  // formal FK constraint (must run before the purchase_request_items rebuild).
  try {
    const { rows: [qis] } = await db.execute({ sql: "SELECT sql FROM sqlite_master WHERE type='table' AND name='quotation_item_sources'", args: [] });
    if (qis && /purchase_request_item_id INTEGER REFERENCES purchase_request_items/.test(qis.sql)) {
      const tx = await db.transaction('write');
      try {
        await tx.execute({ sql: `CREATE TABLE quotation_item_sources_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          quotation_item_id INTEGER NOT NULL REFERENCES quotation_items(id) ON DELETE CASCADE,
          branch_id INTEGER REFERENCES branches(id),
          quantity INTEGER NOT NULL,
          transfer_id INTEGER REFERENCES branch_transfers(id),
          purchase_request_item_id INTEGER,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`, args: [] });
        await tx.execute({ sql: `INSERT INTO quotation_item_sources_new (id, quotation_item_id, branch_id, quantity, transfer_id, purchase_request_item_id, created_at)
          SELECT id, quotation_item_id, branch_id, quantity, transfer_id, purchase_request_item_id, created_at FROM quotation_item_sources`, args: [] });
        await tx.execute({ sql: 'DROP TABLE quotation_item_sources', args: [] });
        await tx.execute({ sql: 'ALTER TABLE quotation_item_sources_new RENAME TO quotation_item_sources', args: [] });
        await tx.commit();
      } catch(e) { await tx.rollback(); throw e; }
    }
  } catch(e) {}

  // One-time fix: purchase_request_items.quotation_item_id and
  // purchase_order_items.quotation_item_id were added (above) with no ON
  // DELETE action, so on a DB that enforces foreign keys (e.g. Turso),
  // deleting a quotation_item — which PUT /quotations/:id does on every edit
  // — throws a FK constraint error once that item has been flagged into a
  // PR/PO. SQLite can't alter a column's FK action in place, so both tables
  // are rebuilt with ON DELETE SET NULL instead. Guarded by inspecting the
  // live table SQL so this only runs once.
  //
  // On a brand-new DB this runs on the first boot, after the migrations
  // above have already added later columns (work_order_item_id,
  // discount_amount) — so the rebuilt tables declare those too, and rows are
  // copied over by whatever columns the old and new tables share rather
  // than a fixed list, so no column the old table had is silently dropped.
  const copyCommonColumns = async (tx, from, to) => {
    const cols = async t => (await tx.execute({ sql: `PRAGMA table_info(${t})`, args: [] })).rows.map(r => r.name);
    const target = new Set(await cols(to));
    const shared = (await cols(from)).filter(c => target.has(c)).join(', ');
    await tx.execute({ sql: `INSERT INTO ${to} (${shared}) SELECT ${shared} FROM ${from}`, args: [] });
  };
  try {
    const { rows: [pri] } = await db.execute({ sql: "SELECT sql FROM sqlite_master WHERE type='table' AND name='purchase_request_items'", args: [] });
    if (pri && !/quotation_item_id INTEGER REFERENCES quotation_items\(id\) ON DELETE SET NULL/.test(pri.sql)) {
      const tx = await db.transaction('write');
      try {
        await tx.execute({ sql: `CREATE TABLE purchase_request_items_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pr_id INTEGER NOT NULL REFERENCES purchase_requests(id) ON DELETE CASCADE,
          product_id INTEGER REFERENCES products(id),
          product_name TEXT NOT NULL,
          sku TEXT,
          quantity INTEGER NOT NULL DEFAULT 1,
          unit_cost REAL DEFAULT 0,
          notes TEXT,
          total REAL DEFAULT 0,
          item_type TEXT DEFAULT 'sale',
          product_url TEXT,
          quotation_item_id INTEGER REFERENCES quotation_items(id) ON DELETE SET NULL,
          work_order_item_id INTEGER REFERENCES work_order_items(id),
          discount_amount REAL DEFAULT 0
        )`, args: [] });
        await copyCommonColumns(tx, 'purchase_request_items', 'purchase_request_items_new');
        await tx.execute({ sql: 'DROP TABLE purchase_request_items', args: [] });
        await tx.execute({ sql: 'ALTER TABLE purchase_request_items_new RENAME TO purchase_request_items', args: [] });
        await tx.commit();
      } catch(e) { await tx.rollback(); throw e; }
    }
  } catch(e) {}

  try {
    const { rows: [poi] } = await db.execute({ sql: "SELECT sql FROM sqlite_master WHERE type='table' AND name='purchase_order_items'", args: [] });
    if (poi && !/quotation_item_id INTEGER REFERENCES quotation_items\(id\) ON DELETE SET NULL/.test(poi.sql)) {
      const tx = await db.transaction('write');
      try {
        await tx.execute({ sql: `CREATE TABLE purchase_order_items_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
          product_id INTEGER REFERENCES products(id),
          product_name TEXT NOT NULL,
          sku TEXT,
          quantity_ordered INTEGER NOT NULL DEFAULT 1,
          quantity_received INTEGER DEFAULT 0,
          unit_cost REAL NOT NULL,
          total REAL NOT NULL,
          quantity_damaged INTEGER DEFAULT 0,
          damage_notes TEXT,
          quotation_item_id INTEGER REFERENCES quotation_items(id) ON DELETE SET NULL,
          work_order_item_id INTEGER REFERENCES work_order_items(id),
          discount_amount REAL DEFAULT 0
        )`, args: [] });
        await copyCommonColumns(tx, 'purchase_order_items', 'purchase_order_items_new');
        await tx.execute({ sql: 'DROP TABLE purchase_order_items', args: [] });
        await tx.execute({ sql: 'ALTER TABLE purchase_order_items_new RENAME TO purchase_order_items', args: [] });
        await tx.commit();
      } catch(e) { await tx.rollback(); throw e; }
    }
  } catch(e) {}

  // The two rebuilds above recreate their table with only the columns it had
  // when they were written. On a brand-new database they run AFTER the
  // migrations loop has added later columns (vendor discount, tax option,
  // case units…), so those would be dropped — re-apply this table's ADD
  // COLUMNs now. A no-op on any database rebuilt before those columns
  // existed (duplicate-column errors are swallowed, as in the main loop).
  for (const sql of migrations.filter(m => /^ALTER TABLE (purchase_order_items|purchase_request_items) ADD COLUMN/.test(m))) {
    try { await db.execute({ sql, args: [] }); } catch(e) {}
  }

  // POs under the old Pending / Received by Forwarder / Forwarded steps get
  // the matching line quantities. Only ever finds them once: a PO marked
  // forwarded since then has shipped lines.
  try {
    const old = "SELECT po.id FROM purchase_orders po WHERE po.freight_status = 'received_by_forwarder' OR (po.freight_status = 'forwarded' AND NOT EXISTS (SELECT 1 FROM purchase_order_items i WHERE i.po_id = po.id AND i.fwd_qty_shipped > 0))";
    const { rows } = await db.execute({ sql: old, args: [] });
    for (const { id } of rows) {
      await db.execute({ sql: `UPDATE purchase_order_items SET fwd_qty_purchased = quantity_ordered,
        fwd_qty_shipped = CASE WHEN (SELECT freight_status FROM purchase_orders WHERE id = ?) = 'forwarded' THEN quantity_ordered ELSE 0 END WHERE po_id = ? AND substitute_for_item_id IS NULL`, args: [id, id] });
      await db.execute({ sql: "UPDATE purchase_orders SET freight_status = 'purchased' WHERE id = ? AND freight_status = 'received_by_forwarder'", args: [id] });
    }
  } catch(e) { console.error('[purchase-orders] freight status conversion failed:', e.message); }

  // Units of measure: starter list on first run, then fold any product
  // still set up the old way (products.case_*) into a "Case" product unit.
  // Clearing case_* afterwards keeps this one-shot, so a Case unit later
  // removed on the product form isn't re-created on the next start.
  try {
    const { rows: [{ n }] } = await db.execute({ sql: 'SELECT COUNT(*) as n FROM units_of_measure', args: [] });
    if (!n) {
      for (const [name, abbr, dec] of [['Each', 'ea', 0], ['Case', 'cs', 0], ['Box', 'bx', 0], ['Pack', 'pk', 0], ['Dozen', 'dz', 0], ['Yard', 'yd', 1], ['Foot', 'ft', 1], ['Metre', 'm', 1], ['Kilogram', 'kg', 1], ['Pound', 'lb', 1], ['Litre', 'L', 1], ['Gallon', 'gal', 1]]) {
        await db.execute({ sql: 'INSERT OR IGNORE INTO units_of_measure (name, abbreviation, allow_decimal) VALUES (?,?,?)', args: [name, abbr, dec] });
      }
    }
    const { rows: caseProducts } = await db.execute({ sql: 'SELECT id, case_qty, case_price, case_barcode FROM products WHERE case_qty > 1', args: [] });
    if (caseProducts.length) {
      await db.execute({ sql: "INSERT OR IGNORE INTO units_of_measure (name, abbreviation, allow_decimal) VALUES ('Case', 'cs', 0)", args: [] });
      const { rows: [caseUnit] } = await db.execute({ sql: "SELECT id FROM units_of_measure WHERE name = 'Case'", args: [] });
      for (const p of caseProducts) {
        await db.execute({ sql: 'INSERT OR IGNORE INTO product_units (product_id, unit_id, factor, price, barcode) VALUES (?,?,?,?,?)', args: [p.id, caseUnit.id, p.case_qty, p.case_price, p.case_barcode || null] });
        await db.execute({ sql: 'UPDATE products SET case_qty = NULL, case_price = NULL, case_barcode = NULL WHERE id = ?', args: [p.id] });
      }
    }
  } catch(e) { console.error('Units of measure setup failed:', e.message); }

  // Backfill source for WooCommerce-imported transactions
  try {
    await db.execute({ sql: "UPDATE transactions SET source='woocommerce' WHERE transaction_number LIKE 'WC-%' AND (source IS NULL OR source='pos')", args: [] });
  } catch(e) {}

  // Backfill deposit_return_method on rentals settled before this column
  // existed, so the Rental Deposits dashboard's breakdown is complete from
  // day one rather than only covering returns processed after this feature
  // shipped. Only fills in the cases we can already know for certain from
  // existing data — a credit note already issued, or a credit-account
  // checkout (both auto-apply to account_balance, no manual disbursement),
  // or no refund having been due at all. A real cash/bank-transfer/
  // original-card refund that predates this feature has no record of HOW it
  // was actually paid out, so those rows are deliberately left NULL for
  // staff to record retroactively via PATCH .../deposit-return.
  try {
    await db.execute({ sql: "UPDATE rental_agreements SET deposit_return_method = 'store_credit' WHERE deposit_return_method IS NULL AND credit_note_amount > 0", args: [] });
    await db.execute({ sql: `UPDATE rental_agreements SET deposit_return_method = 'account_credit'
      WHERE deposit_return_method IS NULL AND status = 'returned' AND settlement_transaction_id IS NOT NULL
      AND checkout_transaction_id IN (SELECT id FROM transactions WHERE payment_method = 'credit')`, args: [] });
    await db.execute({ sql: `UPDATE rental_agreements SET deposit_return_method = 'not_applicable'
      WHERE deposit_return_method IS NULL AND status = 'returned' AND settlement_transaction_id IS NOT NULL
      AND settlement_transaction_id IN (SELECT id FROM transactions WHERE total >= 0)`, args: [] });
  } catch(e) {}

  // transactions.rental_deposit for rentals checked out/settled before it
  // existed, from their 'DEPOSIT' lines (no product), so past days' sales
  // figures leave deposits out too. Once.
  try {
    const { rows: [done] } = await db.execute({ sql: "SELECT value FROM settings WHERE key = 'backfill_rental_deposit'", args: [] });
    if (!done) {
      await db.execute({ sql: `UPDATE transactions SET rental_deposit = (
          SELECT COALESCE(SUM(ti.total), 0) FROM transaction_items ti WHERE ti.transaction_id = transactions.id AND ti.sku = 'DEPOSIT' AND ti.product_id IS NULL)
        WHERE id IN (SELECT transaction_id FROM transaction_items WHERE sku = 'DEPOSIT' AND product_id IS NULL)
          AND id IN (SELECT checkout_transaction_id FROM rental_agreements WHERE checkout_transaction_id IS NOT NULL
                     UNION SELECT settlement_transaction_id FROM rental_agreements WHERE settlement_transaction_id IS NOT NULL)`, args: [] });
      await db.execute({ sql: `UPDATE rental_agreements SET deposit_return_amount = ROUND(-(SELECT total FROM transactions WHERE id = rental_agreements.settlement_transaction_id), 2)
        WHERE deposit_return_amount IS NULL AND deposit_return_method IN ('cash', 'bank_transfer', 'original_card')
          AND settlement_transaction_id IN (SELECT id FROM transactions WHERE total < 0)`, args: [] });
      await db.execute({ sql: "UPDATE rental_agreements SET deposit_return_amount = credit_note_amount WHERE deposit_return_amount IS NULL AND credit_note_amount > 0", args: [] });
      await db.execute({ sql: "INSERT OR REPLACE INTO settings (key, value) VALUES ('backfill_rental_deposit', '1')", args: [] });
    }
  } catch(e) { console.error('[db] rental_deposit backfill failed:', e.message); }

  // Add CRM + commissions permissions to existing security groups
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      let changed = false;
      if (!('crm' in perms)) { perms.crm = (g.name === 'Administrator' || g.name === 'Manager'); changed = true; }
      if (!('commissions' in perms)) { perms.commissions = (g.name === 'Administrator' || g.name === 'Manager'); changed = true; }
      if (changed) await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
    }
  } catch(e) {}

  // Add transfers permission to existing security groups that are missing it
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      if (!('transfers' in perms)) {
        perms.transfers = g.name === 'Cashier' ? false : true;
        await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
      }
    }
  } catch(e) {}

  // Add multi_branch_access to existing security groups that are missing it
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      if (!('multi_branch_access' in perms)) {
        perms.multi_branch_access = (g.name === 'Administrator' || g.name === 'Manager');
        await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
      }
    }
  } catch(e) {}

  // Add pos_discount_override to existing security groups missing it —
  // Administrator/Manager only, since the whole point is a cashier can't
  // grant their own override (see POST /transactions and the "Discount"
  // action on a POS cart line).
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      if (!('pos_discount_override' in perms)) {
        perms.pos_discount_override = (g.name === 'Administrator' || g.name === 'Manager');
        await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
      }
    }
  } catch(e) {}

  // Once: the Security Group editor used to tick Rentals whenever a box
  // under it was ticked, so a driver- or guard-only group was saved with the
  // whole Rentals module (every rentals screen and amount). Untick Rentals on
  // a group whose only Rentals boxes are the driver/security ones.
  try {
    const { rows: [done] } = await db.execute({ sql: "SELECT value FROM settings WHERE key = 'fix_rentals_standalone_parent'", args: [] });
    if (!done) {
      const standalone = ['rentals_confirm_pickup', 'rentals_confirm_delivery', 'rentals_security_signoff'];
      const others = ['rentals_manage_items', 'rentals_checkout', 'rentals_returns', 'rentals_issue', 'rentals_pause', 'rentals_deposit_refund', 'rentals_credit_note'];
      const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
      for (const g of groups) {
        const perms = JSON.parse(g.permissions || '{}');
        if (perms.rentals && standalone.some(k => perms[k]) && others.every(k => perms[k] === false)) {
          perms.rentals = false;
          await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
          console.log(`[permissions] ${g.name}: Rentals unticked — only driver/security boxes were on`);
        }
      }
      await db.execute({ sql: "INSERT OR REPLACE INTO settings (key, value) VALUES ('fix_rentals_standalone_parent', '1')", args: [] });
    }
  } catch(e) {}
  // Same for Branch Transfers: a group with only Mark Picked Up / Mark
  // Dropped Off had Transfers ticked too (the whole module, cancelling included).
  try {
    const { rows: [done] } = await db.execute({ sql: "SELECT value FROM settings WHERE key = 'fix_transfers_standalone_parent'", args: [] });
    if (!done) {
      const standalone = ['transfers_pickup', 'transfers_dropoff'];
      const others = ['transfers_create', 'transfers_approve', 'transfers_quick'];
      const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
      for (const g of groups) {
        const perms = JSON.parse(g.permissions || '{}');
        if (perms.transfers && standalone.some(k => perms[k]) && others.every(k => perms[k] === false)) {
          perms.transfers = false;
          await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
          console.log(`[permissions] ${g.name}: Transfers unticked — only Mark Picked Up / Dropped Off were on`);
        }
      }
      await db.execute({ sql: "INSERT OR REPLACE INTO settings (key, value) VALUES ('fix_transfers_standalone_parent', '1')", args: [] });
    }
  } catch(e) {}
  // transfers_receive (count a transfer in at the branch) split off from
  // transfers_dropoff, now the driver's "delivered" mark: groups that could
  // receive before keep it — dropoff (or, unset, the Transfers module) and
  // more than the driver keys. Runs after the fix above.
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      if ('transfers_receive' in perms) continue;
      const dropoff = 'transfers_dropoff' in perms ? !!perms.transfers_dropoff : !!perms.transfers;
      const manage = !!perms.transfers || ['transfers_create', 'transfers_approve', 'transfers_quick'].some(k => perms[k]);
      perms.transfers_receive = dropoff && manage;
      await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
    }
  } catch(e) {}

  // Add promotions permission to existing security groups
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      if (!('promotions' in perms)) {
        perms.promotions = (g.name === 'Administrator' || g.name === 'Manager');
        await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
      }
    }
  } catch(e) {}

  // Add purchase_requests permission to existing security groups
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      if (!('purchase_requests' in perms)) {
        perms.purchase_requests = g.name !== 'Cashier';
        await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
      }
    }
  } catch(e) {}

  // Add services permission to existing security groups
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      if (!('services' in perms)) {
        perms.services = g.name !== 'Cashier';
        await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
      }
    }
  } catch(e) {}

  // Add warehouse / shipping / cycle-counts permissions to existing security groups
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      let changed = false;
      if (!('warehouse' in perms)) { perms.warehouse = (g.name === 'Administrator' || g.name === 'Manager'); changed = true; }
      if (!('shipping' in perms)) { perms.shipping = (g.name === 'Administrator' || g.name === 'Manager'); changed = true; }
      if (!('cycle-counts' in perms)) { perms['cycle-counts'] = (g.name === 'Administrator' || g.name === 'Manager'); changed = true; }
      if (!('drawers' in perms)) { perms.drawers = (g.name === 'Administrator' || g.name === 'Manager'); changed = true; }
      if (!('void_transactions' in perms)) { perms.void_transactions = (g.name === 'Administrator' || g.name === 'Manager'); changed = true; }
      if (!('process_returns' in perms)) { perms.process_returns = (g.name === 'Administrator' || g.name === 'Manager'); changed = true; }
      if (changed) await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
    }
  } catch(e) {}

  // Add rentals permission to existing security groups — checkout/return is a
  // daily front-counter task, so it defaults on for every group (like pos:true).
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      if (!('rentals' in perms)) {
        perms.rentals = true;
        await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
      }
    }
  } catch(e) {}

  // Add layaway permission to existing security groups — the module flag
  // (view-only) defaults on for everyone like rentals above, but the
  // create/payments/cancel sub-permissions do NOT default on for most users:
  // per the store's policy, only Administrator/Manager get them out of the
  // box, everyone else needs an explicit grant via Security Groups.
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      let changed = false;
      const isAdminOrManager = g.name === 'Administrator' || g.name === 'Manager';
      if (!('layaway' in perms)) { perms.layaway = true; changed = true; }
      if (!('layaway_create' in perms)) { perms.layaway_create = isAdminOrManager; changed = true; }
      if (!('layaway_payments' in perms)) { perms.layaway_payments = isAdminOrManager; changed = true; }
      if (!('layaway_cancel' in perms)) { perms.layaway_cancel = isAdminOrManager; changed = true; }
      if (changed) await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
    }
  } catch(e) {}

  // Add rentals_issue permission (mark-as-issued/dispatch action) to existing
  // security groups — same "off for most, on for Administrator/Manager"
  // policy as the other rental management sub-permissions above.
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      if (!('rentals_issue' in perms)) {
        perms.rentals_issue = (g.name === 'Administrator' || g.name === 'Manager');
        await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
      }
    }
  } catch(e) {}

  // Add transfers_pickup/transfers_dropoff (branch-transfer dispatch actions,
  // shown as "Picked Up"/"Dropped Off" on the Dispatch page) to existing
  // security groups — same "off for most, on for Administrator/Manager"
  // policy as the other dispatch-related sub-permissions above.
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      let changed = false;
      if (!('transfers_pickup' in perms)) { perms.transfers_pickup = (g.name === 'Administrator' || g.name === 'Manager'); changed = true; }
      if (!('transfers_dropoff' in perms)) { perms.transfers_dropoff = (g.name === 'Administrator' || g.name === 'Manager'); changed = true; }
      if (changed) await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
    }
  } catch(e) {}

  // Add discount-cards permission to existing security groups
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      if (!('discount-cards' in perms)) {
        perms['discount-cards'] = (g.name === 'Administrator' || g.name === 'Manager');
        await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
      }
    }
  } catch(e) {}

  // Add cash-back-cards permission to existing security groups — same policy
  // as discount-cards above.
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      if (!('cash-back-cards' in perms)) {
        perms['cash-back-cards'] = (g.name === 'Administrator' || g.name === 'Manager');
        await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
      }
    }
  } catch(e) {}

  // Add sales_manager permission to existing security groups — gates
  // PATCH /quotations/:id/reassign (see routes/quotations.js). Administrator
  // and Manager get it by default like every other new module permission
  // added this way; a dedicated "Sales Manager" group can be created (or an
  // existing one edited) to grant it more narrowly.
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      if (!('sales_manager' in perms)) {
        perms.sales_manager = (g.name === 'Administrator' || g.name === 'Manager');
        await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
      }
    }
  } catch(e) {}

  // Add special_projects / special_projects_approve to existing security
  // groups — unlike every other module permission above, this does NOT
  // default to Administrator-or-Manager: special projects are meant to stay
  // restricted to a handful of people, so only Administrator gets it out of
  // the box. A store grants it to specific staff via Security Groups.
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      let changed = false;
      if (!('special_projects' in perms)) { perms.special_projects = (g.name === 'Administrator'); changed = true; }
      if (!('special_projects_approve' in perms)) { perms.special_projects_approve = (g.name === 'Administrator'); changed = true; }
      if (changed) await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
    }
  } catch(e) {}

  // Add customers_rental_preapprove to existing security groups — same
  // reasoning as special_projects above: this overrides the rental
  // compliance gate (assertRentalCustomerEligible in lib/rentals.js), so it
  // does NOT inherit the blanket Administrator-or-Manager default every
  // other sub-permission gets here. Only Administrator has it out of the
  // box; a store grants it to whoever should be allowed to preapprove
  // legacy-imported rental customers via Security Groups.
  try {
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      if (!('customers_rental_preapprove' in perms)) {
        perms.customers_rental_preapprove = (g.name === 'Administrator');
        await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
      }
    }
  } catch(e) {}

  // Build/refresh customer_phone_keys for every customer whose phone changed
  // since its keys were made — all of them the first time, then only ones
  // written by something that didn't call syncPhoneKeys. Batched, and NOT
  // awaited: a migrated list of tens of thousands of customers takes minutes
  // on a remote DB, and the app shouldn't be unavailable meanwhile —
  // findDuplicateCustomers' whole-field fallback covers rows not done yet.
  (async () => {
    const { phoneKeys } = require('./lib/phoneKeys');
    for (;;) {
      const { rows } = await db.execute({ sql: "SELECT id, phone FROM customers WHERE phone_keys_src IS NULL OR phone_keys_src != COALESCE(phone, '') LIMIT 500", args: [] });
      if (!rows.length) break;
      const stmts = [];
      for (const r of rows) {
        stmts.push({ sql: 'DELETE FROM customer_phone_keys WHERE customer_id = ?', args: [r.id] });
        for (const key of phoneKeys(r.phone)) stmts.push({ sql: 'INSERT INTO customer_phone_keys (customer_id, phone_key) VALUES (?, ?)', args: [r.id, key] });
        stmts.push({ sql: 'UPDATE customers SET phone_keys_src = ? WHERE id = ?', args: [r.phone || '', r.id] });
      }
      await db.batch(stmts, 'write');
    }
  })().catch(e => console.error('phone key backfill:', e.message));

  // One-time cleanup: the legacy customer migration (old system's Crystal
  // export, 2026-10-17) wrote each A/R customer's old balance into notes as
  // "Legacy #<code>; Legacy A/R balance <amount>[; …]". Those figures aren't
  // being used — opening balances come from another source — so strip just
  // that segment, keeping the Legacy # and anything after it. Matches only
  // notes that start with "Legacy #", so hand-typed notes are never touched.
  try {
    await db.execute({ sql: `UPDATE customers SET notes = (
        SELECT CASE WHEN instr(rest, '; ') = 0 THEN before ELSE before || substr(rest, instr(rest, '; ')) END
        FROM (SELECT substr(customers.notes, 1, instr(customers.notes, '; Legacy A/R balance ') - 1) AS before,
                     substr(customers.notes, instr(customers.notes, '; Legacy A/R balance ') + 2) AS rest))
      WHERE notes LIKE 'Legacy #%' AND instr(notes, '; Legacy A/R balance ') > 0`, args: [] });
  } catch(e) {}

  // One-time backfill: existing quotations never had original_employee_id,
  // so default it to whoever the quote is currently assigned to. Any quote
  // reassigned after this point keeps its true original via
  // PATCH /quotations/:id/reassign instead of this default.
  try {
    await db.execute({ sql: 'UPDATE quotations SET original_employee_id = employee_id WHERE original_employee_id IS NULL AND employee_id IS NOT NULL', args: [] });
  } catch(e) {}

  // Seed the "SN" serial-number entry item (see lib/serialNumber.js) — a
  // $0, untaxed service with no stock. Only inserted if no SN sku exists, so
  // an admin's later edits to it (price, name, deactivating it) stick.
  try {
    await db.execute({ sql: `INSERT INTO products (sku, name, description, price, cost, tax_rate, stock_qty, min_stock, is_service, taxable)
      SELECT 'SN', 'SN', 'Serial number entry — add after a serialized item to record its serial', 0, 0, 0, 0, 0, 1, 0
      WHERE NOT EXISTS (SELECT 1 FROM products WHERE UPPER(sku) = 'SN')`, args: [] });
  } catch(e) {}

  // Ensure admin always has a password — runs unconditionally on every boot
  {
    const { rows: [adminEmp] } = await db.execute({ sql: 'SELECT id, password FROM employees WHERE username = ?', args: ['admin'] });
    if (adminEmp && !adminEmp.password) {
      await db.execute({ sql: "UPDATE employees SET password='123456', must_change_password=1 WHERE username='admin'", args: [] });
    }
  }

  // Initialize branch_inventory for branch 1 for products with global stock but no branch records
  try {
    await db.execute({ sql: `INSERT OR IGNORE INTO branch_inventory (product_id, branch_id, stock_qty, min_stock)
      SELECT p.id, 1, p.stock_qty, p.min_stock FROM products p
      WHERE p.stock_qty > 0 AND NOT EXISTS (SELECT 1 FROM branch_inventory WHERE product_id = p.id)`, args: [] });
  } catch(e) {}

  // Seed branches
  const { rows: [branchCount] } = await db.execute({ sql: 'SELECT COUNT(*) as c FROM branches', args: [] });
  if (Number(branchCount.c) === 0) {
    await db.execute({ sql: 'INSERT INTO branches (branch_code, name, address, city, state, zip, phone, manager) VALUES (?,?,?,?,?,?,?,?)', args: ['BR-001','Main Store','100 Commerce Way','Springfield','IL','62701','(217) 555-0100','Admin User'] });
    await db.execute({ sql: 'INSERT INTO branches (branch_code, name, address, city, state, zip, phone, manager) VALUES (?,?,?,?,?,?,?,?)', args: ['BR-002','North Branch','250 Oak Ave','Springfield','IL','62702','(217) 555-0200','Jane Doe'] });
  }

  // Seed suppliers
  const { rows: [supplierCount] } = await db.execute({ sql: 'SELECT COUNT(*) as c FROM suppliers', args: [] });
  if (Number(supplierCount.c) === 0) {
    await db.execute({ sql: 'INSERT INTO suppliers (supplier_number,name,contact_name,email,phone,address,city,state,zip,payment_terms) VALUES (?,?,?,?,?,?,?,?,?,?)', args: ['SUP-0001','TechSupply Co','Mark Johnson','orders@techsupply.com','555-9001','1 Tech Park','Chicago','IL','60601','Net 30'] });
    await db.execute({ sql: 'INSERT INTO suppliers (supplier_number,name,contact_name,email,phone,address,city,state,zip,payment_terms) VALUES (?,?,?,?,?,?,?,?,?,?)', args: ['SUP-0002','Fashion World','Lisa Chen','buying@fashionworld.com','555-9002','22 Style Ave','New York','NY','10001','Net 15'] });
    await db.execute({ sql: 'INSERT INTO suppliers (supplier_number,name,contact_name,email,phone,address,city,state,zip,payment_terms) VALUES (?,?,?,?,?,?,?,?,?,?)', args: ['SUP-0003','FoodCo Distributors','Tom Green','sales@foodco.com','555-9003','5 Harvest Rd','Joliet','IL','60431','Net 30'] });
  }

  // Seed security groups
  const { rows: [sgCount] } = await db.execute({ sql: 'SELECT COUNT(*) as c FROM security_groups', args: [] });
  if (Number(sgCount.c) === 0) {
    await db.execute({ sql: 'INSERT INTO security_groups (name, description, permissions) VALUES (?,?,?)', args: ['Administrator','Full system access',JSON.stringify({dashboard:true,pos:true,inventory:true,customers:true,transactions:true,reports:true,employees:true,settings:true,purchasing:true,branches:true,security:true,accounts:true,quotations:true,suppliers:true,transfers:true,transfers_pickup:true,transfers_dropoff:true,transfers_receive:true,crm:true,commissions:true,multi_branch_access:true,warehouse:true,shipping:true,'cycle-counts':true,drawers:true,void_transactions:true,promotions:true,process_returns:true,purchase_requests:true,services:true,rentals:true,rentals_issue:true,layaway:true,layaway_create:true,layaway_payments:true,layaway_cancel:true,'discount-cards':true,'cash-back-cards':true,work_orders:true,wo_intake:true,wo_assess:true,wo_assign_parts:true,wo_technician:true,wo_signoff:true,special_projects:true,special_projects_approve:true})] });
    await db.execute({ sql: 'INSERT INTO security_groups (name, description, permissions) VALUES (?,?,?)', args: ['Cashier','POS and basic operations',JSON.stringify({dashboard:true,pos:true,inventory:false,customers:true,transactions:true,reports:false,employees:false,settings:false,purchasing:false,branches:false,security:false,accounts:false,quotations:true,suppliers:false,transfers:false,transfers_pickup:false,transfers_dropoff:false,crm:false,commissions:false,multi_branch_access:false,warehouse:false,shipping:false,'cycle-counts':false,drawers:false,void_transactions:false,promotions:false,process_returns:false,purchase_requests:false,services:false,rentals:true,rentals_issue:false,layaway:true,layaway_create:false,layaway_payments:false,layaway_cancel:false,'discount-cards':false,'cash-back-cards':false,work_orders:true,wo_intake:false,wo_assess:false,wo_assign_parts:false,wo_technician:false,wo_signoff:false})] });
    await db.execute({ sql: 'INSERT INTO security_groups (name, description, permissions) VALUES (?,?,?)', args: ['Manager','Store management without admin',JSON.stringify({dashboard:true,pos:true,inventory:true,customers:true,transactions:true,reports:true,employees:true,settings:false,purchasing:true,branches:false,security:false,accounts:true,quotations:true,suppliers:true,transfers:true,transfers_pickup:true,transfers_dropoff:true,transfers_receive:true,crm:true,commissions:true,multi_branch_access:true,warehouse:true,shipping:true,'cycle-counts':true,drawers:true,void_transactions:true,promotions:true,process_returns:true,purchase_requests:true,services:true,rentals:true,rentals_issue:true,layaway:true,layaway_create:true,layaway_payments:true,layaway_cancel:true,'discount-cards':true,'cash-back-cards':true,work_orders:true,wo_intake:true,wo_assess:true,wo_assign_parts:true,wo_technician:true,wo_signoff:true})] });

    // Assign to existing employees
    try {
      const { rows: [br1] } = await db.execute({ sql: 'SELECT id FROM branches WHERE branch_code = ?', args: ['BR-001'] });
      const { rows: [br2] } = await db.execute({ sql: 'SELECT id FROM branches WHERE branch_code = ?', args: ['BR-002'] });
      const { rows: [sg1] } = await db.execute({ sql: 'SELECT id FROM security_groups WHERE name = ?', args: ['Administrator'] });
      const { rows: [sg2] } = await db.execute({ sql: 'SELECT id FROM security_groups WHERE name = ?', args: ['Cashier'] });
      const { rows: [sg3] } = await db.execute({ sql: 'SELECT id FROM security_groups WHERE name = ?', args: ['Manager'] });
      if (br1 && sg1) {
        await db.execute({ sql: 'UPDATE employees SET default_branch_id = ?, security_group_id = ? WHERE username = ?', args: [br1.id, sg1.id, 'admin'] });
        await db.execute({ sql: 'UPDATE employees SET default_branch_id = ?, security_group_id = ? WHERE username = ?', args: [br1.id, sg2.id, 'jdoe'] });
      }
      if (br2 && sg3) {
        await db.execute({ sql: 'UPDATE employees SET default_branch_id = ?, security_group_id = ? WHERE username = ?', args: [br2.id, sg3.id, 'bsmith'] });
      }
      if (br1) {
        const { rows: [adm] } = await db.execute({ sql: 'SELECT id FROM employees WHERE username = ?', args: ['admin'] });
        const { rows: [jdoe] } = await db.execute({ sql: 'SELECT id FROM employees WHERE username = ?', args: ['jdoe'] });
        const { rows: [bsmith] } = await db.execute({ sql: 'SELECT id FROM employees WHERE username = ?', args: ['bsmith'] });
        if (adm) await db.execute({ sql: 'INSERT OR IGNORE INTO employee_branches (employee_id, branch_id, is_default) VALUES (?,?,1)', args: [adm.id, br1.id] });
        if (jdoe) await db.execute({ sql: 'INSERT OR IGNORE INTO employee_branches (employee_id, branch_id, is_default) VALUES (?,?,1)', args: [jdoe.id, br1.id] });
        if (br2 && bsmith) await db.execute({ sql: 'INSERT OR IGNORE INTO employee_branches (employee_id, branch_id, is_default) VALUES (?,?,1)', args: [bsmith.id, br2.id] });
      }
    } catch(e) {}
  }

  // Admin > Active Sessions (`user-sessions`, sub `sessions_logout`) and
  // Admin > Assessment (`assessment`) got their own permission keys after
  // launch — before that they piggybacked on `security` / `security_manage`
  // and `employees`. Backfill each group from exactly those old keys so
  // nobody gains or loses access on upgrade; after that they're
  // independent and managed in Security Groups like any other key. Runs
  // after the first-run group seed above so a brand-new DB gets them on
  // its first boot too.
  try {
    const { can, reportKeysFor } = require('./lib/permissions');
    const { rows: groups } = await db.execute({ sql: 'SELECT id, name, permissions FROM security_groups', args: [] });
    for (const g of groups) {
      const perms = JSON.parse(g.permissions || '{}');
      let changed = false;
      const reportKeys = reportKeysFor(perms);
      if (Object.keys(reportKeys).length) { Object.assign(perms, reportKeys); changed = true; }
      // Lodgments (2026-12-31): new, so full-access groups only until ticked
      // in Security Groups. Its report starts on groups with both Reports and
      // Accounts, stored either way (an absent sub-key inherits `reports`).
      if (!('report_lodgments' in perms)) { perms.report_lodgments = can(perms, 'reports') && can(perms, 'accounts'); changed = true; }
      if (!('lodgments' in perms)) { perms.lodgments = can(perms, 'security') && can(perms, 'settings'); changed = true; }
      if (!('lodgments_verify' in perms)) { perms.lodgments_verify = can(perms, 'security') && can(perms, 'settings'); changed = true; }
      if (!('user-sessions' in perms)) { perms['user-sessions'] = can(perms, 'security'); changed = true; }
      if (!('sessions_logout' in perms)) { perms.sessions_logout = can(perms, 'security_manage'); changed = true; }
      if (!('assessment' in perms)) { perms.assessment = can(perms, 'employees'); changed = true; }
      // Override Discount Limit (manager PIN for a line or Ticket Discount
      // past the store's Maximum Discount): Administrator and Manager. The
      // older backfill further up runs before the first-run group seed, so a
      // brand-new DB only gets it here.
      if (!('pos_discount_override' in perms)) { perms.pos_discount_override = g.name === 'Administrator' || g.name === 'Manager'; changed = true; }
      // Starting consignment tracking and recording supplier-owned stock found
      // on hand used to need Settings; they're Consignment sub-permissions now,
      // off for every group until ticked in Security Groups (2026-11-13) — set
      // explicitly, since an absent sub-key falls back to the `consignment`
      // module (can()).
      if (!('consignment_go_live' in perms)) { perms.consignment_go_live = false; changed = true; }
      if (!('consignment_opening_record' in perms)) { perms.consignment_opening_record = false; changed = true; }
      // Accounts Payable is new (no earlier key gated it). It starts out with
      // full-access groups (those that manage Security Groups and Settings)
      // plus any group named for payables — e.g. an existing "Accounts
      // Payables" group set up ahead of this feature. Everyone else is
      // granted it in Security Groups. Checked with `in` so it runs once per
      // group and a later change in Security Groups sticks.
      if (!('payables' in perms)) {
        perms.payables = (can(perms, 'security') && can(perms, 'settings')) || /payable/i.test(g.name || '');
        changed = true;
      }
      // Payment requests: raising one starts with whoever could already
      // enter bills or pay vendors. Approving is a standalone key (not a
      // `payables` sub, which a full A/P grant would hand to the clerks who
      // raise requests) and starts on full-access groups only — the owner's
      // choice (2026-10-30); others are ticked in Security Groups.
      if (!('payables_requests' in perms)) { perms.payables_requests = can(perms, 'payables_bills') || can(perms, 'payables_payments'); changed = true; }
      if (!('payables_approve' in perms)) { perms.payables_approve = can(perms, 'security') && can(perms, 'settings'); changed = true; }
      // Shop Use is new (no earlier key gated it): the module and approving
      // (standalone shop_use_approve, never on your own request) start on
      // full-access groups only; everyone else is ticked in Security Groups.
      if (!('shop_use' in perms)) { perms.shop_use = can(perms, 'security') && can(perms, 'settings'); changed = true; }
      if (!('shop_use_approve' in perms)) { perms.shop_use_approve = can(perms, 'security') && can(perms, 'settings'); changed = true; }
      // Seeing and reconciling every cashier's drawer used to come with
      // Manage Drawers & Sessions; it's now its own key (2026-10-30), and
      // drawers_close covers your own drawer only. Seeded from the stored
      // drawers_manage (not can(), which would fall back to `drawers` —
      // every cashier's POS drawer key).
      if (!('drawers_reconcile_all' in perms)) { perms.drawers_reconcile_all = !!perms.drawers_manage; changed = true; }
      // Per-line margin on the POS screen briefly followed `reports_financial`
      // before getting its own standalone key — seeded from that so nobody's
      // view changes on upgrade. Standalone (not a `pos` sub) on purpose: a
      // sub would be inherited by every group with full `pos`, cashiers
      // included, and cost shouldn't show on a customer-facing screen by
      // default.
      if (!('pos_view_margin' in perms)) { perms.pos_view_margin = can(perms, 'reports_financial'); changed = true; }
      // Credit-account Block box (lib/creditBlock.js) — standalone for the
      // same reason: as a `customers` sub it would go to every group with
      // full Customers access, cashiers included. Starts on the groups the
      // owner chose (2026-10-18); others are ticked in Security Groups.
      // Merge Duplicate Customers — the same power as deleting a customer
      // (the duplicates are deactivated), so it starts wherever that is.
      if (!('customers_merge' in perms)) { perms.customers_merge = can(perms, 'customers_delete'); changed = true; }
      // Managing the units of measure list (lib/units.js) starts wherever
      // managing categories does.
      if (!('inventory_units' in perms)) { perms.inventory_units = can(perms, 'inventory_categories'); changed = true; }
      // Quick Transfer (send + receive in one step) starts with whoever can
      // already send transfers — the inventory team.
      if (!('transfers_quick' in perms)) { perms.transfers_quick = can(perms, 'transfers_approve'); changed = true; }
      // Deleting POs / purchase requests (a new power, 2026-11-02) starts
      // with whoever can approve them.
      if (!('purchasing_delete' in perms)) { perms.purchasing_delete = can(perms, 'purchasing_approve'); changed = true; }
      if (!('pr_delete' in perms)) { perms.pr_delete = can(perms, 'pr_approve'); changed = true; }
      // Consignment (2026-11-12, decision A9): agreements and orders with
      // whoever creates POs (Purchasing), entering a Consignment GRN with
      // whoever receives POs, approving one with whoever approves POs
      // (authorised receiving), and Finance's part (revenue/GCT treatment,
      // agreement approval, later reconciliation and settlement) with
      // whoever approves vendor payments.
      if (!('consignment_agreements' in perms)) { perms.consignment_agreements = can(perms, 'purchasing_create'); changed = true; }
      if (!('consignment_receive' in perms)) { perms.consignment_receive = can(perms, 'purchasing_receive'); changed = true; }
      if (!('consignment_grn_approve' in perms)) { perms.consignment_grn_approve = can(perms, 'purchasing_approve'); changed = true; }
      // Approving consignment orders (2026-11-27) starts with whoever approves POs.
      if (!('consignment_order_approve' in perms)) { perms.consignment_order_approve = can(perms, 'purchasing_approve'); changed = true; }
      if (!('consignment_finance' in perms)) { perms.consignment_finance = !!perms.payables_approve; changed = true; }
      // Deleting quotes (2026-11-12) starts with whoever can approve them.
      // Assigning staff accounts / staff purchase tiers and limits
      // (2026-11-20) starts with whoever could edit employees, which gated it.
      if (!('employees_staff_accounts' in perms)) { perms.employees_staff_accounts = can(perms, 'employees_edit'); changed = true; }
      // Opening a rental agreement's View window (2026-12-02): everyone with a
      // rentals key that works on agreements — not Issue / Dispatch alone.
      if (!('rentals_view_agreements' in perms)) { perms.rentals_view_agreements = ['rentals_manage_items', 'rentals_checkout', 'rentals_returns', 'rentals_pause', 'rentals_deposit_refund', 'rentals_credit_note'].some(k => can(perms, k)); changed = true; }
      // Authorising (manager PIN) the cancellation of a paid rental, which
      // voids its checkout (2026-12-08): starts with whoever authorises pauses.
      if (!('rentals_cancel_authorize' in perms)) { perms.rentals_cancel_authorize = can(perms, 'rentals_pause'); changed = true; }
      // Signing off a rental going out (2026-12-22): starts with whoever
      // authorises pauses.
      if (!('rentals_issue_authorize' in perms)) { perms.rentals_issue_authorize = can(perms, 'rentals_pause'); changed = true; }
      if (!('quotations_delete' in perms)) { perms.quotations_delete = can(perms, 'quotations_approve'); changed = true; }
      // Setting technician incentive targets (2026-11-23) starts with
      // whoever does supervisor sign-off on work orders.
      if (!('wo_incentives' in perms)) { perms.wo_incentives = can(perms, 'wo_signoff'); changed = true; }
      // Entering and changing sales budgets (2026-12-29) — standalone; starts
      // with Administrator and whoever sets salesperson targets.
      if (!('sales_budgets' in perms)) { perms.sales_budgets = !!perms.sales_manager || /^administrator$/i.test(String(g.name || '').trim()); changed = true; }
      // Sending/receiving work order items between store, Warehouse and
      // service center (2026-11-23): whoever has full Work Orders, and
      // Warehouse staff, who receive the items there.
      if (!('wo_movements' in perms)) { perms.wo_movements = !!perms.work_orders || can(perms, 'warehouse'); changed = true; }
      // Requesting an (advance) payment from an approved PO (2026-11-02)
      // starts with whoever can create POs.
      if (!('purchasing_request_payment' in perms)) { perms.purchasing_request_payment = can(perms, 'purchasing_create'); changed = true; }
      // Receiving goods with no PO (2026-11-03) starts with whoever can
      // already receive POs.
      if (!('purchasing_receive_direct' in perms)) { perms.purchasing_receive_direct = can(perms, 'purchasing_receive'); changed = true; }
      // Raising contra / barter offsets (2026-11-03) starts with whoever can
      // raise payment requests.
      if (!('payables_contra' in perms)) { perms.payables_contra = can(perms, 'payables_requests'); changed = true; }
      // Receiving customer account payments at the POS — standalone (not a
      // `pos` sub, which every full-POS group would inherit) and, by the
      // owner's choice (2026-10-19), only for the cashier groups.
      if (!('pos_receive_payment' in perms)) {
        perms.pos_receive_payment = /^(senior )?cashiers?$/i.test(String(g.name || '').trim());
        changed = true;
      }
      // Petty cash payouts from the drawer — standalone like Receive Payment
      // and, by the owner's choice (2026-10-20), starting on the cashier groups.
      if (!('pos_petty_cash' in perms)) {
        perms.pos_petty_cash = /^(senior )?cashiers?$/i.test(String(g.name || '').trim());
        changed = true;
      }
      // Putting a customer in a discounted customer category (2026-11-21,
      // owner: "only select people") — standalone, starts on Administrator
      // only; the owner ticks it for whoever else should have it.
      if (!('customers_discount_category' in perms)) {
        perms.customers_discount_category = /^administrator$/i.test(String(g.name || '').trim());
        changed = true;
      }
      // Assigning customers to salespeople (2026-12-07, owner: Accounts
      // Receivable needs it too) — split out of sales_manager as a standalone
      // key; starts on every group that has Sales Manager, and on Accounts
      // Receivable.
      if (!('customers_assign_salesperson' in perms)) {
        perms.customers_assign_salesperson = perms.sales_manager === true || /^accounts? receivables?$/i.test(String(g.name || '').trim());
        changed = true;
      }
      if (!('customers_credit_block' in perms)) {
        perms.customers_credit_block = /^(administrator|manager|accounts? receivables?)$/i.test(String(g.name || '').trim());
        changed = true;
      }
      // Entering an old-system credit note on a cash customer's account, and
      // voiding one entered by mistake (2026-11-04) — standalone (credit is
      // as good as cash, so not inherited with the Customers module):
      // entering starts on Administrator, Manager and Accounts Receivable,
      // voiding on Administrator only.
      if (!('customers_legacy_credit' in perms)) {
        perms.customers_legacy_credit = /^(administrator|manager|accounts? receivables?)$/i.test(String(g.name || '').trim());
        changed = true;
      }
      if (!('customers_legacy_credit_void' in perms)) {
        perms.customers_legacy_credit_void = /^administrator$/i.test(String(g.name || '').trim());
        changed = true;
      }
      // Authorizing a return with a manager PIN — standalone (not a
      // `transactions` sub, which the Cashier group's full Transactions grant
      // would inherit) and, by the owner's choice (2026-10-22), starting on
      // Administrator and Manager.
      if (!('returns_override' in perms)) {
        perms.returns_override = /^(administrator|manager)$/i.test(String(g.name || '').trim());
        changed = true;
      }
      // Allowing, with a PIN, a quote valid for anything but 30 days —
      // standalone (not inherited with the Quotations module, which cashiers
      // have); starts on the groups that already authorize returns.
      if (!('quotations_validity_override' in perms)) {
        perms.quotations_validity_override = perms.returns_override === true;
        changed = true;
      }
      // Authorizing, with a PIN, the reopening of a completed layaway (its
      // completing payment refunded, plan back to Active) — standalone (not
      // inherited with the Layaway module); starts on Administrator only
      // (owner's choice, 2026-12-09).
      if (!('layaway_reverse' in perms)) {
        perms.layaway_reverse = /^administrator$/i.test(String(g.name || '').trim());
        changed = true;
      }
      // Authorizing, with a PIN, receiving a consignment-agreement item as our
      // own stock on a PO / receipt without a PO — standalone; Administrator
      // only to start (owner's choice, 2026-12-11).
      if (!('consignment_receive_owned' in perms)) {
        perms.consignment_receive_owned = /^administrator$/i.test(String(g.name || '').trim());
        changed = true;
      }
      if (changed) await db.execute({ sql: 'UPDATE security_groups SET permissions = ? WHERE id = ?', args: [JSON.stringify(perms), g.id] });
    }
  } catch(e) {}

  // Seed categories and products
  const { rows: [catCount] } = await db.execute({ sql: 'SELECT COUNT(*) as c FROM categories', args: [] });
  if (Number(catCount.c) === 0) {
    await db.execute({ sql: 'INSERT INTO categories (name, description) VALUES (?, ?)', args: ['Electronics', 'Electronic devices and accessories'] });
    await db.execute({ sql: 'INSERT INTO categories (name, description) VALUES (?, ?)', args: ['Clothing', 'Apparel and accessories'] });
    await db.execute({ sql: 'INSERT INTO categories (name, description) VALUES (?, ?)', args: ['Food & Beverage', 'Food and drink items'] });
    await db.execute({ sql: 'INSERT INTO categories (name, description) VALUES (?, ?)', args: ['Home & Garden', 'Home improvement and garden supplies'] });
    await db.execute({ sql: 'INSERT INTO categories (name, description) VALUES (?, ?)', args: ['Sports & Outdoors', 'Sports equipment and outdoor gear'] });
    await db.execute({ sql: 'INSERT INTO categories (name, description) VALUES (?, ?)', args: ['Toys & Games', 'Toys, games, and entertainment'] });

    const pSql = 'INSERT INTO products (sku,barcode,name,description,category_id,price,cost,tax_rate,stock_qty,min_stock) VALUES (?,?,?,?,?,?,?,?,?,?)';
    // Electronics (category_id=1)
    await db.execute({ sql: pSql, args: ['ELEC-001','001001','Wireless Headphones','Premium over-ear headphones',1,79.99,35.00,8.5,25,5] });
    await db.execute({ sql: pSql, args: ['ELEC-002','001002','USB-C Cable 6ft','Fast charging cable',1,14.99,4.50,8.5,50,10] });
    await db.execute({ sql: pSql, args: ['ELEC-003','001003','Phone Case','Protective phone case',1,19.99,6.00,8.5,40,10] });
    await db.execute({ sql: pSql, args: ['ELEC-004','001004','Portable Charger 10000mAh','High capacity power bank',1,39.99,15.00,8.5,20,5] });
    await db.execute({ sql: pSql, args: ['ELEC-005','001005','Bluetooth Speaker','Waterproof portable speaker',1,59.99,22.00,8.5,15,5] });
    await db.execute({ sql: pSql, args: ['ELEC-006','001006','Smart Watch','Fitness tracking smartwatch',1,129.99,55.00,8.5,10,3] });
    // Clothing (category_id=2)
    await db.execute({ sql: pSql, args: ['CLTH-001','002001','T-Shirt Small','Cotton t-shirt - Small',2,24.99,8.00,8.5,30,10] });
    await db.execute({ sql: pSql, args: ['CLTH-002','002002','T-Shirt Medium','Cotton t-shirt - Medium',2,24.99,8.00,8.5,40,10] });
    await db.execute({ sql: pSql, args: ['CLTH-003','002003','T-Shirt Large','Cotton t-shirt - Large',2,24.99,8.00,8.5,35,10] });
    await db.execute({ sql: pSql, args: ['CLTH-004','002004','Jeans Regular','Classic denim jeans',2,59.99,22.00,8.5,20,5] });
    await db.execute({ sql: pSql, args: ['CLTH-005','002005','Baseball Cap','Adjustable cap',2,19.99,6.00,8.5,25,8] });
    await db.execute({ sql: pSql, args: ['CLTH-006','002006','Hoodie Medium','Fleece hoodie',2,44.99,16.00,8.5,18,5] });
    // Food & Beverage (category_id=3)
    await db.execute({ sql: pSql, args: ['FOOD-001','003001','Coffee Beans 1lb','Premium roasted beans',3,12.99,5.50,0,30,10] });
    await db.execute({ sql: pSql, args: ['FOOD-002','003002','Green Tea 20ct','Organic tea bags',3,7.99,3.00,0,45,15] });
    await db.execute({ sql: pSql, args: ['FOOD-003','003003','Dark Chocolate Bar','70% cacao chocolate',3,4.99,1.80,0,60,20] });
    await db.execute({ sql: pSql, args: ['FOOD-004','003004','Mixed Nuts 8oz','Premium mixed nuts',3,9.99,4.00,0,25,10] });
    await db.execute({ sql: pSql, args: ['FOOD-005','003005','Energy Drink 12oz','Natural energy drink',3,3.49,1.20,0,80,20] });
    await db.execute({ sql: pSql, args: ['FOOD-006','003006','Granola Bar','Oat and honey bar',3,2.49,0.90,0,100,25] });
    // Home & Garden (category_id=4)
    await db.execute({ sql: pSql, args: ['HOME-001','004001','Scented Candle','Soy wax candle',4,16.99,5.50,8.5,35,10] });
    await db.execute({ sql: pSql, args: ['HOME-002','004002','Ceramic Plant Pot','6 inch pot',4,12.99,4.50,8.5,20,5] });
    await db.execute({ sql: pSql, args: ['HOME-003','004003','Dish Soap 16oz','Eco-friendly soap',4,5.99,2.00,0,40,15] });
    await db.execute({ sql: pSql, args: ['HOME-004','004004','Picture Frame 5x7','Wooden frame',4,14.99,5.00,8.5,25,8] });
    await db.execute({ sql: pSql, args: ['HOME-005','004005','Throw Pillow 18x18','Decorative pillow',4,22.99,8.50,8.5,15,5] });
    // Sports (category_id=5)
    await db.execute({ sql: pSql, args: ['SPRT-001','005001','Water Bottle 32oz','Insulated steel bottle',5,29.99,10.00,8.5,30,10] });
    await db.execute({ sql: pSql, args: ['SPRT-002','005002','Resistance Bands Set','Set of 5 bands',5,24.99,8.50,8.5,20,5] });
    await db.execute({ sql: pSql, args: ['SPRT-003','005003','Jump Rope','Adjustable speed rope',5,14.99,5.00,8.5,25,8] });
    await db.execute({ sql: pSql, args: ['SPRT-004','005004','Yoga Mat','Non-slip yoga mat',5,34.99,12.00,8.5,12,4] });
    // Toys & Games (category_id=6)
    await db.execute({ sql: pSql, args: ['TOYS-001','006001','Building Blocks 50pc','Colorful blocks',6,19.99,7.50,8.5,20,5] });
    await db.execute({ sql: pSql, args: ['TOYS-002','006002','Family Card Game','Fun card game',6,14.99,5.50,8.5,15,5] });
    await db.execute({ sql: pSql, args: ['TOYS-003','006003','Jigsaw Puzzle 500pc','500 piece puzzle',6,17.99,6.50,8.5,12,5] });

    // Customers
    const cSql = 'INSERT INTO customers (customer_number,first_name,last_name,email,phone,address,city,state,zip,loyalty_points,total_spent) VALUES (?,?,?,?,?,?,?,?,?,?,?)';
    await db.execute({ sql: cSql, args: ['CUST-0001','John','Smith','john.smith@email.com','555-0101','123 Main St','Springfield','IL','62701',250,125.00] });
    await db.execute({ sql: cSql, args: ['CUST-0002','Sarah','Johnson','sarah.j@email.com','555-0102','456 Oak Ave','Springfield','IL','62702',180,90.00] });
    await db.execute({ sql: cSql, args: ['CUST-0003','Michael','Brown','mbrown@email.com','555-0103','789 Pine Rd','Chicago','IL','60601',420,210.00] });
    await db.execute({ sql: cSql, args: ['CUST-0004','Emily','Davis','emily.d@email.com','555-0104','321 Elm St','Naperville','IL','60540',75,37.50] });
    await db.execute({ sql: cSql, args: ['CUST-0005','Robert','Wilson','rwilson@email.com','555-0105','654 Maple Dr','Joliet','IL','60431',310,155.00] });

    // Employees — admin seeded with default password so first login works immediately
    const eSql = 'INSERT INTO employees (employee_number,first_name,last_name,username,pin,password,must_change_password,role) VALUES (?,?,?,?,?,?,?,?)';
    await db.execute({ sql: eSql, args: ['EMP-0001','Admin','User','admin','1234','123456',1,'admin'] });
    await db.execute({ sql: eSql, args: ['EMP-0002','Jane','Doe','jdoe','5678',null,0,'cashier'] });
    await db.execute({ sql: eSql, args: ['EMP-0003','Bob','Smith','bsmith','9012',null,0,'cashier'] });

    // Settings
    const sSql = 'INSERT INTO settings (key, value, description) VALUES (?, ?, ?)';
    await db.execute({ sql: sSql, args: ['store_name','My Retail Store','Store name on receipts'] });
    await db.execute({ sql: sSql, args: ['store_address','100 Commerce Way, Springfield, IL 62701','Store address'] });
    await db.execute({ sql: sSql, args: ['store_phone','(217) 555-0100','Store phone'] });
    await db.execute({ sql: sSql, args: ['store_email','store@myretail.com','Store email'] });
    await db.execute({ sql: sSql, args: ['tax_rate','8.5','Default tax rate %'] });
    await db.execute({ sql: sSql, args: ['currency','USD','Currency code'] });
    await db.execute({ sql: sSql, args: ['receipt_footer','Thank you for shopping with us!','Receipt footer'] });
    await db.execute({ sql: sSql, args: ['loyalty_rate','0.5','Loyalty points per dollar'] });

    // Seed some past transactions
    const today = new Date();
    const txData = [
      { offset: 0, cid: 1, total: 94.98, method: 'card' },
      { offset: 0, cid: 2, total: 39.99, method: 'cash' },
      { offset: 0, cid: null, total: 25.47, method: 'cash' },
      { offset: 1, cid: 3, total: 149.97, method: 'card' },
      { offset: 1, cid: null, total: 17.48, method: 'cash' },
      { offset: 1, cid: 4, total: 59.99, method: 'card' },
      { offset: 2, cid: 5, total: 84.97, method: 'cash' },
      { offset: 2, cid: 1, total: 44.98, method: 'card' },
      { offset: 3, cid: 2, total: 29.99, method: 'cash' },
      { offset: 3, cid: null, total: 12.97, method: 'cash' },
      { offset: 4, cid: 3, total: 189.98, method: 'card' },
      { offset: 4, cid: null, total: 34.97, method: 'card' },
      { offset: 5, cid: 4, total: 54.98, method: 'cash' },
      { offset: 6, cid: 5, total: 79.99, method: 'card' },
    ];

    const txSql = 'INSERT INTO transactions (transaction_number, customer_id, employee_id, subtotal, tax_amount, discount_amount, total, payment_method, amount_tendered, change_amount, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)';
    const txiSql = 'INSERT INTO transaction_items (transaction_id, product_id, product_name, sku, quantity, unit_price, discount_amount, tax_amount, total) VALUES (?,?,?,?,?,?,?,?,?)';

    for (let i = 0; i < txData.length; i++) {
      const tx = txData[i];
      const d = new Date(today);
      d.setDate(d.getDate() - tx.offset);
      d.setHours(9 + Math.floor(Math.random() * 8), Math.floor(Math.random() * 60));
      const txNum = `TXN-${String(1000 + i).padStart(6,'0')}`;
      const tax = parseFloat((tx.total * 0.085).toFixed(2));
      const subtotal = parseFloat((tx.total - tax).toFixed(2));
      const tendered = tx.method === 'cash' ? Math.ceil(tx.total / 5) * 5 : tx.total;
      const txResult = await db.execute({ sql: txSql, args: [txNum, tx.cid, 1, subtotal, tax, 0, tx.total, tx.method, tendered, parseFloat((tendered - tx.total).toFixed(2)), 'completed', d.toISOString()] });
      const txId = Number(txResult.lastInsertRowid);
      const pid = (i % 28) + 1;
      const { rows: [prod] } = await db.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [pid] });
      if (prod) {
        const qty = 1 + (i % 2);
        const lineTotal = parseFloat((prod.price * qty).toFixed(2));
        const lineTax = parseFloat((lineTotal * prod.tax_rate / 100).toFixed(2));
        await db.execute({ sql: txiSql, args: [txId, prod.id, prod.name, prod.sku, qty, prod.price, 0, lineTax, lineTotal] });
      }
    }
  }

  // Seed commission plans and demo records
  const { rows: [commPlanCount] } = await db.execute({ sql: 'SELECT COUNT(*) as c FROM commission_plans', args: [] });
  if (Number(commPlanCount.c) === 0) {
    try {
      const cpSql = 'INSERT INTO commission_plans (name,type,rate,tiers,apply_to,min_sale_amount,notes) VALUES (?,?,?,?,?,?,?)';
      const p1r = await db.execute({ sql: cpSql, args: ['Standard 5% Commission','percentage',5,null,'all',0,'5% on all sales — standard plan for sales staff'] });
      const p2r = await db.execute({ sql: cpSql, args: ['Tiered Performance Plan','tiered',0,JSON.stringify([{min:0,max:5000,rate:3},{min:5000,max:15000,rate:5},{min:15000,max:null,rate:7}]),'all',0,'3% up to $5k, 5% $5k-$15k, 7% above $15k per month'] });
      const p3r = await db.execute({ sql: cpSql, args: ['CRM Deals Only — 8%','percentage',8,null,'crm',500,'8% on won CRM opportunities over $500'] });
      const p4r = await db.execute({ sql: cpSql, args: ['Flat $2 Per Transaction','flat',2,null,'pos',0,'$2 per POS transaction, no minimum'] });
      const p1Id = Number(p1r.lastInsertRowid);
      const p2Id = Number(p2r.lastInsertRowid);
      const p4Id = Number(p4r.lastInsertRowid);

      const { rows: [adminRow] } = await db.execute({ sql: 'SELECT id FROM employees WHERE username=?', args: ['admin'] });
      const { rows: [jdoeRow] } = await db.execute({ sql: 'SELECT id FROM employees WHERE username=?', args: ['jdoe'] });
      const { rows: [bsmithRow] } = await db.execute({ sql: 'SELECT id FROM employees WHERE username=?', args: ['bsmith'] });
      const adminId = adminRow?.id;
      const jdoeId = jdoeRow?.id;
      const bsmithId = bsmithRow?.id;

      const iaSql = 'INSERT INTO employee_commission_plans (employee_id,plan_id,effective_from) VALUES (?,?,?)';
      if (adminId)  await db.execute({ sql: iaSql, args: [adminId,  p1Id, '2026-01-01'] });
      if (jdoeId)   await db.execute({ sql: iaSql, args: [jdoeId,   p2Id, '2026-01-01'] });
      if (bsmithId) await db.execute({ sql: iaSql, args: [bsmithId, p4Id, '2026-01-01'] });

      const period = new Date().toISOString().slice(0,7);
      const irSql = 'INSERT INTO commission_records (employee_id,plan_id,source_type,source_id,source_ref,sale_amount,commission_rate,commission_amount,status,period) VALUES (?,?,?,?,?,?,?,?,?,?)';
      if (adminId) {
        await db.execute({ sql: irSql, args: [adminId, p1Id, 'transaction', 1, 'TXN-001000', 94.98, 5, 4.75, 'approved', period] });
        await db.execute({ sql: irSql, args: [adminId, p1Id, 'transaction', 4, 'TXN-001003', 149.97, 5, 7.50, 'pending', period] });
        await db.execute({ sql: irSql, args: [adminId, p1Id, 'opportunity', 1, 'OPP-00001', 4500, 5, 225.00, 'pending', period] });
      }
      if (jdoeId) {
        await db.execute({ sql: irSql, args: [jdoeId, p2Id, 'transaction', 2, 'TXN-001001', 39.99, 3, 1.20, 'paid', period] });
        await db.execute({ sql: irSql, args: [jdoeId, p2Id, 'transaction', 3, 'TXN-001002', 25.47, 3, 0.76, 'paid', period] });
        await db.execute({ sql: irSql, args: [jdoeId, p2Id, 'quotation', 1, 'QT-000001', 2200, 3, 66.00, 'approved', period] });
      }
      if (bsmithId) {
        await db.execute({ sql: irSql, args: [bsmithId, p4Id, 'transaction', 7, 'TXN-001006', 84.97, 0, 2.00, 'pending', period] });
        await db.execute({ sql: irSql, args: [bsmithId, p4Id, 'transaction', 8, 'TXN-001007', 44.98, 0, 2.00, 'paid', period] });
      }
    } catch(e) {}
  }

  // Seed CRM demo data
  const { rows: [crmCount] } = await db.execute({ sql: 'SELECT COUNT(*) as c FROM crm_leads', args: [] });
  if (Number(crmCount.c) === 0) {
    try {
      const { rows: [empRow] } = await db.execute({ sql: 'SELECT id FROM employees WHERE username = ?', args: ['admin'] });
      const { rows: [emp2Row] } = await db.execute({ sql: 'SELECT id FROM employees WHERE username = ?', args: ['jdoe'] });
      const empId = empRow?.id || 1;
      const emp2Id = emp2Row?.id || 2;

      const lSql = 'INSERT INTO crm_leads (lead_number,company,first_name,last_name,email,phone,source,status,estimated_value,assigned_to,notes) VALUES (?,?,?,?,?,?,?,?,?,?,?)';
      const r1 = await db.execute({ sql: lSql, args: ['LEAD-00001','TechCorp Inc','Alice','Taylor','alice@techcorp.com','555-1001','referral','qualified',4500,empId,'Interested in bulk electronics order. Meeting scheduled.'] });
      const r2 = await db.execute({ sql: lSql, args: ['LEAD-00002','StyleHouse','Carlos','Martinez','carlos@stylehouse.com','555-1002','trade_show','proposal',2200,emp2Id,'Attended spring trade show. Sent initial quote.'] });
      const r3 = await db.execute({ sql: lSql, args: ['LEAD-00003','GreenLeaf Co','Nina','Patel','nina@greenleaf.com','555-1003','website','contacted',1500,empId,'Website inquiry for home goods. Follow up pending.'] });
      const r4 = await db.execute({ sql: lSql, args: ['LEAD-00004','SportZone','Derek','Hughes','derek@sportzone.com','555-1004','cold_call','new',3000,emp2Id,'Cold call lead. Has a chain of 3 sporting goods stores.'] });
      const r5 = await db.execute({ sql: lSql, args: ['LEAD-00005','FoodFirst','Maria','Chen','maria@foodfirst.com','555-1005','referral','negotiation',8000,empId,'Referred by John Smith. Negotiating pricing on F&B items.'] });
      const r1Id = Number(r1.lastInsertRowid);
      const r2Id = Number(r2.lastInsertRowid);
      const r3Id = Number(r3.lastInsertRowid);
      const r4Id = Number(r4.lastInsertRowid);
      const r5Id = Number(r5.lastInsertRowid);

      const oSql = 'INSERT INTO crm_opportunities (opp_number,title,lead_id,employee_id,stage,probability,value,expected_close,notes) VALUES (?,?,?,?,?,?,?,?,?)';
      const o1 = await db.execute({ sql: oSql, args: ['OPP-00001','TechCorp Electronics Bulk Order',r1Id,empId,'proposal',65,4500,new Date(Date.now()+14*86400000).toISOString().split('T')[0],'Proposal for 50 units smart watches and accessories'] });
      const o2 = await db.execute({ sql: oSql, args: ['OPP-00002','StyleHouse Apparel Contract',r2Id,emp2Id,'negotiation',80,2200,new Date(Date.now()+7*86400000).toISOString().split('T')[0],'Quarterly clothing supply agreement'] });
      const o3 = await db.execute({ sql: oSql, args: ['OPP-00003','FoodFirst F&B Supply Deal',r5Id,empId,'negotiation',75,8000,new Date(Date.now()+5*86400000).toISOString().split('T')[0],'Monthly supply of coffee, snacks, and beverages'] });
      const o1Id = Number(o1.lastInsertRowid);
      const o2Id = Number(o2.lastInsertRowid);
      const o3Id = Number(o3.lastInsertRowid);

      const aSql = 'INSERT INTO crm_activities (lead_id,opportunity_id,employee_id,type,subject,description,due_date,completed) VALUES (?,?,?,?,?,?,?,?)';
      const tomorrow = new Date(Date.now()+86400000).toISOString();
      const inTwoDays = new Date(Date.now()+2*86400000).toISOString();
      const inFiveDays = new Date(Date.now()+5*86400000).toISOString();
      const yesterday = new Date(Date.now()-86400000).toISOString();
      await db.execute({ sql: aSql, args: [r1Id, o1Id, empId,'call','Follow-up call with Alice Taylor','Discuss proposal details and answer questions',tomorrow,0] });
      await db.execute({ sql: aSql, args: [r2Id, o2Id, emp2Id,'meeting','Negotiation meeting - StyleHouse','Review final pricing terms',inTwoDays,0] });
      await db.execute({ sql: aSql, args: [r3Id, null, empId,'email','Send product catalog to GreenLeaf','Email home goods catalog with pricing',tomorrow,0] });
      await db.execute({ sql: aSql, args: [r4Id, null, emp2Id,'call','Initial discovery call - SportZone','Understand their needs and volume requirements',inFiveDays,0] });
      await db.execute({ sql: aSql, args: [r5Id, o3Id, empId,'meeting','Price negotiation - FoodFirst','Final price review meeting',new Date(Date.now()+3*86400000).toISOString(),0] });
      await db.execute({ sql: aSql, args: [r1Id, null, empId,'call','Initial contact - TechCorp','Introduced our product range',yesterday,1] });
    } catch(e) {}
  }

  // Bills raised from a foreign-currency PO before bills carried a currency:
  // take the PO's currency and rate so they can be paid in that currency.
  try {
    await db.execute(`UPDATE ap_bills SET currency = (SELECT po.currency FROM purchase_orders po WHERE po.id = ap_bills.po_id),
        exchange_rate = (SELECT po.exchange_rate FROM purchase_orders po WHERE po.id = ap_bills.po_id),
        amount_fx = ROUND(amount / (SELECT po.exchange_rate FROM purchase_orders po WHERE po.id = ap_bills.po_id), 2)
      WHERE currency IS NULL AND po_id IS NOT NULL AND EXISTS (SELECT 1 FROM purchase_orders po WHERE po.id = ap_bills.po_id
        AND po.currency IS NOT NULL AND po.currency != '' AND po.exchange_rate > 0)`);
  } catch (e) { console.error('[db] bill currency backfill:', e.message); }

  // Petty cash categories, mapped to RetailPOS Books' expense accounts (all
  // editable under Cash Drawers → Petty Cash Accounts).
  try {
    const { rows: [pcc] } = await db.execute('SELECT COUNT(*) AS n FROM petty_cash_categories');
    if (!Number(pcc.n)) {
      const defaults = [
        ['Office Supplies', '6300'], ['Fuel – Motor Vehicle', '6105'], ['Fuel – Equipment/Machinery', '6104'],
        ['Repairs – Building', '6101'], ['Repairs – Equipment/Machinery', '6102'], ['Motor Vehicle Expense', '6103'],
        ['Utilities', '6200'], ['Miscellaneous', '6900'],
      ];
      await db.batch(defaults.map(([name, code], i) => ({ sql: 'INSERT OR IGNORE INTO petty_cash_categories (name, account_code, sort_order) VALUES (?,?,?)', args: [name, code, i] })), 'write');
    }
  } catch (e) { console.error('[db] petty cash category seed:', e.message); }

  // Seed default USD denominations
  const { rows: [denomCount] } = await db.execute({ sql: 'SELECT COUNT(*) as c FROM currency_denominations', args: [] });
  if (Number(denomCount.c) === 0) {
    const dSql = 'INSERT INTO currency_denominations (currency, value, label, sort_order) VALUES (?,?,?,?)';
    const usd = [
      ['USD', 100, '$100', 1], ['USD', 50, '$50', 2], ['USD', 20, '$20', 3],
      ['USD', 10, '$10', 4],   ['USD', 5,  '$5',  5], ['USD', 2,  '$2',  6],
      ['USD', 1,  '$1',  7],   ['USD', 0.50, '50¢', 8], ['USD', 0.25, '25¢', 9],
      ['USD', 0.10, '10¢', 10], ['USD', 0.05, '5¢', 11], ['USD', 0.01, '1¢', 12],
    ];
    for (const [cur, val, lbl, ord] of usd) {
      await db.execute({ sql: dSql, args: [cur, val, lbl, ord] });
    }
  }

  // Fresh-install ordering fix, runs unconditionally on every boot (no-op once
  // already linked): the "Seed security groups" block above links admin/jdoe/
  // bsmith to their groups by username, but it's gated on "security_groups
  // table is empty" while the employees themselves are seeded later in the
  // same function, gated on an unrelated "categories table is empty" check —
  // so on a truly fresh database the linkage UPDATE runs before those
  // employees exist and silently no-ops, leaving security_group_id NULL
  // forever. This was harmless before backend permission enforcement existed
  // but now locks a fresh admin
  // out of every permission-gated action after their very first login. Placed
  // at the very end of _init() so every seed block above has already run.
  try {
    const { rows: [adminGroup] } = await db.execute({ sql: "SELECT id FROM security_groups WHERE name = 'Administrator'", args: [] });
    const { rows: [cashierGroup] } = await db.execute({ sql: "SELECT id FROM security_groups WHERE name = 'Cashier'", args: [] });
    const { rows: [managerGroup] } = await db.execute({ sql: "SELECT id FROM security_groups WHERE name = 'Manager'", args: [] });
    if (adminGroup) {
      await db.execute({ sql: "UPDATE employees SET security_group_id = ? WHERE username = 'admin' AND security_group_id IS NULL", args: [adminGroup.id] });
    }
    if (cashierGroup) {
      await db.execute({ sql: "UPDATE employees SET security_group_id = ? WHERE username = 'jdoe' AND security_group_id IS NULL", args: [cashierGroup.id] });
    }
    if (managerGroup) {
      await db.execute({ sql: "UPDATE employees SET security_group_id = ? WHERE username = 'bsmith' AND security_group_id IS NULL", args: [managerGroup.id] });
    }
  } catch(e) {}

  // Indexes on the FK/filter columns routes actually query by — the schema
  // above had none (SQLite only auto-indexes PRIMARY KEY/UNIQUE columns),
  // so every WHERE/JOIN on these was a full table scan, getting linearly
  // worse as each table grows. CREATE INDEX IF NOT EXISTS is idempotent on
  // its own; wrapped in a try/catch purely for consistency/defensiveness
  // across local SQLite vs Turso. Placed at the very end of _init(), after
  // the purchase_order_items/purchase_request_items rebuild blocks above —
  // those DROP and recreate those two tables, which would silently wipe out
  // any index created on them earlier in this function.
  // The Sales Department's budget is its own, not part of a branch's (owner,
  // 2026-12-31): kept under branch_id 0, so the tables are rebuilt without the
  // branches foreign key. Shares given out of branch budgets move to it, each
  // branch keeps what was left, and the totals don't change. All or nothing.
  try {
    const { rows: [old] } = await db.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sales_budgets'");
    if (/REFERENCES branches/.test(old?.sql || '')) {
      const why = "'split', 'Sales Department budget separated from the stores'";
      await db.batch([
        `CREATE TABLE sales_budgets_new (id INTEGER PRIMARY KEY AUTOINCREMENT, month TEXT NOT NULL, branch_id INTEGER NOT NULL, category TEXT NOT NULL, employee_id INTEGER NOT NULL DEFAULT 0,
          amount REAL NOT NULL, updated_by INTEGER REFERENCES employees(id), updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE (month, branch_id, category, employee_id))`,
        `CREATE TABLE sales_budget_changes_new (id INTEGER PRIMARY KEY AUTOINCREMENT, month TEXT NOT NULL, branch_id INTEGER NOT NULL, category TEXT NOT NULL, employee_id INTEGER NOT NULL DEFAULT 0,
          old_amount REAL, new_amount REAL, source TEXT NOT NULL DEFAULT 'entry', reason TEXT, changed_by INTEGER REFERENCES employees(id), changed_at DATETIME DEFAULT CURRENT_TIMESTAMP)`,
        `INSERT INTO sales_budgets_new (month, branch_id, category, employee_id, amount, updated_by, updated_at)
          SELECT w.month, w.branch_id, w.category, 0, ROUND(w.amount - COALESCE((SELECT SUM(s.amount) FROM sales_budgets s WHERE s.month = w.month AND s.branch_id = w.branch_id AND s.category = w.category AND s.employee_id != 0), 0), 2), w.updated_by, w.updated_at
          FROM sales_budgets w WHERE w.employee_id = 0`,
        `INSERT INTO sales_budgets_new (month, branch_id, category, employee_id, amount) SELECT month, 0, category, 0, ROUND(SUM(amount), 2) FROM sales_budgets WHERE employee_id != 0 GROUP BY month, category`,
        `INSERT INTO sales_budgets_new (month, branch_id, category, employee_id, amount) SELECT month, 0, category, employee_id, ROUND(SUM(amount), 2) FROM sales_budgets WHERE employee_id > 0 GROUP BY month, category, employee_id`,
        'INSERT INTO sales_budget_changes_new SELECT id, month, branch_id, category, employee_id, old_amount, new_amount, source, reason, changed_by, changed_at FROM sales_budget_changes',
        `INSERT INTO sales_budget_changes_new (month, branch_id, category, employee_id, old_amount, new_amount, source, reason)
          SELECT o.month, o.branch_id, o.category, o.employee_id, o.amount, n.amount, ${why} FROM sales_budgets o LEFT JOIN sales_budgets_new n ON n.month = o.month AND n.branch_id = o.branch_id AND n.category = o.category AND n.employee_id = o.employee_id
          WHERE n.amount IS NOT o.amount`,
        `INSERT INTO sales_budget_changes_new (month, branch_id, category, employee_id, old_amount, new_amount, source, reason) SELECT month, 0, category, employee_id, NULL, amount, ${why} FROM sales_budgets_new WHERE branch_id = 0`,
        'DROP TABLE sales_budgets', 'DROP TABLE sales_budget_changes',
        'ALTER TABLE sales_budgets_new RENAME TO sales_budgets', 'ALTER TABLE sales_budget_changes_new RENAME TO sales_budget_changes',
        'CREATE INDEX IF NOT EXISTS idx_sales_budget_changes_month ON sales_budget_changes(month)',
      ], 'write');
    }
  } catch (e) { console.error('[db] separating the Sales Department budget failed:', e.message); }

  // Money collected before lodgments existed isn't listed as not lodged: they
  // start the day this first runs (changed on the Lodgments screen).
  try { await db.execute("INSERT OR IGNORE INTO settings (key, value) VALUES ('lodgment_start_date', date('now', '-300 minutes'))"); } catch (e) {}

  const indexes = [
    'CREATE INDEX IF NOT EXISTS idx_lodgment_lines_lodgment ON lodgment_lines(lodgment_id)',
    'CREATE INDEX IF NOT EXISTS idx_lodgment_lines_source ON lodgment_lines(source_type, source_id)',
    'CREATE INDEX IF NOT EXISTS idx_transactions_drawer_session ON transactions(drawer_session_id)',
    'CREATE INDEX IF NOT EXISTS idx_account_payments_drawer_session ON account_payments(drawer_session_id)',
    'CREATE INDEX IF NOT EXISTS idx_transactions_customer_id ON transactions(customer_id)',
    'CREATE INDEX IF NOT EXISTS idx_drawer_payouts_session ON drawer_payouts(session_id)',
    'CREATE INDEX IF NOT EXISTS idx_drawer_payouts_gl ON drawer_payouts(gl_status)',
    'CREATE INDEX IF NOT EXISTS idx_salesperson_changes_tx ON salesperson_changes(transaction_id)',
    'CREATE INDEX IF NOT EXISTS idx_transactions_branch_id ON transactions(branch_id)',
    'CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(status)',
    'CREATE INDEX IF NOT EXISTS idx_transactions_created_at ON transactions(created_at)',
    'CREATE INDEX IF NOT EXISTS idx_transaction_items_transaction_id ON transaction_items(transaction_id)',
    'CREATE INDEX IF NOT EXISTS idx_transaction_items_product_id ON transaction_items(product_id)',
    'CREATE INDEX IF NOT EXISTS idx_transaction_payments_transaction_id ON transaction_payments(transaction_id)',
    'CREATE INDEX IF NOT EXISTS idx_quotation_items_quote_id ON quotation_items(quote_id)',
    'CREATE INDEX IF NOT EXISTS idx_stock_lots_item_branch ON stock_lots(product_id, branch_id, qty_on_hand)',
    'CREATE INDEX IF NOT EXISTS idx_stock_lot_moves_lot ON stock_lot_moves(lot_id)',
    'CREATE INDEX IF NOT EXISTS idx_sale_lot_alloc_item ON sale_lot_allocations(transaction_item_id)',
    'CREATE INDEX IF NOT EXISTS idx_transfer_lot_alloc ON transfer_lot_allocations(transfer_id)',
    'CREATE INDEX IF NOT EXISTS idx_lot_reservations_transfer ON lot_reservations(transfer_id)',
    'CREATE INDEX IF NOT EXISTS idx_quotation_item_sources_quotation_item_id ON quotation_item_sources(quotation_item_id)',
    'CREATE INDEX IF NOT EXISTS idx_rental_agreements_customer_id ON rental_agreements(customer_id)',
    'CREATE INDEX IF NOT EXISTS idx_rental_agreements_status ON rental_agreements(status)',
    // Special Project rentals (lib/spRentals.js): per-project counts on the list.
    'CREATE INDEX IF NOT EXISTS idx_rental_agreements_quotation_id ON rental_agreements(quotation_id)',
    'CREATE INDEX IF NOT EXISTS idx_rental_agreement_items_agreement_id ON rental_agreement_items(agreement_id)',
    'CREATE INDEX IF NOT EXISTS idx_rental_agreement_items_product_id ON rental_agreement_items(product_id)',
    'CREATE INDEX IF NOT EXISTS idx_layaway_plans_customer_id ON layaway_plans(customer_id)',
    'CREATE INDEX IF NOT EXISTS idx_layaway_plans_status ON layaway_plans(status)',
    'CREATE INDEX IF NOT EXISTS idx_layaway_plan_items_plan_id ON layaway_plan_items(plan_id)',
    'CREATE INDEX IF NOT EXISTS idx_layaway_payments_plan_id ON layaway_payments(plan_id)',
    'CREATE INDEX IF NOT EXISTS idx_products_category_id ON products(category_id)',
    'CREATE INDEX IF NOT EXISTS idx_purchase_order_items_po_id ON purchase_order_items(po_id)',
    'CREATE INDEX IF NOT EXISTS idx_purchase_order_items_product_id ON purchase_order_items(product_id)',
    'CREATE INDEX IF NOT EXISTS idx_purchase_request_items_pr_id ON purchase_request_items(pr_id)',
    'CREATE INDEX IF NOT EXISTS idx_account_payments_customer_id ON account_payments(customer_id)',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_account_payments_external_id ON account_payments(external_id) WHERE external_id IS NOT NULL',
    'CREATE INDEX IF NOT EXISTS idx_commission_records_employee_id ON commission_records(employee_id)',
    'CREATE INDEX IF NOT EXISTS idx_commission_records_source ON commission_records(source_type, source_id)',
    'CREATE INDEX IF NOT EXISTS idx_payment_allocations_transaction_id ON payment_allocations(transaction_id)',
    'CREATE INDEX IF NOT EXISTS idx_returns_original_transaction_id ON returns(original_transaction_id)',
    'CREATE INDEX IF NOT EXISTS idx_return_items_return_id ON return_items(return_id)',
    'CREATE INDEX IF NOT EXISTS idx_employee_branches_employee_id ON employee_branches(employee_id)',
    'CREATE INDEX IF NOT EXISTS idx_employee_branches_branch_id ON employee_branches(branch_id)',
    'CREATE INDEX IF NOT EXISTS idx_product_variations_product_id ON product_variations(product_id)',
    'CREATE INDEX IF NOT EXISTS idx_stock_movements_product_id ON stock_movements(product_id)',
    'CREATE INDEX IF NOT EXISTS idx_crm_activities_lead_id ON crm_activities(lead_id)',
    'CREATE INDEX IF NOT EXISTS idx_crm_opportunities_lead_id ON crm_opportunities(lead_id)',
    'CREATE INDEX IF NOT EXISTS idx_product_import_batch_items_batch_id ON product_import_batch_items(batch_id)',
    'CREATE INDEX IF NOT EXISTS idx_product_import_batch_items_product_id ON product_import_batch_items(product_id)',
    'CREATE INDEX IF NOT EXISTS idx_customer_import_batch_items_batch_id ON customer_import_batch_items(batch_id)',
    'CREATE INDEX IF NOT EXISTS idx_customer_import_batch_items_customer_id ON customer_import_batch_items(customer_id)',
    'CREATE INDEX IF NOT EXISTS idx_supplier_import_batch_items_batch_id ON supplier_import_batch_items(batch_id)',
    'CREATE INDEX IF NOT EXISTS idx_ap_bills_supplier_id ON ap_bills(supplier_id)',
    'CREATE INDEX IF NOT EXISTS idx_ap_bills_po_id ON ap_bills(po_id)',
    'CREATE INDEX IF NOT EXISTS idx_po_receipts_po_id ON po_receipts(po_id)',
    'CREATE INDEX IF NOT EXISTS idx_po_invoices_po_id ON po_invoices(po_id)',
    'CREATE INDEX IF NOT EXISTS idx_po_receipt_items_receipt_id ON po_receipt_items(receipt_id)',
    'CREATE INDEX IF NOT EXISTS idx_direct_receipts_supplier_id ON direct_receipts(supplier_id)',
    'CREATE INDEX IF NOT EXISTS idx_po_receipt_price_changes_po_id ON po_receipt_price_changes(po_id)',
    'CREATE INDEX IF NOT EXISTS idx_direct_receipt_items_receipt_id ON direct_receipt_items(receipt_id)',
    'CREATE INDEX IF NOT EXISTS idx_direct_receipt_items_product_id ON direct_receipt_items(product_id)',
    'CREATE INDEX IF NOT EXISTS idx_ap_payments_supplier_id ON ap_payments(supplier_id)',
    'CREATE INDEX IF NOT EXISTS idx_ap_payment_allocations_bill_id ON ap_payment_allocations(bill_id)',
    'CREATE INDEX IF NOT EXISTS idx_ap_payment_allocations_payment_id ON ap_payment_allocations(payment_id)',
    'CREATE INDEX IF NOT EXISTS idx_ap_payments_po_id ON ap_payments(po_id)',
    'CREATE INDEX IF NOT EXISTS idx_branch_transfer_receipts_transfer_id ON branch_transfer_receipts(transfer_id)',
    'CREATE INDEX IF NOT EXISTS idx_branch_transfer_receipt_items_receipt_id ON branch_transfer_receipt_items(receipt_id)',
    'CREATE INDEX IF NOT EXISTS idx_payment_requests_supplier_id ON payment_requests(supplier_id)',
    'CREATE INDEX IF NOT EXISTS idx_payment_requests_status ON payment_requests(status)',
    'CREATE INDEX IF NOT EXISTS idx_payment_request_lines_request_id ON payment_request_lines(request_id)',
    'CREATE INDEX IF NOT EXISTS idx_payment_request_lines_bill_id ON payment_request_lines(bill_id)',
    'CREATE INDEX IF NOT EXISTS idx_payment_request_attachments_request_id ON payment_request_attachments(request_id)',
    'CREATE INDEX IF NOT EXISTS idx_session_activity_session_id ON session_activity(session_id)',
    'CREATE INDEX IF NOT EXISTS idx_session_activity_employee_id ON session_activity(employee_id)',
    'CREATE INDEX IF NOT EXISTS idx_session_activity_created_at ON session_activity(created_at)',
    'CREATE INDEX IF NOT EXISTS idx_cycle_count_items_session_id ON cycle_count_items(session_id)',
    'CREATE INDEX IF NOT EXISTS idx_cycle_count_uploads_session_id ON cycle_count_uploads(session_id)',
    'CREATE INDEX IF NOT EXISTS idx_cycle_count_upload_lines_upload_id ON cycle_count_upload_lines(upload_id)',
    'CREATE INDEX IF NOT EXISTS idx_cycle_count_upload_lines_item_id ON cycle_count_upload_lines(item_id)',
    'CREATE INDEX IF NOT EXISTS idx_shop_use_requests_status ON shop_use_requests(approval_status, fulfillment_status)',
    'CREATE INDEX IF NOT EXISTS idx_shop_use_request_lines_request_id ON shop_use_request_lines(request_id)',
    'CREATE INDEX IF NOT EXISTS idx_shop_use_approvals_request_id ON shop_use_approvals(request_id)',
    'CREATE INDEX IF NOT EXISTS idx_shop_use_issues_request_id ON shop_use_issues(request_id)',
    'CREATE INDEX IF NOT EXISTS idx_shop_use_issue_lines_issue_id ON shop_use_issue_lines(issue_id)',
    'CREATE INDEX IF NOT EXISTS idx_shop_use_returns_issue_id ON shop_use_returns(issue_id)',
    'CREATE INDEX IF NOT EXISTS idx_shop_use_return_lines_return_id ON shop_use_return_lines(return_id)',
    'CREATE INDEX IF NOT EXISTS idx_shop_use_postings_status ON shop_use_postings(status)',
    'CREATE INDEX IF NOT EXISTS idx_shop_use_postings_request_id ON shop_use_postings(request_id)',
    'CREATE INDEX IF NOT EXISTS idx_shop_use_tool_events_tool_id ON shop_use_tool_events(tool_id)',
    'CREATE INDEX IF NOT EXISTS idx_shop_use_audit_request_id ON shop_use_audit(request_id)',
    'CREATE INDEX IF NOT EXISTS idx_stock_movements_reference ON stock_movements(reference)',
    'CREATE INDEX IF NOT EXISTS idx_purchase_requests_shop_use ON purchase_requests(shop_use_request_id)',
    'CREATE INDEX IF NOT EXISTS idx_customers_home_branch ON customers(home_branch_id)',
    'CREATE INDEX IF NOT EXISTS idx_returns_drawer_session ON returns(drawer_session_id)',
    'CREATE INDEX IF NOT EXISTS idx_transactions_collection ON transactions(collection_status)',
    'CREATE INDEX IF NOT EXISTS idx_branch_transfers_transaction ON branch_transfers(transaction_id)',
    'CREATE INDEX IF NOT EXISTS idx_gift_me_tenders_tx ON gift_me_tenders(transaction_id)',
    'CREATE INDEX IF NOT EXISTS idx_gift_me_tenders_claim ON gift_me_tenders(claim_id)',
  ];
  for (const sql of indexes) {
    try { await db.execute({ sql, args: [] }); } catch(e) {}
  }
}

module.exports = { db, ensureReady };
