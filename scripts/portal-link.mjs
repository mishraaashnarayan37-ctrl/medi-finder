// Creates (or replaces) a pharmacy's private portal link.
// Run: npm run portal-link -- "Example Pharmacy 1" [https://your-site.example]
// The link is printed once; only a hash is stored, so a lost link must be replaced.
import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';

const [name, base = process.env.PUBLIC_URL ?? 'http://localhost:8000'] = process.argv.slice(2);
if (!name) {
  console.error('Usage: npm run portal-link -- "<pharmacy name>" [site address]');
  process.exit(1);
}

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const key = randomBytes(24).toString('base64url');
const hash = createHash('sha256').update(key).digest();
const { rows } = await db.query('SELECT id FROM pharmacies WHERE name = $1', [name]);
if (rows.length !== 1) {
  console.error(rows.length ? 'More than one pharmacy has that name.' : 'No pharmacy with that name.');
  await db.end();
  process.exit(1);
}
await db.query('UPDATE pharmacies SET portal_token_hash = $2, updated_at = now() WHERE id = $1', [rows[0].id, hash]);
await db.end();
console.log(`Portal link for ${name}:\n${base.replace(/\/$/, '')}/#/p/${key}`);
