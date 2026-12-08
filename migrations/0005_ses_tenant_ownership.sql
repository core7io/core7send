-- core7send 0005: one SES tenant belongs to at most one core7send tenant.
--
-- A binding may now adopt an existing SES tenant by its own name, not only one named after the
-- core7send tenant id. Its ARN was already unique. These indexes also refuse, atomically, a
-- second binding that names the same SES tenant by its id, or by its name while both are in use.
-- A recreated SES tenant has a new id and ARN, so it can be bound under the old name once the old
-- binding is retired.

CREATE UNIQUE INDEX tenant_bindings_ses_name_active
  ON tenant_bindings (aws_account_id, region, ses_tenant_name) WHERE retired_at IS NULL;

CREATE UNIQUE INDEX tenant_bindings_ses_id
  ON tenant_bindings (aws_account_id, region, ses_tenant_id);
