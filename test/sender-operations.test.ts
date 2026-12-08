import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { LogList, SCOPES } from "@core7send/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { tenantResume } from "../src/cli/tenant.ts";
import { acceptMessage } from "../src/core/accept.ts";
import { dispatchMessage } from "../src/core/dispatch.ts";
import {
  getOperation,
  OnboardingInput,
  operationView,
  startOnboarding,
} from "../src/core/onboarding.ts";
import { runProvisioning } from "../src/provisioning/operations.ts";
import { managementCli, type ProvisionerEnv, withLease } from "../src/provisioning/runtime.ts";
import { sealSecret } from "../src/shared/secretbox.ts";
import worker from "../src/worker.ts";
import { Clock, FakeSes } from "./cli/fake-world.ts";
import { call, fakeTransport, getMessage, json, seed, sendBody } from "./helpers.ts";

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM provisioning_operations").run();
});

function fixture() {
  const clock = new Clock();
  clock.now = Date.now();
  const ses = new FakeSes(clock);
  const config: ProvisionerEnv = {
    ...env,
    PROVISIONING_MODE: "ses",
    AWS_ACCESS_KEY_ID: "synthetic-access",
    AWS_SECRET_ACCESS_KEY: "synthetic-secret",
    DNS_SECRET_KEY: env.WEBHOOK_SECRET_KEY as string,
  };
  const deps = {
    now: () => clock.now,
    sleep: async (ms: number) => {
      clock.now += ms;
    },
    fetch: (async (input, init) => ses.handle(new Request(input, init))) as typeof fetch,
  };
  const tick = async () => {
    const ctx = createExecutionContext();
    const result = await runProvisioning(config, ctx, deps);
    await waitOnExecutionContext(ctx);
    clock.now += 61_000;
    return result;
  };
  return { clock, ses, config, deps, tick };
}
function input(domain: string) {
  return OnboardingInput.parse({
    tenant_name: "Synthetic client",
    project_name: "Synthetic app",
    domain,
  });
}

