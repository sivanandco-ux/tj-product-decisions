// Intelligent Utilization Report using MCP: the MCP server.
// Streamable HTTP, stateless: every request builds a fresh server, which suits serverless functions.
// All data is SIMULATED.
//
// Access model
//  - No sandbox header (for example, anyone's Claude Code): read-only tools only, over the shared base data.
//  - X-Sandbox-Id header (sent by the web page, one random id per visitor): the same read tools see the
//    visitor's own changes layered over the base data, and change tools are offered. Changes never touch
//    the base data, are capped per sandbox, and are cleared after SANDBOX_DAYS without use.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { sql } from './_db.js';
import { init, parsePeriod, FIRST_DAY, LAST_DAY, MAX_WRITES, SANDBOX_DAYS } from './_um.js';
import { buildReport } from './_um_report.js';
import { statementNumber } from './_um_engine.js';
import { approve, post, ensureStatementsTable } from './_um_post.js';

export const config = { maxDuration: 60 };

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const CHANGE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const NOTE = 'Simulated demo data for a fictional office site.';
const APPROVER = 'Finance approver (simulated)';
const BILL_CHARGES = ['maintenance', 'insurance', 'gas'];

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify({ ...data, note: NOTE }, null, 2) }] });
const fail = (msg) => ({ isError: true, content: [{ type: 'text', text: msg }] });
const num = (x, d = 2) => Math.round(Number(x) * 10 ** d) / 10 ** d;
const DEPT = z.string().optional().describe('Department code: ENG, FIN, SAL, PPL or OPS');

// Wrap each tool so database setup runs first and errors come back as tool errors, not crashes.
const run = (fn) => async (args) => {
  try { await init(); return await fn(args || {}); } catch (e) { return fail(e.message || String(e)); }
};

// Record a change in the audit log and count it against the sandbox's cap.
async function useSandbox(sb, tool, args) {
  const [row] = await sql`INSERT INTO um_sandboxes (id) VALUES (${sb})
    ON CONFLICT (id) DO UPDATE SET last_seen = now(), writes = um_sandboxes.writes + 1 RETURNING writes`;
  if (row.writes > MAX_WRITES) throw new Error(`This sandbox has reached its limit of ${MAX_WRITES} changes. Use Reset to start over.`);
  if (Math.random() < 0.05) await cleanup();
  const [a] = await sql`INSERT INTO um_audit (sandbox, tool, args, outcome) VALUES (${sb}, ${tool}, ${JSON.stringify(args)}, 'ok') RETURNING id`;
  return a.id;
}
// Record a refused change honestly in the audit log.
const refused = (id, e) => sql`UPDATE um_audit SET outcome = ${'refused: ' + String(e.message || e).slice(0, 200)} WHERE id = ${id}`;
async function cleanup() {
  const old = await sql`DELETE FROM um_sandboxes WHERE last_seen < now() - make_interval(days => ${SANDBOX_DAYS}) RETURNING id`;
  const ids = old.map((r) => r.id);
  if (!ids.length) return;
  await sql`DELETE FROM um_rates WHERE sandbox = ANY(${ids})`;
  await sql`DELETE FROM um_bills WHERE sandbox = ANY(${ids})`;
  await sql`DELETE FROM um_assign WHERE sandbox = ANY(${ids})`;
  await sql`DELETE FROM um_audit WHERE sandbox = ANY(${ids})`;
  await ensureStatementsTable();
  await sql`DELETE FROM um_statements WHERE sandbox = ANY(${ids})`;
}

