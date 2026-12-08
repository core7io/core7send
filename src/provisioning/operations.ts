import type { Cli } from "../cli/context.ts";
import { domainAdd } from "../cli/domain.ts";
import { DEFAULT_BIND, tenantBind, tenantPolicy } from "../cli/tenant.ts";
import { checkDomain } from "../core/domains.ts";
import { ApiError } from "../core/errors.ts";
import { getOperation, type OperationRow } from "../core/onboarding.ts";
import type { BindingRow, DomainRow } from "../core/rows.ts";
import { activeBinding } from "../core/tenants.ts";
import { keyId, openSecret, sealSecret } from "../shared/secretbox.ts";
import {
  managementCli,
  type ProvisionerDeps,
  type ProvisionerEnv,
  requireProvisioning,
  withLease,
} from "./runtime.ts";

interface Connection {
  id: string;
  tenant_id: string;
  zone_id: string;
  zone_name: string;
  sealed_token: string;
  revoked_at: number | null;
}
function keys(env: ProvisionerEnv) {
  return { current: env.DNS_SECRET_KEY, previous: env.DNS_SECRET_KEY_PREVIOUS };
}
async function connection(env: ProvisionerEnv, row: OperationRow) {
  const result = await env.DB.prepare(
    "SELECT * FROM dns_connections WHERE id = ? AND tenant_id = ? AND revoked_at IS NULL",
  )
    .bind(row.dns_connection_id, row.tenant_id)
    .first<Connection>();
  if (!result) throw new ApiError(409, "dns_connection_revoked", "DNS connection is unavailable");
  if (row.domain !== result.zone_name && !row.domain.endsWith(`.${result.zone_name}`)) {
    throw new ApiError(409, "dns_zone_mismatch", "Domain is outside the connected zone");
  }
  return {
    row: result,
    token: await openSecret(result.sealed_token, keys(env), `dns:${result.id}`),
  };
}
async function update(
  env: ProvisionerEnv,
  row: OperationRow,
  now: number,
  input: {
    state?: string;
    step?: string;
    result?: unknown;
    cursor?: unknown;
    error?: string | null;
    delay?: number;
  },
) {
  await env.DB.prepare(
    `UPDATE provisioning_operations SET state = ?, step = ?, result_json = ?, cursor_json = ?, error_code = ?, retry_at = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(
      input.state ?? "pending",
      input.step ?? row.step,
      input.result === undefined ? row.result_json : JSON.stringify(input.result),
      input.cursor === undefined
        ? row.cursor_json
        : input.cursor === null
          ? null
          : JSON.stringify(input.cursor),
      input.error ?? null,
      now + (input.delay ?? 0),
      now,
      row.id,
    )
    .run();
}
interface Suppressed {
  EmailAddress: string;
  Reason: "BOUNCE" | "COMPLAINT";
}
/** Pages stay private; imports are idempotent and SES entries are added only when absent. */
async function suppressionPage(
  env: ProvisionerEnv,
  cli: Cli,
  row: OperationRow,
  binding: BindingRow,
  now: number,
) {
  const cursor = row.cursor_json
    ? (JSON.parse(row.cursor_json) as { phase: "account" | "tenant"; next?: string })
    : { phase: "account" as const };
  const response = await cli.sesOk("ListSuppressedDestinations", () =>
    cli.ses().listSuppressedDestinations({
      pageSize: 10,
      ...(cursor.phase === "tenant" ? { tenantName: binding.ses_tenant_name } : {}),
      ...(cursor.next ? { nextToken: cursor.next } : {}),
    }),
  );
  const raw = response.body.SuppressedDestinationSummaries ?? [];
  if (
    !Array.isArray(raw) ||
    raw.length > 10 ||
    raw.some(
      (e) =>
        !e || typeof e.EmailAddress !== "string" || !["BOUNCE", "COMPLAINT"].includes(e.Reason),
    )
  ) {
    throw new ApiError(
      409,
      "suppression_response_invalid",
      "Cannot establish the suppression list",
    );
  }
  const entries = raw as Suppressed[];
  await cli.service().request("POST", `/admin/tenants/${row.tenant_id}/suppressions/import`, {
    source: cursor.phase === "account" ? "ses_account" : "ses_tenant",
    entries: entries.map((e) => ({
      address: e.EmailAddress,
      reason: e.Reason === "COMPLAINT" ? "complaint" : "bounce",
    })),
  });
  if (cursor.phase === "account")
    for (const entry of entries) {
      const existing = await cli.sesOk(
        "GetSuppressedDestination",
        () => cli.ses().getSuppressedDestination(entry.EmailAddress, binding.ses_tenant_name),
        ["NotFoundException"],
      );
      if (existing.status === 200) {
        const item = existing.body.SuppressedDestination as
          | { EmailAddress?: string; Reason?: string }
          | undefined;
        if (
          item?.EmailAddress !== entry.EmailAddress ||
          !["BOUNCE", "COMPLAINT"].includes(item.Reason ?? "")
        ) {
          throw new ApiError(
            409,
            "suppression_response_invalid",
            "Cannot establish the destination suppression",
          );
        }
      }
      if (existing.status === 404)
        await cli.sesOk("PutSuppressedDestination", () =>
          cli.ses().putSuppressedDestination({
            address: entry.EmailAddress,
            reason: entry.Reason,
            tenantName: binding.ses_tenant_name,
          }),
        );
    }
  const next = response.body.NextToken;
  if (next !== undefined && next !== null && typeof next !== "string")
    throw new ApiError(409, "suppression_response_invalid", "Invalid suppression cursor");
  if (next) await update(env, row, now, { cursor: { ...cursor, next } });
  else if (cursor.phase === "account") await update(env, row, now, { cursor: { phase: "tenant" } });
  else {
    // Adoption is a manual transition: retain its established suppression scope.
    if (binding.ownership === "managed") {
      await cli.sesOk("PutTenantSuppressionAttributes", () =>
        cli
          .ses()
          .putTenantSuppressionAttributes(binding.ses_tenant_name, "TENANT", [
            "BOUNCE",
            "COMPLAINT",
          ]),
      );
      await cli
        .service()
        .request("PATCH", `/admin/bindings/${binding.id}`, { suppression_scope: "TENANT" });
    }
    await update(env, row, now, { step: "domain", cursor: null });
  }
}

async function advance(
  env: ProvisionerEnv,
  ctx: Parameters<typeof managementCli>[1],
  deps: ProvisionerDeps,
  renew: () => Promise<void>,
  row: OperationRow,
) {
  const now = deps.now();
  const dns = row.dns_connection_id ? await connection(env, row) : null;
  const cli = managementCli(env, ctx, deps, renew, dns?.token);
  if (row.step === "tenant") {
    await tenantBind(cli, row.tenant_id, DEFAULT_BIND);
    await renew();
    await update(env, row, now, { step: "suppressions" });
  } else if (row.step === "suppressions") {
    const binding = await activeBinding(env.DB, row.tenant_id);
    if (!binding) throw new ApiError(409, "tenant_not_connected", "Tenant has no binding");
    await suppressionPage(env, cli, row, binding, now);
  } else if (row.step === "domain") {
    const outcome = await domainAdd(cli, row.domain, {
      project: row.project_id,
      mailFrom: row.mail_from,
      yes: true,
      ...(dns ? { zoneId: dns.row.zone_id } : {}),
    });
    const result = {
      dns: {
        mode: dns ? "cloudflare" : "manual",
        records: outcome.plan.steps.map((s) => ({ action: s.action, ...s.record })),
        conflicts: outcome.plan.conflicts,
      },
      mail_from_domain: outcome.mailFromDomain,
    };
    await renew();
    await update(
      env,
      row,
      now,
      outcome.plan.conflicts
        ? { state: "blocked", error: "dns_conflict", result }
        : { state: "waiting_dns", step: "verification", delay: 60_000, result },
    );
  } else if (row.step === "verification") {
    const domain = await env.DB.prepare("SELECT * FROM domains WHERE name = ? AND project_id = ?")
      .bind(row.domain, row.project_id)
      .first<DomainRow>();
    if (!domain) throw new ApiError(409, "domain_not_registered", "Domain registration is missing");
    const checked = await checkDomain(env.DB, cli.ses(), domain, now);
    const ready =
      checked.status === "verified" &&
      checked.dkim_status === "SUCCESS" &&
      checked.mail_from_status === "SUCCESS";
    const result = {
      ...(row.result_json ? (JSON.parse(row.result_json) as object) : {}),
      verification: {
        status: checked.status,
        dkim: checked.dkim_status,
        mail_from: checked.mail_from_status,
      },
    };
    await renew();
    await update(
      env,
      row,
      now,
      ready
        ? { state: "ready", step: "complete", result }
        : now - row.created_at > 72 * 3_600_000
          ? { state: "blocked", error: "verification_pending", result }
          : { state: "waiting_dns", delay: 60_000, result },
    );
  } else throw new ApiError(409, "operation_step_invalid", "Unknown operation step");
}

/** One durable step per tick. Never sends mail or changes a suspension to enabled. */
export async function runProvisioning(
  env: ProvisionerEnv,
  ctx: Parameters<typeof managementCli>[1],
  deps: ProvisionerDeps,
) {
  if (env.PROVISIONING_MODE !== "ses") return { mode: "capture", processed: 0 };
  requireProvisioning(env);
  try {
    return await withLease(env, deps, async (renew) => {
      const now = deps.now();
      // Rotation is bounded and secrets never leave the private Worker.
      if (env.DNS_SECRET_KEY) {
        const id = await keyId(env.DNS_SECRET_KEY);
        const rows = await env.DB.prepare(
          "SELECT * FROM dns_connections WHERE revoked_at IS NULL AND sealed_token NOT LIKE ? LIMIT 5",
        )
          .bind(`c7s1.${id}.%`)
          .all<Connection>();
        for (const conn of rows.results) {
          const plain = await openSecret(conn.sealed_token, keys(env), `dns:${conn.id}`);
          const sealed = await sealSecret(plain, keys(env), `dns:${conn.id}`);
          await env.DB.prepare(
            "UPDATE dns_connections SET sealed_token = ? WHERE id = ? AND sealed_token = ?",
          )
            .bind(sealed, conn.id, conn.sealed_token)
            .run();
        }
      }
      const due = await env.DB.prepare(
        "SELECT * FROM tenant_bindings WHERE retired_at IS NULL AND ownership = 'managed' AND policy_next IS NOT NULL AND policy_next_at <= ? ORDER BY policy_next_at LIMIT 1",
      )
        .bind(now)
        .first<BindingRow>();
      if (due?.policy_next) {
        try {
          await tenantPolicy(managementCli(env, ctx, deps, renew), {
            tenantId: due.tenant_id,
            policy: due.policy_next,
          });
        } catch {
          // The sender's policy_due alert remains open; a failed transition must not stop onboarding.
          console.error(
            JSON.stringify({ event: "provisioning_policy_failed", binding_id: due.id }),
          );
        }
      }
      const row = await env.DB.prepare(
        "SELECT * FROM provisioning_operations WHERE state IN ('pending', 'waiting_dns') AND retry_at <= ? ORDER BY retry_at, id LIMIT 1",
      )
        .bind(now)
        .first<OperationRow>();
      if (!row) return { mode: "ses", processed: 0 };
      try {
        await advance(env, ctx, deps, renew, row);
      } catch (error) {
        await renew();
        // Provider management calls can be replayed; error text may contain secrets and is discarded.
        await update(env, row, deps.now(), {
          state: "blocked",
          error: error instanceof ApiError ? error.code : "provider_management_failed",
        });
      }
      return {
        mode: "ses",
        processed: 1,
        operation_id: row.id,
        state: (await getOperation(env.DB, row.id)).state,
      };
    });
  } catch (error) {
    if (error instanceof ApiError && error.code === "provisioner_busy")
      return { mode: "ses", processed: 0, busy: true };
    throw error;
  }
}
