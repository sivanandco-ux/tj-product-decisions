// Shared database setup for the visit counter (files starting with "_" are not routes).
import { neon } from '@neondatabase/serverless';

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
    ADD COLUMN IF NOT EXISTS engaged boolean NOT NULL DEFAULT false`;
})().catch((e) => { ready = undefined; throw e; }));
