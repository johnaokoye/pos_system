// Server-side mirror of App._permissionTree / App.can() in public/js/security.js
// (search for "_permissionTree:" there). These two must be kept in sync by
// hand — the frontend is a single HTML file, so no code-sharing is possible.
// If you add a permission key to one, add it to the other.
const PERMISSION_TREE = [
  { key: 'dashboard', subs: [] },
  { key: 'pos', subs: [
    { key: 'pos_discounts' }, { key: 'pos_discount_override' }, { key: 'pos_refunds' }, { key: 'pos_hold' },
    { key: 'pos_customer_lookup' }, { key: 'pos_item_lookup' }, { key: 'pos_tax_exempt' }, { key: 'pos_reprint_ticket' },
    { key: 'pos_pay_on_account' }, { key: 'pos_change_quantity' }, { key: 'pos_cancel_ticket' }, { key: 'pos_payment' }, { key: 'pos_q_item' }, { key: 'pos_request_transfer' },
  ] },
  { key: 'drawers', subs: [{ key: 'drawers_manage' }, { key: 'drawers_open' }, { key: 'drawers_close' }, { key: 'drawers_reconcile_all' }, { key: 'void_transactions' }] },
  { key: 'inventory', subs: [
    { key: 'inventory_view' }, { key: 'inventory_add' }, { key: 'inventory_edit' }, { key: 'inventory_delete' }, { key: 'inventory_adjust' },
    { key: 'inventory_print_labels' }, { key: 'inventory_merge' }, { key: 'inventory_export' },
    { key: 'inventory_missing_data' }, { key: 'inventory_template' }, { key: 'inventory_import' },
    { key: 'inventory_import_history' }, { key: 'inventory_scan_images' }, { key: 'inventory_categories' }, { key: 'inventory_brands' },
    { key: 'inventory_units' },
  ] },
  { key: 'customers', subs: [
    { key: 'customers_add' }, { key: 'customers_edit' }, { key: 'customers_delete' }, { key: 'customers_credit' },
    { key: 'customers_import' }, { key: 'customers_import_history' }, { key: 'customers_export' },
    { key: 'customers_export_balances' }, { key: 'customers_missing_rental_info' }, { key: 'customers_print_history' },
    { key: 'customers_rental_preapprove' }, { key: 'customers_merge' }, { key: 'customers_rental_review' },
  ] },
  { key: 'transactions', subs: [{ key: 'transactions_export' }, { key: 'transactions_refund' }, { key: 'transactions_credit_note' }, { key: 'transactions_returns' }] },
  // One key per report (report_*), so `reports` itself opens nothing on its
  // own: gate a report with requireReport(). Salesperson Performance has none:
  // it follows sales_manager and the Salesperson flag.
  { key: 'reports', subs: [{ key: 'reports_export' }, { key: 'reports_financial' },
    { key: 'report_analytics' },
    { key: 'report_lead_sources' },
    { key: 'report_customer_segments' },
    { key: 'report_loyalty' },
    { key: 'report_discount_cards' },
    { key: 'report_customer_retention' },
    { key: 'report_sales_by_promotion' },
    { key: 'report_customers_per_day' },
    { key: 'report_sales_budgets' },
    { key: 'report_sales_by_department' },
    { key: 'report_hourly_sales' },
    { key: 'report_discounts' },
    { key: 'report_staff_purchases' },
    { key: 'report_receivables' },
    { key: 'report_online_sales' },
    { key: 'report_leaderboard' },
    { key: 'report_quote_funnel' },
    { key: 'report_sp_margin' },
    { key: 'report_crm_pipeline' },
    { key: 'report_rental_utilization' },
    { key: 'report_salesperson_targets' },
    { key: 'report_cash_variance' },
    { key: 'report_credit_risk' },
    { key: 'report_tax_collected' },
    { key: 'report_writeoffs' },
    { key: 'report_rental_deposits' },
    { key: 'report_gift_me' },
    { key: 'report_gross_margin' },
    { key: 'report_lodgments' },
    { key: 'report_supplier_item_sales' },
    { key: 'report_po_by_department' },
    { key: 'report_items_sold' },
    { key: 'report_items_returned' },
    { key: 'report_item_history' },
    { key: 'report_zero_stock' },
    { key: 'report_sp_rentals' },
  ] },
  { key: 'employees', subs: [{ key: 'employees_add' }, { key: 'employees_edit' }, { key: 'employees_delete' }, { key: 'employees_salaries' }, { key: 'employees_staff_accounts' }] },
  { key: 'suppliers', subs: [{ key: 'suppliers_add' }, { key: 'suppliers_edit' }, { key: 'suppliers_delete' }] },
  { key: 'services', subs: [] },
  { key: 'rentals', subs: [
    { key: 'rentals_manage_items' }, { key: 'rentals_checkout' }, { key: 'rentals_returns' }, { key: 'rentals_issue' },
    { key: 'rentals_pause' }, { key: 'rentals_confirm_pickup' }, { key: 'rentals_deposit_refund' }, { key: 'rentals_credit_note' },
    { key: 'rentals_security_signoff' }, { key: 'rentals_confirm_delivery' }, { key: 'rentals_view_agreements' }, { key: 'rentals_cancel_authorize' }, { key: 'rentals_issue_authorize' },
  ] },
  { key: 'work_orders', subs: [{ key: 'wo_intake' }, { key: 'wo_assess' }, { key: 'wo_assign_parts' }, { key: 'wo_technician' }, { key: 'wo_signoff' }, { key: 'wo_incentives' }, { key: 'wo_movements' }] },
  { key: 'layaway', subs: [{ key: 'layaway_create' }, { key: 'layaway_payments' }, { key: 'layaway_cancel' }] },
  { key: 'purchase_requests', subs: [{ key: 'pr_create' }, { key: 'pr_approve' }, { key: 'pr_convert' }, { key: 'pr_delete' }] },
  { key: 'purchasing', subs: [{ key: 'purchasing_create' }, { key: 'purchasing_approve' }, { key: 'purchasing_receive' }, { key: 'purchasing_delete' }, { key: 'purchasing_request_payment' }, { key: 'purchasing_receive_direct' }] },
  { key: 'consignment', subs: [{ key: 'consignment_agreements' }, { key: 'consignment_order_approve' }, { key: 'consignment_receive' }, { key: 'consignment_grn_approve' }, { key: 'consignment_go_live' }, { key: 'consignment_opening_record' }] },
  { key: 'transfers', subs: [{ key: 'transfers_create' }, { key: 'transfers_approve' }, { key: 'transfers_pickup' }, { key: 'transfers_dropoff' }, { key: 'transfers_receive' }, { key: 'transfers_quick' }] },
  { key: 'quotations', subs: [{ key: 'quotations_create' }, { key: 'quotations_approve' }, { key: 'quotations_convert' }, { key: 'quotations_delete' }] },
  { key: 'sales_manager', subs: [] },
  { key: 'sales_budgets', subs: [] },
  // Two independent top-level permissions, not parent/sub — creating a
  // Special Project and approving one are meant to be separable
  // (segregation of duties: whoever sets the markup shouldn't necessarily
  // be the one who can sign off on it). As a sub-key, checking the
  // special_projects module would auto-imply approval rights via the
  // bidirectional can() fallback; as siblings, each requires its own
  // explicit grant.
  { key: 'special_projects', subs: [] },
  { key: 'special_projects_approve', subs: [] },
  { key: 'accounts', subs: [{ key: 'accounts_create' }, { key: 'accounts_payments' }, { key: 'accounts_writeoff' }, { key: 'accounts_gift_me' }] },
  { key: 'payables', subs: [{ key: 'payables_bills' }, { key: 'payables_requests' }, { key: 'payables_payments' }, { key: 'payables_void' }, { key: 'payables_contra' }] },
  // Approving vendor payment requests — a sibling, not a payables sub, for
  // the same segregation-of-duties reason as special_projects_approve.
  { key: 'payables_approve', subs: [] },
  // Lodgments: record money outside the POS, prepare / lodge, void. Verifying
  // against the bank statement is a standalone sibling (never on your own).
  { key: 'lodgments', subs: [{ key: 'lodgments_prepare' }, { key: 'lodgments_receipts' }, { key: 'lodgments_void' }] },
  { key: 'lodgments_verify', subs: [] },
  { key: 'consignment_finance', subs: [] },
  // Shop Use (stock taken for company use): raise requests, issue/receive
  // returns, Finance (account mapping, postings, reconciliation), approval
  // routing, and management dashboards/reports. Approving is a standalone
  // sibling for the same segregation-of-duties reason as payables_approve.
  { key: 'shop_use', subs: [{ key: 'shop_use_request' }, { key: 'shop_use_issue' }, { key: 'shop_use_finance' }, { key: 'shop_use_routing' }, { key: 'shop_use_reports' }] },
  { key: 'shop_use_approve', subs: [] },
  { key: 'crm', subs: [{ key: 'crm_leads' }, { key: 'crm_opportunities' }] },
  { key: 'commissions', subs: [{ key: 'commissions_plans' }, { key: 'commissions_approve' }, { key: 'commissions_pay' }, { key: 'commissions_delete' }] },
  { key: 'warehouse', subs: [{ key: 'warehouse_bins' }, { key: 'warehouse_assign' }] },
  { key: 'shipping', subs: [{ key: 'shipping_create' }, { key: 'shipping_carriers' }] },
  { key: 'cycle-counts', subs: [{ key: 'cyclecounts_create' }, { key: 'cyclecounts_approve' }] },
  { key: 'branches', subs: [{ key: 'branches_add' }, { key: 'branches_edit' }, { key: 'branches_delete' }] },
  { key: 'security', subs: [{ key: 'security_manage' }, { key: 'security_assign' }] },
  { key: 'user-sessions', subs: [{ key: 'sessions_logout' }] },
  { key: 'assessment', subs: [] },
  { key: 'promotions', subs: [{ key: 'promotions_create' }, { key: 'promotions_codes' }] },
  { key: 'discount-cards', subs: [] },
  { key: 'cash-back-cards', subs: [] },
  { key: 'settings', subs: [{ key: 'settings_company' }, { key: 'settings_tax' }, { key: 'settings_payment' }, { key: 'settings_integrations' }, { key: 'settings_backups' }] },
];

