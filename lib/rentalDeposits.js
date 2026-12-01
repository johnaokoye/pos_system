// Rental deposits are held money, not sales (owner's rule, 2026-12-01).
//
// A rental's checkout ticket carries the refundable deposit and its
// settlement ticket nets it back out ('Refundable Deposit' / 'Deposit
// Applied' / 'Deposit Refunded' lines, sku DEPOSIT); transactions.rental_deposit
// holds that signed amount (+ at checkout, − at settlement). So a ticket's
// sale is total − rental_deposit: the checkout counts only the rental fees,
// and the settlement counts the charges taken from the deposit (extra time,
// damage, pickup changes) as that day's sales.
//
// The till still counts the deposit cash taken at checkout (it's in the
// drawer). A settlement that leaves a refund due (payment_method 'refund') is
// left off the drawer: the refund is paid out later, from the safe by
// default or from a till chosen when it's recorded (PATCH
// /rentals/agreements/:id/deposit-return), which then comes off that till's
// expected cash (lib/drawerReport.js).

const saleTotalSql = (alias = 't') => `(${alias}.total - COALESCE(${alias}.rental_deposit, 0))`;
const SALE_TOTAL_SQL = saleTotalSql('t');

module.exports = { saleTotalSql, SALE_TOTAL_SQL };
