// Intelligent Utilization Report: cost engine and insights (files starting with "_" are not routes).
// All money is handled in whole cents. Pools are split with the largest-remainder method,
// so every split adds up exactly to the pool and every statement reconciles to the cent.
import { sql } from './_db.js';
import { parsePeriod, FIRST_DAY } from './_um.js';

export const COMMON_LABEL = 'common areas (lobby, kitchen)';
const ORDER = ['power', 'power_common', 'power_shared', 'cooling', 'network', 'network_common', 'network_shared',
  'ports', 'ports_common', 'ports_shared', 'maintenance', 'insurance', 'depreciation', 'gas'];

// Split `cents` across keys in proportion to weights; results sum exactly to `cents`.
export function allocate(cents, weights) {
  const keys = Object.keys(weights).filter((k) => weights[k] > 0);
  const total = keys.reduce((s, k) => s + weights[k], 0);
  const out = Object.fromEntries(Object.keys(weights).map((k) => [k, 0]));
  if (!total || !cents) return out;
  const raw = keys.map((k) => ({ k, v: (cents * weights[k]) / total }));
  raw.forEach((r) => { out[r.k] = Math.floor(r.v); });
  let left = cents - raw.reduce((s, r) => s + Math.floor(r.v), 0);
  raw.sort((a, b) => (b.v - Math.floor(b.v)) - (a.v - Math.floor(a.v)));
  for (let i = 0; left > 0; i = (i + 1) % raw.length, left--) out[raw[i].k] += 1;
  return out;
}

export function previousPeriod(p) {
  if (p.kind === 'month') {
    const [y, m] = p.label.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
    return d >= FIRST_DAY.slice(0, 7) ? d : null;
  }
  const [y, q] = [Number(p.label.slice(0, 4)), Number(p.label.slice(6))];
  const prev = q === 1 ? `${y - 1}-Q4` : `${y}-Q${q - 1}`;
  try { parsePeriod(prev); return prev; } catch { return null; }
}

// ---------- Load everything one period needs ----------
async function load(sb, p) {
  const S = sb || null;
  const [depts, rooms, devices, items, rates, bills, usage] = await Promise.all([
    sql`SELECT code, name, cost_center, headcount FROM um_departments ORDER BY code`,
    sql`SELECT id, name, dept, kind, sqft FROM um_rooms`,
    sql`SELECT id, value_usd::float AS value, purchased::text FROM um_devices`,
    sql`SELECT i.id, i.kind, i.label, i.active, i.infra,
        (CASE WHEN o.item IS NOT NULL THEN o.room ELSE i.room END) AS room
      FROM um_items i LEFT JOIN um_assign o ON o.item = i.id AND o.sandbox = ${S}`,
    sql`SELECT charge, label, unit, method, basis, rate::float AS rate, gl_account, effective::text, version, sandbox
      FROM um_rates WHERE sandbox = 'base' OR sandbox = ${S}`,
    sql`SELECT DISTINCT ON (period, charge) charge, period, amount::float AS amount, note, sandbox FROM um_bills
      WHERE (sandbox = 'base' OR sandbox = ${S}) AND period = ANY(${p.months}) ORDER BY period, charge, (sandbox = 'base'), id DESC`,
    sql`SELECT item, to_char(day, 'YYYY-MM') AS month, sum(kwh)::float AS kwh, sum(gb)::float AS gb, count(*)::int AS days
      FROM um_daily WHERE day BETWEEN ${p.start} AND ${p.end} GROUP BY item, month`,
  ]);
  return { depts, rooms, devices, items, rates, bills, usage };
}

// Rate in effect for a month: latest effective date on or before the 1st, then highest version.
export function rateFor(rates, charge, month) {
  const day = `${month}-01`;
  return rates.filter((r) => r.charge === charge && r.effective <= day)
    .sort((a, b) => (b.effective.localeCompare(a.effective)) || (b.version - a.version))[0];
}

