// One drawer session's report — loaded and computed here so the Drawers
// screen, the printed report and the emailed PDF (routes/email.js) all show
// the same figures.
//
// Reconciliation order: the opening float is counted out and handed back
// first (drawer_reconciliations.float_returned), then the cash left — the
// takings — is counted against cash sales and account payments less petty
// cash paid out (drawer_payouts). Foreign notes (e.g. USD) are counted in
// their own currency and valued in the base currency at the rate saved with
// the count (fx_rates: { USD: { base_per_unit: 155 } } — 1 USD = 155 JMD,
// as entered in Settings; counts saved before that hold the old
// alt-per-base number, e.g. 0.0064), so cash_counted is a base figure.
//
// Reconciliations saved before the float step (float_returned NULL) counted
// the float inside the cash, so for those the float stays in expected cash.
//
// Refunds paid out of the session (returns.drawer_session_id, by
// returns.refund_method) come off that tender's expected: a cash refund off
// expected cash, a card refund off the card batch. Refunds from before the
// drawer was recorded on them (refund_method NULL) aren't on any session.
//
// Rental deposits (lib/rentalDeposits.js): the deposit cash taken at checkout
// is in the drawer, so it's counted with the sales by tender and also shown
// as `deposits_taken`. A rental settlement that leaves a refund due
// (payment_method 'refund') isn't money through the till and is left off;
// the refund itself comes off a till's expected cash only when it was paid
// from that till (rental_agreements.deposit_return_drawer_session_id) —
// otherwise it came from the safe.

const TENDERS = [
  { key: 'cash', label: 'Cash' },
  { key: 'card', label: 'Card' },
  { key: 'check', label: 'Check' },
  { key: 'gift_card', label: 'Gift Card' },
  { key: 'credit', label: 'Charge Account' },
  { key: 'direct_deposit', label: 'Direct Deposit' },
  { key: 'tax_exempt_tender', label: 'Tax Exempt' },
  // Gift Me (lib/giftMe.js): taken off the customer's Gift Me card — nothing
  // in the drawer to count; Gift Me reimburses it (Accounts → Gift Me).
  { key: 'gift_me', label: 'Gift Me', uncounted: true },
  // Store credit a customer spends from their account (a credit note from a
  // return, a rental deposit credit) — no money changes hands, so there is
  // nothing to count; it's listed so the session's sales add up.
  { key: 'available_credit', label: 'Available Credit', uncounted: true },
];
const OTHER_LABELS = { cash_back: 'Cash Back', available_credit_and_cash_back: 'Available Credit + Cash Back' };

const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
const round4 = n => Math.round((Number(n) || 0) * 10000) / 10000;

function parseJson(text, fallback) {
  try { return text ? JSON.parse(text) : fallback; } catch (e) { return fallback; }
}

// Base units per 1 unit of an alternate currency (1 USD = 155 JMD → 155),
// from a Settings entry or a saved fx_rates value — both may be the newer
// { base_per_unit } shape or the older alt-per-base `rate` number.
function basePerUnit(v) {
  if (v == null) return null;
  if (typeof v === 'number' || typeof v === 'string') return Number(v) > 0 ? 1 / Number(v) : null;
  if (Number(v.base_per_unit) > 0) return Number(v.base_per_unit);
  return Number(v.rate) > 0 ? 1 / Number(v.rate) : null;
}

// The base currency and the current rates from Settings, as
// { CODE: { base_per_unit } } — the shape saved with a reconciliation.
async function currencySettings(db) {
  const { rows } = await db.execute({ sql: "SELECT key, value FROM settings WHERE key IN ('currency', 'alt_currencies')", args: [] });
  const s = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const rates = {};
  for (const c of parseJson(s.alt_currencies, [])) {
    const per = basePerUnit(c);
    if (c && c.code && per) rates[c.code] = { base_per_unit: round4(per) };
  }
  return { base: s.currency || 'USD', rates };
}

