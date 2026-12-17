---
paths:
  - "lib/docCurrency.js"
  - "public/js/doc-currency.js"
  - "public/js/tenders.js"
---

# Quotes, sales and rentals in USD (or another Settings currency)

Owner's choices, 2026-12-17: JMD prices are converted (no USD price list); the rate is Settings → Alternate Currencies, locked on the quote and not editable by staff; accounts carry the JMD value on the invoice day, so A/R, aging, statements, reports, drawers and Books stay JMD. Covers retail quotes, POS tickets, Special Projects with their rental charges, and rentals.

- **Storage**: every amount stays in base currency. `currency` + `exchange_rate` (base per 1 foreign unit; both NULL = base) on `quotations`, `transactions`, `rental_agreements`, `sp_rental_charge_bills`. Shown as base ÷ rate.
- **Rounding**: each amount is rounded to the foreign cent before it's stored, so the USD figures add up — `amount` / `unitPrice` (6 decimals) / `discountAmount` (rounded down, so it can't pass the limit it was checked against) in `lib/docCurrency.js`. `public/js/doc-currency.js` has the same rounders (`_fxAmount`, `_fxUnitPrice`, `_fxDiscount`); change both together, the till's total must equal the server's. With no currency they do what the code did before.
- **Which rate**: a quote's locked rate while valid, today's once expired (`quoteFx`); editing keeps it unless the currency changes (`editedQuoteFx`); a rental quote has no expiry, and a rental keeps its rate to the end (damage, extra time, refund, project charges). A POS ticket uses today's rate, unless `quote_id` — then the quote decides and `body.currency` is ignored. Orders from API keys are always base.
- `POST /transactions` takes the `exchange_rate` the till showed and refuses another with `code: 'exchange_rate_changed'`; the POS reloads Settings and re-prices the ticket.
- **Showing money**: `App.fmt` follows `App._docFx`, set only by `_inCurrencyOf(doc, fn)` around a **synchronous** render — never across an `await`. `_wrapDocCurrency` (called from boot.js) wraps the sync screens that are handed a document; async ones wrap the part after their last `await`. One-off amounts: `_docMoney(n, doc)`. Server documents: `fmt` in routes/email.js inside `inDocCurrency(build)`; `currencyNote` prints the rate and the JMD total.
- **Typing money**: inputs on a USD document are in USD. Quote form `_qIn`/`_qCostIn`/`_qOut` with `_quoteFx`; POS `_ticketCurrency`; rentals `_rentalFx`, `_returnFx`, `_pickupFx`, `_spChargeFx`; `_fxOut(value, fx)` gives the base amount to send.
- **POS**: Currency button (`switchTicketCurrency`, shown when Settings has a rate; no permission of its own). `_applyTicketCurrency` keeps the base price in `item._basePrice`.
- **Tenders**: cash and split modals take `fx` — USD is offered first at the document's rate, every split leg can be in USD, and up to half a US cent of rounding goes on the last leg. Payments are stored in base. Rental and project charge payments have a USD/JMD choice by Amount Tendered (`_payFx`, `_payTendered`). Gift Me, Tax Exempt, Available Credit, store credit and deposit refunds are in JMD.
- Layaways, work orders and online orders are base only.