// ---------- One month ----------
function computeMonth(month, D) {
  const roomById = Object.fromEntries(D.rooms.map((r) => [r.id, r]));
  const deptCodes = D.depts.map((d) => d.code);
  const R = (c) => rateFor(D.rates, c, month);
  const rate = { power: R('power'), cooling: R('cooling'), network: R('network'), ports: R('ports'), depreciation: R('depreciation') };
  const meta = Object.fromEntries(['maintenance', 'insurance', 'gas', 'depreciation', 'power', 'cooling', 'network', 'ports'].map((c) => [c, R(c)]));
  const use = Object.fromEntries(D.usage.filter((u) => u.month === month).map((u) => [u.item, u]));

  // Owner of each active item: a department, SHARED (server room) or UNASSIGNED. scope: direct | common | shared.
  const owned = [];
  for (const it of D.items) {
    if (!it.active) continue;
    const room = it.room ? roomById[it.room] : null;
    let owner, scope;
    if (!room) { owner = 'UNASSIGNED'; scope = 'direct'; }
    else if (room.kind === 'server') { owner = 'SHARED'; scope = 'shared'; }
    else { owner = room.dept; scope = room.kind === 'common' ? 'common' : 'direct'; }
    const u = use[it.id] || { kwh: 0, gb: 0, days: 0 };
    owned.push({ ...it, owner, scope, roomName: room?.name || 'Not assigned', kwh: it.kind === 'outlet' ? u.kwh : 0, gb: it.kind === 'port' && !it.infra ? u.gb : 0,
      port: it.kind === 'port' && !it.infra ? 1 : 0, days: u.days });
  }

  // Usage share: each department's own (direct + common) kWh and GB, weighted half and half.
  const K = {}, G = {};
  deptCodes.forEach((c) => { K[c] = 0; G[c] = 0; });
  owned.filter((o) => deptCodes.includes(o.owner)).forEach((o) => { K[o.owner] += o.kwh; G[o.owner] += o.gb; });
  const sk = Object.values(K).reduce((a, b) => a + b, 0), sg = Object.values(G).reduce((a, b) => a + b, 0);
  const share = Object.fromEntries(deptCodes.map((c) => [c, 0.5 * (sk ? K[c] / sk : 0) + 0.5 * (sg ? G[c] / sg : 0)]));

  const lines = Object.fromEntries([...deptCodes, 'UNASSIGNED'].map((c) => [c, {}]));
  const add = (owner, key, line) => { lines[owner][key] = line; };
  const itemSrc = (list, field, r) => list.map((o) => ({ item: o.id, label: o.label, room: o.roomName, qty: Math.round(o[field] * 100) / 100 }));

  // Metered and fixed charges: total cents first, then split exactly across owners by quantity.
  const metered = [
    { charge: 'power', field: 'kwh', unit: 'kWh' },
    { charge: 'network', field: 'gb', unit: 'GB' },
    { charge: 'ports', field: 'port', unit: 'ports' },
  ];
  const sharedPools = {};
  for (const m of metered) {
    const r = rate[m.charge];
    const groups = {};
    for (const o of owned) {
      if (!o[m.field]) continue;
      const key = o.owner === 'SHARED' ? 'SHARED' : `${o.owner}|${o.scope}`;
      (groups[key] ||= []).push(o);
    }
    // Quantities in whole hundredths (readings are recorded to 0.01), so sums are exact.
    const hund = Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.reduce((s, o) => s + Math.round(o[m.field] * 100), 0)]));
    const qty = Object.fromEntries(Object.entries(hund).map(([k, h]) => [k, h / 100]));
    const totalHund = Object.values(hund).reduce((a, b) => a + b, 0);
    const totalCents = Math.round(totalHund * r.rate);
    const split = allocate(totalCents, hund);
    for (const [k, list] of Object.entries(groups)) {
      if (k === 'SHARED') { sharedPools[m.charge] = { cents: split[k], qty: qty[k], unit: m.unit, rate: r, items: itemSrc(list, m.field) }; continue; }
      const [owner, scope] = k.split('|');
      const key = scope === 'common' ? `${m.charge}_common` : m.charge;
      add(owner, key, {
        key, charge: m.charge, kind: m.charge === 'ports' ? 'fixed' : 'metered',
        label: scope === 'common' ? `${r.label}, ${COMMON_LABEL}` : r.label,
        qty: Math.round(qty[k] * 100) / 100, unit: m.unit, rate: r.rate, rate_version: r.version, cents: split[k], gl: r.gl_account,
        basis: m.charge === 'ports' ? `${r.rate.toFixed(2)} per active port per month` : `Measured ${m.unit} × rate`,
        sources: { items: itemSrc(list, m.field) },
      });
    }
  }

  // Cooling: server room power × cooling rate, a shared pool.
  const srvHund = owned.filter((o) => o.owner === 'SHARED').reduce((s, o) => s + Math.round(o.kwh * 100), 0);
  const srvKwh = srvHund / 100;
  const coolCents = Math.round(srvHund * rate.cooling.rate);

  // Depreciation: each device's cost spread over its useful life; fully depreciated devices add nothing.
  const life = rate.depreciation.rate;
  const monthIdx = (s) => Number(s.slice(0, 4)) * 12 + Number(s.slice(5, 7)) - 1;
  const depDevices = D.devices.map((d) => {
    const age = monthIdx(month) - monthIdx(d.purchased);
    return { id: d.id, monthly: age >= 0 && age < life ? d.value / life : 0, age_months: age };
  });
  const depCents = Math.round(depDevices.reduce((s, d) => s + d.monthly, 0) * 100);

  // Bills for this month.
  const bill = (c) => D.bills.find((b) => b.charge === c && b.period === month);

  // Shared and allocated pools, split across departments.
  const pools = [];
  for (const [charge, pool] of Object.entries(sharedPools)) {
    pools.push({ key: `${charge}_shared`, charge, label: `${pool.rate.label}, shared server room`, cents: pool.cents, weights: share,
      basis: 'Usage share', gl: pool.rate.gl_account, rate_version: pool.rate.version,
      sources: { pool: `${Math.round(pool.qty * 100) / 100} ${pool.unit} in the server room × $${pool.rate.rate} (v${pool.rate.version})`, items: pool.items } });
  }
  pools.push({ key: 'cooling', charge: 'cooling', label: 'Cooling, shared server room', cents: coolCents, weights: share, basis: 'Usage share', gl: meta.cooling.gl_account,
    rate_version: rate.cooling.version, sources: { pool: `${Math.round(srvKwh * 100) / 100} server room kWh × $${rate.cooling.rate} (v${rate.cooling.version})` } });
  for (const c of ['maintenance', 'insurance']) {
    const b = bill(c);
    pools.push({ key: c, charge: c, label: meta[c].label, cents: Math.round((b?.amount || 0) * 100), weights: share, basis: 'Usage share', gl: meta[c].gl_account,
      sources: { bill: b ? { period: month, amount: b.amount, note: b.note, entered_in: b.sandbox === 'base' ? 'shared data' : 'your sandbox' } : null } });
  }
  pools.push({ key: 'depreciation', charge: 'depreciation', label: 'Depreciation', cents: depCents, weights: share, basis: 'Usage share', gl: meta.depreciation.gl_account,
    rate_version: rate.depreciation.version, sources: { pool: `Device cost ÷ ${life} months; devices older than that are fully depreciated`,
      devices: depDevices.map((d) => ({ device: d.id, monthly: Math.round(d.monthly * 100) / 100, age_months: d.age_months })) } });
  // Gas by floor area: own rooms (lobby and kitchen count for Operations), server room area by usage share.
  const srv = D.rooms.find((r) => r.kind === 'server');
  const area = Object.fromEntries(deptCodes.map((c) => [c, D.rooms.filter((r) => r.dept === c).reduce((s, r) => s + r.sqft, 0) + (srv ? srv.sqft * share[c] : 0)]));
  const gb = bill('gas');
  pools.push({ key: 'gas', charge: 'gas', label: meta.gas.label, cents: Math.round((gb?.amount || 0) * 100), weights: area, basis: 'Floor area', gl: meta.gas.gl_account,
    sources: { bill: gb ? { period: month, amount: gb.amount, note: gb.note, entered_in: gb.sandbox === 'base' ? 'shared data' : 'your sandbox' } : null,
      area_sqft: Object.fromEntries(Object.entries(area).map(([k, v]) => [k, Math.round(v)])) } });

  for (const pl of pools) {
    const split = allocate(pl.cents, pl.weights);
    const wsum = Object.values(pl.weights).reduce((a, b) => a + b, 0);
    for (const c of deptCodes) {
      if (!split[c]) continue;
      const pct = wsum ? pl.weights[c] / wsum : 0;
      add(c, pl.key, { key: pl.key, charge: pl.charge, kind: 'allocated', label: pl.label, qty: Math.round(pct * 10000) / 100, unit: '% share',
        rate: null, rate_version: pl.rate_version, cents: split[c], gl: pl.gl, basis: pl.basis, pool_cents: pl.cents, sources: pl.sources });
    }
  }

  const totalCost = Object.values(lines).reduce((s, l) => s + Object.values(l).reduce((a, x) => a + x.cents, 0), 0);
  return { month, lines, share, area, pools: pools.map((p) => ({ key: p.key, label: p.label, cents: p.cents, basis: p.basis })), totalCost,
    rates_used: Object.fromEntries(Object.entries(meta).map(([k, v]) => [k, { version: v.version, rate: v.rate, effective: v.effective, sandbox: v.sandbox !== 'base' }])) };
}

