const crypto = require('crypto');
const { db } = require('../database');
const { clientIp, userAgent } = require('./sessionActivity');

const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours, sliding (extended on each authenticated request)
// Cookies belong to a host name, not a port, so two copies of the POS on one
// machine (live on :3001, test on :3002) would share one session cookie and
// sign each other's users in. The name therefore carries the port the browser
// used (`pos_session_3002`); plain `pos_session` when there's no port (behind a
// proxy on 80/443, where each copy has its own host name anyway).
// SESSION_COOKIE_NAME overrides it.
function cookieName(req) {
  if (process.env.SESSION_COOKIE_NAME) return process.env.SESSION_COOKIE_NAME;
  const host = String((req && (req.get?.('x-forwarded-host') || req.headers?.host)) || '').split(',')[0].trim();
  const m = host.match(/:(\d+)$/);
  return m ? `pos_session_${m[1]}` : 'pos_session';
}

function hashToken(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

// Returns the raw cookie token plus the new row id (the id is what the
// Active Sessions dashboard and session_activity reference). `req`, when
// given, records where the session was opened from.
async function createSession(employeeId, req, branchId = null) {
  const raw = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  const result = await db.execute({
    sql: 'INSERT INTO sessions (token_hash, employee_id, expires_at, ip_address, user_agent, branch_id) VALUES (?, ?, ?, ?, ?, ?)',
    args: [hashToken(raw), employeeId, expiresAt, req ? clientIp(req) : null, req ? userAgent(req) : null, branchId],
  });
  return { token: raw, sessionId: Number(result.lastInsertRowid) };
}

async function destroySession(rawToken) {
  if (!rawToken) return;
  await db.execute({
    sql: "UPDATE sessions SET revoked_at = datetime('now') WHERE token_hash = ?",
    args: [hashToken(rawToken)],
  });
}

function readCookie(req) {
  const header = req.headers.cookie;
  if (!header) return null;
  const name = cookieName(req);
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

function setSessionCookie(req, res, rawToken) {
  // req.secure reflects the actual connection (with `trust proxy` enabled in
  // server.js, this correctly reads X-Forwarded-Proto from a TLS-terminating
  // reverse proxy too) — NOT just NODE_ENV. A self-hosted Docker deploy
  // reached over plain HTTP must NOT get a Secure cookie, or the browser
  // silently drops it and every authenticated request after login 401s.
  const secure = req.secure ? '; Secure' : '';
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  res.setHeader('Set-Cookie', `${cookieName(req)}=${encodeURIComponent(rawToken)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`);
}

function clearSessionCookie(req, res) {
  res.setHeader('Set-Cookie', `${cookieName(req)}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
}

// Same shape as routes/employees.js's POST /login response (minus branches,
// which GET /employees/me attaches separately), so req.employee can eventually
// replace req.body.employee_id trust throughout the routes.
async function loadEmployee(employeeId) {
  const { rows: [emp] } = await db.execute({
    sql: `SELECT e.id, e.first_name, e.last_name, e.username, e.role, e.must_change_password, e.security_group_id, e.default_branch_id, e.is_driver, e.is_operator, e.is_security, e.is_salesperson, e.portal_supplier_id,
      sg.name as security_group_name, sg.permissions, b.name as default_branch_name
      FROM employees e
      LEFT JOIN security_groups sg ON e.security_group_id = sg.id
      LEFT JOIN branches b ON e.default_branch_id = b.id
      WHERE e.id = ? AND e.active = 1`,
    args: [employeeId],
  });
  if (!emp) return null;
  emp.permissions = emp.permissions && !emp.portal_supplier_id ? JSON.parse(emp.permissions) : {};
  return emp;
}

// Mounted globally at /api, right after apiKeyAuth. Never rejects on its
// own — an absent or invalid cookie just leaves req.employee undefined and
// calls next(); the actual enforcement is requireAuth()/requirePermission()
// applied per-route (see lib/permissions.js). This is what makes a phased
// rollout possible: mounting this middleware changes nothing until routes
// opt in.
async function sessionAuth(req, res, next) {
  if (req.apiKey) return next(); // API key already authenticated this request — it wins

  const raw = readCookie(req);
  if (!raw) return next();

  try {
    const { rows: [session] } = await db.execute({
      sql: "SELECT * FROM sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > datetime('now')",
      args: [hashToken(raw)],
    });
    if (!session) {
      console.warn(`[sessionAuth] unknown/expired session cookie on ${req.method} ${req.originalUrl}`);
      clearSessionCookie(req, res);
      return next();
    }

    const emp = await loadEmployee(session.employee_id);
    if (!emp) {
      console.warn(`[sessionAuth] session ${session.id} belongs to inactive/missing employee ${session.employee_id}`);
      clearSessionCookie(req, res);
      return next();
    }
    // The page sends the id of the person it thinks is signed in. If the
    // cookie now belongs to someone else (another tab or a late reply wrote a
    // different session into it), refuse rather than act as the wrong person
    // — the page goes back to the login screen. Logout/login are let through.
    const pageUser = req.get('x-pos-user');
    if (pageUser && String(pageUser) !== String(emp.id) && !/^\/employees\/(login|logout)$/.test(req.path)) {
      console.warn(`[sessionAuth] page signed in as employee ${pageUser} but cookie is employee ${emp.id} on ${req.method} ${req.originalUrl}`);
      return res.status(401).json({ error: 'This browser has been signed in as someone else. Please sign in again.', code: 'session_user_mismatch' });
    }
    req.employee = emp;
    req.sessionId = session.id;
    // Re-issue the cookie so the browser's Max-Age slides along with
    // expires_at — otherwise the cookie set at login still dies 8h after
    // sign-in and an active user is logged out mid-shift.
    setSessionCookie(req, res, raw);

    // Sliding expiry + last-seen touch — non-blocking, don't delay the request.
    // IP is refreshed too: a laptop can hop networks mid-shift, and the
    // Active Sessions dashboard should show where it is now.
    const newExpiry = new Date(Date.now() + SESSION_TTL_MS).toISOString();
    db.execute({
      sql: "UPDATE sessions SET last_seen_at = datetime('now'), expires_at = ?, ip_address = ? WHERE id = ?",
      args: [newExpiry, clientIp(req), session.id],
    }).catch(() => {});
  } catch (e) {
    // A transient DB error (e.g. a dropped Turso connection) would otherwise
    // 401 a perfectly valid session and bounce the user to the login screen —
    // retry the lookup once before giving up.
    if (!req._sessionRetried) {
      req._sessionRetried = true;
      console.error(`[sessionAuth] lookup failed for ${req.method} ${req.originalUrl}, retrying: ${e.message}`);
      return sessionAuth(req, res, next);
    }
    // Fail open on infra errors here (matches apiKeyAuth's keyless pass-through
    // philosophy) — downstream requireAuth/requirePermission will 401/403
    // correctly since req.employee stays unset.
    console.error(`[sessionAuth] lookup failed again for ${req.method} ${req.originalUrl}: ${e.message}`);
  }
  next();
}

module.exports = { sessionAuth, createSession, destroySession, setSessionCookie, clearSessionCookie, hashToken, loadEmployee, readCookie, cookieName };
