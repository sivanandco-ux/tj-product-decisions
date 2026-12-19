// Intelligent Utilization Report using MCP: data layer (files starting with "_" are not routes).
// Everything here is SIMULATED demo data for a fictional office site.
// Tables are prefixed um_. The site is seeded once; bumping SEED_VERSION reseeds it.
import { sql } from './_db.js';

export const SEED_VERSION = '3';
export const MAX_WRITES = 300; // per sandbox
export const SANDBOX_DAYS = 7;
export const FIRST_DAY = '2025-12-01';
export const LAST_DAY = '2026-11-30';

// ---------- The simulated site ----------
export const DEPARTMENTS = [
  { code: 'ENG', name: 'Engineering', cost_center: 'CC-1100', headcount: 40 },
  { code: 'FIN', name: 'Finance', cost_center: 'CC-1200', headcount: 12 },
  { code: 'SAL', name: 'Sales', cost_center: 'CC-1300', headcount: 25 },
  { code: 'PPL', name: 'People', cost_center: 'CC-1400', headcount: 8 },
  { code: 'OPS', name: 'Operations', cost_center: 'CC-1500', headcount: 10 },
];

// kind: office | conference | common (charged to Operations) | server (split by usage)
export const ROOMS = [
  { id: 'eng-office', name: 'Engineering office', dept: 'ENG', kind: 'office', sqft: 3200 },
  { id: 'eng-lab', name: 'Engineering lab', dept: 'ENG', kind: 'office', sqft: 800 },
  { id: 'fin-office', name: 'Finance office', dept: 'FIN', kind: 'office', sqft: 1100 },
  { id: 'sal-office', name: 'Sales office', dept: 'SAL', kind: 'office', sqft: 2000 },
  { id: 'ppl-office', name: 'People office', dept: 'PPL', kind: 'office', sqft: 800 },
  { id: 'ops-office', name: 'Operations office', dept: 'OPS', kind: 'office', sqft: 900 },
  { id: 'conf-a', name: 'Conference room A', dept: 'SAL', kind: 'conference', sqft: 300 },
  { id: 'conf-b', name: 'Conference room B', dept: 'ENG', kind: 'conference', sqft: 300 },
  { id: 'lobby', name: 'Lobby', dept: 'OPS', kind: 'common', sqft: 600 },
  { id: 'kitchen', name: 'Kitchen', dept: 'OPS', kind: 'common', sqft: 500 },
  { id: 'server-room', name: 'Server room', dept: null, kind: 'server', sqft: 250 },
];

// eos = vendor end-of-support date (simulated).
export const DEVICES = [
  { id: 'edge-rtr-01', name: 'edge-rtr-01', type: 'Router', vendor: 'Cisco', model: 'ISR 4331', room: 'server-room', purchased: '2019-03-15', value: 4800, maint: 620, eos: '2027-09-30' },
  { id: 'core-sw-01', name: 'core-sw-01', type: 'Core switch', vendor: 'Cisco', model: 'Catalyst 9200L', room: 'server-room', purchased: '2021-06-01', value: 6200, maint: 780, eos: '2029-06-30' },
  { id: 'access-sw-02', name: 'access-sw-02', type: 'Access switch', vendor: 'Aruba', model: '2930F', room: 'server-room', purchased: '2018-10-01', value: 3100, maint: 410, eos: '2027-03-31' },
  { id: 'ups-a', name: 'ups-a', type: 'UPS', vendor: 'APC', model: 'SRT 5000', room: 'server-room', purchased: '2020-02-10', value: 3900, maint: 450, eos: '2028-12-31' },
  { id: 'ups-b', name: 'ups-b', type: 'UPS', vendor: 'Eaton', model: '9PX', room: 'server-room', purchased: '2022-08-20', value: 3400, maint: 380, eos: '2030-08-31' },
  { id: 'pdu-rack1', name: 'pdu-rack1', type: 'Rack PDU', vendor: 'Raritan', model: 'PX3', room: 'server-room', purchased: '2021-06-01', value: 1500, maint: 120, eos: '2031-06-30' },
  { id: 'pdu-floor1', name: 'pdu-floor1', type: 'Floor power meter', vendor: 'Raritan', model: 'BCM2', room: 'server-room', purchased: '2022-01-15', value: 2200, maint: 160, eos: '2032-01-31' },
  { id: 'app-srv-01', name: 'app-srv-01', type: 'Server', vendor: 'Dell', model: 'PowerEdge R650', room: 'server-room', purchased: '2022-03-01', value: 9800, maint: 1100, eos: '2029-03-31' },
  { id: 'iot-gw-03', name: 'iot-gw-03', type: 'IoT gateway', vendor: 'Moxa', model: 'MGate 5105', room: 'server-room', purchased: '2017-05-01', value: 900, maint: 90, eos: '2026-12-31' },
];

