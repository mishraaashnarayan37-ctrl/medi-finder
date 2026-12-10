// Applies db/migrations/*.sql in order, once each. Tracks them in schema_migrations.
// Uses the direct connection (DATABASE_URL_UNPOOLED), as Neon recommends for migrations.
// Run: npm run migrate
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../db/migrations');
const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL_UNPOOLED is not set');

const db = new pg.Client({ connectionString: url });
await db.connect();
await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
  name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);

// 001 was applied by hand before this script existed; record it if its tables are there.
const { rows: [has001] } = await db.query(`SELECT to_regclass('public.requests') IS NOT NULL AS ok`);
if (has001.ok) await db.query(`INSERT INTO schema_migrations (name) VALUES ('001_init.sql') ON CONFLICT DO NOTHING`);

const done = new Set((await db.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
for (const f of files) {
  if (done.has(f)) continue;
  console.log(`Applying ${f}`);
  await db.query(await readFile(path.join(dir, f), 'utf8'));
  await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
}
console.log('Migrations up to date.');
await db.end();
