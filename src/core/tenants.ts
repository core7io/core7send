/**
 * Tenants and their SES bindings.
 *
 * A core7send tenant is a business: the operator, or one client. It sends as one SES tenant in
 * the AWS account and region the Worker sends from: one core7send made, named after the core7send
 * tenant id, or an existing one the operator adopted by its name. The binding records that SES
 * tenant and its state; an SES tenant is bound to at most one core7send tenant. Three things can
 * hold a tenant's mail:
 *
 * - the operator's pause (`tenants.paused`), set and cleared only by the operator;
 * - SES's sending status (`ses_status`), mirrored from what the CLI read when binding, tenant
 *   events, the GetTenant poll, and send refusals, so SES stays the authority on it;
 * - core7send's configuration hold (`hold_reason`), set when SES refuses a send in a way that
 *   means the setup is wrong, and cleared only by the operator's resume.
 *
 * Held mail stays queued and keeps its attempts. It can still expire at its deadline.
 */
import { newId } from "../shared/ids.ts";
import {
  isGeneratedTenantName,
  isSesTenantName,
  parseTenantArn,
  REPUTATION_POLICIES,
  reputationPolicyArn,
  sesTenantNameFor,
  WORKER_CREDENTIAL_REF,
} from "../shared/ses-tenants.ts";
import { ApiError } from "./errors.ts";
import {
  type BindingRow,
  iso,
  type ReputationPolicy,
  type SesTenantStatus,
  type SuppressionScope,
  type TenantRow,
} from "./rows.ts";

export {
  parseTenantArn,
  REPUTATION_POLICIES,
  reputationPolicyArn,
  sesTenantNameFor,
  WORKER_CREDENTIAL_REF,
};

/** True when a binding lets live mail go to SES now. */
export function bindingUsable(
  binding: Pick<BindingRow, "retired_at" | "hold_reason" | "ses_status">,
) {
  return (
    binding.retired_at === null &&
    binding.hold_reason === null &&
    binding.ses_status !== "DISABLED" &&
    binding.ses_status !== "NOT_FOUND"
  );
}

/** SQL for the same rule, over a `tenant_bindings` row aliased `b`. */
export const BINDING_USABLE_SQL = `b.retired_at IS NULL AND b.hold_reason IS NULL
  AND (b.ses_status IS NULL OR b.ses_status IN ('ENABLED', 'REINSTATED'))`;

/** The tenant's binding in use, as a statement, for reading it in a batch with other state. */
export function activeBindingStatement(db: D1Database, tenantId: string): D1PreparedStatement {
  return db
    .prepare("SELECT * FROM tenant_bindings WHERE tenant_id = ? AND retired_at IS NULL")
    .bind(tenantId);
}

export function activeBinding(db: D1Database, tenantId: string): Promise<BindingRow | null> {
  return activeBindingStatement(db, tenantId).first<BindingRow>();
}

export function getBinding(db: D1Database, id: string): Promise<BindingRow | null> {
  return db.prepare("SELECT * FROM tenant_bindings WHERE id = ?").bind(id).first<BindingRow>();
}

export async function getTenant(db: D1Database, id: string): Promise<TenantRow> {
  const row = await db.prepare("SELECT * FROM tenants WHERE id = ?").bind(id).first<TenantRow>();
  if (!row) throw new ApiError(404, "not_found", "Unknown tenant");
  return row;
}

/** What this Worker can send through: its account, region and credential. */
export interface Connection {
  accountId: string | undefined;
  region: string;
}

export interface BindingInput {
  awsAccountId: string;
  region: string;
  credentialRef: string;
  sesTenantName: string;
  sesTenantId: string;
  sesTenantArn: string;
  configurationSet: string;
  reputationPolicy: ReputationPolicy;
  policyNext?: ReputationPolicy | null;
  policyNextAt?: number | null;
  suppressionScope: SuppressionScope;
  sesStatus: SesTenantStatus | null;
  ownership: "managed" | "adopted";
}

function invalid(message: string): ApiError {
  return new ApiError(400, "invalid_request", message);
}

