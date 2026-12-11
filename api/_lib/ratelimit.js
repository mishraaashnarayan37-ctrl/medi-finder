// Rate limiting.
// - Writes (POST/DELETE): counted in Postgres, so limits hold across all server instances.
// - Reads (GET): counted in memory per instance (best effort), to avoid a database write on
//   every poll. The patient and pharmacy pages poll every few seconds.
// Visitors are identified by a keyed hash of their IP address; raw IPs are never stored.

import { createHmac } from 'node:crypto';
import { q } from './db.js';

export class RateLimitError extends Error {
  constructor(code, retryAfter) {
    super(code);
    this.code = code;
    this.retryAfter = Math.max(1, Math.ceil(retryAfter));
  }
}

// [limit, window in seconds, error code the app understands]
export const LIMITS = {
  request:      [6, 10 * 60, 'too_many_requests'], // new searches, per 10 minutes
  requestDay:   [30, 24 * 60 * 60, 'daily_limit'], // new searches, per day
  requestAct:   [30, 10 * 60, 'too_many_requests'], // arrange / wider / outcome
  apply:        [5, 60 * 60, 'too_many_requests'], // pharmacy sign-ups, per hour
  portalWrite:  [300, 10 * 60, 'too_many_requests'], // pharmacy replies, pause
  stockUpload:  [20, 60 * 60, 'too_many_requests'], // stock-list uploads, per hour
  adminLogin:   [5, 15 * 60, 'too_many_requests'], // founder dashboard sign-in tries, per 15 minutes
  pinLogin:     [10, 15 * 60, 'too_many_requests'], // pharmacy Shop ID + PIN tries, per 15 minutes
  read:         [240, 60, 'too_many_requests'], // all GETs, per minute (in memory)
};

const secret = () => process.env.RATE_LIMIT_SECRET || 'medfinder-dev-only';

export function clientId(request) {
  const h = request.headers;
  const ip = h.get('x-real-ip') || (h.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'local';
  return createHmac('sha256', secret()).update(ip).digest('base64url').slice(0, 22);
}

/** Counts one hit against a Postgres-backed limit; throws RateLimitError when over. */
export async function hit(bucket, id) {
  const [limit, windowSec, code] = LIMITS[bucket];
  const { rows: [r] } = await q(
    `INSERT INTO rate_limits (key, window_start, hits)
     VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) / $2) * $2), 1)
     ON CONFLICT (key, window_start) DO UPDATE SET hits = rate_limits.hits + 1
     RETURNING hits, extract(epoch FROM window_start + make_interval(secs => $2) - now()) AS retry`,
    [`${bucket}:${id}`, windowSec],
  );
  if (r.hits > limit) throw new RateLimitError(code, Number(r.retry));
}

const reads = new Map();

/** In-memory limit for GET requests (per server instance). */
export function hitRead(id) {
  const [limit, windowSec, code] = LIMITS.read;
  const now = Date.now();
  let e = reads.get(id);
  if (!e || now - e.start >= windowSec * 1000) {
    if (reads.size > 10_000) {
      for (const [k, v] of reads) if (now - v.start >= windowSec * 1000) reads.delete(k);
    }
    e = { start: now, hits: 0 };
    reads.set(id, e);
  }
  e.hits += 1;
  if (e.hits > limit) throw new RateLimitError(code, (e.start + windowSec * 1000 - now) / 1000);
}

export async function cleanupRateLimits() {
  await q(`DELETE FROM rate_limits WHERE window_start < now() - interval '2 days'`);
}
