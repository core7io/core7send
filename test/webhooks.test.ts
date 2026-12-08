import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { acceptMessage } from "../src/core/accept.ts";
import { dispatchMessage } from "../src/core/dispatch.ts";
import { ingestSesEvent } from "../src/core/events.ts";
import { captureTransport } from "../src/core/transport.ts";
import { deliverDueWebhooks, signWebhook } from "../src/core/webhooks.ts";
import { fakeTransport, seed, sendBody, sesEvent, webhookKeys } from "./helpers.ts";

interface Captured {
  url: string;
  headers: Headers;
  body: string;
}

function recordingFetch(status: number): typeof fetch & { calls: Captured[] } {
  const calls: Captured[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: String(init?.body ?? ""),
    });
    return new Response(status === 204 ? null : "ok", { status });
  }) as typeof fetch & { calls: Captured[] };
  impl.calls = calls;
  return impl;
}

async function pending(projectId: string) {
  const { results } = await env.DB.prepare(
    "SELECT type, state, attempts FROM webhook_deliveries WHERE project_id = ? ORDER BY created_at, rowid",
  )
    .bind(projectId)
    .all<{ type: string; state: string; attempts: number }>();
  return results;
}

describe("webhooks", () => {
  it("enqueues one delivery per state and delivery change, in order", async () => {
    const s = await seed({ webhookUrl: "https://site.example/hooks/core7send" });
    const { row } = await acceptMessage(env.DB, s.principal, "k", sendBody(s.domain), Date.now());
    await dispatchMessage(
      {
        db: env.DB,
        live: fakeTransport({ kind: "accepted", providerMessageId: "p" }),
        now: Date.now,
      },
      row.id,
    );
    await ingestSesEvent(
      env.DB,
      sesEvent("Delivery", { messageId: row.id, providerMessageId: "p" }),
      Date.now(),
      {},
    );
    expect((await pending(s.projectId)).map((r) => r.type)).toEqual([
      "message.sent",
      "message.delivered",
    ]);
  });

  it("enqueues nothing for a project without a webhook", async () => {
    const s = await seed();
    const { row } = await acceptMessage(env.DB, s.principal, "k", sendBody(s.domain), Date.now());
    await dispatchMessage({ db: env.DB, live: captureTransport, now: Date.now }, row.id);
    expect(await pending(s.projectId)).toEqual([]);
  });

  it("signs deliveries with the Standard Webhooks scheme and leaves out recipient data", async () => {
    const s = await seed({ webhookUrl: "https://site.example/hooks" });
    const { row } = await acceptMessage(env.DB, s.principal, "k", sendBody(s.domain), Date.now());
    await dispatchMessage({ db: env.DB, live: captureTransport, now: Date.now }, row.id);

    const fetchImpl = recordingFetch(204);
    const now = Date.now();
    const tally = await deliverDueWebhooks(env.DB, now, fetchImpl, webhookKeys);
    expect(tally.delivered).toBeGreaterThanOrEqual(1);
    const call = fetchImpl.calls.find((c) => c.body.includes(row.id));
    if (!call || !s.webhookSecret) throw new Error("no webhook sent");
    const id = call.headers.get("webhook-id") ?? "";
    const ts = Number(call.headers.get("webhook-timestamp"));
    expect(call.headers.get("webhook-signature")).toBe(
      await signWebhook(s.webhookSecret, id, ts, call.body),
    );
    const payload = JSON.parse(call.body) as { type: string; data: Record<string, unknown> };
    expect(payload.type).toBe("message.captured");
    expect(payload.data.idempotency_key).toBe("k");
    expect(call.body).not.toContain("visitor");
    expect(call.body).not.toContain("Hello there");
  });

  it("retries failed deliveries with backoff", async () => {
    const s = await seed({ webhookUrl: "https://site.example/hooks" });
    const { row } = await acceptMessage(env.DB, s.principal, "k", sendBody(s.domain), Date.now());
    await dispatchMessage({ db: env.DB, live: captureTransport, now: Date.now }, row.id);
    const now = Date.now();
    await deliverDueWebhooks(env.DB, now, recordingFetch(500), webhookKeys);
    const [delivery] = await pending(s.projectId);
    expect(delivery?.state).toBe("pending");
    expect(delivery?.attempts).toBe(1);
    const again = recordingFetch(200);
    await deliverDueWebhooks(env.DB, now + 1000, again, webhookKeys);
    expect(again.calls.some((c) => c.body.includes(row.id))).toBe(false);
  });
});
