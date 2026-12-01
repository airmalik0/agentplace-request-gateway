-- Runtime availability of each catalog service. The catalog itself (names, prices) lives in code.
CREATE TABLE services (
  id TEXT PRIMARY KEY,
  available INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0, 1)),
  reason TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0
);
INSERT INTO services (id) VALUES ('ac_service'), ('ac_repair'), ('deep_cleaning'), ('plumbing'), ('electrical');

-- One row per customer request. The row is also the outbox entry for delivery to the CRM.
-- All *_at columns are epoch milliseconds (UTC).
CREATE TABLE requests (
  id TEXT PRIMARY KEY,                       -- PL-XXXXXX
  dedupe_key TEXT NOT NULL UNIQUE,           -- sha256(service_id | phone_e164 | slot_start_utc)
  service_id TEXT NOT NULL REFERENCES services (id),
  customer_name TEXT NOT NULL,
  phone_e164 TEXT NOT NULL,
  email TEXT,
  area TEXT,
  notes TEXT,
  conversation_id TEXT,
  slot_date TEXT NOT NULL,                   -- YYYY-MM-DD, Asia/Dubai
  slot_time TEXT NOT NULL,                   -- HH:MM, Asia/Dubai
  slot_start_utc TEXT NOT NULL,              -- ISO 8601, UTC
  delivery_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (delivery_status IN ('pending', 'delivered', 'dead_letter')),
  crm_lead_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,       -- CRM calls made for this row (create + lookup)
  retry_round INTEGER NOT NULL DEFAULT 0,    -- scheduled retries so far, drives the backoff schedule
  needs_lookup INTEGER NOT NULL DEFAULT 0,   -- a create call may have reached the CRM: look it up before posting again
  next_attempt_at INTEGER,
  outbox_since INTEGER NOT NULL,             -- start of the current delivery window (insert or manual requeue); gives up 24 h later
  lease_owner TEXT,
  lease_until INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  delivered_at INTEGER
);
CREATE INDEX requests_outbox ON requests (delivery_status, next_attempt_at);

-- Idempotency-Key header: same key must always mean the same request body.
CREATE TABLE idempotency_keys (
  key TEXT PRIMARY KEY,
  body_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Every call made to the CRM, for debugging and the ops team.
CREATE TABLE delivery_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  attempt_no INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('create', 'lookup')),
  trigger TEXT NOT NULL CHECK (trigger IN ('inline', 'cron', 'ops')),
  outcome TEXT NOT NULL,
  http_status INTEGER,
  latency_ms INTEGER NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX delivery_attempts_request ON delivery_attempts (request_id, id);

-- Circuit breaker shared by all isolates (single row).
CREATE TABLE breaker (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  open_until INTEGER NOT NULL DEFAULT 0
);
INSERT INTO breaker (id) VALUES (1);
