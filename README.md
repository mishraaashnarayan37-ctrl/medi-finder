# Dawakhana — prototype

> Renamed from MedFinder to Dawakhana in December 2026. Internal names (the `x-requested-with: medfinder` header, `mf-` storage keys, the Vercel project `medfinder`) are kept so existing links and phones keep working.

A clickable mobile prototype of **Dawakhana**, a medicine-availability finder for a small Indian town.

- Search for a medicine, or scan its strip (on-device OCR with Tesseract)
- See sample pharmacies reply **available / not available / can get it**, then call
- Pharmacy side with one-tap replies
- Nearby pharmacies list (the 20 closest within 10 km), search history and medicine reminders

How a search picks pharmacies: the app uses the customer's phone location (they can choose an area
instead). It asks the 5 nearest active pharmacies within 3 km; if fewer than 3 are that close, it tops
up to 5 from within 10 km. If nobody says yes before the reply time ends, it asks up to 5 more within
10 km, once, while the customer's results page is open. The customer can also tap "ask more".
- English and Hindi, light and dark theme

On GitHub Pages it runs on built-in sample (mock) data. Anywhere else it uses the real API in `api/`, backed by a Neon Postgres database (see **Backend** below).

## Folder layout

```
index.html        entry page
favicon.svg
assets/           built app (JS + CSS)
ocr/              Tesseract OCR worker, core and language data
```

This folder is the **built (production) output** of the React + Vite app, so it runs as-is with no install step.

## Backend (Neon + Vercel)

```
api/router.js            Vercel function; every /api/* call is routed here (see vercel.json)
api/_lib/app.js          all API routes (patient + pharmacy portal)
api/_lib/admin.js        founder dashboard routes (/#/admin)
api/_lib/stock.js        stock-list matching
db/migrations/           database schema, applied in order by scripts/migrate.mjs
db/seed/                 sample areas and pharmacies
server/dev.mjs           local server: website + API together
test/api.test.js         end-to-end test of every API flow (needs a fresh test database)
scripts/portal-link.mjs  creates a pharmacy's private portal link
```

Connection strings live in git-ignored files: `.env.local` (production) and `.env.development.local` (Neon `dev` branch).

## Run locally

Opening `index.html` directly from disk won't work (browsers block ES modules and the OCR worker on `file://`). Needs Node 20+:

```bash
npm install
npm run dev          # http://localhost:8001, uses the Neon "dev" branch
npm run dev:prod-db  # http://localhost:8000, uses the production database
```

Database changes: add a file to `db/migrations/`, run `npm run migrate:dev`, test, then `npm run migrate`.

Give a pharmacy its portal link (printed once; only a hash is stored):

```bash
npm run portal-link -- "Example Pharmacy 1" https://your-site.example
```

Rate limits (per visitor; limits are set in `api/_lib/ratelimit.js`): 6 searches per 10 minutes and 30 per day, 5 pharmacy sign-ups per hour, 240 page-data requests per minute. Visitors are identified by a hash of their IP address made with `RATE_LIMIT_SECRET`; raw IPs are never stored.

## Founder dashboard

Open `/#/admin` and sign in with the `ADMIN_PASSWORD` environment variable (set it in Vercel →
Settings → Environment Variables, then redeploy). Sign-in lasts 12 hours; 5 wrong tries lock it for 15 minutes.

Adding a pharmacy: fill in **Add pharmacy** and click **Add pharmacy and create its link**. It's active
straight away and its private link is shown; send that link to the shop's phone. **Record licence check**
and **Record opt-in** are optional notes. Only active pharmacies get enquiries. Pharmacies can also apply at `/#/join`; they appear under **Applications**.

Optional: `SESSION_SECRET` signs the sign-in cookie (defaults to a value derived from `ADMIN_PASSWORD`,
so changing the password signs everyone out).

## Pharmacy alerts (web push)

Pharmacies tap **Turn on alerts** on their private page. Their phone then gets a notification for every
new enquiry, even when Dawakhana is closed. It's free: no phone number or messaging service.
Set these in Vercel (Settings, then Environment Variables) and redeploy:

- `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`: make a pair once with `npx web-push generate-vapid-keys`.
  Changing them later means every phone has to turn alerts on again.
- `VAPID_SUBJECT` (optional): a `mailto:` address or your site's URL.

Alerts stop for a pharmacy's phones when it gets a new private link or is removed. On iPhone, alerts
work only when Dawakhana is added to the home screen and opened from there.

## Files and caching

- `/assets` and `/fonts` are cached by browsers for a year. **When you change a file there, give it a new
  name** (for example `mf-alert.v4.js`) and update `index.html`, or phones keep the old one.
