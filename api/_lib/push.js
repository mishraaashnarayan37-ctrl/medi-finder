// New-enquiry alerts to pharmacy phones (web push). Free: no phone number or messaging service.
// Needs VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY (optional VAPID_SUBJECT). Without them, alerts are off.
import webpush from 'web-push';
import { waitUntil } from '@vercel/functions';
import { q } from './db.js';

const MAX_DEVICES = 5; // phones per pharmacy
const TTL_SECONDS = 35 * 60; // an enquiry is stale after the 30-minute reply window, so don't deliver late
let configured = null;

export const publicKey = () => process.env.VAPID_PUBLIC_KEY || null;

function ready() {
  if (configured !== null) return configured;
  const pub = process.env.VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  configured = !!(pub && priv);
  if (configured) webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://medfinder-delta.vercel.app', pub, priv);
  return configured;
}

/** Run after the response is sent on Vercel; elsewhere (local server), just let it run. */
export function later(promise) {
  const p = Promise.resolve(promise).catch((e) => console.error('push failed', e));
  try {
    if (process.env.VERCEL) waitUntil(p);
  } catch { /* outside a request context */ }
}

/** Save (or move) a phone's alert subscription to this pharmacy. */
export async function saveSubscription(pharmacyId, sub) {
  const endpoint = String(sub?.endpoint ?? '');
  const p256dh = String(sub?.keys?.p256dh ?? '');
  const auth = String(sub?.keys?.auth ?? '');
  if (!/^https:\/\/[^\s]{10,990}$/.test(endpoint) || !/^[\w-]{20,200}$/.test(p256dh) || !/^[\w-]{8,100}$/.test(auth)) {
    return false;
  }
  await q(
    `INSERT INTO push_subscriptions (endpoint, pharmacy_id, p256dh, auth) VALUES ($1, $2, $3, $4)
     ON CONFLICT (endpoint) DO UPDATE SET pharmacy_id = excluded.pharmacy_id, p256dh = excluded.p256dh,
       auth = excluded.auth, failures = 0, created_at = now()`,
    [endpoint, pharmacyId, p256dh, auth],
  );
  // Keep the newest few phones per pharmacy
  await q(
    `DELETE FROM push_subscriptions WHERE pharmacy_id = $1 AND endpoint NOT IN (
       SELECT endpoint FROM push_subscriptions WHERE pharmacy_id = $1 ORDER BY created_at DESC LIMIT $2)`,
    [pharmacyId, MAX_DEVICES],
  );
  return true;
}

export const removeSubscription = (pharmacyId, endpoint) =>
  q('DELETE FROM push_subscriptions WHERE pharmacy_id = $1 AND endpoint = $2', [pharmacyId, String(endpoint ?? '')]);

export const removeAllFor = (pharmacyId) => q('DELETE FROM push_subscriptions WHERE pharmacy_id = $1', [pharmacyId]);

function message(lang, { items, area, noName }) {
  const names = items.map((i) => [i.name, i.strength].filter(Boolean).join(' '));
  const what = noName || !names.length ? null : names[0] + (names.length > 1 ? ` +${names.length - 1}` : '');
  if (lang === 'hi') {
    return {
      title: what ? `नई पूछताछ: ${what}` : 'नई पूछताछ: दवा की फ़ोटो',
      body: `${area} के पास के ग्राहक को चाहिए। जवाब देने के लिए टैप करें।`,
    };
  }
  return {
    title: what ? `New enquiry: ${what}` : 'New enquiry: photo of a medicine',
    body: `A customer near ${area} needs it. Tap to reply.`,
  };
}

/** Alert the phones of these pharmacies about a new enquiry for request `requestId`. */
export async function notifyPharmacies(requestId, pharmacyIds) {
  if (!ready() || !pharmacyIds.length) return 0;
  const { rows: subs } = await q(
    `SELECT s.endpoint, s.p256dh, s.auth, p.language
       FROM push_subscriptions s JOIN pharmacies p ON p.id = s.pharmacy_id
      WHERE s.pharmacy_id = ANY($1::uuid[]) AND p.status = 'active'`,
    [pharmacyIds],
  );
  if (!subs.length) return 0;
  const { rows: [r] } = await q(
    `SELECT r.no_name, a.name AS area,
            COALESCE((SELECT json_agg(json_build_object('name', i.name, 'strength', COALESCE(i.strength, ''))
                                      ORDER BY i.position) FROM request_items i WHERE i.request_id = r.id), '[]') AS items
       FROM requests r JOIN areas a ON a.id = r.area_id WHERE r.id = $1`,
    [requestId],
  );
  if (!r) return 0;
  return sendAll(subs, (s) => ({ ...message(s.language, { items: r.items, area: r.area, noName: r.no_name }), tag: `mf-${requestId}` }));
}

/** Alert a pharmacy's phones that a customer replied to its message. */
export async function notifyReply(pharmacyId, text) {
  if (!ready()) return 0;
  const { rows: subs } = await q(
    `SELECT s.endpoint, s.p256dh, s.auth, p.language
       FROM push_subscriptions s JOIN pharmacies p ON p.id = s.pharmacy_id
      WHERE s.pharmacy_id = $1 AND p.status = 'active'`,
    [pharmacyId],
  );
  const short = text.length > 120 ? `${text.slice(0, 117)}…` : text;
  return sendAll(subs, (s) => (s.language === 'hi'
    ? { title: 'ग्राहक का जवाब', body: short, tag: `mf-reply-${pharmacyId}` }
    : { title: 'A customer replied', body: short, tag: `mf-reply-${pharmacyId}` }));
}

async function sendAll(subs, payloadFor) {
  let sent = 0;
  await Promise.allSettled(subs.map(async (s) => {
    const payload = JSON.stringify(payloadFor(s));
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        payload,
        { TTL: TTL_SECONDS, urgency: 'high', timeout: 8000 },
      );
      sent++;
      await q('UPDATE push_subscriptions SET last_sent_at = now(), failures = 0 WHERE endpoint = $1', [s.endpoint]);
    } catch (e) {
      if (e?.statusCode === 404 || e?.statusCode === 410) {
        await q('DELETE FROM push_subscriptions WHERE endpoint = $1', [s.endpoint]); // phone unsubscribed
      } else {
        await q('UPDATE push_subscriptions SET failures = failures + 1 WHERE endpoint = $1', [s.endpoint]);
        await q('DELETE FROM push_subscriptions WHERE endpoint = $1 AND failures >= 10', [s.endpoint]);
      }
    }
  }));
  return sent;
}
