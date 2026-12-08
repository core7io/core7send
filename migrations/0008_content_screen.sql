-- core7send 0008: the content screen, the volume watch and the `held` state.
--
-- A client marks a message whose content a stranger chose (`screen: "visitor_content"`). A project
-- whose screen is on classifies such mail before it may be dispatched; mail judged spam, or mail
-- of a project whose screened sending the volume breaker paused, is `held` instead of sent. See
-- docs/CONTENT_SCREEN.md. Timestamps are Unix epoch milliseconds.

-- off: marked mail is sent as any other. observe: it is classified and the verdict recorded, but
-- nothing is held or paused. hold: spam is held, and the volume breaker may pause marked mail.
ALTER TABLE projects ADD COLUMN content_screen TEXT NOT NULL DEFAULT 'off'
  CHECK (content_screen IN ('off', 'observe', 'hold'));
-- The breaker's pause of the project's marked mail: sticky until the operator resumes it.
ALTER TABLE projects ADD COLUMN screen_paused_at INTEGER;
-- The last resume. The breaker counts marked mail accepted after it, so a resume starts afresh.
ALTER TABLE projects ADD COLUMN screen_resumed_at INTEGER;

-- Alerts about a project, and when an alert was handed to the operator's alert mail.
ALTER TABLE operator_alerts ADD COLUMN project_id TEXT;
ALTER TABLE operator_alerts ADD COLUMN notified_at INTEGER;

-- `held` is a new state, and SQLite can't change a CHECK constraint, so messages is rebuilt with
-- the same columns plus the screen's. Nothing references messages by foreign key.
PRAGMA defer_foreign_keys = true;

CREATE TABLE messages_0008 (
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
      'uncertain', 'expired', 'captured', 'held'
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
  binding_id TEXT REFERENCES tenant_bindings (id),
  -- What the client asked to be screened; NULL for ordinary mail.
  screen TEXT CHECK (screen IN ('visitor_content')),
  -- NULL while marked mail waits for the screen (it is not dispatched meanwhile). not_screened:
  -- the project's screen was off at acceptance. error: the classifier failed and the message
  -- went on unscreened (fail open).
  screen_verdict TEXT CHECK (screen_verdict IN ('ham', 'spam', 'error', 'not_screened')),
  -- Reason codes, the model and whether the verdict was enforced. Never content.
  screen_detail TEXT,
  screened_at INTEGER,
  UNIQUE (project_id, idempotency_key),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects (tenant_id, id)
);

INSERT INTO messages_0008 (
  id, tenant_id, project_id, token_id, idempotency_key, request_sha256, mode, from_address,
  from_domain, to_address, subject, body_json, sensitive, not_after, state, delivery,
  provider_message_id, attempts, next_attempt_at, lease_generation, lease_until, last_error,
  created_at, updated_at, sent_at, binding_id
)
SELECT
  id, tenant_id, project_id, token_id, idempotency_key, request_sha256, mode, from_address,
  from_domain, to_address, subject, body_json, sensitive, not_after, state, delivery,
  provider_message_id, attempts, next_attempt_at, lease_generation, lease_until, last_error,
  created_at, updated_at, sent_at, binding_id
FROM messages;

DROP TABLE messages;
ALTER TABLE messages_0008 RENAME TO messages;

CREATE INDEX messages_due ON messages (state, next_attempt_at);
CREATE INDEX messages_provider ON messages (provider_message_id);
CREATE INDEX messages_project_created ON messages (project_id, created_at);
CREATE INDEX messages_recipient ON messages (tenant_id, to_address, state);
CREATE INDEX messages_token_created ON messages (token_id, created_at);
CREATE INDEX messages_screen_pending ON messages (created_at)
  WHERE screen IS NOT NULL AND screen_verdict IS NULL AND state = 'queued';

-- As in 0001, with `held` among the changes a webhook reports.
CREATE TRIGGER messages_state_webhook
AFTER UPDATE OF state ON messages
WHEN NEW.state IS NOT OLD.state
  AND NEW.state IN ('sent', 'failed', 'suppressed', 'uncertain', 'expired', 'captured', 'held')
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
