// Records one portfolio visit: time, page, approximate city (from Vercel's
// geo headers) and referrer host. No IP address, cookie or user agent is stored.
import { neon } from '@neondatabase/serverless';

const sql = neon(process.env.DATABASE_URL);
let ready;
const init = () => (ready ??= sql`CREATE TABLE IF NOT EXISTS visits (
  id serial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  path text, city text, region text, country text, referrer text)`);

const dec = (v) => { try { return v ? decodeURIComponent(v) : null; } catch { return v || null; } };

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  try {
    const ua = String(req.headers['user-agent'] || '');
    if (/bot|crawl|spider|preview|headless|facebookexternalhit|slurp/i.test(ua)) return res.status(204).end();
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    body = body || {};
    const path = String(body.path || '/').slice(0, 200);
    let ref = null;
    try { if (body.ref) ref = new URL(body.ref).hostname.slice(0, 200); } catch {}
    if (ref === 'tj-product-decisions.vercel.app') ref = null;
    const h = req.headers;
    await init();
    await sql`INSERT INTO visits (path, city, region, country, referrer)
      VALUES (${path}, ${dec(h['x-vercel-ip-city'])}, ${dec(h['x-vercel-ip-country-region'])},
              ${dec(h['x-vercel-ip-country'])}, ${ref})`;
  } catch (e) {
    console.error('hit failed', e);
  }
  return res.status(204).end();
}
