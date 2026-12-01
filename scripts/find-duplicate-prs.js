#!/usr/bin/env node
// Lists purchase requests that look like accidental duplicates (the PR form
// could create a second request on a double click while documents uploaded,
// or on a retry after the submit step failed — fixed in ae2f848). READ ONLY:
// it never changes anything. Delete the ones it marks with the request's
// Delete button (pr_delete), which keeps a snapshot in deleted_documents.
//
// A group = same requester, branch, department, supplier and request type,
// exactly the same lines (item, quantity, unit, cost), created within
// WINDOW_MIN minutes of the first. In each group the copy that went furthest
// is kept: converted to a PO, then approved, submitted, draft; then the one
// with documents; then the oldest.
//
// Usage (Docker): docker exec -i <app container> node scripts/find-duplicate-prs.js
// Local:          node scripts/find-duplicate-prs.js [path/to/pos.db]
// Options:        --window <minutes> (default 30)   --json

const path = require('path');
const { createClient } = require('@libsql/client');

const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const WINDOW_MIN = Number(opt('--window')) || 30;
const asJson = args.includes('--json');
const fileArg = args.find(a => a.endsWith('.db'));
const url = fileArg ? `file:${path.resolve(fileArg)}` : (process.env.TURSO_DATABASE_URL || 'file:pos.db');
const db = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined });

const RANK = { converted: 5, received: 5, approved: 4, submitted: 3, rejected: 2, draft: 1 };

(async () => {
  const { rows: prs } = await db.execute(`
    SELECT pr.id, pr.pr_number, pr.status, pr.created_at, pr.employee_id, pr.branch_id, pr.department, pr.supplier_id,
           pr.request_type, pr.converted_to_po_id, po.po_number,
           e.first_name || ' ' || e.last_name AS requester,
           (SELECT COUNT(*) FROM pr_attachments a WHERE a.pr_id = pr.id) AS documents,
           (SELECT GROUP_CONCAT(sig, '|') FROM (
              SELECT COALESCE(i.product_id, '') || ':' || lower(trim(COALESCE(i.product_name, ''))) || ':' || i.quantity || ':' || COALESCE(i.uom_id, '') || ':' || i.unit_cost AS sig
              FROM purchase_request_items i WHERE i.pr_id = pr.id ORDER BY sig)) AS lines,
           (SELECT GROUP_CONCAT(i.product_name || ' x' || i.quantity, ', ') FROM purchase_request_items i WHERE i.pr_id = pr.id) AS items
    FROM purchase_requests pr
    LEFT JOIN employees e ON e.id = pr.employee_id
    LEFT JOIN purchase_orders po ON po.id = pr.converted_to_po_id
    ORDER BY pr.created_at, pr.id`);

  const ts = v => new Date(String(v).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? '' : 'Z')).getTime();
  const key = p => [p.employee_id, p.branch_id, (p.department || '').toLowerCase().trim(), p.supplier_id, p.request_type, p.lines].join('§');
  const buckets = new Map();
  for (const p of prs) {
    if (!p.lines) continue; // no lines: nothing to compare
    const k = key(p);
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(p);
  }

  const groups = [];
  for (const list of buckets.values()) {
    let run = [];
    for (const p of list) {
      if (run.length && ts(p.created_at) - ts(run[0].created_at) > WINDOW_MIN * 60e3) { if (run.length > 1) groups.push(run); run = []; }
      run.push(p);
    }
    if (run.length > 1) groups.push(run);
  }

  const score = p => (p.converted_to_po_id ? 100 : 0) + (RANK[p.status] || 0) * 10 + (Number(p.documents) > 0 ? 1 : 0);
  const out = groups.map(g => {
    const keep = [...g].sort((a, b) => score(b) - score(a) || ts(a.created_at) - ts(b.created_at) || a.id - b.id)[0];
    const others = g.filter(p => p !== keep);
    // Two copies both taken forward (converted, or approved) need a person to decide.
    const check = others.some(p => p.converted_to_po_id || ['approved', 'converted', 'received'].includes(p.status));
    return { keep, delete: check ? [] : others, check_by_hand: check ? others : [] };
  });

  if (asJson) { console.log(JSON.stringify(out, null, 2)); return; }
  if (!out.length) { console.log(`No duplicate purchase requests found (window ${WINDOW_MIN} min, ${prs.length} requests checked).`); return; }
  const line = p => `${p.pr_number}  ${p.status}${p.po_number ? ` → ${p.po_number}` : ''}  ${p.created_at}  docs:${p.documents}  ${p.requester || 'no requester'}  [${p.items}]`;
  console.log(`${out.length} duplicate group(s) found (window ${WINDOW_MIN} min, ${prs.length} requests checked):\n`);
  for (const g of out) {
    console.log(`  KEEP    ${line(g.keep)}`);
    for (const p of g.delete) console.log(`  DELETE  ${line(p)}`);
    for (const p of g.check_by_hand) console.log(`  CHECK   ${line(p)}   (taken forward too — decide by hand)`);
    console.log('');
  }
  const del = out.flatMap(g => g.delete.map(p => p.pr_number));
  console.log(`To delete (${del.length}): ${del.join(', ') || 'none'}`);
})().catch(e => { console.error(e.message); process.exit(1); });
