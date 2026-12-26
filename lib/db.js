import { neon } from '@neondatabase/serverless';

// One HTTP-based Neon client per function instance.
let sqlClient = null;
export function db() {
  if (!sqlClient) {
    const found = findDatabaseUrl();
    if (!found) throw configError('The database is not connected. In Vercel, open Storage, connect the Neon database to this project, then redeploy.');
    sqlClient = neon(found.value);
  }
  return sqlClient;
}

export function configError(msg) {
  const e = new Error(msg);
  e.isConfig = true;
  return e;
}

// Vercel's Neon integration may add a custom prefix (e.g. LOVEANNE1_URL)
export function findDatabaseUrl() {
  const names = ['DATABASE_URL', 'POSTGRES_URL', 'NEON_DATABASE_URL'];
  for (const n of names) if (process.env[n]) return { name: n, value: process.env[n] };
  const cands = Object.entries(process.env)
    .filter(([k, v]) => v && /_URL$/.test(k) && /^postgres(ql)?:\/\//.test(v))
    .sort(([a], [b]) => /UNPOOLED|NON_POOLING/.test(a) - /UNPOOLED|NON_POOLING/.test(b));
  return cands.length ? { name: cands[0][0], value: cands[0][1] } : null;
}

// Lets local tests swap in another client with the same .query(text, params) shape.
export function setDb(client) {
  sqlClient = client;
  schemaReady = null;
}

export async function q(text, params = []) {
  return db().query(text, params);
}

// Auto-creates the tables on first use (the Vercel equivalent of ensureSheet_).
// Every statement is idempotent.
// One-time upgrade from the Version 1 layout (guests.seats + a separate
// responses table keyed by the guest's name). It runs as a single statement,
// so it either completes or changes nothing. The old tables stay in the
// database as guests_v1 and responses_v1 as a backup. Every invitation becomes
// Open with the same number of seats, and RSVPs already received are kept.
const MIGRATE_V1 = `
DO $mig$
BEGIN
  PERFORM pg_advisory_xact_lock(6272027);
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = current_schema() AND table_name = 'guests' AND column_name = 'seats') THEN
    RETURN;
  END IF;
  LOCK TABLE guests IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE guests RENAME TO guests_v1;
  ALTER TABLE guests_v1 RENAME CONSTRAINT guests_pkey TO guests_v1_pkey;
  IF to_regclass('responses') IS NOT NULL THEN
    ALTER TABLE responses RENAME TO responses_v1;
    ALTER TABLE responses_v1 RENAME CONSTRAINT responses_pkey TO responses_v1_pkey;
  ELSE
    CREATE TABLE responses_v1 (id SERIAL PRIMARY KEY, submitted_at TIMESTAMPTZ, main_name TEXT,
                               main_status TEXT, total_attending INTEGER, message TEXT, guests JSONB);
  END IF;

  CREATE TABLE guests (
    id               TEXT PRIMARY KEY,
    name1            TEXT NOT NULL,
    status1          TEXT NOT NULL DEFAULT '',
    companions       JSONB NOT NULL DEFAULT '[]'::jsonb,
    companion_count  INTEGER NOT NULL DEFAULT 0,
    mode             TEXT NOT NULL DEFAULT 'Open',
    total_attending  INTEGER NOT NULL DEFAULT 0,
    submitted        BOOLEAN NOT NULL DEFAULT false,
    submitted_at     TIMESTAMPTZ,
    allergies        TEXT NOT NULL DEFAULT '',
    message          TEXT NOT NULL DEFAULT '',
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  -- FULL JOIN: an RSVP whose guest was renamed after replying is kept as its own row
  INSERT INTO guests (id, name1, status1, companions, companion_count, mode,
                      total_attending, submitted, submitted_at, message, created_at)
  SELECT CASE WHEN g.id IS NOT NULL THEN 'G' || lpad(g.id::text, 6, '0') ELSE 'R' || lpad(r.id::text, 6, '0') END,
         coalesce(g.name, r.main_name),
         coalesce(r.main_status, ''),
         c.list,
         least(greatest(coalesce(g.seats, 1) - 1, jsonb_array_length(c.list)), 19),
         'Open',
         coalesce(r.total_attending, 0),
         r.id IS NOT NULL,
         r.submitted_at,
         coalesce(r.message, ''),
         coalesce(g.created_at, r.submitted_at, now())
    FROM guests_v1 g
    FULL JOIN responses_v1 r ON lower(r.main_name) = lower(g.name)
    CROSS JOIN LATERAL (
      SELECT coalesce(jsonb_agg(jsonb_build_object('name', e.v ->> 'name', 'status', coalesce(e.v ->> 'status', ''))
                                ORDER BY e.n), '[]'::jsonb) AS list
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.guests) = 'array' THEN r.guests ELSE '[]'::jsonb END)
             WITH ORDINALITY AS e(v, n)
       WHERE e.n > 1
    ) c;
END
$mig$`;

const SCHEMA = [
  MIGRATE_V1,
  `CREATE TABLE IF NOT EXISTS guests (
     id               TEXT PRIMARY KEY,
     name1            TEXT NOT NULL,
     status1          TEXT NOT NULL DEFAULT '',
     companions       JSONB NOT NULL DEFAULT '[]'::jsonb,
     companion_count  INTEGER NOT NULL DEFAULT 0,
     mode             TEXT NOT NULL DEFAULT 'Open',
     total_attending  INTEGER NOT NULL DEFAULT 0,
     submitted        BOOLEAN NOT NULL DEFAULT false,
     submitted_at     TIMESTAMPTZ,
     allergies        TEXT NOT NULL DEFAULT '',
     message          TEXT NOT NULL DEFAULT '',
     created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS guests_name1_lower_idx ON guests (lower(name1))`,
  `CREATE TABLE IF NOT EXISTS settings (
     key    TEXT PRIMARY KEY,
     value  TEXT NOT NULL
   )`,
  `INSERT INTO settings (key, value) VALUES ('rsvp_active', 'true') ON CONFLICT (key) DO NOTHING`,
];

let schemaReady = null;
export function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (const stmt of SCHEMA) await q(stmt);
    })().catch((err) => { schemaReady = null; throw err; });
  }
  return schemaReady;
}
