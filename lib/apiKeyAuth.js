const crypto = require('crypto');
const { db } = require('../database');

// Routes that API keys are allowed to access, mapped to required scope.
// Method null = any non-GET method.
const SCOPE_RULES = [
  { method: 'GET',  prefix: '/api/products',     scope: 'products:read'   },
  { method: null,   prefix: '/api/products',     scope: 'products:write'  },
  { method: 'GET',  prefix: '/api/categories',   scope: 'products:read'   },
  { method: 'GET',  prefix: '/api/customers',    scope: 'customers:read'  },
  { method: null,   prefix: '/api/customers',    scope: 'customers:write' },
  { method: 'GET',  prefix: '/api/transactions', scope: 'orders:read'     },
  { method: null,   prefix: '/api/transactions', scope: 'orders:write'    },
  { method: 'GET',  prefix: '/api/accounts',     scope: 'accounts:read'   },
  // Only legacy invoices are writable by key (RetailPOS Books pushes them);
  // payments and write-offs stay staff-only.
  { method: null,   prefix: '/api/accounts/legacy-invoices', scope: 'accounts:write' },
  { method: null,   prefix: '/api/accounts/legacy-credit-notes', scope: 'accounts:write' },
  // ...and payment allocations (Books' receivables reps allocate/reallocate).
  { method: null,   prefix: '/api/accounts/payments', scope: 'accounts:write' },
  { method: 'GET',  prefix: '/api/suppliers',    scope: 'suppliers:read'  },
  // Only the currency rates — the rest of /api/settings stays '*'-only.
  { method: 'GET',  prefix: '/api/settings/currency', scope: 'accounts:read' },
  { method: 'GET',  prefix: '/api/payables',     scope: 'payables:read'   },
  // Contra offsets: Books reads the GL queue (payables:read, above) and
  // acknowledges each entry — the only payables path a key can write to.
  { method: 'POST', prefix: '/api/payables/contras/postings-ack', scope: 'payables:write' },
  // ...and its list of bank accounts, which vendors are paid from.
  { method: 'PUT',  prefix: '/api/payables/bank-accounts', scope: 'payables:write' },
  // Shop Use accounting entries: Books reads the queue and acknowledges each
  // one. Only these two paths — the rest of /api/shop-use stays staff-only.
  { method: 'GET',  prefix: '/api/shop-use/postings-feed', scope: 'shop_use:read' },
  { method: 'POST', prefix: '/api/shop-use/postings-ack',  scope: 'shop_use:write' },
  // Petty cash payouts → GL: Books reads payouts from reconciled drawers and
  // acknowledges each one. Only these two paths.
  { method: 'GET',  prefix: '/api/drawers/petty-cash/postings-feed', scope: 'petty_cash:read' },
  { method: 'POST', prefix: '/api/drawers/petty-cash/postings-ack',  scope: 'petty_cash:write' },
  // Verified lodgments → GL. Only these two paths.
  { method: 'GET',  prefix: '/api/lodgments/postings-feed', scope: 'lodgments:read' },
  { method: 'POST', prefix: '/api/lodgments/postings-ack',  scope: 'lodgments:write' },
  // Consignment accounting entries (accruals, month-end, reversals): Books
  // reads the queue and acknowledges each one. Only these two paths.
  { method: 'GET',  prefix: '/api/consignment/postings-feed', scope: 'consignment:read' },
  { method: 'GET',  prefix: '/api/rentals/online-availability', scope: 'rentals:read' },
  { method: 'POST', prefix: '/api/consignment/postings-ack',  scope: 'consignment:write' },
];

function hashKey(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function requiredScope(method, path) {
  for (const rule of SCOPE_RULES) {
    if (!path.startsWith(rule.prefix)) continue;
    if (rule.method === null && method === 'GET') continue;
    if (rule.method !== null && rule.method !== method) continue;
    return rule.scope;
  }
  return null; // no scope rule → only '*' keys may access
}

async function apiKeyAuth(req, res, next) {
  const header = req.headers['x-api-key'] ||
    (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');

  if (!header) return next(); // no key → browser frontend, pass through

  const hash = hashKey(header);

  let keyRow;
  try {
    const { rows } = await db.execute({
      sql: 'SELECT * FROM api_keys WHERE key_hash = ? AND is_active = 1',
      args: [hash],
    });
    keyRow = rows[0];
  } catch (e) {
    return res.status(500).json({ error: 'Auth check failed' });
  }

  if (!keyRow) return res.status(401).json({ error: 'Invalid or revoked API key' });

  const scopes = JSON.parse(keyRow.scopes || '[]');
  const needed = requiredScope(req.method, req.originalUrl.split('?')[0]);

  if (needed && !scopes.includes('*') && !scopes.includes(needed)) {
    return res.status(403).json({ error: `API key missing scope: ${needed}` });
  }
  if (!needed && !scopes.includes('*')) {
    return res.status(403).json({ error: 'API key does not have access to this endpoint' });
  }

  // Update last_used_at asynchronously — don't block the request
  db.execute({
    sql: "UPDATE api_keys SET last_used_at = datetime('now') WHERE id = ?",
    args: [keyRow.id],
  }).catch(() => {});

  req.apiKey = { id: keyRow.id, name: keyRow.name, scopes };
  next();
}

module.exports = { apiKeyAuth, hashKey };
