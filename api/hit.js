// Records one portfolio visit: time, page, approximate city (from Vercel's
// geo headers), referrer host, plus bot-vs-human signals: a random per-visit
// id, the browser's time zone, automation flags, seconds on page and whether
// the visitor scrolled/moved/tapped, and which demo or page links they opened. No IP address, cookie or user agent is stored.
// Visits from the owner's networks (see netHash in _db.js) are not counted.
import { sql, init, netHash, isOwnerNet, markOwnerNet } from './_db.js';

const dec = (v) => { try { return v ? decodeURIComponent(v) : null; } catch { return v || null; } };
const str = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  try {
    const ua = String(req.headers['user-agent'] || '');
    if (/bot|crawl|spider|preview|headless|facebookexternalhit|slurp/i.test(ua)) return res.status(204).end();
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    body = body || {};
    await init();
    const net = netHash(req);
    if (body.me === 1) { await markOwnerNet(net); return res.status(204).end(); }
    if (await isOwnerNet(net)) return res.status(204).end();
    const vid = str(body.vid, 40);

    if (body.ev === 'click') {
      const to = str(body.to, 120);
      if (vid && to) {
        await sql`UPDATE visits SET clicks = left(concat_ws(' · ', clicks, ${to}::text), 1000), engaged = true
          WHERE vid = ${vid} AND ts > now() - interval '1 day'
            AND (clicks IS NULL OR position(${to}::text in clicks) = 0)`;
      }
      return res.status(204).end();
    }

    if (body.ev === 'end') {
      if (vid) {
        const secs = Math.max(0, Math.min(86400, parseInt(body.secs, 10) || 0));
        const act = body.act === 1 || body.act === true;
        await sql`UPDATE visits SET secs = GREATEST(COALESCE(secs, 0), ${secs}),
          engaged = engaged OR ${act}
          WHERE vid = ${vid} AND ts > now() - interval '1 day'`;
      }
      return res.status(204).end();
    }

    const path = String(body.path || '/').slice(0, 200);
    let ref = null;
    try { if (body.ref) ref = new URL(body.ref).hostname.slice(0, 200); } catch {}
    if (ref === 'tj-product-decisions.vercel.app') ref = null;
    const h = req.headers;
    await sql`INSERT INTO visits (path, city, region, country, referrer, vid, tz, flags)
      VALUES (${path}, ${dec(h['x-vercel-ip-city'])}, ${dec(h['x-vercel-ip-country-region'])},
              ${dec(h['x-vercel-ip-country'])}, ${ref}, ${vid}, ${str(body.tz, 64)}, ${str(body.f, 100)})`;
  } catch (e) {
    console.error('hit failed', e);
  }
  return res.status(204).end();
}