async function loadDrawerSession(db, id) {
  const { rows: [session] } = await db.execute({ sql: `
    SELECT ds.*,
      d.name as drawer_name,
      b.name as branch_name,
      e.first_name || ' ' || e.last_name as employee_name
    FROM drawer_sessions ds
    LEFT JOIN cash_drawers d ON ds.drawer_id = d.id
    LEFT JOIN branches b ON ds.branch_id = b.id
    LEFT JOIN employees e ON ds.employee_id = e.id
    WHERE ds.id = ?`, args: [id] });
  if (!session) return null;

  // Sums per-leg amounts from transaction_payments (so a split-tender sale's
  // cash portion and card portion land in separate buckets), falling back
  // to the whole transaction total for any transaction with no
  // transaction_payments rows (e.g. rentals/layaway/quotation-hold sales
  // that insert into transactions directly, bypassing POST /transactions).
  const { rows: tenders } = await db.execute({ sql: `
    SELECT payment_method,
      COUNT(DISTINCT transaction_id) as tx_count,
      COALESCE(SUM(amount), 0) as total
    FROM (
      SELECT tp.transaction_id, tp.payment_method, tp.amount
      FROM transaction_payments tp JOIN transactions t ON t.id = tp.transaction_id
      WHERE t.drawer_session_id = ?
      UNION ALL
      SELECT t.id as transaction_id, t.payment_method, t.total as amount
      FROM transactions t
      WHERE t.drawer_session_id = ? AND NOT EXISTS (SELECT 1 FROM transaction_payments tp2 WHERE tp2.transaction_id = t.id)
        AND NOT (t.payment_method = 'refund' AND COALESCE(t.rental_deposit, 0) < 0)
      UNION ALL
      -- Customer account payments received into this drawer at the POS
      -- (lib/customerPayments.js), counted with the sales by tender.
      -- Negative ids keep them distinct from transaction ids in the count.
      SELECT -ap.id as transaction_id, ap.payment_method, ap.amount
      FROM account_payments ap
      WHERE ap.drawer_session_id = ?
    )
    GROUP BY payment_method`, args: [id, id, id] });
  session.tenders = tenders;

  // Distinct sales and account payments in the session — the per-tender
  // counts add a split-tender sale to each of its tenders.
  const { rows: [counts] } = await db.execute({ sql: `SELECT
      (SELECT COUNT(*) FROM transactions WHERE drawer_session_id = ? AND NOT (payment_method = 'refund' AND COALESCE(rental_deposit, 0) < 0)) +
      (SELECT COUNT(*) FROM account_payments WHERE drawer_session_id = ?) AS n`, args: [id, id] });
  session.tx_total = Number(counts.n) || 0;

  // The same payments listed on their own, for the drawer report.
  const { rows: accountPayments } = await db.execute({ sql: `SELECT ap.payment_number, ap.payment_method, ap.amount, ap.payment_mode, ap.created_at, c.first_name || ' ' || c.last_name AS customer_name
    FROM account_payments ap LEFT JOIN customers c ON c.id = ap.customer_id WHERE ap.drawer_session_id = ? ORDER BY ap.created_at`, args: [id] });
  session.account_payments = accountPayments;

  const { rows: payouts } = await db.execute({ sql: `SELECT p.*, e.first_name || ' ' || e.last_name AS employee_name, v.first_name || ' ' || v.last_name AS voided_by_name, pc.name AS category_name
    FROM drawer_payouts p LEFT JOIN employees e ON e.id = p.employee_id LEFT JOIN employees v ON v.id = p.voided_by LEFT JOIN petty_cash_categories pc ON pc.id = p.category_id
    WHERE p.session_id = ? ORDER BY p.created_at, p.id`, args: [id] });
  session.payouts = payouts;

  const { rows: refunds } = await db.execute({ sql: `SELECT r.id, r.return_number, r.refund_method, r.total, COALESCE(r.refunded_at, r.created_at) AS refunded_at,
      t.transaction_number, c.first_name || ' ' || c.last_name AS customer_name, e.first_name || ' ' || e.last_name AS employee_name
    FROM returns r JOIN transactions t ON t.id = r.original_transaction_id LEFT JOIN customers c ON c.id = r.customer_id LEFT JOIN employees e ON e.id = r.employee_id
    WHERE r.drawer_session_id = ? AND r.resolution = 'refund' AND r.status != 'cancelled' ORDER BY refunded_at, r.id`, args: [id] });
  // Rental deposit refunds paid out of this till (the safe is the default).
  const { rows: depositRefunds } = await db.execute({ sql: `SELECT ra.id, ra.agreement_number AS return_number, 'cash' AS refund_method, ra.deposit_return_amount AS total,
      ra.deposit_return_recorded_at AS refunded_at, NULL AS transaction_number, 'rental_deposit' AS kind,
      c.first_name || ' ' || c.last_name AS customer_name, e.first_name || ' ' || e.last_name AS employee_name
    FROM rental_agreements ra LEFT JOIN customers c ON c.id = ra.customer_id LEFT JOIN employees e ON e.id = ra.deposit_return_recorded_by
    WHERE ra.deposit_return_drawer_session_id = ? AND ra.deposit_return_method = 'cash' ORDER BY ra.deposit_return_recorded_at, ra.id`, args: [id] });
  session.refunds = [...refunds, ...depositRefunds];
  const { rows: [dep] } = await db.execute({ sql: 'SELECT COALESCE(SUM(rental_deposit), 0) AS taken, COUNT(*) AS n FROM transactions WHERE drawer_session_id = ? AND rental_deposit > 0', args: [id] });
  session.deposits_taken = { total: Number(dep.taken) || 0, count: Number(dep.n) || 0 };

  const { rows: [reconciliation] } = await db.execute({ sql: `SELECT dr.*, e.first_name || ' ' || e.last_name as reconciled_by_name FROM drawer_reconciliations dr LEFT JOIN employees e ON e.id = dr.reconciled_by WHERE dr.session_id = ?`, args: [id] });
  session.reconciliation = reconciliation || null;
  if (session.reconciliation) {
    const { rows: noteCounts } = await db.execute({ sql: `
      SELECT rnc.denomination_id, rnc.quantity, cd.value, cd.label, cd.currency, cd.sort_order
      FROM reconciliation_note_counts rnc
      JOIN currency_denominations cd ON cd.id = rnc.denomination_id
      WHERE rnc.reconciliation_id = ?
      ORDER BY cd.currency, cd.sort_order, cd.value DESC`, args: [session.reconciliation.id] });
    session.reconciliation.note_counts = noteCounts;
  }

  const cur = await currencySettings(db);
  session.currency = cur.base;
  session.report = buildReport(session, cur);
  return session;
}