// Metered items: switch ports (GB) and power outlets or circuits (kWh).
// room null + active = unassigned. infra = infrastructure link, not billed for traffic.
// base = typical weekday usage per day; wkend = weekend factor.
function buildItems() {
  const items = [];
  const port = (dev, n, room, base, opts = {}) => items.push({
    id: `${dev}:p${n}`, kind: 'port', device: dev, label: `${dev} port ${n}`, room,
    active: opts.active ?? true, infra: !!opts.infra, base, wkend: opts.wkend ?? 0.25, note: opts.note || null,
  });
  const outlet = (dev, n, room, base, label, opts = {}) => items.push({
    id: `${dev}:o${n}`, kind: 'outlet', device: dev, label: `${dev} ${label}`, room,
    active: opts.active ?? true, infra: false, base, wkend: opts.wkend ?? 0.3, note: opts.note || null,
  });
  // Core switch: uplinks and server links (infrastructure).
  ['edge-rtr-01 uplink', 'access-sw-02 uplink', 'app-srv-01 link', 'iot-gw-03 link'].forEach((n, i) =>
    port('core-sw-01', i + 1, 'server-room', [180, 150, 95, 2][i], { infra: true, wkend: 0.5, note: n }));
  // Access switch: 24 ports.
  const plan = [
    ['eng-office', 8], ['eng-office', 8], ['eng-office', 8], ['eng-office', 8], ['eng-office', 8], ['eng-office', 8],
    ['eng-lab', 10], ['eng-lab', 10], ['eng-lab', 10],
    ['fin-office', 3], ['fin-office', 3], ['fin-office', 3],
    ['sal-office', 5], ['sal-office', 5], ['sal-office', 5], ['sal-office', 5],
    ['ppl-office', 2], ['ppl-office', 2],
    ['ops-office', 3], ['ops-office', 3],
    ['lobby', 6], ['kitchen', 1], ['conf-a', 2], ['conf-b', 3],
  ];
  plan.forEach(([room, gb], i) => port('access-sw-02', i + 1, room, gb, {
    note: { 21: 'Lobby Wi-Fi access point', 22: 'Kitchen display', 23: 'Conference A video system', 24: 'Conference B video system' }[i + 1],
  }));
  // Two more ports patched in but never assigned, and two spare (inactive) ports.
  port('access-sw-02', 25, null, 1.5, { note: 'Patched, not assigned' });
  port('access-sw-02', 26, null, 1.2, { note: 'Patched, not assigned' });
  port('access-sw-02', 27, null, 0, { active: false, note: 'Spare' });
  port('access-sw-02', 28, null, 0, { active: false, note: 'Spare' });
  // Rack PDU outlets (server room, kWh per day, flat around the clock).
  [['edge-rtr-01', 1.3], ['core-sw-01', 3.4], ['access-sw-02', 2.6], ['app-srv-01', 9.8], ['iot-gw-03', 0.3], ['ups-a', 1.1], ['ups-b', 0.9]]
    .forEach(([d, k], i) => outlet('pdu-rack1', i + 1, 'server-room', k, `outlet ${i + 1} (${d})`, { wkend: 1 }));
  outlet('pdu-rack1', 8, null, 0, 'outlet 8 (spare)', { active: false });
  // Floor power meter circuits.
  [
    ['eng-office', 62, 'circuit 1 (Engineering desks)'],
    ['eng-lab', 30, 'circuit 2 (Engineering lab)'],
    ['fin-office', 18, 'circuit 3 (Finance desks)'],
    ['sal-office', 34, 'circuit 4 (Sales desks)'],
    ['ppl-office', 12, 'circuit 5 (People desks)'],
    ['ops-office', 15, 'circuit 6 (Operations desks)'],
    ['lobby', 8, 'circuit 7 (Lobby displays and badge readers)', 0.8],
    ['kitchen', 22, 'circuit 8 (Kitchen fridge and coffee)', 0.7],
    ['kitchen', 9, 'circuit 9 (Kitchen dishwasher)'],
    ['conf-a', 4, 'circuit 10 (Conference A)'],
    ['conf-b', 5, 'circuit 11 (Conference B)'],
    [null, 6, 'circuit 12 (new circuit)'],
  ].forEach(([room, k, label, wk], i) => outlet('pdu-floor1', i + 1, room, k, label, { wkend: wk ?? 0.3 }));
  return items;
}
export const ITEMS = buildItems();

