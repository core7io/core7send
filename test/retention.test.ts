import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { acceptMessage } from "../src/core/accept.ts";
import { dispatchMessage } from "../src/core/dispatch.ts";
import { applyRetention, BODY_RETENTION_MS, RECORD_RETENTION_MS } from "../src/core/maintenance.ts";
import { fakeTransport, getMessage, seed, sendBody } from "./helpers.ts";

describe("retention", () => {
  it("purges content after a week and records after 90 days, but keeps unresolved work", async () => {
    const s = await seed();
    const now = Date.now();
    const sent = await acceptMessage(env.DB, s.principal, "sent", sendBody(s.domain), now);
    await dispatchMessage(
      {
        db: env.DB,
        live: fakeTransport({ kind: "accepted", providerMessageId: "p" }),
        now: () => now,
      },
      sent.row.id,
    );
    const unsure = await acceptMessage(env.DB, s.principal, "unsure", sendBody(s.domain), now);
    await dispatchMessage(
      { db: env.DB, live: fakeTransport({ kind: "unknown", code: "timeout" }), now: () => now },
      unsure.row.id,
    );

    await applyRetention(env.DB, now + BODY_RETENTION_MS + 1);
    expect((await getMessage(sent.row.id))?.body_json).toBeNull();
    expect((await getMessage(unsure.row.id))?.body_json).not.toBeNull();

    await applyRetention(env.DB, now + RECORD_RETENTION_MS + 1);
    expect(await getMessage(sent.row.id)).toBeNull();
    expect((await getMessage(unsure.row.id))?.state).toBe("uncertain");
  });

  it("drops resolved alerts after 90 days and keeps open ones", async () => {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO operator_alerts (dedupe_key, kind, created_at, resolved_at) VALUES ('r-old', 'x', ?, ?)",
      ).bind(now, now),
      env.DB.prepare(
        "INSERT INTO operator_alerts (dedupe_key, kind, created_at) VALUES ('open-old', 'x', ?)",
      ).bind(now),
    ]);
    await applyRetention(env.DB, now + RECORD_RETENTION_MS + 1);
    const { results } = await env.DB.prepare(
      "SELECT dedupe_key FROM operator_alerts WHERE dedupe_key IN ('r-old', 'open-old')",
    ).all<{ dedupe_key: string }>();
    expect(results.map((r) => r.dedupe_key)).toEqual(["open-old"]);
  });
});
