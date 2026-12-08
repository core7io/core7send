import { z } from "zod";
import { isValidDomain } from "../shared/address.ts";
import { sha256Hex } from "../shared/crypto.ts";
import { newId } from "../shared/ids.ts";
import { ApiError } from "./errors.ts";
import { iso, type ProjectRow } from "./rows.ts";

export const OnboardingInput = z
  .object({
    tenant_id: z.string().optional(),
    tenant_name: z.string().min(1).max(200).optional(),
    project_id: z.string().optional(),
    project_name: z.string().min(1).max(200).optional(),
    domain: z
      .string()
      .max(253)
      .transform((v) => v.toLowerCase())
      .refine(isValidDomain),
    mail_from: z
      .string()
      .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/)
      .default("bounce"),
    daily_limit: z.number().int().positive().max(1_000_000).default(1000),
    dns_connection_id: z.string().optional(),
  })
  .strict()
  .refine((value) => isValidDomain(`${value.mail_from}.${value.domain}`), {
    message: "MAIL FROM must fit a valid domain",
    path: ["mail_from"],
  });
export type OnboardingInput = z.infer<typeof OnboardingInput>;
export interface OperationRow {
  id: string;
  idempotency_key: string;
  request_sha256: string;
  tenant_id: string;
  project_id: string;
  domain: string;
  dns_connection_id: string | null;
  mail_from: string;
  state: string;
  step: string;
  result_json: string | null;
  error_code: string | null;
  cursor_json: string | null;
  retry_at: number;
  created_at: number;
  updated_at: number;
}
export async function getOperation(db: D1Database, id: string) {
  const row = await db
    .prepare("SELECT * FROM provisioning_operations WHERE id = ?")
    .bind(id)
    .first<OperationRow>();
  if (!row) throw new ApiError(404, "not_found", "Unknown operation");
  return row;
}
export function operationView(row: OperationRow) {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    project_id: row.project_id,
    domain: row.domain,
    state: row.state,
    step: row.step,
    result: row.result_json ? (JSON.parse(row.result_json) as unknown) : null,
    error: row.error_code,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

/** Reserves all local resources atomically. Remote work always follows this commit. */
export async function startOnboarding(
  db: D1Database,
  input: OnboardingInput,
  key: string,
  now: number,
) {
  const hash = await sha256Hex(JSON.stringify(input));
  const previous = await db
    .prepare("SELECT * FROM provisioning_operations WHERE idempotency_key = ?")
    .bind(key)
    .first<OperationRow>();
  if (previous) {
    if (previous.request_sha256 !== hash)
      throw new ApiError(409, "idempotency_conflict", "This key names different onboarding");
    return { created: false, row: previous };
  }
  if (input.project_id && (input.project_name || input.tenant_id || input.tenant_name)) {
    throw new ApiError(
      400,
      "invalid_request",
      "project_id already determines its tenant; omit names and tenant fields",
    );
  }
  const project = input.project_id
    ? await db
        .prepare("SELECT * FROM projects WHERE id = ?")
        .bind(input.project_id)
        .first<ProjectRow>()
    : null;
  if (input.project_id && !project) throw new ApiError(404, "not_found", "Unknown project");
  if (
    !project &&
    (!input.project_name ||
      (!input.tenant_id && !input.tenant_name) ||
      (input.tenant_id && input.tenant_name))
  ) {
    throw new ApiError(
      400,
      "invalid_request",
      "Provide project_name and exactly one of tenant_id or tenant_name",
    );
  }
  const tenantId = project?.tenant_id ?? input.tenant_id ?? newId("ten", now);
  const projectId = project?.id ?? newId("prj", now);
  if (
    input.tenant_id &&
    !(await db.prepare("SELECT id FROM tenants WHERE id = ?").bind(tenantId).first())
  ) {
    throw new ApiError(404, "not_found", "Unknown tenant");
  }
  if (
    input.dns_connection_id &&
    !(await db
      .prepare(
        "SELECT id FROM dns_connections WHERE id = ? AND tenant_id = ? AND revoked_at IS NULL",
      )
      .bind(input.dns_connection_id, tenantId)
      .first())
  ) {
    throw new ApiError(404, "not_found", "Unknown DNS connection for this tenant");
  }
  const id = newId("op", now);
  const statements: D1PreparedStatement[] = [];
  if (!project && !input.tenant_id)
    statements.push(
      db
        .prepare("INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?)")
        .bind(tenantId, input.tenant_name, now),
    );
  if (!project)
    statements.push(
      db
        .prepare(
          "INSERT INTO projects (id, tenant_id, name, daily_limit, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(projectId, tenantId, input.project_name, input.daily_limit, now),
    );
  statements.push(
    db
      .prepare(`INSERT INTO provisioning_operations
    (id, idempotency_key, request_sha256, tenant_id, project_id, domain, dns_connection_id, mail_from, retry_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(
        id,
        key,
        hash,
        tenantId,
        projectId,
        input.domain,
        input.dns_connection_id ?? null,
        input.mail_from,
        now,
        now,
        now,
      ),
  );
  try {
    await db.batch(statements);
  } catch (error) {
    const winner = await db
      .prepare("SELECT * FROM provisioning_operations WHERE idempotency_key = ?")
      .bind(key)
      .first<OperationRow>();
    if (winner) {
      if (winner.request_sha256 !== hash)
        throw new ApiError(409, "idempotency_conflict", "This key names different onboarding");
      return { created: false, row: winner };
    }
    if (
      error instanceof Error &&
      /domain_reserved|UNIQUE constraint failed: provisioning_operations.domain/.test(error.message)
    ) {
      throw new ApiError(409, "domain_taken", "This domain is already assigned or being onboarded");
    }
    throw error;
  }
  return { created: true, row: await getOperation(db, id) };
}
