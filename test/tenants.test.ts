import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { acceptMessage } from "../src/core/accept.ts";
import {
  claimMessage,
  dispatchMessage,
  dueMessageIds,
  recordOutcome,
} from "../src/core/dispatch.ts";
import { registerDomain } from "../src/core/domains.ts";
import { ApiError } from "../src/core/errors.ts";
import { alertUnboundMail, expireOverdue } from "../src/core/maintenance.ts";
import type { BindingRow } from "../src/core/rows.ts";
import {
  bindTenant,
  getBinding,
  recordSesStatus,
  retireBinding,
  setTenantPaused,
  WORKER_CREDENTIAL_REF,
} from "../src/core/tenants.ts";
import { type PreparedMessage, prepare, sesTransport } from "../src/core/transport.ts";
import { SesClient } from "../src/providers/ses.ts";
import {
  bind,
  bindInput,
  CONNECTION,
  fakeTransport,
  getMessage,
  seed,
  sendBody,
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

async function boundAndQueued(count = 1) {
  const s = await seed();
  const binding = await bind(s.tenantId);
  const now = Date.now();
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const { row } = await acceptMessage(
      env.DB,
      s.principal,
      crypto.randomUUID(),
      sendBody(s.domain),
      now,
      { requireBinding: true },
    );
    ids.push(row.id);
  }
  return { s, binding, ids, now };
}

async function openAlerts(tenantId: string) {
  const { results } = await env.DB.prepare(
    "SELECT kind, detail_json FROM operator_alerts WHERE tenant_id = ? AND resolved_at IS NULL",
  )
    .bind(tenantId)
    .all<{ kind: string; detail_json: string | null }>();
  return results;
}

