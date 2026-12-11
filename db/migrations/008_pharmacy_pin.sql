-- 008: pharmacies sign in with a Shop ID and a 6-digit PIN. The private link becomes a one-time invite
-- used to set the PIN. Each signed-in phone gets its own session.
CREATE SEQUENCE IF NOT EXISTS pharmacy_code_seq START 1001;
ALTER TABLE pharmacies ADD COLUMN IF NOT EXISTS shop_code text;
ALTER TABLE pharmacies ADD COLUMN IF NOT EXISTS pin_hash text;
ALTER TABLE pharmacies ADD COLUMN IF NOT EXISTS pin_set_at timestamptz;
ALTER TABLE pharmacies ADD COLUMN IF NOT EXISTS pin_failures integer NOT NULL DEFAULT 0;
ALTER TABLE pharmacies ADD COLUMN IF NOT EXISTS pin_locked_until timestamptz;
UPDATE pharmacies p SET shop_code = 'DK-' || nextval('pharmacy_code_seq')
  FROM (SELECT id FROM pharmacies WHERE shop_code IS NULL ORDER BY created_at) x
 WHERE p.id = x.id;
ALTER TABLE pharmacies ALTER COLUMN shop_code SET DEFAULT ('DK-' || nextval('pharmacy_code_seq'));
ALTER TABLE pharmacies ALTER COLUMN shop_code SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS pharmacies_shop_code_idx ON pharmacies (shop_code);

CREATE TABLE IF NOT EXISTS pharmacy_sessions (
  token_hash    bytea PRIMARY KEY,
  pharmacy_id   uuid NOT NULL REFERENCES pharmacies(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pharmacy_sessions_pharmacy_idx ON pharmacy_sessions (pharmacy_id);
