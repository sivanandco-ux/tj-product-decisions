// Shared database setup for the visit counter (files starting with "_" are not routes).
import { neon } from '@neondatabase/serverless';
import { createHash } from 'node:crypto';

export const sql = neon(process.env.DATABASE_URL);
let ready;
export const init = () => (ready ??= (async () => {
  await sql`CREATE TABLE IF NOT EXISTS visits (
    id serial PRIMARY KEY,
    ts timestamptz NOT NULL DEFAULT now(),
    path text, city text, region text, country text, referrer text)`;
  await sql`ALTER TABLE visits
    ADD COLUMN IF NOT EXISTS vid text,
    ADD COLUMN IF NOT EXISTS tz text,
    ADD COLUMN IF NOT EXISTS flags text,
    ADD COLUMN IF NOT EXISTS secs int,
    ADD COLUMN IF NOT EXISTS engaged boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS clicks text`;
  await sql`CREATE TABLE IF NOT EXISTS owner_nets (h text PRIMARY KEY, seen timestamptz NOT NULL DEFAULT now())`;
})().catch((e) => { ready = undefined; throw e; }));

// Owner exclusion. The raw IP is never stored: only a salted one-way hash of the
// network (full IPv4 address, or the /64 prefix for IPv6, since IPv6 privacy
// addresses rotate daily). Networks not seen from an owner browser for 60 days expire.
export function netHash(req) {
  const h = req.headers;
  let ip = String(h['x-real-ip'] || String(h['x-forwarded-for'] || '').split(',')[0] || '').trim();
  if (!ip) return null;
  if (ip.includes(':')) ip = ip.split(':').slice(0, 4).join(':') + '::/64';
  return createHash('sha256').update(`${process.env.STATS_KEY || 'tj'}|${ip}`).digest('hex').slice(0, 32);
}
let owners = { at: 0, set: new Set() };
export async function isOwnerNet(h) {
  if (!h) return false;
  if (Date.now() - owners.at > 60000) {
    const rows = await sql`SELECT h FROM owner_nets WHERE seen > now() - interval '60 days'`;
    owners = { at: Date.now(), set: new Set(rows.map((r) => r.h)) };
  }
  return owners.set.has(h);
}
export async function markOwnerNet(h) {
  if (!h) return;
  await sql`INSERT INTO owner_nets (h) VALUES (${h}) ON CONFLICT (h) DO UPDATE SET seen = now()`;
  owners.at = 0;
}
