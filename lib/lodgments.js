// Lodgments (Accounts → Lodgments): what has been collected and can be taken
// to the bank, and how much of each collection already has been.
//
// Nothing is copied out of the till. A "fund" is worked out from the records
// that already exist: one per payment method (and currency) of a counted
// drawer, one per sale / rental / layaway / account payment taken with no
// drawer, one per other receipt (lodgment_receipts), and a negative one per
// rental deposit refund paid in cash from the office till, which comes off
// the cash there is to lodge. lodgment_lines point back at a fund by
// source_type + source_id + method + currency, and what a fund has left is
// its amount less its lines on lodgments that aren't void.
//
// A drawer's money only counts once it's reconciled: foreign notes are only
// known from the count. Collections before settings.lodgment_start_date are
// left out (unless already on a lodgment).

const { storeOffsetModifier, storeToday } = require('./storeTime');
const { currencySettings, basePerUnit, round2 } = require('./drawerReport');

const METHOD_LABELS = { cash: 'Cash', debit_card: 'Debit Card', credit_card: 'Credit Card', check: 'Cheque', tax_exempt: 'Tax Exempt' };
const SOURCE_LABELS = {
  drawer: 'Cashier drawer', rental: 'Rental (no drawer)', layaway: 'Layaway (no drawer)', online: 'Online order', sale: 'Sale (no drawer)',
  customer_payment: 'Customer payment (no drawer)', accounts: 'Received by Accounts', property_rental: 'Property rental', other_receipt: 'Other receipt',
  office_refund: 'Deposit refund paid from office till',
};
const RECEIPT_CATEGORIES = ['accounts', 'property_rental', 'other_receipt'];
const CARD_METHODS = ['debit_card', 'credit_card'];
// How the tills' tenders map to a lodgment payment method. The old plain
// "card" tender didn't say which, so it's treated as credit and flagged.
const TENDER_METHOD = { cash: 'cash', debit_card: 'debit_card', credit_card: 'credit_card', card: 'credit_card', check: 'check', tax_exempt_tender: 'tax_exempt' };
const TENDER_SQL = Object.keys(TENDER_METHOD).map(k => `'${k}'`).join(',');

const methodLabel = (method, currency) => method === 'cash' ? `${currency} Cash` : METHOD_LABELS[method] || method;
const fundKey = f => [f.source_type, f.source_id, f.method, f.currency].join(':');
const cents = n => Math.round((Number(n) || 0) * 100);

async function startDate(db) {
  const { rows: [r] } = await db.execute("SELECT value FROM settings WHERE key = 'lodgment_start_date'");
  return /^\d{4}-\d{2}-\d{2}$/.test(r?.value || '') ? r.value : storeToday();
}

const LINES_SQL = `SELECT l.*, g.lodgment_number, g.status, g.lodgment_date, g.reference, g.bank_account_id
  FROM lodgment_lines l JOIN lodgments g ON g.id = l.lodgment_id WHERE g.status != 'void'`;
// Ids of one kind of source that are on a live lodgment.
const LODGED_IDS = type => `(SELECT l.source_id FROM lodgment_lines l JOIN lodgments g ON g.id = l.lodgment_id WHERE g.status != 'void' AND l.source_type = '${type}')`;
const NAME = a => `TRIM(COALESCE(${a}.first_name, '') || ' ' || COALESCE(${a}.last_name, ''))`;

// Each payment leg on the sales matching `where`; a sale with no
// transaction_payments rows is one leg of its total (as in drawerReport.js).
const legsSql = where => `SELECT t.id AS tx_id, tp.payment_method, tp.amount FROM transaction_payments tp JOIN transactions t ON t.id = tp.transaction_id WHERE ${where}
  UNION ALL
  SELECT t.id, t.payment_method, t.total FROM transactions t WHERE ${where} AND NOT EXISTS (SELECT 1 FROM transaction_payments x WHERE x.transaction_id = t.id)
    AND NOT (t.payment_method = 'refund' AND COALESCE(t.rental_deposit, 0) < 0)`;

