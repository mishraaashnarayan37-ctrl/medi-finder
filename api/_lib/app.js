// Dawakhana API: patient, pharmacy and founder-dashboard routes.
// Framework-free: takes a Web Request, returns a Web Response.
// Used by api/router.js on Vercel and by server/dev.mjs locally.

import { createHash, randomBytes } from 'node:crypto';
import { q, tx } from './db.js';
import { indexStock, matchStock } from './stock.js';
import { RateLimitError, cleanupRateLimits, clientId, hit, hitRead } from './ratelimit.js';
import { ApiError, json } from './errors.js';
import { admin } from './admin.js';
import { changePin, login, portalIdentity, setupPin, signOut } from './pin.js';
import { later, notifyPharmacies, notifyReply, publicKey, removeSubscription, saveSubscription } from './push.js';

const REPLY_WINDOW_MIN = Number(process.env.REPLY_WINDOW_MIN ?? 10);
const RETENTION_DAYS = 7;
const PHOTO_RETENTION_HOURS = 24;
const STOCK_FRESH_HOURS = 24;
const MAX_ITEMS = 5;
const MAX_PHOTO_BYTES = 3 * 1024 * 1024;
const FIRST_RADIUS_KM = 3;
const FIRST_LIMIT = 5; // pharmacies asked first
const MIN_FIRST = 3; // if fewer than this are within 3 km, top up to 5 from further out
const WIDE_RADIUS_KM = 25; // later rounds reach this far (nearest first), e.g. Boisar to Palghar
const WIDE_LIMIT = 5; // pharmacies added per round (by the customer, or automatically)
const MAX_ROUNDS = 4; // first round + 3 more: up to 20 pharmacies per search
const AUTO_WIDEN_GRACE_MIN = 30; // only auto-widen while the reply window ended less than this long ago
const NEARBY_RADIUS_KM = 10;
const NEARBY_LIMIT = 20;
const POSITIVE = ['available', 'arrange', 'call'];
const MAX_MESSAGES = 10; // per enquiry, from each side (pharmacy, customer)
const MESSAGE_MAX = 300;
const FORMS = new Set(['tablet', 'syrup', 'injection', 'other']);

const sha256 = (s) => createHash('sha256').update(String(s)).digest();
const newToken = () => randomBytes(18).toString('base64url');
const iso = (d) => (d ? new Date(d).toISOString() : null);
const clip = (v, n) => String(v ?? '').trim().slice(0, n);
const digits = (v) => String(v ?? '').replace(/\D/g, '');

async function readJson(request) {
  try {
    return (await request.json()) ?? {};
  } catch {
    throw new ApiError(400, 'bad_request');
  }
}

// ---------------------------------------------------------------- shared

async function getAreas() {
  const { rows } = await q('SELECT id, name, lat, lng FROM areas ORDER BY id');
  return rows;
}

function answerOut(a) {
  if (a.status === 'waiting' || a.status === 'asking') return { status: a.status };
  return {
    status: a.status,
    ...(a.arrange_when ? { when: a.arrange_when } : {}),
    at: iso(a.answered_at),
    late: a.late,
    ...(a.source === 'stock_list' ? { source: 'stock', listAt: iso(a.stock_list_at) } : {}),
  };
}

// Messages a pharmacy sent for one ask, oldest first (alias of asks must be k).
const MESSAGES_AGG = `
  (SELECT coalesce(json_agg(json_build_object('text', m.body, 'callMe', m.call_me, 'phone', m.phone, 'at', m.created_at, 'fromCustomer', m.from_customer)
                            ORDER BY m.created_at), '[]')
     FROM ask_messages m WHERE m.ask_id = k.id)`;

const messageOut = (m) => ({
  text: m.text, callMe: m.callMe, ...(m.callMe && m.phone ? { phone: m.phone } : {}), at: iso(m.at),
  ...(m.fromCustomer ? { fromCustomer: true } : {}),
});

const ANSWERS_AGG = `
  json_agg(json_build_object(
    'status', an.status, 'arrange_when', an.arrange_when, 'source', an.source,
    'stock_list_at', an.stock_list_at, 'answered_at', an.answered_at, 'late', an.late
  ) ORDER BY an.item_position)`;