// Mirrors App.can()'s bidirectional module<->sub-key check exactly, except
// that "no permissions object" here also means "no authenticated employee".
// Both fail CLOSED. Never change this to return true;
// requireAuth()/requirePermission() below depend on it.
//
// Sub-key resolution: an EXPLICIT value on the sub-key (true or false)
// always wins over the parent module flag — a group with the module checked
// but a specific sub-permission unchecked must be denied that one feature.
// The parent is only consulted as a fallback when the sub-key was never
// configured at all (absent from the stored permissions blob), which keeps
// older security groups working the way they did before a given
// sub-permission existed (e.g. rentals_checkout defaulting on for groups
// saved before that key was introduced).
function can(permissions, key) {
  if (!permissions) return false;
  const mod = PERMISSION_TREE.find(m => m.key === key);
  if (mod) {
    return !!permissions[key] || mod.subs.some(s => !!permissions[s.key]);
  }
  const parent = PERMISSION_TREE.find(m => m.subs.some(s => s.key === key));
  if (parent) {
    if (Object.prototype.hasOwnProperty.call(permissions, key)) return !!permissions[key];
    return !!permissions[parent.key];
  }
  return !!permissions[key];
}

// Sub-permissions that must NOT bubble up to grant the parent `rentals`
// module via the bidirectional can() check above. Kept as a narrow,
// explicit carve-out (not a PERMISSION_TREE-wide behavior change) because
// these subs are the only ones meant for a Driver-only or Security-only
// group: rentals_confirm_pickup/rentals_confirm_delivery (drivers) and
// rentals_security_signoff (guards) must unlock nothing beyond
// GET /agreements/driver-queue or /guard-queue and their own sign-off,
// photo and issue actions — never the full agreement list/detail (financial
// fields), availability, deposits summary, or pause/resume. Mirrors
// App._canManageRentals() in public/js/core.js; keep both in sync.
const RENTALS_NON_ESCALATING_SUBS = new Set(['rentals_confirm_pickup', 'rentals_confirm_delivery', 'rentals_security_signoff']);

