-- 004: fields the founder dashboard needs (licence check, opt-in, WhatsApp consent,
-- pharmacy language, last time the pharmacy opened its private link) and the
-- extra statuses the dashboard uses. Additive only: no data is changed or removed.

ALTER TYPE pharmacy_status ADD VALUE IF NOT EXISTS 'inactive';
ALTER TYPE application_status ADD VALUE IF NOT EXISTS 'converted';
ALTER TYPE application_status ADD VALUE IF NOT EXISTS 'dismissed';

ALTER TABLE pharmacies
  ADD COLUMN IF NOT EXISTS licence_number text,
  ADD COLUMN IF NOT EXISTS licence_verified_by text,
  ADD COLUMN IF NOT EXISTS licence_source text,
  ADD COLUMN IF NOT EXISTS licence_verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS opt_in_at timestamptz,
  ADD COLUMN IF NOT EXISTS opt_in_evidence text,
  ADD COLUMN IF NOT EXISTS whatsapp_opt_in_at timestamptz,
  ADD COLUMN IF NOT EXISTS whatsapp_evidence text,
  ADD COLUMN IF NOT EXISTS language text NOT NULL DEFAULT 'en',
  ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;

