import { Core7SendClient } from "@core7send/client";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config.ts";
import { buildServer } from "../src/server.ts";

const TOKEN = "c7s.tok_0000000000000000000000test.synthetic-secret-for-tests-only-0000";

type Reply = Response | Error | ((request: Request) => Response);

/** A scripted core7send that records what it was asked. */
function fakeCore7send(...replies: Reply[]) {
  const requests: Request[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    const request = new Request(url, init);
    requests.push(request.clone());
    const next = replies.shift();
    if (!next) throw new Error("no scripted reply");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(request) : next;
  };
  return { requests, fetch };
}

const status = (key: string, overrides: Record<string, unknown> = {}) => ({
  id: "msg_01k0000000000000000000test",
  idempotency_key: key,
  status: "queued",
  delivery: null,
  test: false,
  created_at: "2026-10-02T00:00:00.000Z",
  sent_at: null,
  not_after: "2026-10-03T00:00:00.000Z",
  provider_message_id: null,
  error: null,
  ...overrides,
});

const reply = (code: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status: code,
    headers: { "x-request-id": "req_x", ...headers },
  });

/** core7send's refusal, in its complete error envelope. */
const refusal = (code: number, errorCode: string, message = errorCode, retryable = false) =>
  reply(code, { error: { code: errorCode, message, request_id: "req_x", retryable } });

async function connect(fake: ReturnType<typeof fakeCore7send>) {
  const core7send = new Core7SendClient({
    url: "https://send.example",
    token: TOKEN,
    fetch: fake.fetch,
  });
  const server = buildServer(core7send, "0.0.0-test", 0);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "core7send-mcp-tests", version: "1" });
  await client.connect(clientSide);
  return client;
}

const email = {
  idempotency_key: "order-1001-shipped",
  from: "Shop <hello@shop.example>",
  to: "customer@example.test",
  subject: "Your order shipped",
  text: "On its way.",
};

describe("tool definitions", () => {
  it("lists five tools with strict inputs and structured outputs", async () => {
    const client = await connect(fakeCore7send());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "cancel_email",
      "get_email_status",
      "list_email_logs",
      "list_sending_domains",
      "send_email",
    ]);
    const send = tools.find((t) => t.name === "send_email");
    expect(send?.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: expect.arrayContaining(["idempotency_key", "from", "to", "subject"]),
    });
    expect(Object.keys(send?.inputSchema.properties ?? {})).not.toContain("token");
    expect(send?.outputSchema?.properties).toHaveProperty("outcome");
    expect(send?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true });
    for (const tool of tools) expect(tool.outputSchema?.type).toBe("object");
  });
});

