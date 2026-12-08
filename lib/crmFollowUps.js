// CRM follow-up prompts (owner's request, 2026-12-07). What GET /crm/inbox
// gives the signed-in person, polled by public/js/crm-followups.js:
//   assigned   — leads assigned to them they haven't opened (or logged an
//                activity on) since; crm_leads.assignment_seen_at is NULL
//   due        — their open activities due today or earlier (store clock),
//                not the automatic 'rental' overdue entries (Rentals' own
//                due-back notice covers those, and they never close)
//   stale      — open leads still at New with no activity at all, created
//                `crm_lead_stale_days` (setting, default 2) days ago or more:
//                their own, or every one for a Sales Manager
//   unassigned — open leads with no salesperson (website leads mostly), for
//                Sales Managers
// and emails the salesperson when a lead is assigned to them (setting
// `crm_lead_assign_email`, on unless '0'; needs employees.email + SMTP).
const { db } = require('../database');
const { can } = require('./permissions');
const { storeToday, storeOffsetModifier } = require('./storeTime');

const CLOSED = "('won','lost')";

async function setting(key, fallback) {
  const { rows: [r] } = await db.execute({ sql: 'SELECT value FROM settings WHERE key = ?', args: [key] });
  return r && r.value != null && r.value !== '' ? r.value : fallback;
}

async function staleDays() {
  const n = parseFloat(await setting('crm_lead_stale_days', '2'));
  return n > 0 ? n : 2;
}

// After a lead is created or saved: stamps a new assignment and emails the
// new salesperson. Someone assigning a lead to themselves has seen it.
async function noteAssignment(leadId, prevAssignedTo, newAssignedTo, actorId) {
  const next = newAssignedTo ? Number(newAssignedTo) : null;
  const prev = prevAssignedTo ? Number(prevAssignedTo) : null;
  if (!next || next === prev) return;
  const self = actorId && Number(actorId) === next;
  await db.execute({
    sql: `UPDATE crm_leads SET assigned_at = CURRENT_TIMESTAMP, assigned_by = ?, assignment_seen_at = ${self ? 'CURRENT_TIMESTAMP' : 'NULL'} WHERE id = ?`,
    args: [actorId || null, leadId],
  });
  if (!self) {
    sendAssignedEmail(leadId, actorId).catch(e => console.error(`[crm] lead assigned email (lead ${leadId}):`, e.message));
  }
}

async function sendAssignedEmail(leadId, actorId) {
  if (await setting('crm_lead_assign_email', '1') === '0') return { skipped: 'off' };
  const { rows: [lead] } = await db.execute({
    sql: `SELECT l.*, e.first_name AS sp_first, e.email AS sp_email, a.first_name || ' ' || a.last_name AS assigned_by_name
          FROM crm_leads l JOIN employees e ON e.id = l.assigned_to LEFT JOIN employees a ON a.id = ?
          WHERE l.id = ?`,
    args: [actorId || null, leadId],
  });
  if (!lead || !lead.sp_email) return { skipped: 'no_email' };
  await require('../routes/email').sendLeadAssignedEmail(lead);
  return { sent: true };
}

// The salesperson opened the lead or logged an activity on it.
async function markSeen(leadId, employeeId) {
  if (!leadId || !employeeId) return;
  await db.execute({
    sql: 'UPDATE crm_leads SET assignment_seen_at = CURRENT_TIMESTAMP WHERE id = ? AND assigned_to = ? AND assignment_seen_at IS NULL',
    args: [leadId, employeeId],
  });
}

// A due date's store day: a bare YYYY-MM-DD is that day; a timestamp (UTC)
// is moved onto the store clock first.
const dueDaySql = col => `CASE WHEN length(${col}) = 10 THEN ${col} ELSE date(${col}, ?) END`;

