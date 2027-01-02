// How long a quote stands (owner's rule, 2027-01-02): 30 days from the day it
// was made. Any other Valid Until — 60 or 90 days, or a date picked by hand —
// needs the PIN of someone whose group has quotations_validity_override
// (standalone key) and a reason; both are kept on the quote.

const { storeDay, storeToday } = require('./storeTime');

const STANDARD_DAYS = 30;

const fail = (message, code, status = 403) => Object.assign(new Error(message), { code, status });

function addDays(day, days) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// The standard Valid Until for a quote made at `createdAt` (now when empty).
const standardValidUntil = createdAt => addDays(createdAt ? storeDay(createdAt) : storeToday(), STANDARD_DAYS);

async function authorizerFor(db, pinValue) {
  const pin = String(pinValue || '').trim();
  if (!pin) throw fail(`Quotes are valid for ${STANDARD_DAYS} days — a manager must enter their PIN to allow a different date`, 'validity_override_required');
  const { rows } = await db.execute({ sql: 'SELECT e.id, sg.permissions FROM employees e JOIN security_groups sg ON sg.id = e.security_group_id WHERE e.active = 1 AND e.pin = ?', args: [pin] });
  const found = rows.find(r => { try { return JSON.parse(r.permissions || '{}').quotations_validity_override === true; } catch { return false; } });
  if (!found) throw fail("That PIN isn't someone who can change how long a quote is valid", 'validity_override_invalid');
  return found.id;
}

// What to save for a retail or Special Project quote: { valid_until, by, at,
// reason }. `quote` is the saved row on an edit: its own date, left as it was,
// needs nothing new. API keys have no PIN to give, so they aren't held to it.
// Throws { status, code } when the date isn't allowed.
async function resolveValidity(db, body, { quote = null, apiKey = false } = {}) {
  const standard = { valid_until: standardValidUntil(quote && quote.created_at), by: null, at: null, reason: null };
  const wanted = String(body.valid_until || '').trim().slice(0, 10);
  const saved = quote ? String(quote.valid_until || '').slice(0, 10) : null;
  if (quote && wanted === saved) {
    return { valid_until: quote.valid_until || null, by: quote.validity_override_by, at: quote.validity_override_at, reason: quote.validity_override_reason };
  }
  if (!wanted || wanted === standard.valid_until) return standard;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(wanted) || isNaN(new Date(`${wanted}T00:00:00Z`))) throw fail('Valid Until is not a date', 'validity_invalid', 400);
  if (apiKey) return { ...standard, valid_until: wanted };
  const by = await authorizerFor(db, body.validity_override_pin);
  const reason = String(body.validity_override_reason || '').trim();
  if (!reason) throw fail(`Enter why this quote is not valid for the standard ${STANDARD_DAYS} days`, 'validity_reason_required', 400);
  return { valid_until: wanted, by, at: new Date().toISOString(), reason };
}

module.exports = { STANDARD_DAYS, standardValidUntil, resolveValidity };