/**
 * The rules a binding must meet whatever is already recorded. The Worker can only send with its
 * own credential, in its own account and region, so a binding anywhere else is refused rather
 * than stored unusable. A new SES tenant is named after the core7send tenant id; any other valid
 * SES name is an existing SES tenant the operator adopted, recorded as SES described it.
 * `tenantId` is null when checking an adoption for a tenant not created yet.
 */
function validateBinding(
  connection: Connection,
  tenantId: string | null,
  input: BindingInput,
): void {
  if (!connection.accountId) {
    throw new ApiError(
      503,
      "aws_account_not_configured",
      "Set AWS_ACCOUNT_ID before binding tenants",
    );
  }
  if (input.awsAccountId !== connection.accountId || input.region !== connection.region) {
    throw invalid(
      `this Worker sends from ${connection.accountId} in ${connection.region}, not ${input.awsAccountId} in ${input.region}`,
    );
  }
  if (input.credentialRef !== WORKER_CREDENTIAL_REF) {
    throw invalid(`credential_ref: this Worker has one credential, ${WORKER_CREDENTIAL_REF}`);
  }
  if (!isSesTenantName(input.sesTenantName)) {
    throw invalid("ses_tenant_name: not an SES tenant name");
  }
  const named = tenantId === null || input.sesTenantName !== sesTenantNameFor(tenantId);
  if (named) {
    if (input.ownership !== "adopted") {
      throw invalid("ses_tenant_name: must be the core7send tenant id, unless the binding adopts");
    }
    if (isGeneratedTenantName(input.sesTenantName)) {
      throw invalid(
        "ses_tenant_name: ten_ names are core7send's own, and this is another tenant's",
      );
    }
    if (input.policyNext != null || input.policyNextAt != null) {
      throw invalid("policy_next: an adopted SES tenant keeps its policy; nothing is planned");
    }
    if (input.sesStatus === null) {
      throw invalid("ses_status: an adopted SES tenant's status is the one SES reported");
    }
  }
  const arn = parseTenantArn(input.sesTenantArn);
  if (!arn || arn.account !== input.awsAccountId || arn.region !== input.region) {
    throw invalid("ses_tenant_arn: not an SES tenant ARN in this account and region");
  }
  if (arn.name !== null && (arn.name !== input.sesTenantName || arn.id !== input.sesTenantId)) {
    throw invalid("ses_tenant_arn: names a different SES tenant");
  }
  if (named && arn.name === null) {
    throw invalid("ses_tenant_arn: an adopted SES tenant's ARN is tenant/<name>/<id>");
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.configurationSet)) {
    throw invalid("configuration_set: not a configuration set name");
  }
}

function sameSesTenant(binding: BindingRow, input: BindingInput): boolean {
  return (
    binding.aws_account_id === input.awsAccountId &&
    binding.region === input.region &&
    binding.ses_tenant_name === input.sesTenantName &&
    binding.ses_tenant_id === input.sesTenantId &&
    binding.ses_tenant_arn === input.sesTenantArn
  );
}

/**
 * The tenant's binding if it already records exactly this SES tenant, or null if nothing stands
 * in the way. Throws if the tenant is bound to another SES tenant, or if this SES tenant (by ARN,
 * by id, or by name while in use) is recorded for another binding.
 */
