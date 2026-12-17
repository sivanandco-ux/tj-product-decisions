// Private visit stats. Open /api/stats?k=<STATS_KEY>. Paths starting with "/_"
// are self-tests and are left out (add &all=1 to include them).
// Each visit gets a best-guess verdict (Human / Likely human / Likely bot / Bot /
// Unclear) from the signals recorded by /api/hit; see classify() below.
import { timingSafeEqual } from 'node:crypto';
import { sql, init } from './_db.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const place = (r) => [r.city, r.region, r.country].filter(Boolean).join(', ') || 'Unknown';

// Cities that are mostly cloud data centers (AWS, Azure, Google). A visit from
// one of these is almost always a server checking the link, not a person.
const DC = new Set(['ashburn', 'sterling', 'manassas', 'reston', 'leesburg', 'boydton', 'boardman',
  'the dalles', 'prineville', 'quincy', 'council bluffs', 'altoona', 'west des moines',
  'dublin|oh', 'hilliard|oh', 'new albany|oh', 'columbus|oh', 'moncks corner', 'lenoir', 'pryor',
  'cheyenne', 'san antonio|tx', 'north charleston']);
const isDC = (r) => {
  const c = String(r.city || '').toLowerCase();
  return DC.has(c) || DC.has(`${c}|${String(r.region || '').toLowerCase()}`);
};
const tzMismatch = (r) => r.tz && r.country === 'US' && !/^(America|Pacific|US)\//.test(r.tz);

// Before owner-network exclusion went live, the owner's own visits were counted.
// Fremont visits from before then are labeled as the owner's and left out of totals.
const OWNER_CUTOFF = Date.parse('2026-11-16T20:43:06Z');
const OWNER_CITY = 'Fremont';

