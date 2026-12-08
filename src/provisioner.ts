import { Hono } from "hono";
import { z } from "zod";
import { tenantPause, tenantResume } from "./cli/tenant.ts";
import { ApiError } from "./core/errors.ts";
import { activeBinding, getTenant, tenantView } from "./core/tenants.ts";
import { CloudflareDns } from "./dns/cloudflare.ts";
import { parseBody, readJson } from "./http/body.ts";
import { runProvisioning } from "./provisioning/operations.ts";
import {
  liveDeps,
  managementCli,
  type ProvisionerEnv,
  requireProvisioning,
  withLease,
} from "./provisioning/runtime.ts";
import { newId } from "./shared/ids.ts";
import { sealSecret } from "./shared/secretbox.ts";

export const privateApp = new Hono<{ Bindings: ProvisionerEnv }>();
privateApp.onError((error, c) => {
  const known = error instanceof ApiError;
  return c.json(
    { error: { code: known ? error.code : "provider_management_failed" } },
    known ? (error.status as 400 | 404 | 409 | 503) : 503,
  );
});
privateApp.use("*", async (c, next) => {
  requireProvisioning(c.env);
  await next();
});
privateApp.post("/run", async (c) =>
  c.json(await runProvisioning(c.env, c.executionCtx, liveDeps)),
);
const ConnectionInput = z
  .object({
    tenant_id: z.string(),
    zone_id: z.string().regex(/^[a-f0-9]{32}$/),
    token: z.string().min(1).max(4096),
  })
  .strict();
privateApp.post("/connections", async (c) => {
  const input = parseBody(ConnectionInput, await readJson(c.req.raw, 8192));
  await getTenant(c.env.DB, input.tenant_id);
  if (!c.env.DNS_SECRET_KEY)
    throw new ApiError(503, "dns_key_missing", "DNS encryption key is missing");
  const zone = await new CloudflareDns(input.token).getZone(input.zone_id);
  const id = newId("dns", Date.now());
  const sealed = await sealSecret(input.token, { current: c.env.DNS_SECRET_KEY }, `dns:${id}`);
  try {
    await c.env.DB.prepare(
      "INSERT INTO dns_connections (id, tenant_id, zone_id, zone_name, sealed_token, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(id, input.tenant_id, zone.id, zone.name, sealed, Date.now())
      .run();
  } catch {
    throw new ApiError(409, "dns_zone_connected", "This zone already has an active connection");
  }
  return c.json({ id, tenant_id: input.tenant_id, zone_id: zone.id, zone_name: zone.name }, 201);
});
privateApp.delete("/connections/:id", async (c) => {
  return withLease(c.env, liveDeps, async () => {
    const result = await c.env.DB.prepare(
      "UPDATE dns_connections SET revoked_at = ?, sealed_token = '' WHERE id = ? AND revoked_at IS NULL",
    )
      .bind(Date.now(), c.req.param("id"))
      .run();
    if (!result.meta.changes) throw new ApiError(404, "not_found", "Unknown active DNS connection");
    return c.json({ revoked: true });
  });
});
privateApp.post("/tenants/:id/:action", async (c) => {
  const action = c.req.param("action");
  if (action !== "pause" && action !== "resume")
    throw new ApiError(404, "not_found", "Unknown action");
  const input = parseBody(
    z.object({ reinstate: z.boolean().default(false) }).strict(),
    await readJson(c.req.raw, 4096),
  );
  return withLease(c.env, liveDeps, async (renew) => {
    const cli = managementCli(c.env, c.executionCtx, liveDeps, renew);
    if (action === "pause") await tenantPause(cli, c.req.param("id"));
    else await tenantResume(cli, c.req.param("id"), input);
    if (cli.exitCode)
      throw new ApiError(409, "tenant_resume_refused", "Resolve the provider hold before resuming");
    return c.json(
      tenantView(
        await getTenant(c.env.DB, c.req.param("id")),
        await activeBinding(c.env.DB, c.req.param("id")),
      ),
    );
  });
});
export default {
  fetch: privateApp.fetch,
} satisfies ExportedHandler<ProvisionerEnv>;
