// Founder dashboard API (/api/admin/*), used by the app's /#/admin page.
// Sign-in: one password from ADMIN_PASSWORD. On success the browser gets a signed,
// HttpOnly cookie valid for 12 hours. Nothing about the session is stored in the database.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { q, tx } from './db.js';
import { resetAccess } from './pin.js';
import { ApiError, json } from './errors.js';
import { hit } from './ratelimit.js';
import { removeAllFor } from './push.js';

const SESSION_HOURS = 12;
const STOCK_FRESH_HOURS = 24;
const POSITIVE = ['available', 'arrange', 'call'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const sha256 = (s) => createHash('sha256').update(String(s)).digest();
const iso = (d) => (d ? new Date(d).toISOString() : null);
const clip = (v, n) => String(v ?? '').trim().slice(0, n);
const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN);

/** Indian numbers to 91XXXXXXXXXX (digits only); null if it doesn't look like a phone number. */
function phoneDigits(v) {
  let d = String(v ?? '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) d = '91' + d;
  return d.length >= 11 && d.length <= 15 ? d : null;
}

async function body(request) {
  try {
    const b = await request.json();
    return b && typeof b === 'object' ? b : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------- session

const password = () => process.env.ADMIN_PASSWORD ?? '';
const secret = () => process.env.SESSION_SECRET || createHash('sha256').update(`medfinder-admin:${password()}`).digest('hex');
const sign = (v) => createHmac('sha256', secret()).update(v).digest('base64url');

function cookie(request, value, maxAge) {
  const secure = new URL(request.url).protocol === 'https:' || process.env.VERCEL ? '; Secure' : '';
  return `mf_admin=${value}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

function signedIn(request) {
  if (!password()) return false;
  const c = (request.headers.get('cookie') ?? '').split(/;\s*/).find((x) => x.startsWith('mf_admin='));
  if (!c) return false;
  const [exp, sig] = c.slice('mf_admin='.length).split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const want = Buffer.from(sign(exp));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

async function login(request, id) {
  if (!password()) throw new ApiError(503, 'admin_not_configured');
  await hit('adminLogin', id);
  const b = await body(request);
  if (!timingSafeEqual(sha256(b.password ?? ''), sha256(password()))) throw new ApiError(401, 'wrong_password');
  const exp = String(Date.now() + SESSION_HOURS * 3600_000);
  return json({ ok: true }, 200, { 'set-cookie': cookie(request, `${exp}.${sign(exp)}`, SESSION_HOURS * 3600) });
}

// ---------------------------------------------------------------- reads

async function overview() {
  const { rows: [r] } = await q(
    `SELECT
       (SELECT count(*)::int FROM pharmacy_applications WHERE status = 'new') AS apps,
       (SELECT count(*)::int FROM pharmacies WHERE status = 'active') AS active,
       (SELECT count(*)::int FROM pharmacies p WHERE p.last_seen_at > now() - interval '7 days'
          OR EXISTS (SELECT 1 FROM asks a JOIN answers n ON n.ask_id = a.id WHERE a.pharmacy_id = p.id
                      AND n.source = 'pharmacy' AND n.answered_at > now() - interval '7 days')) AS used,
       (SELECT count(*)::int FROM stock_lists WHERE uploaded_at > now() - make_interval(hours => $1)) AS on_stock,
       (SELECT count(*)::int FROM requests WHERE created_at > now() - interval '7 days') AS searches,
       (SELECT count(*)::int FROM requests r WHERE created_at > now() - interval '7 days'
          AND NOT EXISTS (SELECT 1 FROM asks a WHERE a.request_id = r.id)) AS no_cov,
       (SELECT count(*) FILTER (WHERE n.source IS DISTINCT FROM 'stock_list')::int FROM answers n
          JOIN asks a ON a.id = n.ask_id WHERE a.sent_at > now() - interval '7 days') AS for_ph,
       (SELECT count(*) FILTER (WHERE n.source = 'pharmacy')::int FROM answers n
          JOIN asks a ON a.id = n.ask_id WHERE a.sent_at > now() - interval '7 days') AS answered,
       (SELECT count(*) FILTER (WHERE n.source = 'stock_list')::int FROM answers n
          JOIN asks a ON a.id = n.ask_id WHERE a.sent_at > now() - interval '7 days') AS auto,
       (SELECT count(*)::int FROM requests WHERE created_at > now() - interval '7 days' AND outcome = 'found') AS found,
       (SELECT count(*)::int FROM requests WHERE created_at > now() - interval '7 days' AND outcome = 'not_found') AS not_found,
       (SELECT count(*)::int FROM requests WHERE created_at > now() - interval '7 days' AND outcome = 'did_not_try') AS did_not_try,
       (SELECT count(*)::int FROM ask_messages WHERE created_at > now() - interval '7 days' AND NOT from_customer) AS msg_ph,
       (SELECT count(*)::int FROM ask_messages WHERE created_at > now() - interval '7 days' AND from_customer) AS msg_cu`,
    [STOCK_FRESH_HOURS],
  );
  // Most asked medicines this week, and how often a nearby pharmacy had them (or could get them)
  const { rows: top } = await q(
    `SELECT min(trim(i.name || ' ' || coalesce(i.strength, ''))) AS medicine,
            count(*)::int AS asked,
            count(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM asks a JOIN answers n ON n.ask_id = a.id
               WHERE a.request_id = i.request_id AND n.item_position = i.position
                 AND n.status IN ('available', 'arrange', 'call')))::int AS had
       FROM request_items i JOIN requests r ON r.id = i.request_id
      WHERE r.created_at > now() - interval '7 days'
      GROUP BY lower(trim(i.name || ' ' || coalesce(i.strength, '')))
      ORDER BY asked DESC, medicine
      LIMIT 15`,
  );
  return {
    applicationsWaiting: r.apps,
    pharmacies: { active: r.active, usedThisWeek: r.used, onWhatsapp: 0, onStockList: r.on_stock },
    week: {
      searches: r.searches, noCoverage: r.no_cov, enquiriesForPharmacists: r.for_ph, enquiriesAnswered: r.answered,
      autoAnswered: r.auto, outcomes: { found: r.found, notFound: r.not_found, didNotTry: r.did_not_try },
      messages: { fromPharmacies: r.msg_ph, fromCustomers: r.msg_cu },
    },
    topMedicines: top,
  };
}

async function metrics() {
  const days = 30;
  const { rows: [r] } = await q(
    `WITH rq AS (SELECT * FROM requests WHERE created_at > now() - make_interval(days => $1)),
          an AS (SELECT n.*, a.request_id, a.sent_at FROM answers n JOIN asks a ON a.id = n.ask_id
                   JOIN rq ON rq.id = a.request_id),
          firsts AS (SELECT request_id, extract(epoch FROM min(answered_at - sent_at)) AS s
                       FROM an WHERE source = 'pharmacy' GROUP BY request_id)
     SELECT (SELECT count(*)::int FROM rq) AS searches,
            (SELECT count(*)::int FROM rq WHERE NOT EXISTS (SELECT 1 FROM asks a WHERE a.request_id = rq.id)) AS no_cov,
            (SELECT count(DISTINCT request_id)::int FROM an WHERE answered_at IS NOT NULL) AS any_reply,
            (SELECT count(DISTINCT request_id)::int FROM an WHERE status = ANY($2::answer_status[])) AS positive,
            (SELECT count(*)::int FROM an WHERE source IS DISTINCT FROM 'stock_list') AS for_ph,
            (SELECT count(*)::int FROM an WHERE source = 'pharmacy') AS answered,
            (SELECT count(*)::int FROM an WHERE source = 'stock_list') AS auto,
            (SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY s))::int FROM firsts) AS median_first,
            (SELECT count(*)::int FROM firsts) AS sample,
            (SELECT count(*)::int FROM rq WHERE outcome = 'found') AS found,
            (SELECT count(*)::int FROM rq WHERE outcome = 'not_found') AS not_found,
            (SELECT count(*)::int FROM rq WHERE outcome = 'did_not_try') AS did_not_try`,
    [days, POSITIVE],
  );
  return {
    days, searches: r.searches, noCoverage: r.no_cov, searchesWithAnyReply: r.any_reply,
    searchesWithPositiveReply: r.positive, enquiriesForPharmacists: r.for_ph, enquiriesAnswered: r.answered,
    autoAnswered: r.auto, medianFirstReplySeconds: r.median_first, firstReplySample: r.sample,
    outcomes: { found: r.found, notFound: r.not_found, didNotTry: r.did_not_try },
  };
}

async function pharmacyStats() {
  const { rows } = await q(
    `WITH a30 AS (SELECT a.* FROM asks a WHERE a.sent_at > now() - interval '30 days'),
          per_ask AS (SELECT a.id, a.pharmacy_id, a.request_id, a.sent_at,
                             min(n.answered_at) FILTER (WHERE n.source = 'pharmacy') AS first_reply,
                             count(*) FILTER (WHERE n.source = 'stock_list') AS auto,
                             bool_or(n.source = 'stock_list' AND n.status = 'available') AS auto_yes
                        FROM a30 a JOIN answers n ON n.ask_id = a.id
                       GROUP BY a.id, a.pharmacy_id, a.request_id, a.sent_at)
     SELECT p.id, p.name, p.status, p.last_seen_at, l.uploaded_at AS stock_at,
            (l.uploaded_at > now() - make_interval(hours => $1)) AS stock_fresh,
            (SELECT count(*)::int FROM stock_items i WHERE i.pharmacy_id = p.id) AS stock_items,
            count(pa.id)::int AS asked,
            count(pa.first_reply)::int AS replied,
            round(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM pa.first_reply - pa.sent_at)))::int AS median_s,
            max(pa.first_reply) AS last_reply,
            COALESCE(sum(pa.auto), 0)::int AS auto,
            count(*) FILTER (WHERE pa.auto_yes AND r.outcome = 'found')::int AS stock_found,
            count(*) FILTER (WHERE pa.auto_yes AND r.outcome = 'not_found')::int AS stock_not_found
       FROM pharmacies p
       LEFT JOIN stock_lists l ON l.pharmacy_id = p.id
       LEFT JOIN per_ask pa ON pa.pharmacy_id = p.id
       LEFT JOIN requests r ON r.id = pa.request_id
      WHERE p.status <> 'removed'
      GROUP BY p.id, l.uploaded_at
      ORDER BY p.name`,
    [STOCK_FRESH_HOURS],
  );
  return rows.map((r) => ({
    id: r.id, name: r.name, status: r.status, asked: r.asked, replied: r.replied, medianReplySeconds: r.median_s,
    lastReplyAt: iso(r.last_reply), lastSeenAt: iso(r.last_seen_at), stockUpdatedAt: iso(r.stock_at),
    stockFresh: !!r.stock_fresh, stockItems: r.stock_items, autoAnswered: r.auto, stockFound: r.stock_found,
    stockNotFound: r.stock_not_found, onWhatsapp: false, viaWhatsapp: 0,
  }));
}

async function pharmacies() {
  const { rows } = await q(
    `SELECT p.*, a.name AS area,
            (SELECT count(*)::int FROM pharmacy_sessions s WHERE s.pharmacy_id = p.id) AS phones
       FROM pharmacies p JOIN areas a ON a.id = p.area_id
      ORDER BY (p.status = 'removed'), a.id, p.name`,
  );
  return rows.map((p) => ({
    _id: p.id, id: p.id, name: p.name, address: p.address, area: p.area, phone: p.phone, hours: p.hours,
    open24: p.open_24h, maxPerDay: p.max_per_day, status: p.status, lat: p.lat, lng: p.lng,
    licenceNumber: p.licence_number ?? '', licenceVerified: !!p.licence_verified_at,
    licenceVerifiedBy: p.licence_verified_by, licenceSource: p.licence_source,
    optInAt: iso(p.opt_in_at), optInEvidence: p.opt_in_evidence,
    whatsapp: p.whatsapp, whatsappOptInAt: iso(p.whatsapp_opt_in_at),
    hasPortalLink: p.portal_token_hash != null, language: p.language,
    shopCode: p.shop_code, pinSet: !!p.pin_hash, phones: p.phones,
  }));
}

async function applications() {
  const { rows } = await q(
    `SELECT * FROM pharmacy_applications WHERE status = 'new' ORDER BY created_at DESC LIMIT 200`,
  );
  return rows.map((a) => {
    const phone = phoneDigits(a.phone) ?? String(a.phone).replace(/\D/g, '');
    return {
      _id: a.id, shopName: a.shop_name, ownerName: a.owner_name, phone,
      whatsapp: a.whatsapp ? phoneDigits(a.whatsapp) ?? String(a.whatsapp).replace(/\D/g, '') : phone,
      address: a.address ?? '', area: a.area ?? '', licenceNumber: a.licence_number ?? '', note: a.note ?? '',
      createdAt: iso(a.created_at),
    };
  });
}

async function recentRequests() {
  const { rows } = await q(
    `SELECT r.no_name, r.created_at, r.tonight, r.outcome, ar.name AS area,
            COALESCE((SELECT json_agg(trim(i.name || ' ' || COALESCE(i.strength,'')) ORDER BY i.position)
                        FROM request_items i WHERE i.request_id = r.id), '[]'::json) AS items,
            COALESCE((SELECT json_agg(p.kind) FROM request_photos p WHERE p.request_id = r.id), '[]'::json) AS photos,
            (SELECT count(*)::int FROM asks a WHERE a.request_id = r.id) AS asked,
            (SELECT count(*)::int FROM asks a WHERE a.request_id = r.id
                AND EXISTS (SELECT 1 FROM answers n WHERE n.ask_id = a.id AND n.answered_at IS NOT NULL)) AS answered,
            (SELECT count(*)::int FROM asks a WHERE a.request_id = r.id
                AND EXISTS (SELECT 1 FROM answers n WHERE n.ask_id = a.id AND n.status = ANY($1::answer_status[]))) AS positive
       FROM requests r JOIN areas ar ON ar.id = r.area_id
      ORDER BY r.created_at DESC LIMIT 50`,
    [POSITIVE],
  );
  return rows.map((r) => ({
    items: r.items, noName: r.no_name, createdAt: iso(r.created_at), area: r.area, tonight: r.tonight,
    photos: r.photos, asked: r.asked, answered: r.answered, positive: r.positive, outcome: r.outcome,
  }));
}

// ---------------------------------------------------------------- changes

async function addPharmacy(request) {
  const b = await body(request);
  const name = clip(b.name, 120);
  const address = clip(b.address, 200);
  const { rows: [area] } = await q('SELECT id FROM areas WHERE name = $1', [b.area]);
  const lat = num(b.lat);
  const lng = num(b.lng);
  const maxPerDay = Math.round(num(b.maxPerDay ?? 20));
  const okLat = Number.isFinite(lat) && lat >= -90 && lat <= 90;
  const okLng = Number.isFinite(lng) && lng >= -180 && lng <= 180;
  if (!name || !address || !area || !okLat || !okLng || !(maxPerDay >= 1 && maxPerDay <= 200)) {
    throw new ApiError(400, 'invalid_input');
  }
  const phone = phoneDigits(b.phone);
  if (!phone) throw new ApiError(400, 'bad_phone');
  const open24 = b.open24 === true;
  // Active straight away, with its private link: the founder adds shops in person and sends the link.
  const key = randomBytes(18).toString('base64url');
  const { rows: [p] } = await q(
    `INSERT INTO pharmacies (name, address, area_id, phone, hours, lat, lng, open_24h, max_per_day,
                             licence_number, language, status, portal_token_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'active', $12) RETURNING id, shop_code`,
    [name, address, area.id, `+${phone}`, clip(b.hours, 60) || (open24 ? '24 hours' : ''), lat, lng, open24,
      maxPerDay, clip(b.licenceNumber, 100), b.language === 'hi' ? 'hi' : 'en', sha256(key)],
  );
  return { ok: true, id: p.id, shopCode: p.shop_code, link: portalLink(request, key) };
}

const portalLink = (request, key) => `${process.env.PUBLIC_URL ?? new URL(request.url).origin}/#/p/${key}`;