// Recorded takings per tender for a set of sessions: { sessionId: { cash: n } }.
async function sessionTenders(db, ids) {
  const out = {};
  if (!ids.length) return out;
  const list = ids.map(Number).join(',');
  const { rows } = await db.execute(`SELECT sid, payment_method, SUM(amount) AS total FROM (
      SELECT t.drawer_session_id AS sid, k.payment_method, k.amount FROM (${legsSql(`t.drawer_session_id IN (${list})`)}) k JOIN transactions t ON t.id = k.tx_id
      UNION ALL SELECT drawer_session_id, payment_method, amount FROM account_payments WHERE drawer_session_id IN (${list})
    ) GROUP BY sid, payment_method`);
  for (const r of rows) (out[r.sid] = out[r.sid] || {})[r.payment_method] = Number(r.total) || 0;
  return out;
}

async function drawerFunds(db, from, cur, day) {
  const { rows } = await db.execute({ sql: `SELECT ds.id, ds.opening_float, ds.branch_id, ${day('ds.opened_at')} AS day, d.name AS drawer_name, ${NAME('e')} AS cashier,
      dr.id AS rec_id, dr.cash_counted, dr.card_counted, dr.debit_card_counted, dr.credit_card_counted, dr.check_counted, dr.tax_exempt_tender_counted, dr.float_returned, dr.fx_rates
    FROM drawer_sessions ds JOIN drawer_reconciliations dr ON dr.session_id = ds.id
    LEFT JOIN cash_drawers d ON d.id = ds.drawer_id LEFT JOIN employees e ON e.id = ds.employee_id
    WHERE ds.status = 'reconciled' AND (${day('ds.opened_at')} >= ? OR ds.id IN ${LODGED_IDS('drawer')})`, args: [from] });
  if (!rows.length) return [];
  const { rows: notes } = await db.execute({ sql: `SELECT n.reconciliation_id, cd.currency, SUM(n.quantity * cd.value) AS total FROM reconciliation_note_counts n
    JOIN currency_denominations cd ON cd.id = n.denomination_id WHERE cd.currency != ? AND n.reconciliation_id IN (${rows.map(r => Number(r.rec_id)).join(',')})
    GROUP BY n.reconciliation_id, cd.currency`, args: [cur.base] });
  const foreign = {};
  for (const n of notes) (foreign[n.reconciliation_id] = foreign[n.reconciliation_id] || []).push(n);
  // Older counts have one Card figure: split by what was sold on debit.
  const unsplit = rows.filter(r => Number(r.card_counted) && r.debit_card_counted == null && r.credit_card_counted == null).map(r => r.id);
  const sold = await sessionTenders(db, unsplit);
  const funds = [];
  for (const r of rows) {
    const add = (method, currency, amount, note) => {
      if (cents(amount)) funds.push({ source_type: 'drawer', source_id: Number(r.id), source: 'drawer', method, currency, amount: round2(amount), collection_date: r.day, branch_id: r.branch_id,
        cashier: r.cashier, drawer_name: r.drawer_name, source_ref: `${r.drawer_name || 'Drawer'} #${r.id}`, note: note || null });
    };
    let rates = {};
    try { rates = JSON.parse(r.fx_rates || '{}') || {}; } catch (e) { /* use today's */ }
    let foreignBase = 0;
    for (const n of foreign[r.rec_id] || []) {
      if (!cents(n.total)) continue;
      foreignBase += round2(n.total * (basePerUnit(rates[n.currency]) || basePerUnit(cur.rates[n.currency]) || 0));
      add('cash', n.currency, n.total);
    }
    // Counts from before the float was handed back first include it.
    const floatIn = r.float_returned == null ? Number(r.opening_float) || 0 : 0;
    const local = round2((Number(r.cash_counted) || 0) - foreignBase - floatIn);
    add('cash', cur.base, Math.max(0, local), local < -0.5 && foreignBase ? 'Cash counted is less than the foreign notes counted — check the drawer count' : null);
    if (r.debit_card_counted != null || r.credit_card_counted != null) {
      add('debit_card', cur.base, r.debit_card_counted);
      add('credit_card', cur.base, r.credit_card_counted);
    } else {
      const s = sold[r.id] || {}, card = Number(r.card_counted) || 0;
      const debit = round2(Math.max(0, Math.min(card, s.credit_card || s.card ? Number(s.debit_card) || 0 : s.debit_card ? card : 0)));
      const note = debit && debit !== card ? 'Debit / credit split worked out from the sales — the drawer had one card count' : s.card ? 'The sales only say "card", not debit or credit' : null;
      add('debit_card', cur.base, debit, note);
      add('credit_card', cur.base, card - debit, note);
    }
    add('check', cur.base, r.check_counted);
    add('tax_exempt', cur.base, r.tax_exempt_tender_counted, 'Taken on the Tax Exempt tender — may be cash, card or cheque');
  }
  return funds;
}

