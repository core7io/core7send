import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { alertDuePolicyChanges } from "../src/core/tenants.ts";
import { bind, bindInput, call, json, seed, sendBody } from "./helpers.ts";

function bindingBody(tenantId: string, overrides: Record<string, unknown> = {}) {
  const input = bindInput(tenantId);
  return {
    aws_account_id: input.awsAccountId,
    region: input.region,
    credential_ref: input.credentialRef,
    ses_tenant_name: input.sesTenantName,
    ses_tenant_id: input.sesTenantId,
    ses_tenant_arn: input.sesTenantArn,
    configuration_set: input.configurationSet,
    reputation_policy: "none",
    policy_next: "standard",
    policy_next_at: new Date(Date.now() + 7 * 24 * 3_600_000).toISOString(),
    suppression_scope: "ACCOUNT",
    ses_status: "ENABLED",
    ...overrides,
  };
}

interface TenantView {
  id: string;
  paused: boolean;
  binding: null | {
    id: string;
    ses_tenant_name: string;
    reputation_policy: string;
    policy_next: string | null;
    ses_status: string | null;
    usable: boolean;
  };
}

describe("tenant administration", () => {
  it("records a binding, shows it, and pauses and resumes the tenant", async () => {
    const tenant = await json<{ id: string }>(
      await call("/admin/tenants", {
        method: "POST",
        admin: true,
        body: JSON.stringify({ name: "Client A" }),
      }),
    );
    const bound = await call(`/admin/tenants/${tenant.id}/binding`, {
      method: "POST",
      admin: true,
      body: JSON.stringify(bindingBody(tenant.id)),
    });
    expect(bound.status).toBe(201);

    const listed = await json<{ tenants: TenantView[] }>(
      await call("/admin/tenants", { admin: true }),
    );
    const view = listed.tenants.find((t) => t.id === tenant.id);
    expect(view?.binding?.ses_tenant_name).toBe(tenant.id);
    expect(view?.binding?.reputation_policy).toBe("none");
    expect(view?.binding?.policy_next).toBe("standard");
    expect(view?.binding?.usable).toBe(true);

    const paused = await json<TenantView>(
      await call(`/admin/tenants/${tenant.id}`, {
        method: "PATCH",
        admin: true,
        body: JSON.stringify({ paused: true }),
      }),
    );
    expect(paused.paused).toBe(true);
    const overview = await json<{ tenants: { paused: number } }>(
      await call("/admin/overview", { admin: true }),
    );
    expect(overview.tenants.paused).toBeGreaterThanOrEqual(1);
    const resumed = await json<TenantView>(
      await call(`/admin/tenants/${tenant.id}`, {
        method: "PATCH",
        admin: true,
        body: JSON.stringify({ paused: false }),
      }),
    );
    expect(resumed.paused).toBe(false);
  });

  it("refuses a binding for another account", async () => {
    const s = await seed();
    const response = await call(`/admin/tenants/${s.tenantId}/binding`, {
      method: "POST",
      admin: true,
      body: JSON.stringify(bindingBody(s.tenantId, { aws_account_id: "999999999999" })),
    });
    expect(response.status).toBe(400);
  });

  it("records a domain's association only when the tenant has a binding", async () => {
    const s = await seed();
    const name = `assoc-${crypto.randomUUID().slice(0, 8)}.example`;
    const body = {
      project_id: s.projectId,
      name,
      mail_from_domain: `bounce.${name}`,
      associated: true,
    };
    const refused = await call("/admin/domains", {
      method: "POST",
      admin: true,
      body: JSON.stringify(body),
    });
    expect(refused.status).toBe(409);

    const binding = await bind(s.tenantId);
    const ok = await json<{ association_binding_id: string }>(
      await call("/admin/domains", { method: "POST", admin: true, body: JSON.stringify(body) }),
    );
    expect(ok.association_binding_id).toBe(binding.id);
  });

  it("takes the status the CLI read back from SES, and lists and resolves alerts", async () => {
    const s = await seed();
    const binding = await bind(s.tenantId);
    const disabled = await json<{ ses_status: string; usable: boolean }>(
      await call(`/admin/bindings/${binding.id}/status`, {
        method: "POST",
        admin: true,
        body: JSON.stringify({ ses_status: "DISABLED", cause: "Paused by the operator" }),
      }),
    );
    expect(disabled).toMatchObject({ ses_status: "DISABLED", usable: false });

    const refused = await call("/v1/messages", {
      method: "POST",
      token: s.token,
      headers: { "idempotency-key": "held" },
      body: JSON.stringify(sendBody(s.domain)),
    });
    expect(refused.status).toBe(403);
    expect((await json<{ error: { code: string } }>(refused)).error.code).toBe("tenant_held");

    const alerts = await json<{ alerts: Array<{ id: number; kind: string; tenant_id: string }> }>(
      await call("/admin/alerts", { admin: true }),
    );
    const alert = alerts.alerts.find((a) => a.tenant_id === s.tenantId);
    expect(alert?.kind).toBe("tenant_disabled");
    const resolved = await call(`/admin/alerts/${alert?.id}/resolve`, {
      method: "POST",
      admin: true,
      body: "{}",
    });
    expect(resolved.status).toBe(200);
  });

  it("reminds the operator once when a planned policy change is due", async () => {
    const s = await seed();
    const binding = await bind(s.tenantId, { policyNextAt: Date.now() - 1000 });
    expect(await alertDuePolicyChanges(env.DB, Date.now())).toBeGreaterThanOrEqual(1);
    await alertDuePolicyChanges(env.DB, Date.now());
    const { results } = await env.DB.prepare(
      "SELECT kind FROM operator_alerts WHERE binding_id = ? AND kind = 'policy_due'",
    )
      .bind(binding.id)
      .all();
    expect(results).toHaveLength(1);

    const applied = await json<{ reputation_policy: string; policy_next: string | null }>(
      await call(`/admin/bindings/${binding.id}`, {
        method: "PATCH",
        admin: true,
        body: JSON.stringify({
          reputation_policy: "standard",
          policy_next: null,
          policy_next_at: null,
        }),
      }),
    );
    expect(applied).toMatchObject({ reputation_policy: "standard", policy_next: null });
  });

  it("refuses live mail from an unbound tenant when the deployment sends", async () => {
    const s = await seed();
    const response = await call("/v1/messages", {
      method: "POST",
      token: s.token,
      headers: { "idempotency-key": "unbound" },
      body: JSON.stringify(sendBody(s.domain)),
      env: { DELIVERY_MODE: "ses" },
    });
    expect(response.status).toBe(403);
    expect((await json<{ error: { code: string } }>(response)).error.code).toBe(
      "tenant_not_connected",
    );
  });
});

