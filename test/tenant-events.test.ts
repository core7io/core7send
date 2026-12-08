import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { acceptMessage } from "../src/core/accept.ts";
import { importSuppressions, suppressionPage } from "../src/core/admin.ts";
import { claimMessage, dispatchMessage } from "../src/core/dispatch.ts";
import { eventTime, ingestSesEvent } from "../src/core/events.ts";
import { HELD_POLL_INTERVAL_MS, pollTenantStatuses } from "../src/core/maintenance.ts";
import type { BindingRow } from "../src/core/rows.ts";
import { getBinding } from "../src/core/tenants.ts";
import type { SesResponse } from "../src/providers/ses.ts";
import {
  bind,
  call,
  fakeTransport,
  findingEvent,
  getMessage,
  json,
  seed,
  sendBody,
  sesEvent,
  tenantStatusEvent,
} from "./helpers.ts";

const expect_ = { accountId: "123456789012", region: "us-east-1" };

async function boundQueued() {
  const s = await seed();
  const binding = await bind(s.tenantId);
  const { row } = await acceptMessage(
    env.DB,
    s.principal,
    crypto.randomUUID(),
    sendBody(s.domain),
    Date.now(),
  );
  return { s, binding, id: row.id };
}

async function alertsFor(bindingId: string, kind: string, open = true) {
  const { results } = await env.DB.prepare(
    `SELECT kind, detail_json FROM operator_alerts WHERE binding_id = ? AND kind = ?
     AND (resolved_at IS NULL) = ?`,
  )
    .bind(bindingId, kind, open ? 1 : 0)
    .all<{ kind: string; detail_json: string }>();
  return results;
}

describe("tenant status events", () => {
  it("holds a tenant SES disabled, alerts, and releases it when SES enables it", async () => {
    const { binding, id } = await boundQueued();
    const at = Date.now();
    const disabled = tenantStatusEvent(binding, "DISABLED", { at });
    expect(await ingestSesEvent(env.DB, disabled, at, expect_)).toBe("applied");
    const held = (await getBinding(env.DB, binding.id)) as BindingRow;
    expect(held).toMatchObject({
      ses_status: "DISABLED",
      status_origin: "event:AWS_MANAGED",
      status_cause: "Reputation finding",
      status_at: at,
    });
    expect(await alertsFor(binding.id, "tenant_disabled")).toHaveLength(1);
    expect(await claimMessage(env.DB, id, at + 1)).toBeNull();

    const enabled = tenantStatusEvent(binding, "ENABLED", {
      at: at + 60_000,
      origin: "CUSTOMER_MANAGED",
    });
    expect(await ingestSesEvent(env.DB, enabled, at + 60_000, expect_)).toBe("applied");
    expect((await getBinding(env.DB, binding.id))?.ses_status).toBe("ENABLED");
    expect(await alertsFor(binding.id, "tenant_disabled")).toHaveLength(0);
    expect(await claimMessage(env.DB, id, at + 60_001)).not.toBeNull();
  });

  it("keeps a late event from undoing a newer status", async () => {
    const { binding } = await boundQueued();
    const at = Date.now();
    await ingestSesEvent(env.DB, tenantStatusEvent(binding, "DISABLED", { at }), at, expect_);
    const late = tenantStatusEvent(binding, "ENABLED", { at: at - 60_000 });
    expect(await ingestSesEvent(env.DB, late, at + 1, expect_)).toBe("stale");
    expect((await getBinding(env.DB, binding.id))?.ses_status).toBe("DISABLED");
  });

  it("applies an event once, and refuses events from another account", async () => {
    const { binding } = await boundQueued();
    const event = tenantStatusEvent(binding, "DISABLED", { id: `evt-${binding.id}` });
    expect(await ingestSesEvent(env.DB, event, Date.now(), expect_)).toBe("applied");
    expect(await ingestSesEvent(env.DB, event, Date.now(), expect_)).toBe("duplicate");
    expect(await alertsFor(binding.id, "tenant_disabled")).toHaveLength(1);

    const foreign = tenantStatusEvent(binding, "ENABLED", { account: "999999999999" });
    expect(await ingestSesEvent(env.DB, foreign, Date.now(), expect_)).toBe("foreign");
    const foreignArn = tenantStatusEvent(
      { ses_tenant_arn: binding.ses_tenant_arn.replace("123456789012", "999999999999") },
      "ENABLED",
    );
    expect(await ingestSesEvent(env.DB, foreignArn, Date.now(), expect_)).toBe("foreign");
    expect((await getBinding(env.DB, binding.id))?.ses_status).toBe("DISABLED");
  });

  it("records an event for an unknown tenant without effect", async () => {
    const event = tenantStatusEvent(
      { ses_tenant_arn: "arn:aws:ses:us-east-1:123456789012:tenant/someone-else/t9" },
      "DISABLED",
    );
    expect(await ingestSesEvent(env.DB, event, Date.now(), expect_)).toBe("unmatched");
    const row = await env.DB.prepare("SELECT binding_id, outcome FROM provider_events WHERE id = ?")
      .bind(event.id)
      .first();
    expect(row).toEqual({ binding_id: null, outcome: "unmatched" });
  });

  it("arrives through the ingress with the ingress key", async () => {
    const { binding } = await boundQueued();
    const body = JSON.stringify(tenantStatusEvent(binding, "DISABLED"));
    expect((await call("/ingress/ses", { method: "POST", body })).status).toBe(401);
    const response = await call("/ingress/ses", {
      method: "POST",
      body,
      headers: { "x-core7send-ingress-key": "test-ingress-key" },
    });
    expect(await json(response)).toEqual({ outcome: "applied" });
  });

  it("reads SES's timestamp in each form it has used", () => {
    const ms = Date.UTC(2025, 6, 24, 12, 44, 28, 995);
    expect(eventTime([2025, 7, 24, 12, 44, 28, 995000000])).toBe(ms);
    expect(eventTime("2025-07-24T12:44:28.995Z")).toBe(ms);
    expect(eventTime(ms)).toBe(ms);
    expect(eventTime(ms / 1000)).toBe(ms);
    expect(eventTime("yesterday")).toBeNull();
  });
});

