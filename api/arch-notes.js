// Owner-only notes for /ai-architecture/. Requires ?k=<STATS_KEY>.
// GET returns saved notes plus the private talking points; POST {section, body} saves one note.
import { timingSafeEqual } from 'node:crypto';
import { sql } from './_db.js';
import { PRIVATE } from './_arch_private.js';

const SECTIONS = new Set(['overview', 'p1', 'p2', 'p3', 'p4', 'p5', 'company', 'secure']);
const okSection = (s) => SECTIONS.has(s) || /^sec-[a-z-]{2,40}$/.test(s);

function okKey(given) {
  const want = process.env.STATS_KEY || '';
  const a = Buffer.from(String(given || '')), b = Buffer.from(want);
  return want.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

let ready;
const init = () => (ready ??= sql`CREATE TABLE IF NOT EXISTS arch_notes (
  section text PRIMARY KEY, body text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now())`
  .catch((e) => { ready = undefined; throw e; }));

export default async function handler(req, res) {
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Cache-Control', 'no-store');
  if (!okKey(req.query.k)) return res.status(404).json({ error: 'Not found' });
  try {
    await init();
    if (req.method === 'GET') {
      const rows = await sql`SELECT section, body, updated_at FROM arch_notes`;
      const notes = Object.fromEntries(rows.map((r) => [r.section, { body: r.body, at: r.updated_at }]));
      return res.status(200).json({ notes, private: PRIVATE });
    }
    if (req.method === 'POST') {
      let b = req.body;
      if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
      const section = String(b?.section || '');
      const body = String(b?.body ?? '').slice(0, 20000);
      if (!okSection(section)) return res.status(400).json({ error: 'Unknown section' });
      const [row] = await sql`INSERT INTO arch_notes (section, body) VALUES (${section}, ${body})
        ON CONFLICT (section) DO UPDATE SET body = EXCLUDED.body, updated_at = now()
        RETURNING updated_at`;
      return res.status(200).json({ ok: true, at: row.updated_at });
    }
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'Could not reach the database' });
  }
}
