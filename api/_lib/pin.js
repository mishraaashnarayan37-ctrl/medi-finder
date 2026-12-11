// Pharmacy sign-in: Shop ID (e.g. DK-1001) + 6-digit PIN.
// - The private link from the founder is a one-time invite: opening it lets the shop set its PIN,
//   then the link stops working. "Reset access" on the dashboard sends a new invite.
// - Each signed-in phone gets its own session token (only a sha256 hash is stored).
// - Wrong PINs: a 15-minute lock after every 5 wrong tries; after 20 the shop needs a reset.

import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { q, tx } from './db.js';
import { ApiError } from './errors.js';

const scrypt = promisify(scryptCb);
const sha256 = (s) => createHash('sha256').update(String(s)).digest();

export const SESSION_DAYS = 180; // a phone stays signed in while it is used at least this often
const MAX_SESSIONS = 5; // phones per shop
const LOCK_EVERY = 5;
const LOCK_MINUTES = 15;
const HARD_LOCK = 20;

/** 6 digits, not all the same and not a straight run like 123456 or 654321. */
export function pinProblem(pin) {
  const p = String(pin ?? '');
  if (!/^\d{6}$/.test(p)) return 'pin_format';
  if (/^(\d)\1{5}$/.test(p)) return 'pin_too_simple';
  const d = [...p].map(Number);
  const step = d[1] - d[0];
  if ((step === 1 || step === -1) && d.every((x, i) => i === 0 || x - d[i - 1] === step)) return 'pin_too_simple';
  return null;
}

async function hashPin(pin) {
  const salt = randomBytes(16);
  const h = await scrypt(String(pin), salt, 32);
  return `s1$${salt.toString('base64url')}$${h.toString('base64url')}`;
}

async function pinMatches(pin, stored) {
  const [v, salt, hash] = String(stored ?? '').split('$');
  if (v !== 's1' || !salt || !hash) return false;
  const h = await scrypt(String(pin), Buffer.from(salt, 'base64url'), 32);
  const want = Buffer.from(hash, 'base64url');
  return h.length === want.length && timingSafeEqual(h, want);
}

/** A new session for one phone; keeps the newest MAX_SESSIONS. Returns the token (shown once). */
export async function newSession(c, pharmacyId) {
  const token = randomBytes(24).toString('base64url');
  await c.query('INSERT INTO pharmacy_sessions (token_hash, pharmacy_id) VALUES ($1, $2)', [sha256(token), pharmacyId]);
  await c.query(
    `DELETE FROM pharmacy_sessions WHERE pharmacy_id = $1 AND token_hash NOT IN (
       SELECT token_hash FROM pharmacy_sessions WHERE pharmacy_id = $1 ORDER BY created_at DESC LIMIT ${MAX_SESSIONS})`,
    [pharmacyId],
  );
  return token;
}

/** Bearer token -> { ph, kind: 'session' | 'invite', tokenHash }. */
export async function portalIdentity(request) {
  const key = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!key) throw new ApiError(401, 'bad_link');
  const h = sha256(key);
  const { rows: [s] } = await q(
    `SELECT p.*, a.name AS area_name, s.last_used_at AS session_used
       FROM pharmacy_sessions s JOIN pharmacies p ON p.id = s.pharmacy_id JOIN areas a ON a.id = p.area_id
      WHERE s.token_hash = $1 AND p.status <> 'removed' AND s.last_used_at > now() - make_interval(days => $2)`,
    [h, SESSION_DAYS],
  );
  if (s) {
    if (Date.now() - new Date(s.session_used).getTime() > 60_000) {
      await q('UPDATE pharmacy_sessions SET last_used_at = now() WHERE token_hash = $1', [h]);
    }
    return { ph: s, kind: 'session', tokenHash: h };
  }
  const { rows: [p] } = await q(
    `SELECT p.*, a.name AS area_name FROM pharmacies p JOIN areas a ON a.id = p.area_id
      WHERE p.portal_token_hash = $1 AND p.status <> 'removed'`,
    [h],
  );
  if (!p) throw new ApiError(401, 'bad_link');
  return { ph: p, kind: 'invite', tokenHash: h };
}