describe("reputation findings", () => {
  it("alerts on an open finding and resolves it, without holding mail", async () => {
    const { binding, id } = await boundQueued();
    expect(await ingestSesEvent(env.DB, findingEvent(binding, true), Date.now(), expect_)).toBe(
      "applied",
    );
    const [alert] = await alertsFor(binding.id, "reputation_finding");
    expect(JSON.parse(alert?.detail_json ?? "{}")).toEqual({
      impact: "HIGH",
      finding_type: "BOUNCE",
    });
    expect(await claimMessage(env.DB, id, Date.now())).not.toBeNull();

    await ingestSesEvent(env.DB, findingEvent(binding, false), Date.now(), expect_);
    expect(await alertsFor(binding.id, "reputation_finding")).toHaveLength(0);
    const stored = await env.DB.prepare(
      "SELECT detail_json FROM provider_events WHERE binding_id = ? ORDER BY received_at",
    )
      .bind(binding.id)
      .all<{ detail_json: string }>();
    // The finding's free-text description is not kept.
    expect(stored.results.map((r) => r.detail_json).join()).not.toMatch(/bounce rate/);
  });
});

describe("the GetTenant poll", () => {
  function fakeSes(...answers: Array<Partial<SesResponse> | Error>) {
    const names: string[] = [];
    return {
      names,
      async getTenant(name: string): Promise<SesResponse> {
        names.push(name);
        const next = answers.shift();
        if (next instanceof Error) throw next;
        return { status: 200, body: {}, errorType: null, errorMessage: null, ...next };
      },
    };
  }

  async function pollOnly(binding: BindingRow, ses: ReturnType<typeof fakeSes>, now: number) {
    // Only this binding is due: mark every other one as just checked.
    await env.DB.prepare("UPDATE tenant_bindings SET status_checked_at = ? WHERE id != ?")
      .bind(now, binding.id)
      .run();
    await env.DB.prepare("UPDATE tenant_bindings SET status_checked_at = NULL WHERE id = ?")
      .bind(binding.id)
      .run();
    return pollTenantStatuses(
      env.DB,
      ses,
      () => now,
      async () => undefined,
    );
  }

  it("records what SES reports, which also corrects a stale event", async () => {
    const { binding, id } = await boundQueued();
    const now = Date.now();
    await ingestSesEvent(env.DB, tenantStatusEvent(binding, "ENABLED", { at: now }), now, expect_);
    const ses = fakeSes({
      body: {
        Tenant: {
          SendingStatus: "DISABLED",
          SuppressionAttributes: { SuppressionScope: "TENANT" },
        },
      },
    });
    expect(await pollOnly(binding, ses, now + 1000)).toBe(1);
    expect(ses.names).toEqual([binding.ses_tenant_name]);
    const polled = (await getBinding(env.DB, binding.id)) as BindingRow;
    expect(polled).toMatchObject({
      ses_status: "DISABLED",
      status_origin: "poll",
      status_checked_at: now + 1000,
      suppression_scope: "TENANT",
    });
    expect(await claimMessage(env.DB, id, now + 1001)).toBeNull();
  });

  it("holds a tenant SES no longer has, and leaves the status alone when the read fails", async () => {
    const { binding } = await boundQueued();
    const now = Date.now();
    await pollOnly(binding, fakeSes({ status: 404, errorType: "NotFoundException" }), now);
    expect((await getBinding(env.DB, binding.id))?.ses_status).toBe("NOT_FOUND");
    expect(await alertsFor(binding.id, "tenant_disabled")).toHaveLength(1);

    const other = await boundQueued();
    await pollOnly(
      other.binding,
      fakeSes({ status: 403, errorType: "AccessDeniedException" }),
      now,
    );
    const refused = (await getBinding(env.DB, other.binding.id)) as BindingRow;
    expect(refused.ses_status).toBe("ENABLED");
    expect(refused.status_checked_at).toBe(now);
    expect(await alertsFor(other.binding.id, "poll_refused")).toHaveLength(1);

    const third = await boundQueued();
    await pollOnly(third.binding, fakeSes(new TypeError("network")), now);
    expect((await getBinding(env.DB, third.binding.id))?.ses_status).toBe("ENABLED");
  });

  it("paces its calls and polls a held tenant more often", async () => {
    const a = await boundQueued();
    const b = await boundQueued();
    const now = Date.now();
    await env.DB.prepare("UPDATE tenant_bindings SET status_checked_at = ?").bind(now).run();
    await env.DB.prepare("UPDATE tenant_bindings SET status_checked_at = NULL WHERE id IN (?, ?)")
      .bind(a.binding.id, b.binding.id)
      .run();
    const sleeps: number[] = [];
    const ses = fakeSes(
      { body: { Tenant: { SendingStatus: "DISABLED" } } },
      { body: { Tenant: { SendingStatus: "ENABLED" } } },
    );
    await pollTenantStatuses(
      env.DB,
      ses,
      () => now,
      async (ms) => {
        sleeps.push(ms);
      },
    );
    expect(ses.names).toHaveLength(2);
    expect(sleeps).toEqual([1100]);

    // After five minutes the held one is due again, and the enabled one is not.
    const later = now + HELD_POLL_INTERVAL_MS + 1;
    const again = fakeSes(
      ...Array.from({ length: 20 }, () => ({ body: { Tenant: { SendingStatus: "DISABLED" } } })),
    );
    await pollTenantStatuses(
      env.DB,
      again,
      () => later,
      async () => undefined,
      20,
    );
    const [disabled, enabled] = ses.names as [string, string];
    expect(again.names).toContain(disabled);
    expect(again.names).not.toContain(enabled);
  });
});

