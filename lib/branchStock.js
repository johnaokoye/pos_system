// An item's stock at one branch, for checks that decide whether stock can
// leave it (transfers, layaways). No branch_inventory row there = none there,
// which is what every branch screen shows. Only an item with no branch rows at
// all (a single-branch setup) reads its overall products.stock_qty — reading
// that for a branch merely missing a row let stock it never had leave it, and
// a record for it be made up out of the company-wide figure.
async function branchStockQty(executor, product, branchId) {
  const { rows: [bi] } = await executor.execute({ sql: 'SELECT stock_qty FROM branch_inventory WHERE product_id = ? AND branch_id = ?', args: [product.id, branchId] });
  if (bi) return Number(bi.stock_qty) || 0;
  const { rows: [anyRow] } = await executor.execute({ sql: 'SELECT 1 FROM branch_inventory WHERE product_id = ? LIMIT 1', args: [product.id] });
  return anyRow ? 0 : Number(product.stock_qty) || 0;
}

// Nothing is sold straight from a warehouse branch (branches.is_warehouse —
// the owner's rule): a store sells warehouse stock with Get from here
// (lib/saleTransfers.js), which raises a transfer to the selling store. Returns
// the refusal message for a till sale / hold / layaway at a warehouse, else null.
// A rental yard (branches.is_rental_yard) is refused the same way: it holds,
// issues, receives and services rental equipment, and its rentals are booked
// and paid at the salesperson's own location (rentalSalesBranch below).
async function warehouseSaleError(executor, branchId) {
  if (!branchId) return null;
  const { rows: [b] } = await executor.execute({ sql: 'SELECT name, is_warehouse, is_rental_yard FROM branches WHERE id = ?', args: [branchId] });
  if (b && Number(b.is_warehouse)) return `${b.name} is a warehouse — items can't be sold there directly. Sell from a store and use "Get from here" to have them sent over.`;
  if (b && Number(b.is_rental_yard)) return `${b.name} is the rental yard — nothing is sold or paid for there. Rentals of its equipment are booked and paid at the salesperson's own location.`;
  return null;
}

// The location a rental's sales are credited to and paid at (owner's rule,
// 2026-12-04). Renting from a store: that store. Renting from a rental yard:
// the booker's own location (`homeBranchId` — the signed-in person's default
// branch, or a quote's branch), which must be a selling location: yard staff
// don't book rentals, they issue, receive and service them. Throws with the
// reason when it can't be one.
async function rentalSalesBranch(executor, stockBranchId, homeBranchId) {
  if (!stockBranchId) return null;
  const { rows: [stock] } = await executor.execute({ sql: 'SELECT name, is_rental_yard FROM branches WHERE id = ?', args: [stockBranchId] });
  if (!stock || !Number(stock.is_rental_yard)) return Number(stockBranchId);
  const { rows: [home] } = homeBranchId
    ? await executor.execute({ sql: 'SELECT id, name, is_warehouse, is_rental_yard, active FROM branches WHERE id = ?', args: [homeBranchId] })
    : { rows: [] };
  if (!home) throw new Error(`Rentals from ${stock.name} are booked by a salesperson at one of the stores, and credited to their default location — set a default branch first.`);
  if (Number(home.is_rental_yard) || Number(home.is_warehouse) || !Number(home.active ?? 1)) {
    throw new Error(`Rentals from ${stock.name} are booked by a salesperson at one of the stores — ${home.name} can't take the sale. ${stock.name} staff issue, receive and service the equipment.`);
  }
  return Number(home.id);
}

// New Rental (owner's request, 2026-12-22): equipment can come from any
// location, and the sale belongs to the location the rental was made at — the
// booker's default branch, as at the till (homeBranchError below). Someone
// with no default branch books at the store they chose (`requestedId`). API
// keys (online orders) have no booker: the equipment's own store.
async function rentalBookingBranch(executor, req, stockBranchId, requestedId) {
  if (req.apiKey || !req.employee) return rentalSalesBranch(executor, stockBranchId, null);
  const find = async id => (id ? (await executor.execute({ sql: 'SELECT id, name, is_warehouse, is_rental_yard, active FROM branches WHERE id = ?', args: [id] })).rows[0] : null);
  const open = b => (b && Number(b.active ?? 1) ? b : null);
  const at = open(await find(req.employee.default_branch_id)) || open(await find(requestedId)) || open(await find(stockBranchId));
  if (!at) throw new Error('Rentals are booked by a salesperson at one of the stores — set a default branch first.');
  if (Number(at.is_rental_yard) || Number(at.is_warehouse)) {
    throw new Error(`Rentals are booked by a salesperson at one of the stores — ${at.name} can't take the sale. Its staff issue, receive and service the equipment.`);
  }
  return Number(at.id);
}

// A rental is issued from where its equipment is (owner's rule, 2026-12-22):
// by someone at that location, or with multi_branch_access. No default branch
// = not held to one. Returns the refusal message, else null.
async function rentalIssueBranchError(executor, employee, branchId) {
  const home = employee && employee.default_branch_id;
  if (!home || !branchId || Number(home) === Number(branchId)) return null;
  if (employee.permissions && employee.permissions.multi_branch_access) return null;
  const { rows: [b] } = await executor.execute({ sql: 'SELECT name FROM branches WHERE id = ?', args: [branchId] });
  return `This equipment is at ${b ? b.name : 'another location'} — it has to be issued by staff there.`;
}

// Sales, holds, layaways and quotes are made at the signed-in person's
// default branch — even with multi_branch_access (the owner's rule: a
// salesperson's work always starts from their own branch; to work somewhere
// else, their default branch is changed). API-key callers (online orders)
// and people with no default branch set aren't held to it.
async function homeBranchError(executor, req, branchId) {
  if (req.apiKey) return null;
  const home = req.employee && req.employee.default_branch_id;
  if (!home) return null;
  if (branchId && Number(branchId) === Number(home)) return null;
  const { rows: [b] } = await executor.execute({ sql: 'SELECT name FROM branches WHERE id = ?', args: [home] });
  return `Sales and quotes are made at your default branch${b ? ` (${b.name})` : ''}. To work at another branch, ask a manager to change your default branch.`;
}

module.exports = { branchStockQty, warehouseSaleError, homeBranchError, rentalSalesBranch, rentalBookingBranch, rentalIssueBranchError };