describe("durable backend onboarding", () => {
  it("uses the private binding from the live delivery cron and keeps capture previews inert", async () => {
    const triggered = vi.fn(async () => new Response(JSON.stringify({ processed: 0 })));
    const provisioner = { fetch: triggered } as unknown as Fetcher;
    for (const mode of ["capture", "ses"] as const) {
      const ctx = createExecutionContext();
      await worker.scheduled(
        {} as ScheduledController,
        {
          ...env,
          DELIVERY_MODE: mode,
          PROVISIONER: provisioner,
        },
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(triggered).toHaveBeenCalledTimes(mode === "capture" ? 0 : 1);
    }
    expect(triggered).toHaveBeenCalledWith("https://provisioner.internal/run", { method: "POST" });
  });

  it("replays concurrent acceptance and rolls back cross-tenant domain reservations", async () => {
    const domain = `onboard-${crypto.randomUUID()}.example`;
    const key = crypto.randomUUID();
    const accepted = await Promise.all([
      startOnboarding(env.DB, input(domain), key, Date.now()),
      startOnboarding(env.DB, input(domain), key, Date.now()),
    ]);
    expect(accepted[0]?.row.id).toBe(accepted[1]?.row.id);
    expect(accepted.filter((a) => a.created)).toHaveLength(1);
    await expect(
      startOnboarding(env.DB, input(`child.${domain}`), crypto.randomUUID(), Date.now()),
    ).rejects.toMatchObject({ code: "domain_taken" });
    await expect(
      startOnboarding(env.DB, input("other.example"), key, Date.now()),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    const { results } = await env.DB.prepare("SELECT id FROM tenants WHERE id = ?")
      .bind(accepted[0]?.row.tenant_id)
      .all();
    expect(results).toHaveLength(1);
  });

  it("progresses through suppression pages and manual DNS to verified readiness without sending", async () => {
    const f = fixture();
    const domain = `ready-${crypto.randomUUID()}.example`;
    const accepted = await startOnboarding(env.DB, input(domain), crypto.randomUUID(), f.clock.now);
    f.ses.addIdentity(domain);
    f.ses.accountSuppressions = [1, 2, 3].map((n) => ({
      EmailAddress: `synthetic${n}@example.org`,
      Reason: "BOUNCE",
    }));
    await f.tick(); // tenant
    const own = new Map([["synthetic1@example.org", "COMPLAINT"]]);
    f.ses.tenantSuppressions.set(accepted.row.tenant_id, own);
    for (let i = 0; i < 8 && (await getOperation(env.DB, accepted.row.id)).state !== "ready"; i++)
      await f.tick();
    const row = await getOperation(env.DB, accepted.row.id);
    expect(row.state).toBe("ready");
    expect(own.get("synthetic1@example.org")).toBe("COMPLAINT");
    expect(own.size).toBe(3);
    expect(f.ses.tenants.get(row.tenant_id)?.scope).toBe("TENANT");
    const local = await env.DB.prepare("SELECT COUNT(*) AS n FROM suppressions WHERE tenant_id = ?")
      .bind(row.tenant_id)
      .first<{ n: number }>();
    expect(local?.n).toBe(3);
    expect(JSON.stringify(operationView(row))).not.toContain("synthetic1@example.org");
    expect(f.ses.operations().some((op) => /outbound/.test(op))).toBe(false);
    f.clock.now += 8 * 24 * 3_600_000;
    await f.tick();
    expect(f.ses.tenants.get(row.tenant_id)?.policy).toMatch(/\/standard$/);
  });

  it("recovers a lost create response using matching tags and resumes a blocked suppression copy", async () => {
    const f = fixture();
    const domain = `recovery-${crypto.randomUUID()}.example`;
    const { row } = await startOnboarding(env.DB, input(domain), crypto.randomUUID(), f.clock.now);
    const created = f.ses.addTenant(row.tenant_id);
    created.Tags = [
      { Key: "managed-by", Value: "core7send" },
      { Key: "core7send-tenant", Value: row.tenant_id },
    ];
    f.ses.addIdentity(domain);
    await f.tick();
    expect((await getOperation(env.DB, row.id)).step).toBe("suppressions");
    f.ses.accountSuppressions = [{ EmailAddress: "recovery@example.org", Reason: "BOUNCE" }];
    f.ses.failPutAt = 1;
    await f.tick();
    expect((await getOperation(env.DB, row.id)).state).toBe("blocked");
    const retry = await call(`/admin/operations/${row.id}/retry`, {
      admin: true,
      method: "POST",
      body: new Uint8Array(0),
      env: { PROVISIONER: {} as Fetcher },
    });
    expect(retry.status).toBe(200);
    f.ses.failPutAt = null;
    for (let i = 0; i < 5; i++) await f.tick();
    expect((await getOperation(env.DB, row.id)).state).toBe("ready");
    expect(f.ses.tenants.size).toBe(1);
  });

  it("blocks revoked and foreign-zone connections before remote work and keeps secrets out of reads", async () => {
    const f = fixture();
    const s = await seed();
    const id = `dns_00000000000000000000000001`;
    const token = "synthetic-dns-secret";
    const sealed = await sealSecret(token, { current: f.config.DNS_SECRET_KEY }, `dns:${id}`);
    await env.DB.prepare(
      "INSERT INTO dns_connections (id,tenant_id,zone_id,zone_name,sealed_token,created_at) VALUES (?,?,?,?,?,?)",
    )
      .bind(id, s.tenantId, "a".repeat(32), "zone.example", sealed, f.clock.now)
      .run();
    const { row } = await startOnboarding(
      env.DB,
      OnboardingInput.parse({
        project_id: s.projectId,
        domain: "foreign.example",
        dns_connection_id: id,
      }),
      crypto.randomUUID(),
      f.clock.now,
    );
    await f.tick();
    expect((await getOperation(env.DB, row.id)).error_code).toBe("dns_zone_mismatch");
    expect(f.ses.calls).toHaveLength(0);
    const list = JSON.stringify(await json(await call("/admin/dns-connections", { admin: true })));
    expect(list).not.toContain(token);
    expect(list).not.toContain(sealed);
    await env.DB.prepare("UPDATE dns_connections SET revoked_at = ? WHERE id = ?")
      .bind(f.clock.now, id)
      .run();
    await call(`/admin/operations/${row.id}/retry`, {
      admin: true,
      method: "POST",
      env: { PROVISIONER: {} as Fetcher },
    });
    await f.tick();
    expect((await getOperation(env.DB, row.id)).error_code).toBe("dns_connection_revoked");
  });

  it("changes DNS recovery through the API only when no management lease is active", async () => {
    const f = fixture();
    const { row } = await startOnboarding(
      env.DB,
      input(`retry-${crypto.randomUUID()}.example`),
      crypto.randomUUID(),
      f.clock.now,
    );
    await env.DB.prepare(
      "UPDATE provisioning_operations SET state='blocked', step='verification' WHERE id=?",
    )
      .bind(row.id)
      .run();
    const retry = () =>
      call(`/admin/operations/${row.id}/retry`, {
        admin: true,
        method: "POST",
        body: JSON.stringify({ manual_dns: true }),
        env: { PROVISIONER: {} as Fetcher },
      });
    await withLease(f.config, f.deps, async () => {
      expect((await retry()).status).toBe(503);
    });
    expect((await retry()).status).toBe(200);
    expect(await getOperation(env.DB, row.id)).toMatchObject({
      state: "pending",
      step: "domain",
      dns_connection_id: null,
    });
    expect(
      OnboardingInput.safeParse({ ...input("label.example"), mail_from: "-invalid" }).success,
    ).toBe(false);
  });

  it("does not declare cached verification ready after a refused provider read", async () => {
    const f = fixture();
    const s = await seed();
    await env.DB.prepare(
      "UPDATE domains SET dkim_status='SUCCESS', mail_from_status='SUCCESS' WHERE name=?",
    )
      .bind(s.domain)
      .run();
    const { row } = await startOnboarding(
      env.DB,
      OnboardingInput.parse({ project_id: s.projectId, domain: s.domain }),
      crypto.randomUUID(),
      f.clock.now,
    );
    await env.DB.prepare("UPDATE provisioning_operations SET step='verification' WHERE id=?")
      .bind(row.id)
      .run();
    f.ses.replies.set("GET /v2/email/identities/:name", () => new Response("{}", { status: 403 }));
    await f.tick();
    expect(await getOperation(env.DB, row.id)).toMatchObject({
      state: "blocked",
      error_code: "domain_check_failed",
    });
  });

  it("applies only missing DNS records inside the sealed zone", async () => {
    const f = fixture();
    const s = await seed();
    const zoneId = crypto.randomUUID().replaceAll("-", "");
    const connId = "dns_00000000000000000000000009";
    const sealed = await sealSecret(
      "synthetic-zone-token",
      { current: f.config.DNS_SECRET_KEY },
      `dns:${connId}`,
    );
    await env.DB.prepare(
      "INSERT INTO dns_connections (id,tenant_id,zone_id,zone_name,sealed_token,created_at) VALUES (?,?,?,?,?,?)",
    )
      .bind(connId, s.tenantId, zoneId, s.domain, sealed, f.clock.now)
      .run();
    const creates: Array<{ path: string; body: Record<string, unknown> }> = [];
    const sesFetch = f.deps.fetch;
    f.deps.fetch = (async (url, init) => {
      const req = new Request(url, init);
      const parsed = new URL(req.url);
      if (parsed.hostname !== "api.cloudflare.com") return sesFetch(req);
      const result =
        req.method === "POST"
          ? {}
          : parsed.pathname.endsWith("/dns_records")
            ? []
            : { id: zoneId, name: s.domain };
      if (req.method === "POST")
        creates.push({
          path: parsed.pathname,
          body: (await req.json()) as Record<string, unknown>,
        });
      return Response.json({ success: true, result });
    }) as typeof fetch;
    f.ses.addIdentity(s.domain);
    const { row } = await startOnboarding(
      env.DB,
      OnboardingInput.parse({
        project_id: s.projectId,
        domain: s.domain,
        dns_connection_id: connId,
      }),
      crypto.randomUUID(),
      f.clock.now,
    );
    for (let i = 0; i < 6; i++) await f.tick();
    expect((await getOperation(env.DB, row.id)).state).toBe("ready");
    expect(creates).toHaveLength(6);
    expect(creates.every((c) => c.path === `/client/v4/zones/${zoneId}/dns_records`)).toBe(true);
    expect(
      creates.filter((c) => c.body.type === "CNAME").every((c) => c.body.proxied === false),
    ).toBe(true);
  });

  it("holds a global lease, refuses live work in capture mode, and never resumes an AWS suspension", async () => {
    const f = fixture();
    const ctx = createExecutionContext();
    await withLease(f.config, f.deps, async () => {
      await expect(withLease(f.config, f.deps, async () => {})).rejects.toMatchObject({
        code: "provisioner_busy",
      });
    });
    await runProvisioning({ ...f.config, PROVISIONING_MODE: "capture" }, ctx, f.deps);
    expect(f.ses.calls).toHaveLength(0);
    const s = await seed();
    const ses = f.ses.addTenant(s.tenantId, { aws: "DISABLED" });
    // Use the actual binding created by the runner.
    const { row } = await startOnboarding(
      env.DB,
      OnboardingInput.parse({ project_id: s.projectId, domain: s.domain }),
      crypto.randomUUID(),
      f.clock.now,
    );
    ses.Tags = [
      { Key: "managed-by", Value: "core7send" },
      { Key: "core7send-tenant", Value: s.tenantId },
    ];
    await f.tick();
    await env.DB.prepare("UPDATE tenants SET paused = 1 WHERE id = ?").bind(s.tenantId).run();
    await withLease(f.config, f.deps, async (renew) => {
      const cli = managementCli(f.config, ctx, f.deps, renew);
      await tenantResume(cli, s.tenantId, { reinstate: true });
      expect(cli.exitCode).toBe(2);
    });
    expect(
      (
        await env.DB.prepare("SELECT paused FROM tenants WHERE id = ?")
          .bind(s.tenantId)
          .first<{ paused: number }>()
      )?.paused,
    ).toBe(1);
    expect((await getOperation(env.DB, row.id)).step).toBe("suppressions");
    await waitOnExecutionContext(ctx);
  });
});

describe("application cancellation and operational evidence", () => {
  it("does not let operator requeue undo an application's cancellation", async () => {
    const s = await seed({ grants: { scopes: [...SCOPES] } });
    const { row } = await acceptMessage(
      env.DB,
      s.principal,
      "cancel-withdrawal",
      sendBody(s.domain),
      Date.now(),
    );
    expect(
      (await call(`/v1/messages/${row.id}/cancel`, { token: s.token, method: "POST" })).status,
    ).toBe(200);
    const requeue = await call(`/admin/messages/${row.id}/requeue`, {
      admin: true,
      method: "POST",
      body: JSON.stringify({ confirm_possible_duplicate: true }),
    });
    expect(requeue.status).toBe(409);
    expect(await json(requeue)).toMatchObject({ error: { code: "not_requeueable" } });
    expect(await getMessage(row.id)).toMatchObject({
      state: "failed",
      last_error: "cancelled_by_application",
    });
  });

  it("cancels only queued authorized mail, repeats safely, and refuses after dispatch starts", async () => {
    const s = await seed({ grants: { scopes: [...SCOPES] } });
    const { row: accepted } = await acceptMessage(
      env.DB,
      s.principal,
      "cancel-test",
      sendBody(s.domain, { sensitive: true }),
      Date.now(),
    );
    const other = await seed({ grants: { scopes: [...SCOPES] } });
    expect(
      (await call(`/v1/messages/${accepted.id}/cancel`, { token: other.token, method: "POST" }))
        .status,
    ).toBe(404);
    expect(
      (await call(`/v1/messages/${accepted.id}/cancel`, { token: s.token, method: "POST" })).status,
    ).toBe(200);
    expect(
      (await call(`/v1/messages/${accepted.id}/cancel`, { token: s.token, method: "POST" })).status,
    ).toBe(200);
    expect(await getMessage(accepted.id)).toMatchObject({
      state: "failed",
      last_error: "cancelled_by_application",
      body_json: null,
    });
    await env.DB.prepare("UPDATE messages SET state='dispatching' WHERE id=?")
      .bind(accepted.id)
      .run();
    expect(
      (await call(`/v1/messages/${accepted.id}/cancel`, { token: s.token, method: "POST" })).status,
    ).toBe(409);
  });

  it("makes cancellation and a concurrent dispatch claim mutually exclusive", async () => {
    const s = await seed({ grants: { scopes: [...SCOPES] } });
    const { row } = await acceptMessage(
      env.DB,
      s.principal,
      crypto.randomUUID(),
      sendBody(s.domain),
      Date.now(),
    );
    const transport = fakeTransport({
      kind: "accepted",
      providerMessageId: "synthetic-provider-id",
    });
    const [cancelled, dispatched] = await Promise.all([
      call(`/v1/messages/${row.id}/cancel`, { token: s.token, method: "POST" }),
      dispatchMessage({ db: env.DB, live: transport, now: Date.now }, row.id),
    ]);
    if (cancelled.status === 200) {
      expect(dispatched.claimed).toBe(false);
      expect(transport.sent).toHaveLength(0);
      expect((await getMessage(row.id))?.last_error).toBe("cancelled_by_application");
    } else {
      expect(cancelled.status).toBe(409);
      expect(dispatched.claimed).toBe(true);
      expect(transport.sent).toHaveLength(1);
    }
  });

  it("persists redacted route patterns and pages only this credential's requests", async () => {
    const s = await seed({ grants: { scopes: [...SCOPES] } });
    const other = await seed({ grants: { scopes: [...SCOPES] } });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await call("/v1/domains?secret=private-query", { token: s.token });
      await call("/v1/domains", { token: other.token });
      await call("/v1/path-containing-private-data", { token: s.token });
      const page = LogList.parse(await (await call("/v1/logs?limit=1", { token: s.token })).json());
      expect(page.logs).toHaveLength(1);
      expect(page.logs.every((r) => r.token_id === s.principal.tokenId)).toBe(true);
      const raw = JSON.stringify(
        (await env.DB.prepare("SELECT * FROM operational_logs").all()).results,
      );
      expect(raw).not.toContain("private-query");
      expect(raw).not.toContain("path-containing-private-data");
      expect(raw).not.toContain(s.token);
      expect((await call("/v1/logs?limit=101", { token: s.token })).status).toBe(400);
    } finally {
      log.mockRestore();
    }
  });
});