- `assets/mf-alert.vN.js`: customer reply alerts, the pharmacy "Turn on alerts" card, and opening the
  installed app on the pharmacy page.
- `mf-sw.js`: service worker that only shows alerts; it caches nothing.
- `fonts/`: Hind, served from this site (SIL Open Font Licence, `fonts/OFL-LICENSE.txt`).
- `manifest.webmanifest` and `icons/`: lets people add Dawakhana to their home screen as an app.

## Tests

Point these at a throwaway database, never production:

```bash
DATABASE_URL=postgres://localhost/medfinder_test ADMIN_PASSWORD=test PORT=8000 node server/dev.mjs &
BASE=http://localhost:8000 ADMIN_PASSWORD=test npm test
```

Not built yet: WhatsApp messages.

## Host on GitHub Pages (demo only)

GitHub Pages can't run the API, so the site there uses the built-in sample data.


1. Push this folder to a GitHub repository.
2. Go to **Settings → Pages**.
3. Under *Build and deployment*, choose **Deploy from a branch**, pick `main` and `/ (root)`, and save.
4. The site appears at `https://<your-username>.github.io/<repo-name>/` after a minute.

All paths are relative (`./assets/...`), so it works from a repo sub-path without changes.

## Photo editing and pharmacy messages

- **Prescription photos**: the customer picks the part with the medicines, then the editor opens on **Tick**: tapping a
  medicine puts a green tick on it, dragging across a line highlights it. Only that part, with the ticks, is uploaded
  (`crop` photo, kept 24 hours).
- **Edit photo** (`assets/mf-edit.v2.js`): for strip and prescription photos: tick, rotate, crop, and cover parts
  (names, phone numbers) before sending. Done on the phone; only the edited photo is uploaded.
- **Messages** (`ask_messages`, migration 006): on each enquiry the pharmacy can send up to 10 short messages
  (300 characters) and an "Ask them to call" message with the shop's number, which also marks unanswered items as
  "call us". The customer sees them on the results page, phone numbers are tappable, and the alert script
  (`mf-alert.v5.js`) beeps and notifies on each new message. Messages are deleted with the request after 7 days.
  API: `POST /api/portal/asks/:askId/message` `{ text, callMe }`.

## Customer replies, deleting a search, legal pages

- Customers can **reply** to a pharmacy that wrote to them (`POST /api/requests/:token/message` `{ askId, text }`; up to
  10 per side). They can't start a chat. The pharmacy's phone gets an alert; its page counts unanswered replies.
- **Delete this search** (`DELETE /api/requests/:token`) removes the request, answers, messages and photos at once.
- **Privacy notice and Terms** follow the DPDP Act 2023 / Rules 2025, IT (Intermediary) Rules 2021 and drug-law
  limits (no selling, prices, delivery or cure claims). The Grievance Officer shown on them comes from Vercel
  environment variables: `GRIEVANCE_NAME`, `GRIEVANCE_EMAIL` and/or `GRIEVANCE_PHONE`, optional `GRIEVANCE_ADDRESS`
  and `OPERATOR_NAME`. Not legal advice: have a lawyer review before a wide launch.
- `guide.html`: printable one-page guide for pharmacies (English and Hindi), linked from each pharmacy's page.
- Admin overview: chat messages this week and the most asked medicines with how often a pharmacy had them.

## Pharmacy sign-in (Shop ID + PIN)

- Every pharmacy has a **Shop ID** (`DK-1001`, `DK-1002`, …). The link from "Add pharmacy" is a **one-time invite**:
  opening it asks the owner to set a 6-digit PIN, then the link stops working.
- After that they sign in on any phone at `/#/pharmacy` with Shop ID + PIN. Each phone gets its own session
  (up to 5 per shop, kept while used at least every 180 days). Sign out ends one phone; Change PIN needs the old PIN.
- Simple PINs (111111, 123456, 654321…) are refused. 5 wrong PINs lock the shop for 15 minutes; 20 need a reset.
- Founder: "Reset access (new invite)" clears the PIN, signs out every phone and gives a new one-time invite.
- Code: `api/_lib/pin.js`, migration 008. PINs are stored with scrypt; tokens only as sha256 hashes.

## Asking in rounds (migration 009)

A search asks the **5 nearest** pharmacies (within 3 km, topped up from further out if fewer than 3 are close).
If nobody has it, the next 5 nearest are asked **as soon as everyone asked so far has said no**, or when the
10-minute reply window ends, and so on: up to **4 rounds (20 pharmacies), within 25 km**, nearest first.
It stops as soon as someone says yes, if the customer asked pharmacies to order it, or when nobody is left.
The customer can also tap "Ask 5 more pharmacies". Rounds run when the results page checks for updates and
after each pharmacy reply, so no scheduler is needed.
