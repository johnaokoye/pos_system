---
paths:
  - "routes/lodgments.js"
  - "lib/lodgments.js"
  - "public/js/lodgments.js"
---

# Lodgments (money taken to the bank)

Finance's brief, 2026-12-31. Accounts → Lodgments + Reports → Accounts → Lodgment Report (`GET /reports/lodgments`, `report_lodgments`). Verifying is by hand (Books holds the bank statements); verified lodgments are then posted by RetailPOS Books (below).

- **Funds are worked out, never stored** (`loadFunds` in `lib/lodgments.js`), so collections are never recorded twice. A fund = source_type + source_id + method + currency, less its `lodgment_lines` on lodgments that aren't void. Sources: `drawer` (reconciled sessions only: foreign notes are only known from the count; local cash = `cash_counted` − foreign notes at the saved rate − the float on old counts), `transaction` and `account_payment` with no drawer session, `receipt` (`lodgment_receipts`, money not in the POS at all, e.g. property rent; `books_reference` = its entry in Books if posted), `office_refund` (rental deposit refunds paid in cash with no till: a **negative** fund that comes off cash). Closed-but-uncounted drawers are listed apart (`awaitingCount`).
- Methods: cash, debit_card, credit_card, check, tax_exempt (real money of unknown form). Left out: bank transfers / direct deposit (already in the bank), Gift Me (own claims), store credit, gift card. Vendor payments made in cash from the office are not taken off.
- Debit and credit are counted apart since 2026-12-31 (`drawer_reconciliations.debit_card_counted` / `credit_card_counted`; `card_counted` stays the sum). Older counts are split by the debit sales, with a note.
- `settings.lodgment_start_date` (first boot's day; `PUT /lodgments/start-date`, `lodgments_verify`): earlier collections aren't listed unless already on a lodgment. The day is the store day the drawer was **opened**.
- Status draft → lodged → verified, or void (frees the money). A draft holds its money but still counts as outstanding. One currency per lodgment = the bank account's (`ap_bank_accounts`, from Books); card settlements never mixed with cash / cheques. `variance` = actual + bank_charges − expected, a reason required when it isn't 0. Availability is re-checked inside the write transaction. Same bank + date + reference is refused.
- Verify (`lodgments_verify`, standalone): never by whoever prepared or recorded it. A statement figure that differs replaces the amount, needs a reason, and the old one goes in `lodgment_log`.
- Report: a row per fund per lodgment, plus one for the rest. A lodgment's charges and variance are shared over its lines by size (`share`), so rows add up to it. Totals are per currency, never added across.
- **Books posting** (owner's request, 2026-12-31; Books `syncLodgments`, off until Settings → POS Lodgments has a start date). Only **verified** lodgments, on the lodgment date: Dr bank (its `gl_code`), Dr bank charges (6400), Dr / Cr Cash Over and Short (6650), Cr Cash on Hand. From the start date Books also books card / cheque **account payments** to Cash on Hand instead of the bank; ones it had already put in the bank are named in the feed's `payments`, and the account each was really posted to is credited. `outside` = receipts with no `books_reference`, credited to the account set for their category; the lodgment waits until it's set.
- `GET /lodgments/postings-feed?start=` / `POST /lodgments/postings-ack` (API key `lodgments:read` / `lodgments:write`). `lodgments.gl_status`: posted (`gl_ref`), waiting / failed (`gl_error`, comes back every sync), reversed (voided after verifying: Books voids its entry). `external_id` = `lodgment:<id>`, never posted twice. Foreign lodgments convert at the count's saved rate.
- Not posted: what a drawer was over or short when it was counted (it stays in Cash on Hand), and transfers / direct deposits taken as a **sale's** tender, which Books still puts in Cash on Hand.
