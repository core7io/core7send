import type { PluginContext } from "emdash";
import type { EmailDeliverEvent } from "emdash/plugin";
import { describe, expect, it } from "vitest";
import { core7sendEmail, createCore7SendDeliver, createPlugin } from "../src/emdash.js";

function context(settings: Record<string, string> = { token: "c7s.tok.secret" }) {
  const logs: Array<[string, unknown]> = [];
  const ctx = {
    settings: { get: async (key: string) => settings[key] ?? null },
    log: { info: (message: string, data: unknown) => logs.push([message, data]) },
  } as unknown as PluginContext;
  return { ctx, logs };
}

function event(
  overrides: Partial<EmailDeliverEvent["message"]> = {},
  source = "system",
): EmailDeliverEvent {
  return {
    source,
    message: {
      to: "editor@example.org",
      subject: "Sign in",
      text: "Your link: https://site/x",
      html: "<a>link</a>",
      ...overrides,
    },
  };
}

type Reply = Response | Error | ((key: string) => Response);

function recorder(...responses: Reply[]) {
  const calls: Array<{ url: string; body: Record<string, unknown>; key: string | null }> = [];
  const fetch = async (url: string, init: RequestInit) => {
    const key = new Headers(init.headers).get("idempotency-key");
    calls.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown>, key });
    const next = responses.shift();
    if (!next) throw new Error("no response");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(key ?? "") : next;
  };
  return { calls, fetch };
}

/** core7send's acceptance of whatever key was sent. */
const ok =
  (status = "queued") =>
  (key: string) =>
    new Response(
      JSON.stringify({
        id: "msg_1",
        idempotency_key: key,
        status,
        delivery: null,
        test: false,
        created_at: "2026-10-02T00:00:00.000Z",
        sent_at: null,
        not_after: "2026-10-03T00:00:00.000Z",
        provider_message_id: null,
        error: null,
      }),
      { status: 202 },
    );

/** core7send's refusal, in its complete error envelope. */
const refusal = (status: number, code: string) =>
  new Response(
    JSON.stringify({ error: { code, message: code, request_id: "req_r", retryable: false } }),
    { status },
  );

const config = { url: "https://send.example", from: { email: "hello@site.example", name: "Site" } };

describe("EmDash provider", () => {
  it("sends auth mail as sensitive, tagged with its source", async () => {
    const { calls, fetch } = recorder(ok());
    const { ctx, logs } = context();
    await createCore7SendDeliver(config, { fetch, newKey: () => "emdash-key" })(event(), ctx);
    expect(calls[0]?.url).toBe("https://send.example/v1/messages");
    expect(calls[0]?.key).toBe("emdash-key");
    expect(calls[0]?.body).toEqual({
      from: '"Site" <hello@site.example>',
      to: "editor@example.org",
      subject: "Sign in",
      text: "Your link: https://site/x",
      html: "<a>link</a>",
      sensitive: true,
      tags: { emdash_source: "system" },
    });
    expect(JSON.stringify(logs)).not.toContain("editor@example.org");
  });

  it("retries once with the same key when core7send is unreachable", async () => {
    const { calls, fetch } = recorder(new TypeError("offline"), ok());
    await createCore7SendDeliver(config, { fetch })(event({}, "emdash-comments"), context().ctx);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.key).toBe(calls[1]?.key);
    expect(calls[0]?.body.sensitive).toBe(false);
  });

  it("falls back to the environment token and fails clearly without one", async () => {
    const { fetch } = recorder(ok());
    await createCore7SendDeliver(config, { fetch, readEnv: () => "c7s.env.token" })(
      event(),
      context({}).ctx,
    );
    await expect(
      createCore7SendDeliver(config, { fetch, readEnv: () => undefined })(event(), context({}).ctx),
    ).rejects.toThrow(/no core7send token/);
  });

  it("keeps a lost answer unconfirmed when the retry is refused, and settles it on a replay", async () => {
    // The first request committed and its answer was lost; the token was revoked or expired
    // before the retry, which core7send refused. That refusal says nothing of the first request.
    for (const code of ["token_revoked", "token_expired"]) {
      const { calls, fetch } = recorder(new TypeError("other side closed"), refusal(401, code));
      const sent = createCore7SendDeliver(config, { fetch })(event(), context().ctx);
      await expect(sent).rejects.toThrow(/could not confirm .* may still be sent/);
      await expect(sent).rejects.toThrow(new RegExp(`refused the retry \\(${code}`));
      await expect(sent).rejects.not.toThrow(/did not accept/);
      expect(calls).toHaveLength(2);
      expect(calls[0]?.key).toBe(calls[1]?.key);
    }

    const replayed = (key: string) => {
      const answer = ok()(key);
      return new Response(answer.body, { status: 200 });
    };
    const { calls, fetch } = recorder(new TypeError("other side closed"), replayed);
    const { ctx, logs } = context();
    await createCore7SendDeliver(config, { fetch })(event(), ctx);
    expect(calls).toHaveLength(2);
    expect(logs).toEqual([
      ["email accepted by core7send", expect.objectContaining({ id: "msg_1" })],
    ]);
  });

  it("says an unconfirmed send may still go out", async () => {
    const { fetch } = recorder(new TypeError("offline"), new TypeError("offline"));
    await expect(createCore7SendDeliver(config, { fetch })(event(), context().ctx)).rejects.toThrow(
      /could not confirm .* may still be sent/,
    );
  });

  it("surfaces refusals, suppression, and unsupported cc as errors", async () => {
    const refused = refusal(422, "domain_not_verified");
    const deliver = (fetch: ReturnType<typeof recorder>["fetch"]) =>
      createCore7SendDeliver(config, { fetch });
    await expect(deliver(recorder(refused).fetch)(event(), context().ctx)).rejects.toThrow(
      /domain_not_verified/,
    );
    await expect(deliver(recorder(ok("suppressed")).fetch)(event(), context().ctx)).rejects.toThrow(
      /suppressed/,
    );
    await expect(
      deliver(recorder(ok()).fetch)(event({ cc: ["x@y.example"] }), context().ctx),
    ).rejects.toThrow(/cc/);
  });

  it("registers as EmDash's exclusive email transport", () => {
    const plugin = createPlugin(config);
    expect(plugin.id).toBe("core7send-email");
    expect(plugin.capabilities).toEqual(
      expect.arrayContaining(["hooks.email-transport:register", "network:request"]),
    );
    expect(plugin.allowedHosts).toEqual(["send.example"]);
    const hook = (plugin.hooks as Record<string, { exclusive?: boolean }>)["email:deliver"];
    expect(hook?.exclusive).toBe(true);

    const descriptor = core7sendEmail(config);
    expect(descriptor).toMatchObject({
      entrypoint: "@core7send/client/emdash",
      format: "native",
      options: config,
    });
    expect(() => core7sendEmail({ ...config, url: "http://send.example" })).toThrow(/https/);
  });
});