// Rate card version 1 (simulated, approved by a simulated finance role).
export const RATES_V1 = [
  { charge: 'power', label: 'Power', unit: 'kWh', method: 'metered', basis: 'kWh drawn by each outlet or circuit', rate: 0.18, gl: '6410' },
  { charge: 'cooling', label: 'Cooling', unit: 'server room kWh', method: 'metered', basis: 'Server room power × cooling rate, split by usage share', rate: 0.09, gl: '6415' },
  { charge: 'network', label: 'Network traffic', unit: 'GB', method: 'metered', basis: 'GB on each assigned switch port', rate: 0.02, gl: '6420' },
  { charge: 'ports', label: 'Active ports', unit: 'port per month', method: 'fixed', basis: 'Each active port assigned to the department', rate: 3.0, gl: '6425' },
  { charge: 'maintenance', label: 'Maintenance contracts', unit: 'monthly bill', method: 'allocated', basis: 'Usage share', rate: null, gl: '6430' },
  { charge: 'insurance', label: 'Insurance', unit: 'monthly bill', method: 'allocated', basis: 'Equipment value, by usage share', rate: null, gl: '6440' },
  { charge: 'depreciation', label: 'Depreciation', unit: 'months of useful life', method: 'allocated', basis: 'Device cost ÷ useful life, by usage share', rate: 60, gl: '6450' },
  { charge: 'gas', label: 'Gas (heating)', unit: 'monthly bill', method: 'allocated', basis: 'Floor area', rate: null, gl: '6460' },
];

