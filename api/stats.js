// Private visit stats. Open /api/stats?k=<STATS_KEY>. Paths starting with "/_"
// are self-tests and are left out.
import { neon } from '@neondatabase/serverless';
import { timingSafeEqual } from 'node:crypto';

const sql = neon(process.env.DATABASE_URL);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const place = (r) => [r.city, r.region, r.country].filter(Boolean).join(', ') || 'Unknown';

function okKey(given) {
  const want = process.env.STATS_KEY || '';
  const a = Buffer.from(String(given || '')), b = Buffer.from(want);
  return want.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

export default async function handler(req, res) {
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Cache-Control', 'no-store');
  if (!okKey(req.query.k)) return res.status(404).send('Not found');

  const pat = req.query.all === '1' ? '/~none~%' : '/\\_%';
  await sql`CREATE TABLE IF NOT EXISTS visits (id serial PRIMARY KEY, ts timestamptz NOT NULL DEFAULT now(),
    path text, city text, region text, country text, referrer text)`;
  const [totals] = await sql`SELECT count(*)::int AS all_time,
      count(*) FILTER (WHERE ts > now() - interval '7 days')::int AS week,
      count(*) FILTER (WHERE ts > now() - interval '1 day')::int AS today
    FROM visits WHERE path NOT LIKE ${pat}`;
  const cities = await sql`SELECT city, region, country, count(*)::int AS n, max(ts) AS last
    FROM visits WHERE path NOT LIKE ${pat} GROUP BY 1,2,3 ORDER BY n DESC, last DESC LIMIT 100`;
  const recent = await sql`SELECT ts, path, city, region, country, referrer
    FROM visits WHERE path NOT LIKE ${pat} ORDER BY ts DESC LIMIT 100`;

  const t = (d) => new Date(d).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Portfolio visits</title>
<style>
:root{--bg:#0d111b;--surface:#151a27;--fg:#ecebe6;--muted:#a8adbb;--border:#252b3a;--accent:#d4b67c}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 Inter,system-ui,-apple-system,sans-serif}
.wrap{max-width:880px;margin:0 auto;padding:32px 16px}
h1{font-size:24px;margin:0 0 4px}p{color:var(--muted);margin:0 0 24px}
.tiles{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:28px}
.tile{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:14px}
.tile b{display:block;font-size:28px;color:var(--accent)}.tile span{color:var(--muted);font-size:13px}
h2{font-size:16px;margin:24px 0 8px}
.tbl{overflow-x:auto;border:1px solid var(--border);border-radius:12px}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--border);white-space:nowrap}
th{color:var(--muted);font-weight:600}tr:last-child td{border-bottom:0}td.n{text-align:right}
</style></head><body><div class="wrap">
<h1>Portfolio visits</h1><p>tj-product-decisions.vercel.app · times in Pacific · cities are approximate</p>
<div class="tiles"><div class="tile"><b>${totals.today}</b><span>Last 24 hours</span></div>
<div class="tile"><b>${totals.week}</b><span>Last 7 days</span></div>
<div class="tile"><b>${totals.all_time}</b><span>All time</span></div></div>
<h2>By city</h2><div class="tbl"><table><tr><th>City</th><th>Visits</th><th>Last visit</th></tr>
${cities.map((r) => `<tr><td>${esc(place(r))}</td><td class="n">${r.n}</td><td>${esc(t(r.last))}</td></tr>`).join('') || '<tr><td colspan="3">No visits yet</td></tr>'}
</table></div>
<h2>Recent visits</h2><div class="tbl"><table><tr><th>When</th><th>City</th><th>Page</th><th>From</th></tr>
${recent.map((r) => `<tr><td>${esc(t(r.ts))}</td><td>${esc(place(r))}</td><td>${esc(r.path)}</td><td>${esc(r.referrer || 'Direct')}</td></tr>`).join('') || '<tr><td colspan="4">No visits yet</td></tr>'}
</table></div></div></body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(html);
}
