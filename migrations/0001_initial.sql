-- core7send initial schema.
--
-- The messages table is both the message ledger and the outbox: a queued row is due work.
-- Timestamps are Unix epoch milliseconds.

CREATE TABLE tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id),
  name TEXT NOT NULL,
  daily_limit INTEGER NOT NULL DEFAULT 1000 CHECK (daily_limit > 0),
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  webhook_url TEXT,
  webhook_secret TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (tenant_id, id)
);

CREATE TABLE domains (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL UNIQUE,
  mail_from_domain TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'failed')),
  dkim_status TEXT,
  mail_from_status TEXT,
  checked_at INTEGER,
  verified_at INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects (tenant_id, id)
);

CREATE INDEX domains_project ON domains (project_id);
CREATE INDEX domains_pending ON domains (status, checked_at);

CREATE TABLE tokens (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  secret_sha256 TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL CHECK (mode IN ('live', 'test')),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects (tenant_id, id)
);

CREATE INDEX tokens_project ON tokens (project_id);

-- state is the handoff to the provider; delivery is the latest recipient-level fact.
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  token_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_sha256 TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('live', 'test')),
  from_address TEXT NOT NULL,
  from_domain TEXT NOT NULL,
  to_address TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_json TEXT,
  sensitive INTEGER NOT NULL DEFAULT 0 CHECK (sensitive IN (0, 1)),
  not_after INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (
    state IN (
      'queued', 'dispatching', 'sent', 'failed', 'suppressed',
      'uncertain', 'expired', 'captured'
    )
  ),
  delivery TEXT CHECK (delivery IN ('delayed', 'delivered', 'bounced', 'complained')),
  provider_message_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_generation INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at INTEGER,
  UNIQUE (project_id, idempotency_key),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects (tenant_id, id)
);

CREATE INDEX messages_due ON messages (state, next_attempt_at);
CREATE INDEX messages_provider ON messages (provider_message_id);
CREATE INDEX messages_project_created ON messages (project_id, created_at);
CREATE INDEX messages_recipient ON messages (tenant_id, to_address, state);

CREATE TABLE suppressions (
  tenant_id TEXT NOT NULL REFERENCES tenants (id),
  address TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('bounce', 'complaint', 'manual')),
  source_message_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, address)
);

-- Verified provider events, deduplicated by the transport envelope id. Only minimal fields
-- are kept: no headers, subjects, or diagnostic text that can carry recipient data.
CREATE TABLE provider_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  provider_message_id TEXT,
  message_id TEXT,
  outcome TEXT NOT NULL,
  detail_json TEXT,
  occurred_at INTEGER,
  received_at INTEGER NOT NULL
);

CREATE INDEX provider_events_message ON provider_events (message_id);
CREATE INDEX provider_events_received ON provider_events (received_at);

CREATE TABLE webhook_deliveries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_status INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX webhook_deliveries_due ON webhook_deliveries (state, next_attempt_at);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  detail_json TEXT
);

-- Every externally meaningful change to a message enqueues a signed webhook for its project,
-- in the same transaction as the change. Projects without a webhook URL get nothing.
CREATE TRIGGER messages_state_webhook
AFTER UPDATE OF state ON messages
WHEN NEW.state IS NOT OLD.state
  AND NEW.state IN ('sent', 'failed', 'suppressed', 'uncertain', 'expired', 'captured')
BEGIN
  INSERT INTO webhook_deliveries (id, project_id, message_id, type, payload_json, next_attempt_at, created_at)
  SELECT
    'whd_' || lower(hex(randomblob(12))),
    p.id,
    NEW.id,
    'message.' || NEW.state,
    json_object(
      'id', NEW.id,
      'idempotency_key', NEW.idempotency_key,
      'status', NEW.state,
      'delivery', NEW.delivery,
      'provider_message_id', NEW.provider_message_id,
      'error', NEW.last_error,
      'occurred_at', NEW.updated_at
    ),
    NEW.updated_at,
    NEW.updated_at
  FROM projects p
  WHERE p.id = NEW.project_id AND p.webhook_url IS NOT NULL;
END;

CREATE TRIGGER messages_delivery_webhook
AFTER UPDATE OF delivery ON messages
WHEN NEW.delivery IS NOT OLD.delivery AND NEW.delivery IS NOT NULL
BEGIN
  INSERT INTO webhook_deliveries (id, project_id, message_id, type, payload_json, next_attempt_at, created_at)
  SELECT
    'whd_' || lower(hex(randomblob(12))),
    p.id,
    NEW.id,
    'message.' || NEW.delivery,
    json_object(
      'id', NEW.id,
      'idempotency_key', NEW.idempotency_key,
      'status', NEW.state,
      'delivery', NEW.delivery,
      'provider_message_id', NEW.provider_message_id,
      'error', NEW.last_error,
      'occurred_at', NEW.updated_at
    ),
    NEW.updated_at,
    NEW.updated_at
  FROM projects p
  WHERE p.id = NEW.project_id AND p.webhook_url IS NOT NULL;
END;