describe("tenant bindings", () => {
  it("fixes the binding at acceptance and never reroutes queued mail", async () => {
    const { s, binding, ids, now } = await boundAndQueued();
    const [id] = ids as [string];
    expect((await getMessage(id))?.binding_id).toBe(binding.id);

    await retireBinding(env.DB, binding.id, now);
    const next = await bind(s.tenantId);
    expect(next.id).not.toBe(binding.id);

    // The queued message keeps the retired binding, so it waits instead of moving.
    expect((await getMessage(id))?.binding_id).toBe(binding.id);
    expect(await claimMessage(env.DB, id, now)).toBeNull();

    const { row: later } = await acceptMessage(
      env.DB,
      s.principal,
      "after-rebind",
      sendBody(s.domain),
      now,
    );
    expect(later.binding_id).toBe(next.id);
  });

  it("sends as the message's SES tenant and configuration set", async () => {
    const { s, binding, ids } = await boundAndQueued();
    const live = fakeTransport({ kind: "accepted", providerMessageId: "p-1" });
    await dispatchMessage({ db: env.DB, live, now: Date.now }, ids[0] as string);
    expect(live.sent[0]?.tenantId).toBe(s.tenantId);
    expect(live.sent[0]?.sesTenant).toEqual({
      bindingId: binding.id,
      tenantName: s.tenantId,
      configurationSet: "core7send",
      accountId: "123456789012",
      region: "us-east-1",
      credentialRef: "worker-secret:AWS_ACCESS_KEY_ID",
    });
  });

  it("keeps test mail off the binding", async () => {
    const s = await seed({ mode: "test" });
    await bind(s.tenantId);
    const { row } = await acceptMessage(env.DB, s.principal, "t", sendBody(s.domain), Date.now());
    expect(row.binding_id).toBeNull();
  });

  it("holds a paused tenant's mail in the queue without spending attempts", async () => {
    const { s, ids, now } = await boundAndQueued(2);
    await setTenantPaused(env.DB, s.tenantId, true, now);
    const live = fakeTransport();
    for (const id of ids) {
      expect((await dispatchMessage({ db: env.DB, live, now: () => now + 1 }, id)).claimed).toBe(
        false,
      );
      const row = await getMessage(id);
      expect(row?.state).toBe("queued");
      expect(row?.attempts).toBe(0);
    }
    expect(live.sent).toHaveLength(0);

    await setTenantPaused(env.DB, s.tenantId, false, now);
    expect(await claimMessage(env.DB, ids[0] as string, now + 2)).not.toBeNull();
  });

  it("holds mail while SES has the tenant disabled, and releases it when SES re-enables it", async () => {
    const { binding, ids, now } = await boundAndQueued();
    const id = ids[0] as string;
    await env.DB.batch(
      recordSesStatus(
        env.DB,
        binding,
        { status: "DISABLED", origin: "event:AWS_MANAGED", cause: "High bounce rate", at: now },
        now,
      ),
    );
    expect(await claimMessage(env.DB, id, now + 1)).toBeNull();
    expect((await getMessage(id))?.attempts).toBe(0);

    const disabled = (await getBinding(env.DB, binding.id)) as BindingRow;
    await env.DB.batch(
      recordSesStatus(
        env.DB,
        disabled,
        { status: "REINSTATED", origin: "poll", cause: null, at: now + 5 },
        now + 5,
        { force: true },
      ),
    );
    expect(await claimMessage(env.DB, id, now + 6)).not.toBeNull();
  });

  it("ignores a status older than the one recorded", async () => {
    const { binding, now } = await boundAndQueued();
    await env.DB.batch(
      recordSesStatus(
        env.DB,
        binding,
        { status: "DISABLED", origin: "event:CUSTOMER_MANAGED", cause: null, at: now + 100 },
        now,
      ),
    );
    const disabled = (await getBinding(env.DB, binding.id)) as BindingRow;
    await env.DB.batch(
      recordSesStatus(
        env.DB,
        disabled,
        { status: "ENABLED", origin: "event:CUSTOMER_MANAGED", cause: null, at: now + 50 },
        now,
      ),
    );
    expect((await getBinding(env.DB, binding.id))?.ses_status).toBe("DISABLED");
  });

  it("puts a message back with its attempt when SES refuses it for the tenant's setup", async () => {
    const { s, binding, ids, now } = await boundAndQueued(2);
    const [first, second] = ids as [string, string];
    const live = fakeTransport({
      kind: "not_accepted",
      code: "tenant_not_associated",
      retryable: true,
      hold: "not_associated",
    });
    const result = await dispatchMessage({ db: env.DB, live, now: () => now }, first);
    expect(result).toEqual({ claimed: true, outcome: "not_accepted", state: "queued" });
    const row = await getMessage(first);
    expect(row?.state).toBe("queued");
    expect(row?.attempts).toBe(0);
    expect(row?.last_error).toBe("tenant_not_associated");

    const held = await getBinding(env.DB, binding.id);
    expect(held?.hold_reason).toBe("not_associated");
    expect((await openAlerts(s.tenantId)).map((a) => a.kind)).toContain("tenant_hold");

    // The rest of the tenant's mail waits, and so does new mail.
    expect(await claimMessage(env.DB, second, now + 1)).toBeNull();
    const refused = await rejects(
      acceptMessage(env.DB, s.principal, "while-held", sendBody(s.domain), now),
    );
    expect(refused.status).toBe(403);
    expect(refused.code).toBe("tenant_held");

    // SES re-enabling the tenant does not clear core7send's configuration hold; the operator does.
    await env.DB.batch(
      recordSesStatus(
        env.DB,
        held as BindingRow,
        { status: "ENABLED", origin: "poll", cause: null, at: now + 2 },
        now + 2,
        { force: true },
      ),
    );
    expect(await claimMessage(env.DB, second, now + 3)).toBeNull();
    await setTenantPaused(env.DB, s.tenantId, false, now + 4);
    expect((await getBinding(env.DB, binding.id))?.hold_reason).toBeNull();
    expect(await openAlerts(s.tenantId)).toEqual([]);
    expect(await claimMessage(env.DB, second, now + 5)).not.toBeNull();
  });

  it("records SES's pause from a refusal until SES says the tenant can send", async () => {
    const { s, binding, ids, now } = await boundAndQueued();
    const id = ids[0] as string;
    const live = fakeTransport({
      kind: "not_accepted",
      code: "sending_paused",
      retryable: true,
      retryAfterMs: 900_000,
      hold: "sending_paused",
    });
    await dispatchMessage({ db: env.DB, live, now: () => now }, id);
    const paused = (await getBinding(env.DB, binding.id)) as BindingRow;
    expect(paused.ses_status).toBe("DISABLED");
    expect(paused.status_origin).toBe("dispatch");
    expect((await getMessage(id))?.attempts).toBe(0);
    expect((await openAlerts(s.tenantId)).map((a) => a.kind)).toContain("tenant_disabled");

    await env.DB.batch(
      recordSesStatus(
        env.DB,
        paused,
        { status: "ENABLED", origin: "poll", cause: null, at: now + 10 },
        now + 10,
        { force: true },
      ),
    );
    expect(await claimMessage(env.DB, id, now + 11)).not.toBeNull();
    expect(await openAlerts(s.tenantId)).toEqual([]);
  });

  it("records SES's pause from a refusal even when a later-dated status is on record", async () => {
    const { s, binding, ids, now } = await boundAndQueued(2);
    const [first, second] = ids as [string, string];
    // An ENABLED event dated up to five minutes ahead is clamped there and recorded as such:
    // clock skew, or a forged event.
    await env.DB.batch(
      recordSesStatus(
        env.DB,
        binding,
        { status: "ENABLED", origin: "event:CUSTOMER_MANAGED", cause: null, at: now + 300_000 },
        now,
      ),
    );
    const live = fakeTransport({
      kind: "not_accepted",
      code: "sending_paused",
      retryable: true,
      retryAfterMs: 900_000,
      hold: "sending_paused",
    });
    await dispatchMessage({ db: env.DB, live, now: () => now }, first);
    const paused = (await getBinding(env.DB, binding.id)) as BindingRow;
    expect(paused.ses_status).toBe("DISABLED");
    expect(paused.status_origin).toBe("dispatch");
    // The hold takes effect: the rest of the tenant's mail waits instead of being refused too.
    expect(await claimMessage(env.DB, second, now + 1)).toBeNull();
    expect(live.sent).toHaveLength(1);
    expect((await openAlerts(s.tenantId)).map((a) => a.kind)).toEqual(["tenant_disabled"]);

    // A genuine re-enable after the refusal releases it and resolves the alert.
    await env.DB.batch(
      recordSesStatus(
        env.DB,
        paused,
        { status: "ENABLED", origin: "event:CUSTOMER_MANAGED", cause: null, at: now + 60_000 },
        now + 60_000,
      ),
    );
    expect(await claimMessage(env.DB, second, now + 60_001)).not.toBeNull();
    expect(await openAlerts(s.tenantId)).toEqual([]);
  });

  it("alerts, and resolves alerts, only when the recorded status actually changes", async () => {
    const { s, binding, now } = await boundAndQueued();
    await env.DB.batch(
      recordSesStatus(
        env.DB,
        binding,
        { status: "ENABLED", origin: "poll", cause: null, at: now + 1_000 },
        now,
        { force: true },
      ),
    );
    // An older DISABLED changes nothing, so it raises nothing.
    await env.DB.batch(
      recordSesStatus(
        env.DB,
        binding,
        { status: "DISABLED", origin: "event:AWS_MANAGED", cause: "late", at: now + 500 },
        now,
      ),
    );
    expect((await getBinding(env.DB, binding.id))?.ses_status).toBe("ENABLED");
    expect(await openAlerts(s.tenantId)).toEqual([]);

    // A newer DISABLED does; then an older ENABLED neither changes it nor resolves the alert.
    await env.DB.batch(
      recordSesStatus(
        env.DB,
        binding,
        { status: "DISABLED", origin: "event:AWS_MANAGED", cause: null, at: now + 2_000 },
        now,
      ),
    );
    expect((await openAlerts(s.tenantId)).map((a) => a.kind)).toEqual(["tenant_disabled"]);
    const disabled = (await getBinding(env.DB, binding.id)) as BindingRow;
    await env.DB.batch(
      recordSesStatus(
        env.DB,
        disabled,
        { status: "ENABLED", origin: "event:CUSTOMER_MANAGED", cause: null, at: now + 1_500 },
        now,
      ),
    );
    expect((await getBinding(env.DB, binding.id))?.ses_status).toBe("DISABLED");
    expect((await openAlerts(s.tenantId)).map((a) => a.kind)).toEqual(["tenant_disabled"]);
  });

  it("keeps a held tenant's backlog from crowding out other tenants' mail", async () => {
    const { s: held, ids: backlog, now } = await boundAndQueued(30);
    await setTenantPaused(env.DB, held.tenantId, true, now);
    const { ids } = await boundAndQueued(1);
    // Make the held backlog the oldest due work.
    await env.DB.prepare(
      `UPDATE messages SET next_attempt_at = 0 WHERE id IN (${backlog.map(() => "?").join(",")})`,
    )
      .bind(...backlog)
      .run();
    const due = await dueMessageIds(env.DB, Date.now() + 1000, 25);
    expect(due).toContain(ids[0]);
    expect(due.filter((id) => backlog.includes(id))).toEqual([]);
  });

  it("lets held mail expire at its deadline rather than wait forever", async () => {
    const { s, ids, now } = await boundAndQueued();
    await setTenantPaused(env.DB, s.tenantId, true, now);
    await expireOverdue(env.DB, now + 25 * 3_600_000);
    expect((await getMessage(ids[0] as string))?.state).toBe("expired");
  });
});