describe("tenant tags on bounces and complaints", () => {
  async function sent() {
    const { s, binding, id } = await boundQueued();
    await dispatchMessage(
      {
        db: env.DB,
        live: fakeTransport({ kind: "accepted", providerMessageId: "ses-1" }),
        now: Date.now,
      },
      id,
    );
    return { s, binding, id };
  }

  async function suppressed(tenantId: string) {
    return env.DB.prepare("SELECT 1 FROM suppressions WHERE tenant_id = ?").bind(tenantId).first();
  }

  const bounce = { bounce: { bounceType: "Permanent", bounceSubType: "General" } };

  it("applies a bounce that names the message's SES tenant", async () => {
    const { s, id } = await sent();
    const event = sesEvent("Bounce", {
      messageId: id,
      providerMessageId: "ses-1",
      extra: bounce,
      tags: { "ses:tenant-name": [s.tenantId], c7s_tenant: [s.tenantId] },
    });
    expect(await ingestSesEvent(env.DB, event, Date.now(), expect_)).toBe("applied");
    expect(await suppressed(s.tenantId)).not.toBeNull();
    const row = await env.DB.prepare("SELECT detail_json FROM provider_events WHERE id = ?")
      .bind(event.id)
      .first<{ detail_json: string }>();
    expect(JSON.parse(row?.detail_json ?? "{}").tenant_tag).toBe("matched");
  });

  it("refuses a bounce or complaint tagged for another tenant", async () => {
    const { s, id } = await sent();
    const other = await seed();
    for (const [type, extra] of [
      ["Bounce", bounce],
      ["Complaint", { complaint: { complaintFeedbackType: "abuse" } }],
    ] as const) {
      const event = sesEvent(type, {
        messageId: id,
        providerMessageId: "ses-1",
        extra,
        tags: { "ses:tenant-name": [other.tenantId] },
      });
      expect(await ingestSesEvent(env.DB, event, Date.now(), expect_)).toBe("mismatch");
    }
    const forged = sesEvent("Bounce", {
      messageId: id,
      providerMessageId: "ses-1",
      extra: bounce,
      tags: { c7s_tenant: [other.tenantId] },
    });
    expect(await ingestSesEvent(env.DB, forged, Date.now(), expect_)).toBe("mismatch");
    expect(await suppressed(s.tenantId)).toBeNull();
    expect((await getMessage(id))?.delivery).toBeNull();
  });

  it("applies a bounce without the SES tag, and records that it was absent", async () => {
    const { s, id } = await sent();
    const event = sesEvent("Bounce", { messageId: id, providerMessageId: "ses-1", extra: bounce });
    expect(await ingestSesEvent(env.DB, event, Date.now(), expect_)).toBe("applied");
    expect(await suppressed(s.tenantId)).not.toBeNull();
    const row = await env.DB.prepare("SELECT detail_json FROM provider_events WHERE id = ?")
      .bind(event.id)
      .first<{ detail_json: string }>();
    expect(JSON.parse(row?.detail_json ?? "{}").tenant_tag).toBe("absent");
  });
});

