// Intelligent Utilization Report: automatic checks (files starting with "_" are not routes).
// Independent of the engine on purpose: totals are recomputed here from raw readings, rates and bills
// with separate queries, then compared with what the engine produced.
import { sql } from './_db.js';

const usd = (c) => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Independent rate lookup, done in SQL rather than with the engine's helper.
async function ratesForMonth(sb, month) {
  const rows = await sql`SELECT DISTINCT ON (charge) charge, rate::float AS rate, version FROM um_rates
    WHERE (sandbox = 'base' OR sandbox = ${sb || null}) AND effective <= ${month + '-01'}::date
    ORDER BY charge, effective DESC, version DESC`;
  return Object.fromEntries(rows.map((r) => [r.charge, r]));
}

export async function runChecks(sb, R) {
  const S = sb || null;
  const checks = [];
  const push = (name, passed, detail) => checks.push({ name, passed, detail });
  const codes = Object.keys(R.stmts);

  // Per month: independent totals straight from the raw data.
  let reconOk = true, rateOk = true, mathOk = true, countOk = true; const reconDetail = [], rateDetail = [], mathDetail = [], countDetail = [];
  for (const pm of R.per) {
    const m = pm.month;
    const start = `${m}-01`; const end = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).toISOString().slice(0, 10);
    const rates = await ratesForMonth(sb, m);
    const [raw] = await sql`SELECT
        COALESCE(sum(d.kwh) FILTER (WHERE i.kind = 'outlet'), 0)::float AS kwh,
        COALESCE(sum(d.kwh) FILTER (WHERE i.kind = 'outlet'
          AND (CASE WHEN o.item IS NOT NULL THEN o.room ELSE i.room END) = 'server-room'), 0)::float AS srv_kwh,
        COALESCE(sum(d.gb) FILTER (WHERE i.kind = 'port' AND NOT i.infra), 0)::float AS gb
      FROM um_daily d JOIN um_items i ON i.id = d.item
      LEFT JOIN um_assign o ON o.item = i.id AND o.sandbox = ${S}
      WHERE i.active AND d.day BETWEEN ${start} AND ${end}`;
    const [ports] = await sql`SELECT count(*)::int AS n FROM um_items WHERE kind = 'port' AND active AND NOT infra`;
    const bills = await sql`SELECT DISTINCT ON (charge) charge, amount::float AS amount FROM um_bills
      WHERE (sandbox = 'base' OR sandbox = ${S}) AND period = ${m} ORDER BY charge, (sandbox = 'base'), id DESC`;
    const devs = await sql`SELECT value_usd::float AS v, purchased FROM um_devices`;
    const life = rates.depreciation.rate;
    const mi = (d) => d.getUTCFullYear() * 12 + d.getUTCMonth();
    const now = mi(new Date(start + 'T00:00:00Z'));
    const dep = devs.reduce((s, d) => { const age = now - mi(new Date(d.purchased)); return s + (age >= 0 && age < life ? d.v / life : 0); }, 0);
    // Readings are exact decimals (numeric); work in whole hundredths so the sums are exact.
    const H = (x) => Math.round(x * 100);
    const expected = Math.round(H(raw.kwh) * rates.power.rate) + Math.round(H(raw.srv_kwh) * rates.cooling.rate)
      + Math.round(H(raw.gb) * rates.network.rate) + Math.round(ports.n * 100 * rates.ports.rate)
      + bills.reduce((s, b) => s + Math.round(b.amount * 100), 0) + Math.round(dep * 100);
    const billed = codes.reduce((s, c) => s + Object.values(pm.lines[c]).reduce((a, l) => a + l.cents, 0), 0);
    if (expected !== billed) { reconOk = false; reconDetail.push(`${m}: raw data gives ${usd(expected)}, statements add up to ${usd(billed)}`); }
    else reconDetail.push(`${m}: ${usd(billed)} both ways`);

    // Rates used by the engine match the independent lookup.
    for (const [c, r] of Object.entries(pm.rates_used)) {
      if (!rates[c] || rates[c].version !== r.version) { rateOk = false; rateDetail.push(`${m} ${c}: engine used v${r.version}, rate card says v${rates[c]?.version}`); }
    }

    // Line math: quantity × rate matches the amount (within one cent per line).
    for (const c of codes) for (const l of Object.values(pm.lines[c])) {
      if (l.kind === 'allocated') continue;
      const exp = l.qty * l.rate * 100;
      if (Math.abs(exp - l.cents) > 1.01) { mathOk = false; mathDetail.push(`${m} ${c} ${l.label}: ${l.qty} × ${l.rate} ≠ ${usd(l.cents)}`); }
    }

    // Each metered item counted exactly once.
    const seen = {};
    for (const c of codes) for (const l of Object.values(pm.lines[c])) for (const it of (l.sources?.items || [])) {
      if (l.kind === 'allocated') continue;
      const k = `${l.charge}|${it.item}`; seen[k] = (seen[k] || 0) + 1;
    }
    const dup = Object.entries(seen).filter(([, n]) => n > 1);
    if (dup.length) { countOk = false; countDetail.push(`${m}: ${dup.map(([k]) => k).join(', ')} counted more than once`); }
  }
  push('Statements reconcile to raw usage, rates and bills', reconOk, reconDetail.join('; '));
  push('Every line uses the rate in effect that month', rateOk, rateOk ? 'All rate versions match the rate card' : rateDetail.join('; '));
  push('Quantity × rate = amount on every metered line', mathOk, mathOk ? 'All metered and fixed lines check out' : mathDetail.join('; '));
  push('No port or circuit is charged twice', countOk, countOk ? 'Each item appears once per charge' : countDetail.join('; '));

  // Every allocated pool is split completely (shares add to 100%, cents add to the pool).
  let poolOk = true; const poolDetail = [];
  for (const pm of R.per) for (const p of pm.pools) {
    const sum = codes.reduce((s, c) => s + (pm.lines[c][p.key]?.cents || 0), 0);
    if (sum !== p.cents) { poolOk = false; poolDetail.push(`${pm.month} ${p.label}: pool ${usd(p.cents)}, split ${usd(sum)}`); }
  }
  push('Shared costs are split completely', poolOk, poolOk ? 'Every pool adds up to the cent' : poolDetail.join('; '));

  // Every line traces to its sources.
  const missing = [];
  for (const c of codes) for (const l of R.stmts[c].lines) {
    const s = l.sources || {};
    if (!(s.items?.length || s.pool || s.bill || s.devices)) missing.push(`${c} ${l.label}`);
  }
  push('Every line traces to its sources', !missing.length, missing.length ? `No sources: ${missing.join(', ')}` : 'Readings, bills or device records behind every line');

  return { passed: checks.filter((c) => c.passed).length, total: checks.length, all_passed: checks.every((c) => c.passed), checks };
}