describe("sending domains and the binding", () => {
  /** A second verified domain for the project; associated with the binding only if asked. */
  async function secondDomain(projectId: string, associated: boolean) {
    const name = `other-${crypto.randomUUID().slice(0, 8)}.example`;
    await registerDomain(
      env.DB,
      { projectId, name, mailFromDomain: `bounce.${name}`, associated },
      Date.now(),
    );
    await env.DB.prepare("UPDATE domains SET status = 'verified' WHERE name = ?").bind(name).run();
    return name;
  }

  it("refuses new mail from a domain not associated with the tenant's SES tenant, where mail goes to SES", async () => {
    const s = await seed();
    const binding = await bind(s.tenantId);
    // Registered through /admin/domains without `associated`: SES would refuse its mail.
    const other = await secondDomain(s.projectId, false);
    const refused = await rejects(
      acceptMessage(env.DB, s.principal, "unassociated", sendBody(other), Date.now(), {
        requireBinding: true,
      }),
    );
    expect([refused.status, refused.code]).toEqual([422, "domain_not_associated"]);
    // The tenant isn't held, so its associated domain still sends.
    expect((await getBinding(env.DB, binding.id))?.hold_reason).toBeNull();
    const { row } = await acceptMessage(
      env.DB,
      s.principal,
      "associated",
      sendBody(s.domain),
      Date.now(),
      { requireBinding: true },
    );
    expect(row.state).toBe("queued");
    // Where nothing reaches SES, association doesn't matter.
    const captured = await acceptMessage(
      env.DB,
      s.principal,
      "capture-mode",
      sendBody(other),
      Date.now(),
    );
    expect(captured.row.binding_id).toBe(binding.id);
  });

  it("holds queued mail from a domain that lost its association, without holding the tenant", async () => {
    const s = await seed();
    const binding = await bind(s.tenantId);
    const other = await secondDomain(s.projectId, true);
    const now = Date.now();
    const accept = (key: string, domain: string) =>
      acceptMessage(env.DB, s.principal, key, sendBody(domain), now, { requireBinding: true });
    const { row: fromOther } = await accept("from-other", other);
    const { row: fromMain } = await accept("from-main", s.domain);
    // As for a domain registered before association was checked, or still on a retired binding.
    await env.DB.prepare("UPDATE domains SET association_binding_id = NULL WHERE name = ?")
      .bind(other)
      .run();

    const live = {
      ...fakeTransport({ kind: "accepted", providerMessageId: "p-main" }),
      tenanted: true,
    };
    expect(
      (await dispatchMessage({ db: env.DB, live, now: () => now + 1 }, fromOther.id)).claimed,
    ).toBe(false);
    const held = await getMessage(fromOther.id);
    expect([held?.state, held?.attempts]).toEqual(["queued", 0]);
    expect(await dueMessageIds(env.DB, now + 1, 500, { tenanted: true })).not.toContain(
      fromOther.id,
    );
    expect((await getBinding(env.DB, binding.id))?.hold_reason).toBeNull();
    expect(
      await dispatchMessage({ db: env.DB, live, now: () => now + 1 }, fromMain.id),
    ).toMatchObject({ claimed: true, state: "sent" });
    expect(live.sent.map((m) => m.messageId)).toEqual([fromMain.id]);

    // `c7send domain add --yes` associates it again, and the held message goes.
    await registerDomain(
      env.DB,
      { projectId: s.projectId, name: other, mailFromDomain: `bounce.${other}`, associated: true },
      now,
    );
    expect(await claimMessage(env.DB, fromOther.id, now + 2, { tenanted: true })).not.toBeNull();
  });

  it("needs domain add again after a re-bind before a domain sends", async () => {
    const s = await seed();
    const first = await bind(s.tenantId);
    await retireBinding(env.DB, first.id, Date.now());
    const next = await bindTenant(
      env.DB,
      CONNECTION,
      s.tenantId,
      bindInput(s.tenantId),
      Date.now(),
    );
    const refused = await rejects(
      acceptMessage(env.DB, s.principal, "after-rebind", sendBody(s.domain), Date.now(), {
        requireBinding: true,
      }),
    );
    expect(refused.code).toBe("domain_not_associated");
    await registerDomain(
      env.DB,
      {
        projectId: s.projectId,
        name: s.domain,
        mailFromDomain: `bounce.${s.domain}`,
        associated: true,
      },
      Date.now(),
    );
    const { row } = await acceptMessage(
      env.DB,
      s.principal,
      "after-domain-add",
      sendBody(s.domain),
      Date.now(),
      { requireBinding: true },
    );
    expect(row.binding_id).toBe(next.id);
  });
});

