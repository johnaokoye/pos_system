---
paths:
  - "routes/lodgments.js"
  - "lib/lodgments.js"
  - "public/js/lodgments.js"
---

# Lodgments (money taken to the bank)

Finance's brief, 2026-12-31. Accounts → Lodgments + Reports → Accounts → Lodgment Report (`GET /reports/lodgments`, `report_lodgments`). POS side only, agreed with the owner: **nothing is posted to RetailPOS Books**, and verifying is by hand (Books holds the bank statements).

- **Funds are worked out, never stored** (`loadFunds` in `lib/lodgments.js`), so collections are never recorded twice. A fund = source_type + source_id + method + currency, less its `lodgment_lines` on lodgments that aren't void. Sources: `drawer` (reconciled sessions only: foreign notes are only known from the count; local cash = `cash_counted` − foreign notes at the saved rate − the float on old counts), `transaction` and `account_payment` with no drawer session, `receipt` (`lodgment_receipts`, money not in the POS at all, e.g. property rent; `books_reference` = its entry in Books if posted), `office_refund` (rental deposit refunds paid in cash with no till: a **negative** fund that comes off cash). Closed-but-uncounted drawers are listed apart (`awaitingCount`).
- Methods: cash, debit_card, credit_card, check, tax_exempt (real money of unknown form). Left out: bank transfers / direct deposit (already in the bank), Gift Me (own claims), store credit, gift card. Vendor payments made in cash from the office are not taken off.
- Debit and credit are counted apart since 2026-12-31 (`drawer_reconciliations.debit_card_counted` / `credit_card_counted`; `card_counted` stays the sum). Older counts are split by the debit sales, with a note.
- `settings.lodgment_start_date` (first boot's day; `PUT /lodgments/start-date`, `lodgments_verify`): earlier collections aren't listed unless already on a lodgment. The day is the store day the drawer was **opened**.
- Status draft → lodged → verified, or void (frees the money). A draft holds its money but still counts as outstanding. One currency per lodgment = the bank account's (`ap_bank_accounts`, from Books); card settlements never mixed with cash / cheques. `variance` = actual + bank_charges − expected, a reason required when it isn't 0. Availability is re-checked inside the write transaction. Same bank + date + reference is refused.
- Verify (`lodgments_verify`, standalone): never by whoever prepared or recorded it. A statement figure that differs replaces the amount, needs a reason, and the old one goes in `lodgment_log`.
- Report: a row per fund per lodgment, plus one for the rest. A lodgment's charges and variance are shared over its lines by size (`share`), so rows add up to it. Totals are per currency, never added across.
- If Books posting is added: Books already posts non-credit sales to Cash on Hand whatever the tender, but card / cheque **account payments** straight to Bank, so Dr Bank / Cr Cash on Hand for those would count them twice.