describe("domain removal", () => {
  async function operation(
    s: { tenantId: string; projectId: string; domain: string },
    state: string,
  ) {
    const id = `op_${crypto.randomUUID().replace(/-/g, "").slice(0, 26)}`;
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO provisioning_operations (id, idempotency_key, request_sha256, tenant_id,
         project_id, domain, mail_from, state, step, retry_at, created_at, updated_at)
       VALUES (?, ?, 'x', ?, ?, ?, 'bounce', ?, 'verification', ?, ?, ?)`,
    )
      .bind(id, id, s.tenantId, s.projectId, s.domain, state, now, now, now)
      .run();
    return id;
  }
  const removal = (domain: string) => call(`/admin/domains/${domain}/removal`, { admin: true });
  const remove = (domain: string) =>
    call(`/admin/domains/${domain}`, { method: "DELETE", admin: true });
  async function refusalCodes(domain: string): Promise<string[]> {
    const view = await json<{ refusals: Array<{ code: string }> }>(await removal(domain));
    return view.refusals.map((r) => r.code);
  }

  it("removes a domain that never carried mail, with the operations that reserve its name", async () => {
    const s = await seed({ verified: false });
    const finished = await operation(s, "blocked");
    const view = await json<{ tenant_id: string; operations: unknown[]; refusals: unknown[] }>(
      await removal(s.domain),
    );
    expect(view).toMatchObject({
      tenant_id: s.tenantId,
      operations: [{ id: finished, state: "blocked" }],
      refusals: [],
    });

    const removed = await remove(s.domain);
    expect(removed.status).toBe(200);
    expect(
      await env.DB.prepare("SELECT 1 FROM domains WHERE name = ?").bind(s.domain).first(),
    ).toBeNull();
    expect(
      await env.DB.prepare("SELECT 1 FROM provisioning_operations WHERE id = ?")
        .bind(finished)
        .first(),
    ).toBeNull();
    const audited = await env.DB.prepare(
      "SELECT detail_json FROM audit_log WHERE action = 'domain.remove' ORDER BY id DESC",
    ).first<{ detail_json: string }>();
    expect(JSON.parse(audited?.detail_json ?? "{}")).toMatchObject({
      name: s.domain,
      project_id: s.projectId,
      tenant_id: s.tenantId,
      operations_removed: [finished],
    });
    // The name is free again: another tenant may register it.
    const other = await seed();
    const again = await call("/admin/domains", {
      method: "POST",
      admin: true,
      body: JSON.stringify({
        project_id: other.projectId,
        name: s.domain,
        mail_from_domain: `bounce.${s.domain}`,
      }),
    });
    expect(again.status).toBe(201);
    expect((await remove("unknown-domain.example")).status).toBe(404);
  });

  it("refuses a domain with mail from it, whatever its state", async () => {
    const s = await seed({ mode: "test", verified: false });
    const sent = await call("/v1/messages", {
      method: "POST",
      token: s.token,
      headers: { "idempotency-key": "remove-1" },
      body: JSON.stringify(sendBody(s.domain)),
    });
    expect(sent.status).toBe(202);
    expect(await refusalCodes(s.domain)).toEqual(["domain_has_messages"]);
    const refused = await remove(s.domain);
    expect(refused.status).toBe(409);
    expect((await json<{ error: { code: string } }>(refused)).error.code).toBe("domain_in_use");
    expect(
      await env.DB.prepare("SELECT 1 FROM domains WHERE name = ?").bind(s.domain).first(),
    ).not.toBeNull();
  });

  it("refuses a domain an unrevoked token is limited to, and allows it once revoked", async () => {
    const s = await seed({ verified: false });
    const limited = await json<{ id: string }>(
      await call("/admin/tokens", {
        method: "POST",
        admin: true,
        body: JSON.stringify({ project_id: s.projectId, allowed_domains: [s.domain] }),
      }),
    );
    expect(await refusalCodes(s.domain)).toEqual(["domain_has_tokens"]);
    expect((await remove(s.domain)).status).toBe(409);
    await call(`/admin/tokens/${limited.id}`, { method: "DELETE", admin: true });
    // The seed's own token may send from every domain of the project; it doesn't stop removal.
    expect((await remove(s.domain)).status).toBe(200);
  });

  it("refuses while an operation is in flight for it or a provisioning step holds the lease", async () => {
    const s = await seed({ verified: false });
    const op = await operation(s, "waiting_dns");
    expect(await refusalCodes(s.domain)).toEqual(["domain_operation_in_flight"]);
    expect((await remove(s.domain)).status).toBe(409);
    await env.DB.prepare("UPDATE provisioning_operations SET state = 'ready' WHERE id = ?")
      .bind(op)
      .run();

    await env.DB.prepare(
      "UPDATE provisioning_lock SET owner = 'step', lease_until = ? WHERE id = 1",
    )
      .bind(Date.now() + 600_000)
      .run();
    try {
      expect(await refusalCodes(s.domain)).toEqual(["provisioner_busy"]);
      expect((await remove(s.domain)).status).toBe(409);
    } finally {
      await env.DB.prepare(
        "UPDATE provisioning_lock SET owner = NULL, lease_until = 0 WHERE id = 1",
      ).run();
    }
    expect((await remove(s.domain)).status).toBe(200);
  });
});
