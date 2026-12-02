// Gift Me — a third-party gift card the customer pays with at the POS. Gift
// Me holds the customer's balance and reimburses us later, so each Gift Me
// tender is money Gift Me owes us:
//
//   sale (POST /transactions) → gift_me_tenders row per Gift Me leg
//     (card number in full, amount, branch, cashier, drawer)
//   → a claim (gift_me_claims, routes/gift-me.js) gathers unclaimed tenders
//     up to a day → submitted to Gift Me → settled when they pay
//     (received amount; the rest is their fee / short-pay).
//
// It can be the whole payment or one leg of a split tender. It never gives
// change. Receipts show only the card's last 4 (transaction_payments /
// transactions.approval_code hold the masked number). A sale voided later
// drops out of what's owed: a draft claim leaves it out, a submitted one
// shows it as voided after it was claimed.

const METHOD = 'gift_me';
const round2 = n => Math.round((Number(n) || 0) * 100) / 100;

// Spaces and dashes are how the number is often written; letters and
// digits are kept, uppercased.
function normalizeCard(raw) {
  return String(raw || '').replace(/[\s-]+/g, '').toUpperCase();
}

function cardError(card) {
  if (!card) return 'Enter the Gift Me card number';
  if (!/^[A-Z0-9]{6,32}$/.test(card)) return 'The Gift Me card number should be 6 to 32 letters or digits';
  return null;
}

function maskCard(card) {
  const c = normalizeCard(card);
  return c ? `••••${c.slice(-4)}` : '';
}

// Turns a sale's payment into its Gift Me legs, checked. `legs` are the
// split-tender legs ({ payment_method, amount, card_number, reference }) or
// null for a single-method sale paid by `method` for `total`.
// Returns { error } or { legs: [{ index, card_number, reference, amount }] }.
function giftMeLegs({ legs, method, total, single }) {
  const out = [];
  if (legs) {
    legs.forEach((leg, index) => {
      if (leg.payment_method !== METHOD) return;
      out.push({ index, card_number: normalizeCard(leg.card_number || leg.approval_code), reference: leg.reference ? String(leg.reference).trim().slice(0, 64) : null, amount: round2(leg.amount) });
    });
  } else if (method === METHOD) {
    out.push({ index: 0, card_number: normalizeCard(single?.card_number), reference: single?.reference ? String(single.reference).trim().slice(0, 64) : null, amount: round2(total) });
  }
  for (const g of out) {
    const err = cardError(g.card_number);
    if (err) return { error: err };
    if (!(g.amount > 0)) return { error: 'Enter the amount taken from Gift Me' };
  }
  return { legs: out };
}

// Inside the sale's write transaction, after its transaction_payments rows.
async function recordGiftMeTenders(tx, { transactionId, paymentIds, legs, branchId, employeeId, drawerSessionId }) {
  for (const g of legs) {
    await tx.execute({
      sql: 'INSERT INTO gift_me_tenders (transaction_id, transaction_payment_id, card_number, reference, amount, branch_id, employee_id, drawer_session_id) VALUES (?,?,?,?,?,?,?,?)',
      args: [transactionId, paymentIds[g.index] || null, g.card_number, g.reference, g.amount, branchId || null, employeeId || null, drawerSessionId || null],
    });
  }
}

module.exports = { GIFT_ME_METHOD: METHOD, normalizeCard, cardError, maskCard, giftMeLegs, recordGiftMeTenders };
