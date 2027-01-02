---
paths:
  - "routes/security-groups.js"
  - "lib/permissions.js"
  - "public/js/security.js"
---

# Permission keys

### Permission keys
The `security_groups.permissions` JSON blob uses these keys (all boolean). Module-level keys grant full access; sub-keys gate specific actions within a module — `App.can()` checks both directions.

**Module keys:** `dashboard`, `pos`, `drawers`, `inventory`, `customers`, `transactions`, `reports`, `employees`, `suppliers`, `services`, `purchase_requests`, `purchasing`, `transfers`, `quotations`, `accounts`, `payables`, `payables_approve` (standalone sibling, like `special_projects_approve`), `shop_use`, `shop_use_approve` (standalone sibling), `crm`, `commissions`, `warehouse`, `shipping`, `cycle-counts`, `branches`, `security`, `user-sessions`, `assessment`, `promotions`, `settings`

**Sub-permission keys** (stored and checked via `App.can()` exactly as shown):
- `pos` → `pos_discounts`, `pos_discount_override`, `pos_refunds`, `pos_hold`, `pos_customer_lookup`, `pos_item_lookup`, `pos_tax_exempt`, `pos_reprint_ticket`, `pos_pay_on_account`, `pos_change_quantity`, `pos_cancel_ticket`, `pos_payment`, `pos_q_item`, `pos_request_transfer`
- `drawers` → `drawers_manage` (Manage Drawers tab: drawer setup/access only), `drawers_open`, `drawers_close` (close/reconcile your own sessions), `drawers_reconcile_all` (see/close/reconcile every session, void petty cash), `void_transactions` — the Cash Drawers screen and `routes/drawers.js` read these three from the stored blob, never inherited from `drawers` (every cashier's POS drawer key): `drawerScope()` in lib/permissions.js / `App._drawerScope()`; without `all`, `GET /drawers/sessions` returns only your own and `/sessions/:id`, `/close`, `/reconcile` and the drawer-report email refuse other people's
- `inventory` → `inventory_view` (Retail Inventory Management read only, on no group by default), `inventory_add`, `inventory_edit`, `inventory_delete`, `inventory_adjust`, `inventory_print_labels`, `inventory_merge`, `inventory_export`, `inventory_missing_data`, `inventory_template`, `inventory_import`, `inventory_import_history`, `inventory_scan_images`, `inventory_categories`, `inventory_brands`, `inventory_units`
- `customers` → `customers_add`, `customers_edit`, `customers_delete`, `customers_credit` (Cash↔Credit, credit limit/terms — `resolveCreditFields` in routes/customers.js on create/edit/import, and `PATCH /accounts/customer/:id`), `customers_import`, `customers_import_history`, `customers_export`, `customers_export_balances`, `customers_missing_rental_info`, `customers_print_history`, `customers_rental_preapprove`, `customers_merge`
- `transactions` → `transactions_export`, `transactions_refund`, `transactions_credit_note`, `transactions_returns`
- `reports` → `report_*`, one per report (`requireReport()` / `App._canReport()`; list in the tree, rules in reports.md), plus `reports_export`, `reports_financial` (shown, not enforced)
- `employees` → `employees_add`, `employees_edit`, `employees_delete`, `employees_salaries`, `employees_staff_accounts`
- `suppliers` → `suppliers_add`, `suppliers_edit`, `suppliers_delete`
- `purchase_requests` → `pr_create`, `pr_approve`, `pr_convert`, `pr_delete`
- `purchasing` → `purchasing_create`, `purchasing_approve`, `purchasing_receive`, `purchasing_delete`, `purchasing_request_payment`
- `transfers` → `transfers_create`, `transfers_approve`, `transfers_pickup`, `transfers_dropoff`, `transfers_receive`, `transfers_quick`
- `quotations` → `quotations_create`, `quotations_approve`, `quotations_convert`, `quotations_delete` (`DELETE /quotations/:id`, backfilled from `quotations_approve`; refused once converted or with a live PR/PO line/transfer/non-pending rental agreement from it; snapshot in `deleted_documents`)
- `accounts` → `accounts_create`, `accounts_payments`, `accounts_writeoff`, `accounts_gift_me`
- `lodgments` → `lodgments_prepare`, `lodgments_receipts`, `lodgments_void`; `lodgments_verify` is a standalone sibling (all on full-access groups only until ticked; `report_lodgments` started on groups with Reports and Accounts)
- `payables` → `payables_bills`, `payables_requests`, `payables_payments`, `payables_void`
- `crm` → `crm_leads`, `crm_opportunities`
- `shop_use` → `shop_use_request`, `shop_use_issue`, `shop_use_finance`, `shop_use_routing`, `shop_use_reports`
- `commissions` → `commissions_plans`, `commissions_approve`, `commissions_pay`
- `warehouse` → `warehouse_bins`, `warehouse_assign`
- `shipping` → `shipping_create`, `shipping_carriers`
- `cycle-counts` → `cyclecounts_create`, `cyclecounts_approve`
- `branches` → `branches_add`, `branches_edit`, `branches_delete`
- `security` → `security_manage`, `security_assign`
- `user-sessions` → `sessions_logout` (Admin > Active Sessions; force-logout is the sub-key)
- `promotions` → `promotions_create`, `promotions_codes`
- `settings` → `settings_company`, `settings_tax`, `settings_payment`, `settings_integrations`, `settings_backups` (Database Backups — view/run/schedule/download; inherited from full `settings`)

`sales_budgets` (enter, import and change sales budgets; viewing them needs `report_sales_budgets`; backfilled from `sales_manager` plus Administrator), `multi_branch_access`, `pos_view_margin` (per-line margin on the POS cart), `customers_credit_block` (the credit-account Block box), `customers_assign_salesperson` (a customer's Salesperson + Assign Salespeople), `customers_discount_category` (assign or remove a customer category with `discount_percent` > 0 — `discountCategoryError` in routes/customers.js on create/edit; the import drops such a category and reports `discount_category_dropped`; backfilled to Administrator only, owner's rule "only select people"), `pos_receive_payment` (POS Receive Payment — cashiers only), `pos_petty_cash` (POS Petty Cash payouts), `customers_legacy_credit` / `customers_legacy_credit_void` (old credit notes on cash customers), `quotations_validity_override` (the PIN that allows a quote valid for anything but 30 days — see quotations.md; backfilled from `returns_override`) and `returns_override` (the manager PIN every return needs — checked server-side in `POST /transactions/:id/return`, stored as `returns.override_by`) are stored directly in the permissions blob and checked standalone; they have no sub-permissions and do not appear in `_permissionTree` — each is its own checkbox in the Security Group editor. `pos_view_margin` is deliberately not a `pos` sub-key, since subs are inherited from a full `pos` grant and cashiers shouldn't see cost by default; `customers_credit_block`, `customers_discount_category`, `pos_receive_payment`, `pos_petty_cash` and `returns_override` are kept out of `customers`/`pos`/`transactions` for the same reason.

**Passwords**: your own, or anyone's with `employees_edit` (owner's rule, 2026-12-22) — `canSetPassword` in routes/employees.js, on `PUT /employees/:id/change-password`. `POST /employees` needs `employees_add` and `PUT /employees/:id` `employees_edit`, for every field (PIN, security group, active…); without edit the row's button is View and the form is read-only, except the Staff Purchases box, which keeps `employees_staff_accounts`.

**No security group = the Home page only** (owner's rule, 2026-12-22): `homeOnlyWithoutGroup` (lib/permissions.js, mounted in server.js right after `sessionAuth`) answers 403 `code: 'no_security_group'` to everything but `HOME_ONLY_ROUTES` (settings, own profile, login/logout, section report) and changing their own password; protected uploads refuse them too. The page mirrors it with `App._hasSecurityGroup()`, `App.can()` is false with no permissions, and the driver/guard screens need a group as well as the flag. A new call made by Home or at sign-in must be added to `HOME_ONLY_ROUTES`.

Three built-in groups seed on first run: **Administrator** (all true), **Manager** (all except `settings`, `branches`, `security`), **Cashier** (pos, customers, transactions, quotations, dashboard only).
- A supplier / freight forwarder login (`employees.portal_supplier_id`) has no permissions at all, whatever its group: `portalGate` in lib/permissions.js lets it reach only `/api/forwarder/*` (see purchasing.md). A new `/api` route is closed to it by default; keep it that way.
