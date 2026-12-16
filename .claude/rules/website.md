---
paths:
  - "routes/woocommerce.js"
  - "routes/api-keys.js"
  - "lib/websiteBranch.js"
  - "lib/rentalOnlineAvailability.js"
  - "lib/apiKeyAuth.js"
---

# Website and WooCommerce

Website retail sells from one branch, the Online Retail Store (owner's rule, 2026-11-24): Settings → Website `website_retail_branch_id` (`GET`/`PUT /settings/website`, which also returns `retail_branch` {id,name,city,address,phone}); `onlineRetailBranchId()` in lib/websiteBranch.js = it, else `woo_sync_branch_id`, else none — used by the online stock of `GET /products?online=1` and `/products/:id?online=1`, and by `POST /transactions` for API-key orders with no branch. Rentals aren't tied to it: the site shows every branch.

### WooCommerce integration
`routes/woocommerce.js` syncs products and orders between the POS and a WooCommerce store. Credentials (`woo_url`, `woo_consumer_key`, `woo_consumer_secret`) are stored in the `settings` table. HTTP stores use OAuth 1.0a signing (implemented locally); HTTPS stores use Basic Auth. `server.js` polls every 60 seconds and fires a full sync when `woo_sync_interval` minutes have elapsed since `woo_last_auto_sync`. The route also exports `runSyncAll`, imported by `server.js` for that auto-sync.