/** Pick pharmacies near a point and send them the request. */
async function sendAsks(client, req, items, { lat, lng, radiusKm, limit, exclude = [] }) {
  const { rows: picks } = await client.query(
    `SELECT p.id, round(km_between($1, $2, p.lat, p.lng)::numeric, 1) AS dist
       FROM pharmacies p
      WHERE p.status = 'active'
        AND ($3::boolean = false OR p.open_24h)
        AND NOT (p.id = ANY($4::uuid[]))
        AND km_between($1, $2, p.lat, p.lng) <= $5
        AND (SELECT count(*) FROM asks x
              WHERE x.pharmacy_id = p.id
                AND x.sent_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')
            ) < p.max_per_day
      ORDER BY dist
      LIMIT $6`,
    [lat, lng, req.tonight, exclude, radiusKm, limit],
  );

  const n = Math.max(1, items.length);
  for (const pick of picks) {
    const { rows: [ask] } = await client.query(
      'INSERT INTO asks (request_id, pharmacy_id, distance_km) VALUES ($1, $2, $3) RETURNING id',
      [req.id, pick.id, pick.dist],
    );

    // Answer straight away from a fresh stock list, if the pharmacy uploaded one
    let indexed = null;
    let listAt = null;
    if (items.length) {
      const { rows: [list] } = await client.query(
        `SELECT uploaded_at FROM stock_lists
          WHERE pharmacy_id = $1 AND uploaded_at > now() - make_interval(hours => $2)`,
        [pick.id, STOCK_FRESH_HOURS],
      );
      if (list) {
        listAt = list.uploaded_at;
        const { rows } = await client.query('SELECT name, qty FROM stock_items WHERE pharmacy_id = $1', [pick.id]);
        indexed = indexStock(rows);
      }
    }

    for (let i = 0; i < n; i++) {
      const hit = indexed && items[i] && !req.no_name ? matchStock(items[i], indexed) : null;
      if (hit) {
        await client.query(
          `INSERT INTO answers (ask_id, item_position, status, source, stock_list_at, answered_at)
           VALUES ($1, $2, $3, 'stock_list', $4, now())`,
          [ask.id, i, hit.inStock ? 'available' : 'unavailable', listAt],
        );
      } else {
        await client.query('INSERT INTO answers (ask_id, item_position) VALUES ($1, $2)', [ask.id, i]);
      }
    }
  }
  return picks;
}

/** Where a request's distances are measured from: the customer's location, or their area's centre. */
async function originOf(client, r) {
  if (r.near_lat != null) return { lat: r.near_lat, lng: r.near_lng };
  return (await client.query('SELECT lat, lng FROM areas WHERE id = $1', [r.area_id])).rows[0];
}

/**
 * Ask up to WIDE_LIMIT more pharmacies within WIDE_RADIUS_KM, nearest first. The caller must already
 * have claimed the round (rounds + 1). Restarts the reply window only if someone new was asked;
 * if nobody is left to ask, no further rounds are tried.
 */
async function widenAsks(c, r) {
  const { rows: asked } = await c.query('SELECT pharmacy_id FROM asks WHERE request_id = $1', [r.id]);
  const { rows: items } = await c.query(
    `SELECT name, coalesce(strength, '') AS strength FROM request_items WHERE request_id = $1 ORDER BY position`,
    [r.id],
  );
  const origin = await originOf(c, r);
  const picks = await sendAsks(c, r, items, {
    lat: origin.lat, lng: origin.lng, radiusKm: WIDE_RADIUS_KM, limit: WIDE_LIMIT,
    exclude: asked.map((a) => a.pharmacy_id),
  });
  if (picks.length) {
    await c.query('UPDATE requests SET expires_at = now() + make_interval(mins => $2) WHERE id = $1', [r.id, REPLY_WINDOW_MIN]);
  } else {
    await c.query('UPDATE requests SET rounds = $2 WHERE id = $1', [r.id, MAX_ROUNDS]);
  }
  return picks;
}

/** Claims the next round for a request (one caller wins), or null if no more rounds are allowed. */
async function claimRound(c, id, extraWhere = '') {
  const { rows: [claimed] } = await c.query(
    `UPDATE requests SET rounds = rounds + 1, widened = true
      WHERE id = $1 AND rounds < $2 AND outcome IS NULL ${extraWhere}
      RETURNING id, area_id, near_lat, near_lng, tonight, no_name`,
    [id, MAX_ROUNDS],
  );
  return claimed ?? null;
}

/**
 * Nobody has it yet? Ask the next 5 nearest pharmacies, as soon as everyone asked so far has said no,
 * or when the reply window ends (within a 30-minute grace). Up to MAX_ROUNDS rounds.
 * Runs when the customer's results page checks for updates and after each pharmacy reply,
 * so no scheduler is needed.
 */
async function autoWiden(r) {
  if (r.arrange_asked || r.outcome || r.rounds >= MAX_ROUNDS) return false;
  const ended = new Date(r.expires_at).getTime();
  if (Date.now() - ended > AUTO_WIDEN_GRACE_MIN * 60_000) return false;
  return tx(async (c) => {
    const claimed = await claimRound(c, r.id, `AND NOT arrange_asked
          AND NOT EXISTS (SELECT 1 FROM asks k JOIN answers an ON an.ask_id = k.id
                           WHERE k.request_id = $1 AND an.status = ANY('{available,arrange,call}'::answer_status[]))
          AND (expires_at <= now() OR NOT EXISTS (
                SELECT 1 FROM asks k JOIN answers an ON an.ask_id = k.id
                 WHERE k.request_id = $1 AND an.status IN ('waiting', 'asking')))`);
    if (!claimed) return false;
    const picks = await widenAsks(c, claimed);
    later(notifyPharmacies(r.id, picks.map((p) => p.id)));
    return picks.length > 0;
  });
}

