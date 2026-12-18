// Intelligent Utilization Report using MCP: the MCP server.
// Streamable HTTP, stateless: every request builds a fresh server, which suits serverless functions.
// Step 1: read-only tools over the simulated site. All data is SIMULATED.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { sql } from './_db.js';
import { init, parsePeriod, FIRST_DAY, LAST_DAY } from './_um.js';

export const config = { maxDuration: 60 };

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const NOTE = 'Simulated demo data for a fictional office site.';

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify({ ...data, note: NOTE }, null, 2) }] });
const fail = (msg) => ({ isError: true, content: [{ type: 'text', text: msg }] });
const num = (x, d = 2) => Math.round(Number(x) * 10 ** d) / 10 ** d;

// Wrap each tool so database setup runs first and errors come back as tool errors, not crashes.
const run = (fn) => async (args) => {
  try { await init(); return await fn(args || {}); } catch (e) { return fail(e.message || String(e)); }
};

function buildServer() {
  const server = new McpServer({ name: 'utilization-report', version: '0.1.0' }, {
    instructions: 'Department chargeback for a simulated office site, built from SNMP readings (power per outlet or circuit, traffic per switch port). '
      + `Data covers ${FIRST_DAY.slice(0, 7)} to ${LAST_DAY.slice(0, 7)}. Periods look like 2026-11 or 2026-Q3. All tools are read-only.`,
  });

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
    inputSchema: {
      department: z.string().optional().describe('Department code: ENG, FIN, SAL, PPL or OPS'),
      unassigned_only: z.boolean().optional().describe('Only active items with no room assigned'),
    },
    annotations: READ_ONLY,
  }, run(async ({ department, unassigned_only }) => {
    let rows = await sql`SELECT i.id, i.kind, i.device, i.label, i.active, i.infra, i.note, i.room, r.name AS room_name, r.dept, r.kind AS room_kind
      FROM um_items i LEFT JOIN um_rooms r ON r.id = i.room ORDER BY i.device, i.id`;
    if (department) rows = rows.filter((r) => r.dept === department.toUpperCase());
    if (unassigned_only) rows = rows.filter((r) => r.active && !r.room);
    return ok({
      count: rows.length,
      items: rows.map((r) => ({
        id: r.id, kind: r.kind === 'port' ? 'switch port' : 'power outlet/circuit', label: r.label, active: r.active,
        room: r.room_name || null, department: r.dept || (r.room_kind === 'server' ? 'shared (split by usage)' : null),
        infrastructure: r.infra || undefined, note: r.note || undefined,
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
    const rows = await sql`SELECT DISTINCT ON (charge) charge, label, unit, method, basis, rate, gl_account, effective::text, version, approved_by
      FROM um_rates WHERE sandbox = 'base' AND effective <= ${day} ORDER BY charge, effective DESC, version DESC`;
    return ok({ as_of: day, rates: rows.map((r) => ({ ...r, rate: r.rate == null ? null : Number(r.rate) })) });
  }));

  server.registerTool('list_bills', {
    title: 'List bills to allocate',
    description: 'Monthly bills that are split across departments instead of metered: maintenance contracts, insurance and gas.',
    inputSchema: { period: z.string().describe('Month (2026-11) or quarter (2026-Q3)') },
    annotations: READ_ONLY,
  }, run(async ({ period }) => {
    const p = parsePeriod(period);
    const rows = await sql`SELECT charge, period, amount, note FROM um_bills WHERE sandbox = 'base' AND period = ANY(${p.months}) ORDER BY period, charge`;
    return ok({ period: p.label, bills: rows.map((r) => ({ ...r, amount: num(r.amount) })), total: num(rows.reduce((s, r) => s + Number(r.amount), 0)) });
  }));

  server.registerTool('get_usage', {
    title: 'Get usage',
    description: 'Measured usage for a period: kWh from power outlets or circuits and GB from switch ports, rolled up from daily readings. Filter by department, room or one item. Group by item (default) or by day.',
    inputSchema: {
      period: z.string().describe('Month (2026-11) or quarter (2026-Q3)'),
      department: z.string().optional().describe('Department code: ENG, FIN, SAL, PPL or OPS'),
      room: z.string().optional().describe('Room id, for example kitchen or server-room'),
      item: z.string().optional().describe('One item id, for example pdu-floor1:o8 or access-sw-02:p7'),
      group_by: z.enum(['item', 'day']).optional().describe('item (default) or day'),
    },
    annotations: READ_ONLY,
  }, run(async ({ period, department, room, item, group_by = 'item' }) => {
    const p = parsePeriod(period);
    const dept = department ? department.toUpperCase() : null;
    const rows = await sql`SELECT d.item, i.kind, i.label, i.infra, i.room, r.name AS room_name, r.dept,
        sum(d.kwh)::float AS kwh, sum(d.gb)::float AS gb, count(*)::int AS days
      FROM um_daily d JOIN um_items i ON i.id = d.item LEFT JOIN um_rooms r ON r.id = i.room
      WHERE d.day BETWEEN ${p.start} AND ${p.end}
        AND (${dept}::text IS NULL OR r.dept = ${dept})
        AND (${room || null}::text IS NULL OR i.room = ${room || null})
        AND (${item || null}::text IS NULL OR d.item = ${item || null})
      GROUP BY d.item, i.kind, i.label, i.infra, i.room, r.name, r.dept ORDER BY d.item`;
    if (!rows.length) return fail('No readings match that filter. Check the department code, room id or item id with list_departments or get_assignments.');
    const totals = { kwh: num(rows.reduce((s, r) => s + r.kwh, 0), 1), gb: num(rows.reduce((s, r) => s + r.gb, 0), 1) };
    const base = { period: p.label, from: p.start, to: p.end, filter: { department: dept, room: room || null, item: item || null }, totals };
    if (group_by === 'day') {
      const ids = rows.map((r) => r.item);
      const daily = await sql`SELECT day::text, sum(kwh)::float AS kwh, sum(gb)::float AS gb FROM um_daily
        WHERE day BETWEEN ${p.start} AND ${p.end} AND item = ANY(${ids}) GROUP BY day ORDER BY day`;
      return ok({ ...base, by_day: daily.map((d) => ({ day: d.day, kwh: num(d.kwh, 1), gb: num(d.gb, 1) })), source: `um_daily, ${ids.length} items` });
    }
    return ok({
      ...base,
      by_item: rows.map((r) => ({
        item: r.item, label: r.label, room: r.room_name || 'not assigned', department: r.dept || (r.room === 'server-room' ? 'shared' : null),
        kwh: r.kind === 'outlet' ? num(r.kwh, 1) : undefined, gb: r.kind === 'port' ? num(r.gb, 1) : undefined,
        infrastructure: r.infra || undefined, days_of_readings: r.days,
      })),
      source: 'Daily readings in um_daily (rolled up from hourly SNMP polls)',
    });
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
      access: 'Read-only. Simulated demo data.',
      connect: 'claude mcp add --transport http utilization https://tj-product-decisions.vercel.app/api/mcp',
    }, null, 2));
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Use POST. This server is stateless and has no event stream.' }, id: null });
  }
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
}
