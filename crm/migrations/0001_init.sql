-- Leads received by the sandbox CRM. No unique constraint on external_ref on purpose:
-- like many real CRMs, this one does not deduplicate, so the caller has to.
CREATE TABLE leads (
  id TEXT PRIMARY KEY,                -- lead_xxxxxxxx
  external_ref TEXT,
  service_code TEXT NOT NULL,
  contact_name TEXT NOT NULL,
  contact_phone TEXT NOT NULL,
  contact_email TEXT,
  requested_start TEXT NOT NULL,      -- ISO 8601 as sent by the caller
  area TEXT,
  notes TEXT,
  source TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  created_at TEXT NOT NULL            -- ISO 8601, UTC
);
CREATE INDEX leads_external_ref ON leads (external_ref);
CREATE INDEX leads_created_at ON leads (created_at);

-- Fault injection state (single row), shared by all isolates.
CREATE TABLE fault (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL DEFAULT 'ok' CHECK (mode IN ('ok', 'down', 'slow', 'flaky', 'rate_limited')),
  expires_at INTEGER,                 -- epoch ms; the mode reverts to ok after this
  delay_ms INTEGER,                   -- slow mode response delay
  retry_after_seconds INTEGER,        -- rate_limited mode Retry-After value
  updated_at INTEGER
);
INSERT INTO fault (id, mode) VALUES (1, 'ok');