async function cleanup() {
  await q(`DELETE FROM requests WHERE created_at < now() - make_interval(days => $1)`, [RETENTION_DAYS]);
  await q(`DELETE FROM request_photos WHERE created_at < now() - make_interval(hours => $1)`, [PHOTO_RETENTION_HOURS]);
  await cleanupRateLimits();
}

// ---------------------------------------------------------------- public

/** Operator and grievance officer, published on the Privacy and Terms pages. Set in Vercel environment variables. */
function contactDetails() {
  const e = process.env;
  const c = {
    operator: clip(e.OPERATOR_NAME, 120), name: clip(e.GRIEVANCE_NAME, 120), email: clip(e.GRIEVANCE_EMAIL, 120),
    phone: clip(e.GRIEVANCE_PHONE, 30), address: clip(e.GRIEVANCE_ADDRESS, 300),
  };
  return c.name && (c.email || c.phone) ? c : null;
}

async function config(request) {
  const areas = await getAreas();
  return {
    demo: false,
    areas: areas.map((a) => a.name),
    areaCenters: areas.map((a) => ({ name: a.name, lat: a.lat, lng: a.lng })),
    maxItems: MAX_ITEMS,
    replyWindowMin: REPLY_WINDOW_MIN,
    retentionDays: RETENTION_DAYS,
    photoRetentionHours: PHOTO_RETENTION_HOURS,
    publicUrl: process.env.PUBLIC_URL ?? new URL(request.url).origin,
    whatsapp: false,
    prescriptionPhotos: true,
    contact: contactDetails(),
  };
}

async function nearbyPharmacies(url) {
  const sp = url.searchParams;
  let point = null;
  if (sp.get('lat') && sp.get('lng')) {
    point = { lat: Number(sp.get('lat')), lng: Number(sp.get('lng')) };
    if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng)) point = null;
  } else if (sp.get('area')) {
    const { rows: [a] } = await q('SELECT lat, lng FROM areas WHERE name = $1', [sp.get('area')]);
    point = a ?? null;
  }
  if (!point) throw new ApiError(400, 'need_area_or_location');

  const { rows } = await q(
    `SELECT p.name, p.address, a.name AS area, p.phone, p.hours, p.open_24h, p.lat, p.lng,
            round(km_between($1, $2, p.lat, p.lng)::numeric, 1)::float AS dist
       FROM pharmacies p JOIN areas a ON a.id = p.area_id
      WHERE p.status = 'active' AND km_between($1, $2, p.lat, p.lng) <= $3
      ORDER BY dist
      LIMIT $4`,
    [point.lat, point.lng, NEARBY_RADIUS_KM, NEARBY_LIMIT],
  );
  return rows.map((r) => ({
    name: r.name, address: r.address, area: r.area, phone: r.phone, hours: r.hours,
    open24: r.open_24h, lat: r.lat, lng: r.lng, distanceKm: r.dist,
  }));
}