async function existingOrConflict(
  db: D1Database,
  tenantId: string | null,
  input: BindingInput,
): Promise<BindingRow | null> {
  const existing = tenantId ? await activeBinding(db, tenantId) : null;
  if (existing) {
    if (sameSesTenant(existing, input)) return existing;
    throw new ApiError(
      409,
      "binding_exists",
      `Tenant ${tenantId} is already bound to the SES tenant ${existing.ses_tenant_name} (${existing.ses_tenant_arn}); retire that binding first`,
    );
  }
  const taken = await db
    .prepare(
      `SELECT b.*, t.name AS tenant_name FROM tenant_bindings b JOIN tenants t ON t.id = b.tenant_id
       WHERE b.ses_tenant_arn = ?1
          OR (b.aws_account_id = ?2 AND b.region = ?3 AND b.ses_tenant_id = ?4)
          OR (b.aws_account_id = ?2 AND b.region = ?3 AND b.ses_tenant_name = ?5
              AND b.retired_at IS NULL)
       ORDER BY b.retired_at IS NULL DESC LIMIT 1`,
    )
    .bind(
      input.sesTenantArn,
      input.awsAccountId,
      input.region,
      input.sesTenantId,
      input.sesTenantName,
    )
    .first<BindingRow & { tenant_name: string }>();
  if (!taken) return null;
  if (taken.retired_at === null) {
    throw new ApiError(
      409,
      "ses_tenant_bound",
      `The SES tenant ${taken.ses_tenant_name} (${taken.ses_tenant_arn}) is already bound to ${taken.tenant_name} (tenant ${taken.tenant_id}); an SES tenant sends for one core7send tenant`,
    );
  }
  // Mail accepted with the retired binding keeps it; reusing the SES tenant under a new binding
  // would split one SES tenant across two records.
  if (isGeneratedTenantName(taken.ses_tenant_name)) {
    throw new ApiError(
      409,
      "binding_retired",
      `The binding ${taken.id} for this SES tenant was retired. To bind the tenant again, export its suppressions, delete the SES tenant in AWS, then run c7send tenant bind (docs/TENANTS.md, Known limits)`,
    );
  }
  throw new ApiError(
    409,
    "binding_retired",
    `The binding ${taken.id} for the adopted SES tenant ${taken.ses_tenant_name} was retired, and a retired SES tenant isn't bound again. Keep ${taken.ses_tenant_name} in AWS: deleting it would delete its suppression list. Bind the tenant to another SES tenant instead, such as a new one from c7send tenant bind without --adopt (docs/TENANTS.md, Known limits)`,
  );
}

/**
 * Checks a binding as `bindTenant` would, without recording it: the CLI calls this before it
 * writes anything in SES. Returns the tenant's binding when it already records this SES tenant.
 */
export async function checkBinding(
  db: D1Database,
  connection: Connection,
  tenantId: string | null,
  input: BindingInput,
): Promise<BindingRow | null> {
  if (tenantId !== null) await getTenant(db, tenantId);
  validateBinding(connection, tenantId, input);
  return existingOrConflict(db, tenantId, input);
}

/**
 * Records the SES tenant that `c7send tenant create` or `tenant bind` made or adopted for a
 * core7send tenant. Re-posting the same SES tenant returns the same binding. The unique indexes on
 * `tenant_bindings` decide between concurrent attempts; the loser is answered as a check made
 * after the winner would be.
 */
