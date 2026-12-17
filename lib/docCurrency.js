// Quotes, sales and rentals made out in another currency (USD). Every amount
// stays stored in the store's own currency; the document only carries the
// currency and the rate it was locked at (base units per 1 foreign unit), and
// is shown as base ÷ rate. Both columns are NULL on an ordinary document.
//
// So that the foreign figures add up (unit × qty = line, lines + tax = total),
// each amount is rounded to the foreign cent before it's stored. public/js
// doc-currency.js mirrors these rounders — keep the two the same, a sale's
// tenders have to match the server's total.
const { currencySettings } = require('./drawerReport');
const { refreshStoreTz, storeToday } = require('./storeTime');

const round2 = n => parseFloat((Number(n) || 0).toFixed(2));

// { currency, exchange_rate } of a document row, or null when it's in base.
function docFx(row) {
  const rate = row && Number(row.exchange_rate);
  return row && row.currency && rate > 0 ? { currency: row.currency, exchange_rate: rate } : null;
}

// Today's rate for a currency, from Settings. null for the base currency.
async function currentFx(db, code) {
  const want = String(code || '').trim().toUpperCase();
  if (!want) return null;
  const { base, rates } = await currencySettings(db);
  if (want === String(base).toUpperCase()) return null;
  const rate = rates[want];
  if (!rate) throw new Error(`There is no ${want} exchange rate — add it under Settings → Alternate Currencies`);
  return { currency: want, exchange_rate: rate.base_per_unit };
}

const quoteExpired = q => !!q.valid_until && String(q.valid_until).slice(0, 10) < storeToday();

// A quote's currency: its locked rate while it's valid, then today's.
async function quoteFx(db, quote) {
  const fx = docFx(quote);
  if (fx) await refreshStoreTz();
  return fx && quoteExpired(quote) ? currentFx(db, fx.currency) : fx;
}

// The currency for an edited quote: unchanged keeps the locked rate.
async function editedQuoteFx(db, quote, code) {
  if (code === undefined) return quoteFx(db, quote);
  const old = docFx(quote);
  if (old && old.currency === String(code || '').trim().toUpperCase()) return quoteFx(db, quote);
  return currentFx(db, code);
}

const foreignCents = (n, fx) => Math.round((Number(n) || 0) / fx.exchange_rate * 100 * (1 + Number.EPSILON));

// An amount (line total, tax, fee), to the cent of the document's currency.
function amount(n, fx) {
  return fx ? round2(foreignCents(n, fx) / 100 * fx.exchange_rate) : round2(n);
}

// A unit price: kept to 6 decimals so price × a large quantity still lands on
// the foreign total. Untouched on a base-currency document.
function unitPrice(n, fx) {
  return fx ? parseFloat((foreignCents(n, fx) / 100 * fx.exchange_rate).toFixed(6)) : Number(n) || 0;
}

// A discount: rounded down, so it never passes the limit it was checked
// against. The tolerance is the base cent a stored amount was rounded to, so a
// discount already on a foreign cent stays there.
function discountAmount(n, fx) {
  if (!fx) return round2(n);
  return round2(Math.floor((Number(n) || 0) / fx.exchange_rate * 100 + 0.6 / fx.exchange_rate) / 100 * fx.exchange_rate);
}

const money = n => (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// "$1,234.50", or "USD 7.96" on a document in another currency.
function format(n, fx) {
  return fx ? `${fx.currency} ${money((Number(n) || 0) / fx.exchange_rate)}` : `$${money(n)}`;
}

module.exports = { docFx, currentFx, quoteFx, editedQuoteFx, quoteExpired, amount, unitPrice, discountAmount, format, money };