describe("send_email", () => {
  it("sends with the caller's key and reports acceptance, not delivery", async () => {
    const fake = fakeCore7send((r) => reply(202, status(r.headers.get("idempotency-key") ?? "")));
    const client = await connect(fake);
    const result = await client.callTool({ name: "send_email", arguments: email });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      outcome: "accepted",
      attempts: 1,
      request_id: "req_x",
      message: { id: "msg_01k0000000000000000000test", status: "queued" },
    });
    const request = fake.requests[0] as Request;
    expect(request.headers.get("idempotency-key")).toBe("order-1001-shipped");
    expect(request.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    const body = (await request.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("idempotency_key");
    expect(body.subject).toBe("Your order shipped");
  });

  it("retries an unknown outcome once with the same key", async () => {
    const fake = fakeCore7send(new TypeError("offline"), (r) =>
      reply(200, status(r.headers.get("idempotency-key") ?? "")),
    );
    const client = await connect(fake);
    const result = await client.callTool({ name: "send_email", arguments: email });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      outcome: "replayed",
      attempts: 2,
      error: null,
      retry_error: null,
    });
    expect(fake.requests.map((r) => r.headers.get("idempotency-key"))).toEqual([
      "order-1001-shipped",
      "order-1001-shipped",
    ]);
  });

  it("keeps a lost answer unknown when the retry is refused, with the refusal as guidance", async () => {
    // The first request committed and its answer was lost; before the retry the token was
    // revoked, or expired, or the tenant was held. The retry's refusal can't say what became of
    // the first request.
    for (const [status, code] of [
      [401, "token_revoked"],
      [401, "token_expired"],
      [403, "tenant_held"],
    ] as const) {
      const fake = fakeCore7send(new TypeError("other side closed"), refusal(status, code));
      const client = await connect(fake);
      const result = await client.callTool({ name: "send_email", arguments: email });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        outcome: "unknown",
        message: null,
        attempts: 2,
        error: { kind: "unknown", code: "network", credential_problem: false },
        retry_error: { kind: "rejected", code, retryable: false, credential_problem: true },
        request_id: "req_x",
      });
      const step = String((result.structuredContent as { next_step: string }).next_step);
      expect(step).toMatch(/may have been accepted/);
      expect(step).toContain(code);
      expect(step).toMatch(/same key/);
      expect(fake.requests.map((r) => r.headers.get("idempotency-key"))).toEqual([
        "order-1001-shipped",
        "order-1001-shipped",
      ]);
    }
  });

  it("leaves an outcome unknown when it is, and says to reuse the key", async () => {
    const fake = fakeCore7send(
      new TypeError("offline"),
      reply(502, {
        error: { code: "internal_error", message: "x", request_id: "req_x", retryable: true },
      }),
    );
    const client = await connect(fake);
    const result = await client.callTool({ name: "send_email", arguments: email });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      outcome: "unknown",
      message: null,
      attempts: 2,
      error: { kind: "unknown", retryable: true },
    });
    expect(String((result.structuredContent as { next_step: string }).next_step)).toMatch(
      /same\s+idempotency_key/,
    );
  });

  it("reports a refusal as definite, and a credential problem as one", async () => {
    const fake = fakeCore7send(refusal(403, "insufficient_scope", "no"));
    const client = await connect(fake);
    const result = await client.callTool({ name: "send_email", arguments: email });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      outcome: "rejected",
      attempts: 1,
      error: { code: "insufficient_scope", credential_problem: true, retryable: false },
    });
  });

  it("refuses arguments outside the contract before calling core7send", async () => {
    const fake = fakeCore7send();
    const client = await connect(fake);
    for (const args of [
      { ...email, token: "c7s.other.token" },
      { ...email, tenant_id: "ten_x" },
      { ...email, idempotency_key: undefined },
      { ...email, idempotency_key: "has spaces" },
      { ...email, headers: { "X-SES-TENANT": "x" } },
    ]) {
      const result = await client.callTool({ name: "send_email", arguments: args });
      expect(result.isError, JSON.stringify(Object.keys(args))).toBe(true);
    }
    expect(fake.requests).toHaveLength(0);
  });
});

describe("get_email_status and list_sending_domains", () => {
  it("reads by id or by key, and says when nothing matches", async () => {
    const fake = fakeCore7send(
      reply(200, status("k1", { status: "sent", delivery: "delivered" })),
      reply(200, { messages: [status("k1")] }),
      reply(200, { messages: [] }),
      refusal(404, "not_found", "Unknown message"),
    );
    const client = await connect(fake);
    const byId = await client.callTool({
      name: "get_email_status",
      arguments: { id: "msg_01k0000000000000000000test" },
    });
    expect(byId.structuredContent).toMatchObject({
      found: true,
      message: { status: "sent", delivery: "delivered" },
    });
    const byKey = await client.callTool({
      name: "get_email_status",
      arguments: { idempotency_key: "k1" },
    });
    expect(byKey.structuredContent).toMatchObject({ found: true });
    expect(fake.requests[1]?.url).toBe("https://send.example/v1/messages");
    expect(fake.requests[1]?.headers.get("idempotency-key")).toBe("k1");
    const none = await client.callTool({
      name: "get_email_status",
      arguments: { idempotency_key: "never" },
    });
    expect(none.isError).toBeFalsy();
    expect(none.structuredContent).toMatchObject({ found: false, message: null, error: null });
    const missing = await client.callTool({
      name: "get_email_status",
      arguments: { id: "msg_01k0000000000000000000none" },
    });
    expect(missing.structuredContent).toMatchObject({ found: false });

    for (const args of [{}, { id: "msg_1", idempotency_key: "k1" }]) {
      const result = await client.callTool({ name: "get_email_status", arguments: args });
      expect(result.isError).toBe(true);
    }
    expect(fake.requests).toHaveLength(4);
  });

  it("lists the credential's domains", async () => {
    const domain = {
      name: "shop.example",
      status: "verified",
      mail_from_domain: "bounce.shop.example",
      verified_at: "2026-10-01T00:00:00.000Z",
      checked_at: "2026-10-02T00:00:00.000Z",
      sendable: true,
    };
    const client = await connect(fakeCore7send(reply(200, { domains: [domain] })));
    const result = await client.callTool({ name: "list_sending_domains", arguments: {} });
    expect(result.structuredContent).toMatchObject({ domains: [domain], error: null });
  });

  it("never returns the credential", async () => {
    const fake = fakeCore7send(
      refusal(401, "token_revoked", "This token was revoked"),
      refusal(401, "token_revoked", "This token was revoked"),
      refusal(401, "token_revoked", "This token was revoked"),
    );
    const client = await connect(fake);
    const results = [
      await client.callTool({ name: "send_email", arguments: email }),
      await client.callTool({ name: "get_email_status", arguments: { idempotency_key: "k" } }),
      await client.callTool({ name: "list_sending_domains", arguments: {} }),
    ];
    const text = JSON.stringify(results);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("synthetic-secret");
    expect(results.every((r) => r.isError)).toBe(true);
  });
});