// ---------- Deterministic pseudo-random numbers ----------
function hash(str) { let h = 2166136261; for (const c of str) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function rand(key) { let t = hash(key) + 0x6d2b79f5; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }

export function days() {
  const out = []; const d = new Date(FIRST_DAY + 'T00:00:00Z'); const end = new Date(LAST_DAY + 'T00:00:00Z');
  for (; d <= end; d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  return out;
}

// Daily usage for one item. Built-in stories the insights should find:
//  - Engineering lab circuit and lab ports grow ~40% from May 2026 (lab expansion).
//  - Lab ports (access-sw-02 ports 7-9) up another ~38% in November 2026.
//  - Kitchen circuit 8 draws about 2x on four days in November 2026.
//  - Server room and kitchen loads rise in summer (cooling and fridges).
export function usageFor(item, day) {
  if (!item.active || item.base === 0) return 0;
  const dt = new Date(day + 'T00:00:00Z');
  const dow = dt.getUTCDay(); const month = day.slice(0, 7); const m = dt.getUTCMonth() + 1;
  let v = item.base * ((dow === 0 || dow === 6) ? item.wkend : 1);
  v *= 0.9 + rand(item.id + day) * 0.2;
  if (item.room === 'server-room' && item.kind === 'outlet') v *= (m >= 6 && m <= 9) ? 1.08 : 1;
  if (item.room === 'kitchen' && item.kind === 'outlet') v *= (m >= 6 && m <= 9) ? 1.12 : 1;
  if (item.room === 'eng-lab' && month >= '2026-05') v *= 1.4;
  if (item.room === 'eng-lab' && item.kind === 'port' && month === '2026-11') v *= 1.38;
  if (item.id === 'pdu-floor1:o8' && ['2026-11-05', '2026-11-12', '2026-11-19', '2026-11-26'].includes(day)) v *= 2;
  if (month === '2025-12' && dt.getUTCDate() >= 24 && item.kind === 'outlet' && item.room !== 'server-room') v *= 0.4; // holiday shutdown
  return Math.round(v * 100) / 100;
}

// Monthly bills to allocate (simulated).
export function seedBills() {
  const out = [];
  const maintMonthly = Math.round(DEVICES.reduce((s, d) => s + d.maint, 0) / 12 * 100) / 100;
  const gas = { '01': 920, '02': 860, '03': 700, '04': 520, '05': 380, '06': 260, '07': 240, '08': 250, '09': 330, '10': 520, '11': 740, '12': 900 };
  for (const p of months()) {
    out.push({ charge: 'maintenance', period: p, amount: maintMonthly, note: 'Vendor support contracts (sum of annual contracts ÷ 12)' });
    out.push({ charge: 'insurance', period: p, amount: 420, note: 'Equipment insurance premium' });
    out.push({ charge: 'gas', period: p, amount: gas[p.slice(5)], note: 'Gas utility bill (heating)' });
  }
  return out;
}

export function months() {
  const out = []; let y = 2025, m = 12;
  for (let i = 0; i < 12; i++) { out.push(`${y}-${String(m).padStart(2, '0')}`); m++; if (m > 12) { m = 1; y++; } }
  return out;
}

// ---------- Schema and one-time seed ----------
let ready;
export const init = () => (ready ??= (async () => {
  await sql`CREATE TABLE IF NOT EXISTS um_meta (k text PRIMARY KEY, v text NOT NULL)`;
  // Per-visitor sandboxes: changes live here and never touch the shared base data.
  await sql`CREATE TABLE IF NOT EXISTS um_sandboxes (id text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(),
    last_seen timestamptz NOT NULL DEFAULT now(), writes int NOT NULL DEFAULT 0)`;
  await sql`CREATE TABLE IF NOT EXISTS um_assign (sandbox text NOT NULL, item text NOT NULL, room text,
    changed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (sandbox, item))`;
  await sql`CREATE TABLE IF NOT EXISTS um_audit (id serial PRIMARY KEY, sandbox text, ts timestamptz NOT NULL DEFAULT now(),
    tool text NOT NULL, args jsonb, outcome text)`;
  const [row] = await sql`SELECT v FROM um_meta WHERE k = 'seed'`;
  if (row?.v === SEED_VERSION) return;
  // Take a lock so two cold starts don't seed at the same time.
  const [lock] = await sql`SELECT pg_try_advisory_lock(424201) AS ok`;
  if (!lock.ok) { await new Promise((r) => setTimeout(r, 4000)); return; }
  try {
    await sql`DROP TABLE IF EXISTS um_daily, um_items, um_devices, um_rooms, um_departments, um_rates, um_bills`;
    await sql`CREATE TABLE um_departments (code text PRIMARY KEY, name text NOT NULL, cost_center text NOT NULL, headcount int NOT NULL)`;
    await sql`CREATE TABLE um_rooms (id text PRIMARY KEY, name text NOT NULL, dept text, kind text NOT NULL, sqft int NOT NULL)`;
    await sql`CREATE TABLE um_devices (id text PRIMARY KEY, name text, type text, vendor text, model text, room text,
      purchased date, value_usd numeric, maint_annual_usd numeric, eos date)`;
    await sql`CREATE TABLE um_items (id text PRIMARY KEY, kind text NOT NULL, device text NOT NULL, label text NOT NULL,
      room text, active boolean NOT NULL, infra boolean NOT NULL, note text)`;
    await sql`CREATE TABLE um_daily (day date NOT NULL, item text NOT NULL, kwh numeric(10,2) NOT NULL DEFAULT 0, gb numeric(10,2) NOT NULL DEFAULT 0,
      PRIMARY KEY (item, day))`;
    await sql`CREATE TABLE um_rates (id serial PRIMARY KEY, sandbox text NOT NULL DEFAULT 'base', charge text NOT NULL, label text NOT NULL,
      unit text NOT NULL, method text NOT NULL, basis text NOT NULL, rate numeric, gl_account text NOT NULL,
      effective date NOT NULL, version int NOT NULL, approved_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`;
    await sql`CREATE TABLE um_bills (id serial PRIMARY KEY, sandbox text NOT NULL DEFAULT 'base', charge text NOT NULL,
      period text NOT NULL, amount numeric NOT NULL, note text, created_at timestamptz NOT NULL DEFAULT now())`;

    for (const d of DEPARTMENTS) await sql`INSERT INTO um_departments VALUES (${d.code}, ${d.name}, ${d.cost_center}, ${d.headcount})`;
    for (const r of ROOMS) await sql`INSERT INTO um_rooms VALUES (${r.id}, ${r.name}, ${r.dept}, ${r.kind}, ${r.sqft})`;
    for (const d of DEVICES) await sql`INSERT INTO um_devices VALUES (${d.id}, ${d.name}, ${d.type}, ${d.vendor}, ${d.model}, ${d.room},
      ${d.purchased}, ${d.value}, ${d.maint}, ${d.eos})`;
    for (const i of ITEMS) await sql`INSERT INTO um_items VALUES (${i.id}, ${i.kind}, ${i.device}, ${i.label}, ${i.room}, ${i.active}, ${i.infra}, ${i.note})`;
    for (const r of RATES_V1) await sql`INSERT INTO um_rates (charge, label, unit, method, basis, rate, gl_account, effective, version, approved_by)
      VALUES (${r.charge}, ${r.label}, ${r.unit}, ${r.method}, ${r.basis}, ${r.rate}, ${r.gl}, ${FIRST_DAY}, 1, 'Finance approver (simulated)')`;
    for (const b of seedBills()) await sql`INSERT INTO um_bills (charge, period, amount, note) VALUES (${b.charge}, ${b.period}, ${b.amount}, ${b.note})`;

    // Daily usage, inserted a month at a time.
    const all = days();
    for (const m of months()) {
      const D = [], I = [], K = [], G = [];
      for (const day of all.filter((x) => x.startsWith(m))) for (const it of ITEMS) {
        if (!it.active) continue;
        const v = usageFor(it, day);
        D.push(day); I.push(it.id); K.push(it.kind === 'outlet' ? v : 0); G.push(it.kind === 'port' ? v : 0);
      }
      await sql`INSERT INTO um_daily (day, item, kwh, gb)
        SELECT * FROM unnest(${D}::date[], ${I}::text[], ${K}::numeric[], ${G}::numeric[])`;
    }
    await sql`INSERT INTO um_meta VALUES ('seed', ${SEED_VERSION}) ON CONFLICT (k) DO UPDATE SET v = excluded.v`;
  } finally {
    await sql`SELECT pg_advisory_unlock(424201)`;
  }
})().catch((e) => { ready = undefined; throw e; }));

// ---------- Periods ----------
// "2026-11" (month) or "2026-Q3" (quarter). Returns { label, start, end, months }.
export function parsePeriod(p) {
  const s = String(p || '').trim();
  let mm = s.match(/^(\d{4})-(0[1-9]|1[0-2])$/);
  if (mm) {
    const start = `${s}-01`; const end = new Date(Date.UTC(+mm[1], +mm[2], 0)).toISOString().slice(0, 10);
    return check({ label: s, kind: 'month', start, end, months: [s] });
  }
  mm = s.match(/^(\d{4})-Q([1-4])$/i);
  if (mm) {
    const y = +mm[1], q = +mm[2];
    const ms = [0, 1, 2].map((i) => `${y}-${String((q - 1) * 3 + 1 + i).padStart(2, '0')}`);
    const end = new Date(Date.UTC(y, q * 3, 0)).toISOString().slice(0, 10);
    return check({ label: `${y}-Q${q}`, kind: 'quarter', start: `${ms[0]}-01`, end, months: ms });
  }
  throw new Error(`Period must look like 2026-11 (month) or 2026-Q3 (quarter). Got "${s}".`);
  function check(r) {
    if (r.end < FIRST_DAY || r.start > LAST_DAY) throw new Error(`No data for ${r.label}. Data covers ${FIRST_DAY.slice(0, 7)} to ${LAST_DAY.slice(0, 7)}.`);
    return r;
  }
}