async function apply(request) {
  const b = await readJson(request);
  if (digits(b.phone).length < 10) throw new ApiError(400, 'bad_phone');
  if (clip(b.whatsapp, 100) && digits(b.whatsapp).length < 10) throw new ApiError(400, 'bad_whatsapp');
  if (!clip(b.shopName, 100)) throw new ApiError(400, 'bad_request');
  await q(
    `INSERT INTO pharmacy_applications
       (shop_name, owner_name, phone, whatsapp, address, licence_number, area, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      clip(b.shopName, 100), clip(b.ownerName, 100), clip(b.phone, 100), clip(b.whatsapp, 100) || null,
      clip(b.address, 200), clip(b.licenceNumber, 100) || null, clip(b.area, 100), clip(b.note, 500) || null,
    ],
  );
  return { ok: true };
}

async function readPhoto(file) {
  if (!file || typeof file === 'string') return null;
  if (!/^image\//.test(file.type || 'image/jpeg') || file.size > MAX_PHOTO_BYTES || file.size === 0) {
    throw new ApiError(400, 'bad_image');
  }
  return { type: file.type || 'image/jpeg', data: Buffer.from(await file.arrayBuffer()) };
}

async function createRequest(request) {
  let form;
  try {
    form = await request.formData();
  } catch {
    throw new ApiError(400, 'bad_request');
  }
  let payload;
  try {
    payload = JSON.parse(String(form.get('payload') ?? '{}'));
  } catch {
    throw new ApiError(400, 'bad_request');
  }

  const items = (Array.isArray(payload.items) ? payload.items : [])
    .filter((it) => clip(it?.name, 100))
    .slice(0, MAX_ITEMS)
    .map((it) => ({
      name: clip(it.name, 100),
      strength: clip(it.strength, 40),
      qty: clip(it.qty, 40),
      form: FORMS.has(it.form) ? it.form : 'other',
    }));
  const strip = await readPhoto(form.get('strip'));
  const crop = await readPhoto(form.get('crop')); // the part of a prescription the customer chose (and ticked)
  if (!items.length && !strip && !crop) throw new ApiError(400, 'need_name_or_photo');

  const areas = await getAreas();
  let near = null;
  let area;
  if (payload.near && Number.isFinite(+payload.near.lat) && Number.isFinite(+payload.near.lng)) {
    near = { lat: +payload.near.lat, lng: +payload.near.lng };
    const d = (a) => (a.lat - near.lat) ** 2 + ((a.lng - near.lng) * Math.cos((near.lat * Math.PI) / 180)) ** 2;
    area = [...areas].sort((x, y) => d(x) - d(y))[0];
  } else {
    area = areas.find((a) => a.name === payload.area);
  }
  if (!area) throw new ApiError(400, 'need_area_or_location');

  await cleanup().catch(() => {});

  const token = newToken();
  const { requestId, asked } = await tx(async (c) => {
    const { rows: [req] } = await c.query(
      `INSERT INTO requests (token_hash, area_id, near_lat, near_lng, tonight, no_name, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7))
       RETURNING id, tonight, no_name`,
      [sha256(token), area.id, near?.lat ?? null, near?.lng ?? null, !!payload.tonight, !items.length, REPLY_WINDOW_MIN],
    );
    for (const [i, it] of items.entries()) {
      await c.query(
        `INSERT INTO request_items (request_id, position, name, strength, quantity, form)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [req.id, i, it.name, it.strength || null, it.qty || null, it.form],
      );
    }
    if (strip) {
      await c.query(
        `INSERT INTO request_photos (request_id, kind, content_type, data) VALUES ($1, 'strip', $2, $3)`,
        [req.id, strip.type, strip.data],
      );
    }
    if (crop) {
      await c.query(
        `INSERT INTO request_photos (request_id, kind, content_type, data) VALUES ($1, 'crop', $2, $3)`,
        [req.id, crop.type, crop.data],
      );
    }
    const origin = near ?? area;
    const first = await sendAsks(c, req, items, { lat: origin.lat, lng: origin.lng, radiusKm: FIRST_RADIUS_KM, limit: FIRST_LIMIT });
    // Few pharmacies close by: top up to FIRST_LIMIT from further out straight away
    let more = [];
    if (first.length < MIN_FIRST) {
      more = await sendAsks(c, req, items, {
        lat: origin.lat, lng: origin.lng, radiusKm: WIDE_RADIUS_KM, limit: FIRST_LIMIT - first.length,
        exclude: first.map((p) => p.id),
      });
    }
    return { requestId: req.id, asked: [...first, ...more].map((p) => p.id) };
  });
  // Alert the asked pharmacies' phones after the customer has their answer
  later(notifyPharmacies(requestId, asked));
  return { token };
}

async function findRequest(token, client = null) {
  const run = client ? client.query.bind(client) : q;
  const { rows: [r] } = await run(
    `SELECT r.*, a.name AS area_name FROM requests r JOIN areas a ON a.id = r.area_id
      WHERE r.token_hash = $1 AND r.created_at > now() - make_interval(days => $2)`,
    [sha256(token), RETENTION_DAYS],
  );
  if (!r) throw new ApiError(404, 'not_found');
  return r;
}

async function itemsOf(requestId) {
  const { rows } = await q(
    `SELECT name, coalesce(strength, '') AS strength, coalesce(quantity, '') AS qty, form
       FROM request_items WHERE request_id = $1 ORDER BY position`,
    [requestId],
  );
  return rows;
}

async function photoFlags(requestId) {
  const { rows } = await q(
    `SELECT kind FROM request_photos
      WHERE request_id = $1 AND created_at > now() - make_interval(hours => $2)`,
    [requestId, PHOTO_RETENTION_HOURS],
  );
  const kinds = new Set(rows.map((r) => r.kind));
  return { strip: kinds.has('strip'), crop: kinds.has('crop') };
}

