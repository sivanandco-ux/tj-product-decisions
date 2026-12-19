// Intelligent Utilization Report: AI verifier.
// POST { period, department, sb? }. Claude reviews one statement by calling this site's MCP server itself
// (Claude API MCP connector), read-only, over the visitor's sandbox data. Spend is capped per day across all visitors.
import Anthropic from '@anthropic-ai/sdk';
import { sql } from './_db.js';
import { init, parsePeriod } from './_um.js';

export const config = { maxDuration: 300 };

const SITE = 'https://tj-product-decisions.vercel.app';
const MODEL = 'claude-opus-5-5';
const DAILY_CAP_CENTS = 500;       // $5 a day across all visitors
const RESERVE_CENTS = 60;          // held before each run, then replaced by the actual cost
const PER_SANDBOX_PER_DAY = 3;
// Priced conservatively (above Claude Opus 5.5's $4 / $20 per million tokens) so a fallback model is still covered.
const PRICE = { input: 5 / 1e6, output: 25 / 1e6, cache_read: 0.5 / 1e6, cache_write: 6.25 / 1e6 };
const TOOLS = ['preview_statement', 'run_checks', 'get_usage', 'get_assignments', 'get_rate_card', 'get_rate_history', 'list_bills', 'list_departments', 'finance_summary'];
const DEPTS = { ENG: 'Engineering', FIN: 'Finance', SAL: 'Sales', PPL: 'People', OPS: 'Operations' };

const SYSTEM = `You are an independent reviewer of internal IT chargeback statements. The statements are built from SNMP readings (kWh per power circuit, GB per switch port), a versioned rate card and monthly bills. All data is simulated demo data.

Your job is to judge whether one statement is correct and fair, using only the tools. Another program already ran arithmetic checks; you are the second pair of eyes. Work like an auditor:
1. Read the statement with preview_statement.
2. Recompute the metered lines yourself: get the department's usage with get_usage and the rates in effect with get_rate_card (as_of the first day of each month in the period; for a quarter, check get_rate_history for changes). Compare quantities and quantity × rate with the statement.
3. Count the department's active ports with get_assignments and compare with the Active ports lines.
4. Check each insight against the data. For a claim about specific days or growth, look at get_usage grouped by day, or compare with the previous period.
5. Look for anything unfair or odd in the assignments: items in the wrong department, common areas (lobby, kitchen) not charged to Operations, or unassigned items. Use get_assignments.
6. For allocated lines (shared server room, cooling, maintenance, insurance, depreciation, gas) you cannot recompute the exact shares without every department; check that pools match list_bills and that the share looks plausible.
7. Call run_checks once and note the result.

Be efficient: about 6 to 12 tool calls. Do not invent numbers; every finding must point to what a tool returned. Small differences of a cent or two from rounding are fine.

Finish with one fenced \`\`\`json block and nothing after it, shaped like:
{"verdict": "pass" | "pass_with_warnings" | "fail",
 "summary": "one or two plain sentences",
 "findings": [{"severity": "ok" | "warning" | "problem", "topic": "short name", "detail": "what you found, with the numbers", "evidence": "which tool results show it"}]}
Use "problem" only for a wrong amount, a wrong rate, a double charge or a false insight. Use "warning" for something a person should look at before approving.`;

const ok = (res, code, body) => { res.setHeader('Cache-Control', 'no-store'); return res.status(code).json(body); };

function costCents(usage) {
  const parts = usage?.iterations?.length ? usage.iterations : [usage || {}];
  let d = 0;
  for (const u of parts) {
    d += (u.input_tokens || 0) * PRICE.input + (u.output_tokens || 0) * PRICE.output
      + (u.cache_read_input_tokens || 0) * PRICE.cache_read + (u.cache_creation_input_tokens || 0) * PRICE.cache_write;
  }
  return Math.ceil(d * 100);
}

export function ownClaudePrompt(period, dept) {
  return `Using the utilization MCP server, verify the ${DEPTS[dept] || dept} chargeback statement for ${period}. `
    + 'Read it with preview_statement, recompute the metered lines from get_usage and get_rate_card, count active ports with get_assignments, '
    + 'check each insight against the daily data, look for anything unfair in the assignments, and run run_checks. '
    + 'Then give a verdict (pass, pass with warnings, or fail) with each finding and the numbers behind it.';
}

