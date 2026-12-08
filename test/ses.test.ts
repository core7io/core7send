import { describe, expect, it } from "vitest";
import { sesTransport } from "../src/core/transport.ts";
import { classifySendResponse, SesClient } from "../src/providers/ses.ts";

function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: Request[] = [];
  const impl = (async (input: RequestInfo | URL) => {
    calls.push(input as Request);
    return new Response(JSON.stringify(body), { status, headers });
  }) as typeof fetch;
  return { impl, calls };
}

const creds = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret", region: "eu-west-1" };
const connection = {
  accountId: "123456789012",
  region: "eu-west-1",
  credentialRef: "worker-secret:AWS_ACCESS_KEY_ID",
};
const target = {
  bindingId: "bnd_1",
  tenantName: "ten_01m3n1j8wv0rb2q3e6fnssdeeq",
  configurationSet: "core7send",
  ...connection,
};

describe("SES client", () => {
  it("signs a SendEmail call with the tenant, configuration set and message tags", async () => {
    const { impl, calls } = respond(200, { MessageId: "0100abc" });
    const ses = new SesClient({ ...creds, fetch: impl });
    const outcome = await sesTransport(ses, connection).send({
      messageId: "msg_1",
      projectId: "prj_1",
      tenantId: "ten_01m3n1j8wv0rb2q3e6fnssdeeq",
      sesTenant: target,
      from: "Site <hello@site.example>",
      to: "visitor@example.org",
      replyTo: ["owner@site.example"],
      subject: "Hi",
      text: "Hello",
      headers: [["X-Site", "a"]],
      tags: [["kind", "contact"]],
    });
    expect(outcome).toEqual({ kind: "accepted", providerMessageId: "0100abc" });
    const request = calls[0];
    if (!request) throw new Error("no request");
    expect(request.url).toBe("https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails");
    expect(request.headers.get("authorization")).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/ses\/aws4_request/,
    );
    const body = (await request.json()) as Record<string, unknown>;
    expect(body.ConfigurationSetName).toBe("core7send");
    expect(body.TenantName).toBe("ten_01m3n1j8wv0rb2q3e6fnssdeeq");
    expect(body.EmailTags).toEqual([
      { Name: "c7s_msg", Value: "msg_1" },
      { Name: "c7s_project", Value: "prj_1" },
      { Name: "c7s_tenant", Value: "ten_01m3n1j8wv0rb2q3e6fnssdeeq" },
      { Name: "kind", Value: "contact" },
    ]);
    expect(body.Destination).toEqual({ ToAddresses: ["visitor@example.org"] });
    expect(body.ReplyToAddresses).toEqual(["owner@site.example"]);
  });

  it("never calls SES for a message without a tenant binding", async () => {
    const { impl, calls } = respond(200, { MessageId: "0100abc" });
    const ses = new SesClient({ ...creds, fetch: impl });
    const message = {
      messageId: "msg_1",
      projectId: "prj_1",
      tenantId: "ten_01m3n1j8wv0rb2q3e6fnssdeeq",
      from: "hello@site.example",
      to: "visitor@example.org",
      replyTo: [],
      subject: "Hi",
      text: "Hello",
      headers: [],
      tags: [],
    };
    // Held, not failed: mail accepted before the deployment sent waits for its deadline.
    expect(await sesTransport(ses, connection).send(message)).toEqual({
      kind: "not_accepted",
      code: "tenant_binding_missing",
      retryable: true,
      hold: "binding_missing",
    });
    // A binding for another account or region holds the tenant instead of sending there.
    for (const other of [{ accountId: "999999999999" }, { region: "us-west-2" }]) {
      expect(
        await sesTransport(ses, connection).send({
          ...message,
          sesTenant: { ...target, ...other },
        }),
      ).toMatchObject({ kind: "not_accepted", hold: "binding_mismatch" });
    }
    expect(calls).toHaveLength(0);
  });

  it("makes exactly one request, even when SES fails", async () => {
    const { impl, calls } = respond(
      500,
      { message: "boom" },
      { "x-amzn-errortype": "InternalFailure:http://x" },
    );
    const ses = new SesClient({ ...creds, fetch: impl });
    const outcome = await ses.sendEmail({} as never);
    expect(outcome).toEqual({ kind: "unknown", code: "internal_failure" });
    expect(calls).toHaveLength(1);
  });

  it("classifies network failures and timeouts as unknown", async () => {
    const failing = new SesClient({
      ...creds,
      fetch: (async () => {
        throw new TypeError("network");
      }) as typeof fetch,
    });
    expect(await failing.sendEmail({} as never)).toEqual({
      kind: "unknown",
      code: "network_error",
    });
    const slow = new SesClient({
      ...creds,
      timeoutMs: 5,
      fetch: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        })) as typeof fetch,
    });
    expect(await slow.sendEmail({} as never)).toEqual({ kind: "unknown", code: "timeout" });
  });

  it("classifies SES errors by whether SES could have accepted the message", () => {
    const at = (status: number, errorType: string) =>
      classifySendResponse({ status, body: {}, errorType, errorMessage: null });
    expect(at(429, "TooManyRequestsException")).toMatchObject({
      kind: "not_accepted",
      retryable: true,
    });
    expect(at(400, "SendingPausedException")).toMatchObject({
      kind: "not_accepted",
      retryable: true,
    });
    expect(at(403, "AccessDeniedException")).toMatchObject({
      kind: "not_accepted",
      retryable: true,
    });
    expect(at(400, "MessageRejected")).toEqual({
      kind: "not_accepted",
      code: "message_rejected",
      retryable: false,
    });
    expect(at(400, "MailFromDomainNotVerifiedException")).toMatchObject({
      kind: "not_accepted",
      retryable: false,
    });
    expect(at(503, "ServiceUnavailable")).toEqual({ kind: "unknown", code: "service_unavailable" });
    expect(
      classifySendResponse({ status: 200, body: {}, errorType: null, errorMessage: null }),
    ).toEqual({
      kind: "unknown",
      code: "missing_message_id",
    });
  });

  it("holds the tenant when a tenanted send is refused because of the tenant", () => {
    const tenanted = (status: number, errorType: string, errorMessage: string | null = null) =>
      classifySendResponse({ status, body: {}, errorType, errorMessage }, { tenanted: true });
    expect(tenanted(400, "SendingPausedException")).toMatchObject({
      kind: "not_accepted",
      hold: "sending_paused",
    });
    expect(tenanted(404, "NotFoundException")).toMatchObject({
      kind: "not_accepted",
      hold: "tenant_resource_missing",
    });
    expect(
      tenanted(400, "BadRequestException", "Identity is not associated with the tenant"),
    ).toMatchObject({ kind: "not_accepted", hold: "not_associated" });
    // Other bad requests still fail the message, and 5xx stays uncertain.
    expect(tenanted(400, "BadRequestException", "Missing final '@domain'")).toEqual({
      kind: "not_accepted",
      code: "bad_request",
      retryable: false,
    });
    expect(tenanted(500, "InternalFailure")).toEqual({ kind: "unknown", code: "internal_failure" });
    // Without a tenant, a paused account is retried as before.
    expect(
      classifySendResponse({
        status: 400,
        body: {},
        errorType: "SendingPausedException",
        errorMessage: null,
      }),
    ).not.toHaveProperty("hold");
  });
});
