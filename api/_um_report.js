// Intelligent Utilization Report: assembles a statement or finance summary (files starting with "_" are not routes).
import { sql } from './_db.js';
import { init, parsePeriod } from './_um.js';
import { computePeriod, previousPeriod, insightsFor, financeInsights } from './_um_engine.js';
import { runChecks } from './_um_checks.js';
import { getRow, stateFor, contentHash } from './_um_post.js';

export const DEPT_CODES = ['ENG', 'FIN', 'SAL', 'PPL', 'OPS'];

export async function buildReport(sb, period, department) {
  await init();
  const p = parsePeriod(period);
  const code = department ? String(department).toUpperCase() : 'ALL';
  if (code !== 'ALL' && !DEPT_CODES.includes(code)) throw new Error('Department must be ENG, FIN, SAL, PPL, OPS, or ALL for the finance summary.');
  // A posted statement is frozen: serve the stored copy, never a recomputation.
  const row = code !== 'ALL' ? await getRow(sb, p.label, code) : null;
  if (row?.status === 'posted') return { ...row.report, state: stateFor(row) };
  const prevLabel = previousPeriod(p);
  const [R, prevR] = await Promise.all([computePeriod(sb, p), prevLabel ? computePeriod(sb, prevLabel) : null]);
  const checks = await runChecks(sb, R);
  if (code === 'ALL') return { kind: 'finance', R, prevR, checks, insights: financeInsights(R, prevR) };
  const insights = await insightsFor(sb, R, code, prevR);
  // Daily kWh on the department's own circuits, for the chart.
  const ids = R.items.filter((i) => i.active && R.rooms.find((r) => r.id === i.room)?.dept === code && i.kind === 'outlet').map((i) => i.id);
  const daily = ids.length ? await sql`SELECT day::text, sum(kwh)::float AS kwh FROM um_daily
    WHERE item = ANY(${ids}) AND day BETWEEN ${R.period.start} AND ${R.period.end} GROUP BY day ORDER BY day` : [];
  return { kind: 'statement', code, R, prevR, checks, insights, daily, state: stateFor(row, contentHash(R, code)) };
}