export async function bindTenant(
  db: D1Database,
  connection: Connection,
  tenantId: string,
  input: BindingInput,
  now: number,
): Promise<BindingRow> {
  const existing = await checkBinding(db, connection, tenantId, input);
  if (existing) return existing;
  const id = newId("bnd", now);
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO tenant_bindings (
             id, tenant_id, aws_account_id, region, credential_ref, ses_tenant_name, ses_tenant_id,
             ses_tenant_arn, configuration_set, reputation_policy, policy_next, policy_next_at,
             suppression_scope, ses_status, status_origin, status_at, status_checked_at, ownership,
             created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?17, ?15, ?15, ?16, ?15)`,
        )
        .bind(
          id,
          tenantId,
          input.awsAccountId,
          input.region,
          input.credentialRef,
          input.sesTenantName,
          input.sesTenantId,
          input.sesTenantArn,
          input.configurationSet,
          input.reputationPolicy,
          input.policyNext ?? null,
          input.policyNextAt ?? null,
          input.suppressionScope,
          input.sesStatus,
          now,
          input.ownership,
          input.ownership === "adopted" ? "adopt" : "create",
        ),
      auditStatement(db, now, "tenant.bind", tenantId, {
        binding_id: id,
        ses_tenant_name: input.sesTenantName,
        ses_tenant_arn: input.sesTenantArn,
        ownership: input.ownership,
        reputation_policy: input.reputationPolicy,
        suppression_scope: input.suppressionScope,
        ses_status: input.sesStatus,
      }),
    ]);
  } catch (error) {
    if (!(error instanceof Error) || !/UNIQUE constraint failed/i.test(error.message)) throw error;
    const winner = await existingOrConflict(db, tenantId, input);
    if (winner) return winner;
    throw new ApiError(409, "binding_conflict", "Another binding was recorded meanwhile; retry");
  }
  const row = await getBinding(db, id);
  if (!row) throw new Error("binding disappeared");
  return row;
}

/**
 * Every binding, retired ones included, in the order they were recorded. A retired binding's SES
 * tenant stays its tenant's: SES keeps that tenant's identity associations, so the CLI's identity
 * guards read this, matching an SES tenant by its account, region and id.
 */
export async function allBindings(db: D1Database): Promise<BindingRow[]> {
  const { results } = await db
    .prepare("SELECT * FROM tenant_bindings ORDER BY created_at, rowid")
    .all<BindingRow>();
  return results;
}

/** Retires a binding. Mail accepted with it stays held on it; nothing moves to another binding. */
export async function retireBinding(db: D1Database, id: string, now: number): Promise<void> {
  const result = await db
    .prepare("UPDATE tenant_bindings SET retired_at = ? WHERE id = ? AND retired_at IS NULL")
    .bind(now, id)
    .run();
  if (result.meta.changes === 0) throw new ApiError(404, "not_found", "Unknown or retired binding");
  await auditStatement(db, now, "tenant.binding_retire", id).run();
}

export interface BindingUpdate {
  reputationPolicy?: ReputationPolicy;
  policyNext?: ReputationPolicy | null;
  policyNextAt?: number | null;
  suppressionScope?: SuppressionScope;
}

/** Records a change the CLI made in SES: a policy, a planned policy change, a suppression scope. */
export async function updateBinding(
  db: D1Database,
  id: string,
  input: BindingUpdate,
  now: number,
): Promise<BindingRow> {
  const binding = await getBinding(db, id);
  if (!binding) throw new ApiError(404, "not_found", "Unknown binding");
  await db.batch([
    db
      .prepare(
        `UPDATE tenant_bindings SET reputation_policy = ?, policy_next = ?, policy_next_at = ?,
           suppression_scope = ? WHERE id = ?`,
      )
      .bind(
        input.reputationPolicy ?? binding.reputation_policy,
        input.policyNext === undefined ? binding.policy_next : input.policyNext,
        input.policyNextAt === undefined ? binding.policy_next_at : input.policyNextAt,
        input.suppressionScope ?? binding.suppression_scope,
        id,
      ),
    // A policy the operator has set answers any reminder that one was due.
    db
      .prepare(
        `UPDATE operator_alerts SET resolved_at = ?
         WHERE binding_id = ? AND kind = 'policy_due' AND resolved_at IS NULL AND ? = 1`,
      )
      .bind(now, id, input.reputationPolicy !== undefined ? 1 : 0),
    auditStatement(db, now, "tenant.binding_update", binding.tenant_id, {
      binding_id: id,
      reputation_policy: input.reputationPolicy,
      policy_next: input.policyNext,
      suppression_scope: input.suppressionScope,
    }),
  ]);
  const row = await getBinding(db, id);
  if (!row) throw new Error("binding disappeared");
  return row;
}

/**
 * The operator's pause. Resuming also clears a configuration hold, which is how the operator says
 * the setup has been fixed. SES's own status is not touched here: `c7send tenant resume` sets it
 * in SES, and the next event or poll records it.
 */
export async function setTenantPaused(
  db: D1Database,
  tenantId: string,
  paused: boolean,
  now: number,
): Promise<void> {
  await getTenant(db, tenantId);
  const statements = [
    db.prepare("UPDATE tenants SET paused = ? WHERE id = ?").bind(paused ? 1 : 0, tenantId),
    auditStatement(db, now, paused ? "tenant.pause" : "tenant.resume", tenantId),
  ];
  if (!paused) {
    statements.push(
      db
        .prepare(
          `UPDATE tenant_bindings SET hold_reason = NULL, hold_at = NULL
           WHERE tenant_id = ? AND retired_at IS NULL`,
        )
        .bind(tenantId),
      db
        .prepare(
          `UPDATE operator_alerts SET resolved_at = ?
           WHERE tenant_id = ? AND kind = 'tenant_hold' AND resolved_at IS NULL`,
        )
        .bind(now, tenantId),
    );
  }
  await db.batch(statements);
}

export interface StatusObservation {
  status: SesTenantStatus;
  /** Where the status came from: `poll`, `dispatch`, `event:CUSTOMER_MANAGED`, `event:AWS_MANAGED`. */
  origin: string;
  cause: string | null;
  /** When SES says the status took effect, or when it was observed. */
  at: number;
}

/**
 * Statements that record SES's status for a binding, unless a newer one is already recorded:
 * events can arrive late and out of order. An observation of what SES says now (the poll, or a
 * send SES just refused) passes `force`, so it applies even over a status dated ahead of now.
 * A DISABLED or NOT_FOUND status that changes the recorded one raises an alert; an ENABLED or
 * REINSTATED one that applies resolves it. Both are decided in SQL before the update, from the
 * row as stored, not from the caller's copy of it.
 */
export function recordSesStatus(
  db: D1Database,
  binding: BindingRow,
  observation: StatusObservation,
  now: number,
  options: { force?: boolean } = {},
): D1PreparedStatement[] {
  // Whether the update below will apply, over a `tenant_bindings` row aliased `b`.
  const applies = options.force
    ? { sql: "b.id = ?", values: [binding.id] }
    : {
        sql: "b.id = ? AND (b.status_at IS NULL OR b.status_at <= ?)",
        values: [binding.id, observation.at],
      };
  const statements: D1PreparedStatement[] = [];
  if (observation.status === "DISABLED" || observation.status === "NOT_FOUND") {
    statements.push(
      alertStatement(
        db,
        now,
        {
          key: `tenant_disabled:${binding.id}:${observation.at}`,
          kind: "tenant_disabled",
          tenantId: binding.tenant_id,
          bindingId: binding.id,
          detail: {
            status: observation.status,
            origin: observation.origin,
            cause: observation.cause,
          },
        },
        {
          sql: `EXISTS (SELECT 1 FROM tenant_bindings b WHERE ${applies.sql}
                  AND (b.ses_status IS NULL OR b.ses_status != ?))`,
          values: [...applies.values, observation.status],
        },
      ),
    );
  } else {
    statements.push(
      db
        .prepare(
          `UPDATE operator_alerts SET resolved_at = ?
           WHERE binding_id = ? AND kind = 'tenant_disabled' AND resolved_at IS NULL
             AND EXISTS (SELECT 1 FROM tenant_bindings b WHERE ${applies.sql})`,
        )
        .bind(now, binding.id, ...applies.values),
    );
  }
  const guard = options.force ? "" : "AND (status_at IS NULL OR status_at <= ?5)";
  statements.push(
    db
      .prepare(
        `UPDATE tenant_bindings SET ses_status = ?1, status_origin = ?2, status_cause = ?3,
           status_at = ?5, status_checked_at = CASE WHEN ?2 = 'poll' THEN ?6 ELSE status_checked_at END
         WHERE id = ?4 ${guard}`,
      )
      .bind(
        observation.status,
        observation.origin,
        observation.cause?.slice(0, 200) ?? null,
        binding.id,
        observation.at,
        now,
      ),
  );
  return statements;
}

/** Statements that hold a binding for a configuration problem, and alert the operator. */
export function holdStatements(
  db: D1Database,
  binding: Pick<BindingRow, "id" | "tenant_id">,
  reason: string,
  now: number,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE tenant_bindings SET hold_reason = ?, hold_at = ?
         WHERE id = ? AND hold_reason IS NULL`,
      )
      .bind(reason, now, binding.id),
    alertStatement(db, now, {
      key: `tenant_hold:${binding.id}:${reason}`,
      kind: "tenant_hold",
      tenantId: binding.tenant_id,
      bindingId: binding.id,
      detail: { reason },
    }),
  ];
}

