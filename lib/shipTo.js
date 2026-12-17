// Ship-to address on quotes and sales (owner's rule, 2026-12-17): one with a
// Delivery line must say where it's going — the customer's own address or
// another one. Kept as the text chosen at the time, so a later change to the
// customer's address doesn't alter an old document. Rentals have their own
// delivery_address.

const hasDelivery = items => (items || []).some(i => i && i.is_delivery && !i.product_id);

// What to store: null without a Delivery line. `required` false (held tickets,
// API callers) lets a blank one through; the till asks before payment.
function shipToFor(items, raw, { required = true } = {}) {
  if (!hasDelivery(items)) return null;
  const text = String(raw || '').split('\n').map(l => l.trim()).filter(Boolean).join('\n').slice(0, 500);
  if (!text && required) throw Object.assign(new Error("Choose the ship-to address for the delivery — the customer's address or a different one"), { code: 'ship_to_required' });
  return text || null;
}

// The ship-to of any document: a sale's or quote's own, else a rental's delivery address.
const shipToOf = x => x.ship_to || x.rental_ship_to || (x.delivery_required && x.delivery_address) || '';

module.exports = { shipToFor, shipToOf };
