-- MedFinder: changes needed by the API backend.

BEGIN;

-- Sign-up form also asks for these
ALTER TABLE pharmacy_applications
  ADD COLUMN address        text,
  ADD COLUMN licence_number text;

-- Photos are kept in the database (small JPEGs) and deleted after 24 hours,
-- so the object-storage key columns are not needed.
ALTER TABLE requests
  DROP COLUMN strip_photo_key,
  DROP COLUMN crop_photo_key;

CREATE TABLE request_photos (
  request_id    uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('strip', 'crop')),
  content_type  text NOT NULL,
  data          bytea NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (request_id, kind)
);

CREATE INDEX request_photos_created_idx ON request_photos (created_at);
CREATE INDEX asks_request_idx ON asks (request_id);

-- Distance in km between two points (haversine)
CREATE FUNCTION km_between(lat1 double precision, lng1 double precision,
                           lat2 double precision, lng2 double precision)
RETURNS double precision
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN 2 * 6371 * asin(sqrt(
  power(sin(radians(lat2 - lat1) / 2), 2) +
  cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2)
));

COMMIT;