const LEAD_COLS = `l.id, l.lead_number, l.first_name, l.last_name, l.company, l.phone, l.email, l.source, l.status,
  l.estimated_value, l.assigned_to, l.assigned_at, l.created_at, e.first_name || ' ' || e.last_name AS assigned_name,
  ab.first_name || ' ' || ab.last_name AS assigned_by_name`;
const LEAD_FROM = `FROM crm_leads l LEFT JOIN employees e ON e.id = l.assigned_to LEFT JOIN employees ab ON ab.id = l.assigned_by`;

async function inbox(employee) {
  const me = employee && employee.id;
  const manager = !!employee && can(employee.permissions, 'sales_manager');
  const today = storeToday();
  const off = storeOffsetModifier();
  const days = await staleDays();

  const { rows: assigned } = me ? await db.execute({
    sql: `SELECT ${LEAD_COLS} ${LEAD_FROM} WHERE l.assigned_to = ? AND l.assignment_seen_at IS NULL AND l.status NOT IN ${CLOSED} ORDER BY l.assigned_at`,
    args: [me],
  }) : { rows: [] };

  const { rows: due } = me ? await db.execute({
    sql: `SELECT a.id, a.type, a.subject, a.due_date, a.lead_id, a.opportunity_id, a.customer_id, ${dueDaySql('a.due_date')} AS due_day,
            l.lead_number, l.first_name || ' ' || l.last_name AS lead_name, l.company AS lead_company, l.phone AS lead_phone,
            o.opp_number, o.title AS opp_title, c.first_name || ' ' || c.last_name AS customer_name
          FROM crm_activities a LEFT JOIN crm_leads l ON l.id = a.lead_id LEFT JOIN crm_opportunities o ON o.id = a.opportunity_id
          LEFT JOIN customers c ON c.id = a.customer_id
          WHERE a.employee_id = ? AND a.completed = 0 AND COALESCE(a.type, '') != 'rental' AND a.due_date IS NOT NULL AND a.due_date != '' AND ${dueDaySql('a.due_date')} <= ?
          ORDER BY a.due_date LIMIT 100`,
    args: [off, me, off, today],
  }) : { rows: [] };
  for (const a of due) {
    a.bucket = a.due_day < today ? 'overdue' : 'today';
    a.days_overdue = a.bucket === 'overdue' ? Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${a.due_day}T00:00:00Z`)) / 86400000) : 0;
  }

  const { rows: stale } = (me || manager) ? await db.execute({
    sql: `SELECT ${LEAD_COLS}, CAST(julianday('now') - julianday(l.created_at) AS INTEGER) AS days_old ${LEAD_FROM}
          WHERE l.status = 'new' AND l.created_at <= datetime('now', ?)
            AND NOT EXISTS (SELECT 1 FROM crm_activities x WHERE x.lead_id = l.id)
            ${manager ? '' : 'AND l.assigned_to = ?'}
          ORDER BY l.created_at LIMIT 200`,
    args: manager ? [`-${days * 24} hours`] : [`-${days * 24} hours`, me],
  }) : { rows: [] };

  const { rows: unassigned } = manager ? await db.execute({
    sql: `SELECT ${LEAD_COLS} ${LEAD_FROM} WHERE l.assigned_to IS NULL AND l.status NOT IN ${CLOSED} ORDER BY l.created_at DESC LIMIT 200`,
    args: [],
  }) : { rows: [] };

  // The count: each lead once (it can be both new to you and untouched) plus
  // every follow-up due.
  const leadIds = new Set([...assigned, ...stale, ...unassigned].map(l => l.id));
  return {
    count: leadIds.size + due.length,
    stale_days: days,
    manager,
    assigned, due, stale, unassigned,
    summary: {
      assigned: assigned.length,
      due_today: due.filter(a => a.bucket === 'today').length,
      overdue: due.filter(a => a.bucket === 'overdue').length,
      stale: stale.length,
      unassigned: unassigned.length,
    },
  };
}

module.exports = { noteAssignment, markSeen, inbox, sendAssignedEmail, staleDays };