// ---------- A whole period (month or quarter) ----------
export async function computePeriod(sb, period) {
  const p = typeof period === 'string' ? parsePeriod(period) : period;
  const D = await load(sb, p);
  const months = p.months.filter((m) => D.usage.some((u) => u.month === m));
  const per = months.map((m) => computeMonth(m, D));
  const codes = [...D.depts.map((d) => d.code), 'UNASSIGNED'];
  const stmts = {};
  for (const c of codes) {
    const agg = {};
    for (const pm of per) for (const l of Object.values(pm.lines[c])) {
      const a = (agg[l.key] ||= { ...l, cents: 0, qty: 0, pool_cents: l.pool_cents != null ? 0 : null, rates: new Set(), versions: new Set(), months: [] });
      a.cents += l.cents; if (a.pool_cents != null) a.pool_cents += l.pool_cents || 0; a.qty += l.kind === 'allocated' ? 0 : l.qty; if (l.rate != null) a.rates.add(l.rate); if (l.rate_version != null) a.versions.add(l.rate_version);
      a.months.push({ month: pm.month, qty: l.qty, rate: l.rate, cents: l.cents });
    }
    const lines = Object.values(agg).map((a) => {
      const r = [...a.rates];
      const out = { ...a, qty: a.kind === 'allocated' ? (a.months.length === 1 ? a.months[0].qty : null) : Math.round(a.qty * 100) / 100,
        rate: a.kind === 'allocated' ? null : r.length === 1 ? r[0] : null, rate_note: r.length > 1 ? 'Rate changed during the period; see monthly detail' : undefined };
      out.rate_version = a.versions.size === 1 ? [...a.versions][0] : null;
      if (a.unit === 'ports' && a.months.length > 1) out.unit = 'port-months';
      delete out.rates; delete out.versions;
      if (a.kind === 'allocated' && a.months.length > 1) out.qty_note = a.months.map((m) => `${m.month}: ${m.qty}%`).join(', ');
      return out;
    }).sort((x, y) => ORDER.indexOf(x.key) - ORDER.indexOf(y.key));
    const dept = D.depts.find((d) => d.code === c);
    stmts[c] = {
      department: c, name: dept?.name || 'Unassigned items', cost_center: dept?.cost_center || null,
      rooms: D.rooms.filter((r) => r.dept === c).map((r) => r.name),
      lines, total_cents: lines.reduce((s, l) => s + l.cents, 0),
      by_month: per.map((pm) => ({ month: pm.month, cents: Object.values(pm.lines[c]).reduce((s, l) => s + l.cents, 0) })),
    };
  }
  return { period: p, months, per, stmts, depts: D.depts, rooms: D.rooms, items: D.items,
    total_cents: per.reduce((s, pm) => s + pm.totalCost, 0) };
}