describe("live mail accepted without a binding", () => {
  it("stays queued, and is reported, once the deployment sends through SES", async () => {
    const s = await seed();
    const now = Date.now();
    // Accepted while the deployment only captured, before the tenant had an SES tenant.
    const { row } = await acceptMessage(env.DB, s.principal, "before-ses", sendBody(s.domain), now);
    expect(row.binding_id).toBeNull();
    await bind(s.tenantId);

    const calls: string[] = [];
    const ses = new SesClient({
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "example-secret",
      region: CONNECTION.region,
      fetch: (async (input: RequestInfo | URL) => {
        calls.push(String(input instanceof Request ? input.url : input));
        return Response.json({ MessageId: "should-not-happen" });
      }) as typeof fetch,
    });
    const live = sesTransport(ses, { ...CONNECTION, credentialRef: WORKER_CREDENTIAL_REF });
    const result = await dispatchMessage({ db: env.DB, live, now: () => now + 1 }, row.id);
    expect(result.claimed).toBe(false);
    const held = await getMessage(row.id);
    expect([held?.state, held?.attempts]).toEqual(["queued", 0]);
    expect(await dueMessageIds(env.DB, now + 1, 500, { tenanted: true })).not.toContain(row.id);
    expect(calls).toEqual([]);

    // The operator hears about it: one alert per tenant a day, with a count and no content.
    await alertUnboundMail(env.DB, now + 2);
    await alertUnboundMail(env.DB, now + 3);
    const alerts = await openAlerts(s.tenantId);
    expect(alerts.map((a) => a.kind)).toEqual(["unbound_mail"]);
    expect(JSON.parse(alerts[0]?.detail_json ?? "{}")).toEqual({ queued: 1 });

    // If one reaches the SES transport anyway, it goes back with its attempt, not to failed.
    const claimed = await claimMessage(env.DB, row.id, now + 4);
    if (!claimed) throw new Error("expected a claim without the SES rules");
    const outcome = await live.send(prepare(claimed) as PreparedMessage);
    expect(await recordOutcome(env.DB, claimed, outcome, now + 5)).toBe("queued");
    const back = await getMessage(row.id);
    expect([back?.state, back?.attempts, back?.last_error]).toEqual([
      "queued",
      0,
      "tenant_binding_missing",
    ]);
    expect(calls).toEqual([]);

    // Once it has expired, nothing is waiting and the alert resolves.
    await expireOverdue(env.DB, now + 25 * 3_600_000);
    await alertUnboundMail(env.DB, now + 25 * 3_600_000);
    expect(await openAlerts(s.tenantId)).toEqual([]);
  });
});