function canManageRentals(permissions) {
  if (!permissions) return false;
  if (permissions.rentals) return true;
  const mod = PERMISSION_TREE.find(m => m.key === 'rentals');
  return mod.subs.some(s => !RENTALS_NON_ESCALATING_SUBS.has(s.key) && !!permissions[s.key]);
}

// Same carve-out for Branch Transfers: Mark Picked Up / Mark Dropped Off are
// the driver's two actions and must not open the Transfers screens, the
// transfer list/detail or cancelling (GET /transfers/driver-queue is theirs).
// Mirrors App._canManageTransfers(); keep both in sync.
const TRANSFERS_NON_ESCALATING_SUBS = new Set(['transfers_pickup', 'transfers_dropoff']);

function canManageTransfers(permissions) {
  if (!permissions) return false;
  if (permissions.transfers) return true;
  const mod = PERMISSION_TREE.find(m => m.key === 'transfers');
  return mod.subs.some(s => !TRANSFERS_NON_ESCALATING_SUBS.has(s.key) && !!permissions[s.key]);
}

function requireTransfersManage(req, res, next) {
  if (req.apiKey) return next();
  if (!req.employee) return res.status(401).json({ error: 'Authentication required' });
  if (!canManageTransfers(req.employee.permissions)) return res.status(403).json({ error: 'Missing permission: transfers' });
  next();
}

