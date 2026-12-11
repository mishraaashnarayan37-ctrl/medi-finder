-- 009: a search can ask pharmacies in several rounds of 5 (nearest first), not just once more.
ALTER TABLE requests ADD COLUMN IF NOT EXISTS rounds integer NOT NULL DEFAULT 1;
UPDATE requests SET rounds = 2 WHERE widened AND rounds = 1;