async function getRequest(token) {
  let r = await findRequest(token);
  if (await autoWiden(r)) r = await findRequest(token);
  const [items, photos, { rows: phs }] = await Promise.all([
    itemsOf(r.id),
    photoFlags(r.id),
    q(
      `SELECT k.id AS ask_id, p.name, p.address, a.name AS area, p.phone, p.lat, p.lng, p.hours, p.open_24h,
              k.distance_km::float AS dist, ${ANSWERS_AGG} AS answers, ${MESSAGES_AGG} AS messages
         FROM asks k
         JOIN pharmacies p ON p.id = k.pharmacy_id
         JOIN areas a ON a.id = p.area_id
         JOIN answers an ON an.ask_id = k.id
        WHERE k.request_id = $1
        GROUP BY k.id, p.id, a.name
        ORDER BY k.distance_km, k.sent_at`,
      [r.id],
    ),
  ]);
  return {
    items,
    noName: r.no_name,
    area: r.area_name,
    nearMe: r.near_lat != null,
    tonight: r.tonight,
    demo: false,
    createdAt: iso(r.created_at),
    expiresAt: iso(r.expires_at),
    closed: Date.now() > new Date(r.expires_at).getTime(),
    arrangeAsked: r.arrange_asked,
    // true when no more pharmacies can be asked for this search
    wide: r.rounds >= MAX_ROUNDS,
    rounds: r.rounds,
    outcome: r.outcome,
    waLink: null,
    waLinked: false,
    photos,
    pharmacies: phs.map((p) => ({
      id: p.ask_id, name: p.name, address: p.address, area: p.area, phone: p.phone, lat: p.lat, lng: p.lng,
      hours: p.hours, open24: p.open_24h, distanceKm: p.dist, answers: p.answers.map(answerOut),
      messages: p.messages.map(messageOut),
    })),
  };
}

async function requestAction(token, action, request) {
  const body = await readJson(request);
  return tx(async (c) => {
    const r = await findRequest(token, c);
    await c.query('SELECT 1 FROM requests WHERE id = $1 FOR UPDATE', [r.id]);

    if (action === 'outcome') {
      const { rowCount } = await c.query(
        'UPDATE requests SET outcome = $2 WHERE id = $1 AND outcome IS NULL',
        [r.id, clip(body.outcome, 40) || 'unknown'],
      );
      if (!rowCount) throw new ApiError(409, 'already_recorded');
      return { ok: true };
    }

    if (action === 'arrange') {
      const { rowCount } = await c.query(
        `UPDATE requests SET arrange_asked = true, expires_at = now() + make_interval(mins => $2)
          WHERE id = $1 AND NOT arrange_asked`,
        [r.id, REPLY_WINDOW_MIN],
      );
      if (!rowCount) throw new ApiError(409, 'already_asked');
      await c.query(
        `UPDATE answers SET status = 'asking', answered_at = NULL, source = NULL,
                stock_list_at = NULL, arrange_when = NULL, late = false
          WHERE status = 'unavailable' AND ask_id IN (SELECT id FROM asks WHERE request_id = $1)`,
        [r.id],
      );
      return { ok: true };
    }

    // wider (the customer tapped "ask more pharmacies")
    const claimed = await claimRound(c, r.id);
    if (!claimed) throw new ApiError(409, 'already_wide');
    const picks = await widenAsks(c, claimed);
    later(notifyPharmacies(r.id, picks.map((p) => p.id)));
    return { ok: true };
  });
}

/** The customer replies to a pharmacy that wrote to them. Their phone number is never asked for. */
async function customerMessage(token, request) {
  const b = await readJson(request);
  const text = clip(b.text, MESSAGE_MAX).replace(/\s+/g, ' ');
  if (!text) throw new ApiError(400, 'empty_message');
  const pharmacyId = await tx(async (c) => {
    const r = await findRequest(token, c);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(b.askId ?? ''))) {
      throw new ApiError(404, 'not_found');
    }
    const { rows: [k] } = await c.query(
      'SELECT id, pharmacy_id FROM asks WHERE id = $1 AND request_id = $2 FOR UPDATE',
      [String(b.askId ?? ''), r.id],
    );
    if (!k) throw new ApiError(404, 'not_found');
    const { rows: [m] } = await c.query(
      `SELECT count(*) FILTER (WHERE NOT from_customer)::int AS ph, count(*) FILTER (WHERE from_customer)::int AS me
         FROM ask_messages WHERE ask_id = $1`,
      [k.id],
    );
    if (!m.ph) throw new ApiError(409, 'no_conversation'); // customers can only reply, not start chats
    if (m.me >= MAX_MESSAGES) throw new ApiError(429, 'too_many_messages');
    await c.query('INSERT INTO ask_messages (ask_id, body, from_customer) VALUES ($1, $2, true)', [k.id, text]);
    return k.pharmacy_id;
  });
  later(notifyReply(pharmacyId, text));
  return { ok: true };
}

/** The customer deletes their search now: request, answers, messages and photos (DPDP right to erasure). */
async function deleteRequest(token) {
  const r = await findRequest(token);
  await q('DELETE FROM requests WHERE id = $1', [r.id]);
  return { ok: true };
}

async function photoResponse(requestId, kind) {
  const { rows: [p] } = await q(
    `SELECT content_type, data FROM request_photos
      WHERE request_id = $1 AND kind = $2 AND created_at > now() - make_interval(hours => $3)`,
    [requestId, kind, PHOTO_RETENTION_HOURS],
  );
  if (!p) throw new ApiError(404, 'not_found');
  return new Response(p.data, {
    headers: { 'content-type': p.content_type, 'cache-control': 'private, no-store' },
  });
}