// Every fund, with what's lodged and what remains. Lines of `exceptLodgment`
// aren't counted (editing a draft).
async function loadFunds(db, { exceptLodgment = null } = {}) {
  const mod = storeOffsetModifier(), day = col => `date(${col}, '${mod}')`;
  const [from, cur] = [await startDate(db), await currencySettings(db)];
  const funds = await drawerFunds(db, from, cur, day);

  const { rows: legs } = await db.execute({ sql: `SELECT k.tx_id, k.payment_method, SUM(k.amount) AS amount, t.transaction_number, t.status, t.source, t.branch_id, ${day('t.created_at')} AS day,
      ${NAME('e')} AS cashier, ${NAME('c')} AS customer,
      EXISTS (SELECT 1 FROM rental_agreements ra WHERE ra.checkout_transaction_id = t.id OR ra.settlement_transaction_id = t.id) AS is_rental,
      EXISTS (SELECT 1 FROM layaway_payments lp WHERE lp.transaction_id = t.id) AS is_layaway
    FROM (${legsSql(`t.drawer_session_id IS NULL AND ((t.status = 'completed' AND ${day('t.created_at')} >= ?) OR t.id IN ${LODGED_IDS('transaction')})`)}) k
    JOIN transactions t ON t.id = k.tx_id LEFT JOIN employees e ON e.id = t.employee_id LEFT JOIN customers c ON c.id = t.customer_id
    WHERE k.payment_method IN (${TENDER_SQL}) AND k.amount > 0 GROUP BY k.tx_id, k.payment_method`, args: [from, from] });
  for (const r of legs) funds.push({ source_type: 'transaction', source_id: Number(r.tx_id), method: TENDER_METHOD[r.payment_method], currency: cur.base, amount: round2(r.amount),
    source: r.is_rental ? 'rental' : r.is_layaway ? 'layaway' : ['online', 'woocommerce'].includes(r.source) ? 'online' : 'sale',
    collection_date: r.day, branch_id: r.branch_id, cashier: r.cashier, received_from: r.customer, source_ref: r.transaction_number, voided: r.status !== 'completed',
    note: r.payment_method === 'card' ? 'The sale only says "card", not debit or credit' : null });

  const { rows: pays } = await db.execute({ sql: `SELECT ap.id, ap.payment_number, ap.payment_method, ap.amount, ap.branch_id, ${day('ap.created_at')} AS day, ${NAME('e')} AS cashier, ${NAME('c')} AS customer
    FROM account_payments ap LEFT JOIN employees e ON e.id = ap.employee_id LEFT JOIN customers c ON c.id = ap.customer_id
    WHERE ap.drawer_session_id IS NULL AND ap.payment_method IN (${TENDER_SQL}) AND ap.amount > 0 AND (${day('ap.created_at')} >= ? OR ap.id IN ${LODGED_IDS('account_payment')})`, args: [from] });
  for (const r of pays) funds.push({ source_type: 'account_payment', source_id: Number(r.id), source: 'customer_payment', method: TENDER_METHOD[r.payment_method], currency: cur.base, amount: round2(r.amount),
    collection_date: r.day, branch_id: r.branch_id, cashier: r.cashier, received_from: r.customer, source_ref: r.payment_number });

  const { rows: receipts } = await db.execute({ sql: `SELECT r.*, ${NAME('e')} AS cashier FROM lodgment_receipts r LEFT JOIN employees e ON e.id = r.created_by
    WHERE r.voided_at IS NULL AND (r.received_date >= ? OR r.id IN ${LODGED_IDS('receipt')})`, args: [from] });
  for (const r of receipts) funds.push({ source_type: 'receipt', source_id: Number(r.id), source: r.category, method: r.method, currency: r.currency, amount: round2(r.amount),
    collection_date: r.received_date, branch_id: r.branch_id, cashier: r.cashier, received_from: r.received_from, source_ref: r.receipt_number, note: r.description });

  const { rows: refunds } = await db.execute({ sql: `SELECT ra.id, ra.agreement_number, ra.deposit_return_amount, COALESCE(ra.sales_branch_id, ra.branch_id) AS branch_id, ${day('ra.deposit_return_recorded_at')} AS day,
      ${NAME('e')} AS cashier, ${NAME('c')} AS customer
    FROM rental_agreements ra LEFT JOIN employees e ON e.id = ra.deposit_return_recorded_by LEFT JOIN customers c ON c.id = ra.customer_id
    WHERE ra.deposit_return_method = 'cash' AND ra.deposit_return_drawer_session_id IS NULL AND ra.deposit_return_amount > 0
      AND (${day('ra.deposit_return_recorded_at')} >= ? OR ra.id IN ${LODGED_IDS('office_refund')})`, args: [from] });
  for (const r of refunds) funds.push({ source_type: 'office_refund', source_id: Number(r.id), source: 'office_refund', method: 'cash', currency: cur.base, amount: -round2(r.deposit_return_amount),
    collection_date: r.day, branch_id: r.branch_id, cashier: r.cashier, received_from: r.customer, source_ref: r.agreement_number, note: 'Cash paid out — comes off the cash to lodge' });

  // A sale with both the old "card" tender and a credit card leg is one fund.
  const byKey = new Map();
  for (const f of funds) {
    const k = fundKey(f), had = byKey.get(k);
    if (had) had.amount = round2(had.amount + f.amount); else byKey.set(k, Object.assign(f, { key: k, lines: [] }));
  }
  const { rows: lines } = await db.execute(LINES_SQL);
  for (const l of lines) if (Number(l.lodgment_id) !== Number(exceptLodgment)) byKey.get(fundKey(l))?.lines.push(l);
  const { rows: branches } = await db.execute('SELECT id, name FROM branches');
  const branchName = Object.fromEntries(branches.map(b => [b.id, b.name]));
  for (const f of byKey.values()) {
    f.lodged = round2(f.lines.reduce((s, l) => s + Number(l.amount), 0));
    // Sale voided after its money was lodged: nothing more to lodge.
    if (f.voided) { f.amount = f.lodged; f.note = 'The sale was voided after its money was put on a lodgment'; }
    f.remaining = round2(f.amount - f.lodged);
    f.branch_name = branchName[f.branch_id] || null;
    f.source_label = SOURCE_LABELS[f.source];
    f.method_label = methodLabel(f.method, f.currency);
  }
  return [...byKey.values()].filter(f => f.amount || f.lines.length).sort((a, b) => a.collection_date.localeCompare(b.collection_date) || a.source_id - b.source_id);
}

