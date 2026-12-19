// Intelligent Utilization Report: statement approval and posting (files starting with "_" are not routes).
// Draft -> Approved -> Posted, per sandbox. Simulated roles.
//  - Approve: only the Finance approver role, only when the automatic checks pass. The approval records a hash
//    of the statement's content; if the visitor later changes a rate, bill or assignment that alters the
//    statement, the approval no longer matches and the statement is back to Draft.
//  - Post: only an approved, unchanged statement. Posting stores a frozen copy of the whole report and a
//    SHA-256 fingerprint. A posted statement never changes: later edits do not touch it.
import { createHash } from 'node:crypto';
import { sql } from './_db.js';
import { statementNumber } from './_um_engine.js';

export const ROLES = { finance_approver: 'Finance approver (simulated)', department_viewer: 'Department viewer (simulated)' };

export async function ensureStatementsTable() {
  await sql`CREATE TABLE IF NOT EXISTS um_statements (sandbox text NOT NULL, period text NOT NULL, department text NOT NULL,
    status text NOT NULL, content_hash text NOT NULL, approved_by text, approved_at timestamptz, posted_by text, posted_at timestamptz,
    fingerprint text, report jsonb, PRIMARY KEY (sandbox, period, department))`;
}

const sha = (s) => createHash('sha256').update(s).digest('hex');

// What an approval covers: the statement number, total and every line's quantity, rate and amount.
export function contentHash(R, code) {
  const st = R.stmts[code];
  return sha(JSON.stringify({ no: statementNumber(R.period, code), period: R.period.label, total: st.total_cents,
    lines: st.lines.map((l) => [l.key, l.cents, l.qty, l.rate, l.rate_version, l.pool_cents ?? null]) }));
}

export async function getRow(sb, period, code) {
  if (!sb || code === 'ALL') return null;
  await ensureStatementsTable();
  const [row] = await sql`SELECT * FROM um_statements WHERE sandbox = ${sb} AND period = ${period} AND department = ${code}`;
  return row || null;
}

// The state shown on a statement, given the freshly computed report.
export function stateFor(row, hash) {
  if (!row) return { status: 'Draft' };
  const base = { approved_by: row.approved_by, approved_at: row.approved_at };
  if (row.status === 'posted') return { status: 'Posted', ...base, posted_by: row.posted_by, posted_at: row.posted_at, fingerprint: row.fingerprint };
  if (row.content_hash === hash) return { status: 'Approved', ...base };
  return { status: 'Draft', note: 'Changed since it was approved (a rate, bill or assignment changed). Approve it again.' };
}

export async function approve(sb, rep, role) {
  if (role !== 'finance_approver') throw new Error('Only the Finance approver role can approve statements. Switch the role and try again.');
  const code = rep.code, period = rep.R.period.label;
  const row = await getRow(sb, period, code);
  if (row?.status === 'posted') throw new Error(`${statementNumber(rep.R.period, code)} is already posted and locked.`);
  if (!rep.checks.all_passed) throw new Error(`The automatic checks must all pass before approval (${rep.checks.passed} of ${rep.checks.total} passed).`);
  const hash = contentHash(rep.R, code);
  const [r] = await sql`INSERT INTO um_statements (sandbox, period, department, status, content_hash, approved_by, approved_at)
    VALUES (${sb}, ${period}, ${code}, 'approved', ${hash}, ${ROLES[role]}, now())
    ON CONFLICT (sandbox, period, department) DO UPDATE SET status = 'approved', content_hash = EXCLUDED.content_hash,
      approved_by = EXCLUDED.approved_by, approved_at = now()
    RETURNING *`;
  return stateFor(r, hash);
}

export async function post(sb, rep, role) {
  if (role !== 'finance_approver') throw new Error('Only the Finance approver role can post statements. Switch the role and try again.');
  const code = rep.code, period = rep.R.period.label;
  const row = await getRow(sb, period, code);
  if (row?.status === 'posted') throw new Error(`${statementNumber(rep.R.period, code)} is already posted.`);
  const hash = contentHash(rep.R, code);
  if (!row || row.content_hash !== hash) throw new Error('Approve the statement first. A statement must be approved, and unchanged since approval, before it can be posted.');
  const postedAt = new Date().toISOString();
  const fingerprint = sha([hash, row.approved_by, new Date(row.approved_at).toISOString(), ROLES[role], postedAt].join('|'));
  const frozen = { ...rep, state: undefined };
  const [r] = await sql`UPDATE um_statements SET status = 'posted', posted_by = ${ROLES[role]}, posted_at = ${postedAt},
    fingerprint = ${fingerprint}, report = ${JSON.stringify(frozen)}
    WHERE sandbox = ${sb} AND period = ${period} AND department = ${code} AND status = 'approved' RETURNING *`;
  if (!r) throw new Error('The statement changed while posting. Try again.');
  return stateFor(r, hash);
}