export interface AlertInput {
  key: string;
  kind: string;
  tenantId?: string | null;
  bindingId?: string | null;
  projectId?: string | null;
  detail?: Record<string, unknown>;
}

/**
 * An alert for the operator. The key makes it idempotent; an alert for a condition that recurs
 * after being resolved needs a key that differs, such as one carrying a time. `when` raises it
 * only if an SQL condition holds as the statement runs.
 */
export function alertStatement(
  db: D1Database,
  now: number,
  alert: AlertInput,
  when: { sql: string; values: unknown[] } = { sql: "true", values: [] },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO operator_alerts
         (dedupe_key, kind, tenant_id, binding_id, project_id, detail_json, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${when.sql}
       ON CONFLICT (dedupe_key) DO UPDATE SET resolved_at = NULL
       WHERE operator_alerts.resolved_at IS NOT NULL AND operator_alerts.kind = 'tenant_hold'`,
    )
    .bind(
      alert.key,
      alert.kind,
      alert.tenantId ?? null,
      alert.bindingId ?? null,
      alert.projectId ?? null,
      alert.detail ? JSON.stringify(alert.detail) : null,
      now,
      ...when.values,
    );
}

export function auditStatement(
  db: D1Database,
  now: number,
  action: string,
  target: string,
  detail?: Record<string, unknown>,
): D1PreparedStatement {
  return db
    .prepare("INSERT INTO audit_log (at, action, target, detail_json) VALUES (?, ?, ?, ?)")
    .bind(now, action, target, detail ? JSON.stringify(detail) : null);
}

/** Raises one alert per binding whose planned policy change is due. The CLI applies it. */
export async function alertDuePolicyChanges(db: D1Database, now: number): Promise<number> {
  const { results } = await db
    .prepare(
      `SELECT * FROM tenant_bindings
       WHERE retired_at IS NULL AND policy_next IS NOT NULL AND policy_next_at <= ?`,
    )
    .bind(now)
    .all<BindingRow>();
  if (results.length === 0) return 0;
  const outcome = await db.batch(
    results.map((b) =>
      alertStatement(db, now, {
        key: `policy_due:${b.id}:${b.policy_next}:${b.policy_next_at}`,
        kind: "policy_due",
        tenantId: b.tenant_id,
        bindingId: b.id,
        detail: { from: b.reputation_policy, to: b.policy_next },
      }),
    ),
  );
  return outcome.reduce((sum, r) => sum + r.meta.changes, 0);
}

export function bindingView(row: BindingRow) {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    aws_account_id: row.aws_account_id,
    region: row.region,
    credential_ref: row.credential_ref,
    ses_tenant_name: row.ses_tenant_name,
    ses_tenant_id: row.ses_tenant_id,
    ses_tenant_arn: row.ses_tenant_arn,
    configuration_set: row.configuration_set,
    reputation_policy: row.reputation_policy,
    policy_next: row.policy_next,
    policy_next_at: iso(row.policy_next_at),
    suppression_scope: row.suppression_scope,
    ses_status: row.ses_status,
    status_origin: row.status_origin,
    status_cause: row.status_cause,
    status_at: iso(row.status_at),
    status_checked_at: iso(row.status_checked_at),
    hold_reason: row.hold_reason,
    hold_at: iso(row.hold_at),
    ownership: row.ownership,
    usable: bindingUsable(row),
    created_at: iso(row.created_at),
    retired_at: iso(row.retired_at),
  };
}

export function tenantView(row: TenantRow, binding: BindingRow | null) {
  return {
    id: row.id,
    name: row.name,
    paused: row.paused === 1,
    created_at: iso(row.created_at),
    binding: binding ? bindingView(binding) : null,
  };
}