// Periods of different length (a quarter with only some months of data) are compared per month.
export function compare(R, prevR) {
  const a = R.months.length, b = prevR.months.length;
  return { perMonth: a !== b, f: (c) => (a !== b ? c / a : c), g: (c) => (a !== b ? c / b : c), note: a !== b ? ` (per month; ${R.period.label} has ${a} month${a > 1 ? 's' : ''} of data so far)` : '' };
}

// ---------- Insights (rule-based, every one tied to the data behind it) ----------
const pct = (a, b) => (b ? Math.round(((a - b) / b) * 100) : null);
const usd = (c) => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dayFmt = (d) => new Date(d + 'T00:00:00Z').toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

export async function insightsFor(sb, R, code, prevR) {
  const st = R.stmts[code];
  const out = [];
  const S = sb || null;
  const mine = R.items.filter((i) => i.active && R.rooms.find((r) => r.id === i.room)?.dept === code && !i.infra);
  const ids = mine.map((i) => i.id);

  // 1. Unusual days: a reading at least 1.8× the item's normal level for that kind of day.
  if (ids.length) {
    const base = new Date(R.period.start + 'T00:00:00Z'); base.setUTCDate(base.getUTCDate() - 28);
    const rows = await sql`SELECT item, day::text, kwh::float AS kwh, gb::float AS gb FROM um_daily
      WHERE item = ANY(${ids}) AND day BETWEEN ${base.toISOString().slice(0, 10)} AND ${R.period.end} ORDER BY item, day`;
    const by = {}; rows.forEach((r) => (by[r.item] ||= []).push(r));
    const flagged = [];
    for (const [id, list] of Object.entries(by)) {
      const it = mine.find((i) => i.id === id); const f = it.kind === 'outlet' ? 'kwh' : 'gb';
      const wk = (d) => { const x = new Date(d + 'T00:00:00Z').getUTCDay(); return x === 0 || x === 6; };
      const before = list.filter((r) => r.day < R.period.start);
      const med = (arr) => { const s = arr.map((r) => r[f]).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
      const norm = { we: med(before.filter((r) => wk(r.day))), wd: med(before.filter((r) => !wk(r.day))) };
      const days = list.filter((r) => r.day >= R.period.start && norm[wk(r.day) ? 'we' : 'wd'] > 0
        && r[f] >= 1.8 * norm[wk(r.day) ? 'we' : 'wd'] && r[f] - norm[wk(r.day) ? 'we' : 'wd'] >= (f === 'kwh' ? 3 : 5));
      if (days.length) flagged.push({ it, f, days, normal: norm.wd });
    }
    flagged.sort((a, b) => b.days.length - a.days.length);
    for (const g of flagged.slice(0, 2)) {
      const xs = g.days.map((d) => d[g.f] / g.normal), lo = Math.min(...xs).toFixed(1), hi = Math.max(...xs).toFixed(1);
      const unit = g.f === 'kwh' ? 'kWh' : 'GB';
      out.push({ type: 'unusual', priority: 1,
        text: `${g.it.label} used ${lo === hi ? `${hi}×` : `${lo}× to ${hi}×`} its normal ${Math.round(g.normal * 10) / 10} ${unit} a day on ${g.days.length} day${g.days.length > 1 ? 's' : ''} (${g.days.slice(0, 5).map((d) => dayFmt(d.day)).join(', ')}${g.days.length > 5 ? ', …' : ''}). Normal is the median weekday of the 28 days before the period.`,
        evidence: { item: g.it.id, normal_weekday: Math.round(g.normal * 10) / 10, unit: g.f === 'kwh' ? 'kWh/day' : 'GB/day', days: g.days.map((d) => ({ day: d.day, value: d[g.f] })) } });
    }
  }

  // 2. Growth by room: usage per day up 25% or more against the previous period.
  if (prevR && ids.length) {
    const [cur, prev] = await Promise.all([
      sql`SELECT item, sum(kwh)::float AS kwh, sum(gb)::float AS gb, count(DISTINCT day)::int AS n FROM um_daily WHERE item = ANY(${ids}) AND day BETWEEN ${R.period.start} AND ${R.period.end} GROUP BY item`,
      sql`SELECT item, sum(kwh)::float AS kwh, sum(gb)::float AS gb, count(DISTINCT day)::int AS n FROM um_daily WHERE item = ANY(${ids}) AND day BETWEEN ${prevR.period.start} AND ${prevR.period.end} GROUP BY item`,
    ]);
    const roll = (rows) => { const o = {}; rows.forEach((r) => { const it = mine.find((i) => i.id === r.item); const k = `${it.room}|${it.kind}`;
      const x = (o[k] ||= { v: 0, n: r.n, items: [] }); x.v += it.kind === 'outlet' ? r.kwh : r.gb; x.items.push(it); }); return o; };
    const a = roll(cur), b = roll(prev);
    const growth = [];
    for (const [k, x] of Object.entries(a)) {
      const y = b[k]; if (!y || !y.v) continue;
      const ch = pct(x.v / x.n, y.v / y.n);
      const [room, kind] = k.split('|');
      if (ch >= 25 && x.v / x.n - y.v / y.n >= (kind === 'outlet' ? 2 : 3)) growth.push({ room, kind, ch, x, y });
    }
    growth.sort((p, q) => q.ch - p.ch);
    for (const g of growth.slice(0, 2)) {
      const roomName = R.rooms.find((r) => r.id === g.room)?.name || g.room;
      const what = g.kind === 'outlet' ? 'power use' : 'network traffic';
      const which = g.kind === 'port' ? ` (${g.x.items.map((i) => i.label.replace(/^access-sw-02 /, '')).join(', ')})` : '';
      out.push({ type: 'growth', priority: 2, text: `${roomName} ${what} is up ${g.ch}% per day compared with ${prevR.period.label}${which}.`,
        evidence: { room: g.room, kind: g.kind, per_day_now: Math.round((g.x.v / g.x.n) * 10) / 10, per_day_before: Math.round((g.y.v / g.y.n) * 10) / 10, unit: g.kind === 'outlet' ? 'kWh' : 'GB' } });
    }
  }

  // 3. Change in the total against the previous period, and the line that moved most.
  if (prevR) {
    const before = prevR.stmts[code]; const k = compare(R, prevR);
    const now = Math.round(k.f(st.total_cents)), was = Math.round(k.g(before.total_cents));
    const ch = pct(now, was);
    if (ch != null && Math.abs(ch) >= 3) {
      const moves = st.lines.map((l) => ({ l, d: Math.round(k.f(l.cents) - k.g(before.lines.find((x) => x.key === l.key)?.cents || 0)) })).sort((p, q) => Math.abs(q.d) - Math.abs(p.d));
      const m = moves[0];
      out.push({ type: 'change', priority: 3, text: `${k.perMonth ? 'Average per month' : 'Total'} is ${ch > 0 ? 'up' : 'down'} ${Math.abs(ch)}% from ${prevR.period.label} (${usd(was)} to ${usd(now)})${k.note}. The biggest move is ${m.l.label} (${m.d > 0 ? '+' : '−'}${usd(Math.abs(m.d))}).`,
        evidence: { previous_cents: before.total_cents, current_cents: st.total_cents, line: m.l.key, line_change_cents: m.d } });
    }
  }

  // 4. Biggest driver.
  if (st.total_cents > 0) {
    const top = [...st.lines].sort((p, q) => q.cents - p.cents)[0];
    out.push({ type: 'driver', priority: 4, text: `${top.label} is the largest charge: ${usd(top.cents)}, ${Math.round((top.cents / st.total_cents) * 100)}% of the total.`,
      evidence: { line: top.key, cents: top.cents, total_cents: st.total_cents } });
  }

  // 5. Suggestion: shared server room costs are a big part of a small department's bill.
  const sharedC = st.lines.filter((l) => /_shared$|^cooling$/.test(l.key)).reduce((s, l) => s + l.cents, 0);
  if (st.total_cents && sharedC / st.total_cents >= 0.25) {
    out.push({ type: 'suggestion', priority: 5, text: `Shared server room power and cooling make up ${Math.round((sharedC / st.total_cents) * 100)}% of this bill. Lowering server room load (or its cooling) would reduce it.`,
      evidence: { shared_cents: sharedC, total_cents: st.total_cents } });
  }
  return out.sort((a, b) => a.priority - b.priority).slice(0, 4);
}

export function financeInsights(R, prevR) {
  const out = [];
  const un = R.stmts.UNASSIGNED;
  if (un.total_cents > 0) {
    const items = un.lines.flatMap((l) => l.sources?.items || []);
    const uniq = [...new Map(items.map((i) => [i.item, i])).values()];
    out.push({ type: 'unassigned', text: `${uniq.length} active item${uniq.length > 1 ? 's are' : ' is'} not assigned to anyone, so ${usd(un.total_cents)} goes to the unassigned line. Assign ${uniq.length > 1 ? 'them' : 'it'} to recover the cost.`,
      evidence: { items: uniq.map((i) => i.item), cents: un.total_cents } });
  }
  if (prevR) {
    const k = compare(R, prevR);
    const moves = R.depts.map((d) => ({ d, now: k.f(R.stmts[d.code].total_cents), before: k.g(prevR.stmts[d.code].total_cents) }))
      .map((x) => ({ ...x, ch: pct(x.now, x.before) })).filter((x) => x.ch != null).sort((a, b) => Math.abs(b.ch) - Math.abs(a.ch));
    if (moves[0] && Math.abs(moves[0].ch) >= 5) out.push({ type: 'change', text: `${moves[0].d.name} moved the most: ${moves[0].ch > 0 ? 'up' : 'down'} ${Math.abs(moves[0].ch)}% from ${prevR.period.label}${k.perMonth ? ', per month' : ''}.`,
      evidence: { department: moves[0].d.code, previous_cents: moves[0].before, current_cents: moves[0].now } });
    const now = Math.round(k.f(R.total_cents)), was = Math.round(k.g(prevR.total_cents));
    const ch = pct(now, was);
    out.push({ type: 'total', text: `${k.perMonth ? 'Average cost per month' : 'Total cost'} is ${ch >= 0 ? 'up' : 'down'} ${Math.abs(ch)}% from ${prevR.period.label} (${usd(was)} to ${usd(now)})${k.note}.`, evidence: { previous_cents: prevR.total_cents, current_cents: R.total_cents, per_month: k.perMonth } });
  }
  const top = R.depts.map((d) => ({ d, c: R.stmts[d.code].total_cents })).sort((a, b) => b.c - a.c)[0];
  if (top && R.total_cents) out.push({ type: 'driver', text: `${top.d.name} carries the largest share: ${usd(top.c)}, ${Math.round((top.c / R.total_cents) * 100)}% of total cost.`, evidence: { department: top.d.code, cents: top.c } });
  return out;
}

export function statementNumber(period, code) { return `UR-${period.label.replace('-', '')}-${code}`; }
export { usd };