function buildServer(sb, readOnly = false) {
  const where = sb ? 'your sandbox' : 'shared demo data';
  const server = new McpServer({ name: 'utilization-report', version: '0.4.0' }, {
    instructions: 'Department chargeback for a simulated office site, built from SNMP readings (power per outlet or circuit, traffic per switch port). '
      + `Data covers ${FIRST_DAY.slice(0, 7)} to ${LAST_DAY.slice(0, 7)}. Periods look like 2026-11 or 2026-Q3. `
      + (sb && !readOnly ? 'This connection has a sandbox: change tools are available and affect only this sandbox.' : 'This connection is read-only.'),
  });
  const S = sb || null; // used in SQL; null means base data only

  // ---------------- Read tools ----------------
  server.registerTool('list_departments', {
    title: 'List departments',
    description: 'Departments with cost center, headcount and the rooms each one is charged for. Lobby and kitchen are common areas charged to Operations; the server room is shared and split by usage.',
    inputSchema: {},
    annotations: READ_ONLY,
  }, run(async () => {
    const depts = await sql`SELECT code, name, cost_center, headcount FROM um_departments ORDER BY code`;
    const rooms = await sql`SELECT id, name, dept, kind, sqft FROM um_rooms ORDER BY name`;
    return ok({
      departments: depts.map((d) => ({ ...d, rooms: rooms.filter((r) => r.dept === d.code).map((r) => ({ id: r.id, name: r.name, kind: r.kind, sqft: r.sqft })) })),
      shared: rooms.filter((r) => !r.dept).map((r) => ({ id: r.id, name: r.name, kind: r.kind, sqft: r.sqft, how_charged: 'Split across departments by usage share' })),
    });
  }));

  server.registerTool('list_devices', {
    title: 'List devices',
    description: 'Monitored devices with type, model, purchase date, value, annual maintenance contract and vendor end-of-support date.',
    inputSchema: {},
    annotations: READ_ONLY,
  }, run(async () => {
    const rows = await sql`SELECT id, type, vendor, model, room, purchased::text, value_usd, maint_annual_usd, eos::text FROM um_devices ORDER BY id`;
    return ok({ devices: rows.map((r) => ({ ...r, value_usd: num(r.value_usd), maint_annual_usd: num(r.maint_annual_usd) })) });
  }));

  server.registerTool('get_assignments', {
    title: 'Get assignments',
    description: 'Which switch ports and power outlets or circuits belong to which room and department. Use unassigned_only to find active items nobody is charged for.',
    inputSchema: { department: DEPT, unassigned_only: z.boolean().optional().describe('Only active items with no room assigned') },
    annotations: READ_ONLY,
  }, run(async ({ department, unassigned_only }) => {
    let rows = await sql`SELECT i.id, i.kind, i.device, i.label, i.active, i.infra, i.note,
        (o.item IS NOT NULL) AS changed, r.id AS room, r.name AS room_name, r.dept, r.kind AS room_kind
      FROM um_items i
      LEFT JOIN um_assign o ON o.item = i.id AND o.sandbox = ${S}
      LEFT JOIN um_rooms r ON r.id = (CASE WHEN o.item IS NOT NULL THEN o.room ELSE i.room END)
      ORDER BY i.device, length(i.id), i.id`;
    if (department) rows = rows.filter((r) => r.dept === department.toUpperCase());
    if (unassigned_only) rows = rows.filter((r) => r.active && !r.room);
    return ok({
      data: where, count: rows.length,
      items: rows.map((r) => ({
        id: r.id, kind: r.kind === 'port' ? 'switch port' : 'power outlet/circuit', label: r.label, active: r.active,
        room_id: r.room || null, room: r.room_name || null,
        department: r.dept || (r.room_kind === 'server' ? 'shared (split by usage)' : null),
        infrastructure: r.infra || undefined, note: r.note || undefined, changed_in_sandbox: r.changed || undefined,
      })),
    });
  }));

  server.registerTool('get_rate_card', {
    title: 'Get rate card',
    description: 'Charge rates in effect on a date: unit, method (metered, fixed or allocated), split basis, rate, general ledger account and version. Allocated charges split a monthly bill instead of using a unit rate.',
    inputSchema: { as_of: z.string().optional().describe('Date as YYYY-MM-DD. Defaults to today.') },
    annotations: READ_ONLY,
  }, run(async ({ as_of }) => {
    const day = as_of || new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return fail('as_of must be a date like 2026-11-30.');
    const rows = await sql`SELECT DISTINCT ON (charge) charge, label, unit, method, basis, rate, gl_account, effective::text, version, approved_by, sandbox
      FROM um_rates WHERE (sandbox = 'base' OR sandbox = ${S}) AND effective <= ${day} ORDER BY charge, effective DESC, version DESC`;
    return ok({ data: where, as_of: day, rates: rows.map(({ sandbox, ...r }) => ({ ...r, rate: r.rate == null ? null : Number(r.rate), changed_in_sandbox: sandbox !== 'base' || undefined })) });
  }));

  server.registerTool('get_rate_history', {
    title: 'Get rate history',
    description: 'Every version of the rate card, oldest first. Rates are never edited in place: a change adds a new version with an effective date.',
    inputSchema: { charge: z.string().optional().describe('One charge, for example power. Omit for all.') },
    annotations: READ_ONLY,
  }, run(async ({ charge }) => {
    const rows = await sql`SELECT charge, label, rate, unit, effective::text, version, approved_by, sandbox, created_at
      FROM um_rates WHERE (sandbox = 'base' OR sandbox = ${S}) AND (${charge || null}::text IS NULL OR charge = ${charge || null})
      ORDER BY charge, version`;
    return ok({ data: where, versions: rows.map((r) => ({ charge: r.charge, label: r.label, version: r.version, rate: r.rate == null ? null : Number(r.rate), unit: r.unit,
      effective: r.effective, approved_by: r.approved_by, source: r.sandbox === 'base' ? 'shared rate card' : 'your sandbox', recorded: r.created_at })) });
  }));

  server.registerTool('list_bills', {
    title: 'List bills to allocate',
    description: 'Monthly bills that are split across departments instead of metered: maintenance contracts, insurance and gas.',
    inputSchema: { period: z.string().describe('Month (2026-11) or quarter (2026-Q3)') },
    annotations: READ_ONLY,
  }, run(async ({ period }) => {
    const p = parsePeriod(period);
    const rows = await sql`SELECT DISTINCT ON (period, charge) charge, period, amount, note, sandbox FROM um_bills
      WHERE (sandbox = 'base' OR sandbox = ${S}) AND period = ANY(${p.months})
      ORDER BY period, charge, (sandbox = 'base'), id DESC`;
    return ok({ data: where, period: p.label,
      bills: rows.map(({ sandbox, ...r }) => ({ ...r, amount: num(r.amount), changed_in_sandbox: sandbox !== 'base' || undefined })),
      total: num(rows.reduce((s, r) => s + Number(r.amount), 0)) });
  }));

  server.registerTool('get_usage', {
    title: 'Get usage',
    description: 'Measured usage for a period: kWh from power outlets or circuits and GB from switch ports, rolled up from daily readings. Filter by department, room or one item. Group by item (default) or by day.',
    inputSchema: {
      period: z.string().describe('Month (2026-11) or quarter (2026-Q3)'),
      department: DEPT,
      room: z.string().optional().describe('Room id, for example kitchen or server-room'),
      item: z.string().optional().describe('One item id, for example pdu-floor1:o8 or access-sw-02:p7'),
      group_by: z.enum(['item', 'day']).optional().describe('item (default) or day'),
    },
    annotations: READ_ONLY,
  }, run(async ({ period, department, room, item, group_by = 'item' }) => {
    const p = parsePeriod(period);
    const dept = department ? department.toUpperCase() : null;
    const rows = await sql`SELECT d.item, i.kind, i.label, i.infra, r.id AS room, r.name AS room_name, r.dept,
        sum(d.kwh)::float AS kwh, sum(d.gb)::float AS gb, count(*)::int AS days
      FROM um_daily d JOIN um_items i ON i.id = d.item
      LEFT JOIN um_assign o ON o.item = i.id AND o.sandbox = ${S}
      LEFT JOIN um_rooms r ON r.id = (CASE WHEN o.item IS NOT NULL THEN o.room ELSE i.room END)
      WHERE d.day BETWEEN ${p.start} AND ${p.end}
        AND (${dept}::text IS NULL OR r.dept = ${dept})
        AND (${room || null}::text IS NULL OR r.id = ${room || null})
        AND (${item || null}::text IS NULL OR d.item = ${item || null})
      GROUP BY d.item, i.kind, i.label, i.infra, r.id, r.name, r.dept ORDER BY d.item`;
    if (!rows.length) return fail('No readings match that filter. Check the department code, room id or item id with list_departments or get_assignments.');
    const totals = { kwh: num(rows.reduce((s, r) => s + r.kwh, 0), 1), gb: num(rows.reduce((s, r) => s + r.gb, 0), 1) };
    const base = { data: where, period: p.label, from: p.start, to: p.end, filter: { department: dept, room: room || null, item: item || null }, totals };
    if (group_by === 'day') {
      const ids = rows.map((r) => r.item);
      const daily = await sql`SELECT day::text, sum(kwh)::float AS kwh, sum(gb)::float AS gb FROM um_daily
        WHERE day BETWEEN ${p.start} AND ${p.end} AND item = ANY(${ids}) GROUP BY day ORDER BY day`;
      return ok({ ...base, by_day: daily.map((d) => ({ day: d.day, kwh: num(d.kwh, 1), gb: num(d.gb, 1) })), source: `Daily readings for ${ids.length} items` });
    }
    return ok({
      ...base,
      by_item: rows.map((r) => ({
        item: r.item, label: r.label, room: r.room_name || 'not assigned', department: r.dept || (r.room === 'server-room' ? 'shared' : null),
        kwh: r.kind === 'outlet' ? num(r.kwh, 1) : undefined, gb: r.kind === 'port' ? num(r.gb, 1) : undefined,
        infrastructure: r.infra || undefined, days_of_readings: r.days,
      })),
      source: 'Daily readings (rolled up from hourly SNMP polls)',
    });
  }));


  // ---------------- Statements (read-only; inside a sandbox they use the visitor's rates, bills and assignments) ----------------
  const cents = (c) => Math.round(c) / 100;
  const PERIOD = z.string().describe('Month (2026-11) or quarter (2026-Q3)');
  const SITE = 'https://tj-product-decisions.vercel.app';

  server.registerTool('preview_statement', {
    title: 'Preview a department statement',
    description: 'The chargeback statement for one department and period: every charge line with quantity, rate, amount and general ledger account, the total, the change from the previous period, rule-based insights with their evidence, and the result of the automatic checks. Amounts are in dollars.',
    inputSchema: { period: PERIOD, department: z.enum(['ENG', 'FIN', 'SAL', 'PPL', 'OPS']).describe('Department code') },
    annotations: READ_ONLY,
  }, run(async ({ period, department }) => {
    const rep = await buildReport(sb, period, department);
    const st = rep.R.stmts[rep.code]; const prev = rep.prevR?.stmts[rep.code];
    return ok({
      data: where, statement_no: statementNumber(rep.R.period, rep.code), status: rep.state.status, approval: rep.state.status === 'Draft' && !rep.state.note ? undefined : rep.state, method: 'Chargeback',
      department: { code: rep.code, name: st.name, cost_center: st.cost_center, rooms: st.rooms },
      period: rep.R.period.label, total: cents(st.total_cents),
      previous: prev ? { period: rep.prevR.period.label, total: cents(prev.total_cents) } : null,
      lines: st.lines.map((l) => ({ charge: l.label, gl_account: l.gl, method: l.kind, quantity: l.qty, unit: l.unit,
        rate: l.rate, rate_version: l.rate_version, amount: cents(l.cents), split_basis: l.kind === 'allocated' ? l.basis : undefined,
        pool: l.pool_cents != null ? cents(l.pool_cents) : undefined, note: l.rate_note || l.qty_note })),
      by_month: rep.R.period.kind === 'quarter' ? st.by_month.map((m) => ({ month: m.month, amount: cents(m.cents) })) : undefined,
      insights: rep.insights.map((i) => ({ type: i.type, text: i.text, evidence: i.evidence })),
      checks: { passed: rep.checks.passed, total: rep.checks.total, all_passed: rep.checks.all_passed },
    });
  }));

  server.registerTool('finance_summary', {
    title: 'Finance summary',
    description: 'All departments for a period: total per department and cost center, the unassigned line, the overall total and how it reconciles, the shared pools, insights, and the automatic checks. Amounts are in dollars.',
    inputSchema: { period: PERIOD },
    annotations: READ_ONLY,
  }, run(async ({ period }) => {
    const rep = await buildReport(sb, period, 'ALL');
    const R = rep.R;
    const rows = [...R.depts.map((d) => R.stmts[d.code]), R.stmts.UNASSIGNED].map((st) => ({
      department: st.department, name: st.name, cost_center: st.cost_center, total: cents(st.total_cents),
      previous: rep.prevR ? cents(rep.prevR.stmts[st.department].total_cents) : undefined }));
    const sum = Object.values(R.stmts).reduce((s, st) => s + st.total_cents, 0);
    return ok({ data: where, period: R.period.label, total_cost: cents(R.total_cents), statements_add_up_to: cents(sum),
      reconciled: sum === R.total_cents, departments: rows,
      insights: rep.insights.map((i) => ({ type: i.type, text: i.text, evidence: i.evidence })),
      checks: { passed: rep.checks.passed, total: rep.checks.total, all_passed: rep.checks.all_passed } });
  }));

  server.registerTool('run_checks', {
    title: 'Run automatic checks',
    description: 'Recompute the period independently from raw readings, rates and bills and compare with the statements: reconciliation, rate versions, line math, double counting, complete splits of shared costs, and sources for every line.',
    inputSchema: { period: PERIOD },
    annotations: READ_ONLY,
  }, run(async ({ period }) => {
    const rep = await buildReport(sb, period, 'ALL');
    return ok({ data: where, period: rep.R.period.label, ...rep.checks });
  }));

  server.registerTool('build_statement_pdf', {
    title: 'Build a PDF',
    description: 'Create the PDF for one department statement, or the finance summary when department is ALL. Returns a link to the PDF.',
    inputSchema: { period: PERIOD, department: z.enum(['ENG', 'FIN', 'SAL', 'PPL', 'OPS', 'ALL']).describe('Department code, or ALL for the finance summary') },
    annotations: READ_ONLY,
  }, run(async ({ period, department }) => {
    const p = parsePeriod(period);
    const q = new URLSearchParams({ period: p.label, department });
    if (sb) q.set('sb', sb);
    const uri = `${SITE}/api/um-pdf?${q}`;
    const name = department === 'ALL' ? `finance-summary-${p.label}.pdf` : `${statementNumber(p, department)}.pdf`;
    return {
      content: [
        { type: 'text', text: JSON.stringify({ pdf: uri, file: name, data: where, note: NOTE }, null, 2) },
        { type: 'resource_link', uri, name, mimeType: 'application/pdf', description: department === 'ALL' ? `Finance summary, ${p.label}` : `Chargeback statement ${name}` },
      ],
    };
  }));

  if (!sb || readOnly) return server;

  // ---------------- Change tools (sandbox connections only) ----------------
  server.registerTool('set_rate', {
    title: 'Set a rate',
    description: 'Add a new version of a rate, effective from a date. The old version is kept. Metered and fixed charges take a dollar rate; depreciation takes a useful life in months. Bill-based charges (maintenance, insurance, gas) are set with set_bill instead.',
    inputSchema: {
      charge: z.enum(['power', 'cooling', 'network', 'ports', 'depreciation']).describe('Which charge'),
      rate: z.number().describe('Dollars per unit, or months of useful life for depreciation'),
      effective: z.string().describe('First day the rate applies, as YYYY-MM-01'),
    },
    annotations: CHANGE,
  }, run(async ({ charge, rate, effective }) => {
    if (!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(effective)) return fail('effective must be the first day of a month, like 2026-07-01.');
    if (effective < FIRST_DAY || effective > '2027-12-01') return fail(`effective must be between ${FIRST_DAY} and 2027-12-01.`);
    if (charge === 'depreciation' ? !(Number.isInteger(rate) && rate >= 12 && rate <= 240) : !(rate > 0 && rate <= 1000))
      return fail(charge === 'depreciation' ? 'Useful life must be a whole number of months between 12 and 240.' : 'Rate must be more than 0 and at most 1000.');
    const [cur] = await sql`SELECT label, unit, method, basis, gl_account, max(version) OVER () AS maxv FROM um_rates
      WHERE charge = ${charge} AND (sandbox = 'base' OR sandbox = ${S}) ORDER BY version DESC LIMIT 1`;
    await useSandbox(sb, 'set_rate', { charge, rate, effective });
    const version = Number(cur.maxv) + 1;
    await sql`INSERT INTO um_rates (sandbox, charge, label, unit, method, basis, rate, gl_account, effective, version, approved_by)
      VALUES (${sb}, ${charge}, ${cur.label}, ${cur.unit}, ${cur.method}, ${cur.basis}, ${rate}, ${cur.gl_account}, ${effective}, ${version}, ${APPROVER})`;
    return ok({ saved: { charge, label: cur.label, version, rate, unit: cur.unit, effective, approved_by: APPROVER },
      message: `${cur.label} version ${version} saved in your sandbox, effective ${effective}. Earlier versions are kept.` });
  }));

  server.registerTool('set_bill', {
    title: 'Set a bill to allocate',
    description: 'Set the total of a monthly bill that is split across departments: maintenance contracts, insurance or gas. Replaces that month\'s amount in your sandbox only.',
    inputSchema: {
      charge: z.enum(['maintenance', 'insurance', 'gas']).describe('Which bill'),
      period: z.string().describe('Month, like 2026-11'),
      amount: z.number().describe('Total for the month, in dollars'),
      note: z.string().max(120).optional().describe('Optional short note'),
    },
    annotations: CHANGE,
  }, run(async ({ charge, period, amount, note }) => {
    const p = parsePeriod(period);
    if (p.kind !== 'month') return fail('Bills are entered per month, like 2026-11.');
    if (!(amount >= 0 && amount <= 100000)) return fail('Amount must be between 0 and 100,000.');
    await useSandbox(sb, 'set_bill', { charge, period, amount });
    await sql`DELETE FROM um_bills WHERE sandbox = ${sb} AND charge = ${charge} AND period = ${p.label}`;
    await sql`INSERT INTO um_bills (sandbox, charge, period, amount, note) VALUES (${sb}, ${charge}, ${p.label}, ${amount}, ${note || 'Entered by visitor'})`;
    return ok({ saved: { charge, period: p.label, amount: num(amount) }, message: `${charge} bill for ${p.label} set to $${num(amount).toFixed(2)} in your sandbox.` });
  }));

  server.registerTool('assign_item', {
    title: 'Assign an item to a room',
    description: 'Assign a switch port or power outlet/circuit to a room (the room decides the department), or unassign it with room set to null. Infrastructure links stay in the server room.',
    inputSchema: {
      item: z.string().describe('Item id, for example access-sw-02:p25'),
      room: z.string().nullable().describe('Room id from list_departments, or null to unassign'),
    },
    annotations: CHANGE,
  }, run(async ({ item, room }) => {
    const [it] = await sql`SELECT id, label, infra, active FROM um_items WHERE id = ${item}`;
    if (!it) return fail(`No item "${item}". Use get_assignments to see item ids.`);
    if (it.infra) return fail('Infrastructure links stay in the server room and are covered by shared costs.');
    if (!it.active) return fail('That item is a spare and is not in use, so there is nothing to charge.');
    let r = null;
    if (room) { [r] = await sql`SELECT id, name, dept FROM um_rooms WHERE id = ${room}`; if (!r) return fail(`No room "${room}". Use list_departments to see room ids.`); }
    await useSandbox(sb, 'assign_item', { item, room });
    await sql`INSERT INTO um_assign (sandbox, item, room) VALUES (${sb}, ${item}, ${room})
      ON CONFLICT (sandbox, item) DO UPDATE SET room = excluded.room, changed_at = now()`;
    return ok({ saved: { item, label: it.label, room: r ? r.name : null, department: r ? (r.dept || 'shared') : null },
      message: r ? `${it.label} assigned to ${r.name} in your sandbox.` : `${it.label} is now unassigned in your sandbox.` });
  }));

  const ROLE = z.enum(['finance_approver', 'department_viewer']).describe('The simulated role you are acting as');
  server.registerTool('approve_statement', {
    title: 'Approve a statement',
    description: 'Approve one department statement. Only the finance_approver role can approve, and only when all automatic checks pass. If a rate, bill or assignment later changes the statement, the approval lapses and it returns to Draft.',
    inputSchema: { period: PERIOD, department: z.enum(['ENG', 'FIN', 'SAL', 'PPL', 'OPS']), acting_as: ROLE },
    annotations: CHANGE,
  }, run(async ({ period, department, acting_as }) => {
    const auditId = await useSandbox(sb, 'approve_statement', { period, department, acting_as });
    const rep = await buildReport(sb, period, department);
    let state;
    try { state = await approve(sb, rep, acting_as); } catch (e) { await refused(auditId, e); throw e; }
    return ok({ statement_no: statementNumber(rep.R.period, rep.code), ...state, total: cents(rep.R.stmts[rep.code].total_cents) });
  }));

  server.registerTool('post_statement', {
    title: 'Post a statement',
    description: 'Post an approved statement to the general ledger (simulated). Posting freezes a copy of the statement and adds a SHA-256 fingerprint; a posted statement never changes. Only the finance_approver role can post.',
    inputSchema: { period: PERIOD, department: z.enum(['ENG', 'FIN', 'SAL', 'PPL', 'OPS']), acting_as: ROLE },
    annotations: CHANGE,
  }, run(async ({ period, department, acting_as }) => {
    const auditId = await useSandbox(sb, 'post_statement', { period, department, acting_as });
    const rep = await buildReport(sb, period, department);
    let state;
    try { state = await post(sb, rep, acting_as); } catch (e) { await refused(auditId, e); throw e; }
    return ok({ statement_no: statementNumber(rep.R.period, rep.code), ...state, total: cents(rep.R.stmts[rep.code].total_cents) });
  }));

  server.registerTool('get_activity', {
    title: 'Get change history',
    description: 'The audit log of changes made in your sandbox, newest first.',
    inputSchema: {},
    annotations: READ_ONLY,
  }, run(async () => {
    const rows = await sql`SELECT ts, tool, args, outcome FROM um_audit WHERE sandbox = ${sb} ORDER BY id DESC LIMIT 100`;
    return ok({ changes: rows });
  }));

  server.registerTool('reset_sandbox', {
    title: 'Reset sandbox',
    description: 'Remove every change in your sandbox and return to the shared demo data.',
    inputSchema: {},
    annotations: { ...CHANGE, destructiveHint: true, idempotentHint: true },
  }, run(async () => {
    const [a] = await sql`SELECT count(*)::int AS n FROM um_rates WHERE sandbox = ${sb}`;
    const [b] = await sql`SELECT count(*)::int AS n FROM um_bills WHERE sandbox = ${sb}`;
    const [c] = await sql`SELECT count(*)::int AS n FROM um_assign WHERE sandbox = ${sb}`;
    await ensureStatementsTable();
    const [d] = await sql`SELECT count(*)::int AS n FROM um_statements WHERE sandbox = ${sb}`;
    await sql`DELETE FROM um_statements WHERE sandbox = ${sb}`;
    await sql`DELETE FROM um_rates WHERE sandbox = ${sb}`;
    await sql`DELETE FROM um_bills WHERE sandbox = ${sb}`;
    await sql`DELETE FROM um_assign WHERE sandbox = ${sb}`;
    await sql`DELETE FROM um_audit WHERE sandbox = ${sb}`;
    await sql`UPDATE um_sandboxes SET writes = 0, last_seen = now() WHERE id = ${sb}`;
    return ok({ removed: { rate_versions: a.n, bills: b.n, assignments: c.n, approvals_and_postings: d.n }, message: 'Sandbox reset to the shared demo data.' });
  }));

  return server;
}

