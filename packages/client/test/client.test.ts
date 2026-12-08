import { describe, expect, it } from "vitest";
import {
  Core7SendClient,
  type MessageStatus,
  type Rejected,
  retryOutcome,
  toSendEmailRequest,
  type Unknown,
  verifyWebhook,
  WebhookVerificationError,
} from "../src/index.js";

interface Call {
  url: string;
  init: RequestInit;
}

type Reply = Response | Error | ((init: RequestInit) => Response | Promise<Response>);

function stub(...responses: Reply[]) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error("no stubbed response");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(init) : next;
  };
  return { calls, fetch };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const accepted: MessageStatus = {
  id: "msg_1",
  idempotency_key: "k",
  status: "queued",
  delivery: null,
  test: false,
  created_at: "2026-09-28T00:00:00.000Z",
  sent_at: null,
  not_after: "2026-09-29T00:00:00.000Z",
  provider_message_id: null,
  error: null,
};

/** core7send's complete error envelope, as the contract's ErrorBody requires it. */
const error = (code: string, extra: Record<string, unknown> = {}) => ({
  error: { code, message: code, request_id: "req_e", retryable: false, ...extra },
});

const message = { from: "a@site.example", to: "b@x.example", subject: "s", text: "t" };

function client(fetch: ReturnType<typeof stub>["fetch"], timeoutMs?: number) {
  return new Core7SendClient({
    url: "https://send.example",
    token: "c7s.tok.secret",
    fetch,
    ...(timeoutMs ? { timeoutMs } : {}),
  });
}