// ---------------------------------------------------------------- pharmacy portal


async function portalInbox(ph) {
  const { rows } = await q(
    `SELECT k.id, k.sent_at, r.id AS request_id, r.expires_at, r.no_name, r.tonight, ar.name AS area,
            ${ANSWERS_AGG} AS answers, ${MESSAGES_AGG} AS messages,
            (SELECT coalesce(json_agg(json_build_object(
                      'name', i.name, 'strength', coalesce(i.strength, ''),
                      'qty', coalesce(i.quantity, ''), 'form', i.form) ORDER BY i.position), '[]')
               FROM request_items i WHERE i.request_id = r.id) AS items,
            (SELECT coalesce(array_agg(ph.kind), '{}') FROM request_photos ph
              WHERE ph.request_id = r.id AND ph.created_at > now() - make_interval(hours => $2)) AS photo_kinds
       FROM asks k
       JOIN requests r ON r.id = k.request_id
       JOIN areas ar ON ar.id = r.area_id
       JOIN answers an ON an.ask_id = k.id
      WHERE k.pharmacy_id = $1 AND r.created_at > now() - make_interval(days => $3)
      GROUP BY k.id, r.id, ar.name
      ORDER BY k.sent_at DESC
      LIMIT 50`,
    [ph.id, PHOTO_RETENTION_HOURS, RETENTION_DAYS],
  );
  return rows.map((r) => ({
    askId: r.id,
    sentAt: iso(r.sent_at),
    expiresAt: iso(r.expires_at),
    closed: Date.now() > new Date(r.expires_at).getTime(),
    items: r.items,
    noName: r.no_name,
    area: r.area,
    tonight: r.tonight,
    photos: { strip: r.photo_kinds.includes('strip'), crop: r.photo_kinds.includes('crop') },
    answers: r.answers.map(answerOut),
    messages: r.messages.map(messageOut),
  }));
}

async function portalMissed(ph) {
  const { rows } = await q(
    `SELECT trim(i.name || ' ' || coalesce(i.strength, '')) AS medicine, count(*)::int AS times
       FROM answers an
       JOIN asks k ON k.id = an.ask_id
       JOIN request_items i ON i.request_id = k.request_id AND i.position = an.item_position
      WHERE k.pharmacy_id = $1 AND an.status IN ('unavailable', 'cannot')
      GROUP BY 1
      ORDER BY times DESC, medicine
      LIMIT 50`,
    [ph.id],
  );
  return rows;
}

async function stockSummary(ph) {
  const { rows: [s] } = await q(
    `SELECT l.uploaded_at, l.file_name,
            (SELECT count(*)::int FROM stock_items i WHERE i.pharmacy_id = l.pharmacy_id) AS count,
            (SELECT count(*)::int FROM stock_items i WHERE i.pharmacy_id = l.pharmacy_id AND i.qty > 0) AS in_stock,
            l.uploaded_at > now() - make_interval(hours => $2) AS fresh
       FROM stock_lists l WHERE l.pharmacy_id = $1`,
    [ph.id, STOCK_FRESH_HOURS],
  );
  if (!s) return null;
  return {
    uploadedAt: iso(s.uploaded_at), fileName: s.file_name, count: s.count,
    inStock: s.in_stock, fresh: s.fresh, hours: STOCK_FRESH_HOURS,
  };
}

async function uploadStock(ph, request) {
  const b = await readJson(request);
  const rows = (Array.isArray(b.rows) ? b.rows : [])
    .slice(0, 20000)
    .map((r) => [clip(r?.[0], 120), Math.max(0, Math.min(1e7, Math.floor(Number(r?.[1]) || 0)))])
    .filter(([name]) => name.length >= 2);
  if (!rows.length) throw new ApiError(400, 'no_rows');
  await tx(async (c) => {
    await c.query('DELETE FROM stock_lists WHERE pharmacy_id = $1', [ph.id]);
    await c.query('INSERT INTO stock_lists (pharmacy_id, file_name) VALUES ($1, $2)', [ph.id, clip(b.fileName, 200)]);
    await c.query(
      `INSERT INTO stock_items (pharmacy_id, name, qty)
       SELECT $1, n, q FROM unnest($2::text[], $3::int[]) AS t(n, q)`,
      [ph.id, rows.map((r) => r[0]), rows.map((r) => r[1])],
    );
  });
  return stockSummary(ph);
}

const ALLOWED = {
  waiting: ['available', 'unavailable', 'arrange', 'call'],
  asking: ['arrange', 'cannot'],
};

