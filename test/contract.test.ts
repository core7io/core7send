import { env } from "cloudflare:test";
import {
  DomainList,
  ErrorBody,
  MessageList,
  MessageStatus,
  OPERATIONS,
  type OperationId,
  SCOPES,
} from "@core7send/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { issueToken } from "../src/core/tokens.ts";
import { MAX_SEND_BODY } from "../src/http/v1.ts";
import { bind, call, json, seed, sendBody } from "./helpers.ts";

function send(token: string, key: string, body: unknown, init: RequestInit = {}) {
  return call("/v1/messages", {
    method: "POST",
    token,
    ...init,
    headers: { "idempotency-key": key, ...init.headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** A request for each operation, with whatever it needs filled in. */
function requestFor(operation: OperationId, token: string, domain: string): Promise<Response> {
  switch (operation) {
    case "sendEmail":
      return send(token, crypto.randomUUID(), sendBody(domain));
    case "getMessage":
      return call("/v1/messages/msg_00000000000000000000000000", { token });
    case "findMessages":
      return call("/v1/messages", { token, headers: { "idempotency-key": "k" } });
    case "listDomains":
      return call("/v1/domains", { token });
    case "cancelMessage":
      return call("/v1/messages/msg_00000000000000000000000000/cancel", { token, method: "POST" });
    case "listLogs":
      return call("/v1/logs", { token });
  }
}

describe("the contract and the routes", () => {
  it("serves the OpenAPI document without a credential, listing every operation", async () => {
    const response = await call("/v1/openapi.json");
    expect(response.status).toBe(200);
    const document = await json<{
      openapi: string;
      paths: Record<string, Record<string, { operationId: string; "x-core7send-scope": string }>>;
    }>(response);
    expect(document.openapi).toBe("3.1.0");
    for (const [id, operation] of Object.entries(OPERATIONS)) {
      const described = document.paths[operation.path]?.[operation.method];
      expect(described?.operationId).toBe(id);
      expect(described?.["x-core7send-scope"]).toBe(operation.scope);
    }
  });

  it("requires a credential and the declared scope on every operation", async () => {
    const s = await seed();
    for (const [id, operation] of Object.entries(OPERATIONS) as Array<
      [OperationId, (typeof OPERATIONS)[OperationId]]
    >) {
      const anonymous = await requestFor(id, "", s.domain);
      expect(anonymous.status, id).toBe(401);
      const others = SCOPES.filter((scope) => scope !== operation.scope);
      const { token } = await issueToken(
        env.DB,
        { projectId: s.projectId, label: id, mode: "live", grants: { scopes: others } },
        Date.now(),
      );
      const refused = await requestFor(id, token, s.domain);
      expect(refused.status, id).toBe(403);
      expect((await json<{ error: { code: string } }>(refused)).error.code, id).toBe(
        "insufficient_scope",
      );
    }
  });

  it("answers in the contract's shapes, with a request id on every response", async () => {
    const s = await seed();
    const accepted = await send(s.token, "shape", sendBody(s.domain));
    expect(accepted.status).toBe(202);
    const status = MessageStatus.parse(await accepted.json());
    expect(accepted.headers.get("x-request-id")).toMatch(/^req_[0-9a-z]{26}$/);

    const replay = await send(s.token, "shape", sendBody(s.domain));
    expect(MessageStatus.parse(await replay.json()).id).toBe(status.id);
    MessageStatus.parse(await (await call(`/v1/messages/${status.id}`, { token: s.token })).json());
    MessageList.parse(
      await (
        await call("/v1/messages", { token: s.token, headers: { "idempotency-key": "shape" } })
      ).json(),
    );
    DomainList.parse(await (await call("/v1/domains", { token: s.token })).json());

    const conflict = await send(s.token, "shape", sendBody(s.domain, { subject: "Other" }));
    const error = ErrorBody.parse(await conflict.json());
    expect(error.error).toMatchObject({ code: "idempotency_conflict", retryable: false });
    expect(error.error.request_id).toBe(conflict.headers.get("x-request-id"));

    const missing = await call("/v1/nothing-here");
    expect(ErrorBody.parse(await missing.json()).error.code).toBe("not_found");
    expect(missing.headers.get("x-request-id")).toMatch(/^req_/);
  });

  it("says which domains a credential can send from now", async () => {
    const s = await seed({ verified: false });
    const readOnly = await issueToken(
      env.DB,
      { projectId: s.projectId, label: "r", mode: "live", grants: { scopes: ["domains:read"] } },
      Date.now(),
    );
    const test = await issueToken(
      env.DB,
      { projectId: s.projectId, label: "t", mode: "test" },
      Date.now(),
    );
    const sendable = async (token: string, envOverride = {}) =>
      (
        await json<{ domains: Array<{ sendable: boolean }> }>(
          await call("/v1/domains", { token, env: envOverride }),
        )
      ).domains[0]?.sendable;

    expect(await sendable(s.token)).toBe(false); // live, domain still pending
    expect(await sendable(test.token)).toBe(true); // test tokens capture from pending domains
    await env.DB.prepare("UPDATE domains SET status = 'verified' WHERE name = ?")
      .bind(s.domain)
      .run();
    expect(await sendable(s.token)).toBe(true);
    expect(await sendable(readOnly.token)).toBe(false); // no messages:send
    // Where the deployment sends, the domain must also be associated with the tenant's binding.
    expect(await sendable(s.token, { DELIVERY_MODE: "ses" })).toBe(false);
    await bind(s.tenantId);
    expect(await sendable(s.token, { DELIVERY_MODE: "ses" })).toBe(true);
  });
});

describe("bounded request bodies", () => {
  function streamOf(chunk: Uint8Array, count: number, onCancel?: () => void) {
    let sent = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= count) controller.close();
        else {
          sent++;
          controller.enqueue(chunk);
        }
      },
      cancel() {
        onCancel?.();
      },
    });
  }

  it("refuses a declared Content-Length over the limit", async () => {
    const s = await seed();
    const response = await send(s.token, "big", "{}", {
      headers: { "content-length": String(MAX_SEND_BODY + 1) },
    });
    expect(response.status).toBe(413);
  });

  it("stops reading a chunked body as soon as it passes the limit", async () => {
    const s = await seed();
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    // 64 chunks of 64 KiB would be 4 MiB; the reader must give up after about 1 MiB.
    const body = streamOf(chunk, 64, () => {
      cancelled = true;
    });
    const response = await call("/v1/messages", {
      method: "POST",
      token: s.token,
      headers: { "idempotency-key": "chunked", "content-type": "application/json" },
      body,
      // @ts-expect-error: duplex is required for a streamed request body.
      duplex: "half",
    });
    expect(response.status).toBe(413);
    expect(cancelled).toBe(true);
  });

  it("counts the bytes it reads, not the length a request claims", async () => {
    const s = await seed();
    const chunk = new Uint8Array(256 * 1024).fill(0x20);
    const response = await call("/v1/messages", {
      method: "POST",
      token: s.token,
      headers: { "idempotency-key": "liar", "content-length": "10" },
      body: streamOf(chunk, 8),
      // @ts-expect-error: duplex is required for a streamed request body.
      duplex: "half",
    });
    expect(response.status).toBe(413);
  });

  it("refuses invalid UTF-8 and accepts escaped non-ASCII within the content limit", async () => {
    const s = await seed();
    const invalid = new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
    const bad = await send(s.token, "utf8", "", { body: invalid });
    expect(bad.status).toBe(400);
    expect((await json<{ error: { code: string } }>(bad)).error.code).toBe("invalid_json");

    // 120,000 "é" is 240,000 bytes of UTF-8 but 720,000 bytes of é escapes.
    const text = "é".repeat(120_000);
    const escaped = JSON.stringify(sendBody(s.domain, { text, html: undefined })).replace(
      /é/g,
      "\\u00e9",
    );
    expect(escaped.length).toBeGreaterThan(600 * 1024);
    expect((await send(s.token, "escaped", escaped)).status).toBe(202);
  });
});

describe("request logs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("carry ids, classes and timings, never keys, addresses, content or credentials", async () => {
    const s = await seed();
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const key = "order-secret-customer-42";
    const sent = await send(s.token, key, sendBody(s.domain, { subject: "Private subject" }));
    expect(sent.status).toBe(202);
    await send(s.token, key, sendBody(s.domain, { subject: "Changed" }));

    const requests = lines.map((l) => JSON.parse(l)).filter((e) => e.event === "request");
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      method: "POST",
      route: "/v1/messages",
      status: 202,
      code: null,
      token_id: s.principal.tokenId,
      project_id: s.projectId,
    });
    expect(requests[1]).toMatchObject({ status: 409, code: "idempotency_conflict" });
    const logged = lines.join("\n");
    for (const secret of [
      key,
      "visitor@example.org",
      "Visitor@Example.org",
      "Private subject",
      "Hello there",
      s.token.split(".")[2] as string,
    ]) {
      expect(logged).not.toContain(secret);
    }
  });
});