async function pharmacyAction(request, id, action) {
  if (!UUID.test(id)) throw new ApiError(404, 'not_found');
  const { rows: [p] } = await q('SELECT * FROM pharmacies WHERE id = $1', [id]);
  if (!p) throw new ApiError(404, 'not_found');
  const b = await body(request);
  const set = (sql, params = []) =>
    q(`UPDATE pharmacies SET ${sql}, updated_at = now() WHERE id = $1`, [id, ...params]);

  switch (action) {
    case 'licence': {
      const by = clip(b.verifiedBy, 100);
      const src = clip(b.source, 300);
      if (!by || !src) throw new ApiError(400, 'invalid_input');
      await set('licence_verified_by = $2, licence_source = $3, licence_verified_at = now()', [by, src]);
      return { ok: true };
    }
    case 'opt-in': {
      const ev = clip(b.evidence, 300);
      if (!ev) throw new ApiError(400, 'invalid_input');
      await set('opt_in_evidence = $2, opt_in_at = now()', [ev]);
      return { ok: true };
    }
    case 'whatsapp': {
      const n = phoneDigits(b.number);
      const ev = clip(b.evidence, 300);
      if (!n) throw new ApiError(400, 'bad_phone');
      if (!ev) throw new ApiError(400, 'invalid_input');
      const { rows: clash } = await q(
        `SELECT 1 FROM pharmacies WHERE whatsapp = $1 AND id <> $2 AND status <> 'removed'`, [n, id],
      );
      if (clash.length) throw new ApiError(409, 'number_in_use');
      await set('whatsapp = $2, whatsapp_evidence = $3, whatsapp_opt_in_at = now()', [n, ev]);
      return { ok: true };
    }
    case 'whatsapp-off':
      await set('whatsapp_opt_in_at = NULL');
      return { ok: true };
    case 'status': {
      if (!['active', 'paused', 'removed', 'inactive'].includes(b.status)) throw new ApiError(400, 'invalid_input');
      // Licence check and opt-in are optional records; they don't block activation.
      await set(
        b.status === 'removed' ? 'status = $2::pharmacy_status, portal_token_hash = NULL' : 'status = $2::pharmacy_status',
        [b.status],
      );
      if (b.status === 'removed') {
        await removeAllFor(id); // its phones stop getting alerts
        await q('DELETE FROM pharmacy_sessions WHERE pharmacy_id = $1', [id]); // and are signed out
      }
      return { ok: true };
    }
    case 'portal-link': {
      if (p.status === 'removed') throw new ApiError(409, 'removed');
      // Reset access: new one-time invite; the PIN and every signed-in phone are cleared.
      const key = await tx((c) => resetAccess(c, id));
      await removeAllFor(id); // phones that were signed in stop getting alerts
      return { ok: true, shopCode: p.shop_code, link: portalLink(request, key) };
    }
    default:
      throw new ApiError(404, 'not_found');
  }
}