describe("acceptance and tenants", () => {
  it("refuses new mail from a paused tenant, test tokens included", async () => {
    const live = await seed();
    await bind(live.tenantId);
    await setTenantPaused(env.DB, live.tenantId, true, Date.now());
    const error = await rejects(
      acceptMessage(env.DB, live.principal, "k", sendBody(live.domain), Date.now()),
    );
    expect([error.status, error.code]).toEqual([403, "tenant_paused"]);

    const test = await seed({ mode: "test" });
    await setTenantPaused(env.DB, test.tenantId, true, Date.now());
    const testError = await rejects(
      acceptMessage(env.DB, test.principal, "k", sendBody(test.domain), Date.now()),
    );
    expect([testError.status, testError.code]).toEqual([403, "tenant_paused"]);
  });

  it("refuses live mail without a binding where the deployment sends through SES", async () => {
    const s = await seed();
    const error = await rejects(
      acceptMessage(env.DB, s.principal, "k", sendBody(s.domain), Date.now(), {
        requireBinding: true,
      }),
    );
    expect([error.status, error.code]).toEqual([403, "tenant_not_connected"]);
    // A capture-only deployment accepts it, since nothing reaches SES.
    const captured = await acceptMessage(env.DB, s.principal, "k", sendBody(s.domain), Date.now());
    expect(captured.row.binding_id).toBeNull();
  });

  it("gives each tenant's mail its own binding, whatever the request says", async () => {
    const a = await seed();
    const b = await seed();
    const bindingA = await bind(a.tenantId);
    await bind(b.tenantId);
    const foreign = await rejects(
      acceptMessage(env.DB, a.principal, "x", sendBody(b.domain), Date.now()),
    );
    expect(foreign.code).toBe("domain_not_allowed");
    const forged = await rejects(
      acceptMessage(
        env.DB,
        a.principal,
        "y",
        sendBody(a.domain, {
          tags: { c7s_tenant: b.tenantId },
          headers: { "X-SES-TENANT": b.tenantId },
        }),
        Date.now(),
      ),
    );
    expect(forged.code).toBe("invalid_request");
    const { row } = await acceptMessage(env.DB, a.principal, "z", sendBody(a.domain), Date.now());
    expect(row.binding_id).toBe(bindingA.id);
  });
});