function buildReport(session, { base, rates: currentRates }) {
  const rec = session.reconciliation;
  // A credit/debit terminal settles as one lump "Card" batch — both compare
  // against the one card_counted figure.
  const byKey = {};
  for (const t of session.tenders || []) {
    const key = (t.payment_method === 'credit_card' || t.payment_method === 'debit_card') ? 'card' : t.payment_method;
    byKey[key] = byKey[key] || { tx_count: 0, total: 0 };
    byKey[key].tx_count += Number(t.tx_count) || 0;
    byKey[key].total += Number(t.total) || 0;
  }

  const openingFloat = round2(session.opening_float);
  const legacy = !!rec && rec.float_returned == null;
  const activePayouts = (session.payouts || []).filter(p => !p.voided_at);
  const payoutsTotal = round2(activePayouts.reduce((s, p) => s + (Number(p.amount) || 0), 0));
  const cashSales = round2(byKey.cash?.total);
  const refundsBy = {};
  for (const r of session.refunds || []) refundsBy[r.refund_method] = round2((refundsBy[r.refund_method] || 0) + (Number(r.total) || 0));
  const refundsTotal = round2(Object.values(refundsBy).reduce((s, v) => s + v, 0));
  const cashRefunds = round2(refundsBy.cash);
  const cashExpected = round2(cashSales - payoutsTotal - cashRefunds + (legacy ? openingFloat : 0));

  const row = (key, label, uncounted) => {
    const t = byKey[key] || { tx_count: 0, total: 0 };
    const sales = round2(t.total);
    const refunds = round2(refundsBy[key]);
    const expected = key === 'cash' ? cashExpected : round2(sales - refunds);
    const counted = rec && !uncounted ? round2(rec[`${key}_counted`]) : null;
    return { key, label, tx_count: t.tx_count, sales, refunds, expected, counted, variance: counted == null ? null : round2(counted - expected), uncounted: !!uncounted };
  };
  const tenders = TENDERS.map(t => row(t.key, t.label, t.uncounted));
  // Card kinds are counted apart since 2026-12-31 (they're lodged separately).
  const cardRow = tenders.find(t => t.key === 'card');
  cardRow.debit_sales = round2((session.tenders || []).filter(t => t.payment_method === 'debit_card').reduce((s, t) => s + Number(t.total), 0));
  if (rec && rec.debit_card_counted != null) {
    const n = v => round2(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    cardRow.label = `Card (debit ${n(rec.debit_card_counted)}, credit ${n(rec.credit_card_counted)})`;
  }
  // Any other tender recorded on the session is listed (not counted) so
  // the sales column always adds up.
  for (const key of Object.keys(byKey)) {
    if (!TENDERS.some(t => t.key === key)) tenders.push(row(key, OTHER_LABELS[key] || key.replace(/_/g, ' '), true));
  }

  const floatReturned = rec && !legacy ? round2(rec.float_returned) : null;
  const floatRow = {
    opening: openingFloat,
    returned: floatReturned,
    variance: floatReturned == null ? null : round2(floatReturned - openingFloat),
    included_in_cash: legacy,
  };

  // Denomination breakdown, one block per currency, foreign currencies
  // valued in base (amount × base_per_unit) at the rate saved with the count.
  const savedRates = parseJson(rec?.fx_rates, null);
  const rates = savedRates || currentRates;
  const groups = {};
  for (const nc of rec?.note_counts || []) {
    const per = nc.currency === base ? 1 : basePerUnit(rates[nc.currency]);
    const g = groups[nc.currency] = groups[nc.currency] || { currency: nc.currency, base_per_unit: per ? round4(per) : null, lines: [], total: 0 };
    const amount = round2(nc.quantity * nc.value);
    g.lines.push({ label: nc.label, value: nc.value, quantity: nc.quantity, amount });
    g.total = round2(g.total + amount);
  }
  const denominations = Object.values(groups)
    .sort((a, b) => (a.currency === base ? -1 : b.currency === base ? 1 : a.currency.localeCompare(b.currency)))
    .map(g => ({ ...g, base_equivalent: g.base_per_unit ? round2(g.total * g.base_per_unit) : null }));

  // All tenders as one: sales over every tender; expected/counted/variance
  // over the tenders that are counted (store credit has nothing to count).
  // The overall variance adds the float's, so it's everything the drawer is
  // over or short by. Null until the session is reconciled.
  const counted = tenders.filter(t => !t.uncounted);
  const sum = (list, f) => round2(list.reduce((s, t) => s + (Number(t[f]) || 0), 0));
  const takingsVariance = rec ? round2(counted.reduce((s, t) => s + (t.variance || 0), 0)) : null;
  const summary = {
    tx_count: session.tx_total ?? null,
    sales: sum(tenders, 'sales'),
    refunds: refundsTotal,
    expected: sum(counted, 'expected'),
    counted: rec ? sum(counted, 'counted') : null,
    takings_variance: takingsVariance,
    float_variance: floatRow.variance,
    overall_variance: rec ? round2(takingsVariance + (floatRow.variance || 0)) : null,
  };

  return {
    base_currency: base,
    legacy,
    summary,
    float: floatRow,
    cash_sales: cashSales,
    payouts_total: payoutsTotal,
    payouts_count: activePayouts.length,
    cash_refunds: cashRefunds,
    refunds_total: refundsTotal,
    refunds_count: (session.refunds || []).length,
    refunds: (session.refunds || []).map(r => ({ ...r, total: round2(r.total) })),
    // Rental deposits taken into this drawer — already in the sales by
    // tender above (the cash is in the till), but not sales.
    deposits_taken: round2(session.deposits_taken?.total),
    deposits_taken_count: session.deposits_taken?.count || 0,
    tenders,
    denominations,
    rates,
  };
}

module.exports = { loadDrawerSession, currencySettings, basePerUnit, round2 };
