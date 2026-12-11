-- 007: customers can reply to a pharmacy's message (same table; who wrote it is recorded).
ALTER TABLE ask_messages ADD COLUMN IF NOT EXISTS from_customer boolean NOT NULL DEFAULT false;
