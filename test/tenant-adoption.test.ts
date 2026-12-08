/**
 * Binding a tenant to an SES tenant it adopted by name: what the Worker accepts, and how it keeps
 * one SES tenant to one core7send tenant. Every SES tenant name here is synthetic.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { acceptMessage } from "../src/core/accept.ts";
import { dispatchMessage } from "../src/core/dispatch.ts";
import { ApiError } from "../src/core/errors.ts";
import { ingestSesEvent } from "../src/core/events.ts";
import type { BindingRow } from "../src/core/rows.ts";
import {
  type BindingInput,
  bindTenant,
  checkBinding,
  getBinding,
  retireBinding,
} from "../src/core/tenants.ts";
import {
  bindInput,
  CONNECTION,
  call,
  fakeTransport,
  json,
  seed,
  sendBody,
  tenantStatusEvent,
} from "./helpers.ts";

async function rejects(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error("expected an ApiError");
}

/** A fresh synthetic SES tenant name, so tests don't share state in the one database. */
function sesName(prefix = "acme-mail"): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

/** An existing SES tenant as `c7send tenant bind --adopt` reports it. */
function adoptInput(tenantId: string, name: string, overrides: Partial<BindingInput> = {}) {
  const sesTenantId = crypto.randomUUID().replace(/-/g, "").slice(0, 20);
  return bindInput(tenantId, {
    sesTenantName: name,
    sesTenantId,
    sesTenantArn: `arn:aws:ses:us-east-1:123456789012:tenant/${name}/${sesTenantId}`,
    reputationPolicy: "standard",
    policyNext: null,
    policyNextAt: null,
    suppressionScope: "TENANT",
    sesStatus: "ENABLED",
    ownership: "adopted",
    ...overrides,
  });
}

function adopt(tenantId: string, input: BindingInput): Promise<BindingRow> {
  return bindTenant(env.DB, CONNECTION, tenantId, input, Date.now());
}