describe("binding a tenant", () => {
  it("accepts only an SES tenant this Worker can send through", async () => {
    const s = await seed();
    const other = await seed();
    const cases: Array<[Parameters<typeof bindInput>[1], string]> = [
      [{ awsAccountId: "999999999999" }, "invalid_request"],
      [{ region: "eu-west-1" }, "invalid_request"],
      [{ credentialRef: "worker-secret:OTHER" }, "invalid_request"],
      [{ sesTenantName: other.tenantId }, "invalid_request"],
      [
        {
          sesTenantArn: `arn:aws:ses:us-east-1:123456789012:tenant/${other.tenantId}/abc`,
        },
        "invalid_request",
      ],
      [{ sesTenantArn: "arn:aws:ses:us-east-1:999999999999:tenant/x/y" }, "invalid_request"],
      [{ configurationSet: "bad name" }, "invalid_request"],
    ];
    for (const [overrides, code] of cases) {
      const error = await rejects(
        bindTenant(env.DB, CONNECTION, s.tenantId, bindInput(s.tenantId, overrides), Date.now()),
      );
      expect(error.code, JSON.stringify(overrides)).toBe(code);
    }
    const missing = await rejects(
      bindTenant(
        env.DB,
        { accountId: undefined, region: "us-east-1" },
        s.tenantId,
        bindInput(s.tenantId),
        Date.now(),
      ),
    );
    expect(missing.code).toBe("aws_account_not_configured");
  });

  it("is idempotent for the same SES tenant and refuses a second one", async () => {
    const s = await seed();
    const input = bindInput(s.tenantId);
    const first = await bindTenant(env.DB, CONNECTION, s.tenantId, input, Date.now());
    const again = await bindTenant(env.DB, CONNECTION, s.tenantId, input, Date.now());
    expect(again.id).toBe(first.id);
    const second = await rejects(
      bindTenant(env.DB, CONNECTION, s.tenantId, bindInput(s.tenantId), Date.now()),
    );
    expect(second.code).toBe("binding_exists");

    await retireBinding(env.DB, first.id, Date.now());
    const reused = await rejects(bindTenant(env.DB, CONNECTION, s.tenantId, input, Date.now()));
    expect([reused.status, reused.code]).toEqual([409, "binding_retired"]);
  });
});
