// End-to-end API test. Needs a running server and a test database:
//   BASE=http://localhost:3000 ADMIN_PASSWORD=... node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';

const BASE = process.env.BASE ?? 'http://localhost:3000';
const PW = process.env.ADMIN_PASSWORD;
const H = { 'x-requested-with': 'medfinder' };
let cookie = '';

async function call(path, { method = 'GET', json, body, headers = {}, ip } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...H, ...(json ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}),
      ...(ip ? { 'x-forwarded-for': ip } : {}), ...headers },
    body: json ? JSON.stringify(json) : body,
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const ct = res.headers.get('content-type') ?? '';
  return { status: res.status, body: ct.includes('json') ? await res.json() : await res.arrayBuffer() };
}

function search(payload, photo, ip = '10.0.0.1') {
  const fd = new FormData();
  fd.append('payload', JSON.stringify({ consent: true, lang: 'en', tonight: false, ...payload }));
  if (photo) fd.append('strip', new Blob([photo], { type: 'image/jpeg' }), 'strip.jpg');
  return call('/api/requests', { method: 'POST', body: fd, ip });
}

const ctx = {};

test('rejects changes without the app header', async () => {
  const r = await fetch(BASE + '/api/apply', { method: 'POST', body: '{}' });
  assert.equal(r.status, 403);
});

test('admin login: wrong then right password', async () => {
  assert.equal((await call('/api/admin/overview')).status, 401);
  assert.equal((await call('/api/admin/login', { method: 'POST', json: { password: 'nope' } })).status, 401);
  const ok = await call('/api/admin/login', { method: 'POST', json: { password: PW } });
  assert.equal(ok.status, 200);
  assert.match(cookie, /^mf_admin=/);
  assert.equal((await call('/api/admin/overview')).status, 200);
});