function requireRentalsManage(req, res, next) {
  if (req.apiKey) return next();
  if (!req.employee) return res.status(401).json({ error: 'Authentication required' });
  if (!canManageRentals(req.employee.permissions)) {
    return res.status(403).json({ error: 'Missing permission: rentals' });
  }
  next();
}

// Rental Deposits & Credit Notes (screen + GET /rentals/deposits/summary) is
// for the people who take, settle or give back deposit money: full Rentals,
// Check Out, Returns & Cancellations, Record Deposit Refunds or Issue Credit
// Notes. Issue / Dispatch alone (and the driver / guard keys) don't open it
// (owner's rule, 2026-12-02).
const RENTAL_DEPOSIT_KEYS = ['rentals_checkout', 'rentals_returns', 'rentals_deposit_refund', 'rentals_credit_note'];
// Read through can(): the group editor ticks Rentals whenever any rentals box
// is, and stores the unticked ones as false, so a stored false wins over the
// parent; only an older group that never had the key inherits Rentals.
function canSeeRentalDeposits(permissions) {
  if (!permissions) return false;
  return RENTAL_DEPOSIT_KEYS.some(k => can(permissions, k));
}
function requireRentalDeposits(req, res, next) {
  if (req.apiKey) return next();
  if (!req.employee) return res.status(401).json({ error: 'Authentication required' });
  if (!canSeeRentalDeposits(req.employee.permissions)) return res.status(403).json({ error: 'Missing permission: rental deposits (check out, returns, deposit refunds or credit notes)' });
  next();
}

