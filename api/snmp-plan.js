// Shared checklist state for /snmp-support/ (the Plan tab).
// GET returns the ids that are checked off; POST {id, done} sets one item.
// Anyone with the page can check items, so ids are limited to the plan's own pattern.
import { sql } from './_db.js';

const okId = (s) => /^p[1-3]-\d{1,2}$/.test(s);

let ready;
const init = () => (ready ??= sql`CREATE TABLE IF NOT EXISTS snmp_plan (
  id text PRIMARY KEY, done boolean NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now())`
  .catch((e) => { ready = undefined; throw e; }));

export default async function handler(req, res) {
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Cache-Control', 'no-store');
  try {
    await init();
    if (req.method === 'GET') {
      const rows = await sql`SELECT id FROM snmp_plan WHERE done`;
      return res.status(200).json({ done: rows.map((r) => r.id) });
    }
    if (req.method === 'POST') {
      let b = req.body;
      if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
      const id = String(b?.id || '');
      const done = b?.done === true;
      if (!okId(id)) return res.status(400).json({ error: 'Unknown item' });
      await sql`INSERT INTO snmp_plan (id, done) VALUES (${id}, ${done})
        ON CONFLICT (id) DO UPDATE SET done = EXCLUDED.done, updated_at = now()`;
      return res.status(200).json({ ok: true });
    }
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'Could not reach the database' });
  }
}