async function applicationStatus(request, id) {
  const b = await body(request);
  if (!UUID.test(id) || !['converted', 'dismissed'].includes(b.status)) throw new ApiError(400, 'invalid_input');
  const { rowCount } = await q(
    'UPDATE pharmacy_applications SET status = $2::application_status WHERE id = $1', [id, b.status],
  );
  if (!rowCount) throw new ApiError(404, 'not_found');
  return { ok: true };
}

// ---------------------------------------------------------------- router

/** Handles /api/admin/<sub>. Returns plain data or a Response. */
export async function admin(request, sub, method, id) {
  if (sub === 'login' && method === 'POST') return login(request, id);
  if (sub === 'logout' && method === 'POST') return json({ ok: true }, 200, { 'set-cookie': cookie(request, '', 0) });
  if (!signedIn(request)) throw new ApiError(401, 'not_signed_in');

  if (method === 'GET') {
    if (sub === 'overview') return overview();
    if (sub === 'metrics') return metrics();
    if (sub === 'pharmacy-stats') return pharmacyStats();
    if (sub === 'pharmacies') return pharmacies();
    if (sub === 'applications') return applications();
    if (sub === 'requests') return recentRequests();
    if (sub === 'whatsapp-outbox') return []; // WhatsApp sending isn't built yet
  }
  if (method === 'POST') {
    let m;
    if (sub === 'pharmacies') return addPharmacy(request);
    if ((m = /^pharmacies\/([^/]+)\/([a-z-]+)$/.exec(sub))) return pharmacyAction(request, m[1], m[2]);
    if ((m = /^applications\/([^/]+)\/status$/.exec(sub))) return applicationStatus(request, m[1]);
  }
  throw new ApiError(404, 'not_found');
}