// A request authenticated via API key (req.apiKey, set by lib/apiKeyAuth.js)
// is already authorized by that middleware's own SCOPE_RULES — it never has
// an employee session, so it must bypass the employee-permission checks
// below entirely rather than being rejected for lacking one.
function requireAuth(req, res, next) {
  if (req.apiKey) return next();
  if (!req.employee) return res.status(401).json({ error: 'Authentication required' });
  next();
}

// Someone with no security group gets the Home page and nothing else (owner's
// rule, 2026-12-22). Most lookups are requireAuth only, so this is one gate in
// front of every /api route (server.js) rather than a check in each: only what
// Home, My Profile and signing in/out call is let through.
const hasSecurityGroup = emp => !!emp?.security_group_name && !emp.portal_supplier_id;
const HOME_ONLY_ROUTES = [
  ['GET', /^\/settings(\/public)?\/?$/], ['GET', /^\/employees\/me(\/signature)?\/?$/],
  ['POST', /^\/employees\/(login|logout)\/?$/], ['POST', /^\/sessions\/section\/?$/],
];
// A supplier / freight forwarder's login (employees.portal_supplier_id) is
// someone outside the company: their own POs and nothing else, not even
// GET /settings, whatever group the account may have.
const PORTAL_ROUTES = [
  ['GET', /^\/settings\/public\/?$/], ['GET', /^\/employees\/me\/?$/],
  ['POST', /^\/employees\/(login|logout)\/?$/], ['POST', /^\/sessions\/section\/?$/],
];
function portalGate(req, res, next) {
  if (/^\/forwarder\//.test(req.path) || PORTAL_ROUTES.some(([m, re]) => m === req.method && re.test(req.path))) return next();
  if (req.method === 'PUT' && req.path === `/employees/${req.employee.id}/change-password`) return next();
  res.status(403).json({ error: 'Your login only opens your own purchase orders.', code: 'portal_only' });
}
function homeOnlyWithoutGroup(req, res, next) {
  if (!req.apiKey && req.employee?.portal_supplier_id) return portalGate(req, res, next);
  if (req.apiKey || !req.employee || hasSecurityGroup(req.employee)) return next();
  if (HOME_ONLY_ROUTES.some(([m, re]) => m === req.method && re.test(req.path))) return next();
  // Their own password (a new employee is made to change it at first sign-in).
  if (req.method === 'PUT' && req.path === `/employees/${req.employee.id}/change-password`) return next();
  res.status(403).json({ error: 'Your account has no security group yet. Ask a manager to assign one.', code: 'no_security_group' });
}

function requirePermission(key) {
  return (req, res, next) => {
    if (req.apiKey) return next();
    if (!req.employee) return res.status(401).json({ error: 'Authentication required' });
    if (!can(req.employee.permissions, key)) {
      return res.status(403).json({ error: `Missing permission: ${key}` });
    }
    next();
  };
}

// Reports another screen also needs: its own permission opens them too.
// Mirrors App._reportAlso in public/js/security.js.
const REPORT_ALSO = {
  report_sales_budgets: ['sales_budgets'],
  report_salesperson_targets: ['sales_manager'],
  report_gift_me: ['accounts_gift_me'],
  report_lodgments: ['lodgments', 'lodgments_verify'],
  report_sp_rentals: ['special_projects', 'special_projects_approve', 'rentals_view_agreements'],
};
const canReport = (permissions, key) => [key, ...(REPORT_ALSO[key] || [])].some(k => can(permissions, k));

function requireReport(key) {
  return (req, res, next) => {
    if (req.apiKey) return next();
    if (!req.employee) return res.status(401).json({ error: 'Authentication required' });
    if (!canReport(req.employee.permissions, key)) return res.status(403).json({ error: `Missing permission: ${key}` });
    next();
  };
}

// The per-report keys for a group saved before they existed (2026-12-31),
// from what opened each report until then, so nobody gains or loses one.
// Empty once a group has any of them.
function reportKeysFor(perms) {
  const keys = PERMISSION_TREE.find(m => m.key === 'reports').subs.map(s => s.key).filter(k => k.startsWith('report_'));
  if (keys.some(k => k in perms)) return {};
  const reports = can(perms, 'reports'), out = Object.fromEntries(keys.map(k => [k, reports]));
  for (const k of ['report_items_sold', 'report_items_returned', 'report_item_history', 'report_zero_stock']) out[k] = reports || can(perms, 'inventory');
  out.report_receivables = reports || can(perms, 'accounts');
  out.report_writeoffs = reports && can(perms, 'accounts_writeoff');
  out.report_lodgments = reports && can(perms, 'accounts');
  out.report_sp_margin = can(perms, 'special_projects') || can(perms, 'special_projects_approve');
  return out;
}

// For endpoints reachable from more than one section of the app (e.g.
// categories are managed from both Settings and Inventory) — passes if the
// employee has ANY of the given keys, since the frontend's own gating is
// effectively an OR across those sections too.
function requireAnyPermission(...keys) {
  return (req, res, next) => {
    if (req.apiKey) return next();
    if (!req.employee) return res.status(401).json({ error: 'Authentication required' });
    if (!keys.some(key => can(req.employee.permissions, key))) {
      return res.status(403).json({ error: `Missing permission: one of ${keys.join(', ')}` });
    }
    next();
  };
}

// Retail Inventory screen: only people who can change products see cost.
// Mirrors App._canSeeInventoryCost().
function canSeeInventoryCost(permissions) {
  return ['inventory_add', 'inventory_edit', 'inventory_import'].some(key => can(permissions, key));
}

// Whether the product API leaves cost out for this request: someone who can
// open Retail Inventory without edit rights, and has no other screen that
// reads a product's cost (the POS margin, PO/PR and Special Project cost
// boxes, the service and rental item forms). Everyone else is unaffected.
const OTHER_PRODUCT_COST_KEYS = ['services', 'rentals_manage_items', 'pos_view_margin', 'purchasing', 'purchase_requests', 'special_projects', 'special_projects_approve'];
function hidesProductCost(req) {
  const perms = req.employee?.permissions;
  if (req.apiKey || !perms || !can(perms, 'inventory') || canSeeInventoryCost(perms)) return false;
  return !OTHER_PRODUCT_COST_KEYS.some(key => can(perms, key));
}

// Which drawer sessions an employee can see, close and reconcile on the
// Cash Drawers screen: 'all' (drawers_reconcile_all), 'own'
// (drawers_close — their own sessions only) or null. Read from the stored
// keys directly, never inherited from the parent `drawers`, which every
// cashier holds for POS drawer access. Mirrors App._drawerScope().
function drawerScope(req) {
  if (req.apiKey) return 'all';
  const p = req.employee?.permissions || {};
  if (p.drawers_reconcile_all) return 'all';
  if (p.drawers_close) return 'own';
  return null;
}

// The approvals that stamp the approver's saved signature (lib/signatures.js
// resolveApprovalSignature). Only someone holding one of these keeps a saved
// signature (My Profile / the employee form).
const APPROVAL_SIGNATURE_KEYS = ['purchasing_approve', 'pr_approve', 'payables_approve', 'special_projects_approve', 'commissions_approve', 'consignment_finance', 'rentals_issue_authorize'];
const canSignApprovals = permissions => APPROVAL_SIGNATURE_KEYS.some(k => can(permissions, k));

module.exports = { canReport, requireReport, reportKeysFor, hasSecurityGroup, homeOnlyWithoutGroup, APPROVAL_SIGNATURE_KEYS, canSignApprovals, PERMISSION_TREE, can, requireAuth, requirePermission, requireAnyPermission, canManageRentals, requireRentalsManage, canSeeRentalDeposits, requireRentalDeposits, canManageTransfers, requireTransfersManage, drawerScope, canSeeInventoryCost, hidesProductCost };
