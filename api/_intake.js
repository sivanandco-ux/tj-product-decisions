// AI Request Intake: shared database, AI calls and code checks.
// Files starting with "_" are not routes.
import { neon } from '@neondatabase/serverless';
import Anthropic from '@anthropic-ai/sdk';
import { createHash } from 'node:crypto';
import { SEED } from './_intake_seed.js';

export const sql = neon(process.env.DATABASE_URL);
export const MODEL = process.env.INTAKE_MODEL || 'claude-sonnet-5-5';

export const DEPTS = ['Sales', 'Marketing', 'Finance', 'HR', 'Legal', 'Operations', 'Supply Chain', 'IT', 'Customer Support', 'Engineering'];
export const CATEGORIES = ['Drafting and writing', 'Search and answers', 'Summarizing documents', 'Data entry and forms', 'Reports and analysis', 'Request triage and routing', 'Scheduling and coordination', 'Other'];
export const URGENCY = ['Low', 'Medium', 'High', 'Critical'];
export const STATUSES = ['New', 'In review', 'Needs info', 'Planned', 'Done'];
export const FREQUENCY = ['Daily', 'Weekly', 'Monthly', 'Occasionally'];

export const ticket = (id) => `REQ-${String(id).padStart(4, '0')}`;

let ready;
export const init = () => (ready ??= (async () => {
  await sql`CREATE TABLE IF NOT EXISTS intake_requests (
    id serial PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    name text NOT NULL, employee_id text NOT NULL, email text NOT NULL, department text NOT NULL,
    title text NOT NULL, description text NOT NULL,
    frequency text, hours_per_week numeric, self_urgency text NOT NULL,
    images jsonb NOT NULL DEFAULT '[]',
    status text NOT NULL DEFAULT 'New', notes text NOT NULL DEFAULT '',
    ai jsonb, related int[] NOT NULL DEFAULT '{}', net text)`;
  await sql`CREATE TABLE IF NOT EXISTS intake_logs (
    id serial PRIMARY KEY, ts timestamptz NOT NULL DEFAULT now(),
    event text NOT NULL, ok boolean NOT NULL DEFAULT true,
    request_id int, detail text, net text)`;
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM intake_requests`;
  if (n === 0) await seed();
})().catch((e) => { ready = undefined; throw e; }));

async function seed() {
  // Insert in order so ids are 1..N, then link the related groups.
  for (const r of SEED) {
    await sql`INSERT INTO intake_requests (created_at, name, employee_id, email, department, title, description,
      frequency, hours_per_week, self_urgency, status, notes, ai)
      VALUES (now() - ${r.daysAgo + ' days'}::interval, ${r.name}, ${r.employeeId}, ${r.email}, ${r.department},
      ${r.title}, ${r.description}, ${r.frequency}, ${r.hours}, ${r.urgency}, ${r.status}, ${r.notes || ''},
      ${JSON.stringify(r.ai)}::jsonb)`;
  }
  const groups = {};
  SEED.forEach((r, i) => { if (r.group) (groups[r.group] ??= []).push(i + 1); });
  for (const ids of Object.values(groups)) {
    for (const id of ids) await sql`UPDATE intake_requests SET related = ${ids.filter((x) => x !== id)} WHERE id = ${id}`;
  }
  await log('seeded', true, null, `${SEED.length} sample requests`);
}

export async function log(event, ok, requestId, detail, net = null) {
  try {
    await sql`INSERT INTO intake_logs (event, ok, request_id, detail, net)
      VALUES (${event}, ${ok}, ${requestId}, ${detail ? String(detail).slice(0, 2000) : null}, ${net})`;
  } catch (e) { console.error('intake log failed', e); }
}

// A salted one-way hash of the visitor's network, used only for rate limits.
export function netHash(req) {
  const ip = String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || 'local').trim();
  return createHash('sha256').update(`intake|${process.env.STATS_KEY || 'tj'}|${ip}`).digest('hex').slice(0, 24);
}

// Public demo limits so one visitor can't run up the AI bill.
export async function overLimit(net, event, perHour) {
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM intake_logs WHERE net = ${net} AND event = ${event} AND ts > now() - interval '1 hour'`;
  if (n >= perHour) return 'You have reached the demo limit for this hour. Please try again later.';
  const [{ d }] = await sql`SELECT count(*)::int AS d FROM intake_logs WHERE event IN ('submitted', 'submit_error', 'image_rejected', 'followup_drafted') AND ts > now() - interval '1 day'`;
  if (d >= 300) return 'The demo has reached its daily limit. Please try again tomorrow.';
  return null;
}

export async function readBody(req) {
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  return b || {};
}

/* ---------- Code checks (no AI) ---------- */

export function numbersIn(text) {
  return (String(text).match(/(?<![A-Za-z\d.])\d[\d,]*(?:\.\d+)?(?![A-Za-z])/g) || []).map((n) => n.replace(/,/g, '').replace(/\.$/, ''));
}

// Every number the AI writes must appear in what the employee wrote.
export function unverifiedNumbers(aiText, sourceText) {
  const known = new Set(numbersIn(sourceText));
  return [...new Set(numbersIn(aiText))].filter((n) => n !== '0' && n !== '1' && !known.has(n));
}

/* ---------- AI calls ---------- */

let client;
const getClient = () => (client ??= new Anthropic({ timeout: 60_000, maxRetries: 1 }));
export const aiConfigured = () => Boolean(process.env.ANTHROPIC_API_KEY);

const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const str = { type: 'string' };
const arr = (items) => ({ type: 'array', items });

async function structured(system, content, schema) {
  const res = await getClient().beta.messages.create({
    model: MODEL,
    max_tokens: 3000,
    output_config: { format: { type: 'json_schema', schema } },
    system,
    messages: [{ role: 'user', content }],
  });
  if (res.stop_reason === 'refusal') throw new Error('AI declined to process this request');
  if (res.stop_reason === 'max_tokens') throw new Error('AI response was cut off');
  const text = res.content.find((b) => b.type === 'text');
  if (!text) throw new Error('AI returned no text');
  return { data: JSON.parse(text.text), usage: { input: res.usage.input_tokens, output: res.usage.output_tokens } };
}

const ANALYZE_SCHEMA = obj({
  image_checks: arr(obj({ index: { type: 'integer' }, acceptable: { type: 'boolean' }, reason: str })),
  summary: str,
  category: { type: 'string', enum: CATEGORIES },
  suggested_urgency: { type: 'string', enum: URGENCY },
  urgency_reason: str,
  missing_info: arr(str),
  duplicate_ids: arr({ type: 'integer' }),
  duplicate_reason: str,
});

const ANALYZE_SYSTEM = `You review employee requests for AI help at Prismatic Devices, a chip company. Employees describe a task they want an AI tool or skill to help with.

Rules:
- Use ONLY what the employee wrote and what is visible in their images. Never add tools, numbers, systems, teams or facts they did not give. If something is unclear, do not guess: add a short question to missing_info instead.
- summary: 1-2 plain sentences restating the task and the pain, in the employee's terms.
- suggested_urgency: base it only on how often the task happens, the hours spent, and any deadline or customer impact the employee states. urgency_reason: one sentence naming which of those facts you used.
- missing_info: up to 4 short questions a product manager would need answered to scope an AI solution (for example: which systems hold the data, what a good result looks like, who reviews the output). Empty if nothing important is missing.
- duplicate_ids: ids of existing open requests that describe the SAME underlying task (not just the same department or a loosely related topic). Only use ids from the list provided. duplicate_reason: one sentence, or empty.
- image_checks: one entry per attached image, in order (index starts at 0). acceptable=false only if the image contains profanity, slurs, nudity, violence, harassment or other content clearly inappropriate for a workplace request. Screenshots of internal work, including confidential company information, are acceptable. reason: a few words.`;

export async function analyze(r, images, existing) {
  const list = existing.length
    ? existing.map((e) => `id ${e.id} (${e.department}): ${e.title}. ${e.summary}`).join('\n')
    : '(none)';
  const content = [
    ...images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.type, data: img.data } })),
    { type: 'text', text: `NEW REQUEST
Department: ${r.department}
Task: ${r.title}
How often: ${r.frequency || 'not given'}
Hours per week spent: ${r.hours ?? 'not given'}
Employee's urgency: ${r.urgency}
Description:
${r.description}

Attached images: ${images.length}

EXISTING OPEN REQUESTS
${list}` },
  ];
  const out = await structured(ANALYZE_SYSTEM, content, ANALYZE_SCHEMA);
  const a = out.data;
  // Code checks: keep only real ids, and flag any number the employee didn't give.
  const valid = new Set(existing.map((e) => e.id));
  a.duplicate_ids = [...new Set(a.duplicate_ids)].filter((id) => valid.has(id));
  if (!a.duplicate_ids.length) a.duplicate_reason = '';
  const source = `${r.title}\n${r.description}\n${r.frequency || ''}\n${r.hours ?? ''}`;
  a.checks = { unverified_numbers: unverifiedNumbers(`${a.summary}\n${a.urgency_reason}`, source), images_checked: images.length };
  a.model = MODEL;
  a.usage = out.usage;
  return a;
}

