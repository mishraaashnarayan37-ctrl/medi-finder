-- 005: phones that get new-enquiry alerts for a pharmacy (web push).
-- One row per browser/phone. Holds only what the browser gives for sending alerts; no personal data.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint     text PRIMARY KEY CHECK (endpoint LIKE 'https://%' AND length(endpoint) <= 1000),
  pharmacy_id  uuid NOT NULL REFERENCES pharmacies(id) ON DELETE CASCADE,
  p256dh       text NOT NULL,
  auth         text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_sent_at timestamptz,
  failures     integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS push_subscriptions_pharmacy_idx ON push_subscriptions (pharmacy_id);
