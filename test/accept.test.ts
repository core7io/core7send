import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { acceptMessage } from "../src/core/accept.ts";
import { ApiError } from "../src/core/errors.ts";
import { seed, sendBody } from "./helpers.ts";

async function rejects(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error("expected an ApiError");
}

describe("acceptance", () => {
  it("queues a message and replays the same key to the same message", async () => {
    const s = await seed();
    const now = Date.now();
    const first = await acceptMessage(env.DB, s.principal, "key-1", sendBody(s.domain), now);
    expect(first.created).toBe(true);
    expect(first.row.state).toBe("queued");
    expect(first.row.to_address).toBe("visitor@example.org");
    expect(first.row.not_after).toBe(now + 24 * 3_600_000);

    const again = await acceptMessage(env.DB, s.principal, "key-1", sendBody(s.domain), now + 5);
    expect(again.created).toBe(false);
    expect(again.row.id).toBe(first.row.id);
  });

  it("refuses a reused key with a different request", async () => {
    const s = await seed();
    await acceptMessage(env.DB, s.principal, "key-1", sendBody(s.domain), Date.now());
    const error = await rejects(
      acceptMessage(
        env.DB,
        s.principal,
        "key-1",
        sendBody(s.domain, { subject: "Other" }),
        Date.now(),
      ),
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe("idempotency_conflict");
  });

  it("creates exactly one message when the same key arrives concurrently", async () => {
    const s = await seed();
    const now = Date.now();
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        acceptMessage(env.DB, s.principal, "race", sendBody(s.domain), now),
      ),
    );
    expect(new Set(results.map((r) => r.row.id)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE project_id = ?")
      .bind(s.projectId)
      .first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("replays after server-side changes, because the hash covers only the request", async () => {
    const s = await seed();
    const first = await acceptMessage(env.DB, s.principal, "k", sendBody(s.domain), Date.now());
    await env.DB.prepare("UPDATE domains SET status = 'pending' WHERE name = ?")
      .bind(s.domain)
      .run();
    await env.DB.prepare("UPDATE projects SET daily_limit = 1 WHERE id = ?")
      .bind(s.projectId)
      .run();
    const replay = await acceptMessage(env.DB, s.principal, "k", sendBody(s.domain), Date.now());
    expect(replay.row.id).toBe(first.row.id);
  });

  it("only sends from the project's own verified domains", async () => {
    const s = await seed({ verified: false });
    const other = await seed();
    const foreign = await rejects(
      acceptMessage(env.DB, s.principal, "a", sendBody(other.domain), Date.now()),
    );
    expect(foreign.code).toBe("domain_not_allowed");
    const unverified = await rejects(
      acceptMessage(env.DB, s.principal, "b", sendBody(s.domain), Date.now()),
    );
    expect(unverified.code).toBe("domain_not_verified");
  });

  it("lets test tokens use a domain that is still verifying", async () => {
    const s = await seed({ verified: false, mode: "test" });
    const result = await acceptMessage(env.DB, s.principal, "a", sendBody(s.domain), Date.now());
    expect(result.row.mode).toBe("test");
  });

  it("records a suppressed recipient as suppressed instead of queueing it", async () => {
    const s = await seed();
    await env.DB.prepare(
      "INSERT INTO suppressions (tenant_id, address, reason, created_at) VALUES (?, ?, 'bounce', ?)",
    )
      .bind(s.tenantId, "visitor@example.org", Date.now())
      .run();
    const result = await acceptMessage(env.DB, s.principal, "a", sendBody(s.domain), Date.now());
    expect(result.row.state).toBe("suppressed");
  });

  it("enforces the project's 24-hour limit atomically", async () => {
    const s = await seed({ dailyLimit: 2 });
    const now = Date.now();
    await acceptMessage(env.DB, s.principal, "1", sendBody(s.domain), now);
    await acceptMessage(env.DB, s.principal, "2", sendBody(s.domain), now);
    const error = await rejects(acceptMessage(env.DB, s.principal, "3", sendBody(s.domain), now));
    expect(error.status).toBe(429);
    // The window frees a slot when the oldest message in it is 24 hours old.
    expect(error.headers["retry-after"]).toBe("86400");
  });

  it("rejects header injection and unsupported headers", async () => {
    const s = await seed();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ subject: "Hi\r\nBcc: x@y.z" }, "invalid_request"],
      [{ from: "hello@x.example\nBcc: a@b.c" }, "invalid_request"],
      [{ headers: { "X-SES-TENANT": "other" } }, "invalid_request"],
      [{ headers: { Bcc: "a@b.c" } }, "invalid_request"],
      [{ headers: { "X-Ok": "a\nb" } }, "invalid_request"],
      [{ text: undefined, html: undefined }, "invalid_request"],
      [{ to: "not an address" }, "recipient_invalid"],
      [{ cc: ["a@b.c"] }, "invalid_request"],
      [{ tags: { c7s_msg: "forged" } }, "invalid_request"],
    ];
    for (const [overrides, code] of cases) {
      const error = await rejects(
        acceptMessage(
          env.DB,
          s.principal,
          crypto.randomUUID(),
          sendBody(s.domain, overrides),
          Date.now(),
        ),
      );
      expect(error.code, JSON.stringify(overrides)).toBe(code);
    }
  });

  it("bounds the dispatch deadline", async () => {
    const s = await seed();
    const now = Date.now();
    const past = await rejects(
      acceptMessage(
        env.DB,
        s.principal,
        "p",
        sendBody(s.domain, { not_after: new Date(now - 1000).toISOString() }),
        now,
      ),
    );
    expect(past.code).toBe("invalid_request");
    const ok = await acceptMessage(
      env.DB,
      s.principal,
      "q",
      sendBody(s.domain, { not_after: new Date(now + 600_000).toISOString() }),
      now,
    );
    expect(ok.row.not_after).toBe(now + 600_000);
  });
});
