CREATE TABLE operational_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  method TEXT NOT NULL,
  route TEXT NOT NULL,
  status INTEGER NOT NULL,
  code TEXT,
  duration_ms INTEGER NOT NULL,
  token_id TEXT,
  project_id TEXT,
  message_id TEXT
);
CREATE INDEX operational_logs_project ON operational_logs (project_id, id);
CREATE INDEX operational_logs_token ON operational_logs (token_id, id);
CREATE INDEX operational_logs_retention ON operational_logs (at);

CREATE TABLE dns_connections (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  zone_id TEXT NOT NULL,
  zone_name TEXT NOT NULL,
  sealed_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE provisioning_operations (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  request_sha256 TEXT NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  domain TEXT NOT NULL,
  dns_connection_id TEXT REFERENCES dns_connections(id),
  mail_from TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  step TEXT NOT NULL DEFAULT 'tenant',
  result_json TEXT,
  cursor_json TEXT,
  error_code TEXT,
  retry_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX provisioning_domain_active ON provisioning_operations(domain)
  WHERE state NOT IN ('ready', 'cancelled');
CREATE UNIQUE INDEX dns_connection_zone ON dns_connections(zone_id) WHERE revoked_at IS NULL;
CREATE TABLE provisioning_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
);
INSERT INTO provisioning_lock (id) VALUES (1);

CREATE TRIGGER provisioning_domain_guard BEFORE INSERT ON provisioning_operations
WHEN EXISTS (
  SELECT 1 FROM domains d WHERE
    (d.name = NEW.domain AND d.project_id != NEW.project_id) OR
    (d.tenant_id != NEW.tenant_id AND (d.name = NEW.domain OR substr(d.name, -length(NEW.domain) - 1) = '.' || NEW.domain OR substr(NEW.domain, -length(d.name) - 1) = '.' || d.name))
) OR EXISTS (
  SELECT 1 FROM provisioning_operations o WHERE
    (o.domain = NEW.domain AND o.project_id != NEW.project_id) OR
    (o.tenant_id != NEW.tenant_id AND (o.domain = NEW.domain OR substr(o.domain, -length(NEW.domain) - 1) = '.' || NEW.domain OR substr(NEW.domain, -length(o.domain) - 1) = '.' || o.domain))
)
BEGIN SELECT RAISE(ABORT, 'domain_reserved'); END;

CREATE TRIGGER registered_domain_reservation_guard BEFORE INSERT ON domains
WHEN EXISTS (SELECT 1 FROM provisioning_operations o WHERE
  (o.domain = NEW.name AND o.project_id != NEW.project_id) OR
  (o.tenant_id != NEW.tenant_id AND (o.domain = NEW.name OR substr(o.domain, -length(NEW.name) - 1) = '.' || NEW.name OR substr(NEW.name, -length(o.domain) - 1) = '.' || o.domain)))
BEGIN SELECT RAISE(ABORT, 'domain_reserved'); END;
