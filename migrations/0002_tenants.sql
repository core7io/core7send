-- core7send 0002: SES tenant bindings.
--
-- Each core7send tenant sends as its own SES tenant. A binding records that SES tenant and
-- the connection it lives in: the AWS account, the region, and which Worker credential sends
-- for it. The credential itself is a Worker secret; only its name is stored here.
-- Timestamps are Unix epoch milliseconds.

-- An operator's pause of every project of a tenant. Held mail stays queued and keeps its attempts.
ALTER TABLE tenants ADD COLUMN paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1));

CREATE TABLE tenant_bindings (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id),
  provider TEXT NOT NULL DEFAULT 'ses' CHECK (provider = 'ses'),
  -- The connection.
  aws_account_id TEXT NOT NULL CHECK (length(aws_account_id) = 12 AND aws_account_id NOT GLOB '*[^0-9]*'),
  region TEXT NOT NULL,
  credential_ref TEXT NOT NULL,
  -- The SES tenant. Its name is the core7send tenant id, so the sender's IAM policy can require
  -- every send to name a core7send tenant.
  ses_tenant_name TEXT NOT NULL,
  ses_tenant_id TEXT NOT NULL,
  ses_tenant_arn TEXT NOT NULL UNIQUE,
  configuration_set TEXT NOT NULL,
  reputation_policy TEXT NOT NULL CHECK (reputation_policy IN ('none', 'standard', 'strict')),
  -- A planned policy change, such as None for the first week and then Standard. The CLI applies
  -- it; the Worker only reminds the operator when it is due.
  policy_next TEXT CHECK (policy_next IN ('none', 'standard', 'strict')),
  policy_next_at INTEGER,
  suppression_scope TEXT NOT NULL DEFAULT 'ACCOUNT' CHECK (suppression_scope IN ('ACCOUNT', 'TENANT')),
  -- SES's view of the tenant's sending status, from CreateTenant, events, GetTenant or a refusal.
  ses_status TEXT CHECK (ses_status IN ('ENABLED', 'REINSTATED', 'DISABLED', 'NOT_FOUND')),
  status_origin TEXT,
  status_cause TEXT,
  status_at INTEGER,
  status_checked_at INTEGER,
  -- core7send's own hold after a send refusal that means a configuration problem, such as an
  -- identity not associated with the tenant. Only an operator's resume clears it.
  hold_reason TEXT,
  hold_at INTEGER,
  ownership TEXT NOT NULL DEFAULT 'managed' CHECK (ownership IN ('managed', 'adopted')),
  created_at INTEGER NOT NULL,
  retired_at INTEGER
);

-- At most one binding per tenant is in use. Retired bindings stay, because queued mail keeps the
-- binding it was accepted with and is never rerouted to a new one.
CREATE UNIQUE INDEX tenant_bindings_active ON tenant_bindings (tenant_id) WHERE retired_at IS NULL;
CREATE INDEX tenant_bindings_checked ON tenant_bindings (retired_at, status_checked_at);

-- Fixed at acceptance: dispatch always uses the binding a message was accepted with.
ALTER TABLE messages ADD COLUMN binding_id TEXT REFERENCES tenant_bindings (id);

-- Whether the domain's SES identity is associated with the tenant's SES tenant, as recorded by
-- `c7send domain add`.
ALTER TABLE domains ADD COLUMN association_binding_id TEXT REFERENCES tenant_bindings (id);
ALTER TABLE domains ADD COLUMN associated_at INTEGER;

-- Where a suppression came from: an SES event, the operator, or an import of SES's account list.
ALTER TABLE suppressions ADD COLUMN source TEXT;

-- Tenant status and reputation finding events name a binding rather than a message.
ALTER TABLE provider_events ADD COLUMN binding_id TEXT;
CREATE INDEX provider_events_binding ON provider_events (binding_id, received_at);

-- Things the operator should look at: a tenant paused by SES, a configuration hold, a reputation
-- finding, a policy change that is due. The dedupe key keeps one alert per occurrence.
CREATE TABLE operator_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  tenant_id TEXT,
  binding_id TEXT,
  detail_json TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE INDEX operator_alerts_open ON operator_alerts (resolved_at, created_at);