export default async function handler(req, res) {
  // A plain browser visit gets a short description instead of a protocol error.
  if (req.method === 'GET' && !String(req.headers.accept || '').includes('text/event-stream')) {
    res.setHeader('Content-Type', 'application/json');
    return res.status(200).send(JSON.stringify({
      name: 'Intelligent Utilization Report (MCP server)',
      transport: 'Streamable HTTP, stateless. POST JSON-RPC to this URL.',
      built_for: 'Department chargeback from SNMP usage: rates, bills, statements, PDFs and automatic checks.',
      access: 'Read-only for outside clients. The web page adds change tools inside a per-visitor sandbox. Simulated demo data.',
      connect: 'claude mcp add --transport http utilization https://tj-product-decisions.vercel.app/api/mcp',
      try_it: 'https://tj-product-decisions.vercel.app/utilization-mcp/',
      read_tools: Object.entries(buildServer(null)._registeredTools).map(([name, t]) => ({ name, description: t.description })),
      change_tools_in_sandbox: Object.keys(buildServer('00000000-0000-4000-8000-000000000000')._registeredTools)
        .filter((n) => !buildServer(null)._registeredTools[n]),
    }, null, 2));
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Use POST. This server is stateless and has no event stream.' }, id: null });
  }
  // The sandbox comes from the X-Sandbox-Id header (the web page) or, read-only, from ?sb=...&ro=1
  // (used by the AI verifier, which reaches this server through the Claude API's MCP connector).
  const q = req.query || {};
  const raw = String(req.headers['x-sandbox-id'] || q.sb || '');
  const sb = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(raw) ? raw : null;
  const readOnly = !req.headers['x-sandbox-id'];
  const server = buildServer(sb, readOnly);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
}