async function portalReply(ph, askId, request) {
  const b = await readJson(request);
  const index = Number(b.index);
  if (!Number.isInteger(index) || index < 0 || index >= MAX_ITEMS) throw new ApiError(400, 'bad_request');
  const when = b.status === 'arrange' && ['evening', 'tomorrow'].includes(b.when) ? b.when : null;
  return tx(async (c) => {
    const { rows: [a] } = await c.query(
      `SELECT an.status FROM answers an JOIN asks k ON k.id = an.ask_id
        WHERE an.ask_id = $1 AND an.item_position = $2 AND k.pharmacy_id = $3
        FOR UPDATE OF an`,
      [askId, index, ph.id],
    );
    if (!a) throw new ApiError(404, 'not_found');
    if (!(ALLOWED[a.status] ?? []).includes(b.status)) throw new ApiError(409, 'already_answered');
    await c.query(
      `UPDATE answers an
          SET status = $3, arrange_when = $4, source = 'pharmacy', stock_list_at = NULL,
              answered_at = now(), late = now() > r.expires_at
         FROM asks k JOIN requests r ON r.id = k.request_id
        WHERE an.ask_id = $1 AND an.item_position = $2 AND k.id = an.ask_id`,
      [askId, index, b.status, when],
    );
    const { rows: [r] } = await c.query(
      'SELECT r.* FROM requests r JOIN asks k ON k.request_id = r.id WHERE k.id = $1', [askId],
    );
    return { ok: true, r };
  }).then(async ({ r }) => {
    // Everyone asked so far said no? Ask the next nearest pharmacies straight away.
    if (r && !POSITIVE.includes(b.status)) await autoWiden(r).catch(() => {});
    return { ok: true };
  });
}

/** A pharmacy writes to the customer of one enquiry. "Call me" also marks unanswered items as "call us". */
async function portalMessage(ph, askId, request) {
  const b = await readJson(request);
  const text = clip(b.text, MESSAGE_MAX).replace(/\s+/g, ' ');
  const callMe = b.callMe === true;
  if (!text && !callMe) throw new ApiError(400, 'empty_message');
  const phone = callMe ? clip(ph.phone, 20) : null;
  return tx(async (c) => {
    const { rows: [k] } = await c.query('SELECT id FROM asks WHERE id = $1 AND pharmacy_id = $2 FOR UPDATE', [askId, ph.id]);
    if (!k) throw new ApiError(404, 'not_found');
    const { rows: [{ n }] } = await c.query('SELECT count(*)::int AS n FROM ask_messages WHERE ask_id = $1 AND NOT from_customer', [askId]);
    if (n >= MAX_MESSAGES) throw new ApiError(429, 'too_many_messages');
    await c.query('INSERT INTO ask_messages (ask_id, body, call_me, phone) VALUES ($1, $2, $3, $4)', [askId, text, callMe, phone]);
    if (callMe) {
      await c.query(
        `UPDATE answers an
            SET status = 'call', source = 'pharmacy', answered_at = now(), late = now() > r.expires_at
           FROM asks k JOIN requests r ON r.id = k.request_id
          WHERE an.ask_id = $1 AND k.id = an.ask_id AND an.status = 'waiting'`,
        [askId],
      );
    }
    return { ok: true };
  });
}

async function portalPhoto(ph, askId, kind) {
  const { rows: [k] } = await q('SELECT request_id FROM asks WHERE id = $1 AND pharmacy_id = $2', [askId, ph.id]);
  if (!k) throw new ApiError(404, 'not_found');
  return photoResponse(k.request_id, kind);
}

// ---------------------------------------------------------------- router

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