describe("per-tenant suppression export and import", () => {
  it("imports SES's account list into one tenant, and exports only that tenant's", async () => {
    const a = await seed();
    const b = await seed();
    const now = Date.now();
    const result = await importSuppressions(
      env.DB,
      a.tenantId,
      [
        { address: "Bounced@Example.org", reason: "bounce" },
        { address: "complained@example.org", reason: "complaint" },
        { address: "bounced@example.org", reason: "complaint" },
        { address: "not an address", reason: "bounce" },
      ],
      "ses_account",
      now,
    );
    expect(result).toEqual({ received: 4, inserted: 2, invalid: 1 });
    await importSuppressions(
      env.DB,
      b.tenantId,
      [{ address: "b-only@example.org", reason: "bounce" }],
      "ses_account",
      now,
    );

    const first = await suppressionPage(env.DB, a.tenantId, "", 1);
    expect(first.suppressions.map((x) => x.address)).toEqual(["bounced@example.org"]);
    expect(first.suppressions[0]).toMatchObject({ reason: "bounce", source: "ses_account" });
    const second = await suppressionPage(env.DB, a.tenantId, first.next ?? "", 1);
    expect(second.suppressions.map((x) => x.address)).toEqual(["complained@example.org"]);
    expect(second.next).toBeNull();

    const exported = await json<{ suppressions: Array<{ address: string }> }>(
      await call(`/admin/tenants/${a.tenantId}/suppressions`, { admin: true }),
    );
    expect(exported.suppressions.map((x) => x.address)).not.toContain("b-only@example.org");

    // Imported suppressions apply at acceptance like any other.
    const { row } = await acceptMessage(
      env.DB,
      a.principal,
      "to-bounced",
      sendBody(a.domain, { to: "bounced@example.org" }),
      now,
    );
    expect(row.state).toBe("suppressed");
  });

  it("refuses an import for an unknown tenant", async () => {
    const response = await call(
      "/admin/tenants/ten_00000000000000000000000000/suppressions/import",
      {
        method: "POST",
        admin: true,
        body: JSON.stringify({ source: "ses_account", entries: [] }),
      },
    );
    expect(response.status).toBe(404);
  });
});
