import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { acceptMessage } from "../src/core/accept.ts";
import {
  claimMessage,
  dispatchMessage,
  LEASE_MS,
  MAX_ATTEMPTS,
  recordOutcome,
} from "../src/core/dispatch.ts";
import { expireLeases, expireOverdue, suppressQueued } from "../src/core/maintenance.ts";
import { captureTransport } from "../src/core/transport.ts";
import { fakeTransport, getMessage, seed, sendBody } from "./helpers.ts";

async function queued(
  options: Parameters<typeof seed>[0] = {},
  body: Record<string, unknown> = {},
) {
  const s = await seed(options);
  const now = Date.now();
  const { row } = await acceptMessage(
    env.DB,
    s.principal,
    crypto.randomUUID(),
    sendBody(s.domain, body),
    now,
  );
  return { s, id: row.id, now };
}

describe("dispatch", () => {
  it("captures instead of sending outside production", async () => {
    const { id } = await queued();
    const result = await dispatchMessage({ db: env.DB, live: captureTransport, now: Date.now }, id);
    expect(result).toEqual({ claimed: true, outcome: "captured", state: "captured" });
    expect((await getMessage(id))?.state).toBe("captured");
  });

  it("never gives a test-mode message to the live transport", async () => {
    const { id } = await queued({ mode: "test" });
    const live = fakeTransport({ kind: "accepted", providerMessageId: "x" });
    await dispatchMessage({ db: env.DB, live, now: Date.now }, id);
    expect(live.sent).toHaveLength(0);
    expect((await getMessage(id))?.state).toBe("captured");
  });

  it("records SES acceptance and purges sensitive content", async () => {
    const { id } = await queued({}, { sensitive: true });
    const live = fakeTransport({ kind: "accepted", providerMessageId: "ses-1" });
    await dispatchMessage({ db: env.DB, live, now: Date.now }, id);
    const row = await getMessage(id);
    expect(row?.state).toBe("sent");
    expect(row?.provider_message_id).toBe("ses-1");
    expect(row?.body_json).toBeNull();
    expect(live.sent[0]?.to).toBe("visitor@example.org");
    expect(live.sent[0]?.from).toMatch(/^Site <hello@/);
  });

  it("keeps an unknown outcome uncertain and never resends it", async () => {
    const { id } = await queued();
    const live = fakeTransport({ kind: "unknown", code: "timeout" });
    await dispatchMessage({ db: env.DB, live, now: Date.now }, id);
    expect((await getMessage(id))?.state).toBe("uncertain");

    const again = await dispatchMessage(
      { db: env.DB, live, now: () => Date.now() + 3_600_000 },
      id,
    );
    expect(again.claimed).toBe(false);
    expect(await expireLeases(env.DB, Date.now() + 3_600_000)).toBeGreaterThanOrEqual(0);
    expect((await getMessage(id))?.state).toBe("uncertain");
    expect(live.sent).toHaveLength(1);
  });

  it("retries a definite refusal later, then gives up", async () => {
    const { id } = await queued();
    const now = Date.now();
    const refusal = {
      kind: "not_accepted",
      code: "too_many_requests",
      retryable: true,
      retryAfterMs: 30_000,
    } as const;
    await dispatchMessage({ db: env.DB, live: fakeTransport(refusal), now: () => now }, id);
    const row = await getMessage(id);
    expect(row?.state).toBe("queued");
    expect(row?.next_attempt_at).toBeGreaterThanOrEqual(now + 24_000);
    expect(row?.last_error).toBe("too_many_requests");

    // Not due yet.
    expect(
      (
        await dispatchMessage(
          { db: env.DB, live: fakeTransport(refusal), now: () => now + 1000 },
          id,
        )
      ).claimed,
    ).toBe(false);

    await env.DB.prepare("UPDATE messages SET attempts = ?, next_attempt_at = 0 WHERE id = ?")
      .bind(MAX_ATTEMPTS - 1, id)
      .run();
    await dispatchMessage({ db: env.DB, live: fakeTransport(refusal), now: () => now + 2000 }, id);
    const final = await getMessage(id);
    expect(final?.state).toBe("failed");
    expect(final?.last_error).toBe("too_many_requests_attempts_exhausted");
  });

  it("fails a permanent refusal", async () => {
    const { id } = await queued();
    await dispatchMessage(
      {
        db: env.DB,
        live: fakeTransport({ kind: "not_accepted", code: "message_rejected", retryable: false }),
        now: Date.now,
      },
      id,
    );
    const row = await getMessage(id);
    expect(row?.state).toBe("failed");
    expect(row?.last_error).toBe("message_rejected");
  });

  it("lets exactly one of several concurrent workers claim a message", async () => {
    const { id, now } = await queued();
    const claims = await Promise.all(
      Array.from({ length: 5 }, () => claimMessage(env.DB, id, now)),
    );
    expect(claims.filter((c) => c !== null)).toHaveLength(1);
  });

  it("turns an abandoned lease into uncertain, which a late acceptance still resolves", async () => {
    const { id, now } = await queued();
    const claimed = await claimMessage(env.DB, id, now);
    if (!claimed) throw new Error("claim failed");
    expect(await expireLeases(env.DB, now + LEASE_MS + 1)).toBeGreaterThanOrEqual(1);
    expect((await getMessage(id))?.state).toBe("uncertain");
    await recordOutcome(
      env.DB,
      claimed,
      { kind: "accepted", providerMessageId: "late" },
      now + LEASE_MS + 2,
    );
    const row = await getMessage(id);
    expect(row?.state).toBe("sent");
    expect(row?.provider_message_id).toBe("late");
  });

  it("does not let a stale worker overwrite a newer attempt", async () => {
    const { id, now } = await queued();
    const first = await claimMessage(env.DB, id, now);
    if (!first) throw new Error("claim failed");
    await recordOutcome(
      env.DB,
      first,
      { kind: "not_accepted", code: "throttled", retryable: true, retryAfterMs: 0 },
      now,
    );
    await env.DB.prepare("UPDATE messages SET next_attempt_at = 0 WHERE id = ?").bind(id).run();
    const second = await claimMessage(env.DB, id, now + 1);
    expect(second?.lease_generation).toBe(first.lease_generation + 1);
    await recordOutcome(env.DB, first, { kind: "unknown", code: "timeout" }, now + 2);
    expect((await getMessage(id))?.state).toBe("dispatching");
  });

  it("blocks a send when the recipient is suppressed after acceptance", async () => {
    const { s, id, now } = await queued();
    await env.DB.prepare(
      "INSERT INTO suppressions (tenant_id, address, reason, created_at) VALUES (?, 'visitor@example.org', 'complaint', ?)",
    )
      .bind(s.tenantId, now)
      .run();
    expect(await claimMessage(env.DB, id, now)).toBeNull();
    expect(await suppressQueued(env.DB, now)).toBeGreaterThanOrEqual(1);
    expect((await getMessage(id))?.state).toBe("suppressed");
  });

  it("holds sends while a project is paused", async () => {
    const { s, id, now } = await queued();
    await env.DB.prepare("UPDATE projects SET paused = 1 WHERE id = ?").bind(s.projectId).run();
    expect(await claimMessage(env.DB, id, now)).toBeNull();
    await env.DB.prepare("UPDATE projects SET paused = 0 WHERE id = ?").bind(s.projectId).run();
    expect(await claimMessage(env.DB, id, now)).not.toBeNull();
  });

  it("expires work that missed its deadline", async () => {
    const { id, now } = await queued();
    const later = now + 25 * 3_600_000;
    expect(await claimMessage(env.DB, id, later)).toBeNull();
    await expireOverdue(env.DB, later);
    expect((await getMessage(id))?.state).toBe("expired");
  });
});
