-- How often a stored request was asked for again and answered "duplicate", and when it last happened.
-- Lets ops (and the conversation evals) see dedupe hits per customer phone.
ALTER TABLE requests ADD COLUMN duplicate_hits INTEGER NOT NULL DEFAULT 0;
ALTER TABLE requests ADD COLUMN last_duplicate_at INTEGER;
CREATE INDEX requests_phone ON requests (phone_e164, created_at);