describe("configuration", () => {
  const read = (env: Record<string, string>, files: Record<string, string> = {}, mode = 0o600) =>
    readConfig({
      env,
      readFile: (path) => {
        const content = files[path];
        if (content === undefined) throw new Error("ENOENT");
        return content;
      },
      fileMode: () => mode,
    });

  it("takes the token from the environment or a file, never both", () => {
    expect(read({ CORE7SEND_URL: "https://s.example", CORE7SEND_TOKEN: "t" })).toMatchObject({
      token: "t",
      timeoutMs: 10_000,
      warnings: [],
    });
    expect(
      read(
        { CORE7SEND_URL: "https://s.example", CORE7SEND_TOKEN_FILE: "/t" },
        { "/t": "from-file\n" },
      ),
    ).toMatchObject({ token: "from-file" });
    expect(
      read({ CORE7SEND_URL: "https://s.example", CORE7SEND_TOKEN_FILE: "/t" }, { "/t": "x" }, 0o644)
        .warnings,
    ).toHaveLength(1);
    expect(() =>
      read({
        CORE7SEND_URL: "https://s.example",
        CORE7SEND_TOKEN: "a",
        CORE7SEND_TOKEN_FILE: "/t",
      }),
    ).toThrow(/not both/);
    expect(() => read({ CORE7SEND_URL: "https://s.example" })).toThrow(/CORE7SEND_TOKEN/);
    expect(() => read({ CORE7SEND_TOKEN: "t" })).toThrow(/CORE7SEND_URL/);
    expect(() =>
      read({ CORE7SEND_URL: "https://s.example", CORE7SEND_TOKEN_FILE: "/missing" }),
    ).toThrow(/can't be read/);
  });
});

describe("cancellation and operational logs", () => {
  it("recovers cancellation with the same ID after a lost answer", async () => {
    const id = status("cancel").id;
    const fake = fakeCore7send(
      new Error("lost"),
      reply(200, status("cancel", { status: "failed", error: "cancelled_by_application" })),
    );
    const c = await connect(fake);
    const result = await c.callTool({ name: "cancel_email", arguments: { id } });
    expect(result.structuredContent).toMatchObject({
      message: { id, error: "cancelled_by_application" },
      error: null,
    });
    expect(fake.requests.map((r) => r.url)).toEqual([
      `https://send.example/v1/messages/${id}/cancel`,
      `https://send.example/v1/messages/${id}/cancel`,
    ]);
  });
  it("exposes scope refusal without escalating and returns typed log pages", async () => {
    const fake = fakeCore7send(
      refusal(403, "insufficient_scope"),
      reply(200, { logs: [], next: null }),
    );
    const c = await connect(fake);
    const denied = await c.callTool({ name: "list_email_logs", arguments: { limit: 2 } });
    expect(denied.structuredContent).toMatchObject({
      error: { code: "insufficient_scope", credential_problem: true },
    });
    const page = await c.callTool({
      name: "list_email_logs",
      arguments: { before: "123", limit: 2 },
    });
    expect(page.structuredContent).toMatchObject({ page: { logs: [], next: null }, error: null });
    expect(fake.requests[1]?.url).toContain("before=123&limit=2");
  });
});