/** Invite link only: set the first PIN, retire the invite, sign this phone in. */
export async function setupPin(ident, b) {
  if (ident.kind !== 'invite') throw new ApiError(409, 'already_set');
  const problem = pinProblem(b.pin);
  if (problem) throw new ApiError(400, problem);
  const pinHash = await hashPin(b.pin);
  return tx(async (c) => {
    const { rowCount } = await c.query(
      `UPDATE pharmacies SET pin_hash = $2, pin_set_at = now(), pin_failures = 0, pin_locked_until = NULL,
              portal_token_hash = NULL, updated_at = now()
        WHERE id = $1 AND portal_token_hash = $3`,
      [ident.ph.id, pinHash, ident.tokenHash],
    );
    if (!rowCount) throw new ApiError(401, 'bad_link');
    const token = await newSession(c, ident.ph.id);
    return { ok: true, token, shopCode: ident.ph.shop_code };
  });
}

/** Shop ID + PIN -> a session for this phone. */
export async function login(b) {
  const code = String(b.shopCode ?? '').trim().toUpperCase().replace(/\s+/g, '').replace(/^DK-?/, 'DK-');
  const pin = String(b.pin ?? '');
  if (!/^DK-\d{3,8}$/.test(code) || !/^\d{6}$/.test(pin)) throw new ApiError(400, 'wrong_login');
  const { rows: [p] } = await q(
    `SELECT id, pin_hash, pin_failures, pin_locked_until FROM pharmacies WHERE shop_code = $1 AND status <> 'removed'`,
    [code],
  );
  if (!p) {
    await pinMatches(pin, 's1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'); // same timing either way
    throw new ApiError(401, 'wrong_login');
  }
  // Shop exists but never opened its invite: say so, so the owner knows what to do next.
  if (!p.pin_hash) throw new ApiError(409, 'pin_not_set');
  if (p.pin_failures >= HARD_LOCK) throw new ApiError(423, 'locked_reset');
  if (p.pin_locked_until && new Date(p.pin_locked_until) > new Date()) throw new ApiError(423, 'locked');
  if (!(await pinMatches(pin, p.pin_hash))) {
    const n = p.pin_failures + 1;
    await q(
      `UPDATE pharmacies SET pin_failures = $2,
              pin_locked_until = CASE WHEN $2 % ${LOCK_EVERY} = 0 THEN now() + interval '${LOCK_MINUTES} minutes' ELSE pin_locked_until END
        WHERE id = $1`,
      [p.id, n],
    );
    throw new ApiError(n >= HARD_LOCK ? 423 : 401, n >= HARD_LOCK ? 'locked_reset' : n % LOCK_EVERY === 0 ? 'locked' : 'wrong_login');
  }
  return tx(async (c) => {
    await c.query('UPDATE pharmacies SET pin_failures = 0, pin_locked_until = NULL WHERE id = $1', [p.id]);
    return { ok: true, token: await newSession(c, p.id) };
  });
}

/** Signed in: change the PIN (needs the current one). Other phones stay signed in. */
export async function changePin(ident, b) {
  if (ident.kind !== 'session') throw new ApiError(403, 'pin_needed');
  if (!(await pinMatches(String(b.current ?? ''), ident.ph.pin_hash))) throw new ApiError(401, 'wrong_pin');
  const problem = pinProblem(b.pin);
  if (problem) throw new ApiError(400, problem);
  await q('UPDATE pharmacies SET pin_hash = $2, pin_set_at = now(), updated_at = now() WHERE id = $1', [ident.ph.id, await hashPin(b.pin)]);
  return { ok: true };
}

export async function signOut(ident) {
  if (ident.kind === 'session') await q('DELETE FROM pharmacy_sessions WHERE token_hash = $1', [ident.tokenHash]);
  return { ok: true };
}

/** Founder: new one-time invite; clears the PIN, the lock and every signed-in phone. Returns the invite key. */
export async function resetAccess(c, pharmacyId) {
  const key = randomBytes(18).toString('base64url');
  await c.query(
    `UPDATE pharmacies SET portal_token_hash = $2, pin_hash = NULL, pin_set_at = NULL, pin_failures = 0,
            pin_locked_until = NULL, updated_at = now() WHERE id = $1`,
    [pharmacyId, sha256(key)],
  );
  await c.query('DELETE FROM pharmacy_sessions WHERE pharmacy_id = $1', [pharmacyId]);
  return key;
}