function classify(r, rows) {
  if (r.city === OWNER_CITY && new Date(r.ts).getTime() < OWNER_CUTOFF) return ['you', 'Probably you', 'your city, before your network was excluded'];
  const flags = String(r.flags || '');
  if (/webdriver|headless/.test(flags)) return ['bot', 'Bot', 'automated browser'];
  if (r.tz && /^(UTC|Etc\/|GMT)/.test(r.tz)) return ['bot', 'Bot', 'server clock (UTC)'];
  if (r.engaged) return ['human', 'Human', `scrolled or moved · ${r.secs ?? 0}s on page`];
  if (isDC(r)) return ['lbot', 'Likely bot', 'data-center location'];
  const t = new Date(r.ts).getTime();
  const burst = rows.some((o) => o !== r && !o.engaged && place(o) !== place(r)
    && Math.abs(new Date(o.ts).getTime() - t) <= 180000);
  if (burst) return ['lbot', 'Likely bot', 'burst from several cities at once'];
  if (tzMismatch(r)) return ['lbot', 'Likely bot', `time zone ${r.tz} ≠ location`];
  if ((r.secs ?? 0) >= 15) return ['lhuman', 'Likely human', `${r.secs}s on page`];
  if (!r.vid) return ['unk', 'Unclear', 'recorded before bot checks'];
  return ['unk', 'Unclear', 'opened, no interaction'];
}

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
  await init();
  const [totals] = await sql`SELECT count(*)::int AS all_time FROM visits WHERE path NOT LIKE ${pat}`;
  const [own] = await sql`SELECT count(*)::int AS n FROM owner_nets WHERE seen > now() - interval '60 days'`;
  const rows = await sql`SELECT ts, path, city, region, country, referrer, vid, tz, flags, secs, engaged, clicks
    FROM visits WHERE path NOT LIKE ${pat} AND ts > now() - interval '90 days' ORDER BY ts DESC LIMIT 1000`;
  for (const r of rows) r.v = classify(r, rows);

  const now = Date.now();
  const win = (ms) => rows.filter((r) => now - new Date(r.ts).getTime() <= ms);
  const people = (list) => list.filter((r) => r.v[0] === 'human' || r.v[0] === 'lhuman').length;
  const bots = (list) => list.filter((r) => r.v[0] === 'bot' || r.v[0] === 'lbot').length;
  const d1 = win(864e5), d7 = win(7 * 864e5);

  const byCity = new Map();
  for (const r of rows) {
    const k = place(r);
    const c = byCity.get(k) || { k, n: 0, h: 0, last: r.ts };
    c.n++; if (r.v[0] === 'human' || r.v[0] === 'lhuman') c.h++;
    byCity.set(k, c);
  }
  const opened = new Map();
  for (const r of rows) for (const c of String(r.clicks || '').split(' · ').filter(Boolean)) {
    const o = opened.get(c) || { k: c, n: 0, last: r.ts };
    o.n++; opened.set(c, o);
  }
  const opens = [...opened.values()].sort((a, b) => b.n - a.n);
  const cities = [...byCity.values()].sort((a, b) => b.h - a.h || b.n - a.n);

  const t = (d) => new Date(d).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const pill = (v) => `<span class="pill ${v[0]}">${esc(v[1])}</span><small>${esc(v[2])}</small>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Portfolio visits</title>
<style>
:root{--bg:#0d111b;--surface:#151a27;--fg:#ecebe6;--muted:#a8adbb;--border:#252b3a;--accent:#d4b67c;
--human:#7fd1a0;--lhuman:#b7dd8f;--lbot:#e3a86b;--bot:#e07a7a;--unk:#a8adbb}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 Inter,system-ui,-apple-system,sans-serif}
.wrap{max-width:960px;margin:0 auto;padding:32px 16px}
h1{font-size:24px;margin:0 0 4px}p{color:var(--muted);margin:0 0 24px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:28px}
.tile{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:14px}
.tile b{display:block;font-size:28px;color:var(--accent)}.tile span{color:var(--muted);font-size:13px}
.tile b.h{color:var(--human)}.tile b.r{color:var(--lbot)}
h2{font-size:16px;margin:24px 0 8px}
.tbl{overflow-x:auto;border:1px solid var(--border);border-radius:12px}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--border);white-space:nowrap}
th{color:var(--muted);font-weight:600}tr:last-child td{border-bottom:0}td.n{text-align:right}
.pill{display:inline-block;font-size:12px;font-weight:600;padding:1px 8px;border-radius:999px;border:1px solid currentColor;margin-right:8px}
.pill.human{color:var(--human)}.pill.lhuman{color:var(--lhuman)}.pill.lbot{color:var(--lbot)}.pill.bot{color:var(--bot)}.pill.unk{color:var(--unk)}.pill.you{color:var(--accent)}
small{color:var(--muted);font-size:12px}
.key{color:var(--muted);font-size:13px;margin:8px 0 0;line-height:1.6}
</style></head><body><div class="wrap">
<h1>Portfolio visits</h1><p>tj-product-decisions.vercel.app · times in Pacific · cities are approximate · ${totals.all_time} visits all time · your visits excluded from ${own.n} network${own.n === 1 ? '' : 's'}</p>
<div class="tiles">
<div class="tile"><b class="h">${people(d1)}</b><span>People, last 24 hours</span></div>
<div class="tile"><b class="h">${people(d7)}</b><span>People, last 7 days</span></div>
<div class="tile"><b class="r">${bots(d7)}</b><span>Bots, last 7 days</span></div>
<div class="tile"><b>${d7.length}</b><span>All visits, last 7 days</span></div>
<div class="tile"><b class="h">${d7.filter((r) => r.clicks).length}</b><span>Visits that opened a demo or link, last 7 days</span></div></div>
<h2>Recent visits</h2><div class="tbl"><table><tr><th>When</th><th>City</th><th>Page</th><th>From</th><th>Verdict</th><th>Opened</th></tr>
${rows.slice(0, 100).map((r) => `<tr><td>${esc(t(r.ts))}</td><td>${esc(place(r))}</td><td>${esc(r.path)}</td><td>${esc(r.referrer || 'Direct')}</td><td>${pill(r.v)}</td><td>${esc(r.clicks || '')}</td></tr>`).join('') || '<tr><td colspan="6">No visits yet</td></tr>'}
</table></div>
<p class="key"><b>Human</b>: scrolled, moved the mouse or tapped. <b>Likely human</b>: stayed 15s+. <b>Likely bot</b>: data-center city, several cities within 3 minutes, or time zone doesn't match location. <b>Bot</b>: automated browser or server clock. <b>Unclear</b>: opened but no signal either way. <b>Probably you</b>: Fremont visits before your network was excluded (not counted). Best guesses, not proof.</p>
<h2>Most opened (last 90 days)</h2><div class="tbl"><table><tr><th>Demo or link</th><th>Visits</th><th>Last opened</th></tr>
${opens.map((o) => `<tr><td>${esc(o.k)}</td><td class="n">${o.n}</td><td>${esc(t(o.last))}</td></tr>`).join('') || '<tr><td colspan="3">No clicks recorded yet</td></tr>'}
</table></div>
<h2>By city (last 90 days)</h2><div class="tbl"><table><tr><th>City</th><th>People</th><th>All visits</th><th>Last visit</th></tr>
${cities.map((c) => `<tr><td>${esc(c.k)}</td><td class="n">${c.h}</td><td class="n">${c.n}</td><td>${esc(t(c.last))}</td></tr>`).join('') || '<tr><td colspan="4">No visits yet</td></tr>'}
</table></div></div></body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(html);
}