// Drawers closed (or left open from an earlier day) but not counted yet:
// their money can't be lodged until they are. Recorded takings, not a count.
async function awaitingCount(db) {
  const mod = storeOffsetModifier(), day = `date(ds.opened_at, '${mod}')`;
  const { rows } = await db.execute({ sql: `SELECT ds.id, ds.status, ds.branch_id, ds.closed_at, ${day} AS collection_date, d.name AS drawer_name, b.name AS branch_name, ${NAME('e')} AS cashier,
      COALESCE((SELECT SUM(p.amount) FROM drawer_payouts p WHERE p.session_id = ds.id AND p.voided_at IS NULL), 0)
      + COALESCE((SELECT SUM(r.total) FROM returns r WHERE r.drawer_session_id = ds.id AND r.resolution = 'refund' AND r.status != 'cancelled' AND r.refund_method IN ('cash','card','check')), 0)
      + COALESCE((SELECT SUM(ra.deposit_return_amount) FROM rental_agreements ra WHERE ra.deposit_return_drawer_session_id = ds.id AND ra.deposit_return_method = 'cash'), 0) AS paid_out
    FROM drawer_sessions ds LEFT JOIN cash_drawers d ON d.id = ds.drawer_id LEFT JOIN branches b ON b.id = ds.branch_id LEFT JOIN employees e ON e.id = ds.employee_id
    WHERE ${day} >= ? AND (ds.status = 'closed' OR (ds.status = 'open' AND ${day} < ?)) ORDER BY ds.opened_at`, args: [await startDate(db), storeToday()] });
  const sold = await sessionTenders(db, rows.map(r => r.id));
  return rows.map(r => ({ ...r, recorded: round2(Object.entries(sold[r.id] || {}).filter(([k]) => TENDER_METHOD[k]).reduce((s, [, v]) => s + v, 0) - r.paid_out) }))
    .filter(r => r.recorded);
}

