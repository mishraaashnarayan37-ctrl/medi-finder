-- 006: chat messages from a pharmacy to the customer for one enquiry (ask).
-- Deleted with the request (7 days) through the asks cascade.
CREATE TABLE IF NOT EXISTS ask_messages (
  id          bigserial PRIMARY KEY,
  ask_id      uuid NOT NULL REFERENCES asks(id) ON DELETE CASCADE,
  body        text NOT NULL DEFAULT '' CHECK (length(body) <= 300),
  call_me     boolean NOT NULL DEFAULT false,
  phone       text CHECK (phone IS NULL OR length(phone) <= 20),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (length(body) > 0 OR call_me)
);
CREATE INDEX IF NOT EXISTS ask_messages_ask_idx ON ask_messages (ask_id, created_at);