describe("adopting an SES tenant by name", () => {
  it("records it as SES reported it, and only as adopted", async () => {
    const s = await seed();
    const name = sesName();
    const managed = await rejects(
      adopt(s.tenantId, adoptInput(s.tenantId, name, { ownership: "managed" })),
    );
    expect([managed.code, managed.message]).toEqual([
      "invalid_request",
      "ses_tenant_name: must be the core7send tenant id, unless the binding adopts",
    ]);

    const input = adoptInput(s.tenantId, name, {
      reputationPolicy: "strict",
      suppressionScope: "ACCOUNT",
      sesStatus: "DISABLED",
    });
    const binding = await adopt(s.tenantId, input);
    expect(binding).toMatchObject({
      ses_tenant_name: name,
      ses_tenant_id: input.sesTenantId,
      ses_tenant_arn: input.sesTenantArn,
      reputation_policy: "strict",
      policy_next: null,
      policy_next_at: null,
      suppression_scope: "ACCOUNT",
      ses_status: "DISABLED",
      status_origin: "adopt",
      ownership: "adopted",
    });
  });

  it("refuses a named adoption that isn't exactly the SES tenant SES described", async () => {
    const s = await seed();
    const other = await seed();
    const name = sesName();
    const good = adoptInput(s.tenantId, name);
    const cases: Array<[Partial<BindingInput>, RegExp]> = [
      [{ policyNext: "standard", policyNextAt: Date.now() }, /keeps its policy/],
      [{ policyNextAt: Date.now() }, /keeps its policy/],
      [{ sesStatus: null }, /status is the one SES reported/],
      [
        { sesTenantArn: `arn:aws:ses:us-east-1:123456789012:tenant/${good.sesTenantId}` },
        /tenant\/<name>\/<id>/,
      ],
      [
        { sesTenantArn: `arn:aws:ses:us-east-1:123456789012:tenant/${name}/other-id` },
        /names a different SES tenant/,
      ],
      [
        {
          sesTenantArn: `arn:aws:ses:us-east-1:123456789012:tenant/other-name/${good.sesTenantId}`,
        },
        /names a different SES tenant/,
      ],
      [{ sesTenantName: "acme*" }, /not an SES tenant name/],
      [{ sesTenantName: "acme mail" }, /not an SES tenant name/],
      [{ sesTenantName: "a".repeat(65) }, /not an SES tenant name/],
      [{ sesTenantName: other.tenantId }, /ten_ names are core7send's own/],
      [{ awsAccountId: "999999999999" }, /this Worker sends from 123456789012 in us-east-1/],
      [{ region: "eu-west-1" }, /this Worker sends from/],
      [
        { sesTenantArn: good.sesTenantArn.replace("123456789012", "999999999999") },
        /not an SES tenant ARN in this account and region/,
      ],
    ];
    for (const [overrides, message] of cases) {
      const error = await rejects(adopt(s.tenantId, { ...good, ...overrides }));
      expect([error.status, error.code], JSON.stringify(overrides)).toEqual([
        400,
        "invalid_request",
      ]);
      expect(error.message, JSON.stringify(overrides)).toMatch(message);
    }
    const unconfigured = await rejects(
      bindTenant(
        env.DB,
        { accountId: undefined, region: "us-east-1" },
        s.tenantId,
        good,
        Date.now(),
      ),
    );
    expect(unconfigured.code).toBe("aws_account_not_configured");
    expect(await getBindingsFor(s.tenantId)).toHaveLength(0);
  });

  it("still lets a tenant adopt its own ten_ name, as after an interrupted bind", async () => {
    const s = await seed();
    const binding = await adopt(
      s.tenantId,
      bindInput(s.tenantId, { ownership: "adopted", policyNext: "standard" }),
    );
    expect(binding).toMatchObject({ ses_tenant_name: s.tenantId, ownership: "adopted" });
  });
});

async function getBindingsFor(tenantId: string) {
  const { results } = await env.DB.prepare("SELECT * FROM tenant_bindings WHERE tenant_id = ?")
    .bind(tenantId)
    .all<BindingRow>();
  return results;
}

describe("one SES tenant sends for one core7send tenant", () => {
  it("returns the same binding to a repeat, and refuses another SES tenant for a bound tenant", async () => {
    const s = await seed();
    const input = adoptInput(s.tenantId, sesName());
    const first = await adopt(s.tenantId, input);
    // A repeat with a later observation is still the same SES tenant.
    const again = await adopt(s.tenantId, { ...input, sesStatus: "DISABLED" });
    expect(again.id).toBe(first.id);
    const other = await rejects(adopt(s.tenantId, adoptInput(s.tenantId, sesName())));
    expect([other.status, other.code]).toEqual([409, "binding_exists"]);
    // A different id or ARN under the bound name is not the same SES tenant.
    const alias = await rejects(adopt(s.tenantId, adoptInput(s.tenantId, input.sesTenantName)));
    expect(alias.code).toBe("binding_exists");
    expect(await getBindingsFor(s.tenantId)).toHaveLength(1);
  });

  it("refuses the SES tenant to another tenant, by ARN, by id, or by name", async () => {
    const a = await seed();
    const b = await seed();
    const name = sesName();
    const input = adoptInput(a.tenantId, name);
    await adopt(a.tenantId, input);
    const aliases: Array<[string, BindingInput]> = [
      ["the same SES tenant", input],
      // Same name and id; the ARN differs only past the id.
      [
        "its id under another name",
        adoptInput(b.tenantId, sesName("renamed"), {
          sesTenantId: input.sesTenantId,
          sesTenantArn: `arn:aws:ses:us-east-1:123456789012:tenant/renamed/${input.sesTenantId}`,
          sesTenantName: "renamed",
        }),
      ],
      ["its name with another id", adoptInput(b.tenantId, name)],
    ];
    for (const [what, alias] of aliases) {
      const error = await rejects(adopt(b.tenantId, alias));
      expect([error.status, error.code], what).toEqual([409, "ses_tenant_bound"]);
      expect(error.message, what).toMatch(
        new RegExp(`already bound to Tenant \\d+ \\(tenant ${a.tenantId}\\)`),
      );
    }
    expect(await getBindingsFor(b.tenantId)).toHaveLength(0);
  });

  it("is decided by the database when attempts race", async () => {
    const name = sesName("race");
    const tenants = await Promise.all([1, 2, 3, 4, 5].map(() => seed()));
    const shared = adoptInput(tenants[0]?.tenantId as string, name);
    const outcomes = await Promise.allSettled(tenants.map((t) => adopt(t.tenantId, shared)));
    const won = outcomes.filter((o) => o.status === "fulfilled");
    const lost = outcomes.flatMap((o) => (o.status === "rejected" ? [o.reason] : []));
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(4);
    for (const reason of lost) {
      expect(reason).toBeInstanceOf(ApiError);
      expect((reason as ApiError).status).toBe(409);
    }
    const { results } = await env.DB.prepare(
      "SELECT tenant_id FROM tenant_bindings WHERE ses_tenant_name = ?",
    )
      .bind(name)
      .all();
    expect(results).toHaveLength(1);

    // Aliases racing: the same name under different ids, and the same id under different names.
    // Only the indexes of migration 0005 can decide these; their ARNs all differ.
    const sameName = sesName("alias-name");
    const sameId = crypto.randomUUID().replace(/-/g, "").slice(0, 20);
    for (const variant of [
      (t: string) => adoptInput(t, sameName),
      (t: string, i: number) =>
        adoptInput(t, `alias-id-${i}-${sameId.slice(0, 6)}`, {
          sesTenantId: sameId,
          sesTenantArn: `arn:aws:ses:us-east-1:123456789012:tenant/alias-id-${i}-${sameId.slice(0, 6)}/${sameId}`,
        }),
    ]) {
      const racers = await Promise.all([1, 2, 3, 4].map(() => seed()));
      const settled = await Promise.allSettled(
        racers.map((t, i) => adopt(t.tenantId, variant(t.tenantId, i))),
      );
      expect(settled.filter((o) => o.status === "fulfilled")).toHaveLength(1);
      for (const o of settled) {
        if (o.status === "rejected") expect((o.reason as ApiError).status).toBe(409);
      }
    }

    // The same adoption repeated at once gives one binding.
    const s = await seed();
    const input = adoptInput(s.tenantId, sesName("repeat"));
    const repeats = await Promise.all([1, 2, 3, 4].map(() => adopt(s.tenantId, input)));
    expect(new Set(repeats.map((r) => r.id)).size).toBe(1);
    expect(await getBindingsFor(s.tenantId)).toHaveLength(1);
  });

  it("refuses a duplicate in the database itself, while a recreated SES tenant can follow a retired one", async () => {
    const a = await seed();
    const b = await seed();
    const name = sesName("constraint");
    const input = adoptInput(a.tenantId, name);
    const first = await adopt(a.tenantId, input);
    const insert = (tenantId: string, id: string, sesTenantId: string, arn: string) =>
      env.DB.prepare(
        `INSERT INTO tenant_bindings (id, tenant_id, aws_account_id, region, credential_ref,
           ses_tenant_name, ses_tenant_id, ses_tenant_arn, configuration_set, reputation_policy,
           ownership, created_at)
         VALUES (?, ?, '123456789012', 'us-east-1', 'worker-secret:AWS_ACCESS_KEY_ID', ?, ?, ?,
           'core7send', 'standard', 'adopted', 0)`,
      )
        .bind(id, tenantId, name, sesTenantId, arn)
        .run();
    // The name, while in use, under another id and ARN.
    await expect(
      insert(b.tenantId, "bnd_dup_name", "other-id", `${input.sesTenantArn}-x`),
    ).rejects.toThrow(/UNIQUE constraint failed/);
    await retireBinding(env.DB, first.id, Date.now());
    // The id, even once retired.
    await expect(
      insert(b.tenantId, "bnd_dup_id", input.sesTenantId, `${input.sesTenantArn}-y`),
    ).rejects.toThrow(/UNIQUE constraint failed/);
    // A new SES tenant under the same name, after the old binding is retired.
    const recreated = adoptInput(b.tenantId, name);
    expect((await adopt(b.tenantId, recreated)).ses_tenant_id).toBe(recreated.sesTenantId);
  });
});

describe("a retired adopted SES tenant", () => {
  it("isn't bound again, and the refusal doesn't say to delete it", async () => {
    const a = await seed();
    const b = await seed();
    const name = sesName();
    const input = adoptInput(a.tenantId, name);
    const binding = await adopt(a.tenantId, input);
    await retireBinding(env.DB, binding.id, Date.now());
    for (const [tenantId, attempt] of [
      [a.tenantId, input],
      [b.tenantId, { ...input }],
    ] as const) {
      const error = await rejects(adopt(tenantId, attempt));
      expect([error.status, error.code]).toEqual([409, "binding_retired"]);
      expect(error.message).toMatch(new RegExp(`Keep ${name} in AWS`));
      expect(error.message).toMatch(/c7send tenant bind without --adopt/);
      expect(error.message).not.toMatch(/delete the SES tenant/);
    }
  });

  it("leaves the managed refusal as it was", async () => {
    const s = await seed();
    const input = bindInput(s.tenantId);
    const binding = await adopt(s.tenantId, input);
    await retireBinding(env.DB, binding.id, Date.now());
    const error = await rejects(adopt(s.tenantId, input));
    expect(error.code).toBe("binding_retired");
    expect(error.message).toMatch(/delete the SES tenant in AWS/);
  });
});

describe("POST /admin/bindings/check", () => {
  function body(tenantId: string | null, input: BindingInput) {
    return JSON.stringify({
      tenant_id: tenantId,
      aws_account_id: input.awsAccountId,
      region: input.region,
      credential_ref: input.credentialRef,
      ses_tenant_name: input.sesTenantName,
      ses_tenant_id: input.sesTenantId,
      ses_tenant_arn: input.sesTenantArn,
      configuration_set: input.configurationSet,
      reputation_policy: input.reputationPolicy,
      policy_next: null,
      policy_next_at: null,
      suppression_scope: input.suppressionScope,
      ses_status: input.sesStatus,
      ownership: input.ownership,
    });
  }
  const check = (tenantId: string | null, input: BindingInput, env_ = {}) =>
    call("/admin/bindings/check", {
      method: "POST",
      admin: true,
      body: body(tenantId, input),
      env: env_,
    });

  it("answers every check of a binding without recording one", async () => {
    const a = await seed();
    const b = await seed();
    const input = adoptInput(a.tenantId, sesName());
    const fresh = await check(null, input);
    expect([fresh.status, await json(fresh)]).toEqual([200, { binding: null }]);
    expect((await json(await check(a.tenantId, input))).binding).toBeNull();
    expect(await getBindingsFor(a.tenantId)).toHaveLength(0);

    const bound = await adopt(a.tenantId, input);
    const same = await json<{ binding: { id: string } }>(await check(a.tenantId, input));
    expect(same.binding.id).toBe(bound.id);
    for (const tenantId of [null, b.tenantId]) {
      const taken = await check(tenantId, input);
      expect(taken.status).toBe(409);
      expect((await json<{ error: { code: string } }>(taken)).error.code).toBe("ses_tenant_bound");
    }
    // A ten_ name can't be checked for a tenant that doesn't exist yet.
    const reserved = await check(null, adoptInput(a.tenantId, `ten_${"x".repeat(26)}`));
    expect(reserved.status).toBe(400);
    // The Worker's own account and region decide, again.
    const unconfigured = await check(null, adoptInput(a.tenantId, sesName()), {
      AWS_ACCOUNT_ID: "",
    });
    expect(unconfigured.status).toBe(503);
    const unknown = await check("ten_00000000000000000000000000", input);
    expect(unknown.status).toBe(404);
  });

  it("needs the admin token", async () => {
    const response = await call("/admin/bindings/check", { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
  });
});

describe("an adopted binding at work", () => {
  it("sends as its own SES tenant name, fixed at acceptance", async () => {
    const s = await seed();
    const name = sesName();
    const binding = await adopt(s.tenantId, adoptInput(s.tenantId, name));
    await env.DB.prepare("UPDATE domains SET association_binding_id = ? WHERE tenant_id = ?")
      .bind(binding.id, s.tenantId)
      .run();
    const { row } = await acceptMessage(
      env.DB,
      s.principal,
      "adopted",
      sendBody(s.domain),
      Date.now(),
      {
        requireBinding: true,
      },
    );
    expect(row.binding_id).toBe(binding.id);
    const live = fakeTransport({ kind: "accepted", providerMessageId: "p-adopted" });
    await dispatchMessage({ db: env.DB, live, now: Date.now }, row.id);
    expect(live.sent[0]?.sesTenant).toMatchObject({ bindingId: binding.id, tenantName: name });
  });

  it("takes SES's status events for it", async () => {
    const s = await seed();
    const binding = await adopt(s.tenantId, adoptInput(s.tenantId, sesName()));
    const at = Date.now() + 1000;
    const event = tenantStatusEvent(binding, "DISABLED", { at });
    expect(
      await ingestSesEvent(env.DB, event, at, { accountId: "123456789012", region: "us-east-1" }),
    ).toBe("applied");
    expect((await getBinding(env.DB, binding.id))?.ses_status).toBe("DISABLED");
  });

  it("checks like the binding call, with checkBinding", async () => {
    const s = await seed();
    const input = adoptInput(s.tenantId, sesName());
    expect(await checkBinding(env.DB, CONNECTION, s.tenantId, input)).toBeNull();
    const bound = await adopt(s.tenantId, input);
    expect((await checkBinding(env.DB, CONNECTION, s.tenantId, input))?.id).toBe(bound.id);
  });
});

describe("GET /admin/bindings", () => {
  interface Listed {
    id: string;
    tenant_id: string;
    aws_account_id: string;
    region: string;
    ses_tenant_name: string;
    ses_tenant_id: string;
    ownership: string;
    retired_at: string | null;
  }

  it("lists every binding with its SES tenant's id, retired ones included", async () => {
    const a = await seed();
    const adopted = adoptInput(a.tenantId, sesName("history"));
    const first = await adopt(a.tenantId, adopted);
    await retireBinding(env.DB, first.id, Date.now());
    const second = await adopt(a.tenantId, bindInput(a.tenantId));

    const response = await call("/admin/bindings", { admin: true });
    expect(response.status).toBe(200);
    const { bindings } = await json<{ bindings: Listed[] }>(response);
    expect(bindings.filter((b) => b.tenant_id === a.tenantId)).toEqual([
      expect.objectContaining({
        id: first.id,
        aws_account_id: "123456789012",
        region: "us-east-1",
        ses_tenant_name: adopted.sesTenantName,
        ses_tenant_id: adopted.sesTenantId,
        ownership: "adopted",
        retired_at: expect.any(String),
      }),
      expect.objectContaining({ id: second.id, ses_tenant_name: a.tenantId, retired_at: null }),
    ]);

    // The tenant views still show only the binding in use.
    const one = await json<{ binding: { id: string } }>(
      await call(`/admin/tenants/${a.tenantId}`, { admin: true }),
    );
    expect(one.binding.id).toBe(second.id);
    const all = await json<{ tenants: Array<{ id: string; binding: { id: string } | null }> }>(
      await call("/admin/tenants", { admin: true }),
    );
    expect(all.tenants.find((t) => t.id === a.tenantId)?.binding?.id).toBe(second.id);
  });

  it("needs the admin token", async () => {
    expect((await call("/admin/bindings")).status).toBe(401);
  });
});
