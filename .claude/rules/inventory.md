---
paths:
  - "routes/products.js"
  - "routes/product-imports.js"
  - "routes/units.js"
  - "routes/categories.js"
  - "routes/brands.js"
  - "routes/warehouse.js"
  - "lib/product*.js"
  - "lib/units.js"
  - "lib/binSync.js"
  - "public/js/inventory.js"
  - "public/js/variations.js"
  - "public/js/import-labels.js"
  - "public/js/units.js"
  - "public/js/warehouse.js"
  - "public/js/cycle-counts.js"
  - "public/js/shipping.js"
---

# Inventory and Warehouse

- **Product images** — `POST /api/products/:id/image`, 5 MB limit, images only. When Cloudinary is configured, images are uploaded there via `lib/cloudinary.js`; otherwise stored locally in `uploads/products/` as `product-<id>-<timestamp>.<ext>` and served at `/uploads/products/<filename>`. Path persisted in `products.image_path`.

### Services & non-inventory items
`products` rows where `product_type IN ('service', 'non-inventory')` are surfaced via `renderServices()` in the frontend. There is no separate route or table — they use the same `/api/products` endpoint, filtered by type. These items have no stock tracking (`track_stock = 0`).

### Units of measure
`units_of_measure` is the managed list (`/api/units`, `inventory_units`; `allow_decimal` for measured units like yards/kg). A product's stock unit is `products.base_unit_id` (NULL = Each); `product_units (product_id, unit_id, factor, price, barcode)` are its alternate units — `factor` stock units each, own price (NULL = order-only) and barcode. `GET /products` and `/products/:id` attach `units` (branch-tiered prices on the branch list) plus `base_unit_name/abbr/decimal`; the product form sends `base_unit_id` + `units` (replaced only when `units` is in the body). Lines (`transaction_items`, `quotation_items`, `layaway_plan_items`: `uom_id`, `sell_unit` name, snapshotted `units_per`; `purchase_order_items`: `uom_id`, `purchase_unit`, `units_per`) have `quantity` and `unit_price`/`unit_cost` in their unit — every stock move is `quantity × units_per` (`stockUnits()`), quantities can be decimal for an `allow_decimal` unit, and reports multiply by `COALESCE(ti.units_per, 1)` for units sold and COGS. Shared helpers in `lib/units.js` (`resolveUnit`, `resolvePurchaseUnit`, `lineName`, `parseQty`, `stockUnits`; requests send `uom_id`, legacy `sell_unit: 'case'` still resolves); variation, service and rental lines are always the stock unit. The old `products.case_qty/case_price/case_barcode` columns are folded into a "Case" product unit once at startup and then cleared. Frontend: `App._unitChoices()` / `_pickUnit()` (the unit prompt on POS, quotes, PRs and POs). Purchase request lines carry a unit too (`purchase_request_items.uom_id`/`purchase_unit`/`units_per`, resolved with `resolvePurchaseUnit`, copied to the PO line on convert). A typed-in line (no product) can name any unit on the managed list (`looseUnit` in lib/units.js, `units_per` 1, by id or an older line's name; frontend `App._setPRLooseUnits`, "+ New unit…" → `POST /units`). PR/PO views and the PO, GRN and Authorization to Pump documents (print, email, PDF) show a Unit column from `orderLineUnit()` (lib/units.js; frontend twin `App._orderLineUnit`), which also strips the "(Case of 24)" suffix from the item name. From a PR/PO line's Unit dropdown, "+ Add unit…" (`App._addOrderUnit`) adds an order-only alternate unit to the item via `POST /products/:id/units` (`inventory_edit`, `inventory_units`, `pr_create` or `purchasing_create`); `POST /units` (new unit on the list) also accepts `pr_create`/`purchasing_create`, while editing/deleting units stays `settings`/`inventory_units`.

### Retail Inventory access
Retail products need `inventory_add` / `inventory_edit` / `inventory_delete` to create, change or delete (`requiredProductPermission`); bulk tax, bulk branch, promote and the stock-mismatch CSV need `inventory_edit`; variations and photos take add or edit. Cost on the Retail Inventory screen and its CSVs shows only with add, edit or import (`canSeeInventoryCost` / `App._canSeeInventoryCost`). `hidesProductCost` also takes cost off `GET /products`, `/:id` and `/:id/variations` for someone who can open the screen without those and has no other screen reading cost (`OTHER_PRODUCT_COST_KEYS`); everyone else's product API is unchanged, because the POS margin, PO/PR and Special Project boxes would otherwise fill in 0. The filter bar's Supplier box (`#inv-supplier-filter`) filters by `products.supplier_id` (`supplier_id=none` = no supplier) on `GET /products` and `/products/export`; the export also honours the Brand box.