async function route(request, path, url, id) {
  const m = request.method;
  let r;

  if (path === '/api/config' && m === 'GET') return config(request);
  if (path === '/api/pharmacies' && m === 'GET') return nearbyPharmacies(url);
  if (path === '/api/apply' && m === 'POST') {
    await hit('apply', id);
    return apply(request);
  }
  if (path === '/api/requests' && m === 'POST') {
    await hit('request', id);
    await hit('requestDay', id);
    return createRequest(request);
  }

  if ((r = /^\/api\/requests\/([\w-]{16,64})$/.exec(path)) && m === 'GET') return getRequest(r[1]);
  if ((r = /^\/api\/requests\/([\w-]{16,64})$/.exec(path)) && m === 'DELETE') {
    await hit('requestAct', id);
    return deleteRequest(r[1]);
  }
  if ((r = /^\/api\/requests\/([\w-]{16,64})\/message$/.exec(path)) && m === 'POST') {
    await hit('requestAct', id);
    return customerMessage(r[1], request);
  }
  if ((r = /^\/api\/requests\/([\w-]{16,64})\/(arrange|wider|outcome)$/.exec(path)) && m === 'POST') {
    await hit('requestAct', id);
    return requestAction(r[1], r[2], request);
  }
  if ((r = /^\/api\/requests\/([\w-]{16,64})\/photos\/(strip|crop)$/.exec(path)) && m === 'GET') {
    const req = await findRequest(r[1]);
    return photoResponse(req.id, r[2]);
  }

  if (path === '/api/push/key' && m === 'GET') return { key: publicKey() };

  if (path === '/api/pharmacy/login' && m === 'POST') {
    await hit('pinLogin', id);
    return login(await readJson(request));
  }

  if (path.startsWith('/api/portal/')) {
    const ident = await portalIdentity(request);
    const ph = ident.ph;
    const sub = path.slice('/api/portal/'.length);
    if (m !== 'GET') await hit(sub === 'stock' && m === 'POST' ? 'stockUpload' : 'portalWrite', ph.id);
    // For the founder dashboard's "last opened" column (at most one write a minute)
    if (!ph.last_seen_at || Date.now() - new Date(ph.last_seen_at).getTime() > 60_000) {
      await q('UPDATE pharmacies SET last_seen_at = now() WHERE id = $1', [ph.id]);
    }
    if (sub === 'me' && m === 'GET') {
      return {
        name: ph.name, area: ph.area_name, phone: ph.phone, status: ph.status === 'active' ? 'active' : 'paused',
        hours: ph.hours, open24: ph.open_24h, maxPerDay: ph.max_per_day, demo: false, onWhatsapp: false,
        shopCode: ph.shop_code, needsPin: ident.kind === 'invite',
      };
    }
    if (sub === 'pin/setup' && m === 'POST') return setupPin(ident, await readJson(request));
    // The invite link only sets the PIN; everything else needs a signed-in phone.
    if (ident.kind === 'invite') throw new ApiError(403, 'pin_needed');
    if (sub === 'pin/change' && m === 'POST') return changePin(ident, await readJson(request));
    if (sub === 'signout' && m === 'POST') return signOut(ident);
    if (sub === 'push' && m === 'POST') {
      const b = await readJson(request);
      if (!publicKey()) throw new ApiError(503, 'alerts_not_configured');
      if (!(await saveSubscription(ph.id, b.subscription))) throw new ApiError(400, 'bad_request');
      return { ok: true };
    }
    if (sub === 'push-off' && m === 'POST') {
      const b = await readJson(request);
      await removeSubscription(ph.id, b.endpoint);
      return { ok: true };
    }
    if (sub === 'inbox' && m === 'GET') return portalInbox(ph);
    if (sub === 'missed' && m === 'GET') return portalMissed(ph);
    if (sub === 'pause' && m === 'POST') {
      const b = await readJson(request);
      // Only switches between active and paused: an inactive pharmacy (checks not done) can't activate itself.
      const { rowCount } = await q(
        `UPDATE pharmacies SET status = $2, updated_at = now() WHERE id = $1 AND status IN ('active', 'paused')`,
        [ph.id, b.paused ? 'paused' : 'active'],
      );
      if (!rowCount) throw new ApiError(409, 'not_active');
      return { ok: true };
    }
    if (sub === 'stock') {
      if (m === 'GET') return stockSummary(ph);
      if (m === 'POST') return uploadStock(ph, request);
      if (m === 'DELETE') {
        await q('DELETE FROM stock_lists WHERE pharmacy_id = $1', [ph.id]);
        return { ok: true };
      }
    }
    if ((r = new RegExp(`^asks/(${UUID})/reply$`).exec(sub)) && m === 'POST') return portalReply(ph, r[1], request);
    if ((r = new RegExp(`^asks/(${UUID})/message$`).exec(sub)) && m === 'POST') return portalMessage(ph, r[1], request);
    if ((r = new RegExp(`^photos/(${UUID})/(strip|crop)$`).exec(sub)) && m === 'GET') return portalPhoto(ph, r[1], r[2]);
  }

  if (path.startsWith('/api/admin/')) return admin(request, path.slice('/api/admin/'.length), m, id);
  throw new ApiError(404, 'not_found');
}

/** @param {Request} request @param {string} [pathOverride] */
export async function handle(request, pathOverride) {
  const url = new URL(request.url);
  const path = (pathOverride ?? url.pathname).replace(/\/+$/, '');
  try {
    // Simple CSRF guard: the app sends this header on every call it makes with fetch.
    if (request.method !== 'GET' && request.headers.get('x-requested-with') !== 'medfinder') {
      throw new ApiError(403, 'forbidden');
    }
    const id = clientId(request);
    if (request.method === 'GET') hitRead(id);
    const out = await route(request, path, url, id);
    return out instanceof Response ? out : json(out);
  } catch (e) {
    if (e instanceof ApiError) return json({ error: e.code }, e.status);
    if (e instanceof RateLimitError) {
      const res = json({ error: e.code }, 429);
      res.headers.set('retry-after', String(e.retryAfter));
      return res;
    }
    console.error(e);
    return json({ error: 'server_error' }, 500);
  }
}