export default async function handler(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return ok(res, 405, { error: 'Use POST.' }); }
  const body = typeof req.body === 'object' && req.body ? req.body : {};
  const raw = String(body.sb || '');
  const sb = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(raw) ? raw : null;
  const dept = String(body.department || '').toUpperCase();
  let p;
  try { p = parsePeriod(body.period); } catch (e) { return ok(res, 400, { error: e.message }); }
  if (!DEPTS[dept]) return ok(res, 400, { error: 'Choose one department to verify (ENG, FIN, SAL, PPL or OPS).' });
  const prompt = ownClaudePrompt(p.label, dept);
  if (!process.env.ANTHROPIC_API_KEY) return ok(res, 503, { error: 'AI verification is not configured on this site.', own_claude_prompt: prompt });

  await init();
  await sql`CREATE TABLE IF NOT EXISTS um_ai_spend (day date PRIMARY KEY, cents int NOT NULL DEFAULT 0, runs int NOT NULL DEFAULT 0)`;
  await sql`CREATE TABLE IF NOT EXISTS um_verifications (id serial PRIMARY KEY, ts timestamptz NOT NULL DEFAULT now(), sandbox text,
    period text, department text, verdict text, summary text, findings jsonb, tool_calls int, cost_cents int, model text)`;

  // Per-sandbox limit, then reserve against the daily cap in one atomic statement.
  const key = sb || 'none';
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM um_verifications WHERE sandbox = ${key} AND ts > now() - interval '1 day'`;
  if (n >= PER_SANDBOX_PER_DAY) return ok(res, 429, { error: `This sandbox has used its ${PER_SANDBOX_PER_DAY} AI verifications for today. You can still verify with your own Claude.`, own_claude_prompt: prompt });
  const day = new Date().toISOString().slice(0, 10);
  const held = await sql`INSERT INTO um_ai_spend (day, cents, runs) VALUES (${day}, ${RESERVE_CENTS}, 1)
    ON CONFLICT (day) DO UPDATE SET cents = um_ai_spend.cents + ${RESERVE_CENTS}, runs = um_ai_spend.runs + 1
    WHERE um_ai_spend.cents + ${RESERVE_CENTS} <= ${DAILY_CAP_CENTS} RETURNING cents`;
  if (!held.length) return ok(res, 429, { error: "Today's AI verification budget for this demo is used up. Try again tomorrow, or verify with your own Claude.", own_claude_prompt: prompt });

  // Record the run now, so failed runs also count toward the per-sandbox limit.
  const [{ id: runId }] = await sql`INSERT INTO um_verifications (sandbox, period, department, verdict, model)
    VALUES (${key}, ${p.label}, ${dept}, 'running', ${MODEL}) RETURNING id`;
  const mcpUrl = `${SITE}/api/mcp${sb ? `?sb=${sb}` : ''}`;
  const client = new Anthropic({ timeout: 280_000, maxRetries: 1 });
  const messages = [{ role: 'user', content: `Verify the ${DEPTS[dept]} (${dept}) chargeback statement for ${p.label}.` }];
  const trace = []; let usage = { iterations: [] }; let final; let spent = 0; let model = MODEL;
  try {
    for (let turn = 0; turn < 4; turn++) {
      const stream = client.beta.messages.stream({
        model: MODEL, max_tokens: 12000,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'medium' },
        system: SYSTEM,
        betas: ['mcp-client-2025-11-20', 'server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        mcp_servers: [{ type: 'url', url: mcpUrl, name: 'utilization' }],
        tools: [{ type: 'mcp_toolset', mcp_server_name: 'utilization', default_config: { enabled: false },
          configs: Object.fromEntries(TOOLS.map((t) => [t, { enabled: true }])) }],
        messages,
      });
      const msg = await stream.finalMessage();
      model = msg.model || model;
      usage.iterations.push(...(msg.usage?.iterations?.length ? msg.usage.iterations : [msg.usage]));
      for (const b of msg.content) {
        if (b.type === 'mcp_tool_use') trace.push({ id: b.id, tool: b.name, input: b.input });
        if (b.type === 'mcp_tool_result') { const t = trace.find((x) => x.id === b.tool_use_id); if (t) t.error = !!b.is_error; }
      }
      if (msg.stop_reason === 'pause_turn') { messages.push({ role: 'assistant', content: msg.content }); continue; }
      final = msg; break;
    }
    spent = costCents(usage);
    if (!final) throw new Error('The review took too many steps and was stopped.');
    if (final.stop_reason === 'refusal') throw new Error('Claude declined to complete this review.');
    if (final.stop_reason === 'max_tokens') throw new Error('The review was cut off before it finished.');
    const text = final.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    const m = [...text.matchAll(/```json\s*([\s\S]*?)```/g)].pop();
    let report;
    try { report = JSON.parse(m ? m[1] : text); } catch { throw new Error('The review came back in an unexpected format.'); }
    const verdict = ['pass', 'pass_with_warnings', 'fail'].includes(report.verdict) ? report.verdict : 'pass_with_warnings';
    const findings = Array.isArray(report.findings) ? report.findings.slice(0, 20).map((f) => ({
      severity: ['ok', 'warning', 'problem'].includes(f.severity) ? f.severity : 'warning',
      topic: String(f.topic || '').slice(0, 80), detail: String(f.detail || '').slice(0, 600), evidence: String(f.evidence || '').slice(0, 300) })) : [];
    await sql`UPDATE um_verifications SET verdict = ${verdict}, summary = ${String(report.summary || '').slice(0, 600)},
      findings = ${JSON.stringify(findings)}, tool_calls = ${trace.length}, cost_cents = ${spent}, model = ${model} WHERE id = ${runId}`;
    if (sb) await sql`INSERT INTO um_audit (sandbox, tool, args, outcome) VALUES (${sb}, 'ai_review', ${JSON.stringify({ period: p.label, department: dept, tool_calls: trace.length })},
      ${`${verdict}, ${findings.filter((f) => f.severity !== 'ok').length} findings to review, $${(spent / 100).toFixed(2)}`})`.catch(() => {});
    return ok(res, 200, { period: p.label, department: dept, verdict, summary: report.summary || '', findings,
      tool_calls: trace.map(({ tool, input, error }) => ({ tool, input, error })), cost_usd: spent / 100, model, own_claude_prompt: prompt });
  } catch (e) {
    spent = spent || costCents(usage);
    await sql`UPDATE um_verifications SET verdict = 'error', summary = ${String(e.message || '').slice(0, 300)}, tool_calls = ${trace.length}, cost_cents = ${spent} WHERE id = ${runId}`.catch(() => {});
    const status = e instanceof Anthropic.RateLimitError ? 429 : e instanceof Anthropic.APIError ? 502 : 500;
    return ok(res, status, { error: e.message || 'The AI review failed.', tool_calls: trace.map(({ tool, input }) => ({ tool, input })), own_claude_prompt: prompt });
  } finally {
    // Replace the reservation with the actual cost.
    await sql`UPDATE um_ai_spend SET cents = GREATEST(0, cents - ${RESERVE_CENTS} + ${spent}) WHERE day = ${day}`;
  }
}
