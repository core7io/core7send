-- core7send 0009: connection grants.
--
-- A connection grant lets one management workspace list
-- the domains an operator approved for it and issue a send-only token per site on them, without
-- ever holding ADMIN_TOKEN. The workspace holds the connection string, shown once as
-- `c7link.<base64url origin>.<grant id>.<secret>`; only a SHA-256 digest of the secret is stored.
--
-- A grant is bound to the HTTPS origin of this deployment and to the exact domains the operator
-- approved, each with the project it belonged to at approval. Only the operator adds or removes
-- approvals, and revocation is final: no route clears revoked_at. Timestamps are Unix epoch
-- milliseconds.

CREATE TABLE connection_grants (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  -- The HTTPS origin the workspace calls, such as https://send.example.com.
  origin TEXT NOT NULL,
  secret_sha256 TEXT NOT NULL,
  -- The mode of every site token the grant issues: live sends where the deployment does.
  token_mode TEXT NOT NULL CHECK (token_mode IN ('live', 'test')),
  -- Each site token's 24-hour cap; NULL means only the project's limit applies.
  site_daily_limit INTEGER CHECK (site_daily_limit IS NULL OR site_daily_limit > 0),
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER
);

-- The exact domains the operator approved for a grant. project_id and tenant_id are the domain's
-- when it was approved and never change: if the domain later belongs to another project, the
-- grant no longer sees it.
CREATE TABLE connection_grant_domains (
  grant_id TEXT NOT NULL REFERENCES connection_grants (id),
  domain TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  approved_at INTEGER NOT NULL,
  PRIMARY KEY (grant_id, domain)
);

-- Abort the entire approval batch if the operator's preflight went stale.
CREATE TRIGGER connection_grant_binding BEFORE INSERT ON connection_grant_domains
WHEN NOT EXISTS (
  SELECT 1 FROM domains d JOIN connection_grants g ON g.id = NEW.grant_id
  WHERE d.name = NEW.domain AND d.tenant_id = NEW.tenant_id AND d.project_id = NEW.project_id
    AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > NEW.approved_at)
)
BEGIN
  SELECT RAISE(ABORT, 'grant_binding_changed');
END;

CREATE INDEX connection_grant_domains_domain ON connection_grant_domains (domain);

-- A site token remembers the grant that issued it and the workspace's opaque site id. Its
-- allowed_domains is the one domain it was issued for.
ALTER TABLE tokens ADD COLUMN grant_id TEXT REFERENCES connection_grants (id);
ALTER TABLE tokens ADD COLUMN site_id TEXT;

-- At most one unrevoked token per grant, project, site and domain, so a retried request can't make more.
CREATE UNIQUE INDEX tokens_grant_site ON tokens (grant_id, project_id, site_id, allowed_domains)
  WHERE grant_id IS NOT NULL AND revoked_at IS NULL;

CREATE INDEX tokens_by_grant ON tokens (grant_id) WHERE grant_id IS NOT NULL;