const FOLLOWUP_SCHEMA = obj({ subject: str, body: str });
const FOLLOWUP_SYSTEM = `You draft a short, friendly follow-up email from the AI program team at Prismatic Devices to an employee who submitted a request for AI help.

Rules:
- Thank them, restate their task in one sentence using only what they wrote, and ask the open questions (numbered). Use the questions provided; you may reword them for clarity but do not add new topics.
- Never promise a delivery date, a tool, or that the request will be built.
- Offer a 15-minute call as an alternative to replying.
- Sign off as "AI Program Team". Plain text, no markdown. Under 170 words.`;

export async function draftFollowup(r) {
  const questions = (r.ai?.missing_info || []).length
    ? r.ai.missing_info.map((q, i) => `${i + 1}. ${q}`).join('\n')
    : '1. Which systems or documents does this task use?\n2. What would a good result look like?\n3. Who checks the work today before it goes out?';
  const out = await structured(FOLLOWUP_SYSTEM, `Employee first name: ${r.name.split(' ')[0]}
Ticket: ${ticket(r.id)}
Task: ${r.title}
Description: ${r.description}
Open questions:
${questions}`, FOLLOWUP_SCHEMA);
  const d = out.data;
  d.checks = { unverified_numbers: unverifiedNumbers(d.body, `${ticket(r.id)} ${r.id} ${r.title} ${r.description} ${questions} 15`) };
  return d;
}