describe("Core7SendClient.send", () => {
  it("posts the message with the token and idempotency key, refusing redirects", async () => {
    const { calls, fetch } = stub(json(202, accepted, { "x-request-id": "req_1" }));
    const c = new Core7SendClient({ url: "https://send.example/", token: "c7s.tok.secret", fetch });
    const result = await c.send(
      {
        from: "Site <a@site.example>",
        to: "b@x.example",
        subject: "Hi",
        text: "Hello",
        replyTo: "c@site.example",
        sensitive: true,
      },
      { idempotencyKey: "k" },
    );
    expect(result).toEqual({ ok: true, message: accepted, replayed: false, requestId: "req_1" });
    const call = calls[0];
    expect(call?.url).toBe("https://send.example/v1/messages");
    expect(call?.init.redirect).toBe("manual");
    const headers = new Headers(call?.init.headers);
    expect(headers.get("authorization")).toBe("Bearer c7s.tok.secret");
    expect(headers.get("idempotency-key")).toBe("k");
    expect(JSON.parse(String(call?.init.body))).toEqual({
      from: "Site <a@site.example>",
      to: "b@x.example",
      subject: "Hi",
      text: "Hello",
      reply_to: "c@site.example",
      sensitive: true,
    });
  });

  it("reports a replay, refusals and credential problems as definite", async () => {
    const { fetch } = stub(
      json(200, accepted),
      json(409, error("idempotency_conflict", { request_id: "req_2", retryable: false })),
      json(429, error("daily_limit_exceeded", { retryable: true }), { "retry-after": "3600" }),
      json(403, error("project_paused")),
    );
    const c = client(fetch);
    const send = () => c.send(message, { idempotencyKey: "k" });

    expect(await send()).toMatchObject({ ok: true, replayed: true });
    expect(await send()).toEqual({
      ok: false,
      kind: "rejected",
      status: 409,
      code: "idempotency_conflict",
      message: "idempotency_conflict",
      retryable: false,
      credentialProblem: false,
      requestId: "req_2",
    });
    expect(await send()).toMatchObject({
      kind: "rejected",
      retryable: true,
      retryAfterSeconds: 3600,
    });
    expect(await send()).toMatchObject({
      kind: "rejected",
      credentialProblem: true,
      retryable: false,
      requestId: "req_e",
    });
  });

  it("calls a 4xx a refusal only with every field of core7send's error envelope", async () => {
    const complete = error("insufficient_scope").error;
    const malformed: unknown[] = [
      { error: { code: "proxy_denied", message: "synthetic proxy denial" } },
      { error: { ...complete, request_id: undefined } },
      { error: { ...complete, retryable: undefined } },
      { error: { ...complete, retryable: "false" } },
      { error: { ...complete, request_id: 7 } },
      { error: { ...complete, code: undefined } },
      { error: { ...complete, message: null } },
      { error: null },
      complete,
    ];
    const { fetch } = stub(
      ...malformed.map((body) => json(403, body)),
      json(403, { error: complete }),
    );
    const c = client(fetch);
    for (const body of malformed) {
      expect(await c.send(message, { idempotencyKey: "k" }), JSON.stringify(body)).toEqual({
        ok: false,
        kind: "unknown",
        reason: "http_403",
      });
    }
    expect(await c.send(message, { idempotencyKey: "k" })).toEqual({
      ok: false,
      kind: "rejected",
      status: 403,
      code: "insufficient_scope",
      message: "insufficient_scope",
      retryable: false,
      credentialProblem: true,
      requestId: "req_e",
    });
  });

  it("never calls an outcome definite without core7send's own answer", async () => {
    const { fetch } = stub(
      new TypeError("fetch failed"),
      new Response("<html>bad gateway</html>", { status: 502 }),
      // A 5xx may come after the message committed, so even core7send's own 500 is unknown.
      json(500, error("internal_error", { retryable: true })),
      new Response("<html>not here</html>", { status: 404 }),
      json(202, { ...accepted, idempotency_key: "another-key" }),
      json(202, { id: "msg_1", status: "queued" }),
      new Response("not json", { status: 202 }),
      new Response(null, { status: 307, headers: { location: "https://elsewhere.example/" } }),
    );
    const c = client(fetch);
    const send = () => c.send(message, { idempotencyKey: "k" });

    expect(await send()).toEqual({ ok: false, kind: "unknown", reason: "network" });
    expect(await send()).toEqual({ ok: false, kind: "unknown", reason: "http_502" });
    expect(await send()).toEqual({
      ok: false,
      kind: "unknown",
      reason: "http_500",
      code: "internal_error",
    });
    expect(await send()).toEqual({ ok: false, kind: "unknown", reason: "http_404" });
    for (let i = 0; i < 3; i++) {
      expect(await send()).toEqual({ ok: false, kind: "unknown", reason: "malformed_response" });
    }
    expect(await send()).toEqual({ ok: false, kind: "unknown", reason: "redirect_refused" });
  });

  it("gives up on a slow or oversized answer as unknown", async () => {
    const hang = (init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const huge = new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array(256 * 1024).fill(0x20));
        },
      }),
      { status: 202 },
    );
    const { fetch } = stub(hang, huge);
    const c = client(fetch, 20);
    expect(await c.send(message, { idempotencyKey: "k" })).toEqual({
      ok: false,
      kind: "unknown",
      reason: "timeout",
    });
    const big = await new Core7SendClient({
      url: "https://send.example",
      token: "t",
      fetch,
    }).send(message, { idempotencyKey: "k" });
    expect(big).toEqual({ ok: false, kind: "unknown", reason: "response_too_large" });
  });

  it("throws before sending a key that can't name the operation", async () => {
    const { calls, fetch } = stub();
    const c = client(fetch);
    for (const key of ["", "has space", "ü", "x".repeat(256)]) {
      await expect(c.send(message, { idempotencyKey: key })).rejects.toThrow(TypeError);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("retryOutcome", () => {
  it("settles a lost answer only with an acceptance or a replay", () => {
    const lost: Unknown = { ok: false, kind: "unknown", reason: "network" };
    const revoked: Rejected = {
      ok: false,
      kind: "rejected",
      status: 401,
      code: "token_revoked",
      message: "This token was revoked",
      retryable: false,
      credentialProblem: true,
      requestId: "req_r",
    };
    expect(retryOutcome(lost, revoked)).toEqual({ ...lost, retryRefused: revoked });
    const replay = { ok: true, message: accepted, replayed: true } as const;
    expect(retryOutcome(lost, replay)).toBe(replay);
    const again: Unknown = { ok: false, kind: "unknown", reason: "timeout" };
    expect(retryOutcome(lost, again)).toBe(again);
  });
});

describe("Core7SendClient reads", () => {
  it("reads a message, finds one by key, and lists domains as typed results", async () => {
    const domain = {
      name: "site.example",
      status: "verified",
      mail_from_domain: "bounce.site.example",
      verified_at: "2026-09-28T00:00:00.000Z",
      checked_at: null,
      sendable: true,
    };
    const { calls, fetch } = stub(
      json(200, accepted),
      json(404, error("not_found")),
      json(200, { messages: [accepted] }),
      json(200, { messages: [] }),
      json(200, { domains: [domain] }),
      json(200, { domains: [{ name: "x" }] }),
      json(403, error("insufficient_scope")),
      json(404, { error: { code: "not_found", message: "a proxy's not found" } }),
    );
    const c = client(fetch);
    expect(await c.getMessage("msg_1")).toEqual({ ok: true, value: accepted });
    expect(await c.getMessage("msg/../2")).toMatchObject({
      ok: false,
      kind: "rejected",
      code: "not_found",
    });
    expect(calls[1]?.url).toBe("https://send.example/v1/messages/msg%2F..%2F2");
    expect(await c.findMessage("k")).toEqual({ ok: true, value: accepted });
    expect(await c.findMessage("order#7/a")).toEqual({ ok: true, value: null });
    expect(calls[3]?.url).toBe("https://send.example/v1/messages");
    expect(new Headers(calls[3]?.init.headers).get("idempotency-key")).toBe("order#7/a");
    expect(await c.listDomains()).toEqual({ ok: true, value: [domain] });
    expect(await c.listDomains()).toEqual({
      ok: false,
      kind: "unknown",
      reason: "malformed_response",
    });
    expect(await c.listDomains()).toMatchObject({
      kind: "rejected",
      code: "insufficient_scope",
      credentialProblem: true,
    });
    expect(await c.getMessage("msg_1")).toEqual({ ok: false, kind: "unknown", reason: "http_404" });
  });
});

describe("configuration", () => {
  it("accepts only https, or http to this machine, with no credentials in the URL", () => {
    const make = (url: string) => new Core7SendClient({ url, token: "t" });
    expect(() => make("https://send.example/base/")).not.toThrow();
    expect(() => make("http://localhost:8787")).not.toThrow();
    expect(() => make("http://127.0.0.1:8787")).not.toThrow();
    expect(() => make("http://[::1]:8787")).not.toThrow();
    for (const url of [
      "http://send.example",
      "https://user:pass@send.example",
      "https://send.example/?token=x",
      "https://send.example/#x",
      "ftp://send.example",
      "not a url",
    ]) {
      expect(() => make(url), url).toThrow(TypeError);
    }
    expect(() => new Core7SendClient({ url: "https://send.example", token: "a b" })).toThrow();
  });

  it("maps camelCase to the wire in one place", () => {
    expect(
      toSendEmailRequest({
        ...message,
        replyTo: ["r@site.example"],
        notAfter: new Date("2026-10-03T00:00:00Z"),
        headers: { "X-A": "1" },
        tags: { kind: "x" },
      }),
    ).toEqual({
      ...message,
      reply_to: ["r@site.example"],
      not_after: "2026-10-03T00:00:00.000Z",
      headers: { "X-A": "1" },
      tags: { kind: "x" },
    });
  });
});

async function signWebhook(secret: string, id: string, ts: number, body: string): Promise<string> {
  const raw = Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${body}`)),
  );
  return `v1,${btoa(String.fromCharCode(...mac))}`;
}

describe("verifyWebhook", () => {
  const secret = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
  const body = JSON.stringify({ type: "message.delivered", timestamp: "t", data: { id: "msg_1" } });

  it("accepts a valid Standard Webhooks signature", async () => {
    const ts = Math.floor(Date.now() / 1000);
    const signature = await signWebhook(secret, "whd_1", ts, body);
    const event = await verifyWebhook(
      secret,
      { "webhook-id": "whd_1", "webhook-timestamp": String(ts), "webhook-signature": signature },
      body,
    );
    expect(event.type).toBe("message.delivered");
  });

  it("rejects tampering and stale deliveries", async () => {
    const ts = Math.floor(Date.now() / 1000);
    const signature = await signWebhook(secret, "whd_1", ts, body);
    const headers = {
      "webhook-id": "whd_1",
      "webhook-timestamp": String(ts),
      "webhook-signature": signature,
    };
    await expect(verifyWebhook(secret, headers, `${body} `)).rejects.toBeInstanceOf(
      WebhookVerificationError,
    );
    await expect(verifyWebhook(secret, headers, body, { now: (ts + 600) * 1000 })).rejects.toThrow(
      /window/,
    );
    await expect(
      verifyWebhook(secret, { ...headers, "webhook-signature": "v1,AAAA" }, body),
    ).rejects.toThrow(/signature/);
  });
});

describe("cancellation and log reads", () => {
  it("confirms only cancellation of the requested ID and preserves unknown outcomes", async () => {
    const cancelled = { ...accepted, status: "failed", error: "cancelled_by_application" };
    const f = stub(json(200, cancelled), json(200, accepted), new Error("lost cancellation"));
    const c = client(f.fetch);
    expect(await c.cancelMessage(accepted.id)).toMatchObject({ ok: true, value: cancelled });
    expect(f.calls[0]?.init.method).toBe("POST");
    expect(await c.cancelMessage(accepted.id)).toMatchObject({
      ok: false,
      kind: "unknown",
      reason: "malformed_response",
    });
    expect(await c.cancelMessage(accepted.id)).toMatchObject({ ok: false, kind: "unknown" });
  });
  it("validates log paging and refuses malformed pages", async () => {
    const f = stub(
      json(200, { logs: [], next: null }),
      json(200, { logs: [{ id: 1 }], next: null }),
    );
    const c = client(f.fetch);
    expect(await c.listLogs({ limit: 2, before: "123" })).toMatchObject({
      ok: true,
      value: { logs: [], next: null },
    });
    expect(f.calls[0]?.url).toContain("before=123&limit=2");
    expect(await c.listLogs()).toMatchObject({
      ok: false,
      kind: "unknown",
      reason: "malformed_response",
    });
    await expect(c.listLogs({ limit: 101 })).rejects.toThrow();
    expect(f.calls).toHaveLength(2);
  });
});
