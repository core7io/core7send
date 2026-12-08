/** Privileged machine interface. Mounted after the admin authentication middleware. */
import { IdempotencyKey } from "@core7send/contracts";
import { Hono } from "hono";
import { z } from "zod";
import { ApiError } from "../core/errors.ts";
import {
  getOperation,
  OnboardingInput,
  type OperationRow,
  operationView,
  startOnboarding,
} from "../core/onboarding.ts";
import { parseBody, readJson } from "./body.ts";
import type { AppEnv } from "./context.ts";

export const control = new Hono<AppEnv>();
function configured(env: AppEnv["Bindings"]): Fetcher {
  if (!env.PROVISIONER)
    throw new ApiError(
      503,
      "provisioner_not_configured",
      "The internal provisioning service is not configured",
    );
  return env.PROVISIONER;
}
async function invoke(service: Fetcher, path: string, method: string, body?: unknown) {
  const response = await service.fetch(`https://provisioner.internal${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const envelope = (await response.json()) as { error?: { code?: string } };
    const code = envelope.error?.code;
    throw new ApiError(
      response.status === 404
        ? 404
        : response.status === 409
          ? 409
          : response.status === 400
            ? 400
            : 503,
      code && /^[a-z_]{1,60}$/.test(code) ? code : "provisioning_failed",
      "The provisioning service could not complete this operation",
    );
  }
  return response;
}

control.post("/onboarding", async (c) => {
  configured(c.env);
  const key = c.req.header("idempotency-key");
  if (!key || !IdempotencyKey.safeParse(key).success)
    throw new ApiError(400, "idempotency_key_required", "Provide an Idempotency-Key");
  const input = parseBody(OnboardingInput, await readJson(c.req.raw, 16 * 1024));
  const result = await startOnboarding(c.env.DB, input, key, Date.now());
  c.header("location", `/admin/operations/${result.row.id}`);
  return c.json(operationView(result.row), result.created ? 202 : 200);
});
control.get("/operations/:id", async (c) =>
  c.json(operationView(await getOperation(c.env.DB, c.req.param("id")))),
);
control.get("/operations", async (c) => {
  const limit = Number(c.req.query("limit") ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new ApiError(400, "invalid_request", "limit must be 1 to 100");
  const before = c.req.query("before");
  if (before && !/^op_[a-z0-9]{26}$/.test(before))
    throw new ApiError(400, "invalid_request", "Invalid cursor");
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM provisioning_operations ${before ? "WHERE id < ?" : ""} ORDER BY id DESC LIMIT ?`,
  )
    .bind(...(before ? [before] : []), limit + 1)
    .all<OperationRow>();
  return c.json({
    operations: results.slice(0, limit).map(operationView),
    next: results.length > limit ? results[limit - 1]?.id : null,
  });
});
control.post("/operations/:id/retry", async (c) => {
  configured(c.env);
  const row = await getOperation(c.env.DB, c.req.param("id"));
  const input = parseBody(
    z
      .object({
        dns_connection_id: z.string().max(64).optional(),
        manual_dns: z.boolean().optional(),
      })
      .strict(),
    await readJson(c.req.raw, 4096, true),
  );
  if (input.dns_connection_id && input.manual_dns)
    throw new ApiError(400, "invalid_request", "Choose a connection or manual DNS");
  const replacing = input.dns_connection_id !== undefined || input.manual_dns === true;
  if (row.state !== "blocked" && !(row.state === "waiting_dns" && replacing)) {
    if (replacing)
      throw new ApiError(
        409,
        "operation_not_editable",
        "Only blocked or waiting operations can change DNS connections",
      );
    return c.json(operationView(row));
  }
  let connectionId = row.dns_connection_id;
  if (input.manual_dns) connectionId = null;
  else if (input.dns_connection_id) {
    const conn = await c.env.DB.prepare(
      "SELECT zone_name FROM dns_connections WHERE id = ? AND tenant_id = ? AND revoked_at IS NULL",
    )
      .bind(input.dns_connection_id, row.tenant_id)
      .first<{ zone_name: string }>();
    if (!conn) throw new ApiError(404, "not_found", "Unknown active connection for this tenant");
    if (row.domain !== conn.zone_name && !row.domain.endsWith(`.${conn.zone_name}`))
      throw new ApiError(409, "dns_zone_mismatch", "Domain is outside the connected zone");
    connectionId = input.dns_connection_id;
  }
  const now = Date.now();
  const result =
    await c.env.DB.prepare(`UPDATE provisioning_operations SET state = 'pending', error_code = NULL,
    cursor_json = CASE WHEN step = 'suppressions' THEN NULL ELSE cursor_json END,
    step = CASE WHEN ? = 1 AND step = 'verification' THEN 'domain' ELSE step END,
    dns_connection_id = ?, retry_at = ?, updated_at = ? WHERE id = ? AND state = ?
    AND NOT EXISTS (SELECT 1 FROM provisioning_lock WHERE lease_until > ?)`)
      .bind(replacing ? 1 : 0, connectionId, now, now, row.id, row.state, now)
      .run();
  if (!result.meta.changes)
    throw new ApiError(
      503,
      "provisioner_busy",
      "Another management step is running; retry shortly",
    );
  return c.json(operationView(await getOperation(c.env.DB, row.id)));
});

control.post("/dns-connections", async (c) => {
  const response = await invoke(
    configured(c.env),
    "/connections",
    "POST",
    await readJson(c.req.raw, 16 * 1024),
  );
  return c.json(await response.json(), 201);
});
control.post("/run-provisioning", async (c) => {
  const response = await invoke(configured(c.env), "/run", "POST");
  return c.json(await response.json());
});
control.get("/dns-connections", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, tenant_id, zone_id, zone_name, created_at, revoked_at FROM dns_connections ORDER BY id",
  ).all();
  return c.json({ connections: results });
});
control.delete("/dns-connections/:id", async (c) => {
  await invoke(
    configured(c.env),
    `/connections/${encodeURIComponent(c.req.param("id"))}`,
    "DELETE",
  );
  return c.json({ revoked: true });
});
control.post("/tenants/:id/:action", async (c) => {
  const action = c.req.param("action");
  if (action !== "pause" && action !== "resume")
    throw new ApiError(404, "not_found", "Unknown action");
  const body = await readJson(c.req.raw, 4096);
  const response = await invoke(
    configured(c.env),
    `/tenants/${encodeURIComponent(c.req.param("id"))}/${action}`,
    "POST",
    body,
  );
  return c.json(await response.json());
});