Product labels (`App.showLabelPrint`, public/js/import-labels.js) print the price with tax (owner's rule, 2026-12-16): `_lpPriceWithTax` = `price` + its `tax_rate`, rounded as the POS rounds a line.

### SKUs per kind (retail / rental)
`products.sku` is unique per kind, not overall: `UNIQUE INDEX idx_products_sku_kind (sku, is_rental)` (older DBs rebuilt once at startup by `relaxProductSkuUnique` in `lib/productKinds.js` via `db.migrate()` — foreign keys must be off to drop `products`). Barcodes stay globally unique. Any new lookup by SKU must say which kind it wants (`AND is_rental = 0/1`, or `ORDER BY is_rental` to prefer retail): the retail/services imports match `is_rental = 0`, the rental import `is_rental = 1`, `itemCodeConflict` checks SKUs within the item's kind, the POS scan prefers the retail item. `splitRetailFromRentalImports` (same file) took apart, once, rental items the retail import had overwritten (found from `product_import_batch_items.previous_values` with `is_rental = 1`), logged in `product_kind_splits`.

### Product variations
`product_variation_types` defines attribute axes per product (e.g. Size, Color); `product_variations` holds individual SKU-level variants with their own price/cost/stock. `transaction_items.variation_id` links a sold item to its specific variant.

- `products` images stored in `uploads/products/`, served at `/uploads/products/<filename>`
- Non-inventory received (owner's request, 2026-12-10): Retail Inventory → Non-Inventory Items tab's lower table Received on Purchase Orders = `GET /products/non-inventory-received` (`inventory` or `purchasing`; `q` = every word somewhere on the line, `department`/`branch_id` (or `none`), `supplier_id`, `requester_id`, `kind` item|service, `start`/`end` store days received → `quantity_in_range`; lines with no logged receipt use the PO's `received_at`, `received_date_approx`; box choices from `/non-inventory-received/filters`; `App._loadNonInvReceived`, kept in `App._nirFilters`) — PO lines with `product_id` NULL (typed-in, internal-use, service) and `quantity_received` > 0, with the department/requester of the PR converted into the PO, last receipt date; `unit_cost` only for inventory-cost viewers or purchasing (`App._nonInvReceivedTable`)
- Warehouse: `warehouse_zones` (Zone / Bay) → `storage_bins` (`shelf`, `bin_code` unique overall) → `product_bin_assignments`; `cycle_count_sessions` / `cycle_count_items` for inventory counts. The product form's Bin Locations tab types Zone / Bay + Shelf + Bin Number → `POST /warehouse/bins/locate` (`warehouse` or `inventory_edit`; reuses a bin of that number at that location, creates the bay/bin otherwise, refuses one at another location or in another bay/shelf) then `POST /warehouse/assignments` (also `inventory_edit`; qty may be 0; one per product+bin). `GET /warehouse/bins` takes `shelf` and returns `items`; `/assignments` takes `zone_id`/`shelf`/`location_id`
- Moving items between bins (owner's request, 2026-12-28): Warehouse → Bins filters by location → zone → shelf → bin (each box narrowed by the ones before, `App._whBinFilterOptions`); its Items / Move view (or Move Items on a bin's row) lists the items in those bins with tick boxes, Select all (the rows shown), and a quantity to move → `POST /warehouse/assignments/move` (`warehouse`; `{ bin_id, items: [{ id, quantity? }] }`, no quantity = all of it; all or nothing). Adds to the item's line in the target bin if there is one; Primary follows a whole move, not a part. Same location only (stock levels don't change; between locations is a branch transfer); inactive bins refused; over capacity only warns. Each moved item is written to `bin_moves` in the same transaction (names/codes copied, no foreign keys, so it outlives a deleted bin or item; `lib/productMerge.js` repoints it) and shown under Bins → Move History = `GET /warehouse/bin-moves` (`warehouse`; `location_id`/`zone_id`/`shelf`/`bin_id` match either end, `employee_id`, `q`, `start`/`end` store days; latest 500). Quantity edits, assigning and removing are not moves and aren't logged

**Shipping note:** The `shipping` permission and `renderShipping()` section are backed by `shipments` / `shipment_items` in `database.js` and a set of `/shipments*` routes inside `routes/warehouse.js` (mounted at `/api/warehouse`, not a standalone `/api/shipping`). Draft shipments can be created directly or from an online order (`POST /warehouse/shipments/from-order/:txId`); `PATCH /:id/ship` deducts inventory, `/deliver` marks it complete, `/cancel` restores stock if it had already shipped.