// The individual payments behind a fund (drill-down).
async function fundDetail(db, { source_type, source_id, method }) {
  const id = Number(source_id) || 0;
  const tenders = Object.keys(TENDER_METHOD).filter(k => TENDER_METHOD[k] === method);
  if (!tenders.length) return [];
  const inList = tenders.map(t => `'${t}'`).join(',');
  const txWhere = source_type === 'drawer' ? 't.drawer_session_id = ?' : source_type === 'transaction' ? 't.id = ?' : null;
  const out = [];
  if (txWhere) {
    const { rows } = await db.execute({ sql: `SELECT 'Sale' AS kind, k.tx_id AS transaction_id, t.transaction_number AS number, k.payment_method, k.amount, t.created_at, t.status, ${NAME('c')} AS customer
      FROM (${legsSql(txWhere)}) k JOIN transactions t ON t.id = k.tx_id LEFT JOIN customers c ON c.id = t.customer_id WHERE k.payment_method IN (${inList})`, args: [id, id] });
    out.push(...rows);
  }
  if (source_type === 'drawer' || source_type === 'account_payment') {
    const { rows } = await db.execute({ sql: `SELECT 'Account payment' AS kind, ap.payment_number AS number, ap.payment_method, ap.amount, ap.created_at, ${NAME('c')} AS customer FROM account_payments ap
      LEFT JOIN customers c ON c.id = ap.customer_id WHERE ap.${source_type === 'drawer' ? 'drawer_session_id' : 'id'} = ? AND ap.payment_method IN (${inList})`, args: [id] });
    out.push(...rows);
  }
  if (source_type === 'drawer') {
    // Card refunds don't say debit or credit, so they're listed under credit.
    const refund = { cash: 'cash', credit_card: 'card', check: 'check' }[method];
    const { rows } = await db.execute({ sql: `SELECT 'Refund' AS kind, r.original_transaction_id AS transaction_id, r.return_number AS number, r.refund_method AS payment_method, -r.total AS amount, COALESCE(r.refunded_at, r.created_at) AS created_at, ${NAME('c')} AS customer
      FROM returns r LEFT JOIN customers c ON c.id = r.customer_id WHERE r.drawer_session_id = ? AND r.resolution = 'refund' AND r.status != 'cancelled' AND r.refund_method = ?`, args: [id, refund || ''] });
    out.push(...rows);
    if (method === 'cash') {
      const { rows: paid } = await db.execute({ sql: `SELECT 'Petty cash' AS kind, voucher_number AS number, 'cash' AS payment_method, -amount AS amount, created_at, paid_to AS customer FROM drawer_payouts WHERE session_id = ? AND voided_at IS NULL
        UNION ALL SELECT 'Deposit refund', agreement_number, 'cash', -deposit_return_amount, deposit_return_recorded_at, NULL FROM rental_agreements WHERE deposit_return_drawer_session_id = ? AND deposit_return_method = 'cash'`, args: [id, id] });
      out.push(...paid);
    }
  }
  return out.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

const variance = g => g.actual_amount == null ? null : round2(Number(g.actual_amount) + (Number(g.bank_charges) || 0) - Number(g.expected_amount));

// Splits a lodgment's charges or variance over its lines by size, to the
// cent (the last line takes what's left), so the line figures add up to it.
function share(total, lines) {
  const weight = lines.reduce((s, l) => s + Math.abs(cents(l.amount)), 0);
  let left = cents(total);
  return lines.map((l, i) => {
    const c = i === lines.length - 1 ? left : Math.round(cents(total) * Math.abs(cents(l.amount)) / (weight || 1));
    left -= c;
    return c / 100;
  });
}

const LODGMENT_SELECT = `SELECT g.*, b.name AS bank_account_name, b.bank_name, b.last4, ${NAME('p')} AS prepared_by_name, ${NAME('lo')} AS lodged_by_name, ${NAME('v')} AS verified_by_name, ${NAME('x')} AS voided_by_name,
    (SELECT COUNT(*) FROM lodgment_attachments a WHERE a.lodgment_id = g.id) AS attachment_count, (SELECT COUNT(*) FROM lodgment_lines l WHERE l.lodgment_id = g.id) AS line_count
  FROM lodgments g LEFT JOIN ap_bank_accounts b ON b.id = g.bank_account_id LEFT JOIN employees p ON p.id = g.prepared_by LEFT JOIN employees lo ON lo.id = g.lodged_by
  LEFT JOIN employees v ON v.id = g.verified_by LEFT JOIN employees x ON x.id = g.voided_by`;

async function listLodgments(db, where = '1=1', args = []) {
  const { rows } = await db.execute({ sql: `${LODGMENT_SELECT} WHERE ${where} ORDER BY g.id DESC`, args });
  return rows.map(g => ({ ...g, variance: variance(g) }));
}

// The report: a row per collection per lodgment it's on, plus one for
// whatever of it isn't lodged. f: start, end, date_by (collection|lodgment),
// branch_id, bank_account_id, currency, method, source, status
// (available|draft|lodged|verified).
async function lodgmentReport(db, f = {}) {
  const [funds, all] = [await loadFunds(db), await listLodgments(db, "g.status != 'void'")];
  const byId = Object.fromEntries(all.map(g => [g.id, g]));
  const lineShare = {}, onLodgment = {};
  for (const x of funds) for (const l of x.lines) (onLodgment[l.lodgment_id] = onLodgment[l.lodgment_id] || []).push(l);
  for (const [id, lines] of Object.entries(onLodgment)) {
    const g = byId[id];
    if (g.status === 'draft') continue;
    const ch = share(g.bank_charges, lines), va = share(g.variance, lines);
    lines.forEach((l, i) => { lineShare[l.id] = { charges: ch[i], variance: va[i] }; });
  }
  let rows = [];
  for (const x of funds) {
    const base = { key: x.key, source_type: x.source_type, source_id: x.source_id, collection_date: x.collection_date, branch_id: x.branch_id, branch_name: x.branch_name, source: x.source, source_label: x.source_label,
      source_ref: x.source_ref, cashier: x.cashier, drawer_name: x.drawer_name || null, received_from: x.received_from || null, method: x.method, method_label: x.method_label, currency: x.currency, note: x.note || null };
    for (const l of x.lines) {
      const g = byId[l.lodgment_id], s = lineShare[l.id], amount = round2(l.amount);
      rows.push({ ...base, status: g.status, lodgment_id: g.id, lodgment_number: g.lodgment_number, lodgment_date: g.lodgment_date, bank_account_id: g.bank_account_id, bank_name: g.bank_name, bank_account_name: g.bank_account_name, last4: g.last4,
        reference: g.reference, prepared_by: g.prepared_by_name, verified_by: g.verified_by_name, remarks: g.remarks, expected: amount,
        charges: s ? s.charges : 0, variance: s ? s.variance : null, actual: s ? round2(amount - s.charges + s.variance) : 0, outstanding: s ? 0 : amount });
    }
    if (x.remaining) rows.push({ ...base, status: 'available', part: x.lodged !== 0, expected: x.remaining, charges: 0, actual: 0, variance: null, outstanding: x.remaining });
  }
  const dateOf = r => f.date_by === 'lodgment' ? r.lodgment_date : r.collection_date;
  rows = rows.filter(r => (!f.start || (dateOf(r) && dateOf(r) >= f.start)) && (!f.end || (dateOf(r) && dateOf(r) <= f.end))
    && (!f.branch_id || Number(r.branch_id) === Number(f.branch_id)) && (!f.bank_account_id || Number(r.bank_account_id) === Number(f.bank_account_id))
    && (!f.currency || r.currency === f.currency) && (!f.method || r.method === f.method) && (!f.source || r.source === f.source) && (!f.status || r.status === f.status));

  // Never added across currencies.
  const summary = {};
  for (const r of rows) {
    const s = summary[r.currency] = summary[r.currency] || { currency: r.currency, collections: 0, available: 0, draft: 0, lodged: 0, charges: 0, outstanding: 0, outstanding_cards: 0, unverified: 0, verified: 0, over: 0, short: 0 };
    s.collections += r.expected; s.outstanding += r.outstanding; s.lodged += r.actual; s.charges += r.charges;
    if (r.status === 'available') s.available += r.outstanding;
    if (r.status === 'draft') s.draft += r.outstanding;
    if (r.status === 'lodged') s.unverified += r.actual;
    if (r.status === 'verified') s.verified += r.actual;
    if (CARD_METHODS.includes(r.method)) s.outstanding_cards += r.outstanding;
    if (r.variance > 0) s.over += r.variance; else if (r.variance < 0) s.short -= r.variance;
  }
  for (const s of Object.values(summary)) for (const k of Object.keys(s)) if (k !== 'currency') s[k] = round2(s[k]);
  const shown = new Set(rows.map(r => r.lodgment_id).filter(Boolean));
  // A bank or lodgment filter is about money that reached the bank.
  const awaiting = f.bank_account_id || f.date_by === 'lodgment' || (f.status && f.status !== 'available') || (f.source && f.source !== 'drawer') || f.currency || f.method ? []
    : (await awaitingCount(db)).filter(a => (!f.start || a.collection_date >= f.start) && (!f.end || a.collection_date <= f.end) && (!f.branch_id || Number(a.branch_id) === Number(f.branch_id)));
  return { rows, summary: Object.values(summary), lodgments: all.filter(g => shown.has(g.id)), awaiting };
}

// What RetailPOS Books needs to post a verified lodgment: Dr the bank, Dr
// charges, Dr / Cr cash over or short, Cr what the money was held in. Books
// holds POS takings in Cash on Hand whatever the tender, except card and
// cheque account payments it posted straight to the bank before lodgments
// started: `payments` names how much of the lodgment came from each, so Books
// can credit the account it really used. `outside` is money never posted
// anywhere, by category; with an entry number it's in Cash on Hand already.
// Amounts are in the store currency; `rate` is the store currency per unit.
async function bookPosting(db, g) {
  const { rows: lines } = await db.execute({ sql: 'SELECT * FROM lodgment_lines WHERE lodgment_id = ? ORDER BY id', args: [g.id] });
  const cur = await currencySettings(db), foreign = g.currency !== cur.base, payments = [], outside = {};
  let base = 0;
  for (const l of lines) {
    let rate = 1;
    if (foreign) {
      const { rows: [r] } = l.source_type === 'drawer' ? await db.execute({ sql: 'SELECT fx_rates FROM drawer_reconciliations WHERE session_id = ?', args: [l.source_id] }) : { rows: [] };
      let kept = {};
      try { kept = JSON.parse(r?.fx_rates || '{}') || {}; } catch (e) { /* use today's */ }
      rate = basePerUnit(kept[g.currency]) || basePerUnit(cur.rates[g.currency]);
      if (!(rate > 0)) throw new Error(`No exchange rate for ${g.currency}`);
    }
    const amount = round2(l.amount * rate);
    base = round2(base + amount);
    if (l.source_type === 'receipt') {
      const { rows: [r] } = await db.execute({ sql: 'SELECT category, books_reference FROM lodgment_receipts WHERE id = ?', args: [l.source_id] });
      if (!r?.books_reference) outside[l.source] = round2((outside[l.source] || 0) + amount);
    } else if (['drawer', 'account_payment'].includes(l.source_type) && [...CARD_METHODS, 'check'].includes(l.method)) {
      const tenders = Object.keys(TENDER_METHOD).filter(k => TENDER_METHOD[k] === l.method);
      const { rows } = await db.execute({ sql: `SELECT id, amount FROM account_payments WHERE ${l.source_type === 'drawer' ? 'drawer_session_id' : 'id'} = ? AND payment_method IN (${tenders.map(t => `'${t}'`).join(',')}) AND amount > 0`, args: [l.source_id] });
      if (!rows.length) continue;
      const took = l.source_type === 'drawer' ? (await sessionTenders(db, [l.source_id]))[l.source_id] || {} : {};
      const paid = rows.reduce((s, p) => s + Number(p.amount), 0);
      const recorded = l.source_type === 'drawer' ? tenders.reduce((s, t) => s + (took[t] || 0), 0) : paid;
      const part = Math.min(1, amount / Math.max(recorded, paid));
      for (const p of rows) payments.push({ id: Number(p.id), amount: round2(p.amount * part) });
    }
  }
  return { currency: g.currency, base_currency: cur.base, rate: foreign ? base / g.expected_amount : 1, expected: base, payments, outside };
}

module.exports = { bookPosting, METHOD_LABELS, SOURCE_LABELS, RECEIPT_CATEGORIES, CARD_METHODS, TENDER_METHOD, methodLabel, startDate, loadFunds, awaitingCount, fundDetail, listLodgments, lodgmentReport, variance, share };