// Opens a one-time invite link and sets the PIN; returns the signed-in session token.
async function claim(link, pin = '482915') {
  const invite = link.split('/#/p/')[1];
  const r = await call('/api/portal/pin/setup', { method: 'POST', headers: { authorization: `Bearer ${invite}` }, json: { pin } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.token;
}

test('private link for Example Pharmacy 1', async () => {
  const list = (await call('/api/admin/pharmacies')).body;
  const p1 = list.find((p) => p.name === 'Example Pharmacy 1');
  ctx.p1 = p1._id;
  const r = await call(`/api/admin/pharmacies/${p1._id}/portal-link`, { method: 'POST', json: {} });
  assert.equal(r.status, 200);
  const invite = r.body.link.split('/#/p/')[1];
  assert.ok(invite.length > 20);
  assert.match(r.body.shopCode, /^DK-\d{4}$/);
  ctx.shopCode = r.body.shopCode;
  const first = await call('/api/portal/me', { headers: { authorization: `Bearer ${invite}` } });
  assert.equal(first.body.name, 'Example Pharmacy 1');
  assert.equal(first.body.needsPin, true);
  assert.equal(first.body.shopCode, ctx.shopCode);
  // The invite alone can't read enquiries
  assert.equal((await call('/api/portal/inbox', { headers: { authorization: `Bearer ${invite}` } })).body.error, 'pin_needed');
  ctx.key = await claim(r.body.link);
  const me = await call('/api/portal/me', { headers: { authorization: `Bearer ${ctx.key}` } });
  assert.equal(me.body.name, 'Example Pharmacy 1');
  assert.equal(me.body.needsPin, false);
  // The invite was used up
  assert.equal((await call('/api/portal/me', { headers: { authorization: `Bearer ${invite}` } })).status, 401);
  assert.equal((await call('/api/portal/me', { headers: { authorization: 'Bearer ' + 'x'.repeat(32) } })).status, 401);
});

test('search validation', async () => {
  assert.equal((await search({ items: [], area: 'Boisar West' })).body.error, 'need_name_or_photo');
  assert.equal((await search({ items: [{ name: 'Dolo' }], area: 'Mars' })).body.error, 'need_area_or_location');
});

test('search asks nearby pharmacies and shows waiting answers', async () => {
  const r = await search({ items: [{ name: 'Dolo 650', strength: '', form: 'tablet', qty: '1 strip' }, { name: 'Pan 40' }], area: 'Boisar West' },
    new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  ctx.token = r.body.token;
  const v = (await call(`/api/requests/${ctx.token}`)).body;
  assert.equal(v.area, 'Boisar West');
  assert.equal(v.items.length, 2);
  assert.equal(v.items[0].qty, '1 strip');
  assert.ok(v.pharmacies.length >= 2 && v.pharmacies.length <= 5);
  assert.ok(v.pharmacies.every((p) => p.distanceKm <= 3));
  assert.deepEqual(v.pharmacies[0].answers, [{ status: 'waiting' }, { status: 'waiting' }]);
  assert.equal(v.photos.strip, true);
  const ph = await call(`/api/requests/${ctx.token}/photos/strip`);
  assert.equal(new Uint8Array(ph.body)[0], 0xff);
  assert.equal((await call('/api/requests/' + 'a'.repeat(32))).status, 404);
});

test('pharmacy sees it in its inbox and replies', async () => {
  const auth = { authorization: `Bearer ${ctx.key}` };
  const inbox = (await call('/api/portal/inbox', { headers: auth })).body;
  const ask = inbox.find((a) => a.items[0]?.name === 'Dolo 650');
  assert.ok(ask, 'ask in inbox');
  assert.equal(ask.photos.strip, true);
  const photo = await call(`/api/portal/photos/${ask.askId}/strip`, { headers: auth });
  assert.equal(photo.status, 200);
  assert.equal((await call(`/api/portal/asks/${ask.askId}/reply`, { method: 'POST', headers: auth, json: { index: 0, status: 'available' } })).status, 200);
  assert.equal((await call(`/api/portal/asks/${ask.askId}/reply`, { method: 'POST', headers: auth, json: { index: 0, status: 'unavailable' } })).body.error, 'already_answered');
  assert.equal((await call(`/api/portal/asks/${ask.askId}/reply`, { method: 'POST', headers: auth, json: { index: 1, status: 'unavailable' } })).status, 200);
  const v = (await call(`/api/requests/${ctx.token}`)).body;
  const mine = v.pharmacies.find((p) => p.name === 'Example Pharmacy 1');
  assert.equal(mine.answers[0].status, 'available');
  assert.equal(mine.answers[0].late, false);
  assert.ok(mine.answers[0].at);
  const missed = (await call('/api/portal/missed', { headers: auth })).body;
  assert.deepEqual(missed, [{ medicine: 'Pan 40', times: 1 }]);
});

test('"who can get it" turns not-available into asking, then pharmacy can arrange', async () => {
  assert.equal((await call(`/api/requests/${ctx.token}/arrange`, { method: 'POST', json: {} })).status, 200);
  assert.equal((await call(`/api/requests/${ctx.token}/arrange`, { method: 'POST', json: {} })).body.error, 'already_asked');
  const auth = { authorization: `Bearer ${ctx.key}` };
  const ask = (await call('/api/portal/inbox', { headers: auth })).body.find((a) => a.items[0]?.name === 'Dolo 650');
  assert.equal(ask.answers[1].status, 'asking');
  await call(`/api/portal/asks/${ask.askId}/reply`, { method: 'POST', headers: auth, json: { index: 1, status: 'arrange', when: 'tomorrow' } });
  const mine = (await call(`/api/requests/${ctx.token}`)).body.pharmacies.find((p) => p.name === 'Example Pharmacy 1');
  assert.equal(mine.answers[1].status, 'arrange');
  assert.equal(mine.answers[1].when, 'tomorrow');
});

test('prescription photo only: pharmacy and customer can see it', async () => {
  const fd = new FormData();
  fd.append('payload', JSON.stringify({ consent: true, lang: 'en', tonight: false, items: [], area: 'Boisar West' }));
  fd.append('crop', new Blob([new Uint8Array([0xff, 0xd8, 0xff, 9])], { type: 'image/jpeg' }), 'crop.jpg');
  const r = await call('/api/requests', { method: 'POST', body: fd, ip: '10.0.0.9' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const v = (await call(`/api/requests/${r.body.token}`)).body;
  assert.equal(v.noName, true);
  assert.deepEqual(v.photos, { strip: false, crop: true });
  assert.equal(new Uint8Array((await call(`/api/requests/${r.body.token}/photos/crop`)).body)[3], 9);
  const auth = { authorization: `Bearer ${ctx.key}` };
  const ask = (await call('/api/portal/inbox', { headers: auth })).body.find((a) => a.noName && a.photos.crop);
  assert.ok(ask, 'prescription enquiry in inbox');
  assert.equal((await call(`/api/portal/photos/${ask.askId}/crop`, { headers: auth })).status, 200);
  assert.equal((await call('/api/config')).body.prescriptionPhotos, true);
});

test('pharmacy chat: message, call-me marks waiting items, limits', async () => {
  const r = await search({ items: [{ name: 'Chatcillin 5' }, { name: 'Pan 40' }], area: 'Boisar West' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const auth = { authorization: `Bearer ${ctx.key}` };
  const ask = (await call('/api/portal/inbox', { headers: auth })).body.find((a) => a.items[0]?.name === 'Chatcillin 5');
  assert.deepEqual(ask.messages, []);
  const send = (json, h = auth, id = ask.askId) => call(`/api/portal/asks/${id}/message`, { method: 'POST', headers: h, json });
  assert.equal((await send({ text: '   ' })).body.error, 'empty_message');
  assert.equal((await send({ text: 'x' }, { authorization: 'Bearer ' + 'y'.repeat(32) })).status, 401);
  assert.equal((await send({ text: 'Hi' }, auth, '00000000-0000-0000-0000-000000000000')).status, 404);
  assert.equal((await send({ text: 'We have the 10-strip pack.  Call 98200 00000' })).status, 200);
  await call(`/api/portal/asks/${ask.askId}/reply`, { method: 'POST', headers: auth, json: { index: 1, status: 'unavailable' } });
  assert.equal((await send({ text: '', callMe: true })).status, 200);
  const mine = (await call(`/api/requests/${r.body.token}`)).body.pharmacies.find((p) => p.name === 'Example Pharmacy 1');
  assert.equal(mine.messages.length, 2);
  assert.equal(mine.messages[0].text, 'We have the 10-strip pack. Call 98200 00000');
  assert.equal(mine.messages[0].callMe, false);
  assert.equal(mine.messages[1].callMe, true);
  assert.ok(mine.messages[1].phone && mine.messages[1].at);
  assert.equal(mine.answers[0].status, 'call'); // was waiting
  assert.equal(mine.answers[1].status, 'unavailable'); // already answered: unchanged
  const other = (await call(`/api/requests/${r.body.token}`)).body.pharmacies.find((p) => p.name !== 'Example Pharmacy 1');
  assert.deepEqual(other.messages, []);
  for (let i = 0; i < 8; i++) await send({ text: `m${i}` });
  assert.equal((await send({ text: 'one too many' })).body.error, 'too_many_messages');
  assert.equal((await call('/api/portal/inbox', { headers: auth })).body.find((a) => a.askId === ask.askId).messages.length, 10);
});

test('customer replies only after the pharmacy writes; delete search removes everything', async () => {
  const r = await search({ items: [{ name: 'Replycillin 1' }], area: 'Boisar West' }, new Uint8Array([0xff, 0xd8, 0xff, 7]), '10.0.0.7');
  const tok = r.body.token;
  const auth = { authorization: `Bearer ${ctx.key}` };
  const v = (await call(`/api/requests/${tok}`)).body;
  const mine = v.pharmacies.find((p) => p.name === 'Example Pharmacy 1');
  assert.match(mine.id, /^[0-9a-f-]{36}$/);
  const say = (json, ip = '10.0.0.7') => call(`/api/requests/${tok}/message`, { method: 'POST', json, ip });
  assert.equal((await say({ askId: mine.id, text: 'hello' })).body.error, 'no_conversation');
  assert.equal((await say({ askId: 'nope', text: 'hello' })).status, 404);
  await call(`/api/portal/asks/${mine.id}/message`, { method: 'POST', headers: auth, json: { text: 'We have it. Need how many?' } });
  assert.equal((await say({ askId: mine.id, text: '  ' })).body.error, 'empty_message');
  assert.equal((await say({ askId: mine.id, text: 'Two strips please' })).status, 200);
  const other = v.pharmacies.find((p) => p.name !== 'Example Pharmacy 1');
  assert.equal((await say({ askId: other.id, text: 'hi' })).body.error, 'no_conversation');
  const ask = (await call('/api/portal/inbox', { headers: auth })).body.find((a) => a.askId === mine.id);
  assert.deepEqual(ask.messages.map((m) => [m.text, !!m.fromCustomer]), [['We have it. Need how many?', false], ['Two strips please', true]]);
  // the customer's reply does not use up the pharmacy's 10
  for (let i = 0; i < 9; i++) await call(`/api/portal/asks/${mine.id}/message`, { method: 'POST', headers: auth, json: { text: `p${i}` } });
  assert.equal((await call(`/api/portal/asks/${mine.id}/message`, { method: 'POST', headers: auth, json: { text: 'x' } })).body.error, 'too_many_messages');
  // delete
  assert.equal((await call(`/api/requests/${tok}`, { method: 'DELETE', json: {}, ip: '10.0.0.7' })).status, 200);
  assert.equal((await call(`/api/requests/${tok}`)).status, 404);
  assert.equal((await call(`/api/requests/${tok}/photos/strip`)).status, 404);
  assert.ok(!(await call('/api/portal/inbox', { headers: auth })).body.some((a) => a.askId === mine.id));
});

test('config publishes contact details only when set', async () => {
  const c = (await call('/api/config')).body;
  assert.ok('contact' in c);
});

test('ask more pharmacies (wider), then outcome', async () => {
  const before = (await call(`/api/requests/${ctx.token}`)).body.pharmacies.length;
  assert.equal((await call(`/api/requests/${ctx.token}/wider`, { method: 'POST', json: {} })).status, 200);
  const once = (await call(`/api/requests/${ctx.token}`)).body;
  assert.ok(once.pharmacies.length > before && once.pharmacies.length <= before + 5);
  // Keep asking more until nobody is left or 4 rounds are used, then the button goes away
  let r;
  for (let i = 0; i < 5 && (r = await call(`/api/requests/${ctx.token}/wider`, { method: 'POST', json: {} })).status === 200;);
  assert.equal(r.body.error, 'already_wide');
  const v = (await call(`/api/requests/${ctx.token}`)).body;
  assert.ok(v.wide);
  assert.ok(v.pharmacies.length <= 20);
  const d = v.pharmacies.map((p) => p.distanceKm);
  assert.ok(d.every((x) => x <= 25));
  assert.equal((await call(`/api/requests/${ctx.token}/outcome`, { method: 'POST', json: { outcome: 'found' } })).status, 200);
  assert.equal((await call(`/api/requests/${ctx.token}/outcome`, { method: 'POST', json: { outcome: 'found' } })).body.error, 'already_recorded');
});

test('when everyone asked says no, the next nearest are asked straight away', async () => {
  await call('/api/admin/login', { method: 'POST', json: { password: PW }, ip: '10.5.5.1' });
  const r = await search({ items: [{ name: 'Rarezol 10' }], area: 'Tarapur' }, null, '10.5.5.2');
  const first = (await call(`/api/requests/${r.body.token}`)).body.pharmacies;
  assert.ok(first.length >= 1 && first.length <= 5);
  const list = (await call('/api/admin/pharmacies')).body;
  for (const p of first) {
    const ph = list.find((x) => x.name === p.name);
    const link = (await call(`/api/admin/pharmacies/${ph._id}/portal-link`, { method: 'POST', json: {} })).body.link;
    const auth = { authorization: `Bearer ${await claim(link)}` };
    const ask = (await call('/api/portal/inbox', { headers: auth })).body.find((a) => a.askId === p.id);
    assert.equal((await call(`/api/portal/asks/${ask.askId}/reply`, { method: 'POST', headers: auth, json: { index: 0, status: 'unavailable' } })).status, 200);
  }
  const after = (await call(`/api/requests/${r.body.token}`)).body;
  assert.ok(after.pharmacies.length > first.length, `${first.length} -> ${after.pharmacies.length}`);
  assert.equal(after.rounds, 2);
  assert.equal(after.closed, false); // a new reply window started
  // ctx.key belonged to Example Pharmacy 1; refresh it in case its access was reset above
  const p1 = list.find((x) => x.name === 'Example Pharmacy 1');
  if (first.some((p) => p.name === 'Example Pharmacy 1')) {
    ctx.key = await claim((await call(`/api/admin/pharmacies/${p1._id}/portal-link`, { method: 'POST', json: {} })).body.link);
  }
});

test('stock list answers automatically', async () => {
  const auth = { authorization: `Bearer ${ctx.key}` };
  const up = await call('/api/portal/stock', { method: 'POST', headers: auth, json: { fileName: 'stock.xlsx', rows: [['DOLO 650MG TAB', 40], ['Crocin Advance', 0], ['x', 5]] } });
  assert.equal(up.status, 200);
  assert.equal(up.body.count, 2);
  assert.equal(up.body.inStock, 1);
  assert.equal(up.body.fresh, true);
  const r = await search({ items: [{ name: 'Dolo', strength: '650 mg' }, { name: 'Crocin Advance' }, { name: 'Azithral 500' }], area: 'Boisar West' }, null, '10.0.0.2');
  const mine = (await call(`/api/requests/${r.body.token}`)).body.pharmacies.find((p) => p.name === 'Example Pharmacy 1');
  assert.equal(mine.answers[0].status, 'available');
  assert.equal(mine.answers[0].source, 'stock');
  assert.equal(mine.answers[1].status, 'unavailable');
  assert.deepEqual(mine.answers[2], { status: 'waiting' });
  assert.equal((await call('/api/portal/stock', { method: 'DELETE', headers: auth })).status, 200);
  assert.equal((await call('/api/portal/stock', { headers: auth })).body, null);
});

test('tonight only asks 24-hour pharmacies; near-me picks nearest area', async () => {
  const r = await search({ items: [{ name: 'Insulin' }], near: { lat: 19.8031, lng: 72.7601 }, tonight: true }, null, '10.0.0.3');
  const v = (await call(`/api/requests/${r.body.token}`)).body;
  assert.equal(v.area, 'Boisar East');
  assert.equal(v.nearMe, true);
  assert.ok(v.pharmacies.length >= 1);
  assert.ok(v.pharmacies.every((p) => p.open24));
});

test('pause from the portal stops new asks', async () => {
  const auth = { authorization: `Bearer ${ctx.key}` };
  await call('/api/portal/pause', { method: 'POST', headers: auth, json: { paused: true } });
  const r = await search({ items: [{ name: 'Dolo' }], area: 'Boisar West' }, null, '10.0.0.4');
  const v = (await call(`/api/requests/${r.body.token}`)).body;
  assert.ok(!v.pharmacies.some((p) => p.name === 'Example Pharmacy 1'));
  await call('/api/portal/pause', { method: 'POST', headers: auth, json: { paused: false } });
});

test('pharmacy application and adding a pharmacy', async () => {
  assert.equal((await call('/api/apply', { method: 'POST', json: { shopName: 'Shree Medical', phone: '12' }, ip: '10.0.0.5' })).body.error, 'bad_phone');
  assert.equal((await call('/api/apply', { method: 'POST', json: { shopName: 'Shree Medical', ownerName: 'Mr A', phone: '98765 43210', address: 'Station Rd', area: 'Tarapur' }, ip: '10.0.0.5' })).status, 200);
  const apps = (await call('/api/admin/applications')).body;
  const app = apps.find((a) => a.shopName === 'Shree Medical');
  assert.equal(app.phone, '919876543210');
  const add = await call('/api/admin/pharmacies', { method: 'POST', json: { name: 'Shree Medical', address: 'Station Rd', area: 'Tarapur', phone: '9876543210', hours: '9 am – 9 pm', lat: 19.816, lng: 72.716, open24: false, maxPerDay: 20, licenceNumber: 'MH-123', language: 'hi' } });
  assert.equal(add.status, 200);
  const id = add.body.id;
  // Added pharmacies are active straight away and come with their private link
  assert.match(add.body.link, /\/#\/p\/[A-Za-z0-9_-]{20,}$/);
  const me = await call('/api/portal/me', { headers: { authorization: `Bearer ${add.body.link.split('/#/p/')[1]}` } });
  assert.equal(me.body.name, 'Shree Medical');
  assert.equal(me.body.status, 'active');
  // Licence check and opt-in are optional notes; pausing and re-activating needs neither
  await call(`/api/admin/pharmacies/${id}/status`, { method: 'POST', json: { status: 'paused' } });
  assert.equal((await call(`/api/admin/pharmacies/${id}/status`, { method: 'POST', json: { status: 'active' } })).status, 200);
  await call(`/api/admin/pharmacies/${id}/licence`, { method: 'POST', json: { verifiedBy: 'Aash', source: 'Saw certificate' } });
  await call(`/api/admin/pharmacies/${id}/opt-in`, { method: 'POST', json: { evidence: 'Form #1' } });
  assert.equal((await call(`/api/admin/applications/${app._id}/status`, { method: 'POST', json: { status: 'converted' } })).status, 200);
  const p = (await call('/api/admin/pharmacies')).body.find((x) => x._id === id);
  assert.equal(p.status, 'active');
  assert.equal(p.licenceVerified, true);
  const near = (await call('/api/pharmacies?area=Tarapur')).body;
  assert.ok(near.some((x) => x.name === 'Shree Medical'));
});

test('dashboard numbers', async () => {
  const o = (await call('/api/admin/overview')).body;
  assert.ok(o.week.searches >= 4);
  assert.equal(o.week.outcomes.found, 1);
  assert.ok(o.week.messages.fromPharmacies >= 2 && o.week.messages.fromCustomers >= 0);
  const dolo = o.topMedicines.find((t) => t.medicine.toLowerCase() === 'dolo 650');
  assert.ok(dolo && dolo.asked >= 1 && dolo.had >= 1, JSON.stringify(o.topMedicines));
  const m = (await call('/api/admin/metrics')).body;
  assert.ok(m.searchesWithAnyReply >= 1 && m.searchesWithPositiveReply >= 1);
  assert.equal(typeof m.medianFirstReplySeconds, 'number');
  const s = (await call('/api/admin/pharmacy-stats')).body.find((x) => x.name === 'Example Pharmacy 1');
  assert.ok(s.asked >= 2 && s.replied >= 1 && s.autoAnswered >= 2);
  const reqs = (await call('/api/admin/requests')).body;
  assert.ok(reqs.some((r) => r.items.includes('Dolo 650') && r.outcome === 'found'));
  assert.deepEqual((await call('/api/admin/whatsapp-outbox')).body, []);
});

test('rate limit on searches', async () => {
  let last;
  for (let i = 0; i < 7; i++) last = await search({ items: [{ name: 'Dolo' }], area: 'Palghar' }, null, '10.9.9.9');
  assert.equal(last.status, 429);
  assert.equal(last.body.error, 'too_many_requests');
});

test('sign out', async () => {
  await call('/api/admin/logout', { method: 'POST', json: {} });
  cookie = '';
  assert.equal((await call('/api/admin/overview')).status, 401);
});

test('a pharmacy you set inactive cannot switch itself on from its link', async () => {
  await call('/api/admin/login', { method: 'POST', json: { password: PW }, ip: '10.7.7.7' });
  const add = await call('/api/admin/pharmacies', { method: 'POST', json: { name: 'Not Checked Yet', address: 'X Rd', area: 'Palghar', phone: '9123456780', lat: 19.7, lng: 72.76, maxPerDay: 10 } });
  await call(`/api/admin/pharmacies/${add.body.id}/status`, { method: 'POST', json: { status: 'inactive' } });
  const auth = { authorization: `Bearer ${await claim(add.body.link)}` };
  assert.equal((await call('/api/portal/me', { headers: auth })).body.status, 'paused');
  assert.equal((await call('/api/portal/pause', { method: 'POST', headers: auth, json: { paused: false } })).body.error, 'not_active');
  const p = (await call('/api/admin/pharmacies')).body.find((x) => x._id === add.body.id);
  assert.equal(p.status, 'inactive');
  await call('/api/admin/logout', { method: 'POST', json: {} });
  cookie = '';
});

test('pharmacy sign-in: Shop ID + PIN, simple PINs refused, lock, change, sign out, reset', async () => {
  await call('/api/admin/login', { method: 'POST', json: { password: PW }, ip: '10.9.1.1' });
  const add = await call('/api/admin/pharmacies', { method: 'POST', json: { name: 'Pin Test Pharmacy', address: 'P Rd', area: 'Boisar East', phone: '9000000001', lat: 19.802, lng: 72.762, maxPerDay: 10 } });
  const code = add.body.shopCode;
  const invite = { authorization: `Bearer ${add.body.link.split('/#/p/')[1]}` };
  for (const bad of ['12345', '111111', '123456', '987654', 'abcdef']) {
    assert.equal((await call('/api/portal/pin/setup', { method: 'POST', headers: invite, json: { pin: bad } })).status, 400, bad);
  }
  assert.equal((await call('/api/pharmacy/login', { method: 'POST', json: { shopCode: code, pin: '305918' }, ip: '10.9.0.1' })).body.error, 'pin_not_set');
  const t1 = await claim(add.body.link, '305918');
  const login = (shopCode, pin, ip = '10.9.2.2') => call('/api/pharmacy/login', { method: 'POST', json: { shopCode, pin }, ip });
  // Shop ID is forgiving about case and the dash
  const ok = await login(code.toLowerCase().replace('-', ''), '305918');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const t2 = ok.body.token;
  assert.equal((await call('/api/portal/inbox', { headers: { authorization: `Bearer ${t2}` } })).status, 200);
  assert.equal((await login(code, '000001')).body.error, 'wrong_login');
  assert.equal((await login('DK-99999', '305918')).body.error, 'wrong_login');
  // Change PIN needs the current one
  const auth1 = { authorization: `Bearer ${t1}` };
  assert.equal((await call('/api/portal/pin/change', { method: 'POST', headers: auth1, json: { current: '000000', pin: '640271' } })).body.error, 'wrong_pin');
  assert.equal((await call('/api/portal/pin/change', { method: 'POST', headers: auth1, json: { current: '305918', pin: '640271' } })).status, 200);
  assert.equal((await login(code, '640271', '10.9.6.6')).status, 200);
  // Sign out ends only this phone
  assert.equal((await call('/api/portal/signout', { method: 'POST', headers: auth1, json: {} })).status, 200);
  assert.equal((await call('/api/portal/me', { headers: auth1 })).status, 401);
  assert.equal((await call('/api/portal/me', { headers: { authorization: `Bearer ${t2}` } })).status, 200);
  // 5 wrong PINs lock the shop for 15 minutes, even with the right PIN, from any connection
  for (let i = 0; i < 5; i++) await login(code, '000002', `10.9.3.${i}`);
  assert.equal((await login(code, '640271', '10.9.4.4')).body.error, 'locked');
  const listed = (await call('/api/admin/pharmacies')).body.find((p) => p.shopCode === code);
  assert.equal(listed.pinSet, true);
  assert.ok(listed.phones >= 2);
  // Reset access: every phone signed out, PIN cleared, new invite works once
  const reset = await call(`/api/admin/pharmacies/${add.body.id}/portal-link`, { method: 'POST', json: {} });
  assert.equal((await call('/api/portal/me', { headers: { authorization: `Bearer ${t2}` } })).status, 401);
  assert.equal((await login(code, '640271', '10.9.7.7')).body.error, 'pin_not_set');
  assert.ok(await claim(reset.body.link, '258036'));
  await call('/api/admin/logout', { method: 'POST', json: {} });
  cookie = '';
});

test('dashboard sign-in locks after 5 tries in 15 minutes', async () => {
  let last;
  for (let i = 0; i < 6; i++) last = await call('/api/admin/login', { method: 'POST', json: { password: 'guess' + i }, ip: '10.8.8.8' });
  assert.equal(last.status, 429);
  cookie = '';
});

test('few pharmacies close by: tops up to 5 from further out', async () => {
  // Just north of Palghar: only 2 sample pharmacies within 3 km, more 9–10 km away
  const r = await search({ items: [{ name: 'Montair LC' }], near: { lat: 19.715, lng: 72.765 } }, null, '10.6.6.6');
  const v = (await call(`/api/requests/${r.body.token}`)).body;
  assert.equal(v.pharmacies.length, 5);
  assert.ok(v.pharmacies.some((p) => p.distanceKm > 3));
  assert.ok(v.pharmacies.every((p) => p.distanceKm <= 10));
});

test('nearby list is capped at 20 and sorted by distance', async () => {
  const list = (await call('/api/pharmacies?lat=19.8&lng=72.744')).body;
  assert.ok(list.length <= 20);
  for (let i = 1; i < list.length; i++) assert.ok(list[i].distanceKm >= list[i - 1].distanceKm);
});

test('pharmacy alert subscriptions: save, reject bad ones, remove', async () => {
  const { body: { key } } = await call('/api/push/key');
  if (!key) return; // alerts not configured on this server (no VAPID keys)
  await call('/api/admin/login', { method: 'POST', json: { password: PW }, ip: '10.4.4.4' });
  const p = (await call('/api/admin/pharmacies')).body.find((x) => x.name === 'Example Pharmacy 2');
  const link = (await call(`/api/admin/pharmacies/${p._id}/portal-link`, { method: 'POST', json: {} })).body.link;
  const auth = { authorization: `Bearer ${await claim(link)}` };
  const sub = { endpoint: 'https://push.example.com/abc123def456', keys: { p256dh: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U', auth: 'tBHItJI5svbpez7KI4CCXg' } };
  assert.equal((await call('/api/portal/push', { method: 'POST', headers: auth, json: { subscription: { endpoint: 'http://not-https' } } })).status, 400);
  assert.equal((await call('/api/portal/push', { method: 'POST', headers: auth, json: { subscription: sub } })).status, 200);
  assert.equal((await call('/api/portal/push-off', { method: 'POST', headers: auth, json: { endpoint: sub.endpoint } })).status, 200);
  assert.equal((await call('/api/portal/push', { method: 'POST', json: { subscription: sub } })).status, 401);
  await call('/api/admin/logout', { method: 'POST', json: {} });
  cookie = '';
});
