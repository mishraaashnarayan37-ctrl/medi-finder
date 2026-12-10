import pg from 'pg';

let pool;

export function getPool() {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  pool = new pg.Pool({
    // Same check pg already applies for sslmode=require; stated explicitly to avoid its warning.
    connectionString: connectionString.replace(/sslmode=(require|prefer|verify-ca)\b/, 'sslmode=verify-full'),
    max: 5,
    idleTimeoutMillis: 10_000,
  });
  // On Vercel Fluid compute, let idle connections close before the instance suspends.
  if (process.env.VERCEL) {
    import('@vercel/functions')
      .then(({ attachDatabasePool }) => attachDatabasePool(pool))
      .catch(() => {});
  }
  return pool;
}

export const q = (text, params) => getPool().query(text, params);

export async function tx(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
