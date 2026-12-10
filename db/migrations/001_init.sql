-- MedFinder: initial schema
-- Apply with the direct (unpooled) connection string: DATABASE_URL_UNPOOLED.
--
-- Not stored here on purpose: patient reminders and search history.
-- They are personal and stay on the patient's phone (browser storage).

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto; -- gen_random_uuid(), digest()

-- Shared types ---------------------------------------------------------------

CREATE TYPE medicine_form AS ENUM ('tablet', 'syrup', 'injection', 'other');

CREATE TYPE pharmacy_status AS ENUM ('active', 'paused', 'removed');

CREATE TYPE application_status AS ENUM ('new', 'approved', 'rejected');

-- One reply per medicine per pharmacy.
--   waiting      sent, no reply yet
--   available    has it
--   unavailable  does not have it
--   call         "call me"
--   asking       patient asked "can you get it?", waiting for reply
--   arrange      can get it (see arrange_when)
--   cannot       cannot get it
CREATE TYPE answer_status AS ENUM
  ('waiting', 'available', 'unavailable', 'call', 'asking', 'arrange', 'cannot');

CREATE TYPE answer_source AS ENUM ('pharmacy', 'stock_list');

CREATE TYPE arrange_when AS ENUM ('evening', 'tomorrow');

-- Areas ----------------------------------------------------------------------

CREATE TABLE areas (
  id          smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text NOT NULL UNIQUE,
  lat         double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng         double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Pharmacies -----------------------------------------------------------------

CREATE TABLE pharmacies (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name               text NOT NULL,
  area_id            smallint NOT NULL REFERENCES areas(id),
  address            text NOT NULL,
  phone              text NOT NULL,
  whatsapp           text,
  lat                double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng                double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  hours              text NOT NULL,              -- shown as written, e.g. "8 am – 10 pm"
  open_24h           boolean NOT NULL DEFAULT false,
  answers_from_stock boolean NOT NULL DEFAULT false, -- replies come from an uploaded stock list
  status             pharmacy_status NOT NULL DEFAULT 'active',
  max_per_day        smallint NOT NULL DEFAULT 50 CHECK (max_per_day > 0),
  portal_token_hash  bytea UNIQUE,               -- sha256 of the pharmacy's private link token
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX pharmacies_area_idx ON pharmacies (area_id) WHERE status = 'active';

-- "For pharmacies" sign-up form
CREATE TABLE pharmacy_applications (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_name    text,
  owner_name   text,
  phone        text NOT NULL CHECK (length(regexp_replace(phone, '\D', '', 'g')) >= 10),
  whatsapp     text,
  area         text,
  note         text,
  status       application_status NOT NULL DEFAULT 'new',
  pharmacy_id  uuid REFERENCES pharmacies(id) ON DELETE SET NULL, -- set when approved
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Patient requests -----------------------------------------------------------

CREATE TABLE requests (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash      bytea NOT NULL UNIQUE,        -- sha256 of the patient's private link token
  area_id         smallint NOT NULL REFERENCES areas(id),
  near_lat        double precision CHECK (near_lat BETWEEN -90 AND 90),
  near_lng        double precision CHECK (near_lng BETWEEN -180 AND 180),
  tonight         boolean NOT NULL DEFAULT false,  -- only ask 24-hour pharmacies
  no_name         boolean NOT NULL DEFAULT false,  -- sent with photos only
  strip_photo_key text,                          -- object-storage key; deleted after 24 h
  crop_photo_key  text,
  arrange_asked   boolean NOT NULL DEFAULT false,
  widened         boolean NOT NULL DEFAULT false,
  outcome         text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,          -- reply window
  CHECK ((near_lat IS NULL) = (near_lng IS NULL))
);

CREATE INDEX requests_created_idx ON requests (created_at); -- 7-day cleanup

CREATE TABLE request_items (
  request_id  uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  position    smallint NOT NULL CHECK (position BETWEEN 0 AND 4), -- max 5 medicines
  name        text NOT NULL CHECK (length(trim(name)) > 0),
  strength    text,
  quantity    text,
  form        medicine_form NOT NULL DEFAULT 'tablet',
  PRIMARY KEY (request_id, position)
);

-- One row per pharmacy a request was sent to
CREATE TABLE asks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id   uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  pharmacy_id  uuid NOT NULL REFERENCES pharmacies(id),
  distance_km  numeric(5,1) NOT NULL CHECK (distance_km >= 0),
  sent_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (request_id, pharmacy_id)
);

CREATE INDEX asks_pharmacy_inbox_idx ON asks (pharmacy_id, sent_at DESC);

-- A pharmacy's reply for each medicine in the request
CREATE TABLE answers (
  ask_id         uuid NOT NULL REFERENCES asks(id) ON DELETE CASCADE,
  item_position  smallint NOT NULL CHECK (item_position BETWEEN 0 AND 4),
  status         answer_status NOT NULL DEFAULT 'waiting',
  arrange_when   arrange_when,
  source         answer_source,
  stock_list_at  timestamptz,                  -- which stock list answered it
  answered_at    timestamptz,
  late           boolean NOT NULL DEFAULT false, -- replied after the window closed
  PRIMARY KEY (ask_id, item_position),
  CHECK (arrange_when IS NULL OR status = 'arrange'),
  CHECK ((status IN ('waiting', 'asking')) = (answered_at IS NULL))
);

-- Pharmacy stock lists -------------------------------------------------------

CREATE TABLE stock_lists (
  pharmacy_id  uuid PRIMARY KEY REFERENCES pharmacies(id) ON DELETE CASCADE,
  file_name    text NOT NULL DEFAULT '',
  uploaded_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stock_items (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  pharmacy_id  uuid NOT NULL REFERENCES stock_lists(pharmacy_id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
  qty          integer NOT NULL DEFAULT 0 CHECK (qty >= 0)
);

CREATE INDEX stock_items_pharmacy_idx ON stock_items (pharmacy_id);

COMMIT;
