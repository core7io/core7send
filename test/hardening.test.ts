import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptMessage } from "../src/core/accept.ts";
import { dispatchMessage } from "../src/core/dispatch.ts";
import { captureTransport } from "../src/core/transport.ts";
import { deliverDueWebhooks, resealWebhookSecrets } from "../src/core/webhooks.ts";
import {
  type AccessConfig,
  AccessError,
  clearAccessKeyCache,
  verifyAccessJwt,
} from "../src/http/access.ts";
import { base64UrlEncode } from "../src/shared/crypto.ts";
import { isBlockedIpv6, webhookUrlProblem } from "../src/shared/netguard.ts";
import { isSealed, keyId, openSecret, sealSecret } from "../src/shared/secretbox.ts";
import { call, json, seed, sendBody, webhookKeys } from "./helpers.ts";

const OTHER_KEY = "HyAhIiMkJSYnKCkqKywtLi8wMTIzNDU2Nzg5Ojs8PT4=";

describe("webhook secrets at rest", () => {
  it("stores the secret sealed and shows it only once", async () => {
    const s = await seed({ webhookUrl: "https://site.example/hooks" });
    const row = await env.DB.prepare("SELECT webhook_secret FROM projects WHERE id = ?")
      .bind(s.projectId)
      .first<{ webhook_secret: string }>();
    expect(s.webhookSecret).toMatch(/^whsec_/);
    expect(row?.webhook_secret).not.toContain(s.webhookSecret ?? "missing");
    expect(isSealed(row?.webhook_secret ?? "")).toBe(true);
    const view = await json<Record<string, unknown>>(
      await call(`/admin/projects?tenant_id=${s.tenantId}`, { admin: true }),
    );
    expect(JSON.stringify(view)).not.toContain("whsec_");
  });

  it("binds a sealed secret to its project and its key", async () => {
    const keys = { current: env.WEBHOOK_SECRET_KEY };
    const sealed = await sealSecret("whsec_example", keys, "webhook-secret:prj_a");
    expect(await openSecret(sealed, keys, "webhook-secret:prj_a")).toBe("whsec_example");
    await expect(openSecret(sealed, keys, "webhook-secret:prj_b")).rejects.toThrow();
    await expect(
      openSecret(sealed, { current: OTHER_KEY }, "webhook-secret:prj_a"),
    ).rejects.toThrow(/No configured key/);
    // After a rotation, the previous key still opens what it sealed.
    expect(
      await openSecret(
        sealed,
        { current: OTHER_KEY, previous: keys.current },
        "webhook-secret:prj_a",
      ),
    ).toBe("whsec_example");
  });

  it("refuses to set a webhook when no key is configured", async () => {
    const s = await seed();
    const response = await call(`/admin/projects/${s.projectId}`, {
      method: "PATCH",
      admin: true,
      body: JSON.stringify({ webhook_url: "https://site.example/hooks" }),
      env: { WEBHOOK_SECRET_KEY: "" },
    });
    expect(response.status).toBe(503);
    expect((await json<{ error: { code: string } }>(response)).error.code).toBe(
      "webhook_key_missing",
    );
  });

  it("reseals plaintext and previous-key secrets under the current key", async () => {
    const legacy = await seed({ webhookUrl: "https://legacy.example/hooks" });
    await env.DB.prepare("UPDATE projects SET webhook_secret = 'whsec_AAAA' WHERE id = ?")
      .bind(legacy.projectId)
      .run();
    const rotated = { current: OTHER_KEY, previous: env.WEBHOOK_SECRET_KEY };
    expect(await resealWebhookSecrets(env.DB, rotated, 500)).toBeGreaterThanOrEqual(2);
    const prefix = `c7s1.${await keyId(OTHER_KEY)}.`;
    const { results } = await env.DB.prepare(
      "SELECT id, webhook_secret FROM projects WHERE webhook_secret IS NOT NULL",
    ).all<{ id: string; webhook_secret: string }>();
    for (const row of results) expect(row.webhook_secret.startsWith(prefix)).toBe(true);
    const opened = await openSecret(
      results.find((r) => r.id === legacy.projectId)?.webhook_secret ?? "",
      { current: OTHER_KEY },
      `webhook-secret:${legacy.projectId}`,
    );
    expect(opened).toBe("whsec_AAAA");
    // Put the test key back for the other tests in this file.
    await resealWebhookSecrets(
      env.DB,
      { current: env.WEBHOOK_SECRET_KEY, previous: OTHER_KEY },
      500,
    );
  });
});

describe("webhook URLs", () => {
  it("refuses private, loopback, link-local and local-network targets", () => {
    const refused = [
      "http://site.example/hooks",
      "https://user:pass@site.example/hooks",
      "https://127.0.0.1/hooks",
      "https://2130706433/hooks",
      "https://0x7f.1/hooks",
      "https://10.1.2.3/hooks",
      "https://172.20.0.1/hooks",
      "https://192.168.1.10/hooks",
      "https://100.100.100.100/hooks",
      "https://169.254.169.254/latest/meta-data",
      "https://0.0.0.0/hooks",
      "https://[::1]/hooks",
      "https://[fe80::1]/hooks",
      "https://[fd00::1]/hooks",
      "https://[::ffff:10.0.0.1]/hooks",
      "https://[::ffff:8.8.8.8]/hooks",
      "https://localhost/hooks",
      "https://api.localhost/hooks",
      "https://printer.local/hooks",
      "https://service.internal/hooks",
      "https://router.home.arpa/hooks",
      "https://intranet/hooks",
    ];
    for (const url of refused) expect(webhookUrlProblem(url), url).not.toBeNull();
    for (const url of [
      "https://site.example/hooks",
      "https://site.example:443/hooks",
      "https://8.8.8.8/hooks",
      "https://[2606:4700::1111]/hooks",
    ]) {
      expect(webhookUrlProblem(url), url).toBeNull();
    }
    expect(isBlockedIpv6("64:ff9b::a00:1")).toBe(true);
    expect(isBlockedIpv6("not-an-address")).toBe(true);
  });

  it("refuses IPv6 ranges that embed an IPv4 address, whatever that address is", () => {
    for (const url of [
      "https://[2001::1]/hooks", // Teredo 2001::/32
      "https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/hooks", // Teredo, public server and client
      "https://[2002:808:808::1]/hooks", // 6to4 2002::/16
      "https://[64:ff9b::808:808]/hooks", // NAT64 64:ff9b::/96 to 8.8.8.8
      "https://[64:ff9b:1::808:808]/hooks", // local-use NAT64 64:ff9b:1::/48
      "https://[::ffff:8.8.8.8]/hooks", // IPv4-mapped
      "https://[::8.8.8.8]/hooks", // IPv4-compatible, deprecated
      "https://[2001:2::1]/hooks", // benchmarking 2001:2::/48
    ]) {
      expect(webhookUrlProblem(url), url).not.toBeNull();
    }
    // Neighbours that are ordinary global unicast stay allowed.
    for (const url of ["https://[2001:4860:4860::8888]/hooks", "https://[2001:db9::1]/hooks"]) {
      expect(webhookUrlProblem(url), url).toBeNull();
    }
  });

  it("allows only port 443 unless more ports are configured", async () => {
    for (const url of [
      "https://hooks.example.org:8443/core7send",
      "https://site.example:6379/hooks",
      "https://site.example:80/hooks",
      "https://8.8.8.8:22/hooks",
    ]) {
      expect(webhookUrlProblem(url), url).not.toBeNull();
    }
    expect(
      webhookUrlProblem("https://hooks.example.org:8443/core7send", { ports: [8443] }),
    ).toBeNull();
    expect(webhookUrlProblem("https://site.example:6379/hooks", { ports: [8443] })).not.toBeNull();

    const s = await seed();
    const patch = (env?: Record<string, string>) =>
      call(`/admin/projects/${s.projectId}`, {
        method: "PATCH",
        admin: true,
        body: JSON.stringify({ webhook_url: "https://hooks.example.org:8443/core7send" }),
        ...(env ? { env } : {}),
      });
    expect((await patch()).status).toBe(400);
    expect((await patch({ WEBHOOK_PORTS: "8443" })).status).toBe(200);
  });

  it("refuses a private webhook URL through the operator API", async () => {
    const s = await seed();
    const response = await call(`/admin/projects/${s.projectId}`, {
      method: "PATCH",
      admin: true,
      body: JSON.stringify({ webhook_url: "https://169.254.169.254/hooks" }),
    });
    expect(response.status).toBe(400);
  });

  async function pendingDelivery(url: string) {
    const s = await seed({ webhookUrl: "https://site.example/hooks" });
    const { row } = await acceptMessage(env.DB, s.principal, "k", sendBody(s.domain), Date.now());
    await dispatchMessage({ db: env.DB, live: captureTransport, now: Date.now }, row.id);
    // A URL stored before the rules existed, or written around them.
    await env.DB.prepare("UPDATE projects SET webhook_url = ? WHERE id = ?")
      .bind(url, s.projectId)
      .run();
    return s;
  }

  async function deliveries(projectId: string) {
    const { results } = await env.DB.prepare(
      "SELECT state, last_status, last_error, attempts FROM webhook_deliveries WHERE project_id = ?",
    )
      .bind(projectId)
      .all();
    return results;
  }

  it("never sends to a stored URL that breaks the rules", async () => {
    const s = await pendingDelivery("https://10.0.0.5/hooks");
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response("ok");
    }) as typeof fetch;
    await deliverDueWebhooks(env.DB, Date.now(), fetchImpl, webhookKeys, 500);
    expect(calls.filter((u) => u.includes("10.0.0.5"))).toEqual([]);
    expect(await deliveries(s.projectId)).toEqual([
      { state: "failed", last_status: null, last_error: "url_refused", attempts: 0 },
    ]);
  });

  it("never sends to a stored URL on a port that isn't allowed", async () => {
    const s = await pendingDelivery("https://site.example:6379/hooks");
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response("ok");
    }) as typeof fetch;
    await deliverDueWebhooks(env.DB, Date.now(), fetchImpl, webhookKeys, 500);
    expect(calls.filter((u) => u.includes(":6379"))).toEqual([]);
    expect(await deliveries(s.projectId)).toEqual([
      { state: "failed", last_status: null, last_error: "url_refused", attempts: 0 },
    ]);
  });

  it("stops at a redirect instead of following it", async () => {
    const s = await pendingDelivery("https://redirecting.example/hooks");
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));
      expect(init?.redirect).toBe("manual");
      return new Response(null, {
        status: 302,
        headers: { location: "https://169.254.169.254/latest/meta-data" },
      });
    }) as typeof fetch;
    await deliverDueWebhooks(env.DB, Date.now(), fetchImpl, webhookKeys, 500);
    expect(calls.filter((u) => u.includes("169.254"))).toEqual([]);
    expect(calls.filter((u) => u.includes("redirecting.example"))).toHaveLength(1);
    expect(await deliveries(s.projectId)).toEqual([
      { state: "failed", last_status: 302, last_error: "redirect_refused", attempts: 1 },
    ]);
  });
});

describe("Cloudflare Access for /admin", () => {
  const team = "core7-test.cloudflareaccess.com";
  const audience = "aud-0123456789abcdef";
  const config: AccessConfig = { teamDomain: team, audience, allowed: ["owner@example.com"] };

  afterEach(() => {
    vi.restoreAllMocks();
    clearAccessKeyCache();
  });

  async function keyPair(kid: string) {
    const pair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
    return { pair, jwk: { ...jwk, kid, alg: "RS256", use: "sig" } };
  }

  async function sign(
    key: CryptoKey,
    kid: string,
    claims: Record<string, unknown>,
    alg = "RS256",
  ): Promise<string> {
    const encode = (value: unknown) =>
      base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
    const input = `${encode({ alg, kid, typ: "JWT" })}.${encode(claims)}`;
    const signature = new Uint8Array(
      await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(input)),
    );
    return `${input}.${base64UrlEncode(signature)}`;
  }

  function claims(overrides: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: `https://${team}`,
      aud: [audience],
      email: "Owner@Example.com",
      iat: now,
      nbf: now,
      exp: now + 3600,
      ...overrides,
    };
  }

  function certs(...jwks: JsonWebKey[]) {
    return (async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(`https://${team}/cdn-cgi/access/certs`);
      return Response.json({ keys: jwks });
    }) as typeof fetch;
  }

  it("accepts a valid token for an allowed operator, and nothing else", async () => {
    const { pair, jwk } = await keyPair("k1");
    const other = await keyPair("k1");
    const fetchImpl = certs(jwk);
    const verify = (token: string) =>
      verifyAccessJwt(token, config, { fetch: fetchImpl, now: Date.now() });

    expect(await verify(await sign(pair.privateKey, "k1", claims()))).toEqual({
      identity: "owner@example.com",
    });
    const refused: Array<Promise<unknown>> = [
      verify(await sign(pair.privateKey, "k1", claims({ aud: ["another-app"] }))),
      verify(
        await sign(pair.privateKey, "k1", claims({ iss: "https://evil.cloudflareaccess.com" })),
      ),
      verify(
        await sign(pair.privateKey, "k1", claims({ exp: Math.floor(Date.now() / 1000) - 3600 })),
      ),
      verify(await sign(pair.privateKey, "k1", claims({ email: "stranger@example.com" }))),
      verify(await sign(other.pair.privateKey, "k1", claims())),
      verify(await sign(pair.privateKey, "k9", claims())),
      verify(await sign(pair.privateKey, "k1", claims(), "none")),
      verify("not.a.jwt"),
    ];
    for (const attempt of refused) await expect(attempt).rejects.toThrow();

    // A service token is identified by its client id.
    const service = await verifyAccessJwt(
      await sign(
        pair.privateKey,
        "k1",
        claims({ email: undefined, common_name: "cli-client-id.access" }),
      ),
      { ...config, allowed: ["cli-client-id.access"] },
      { fetch: fetchImpl, now: Date.now() },
    );
    expect(service.identity).toBe("cli-client-id.access");
  });

  it("refuses /admin when only some of the three Access settings are set", async () => {
    const all = {
      ACCESS_TEAM_DOMAIN: team,
      ACCESS_AUD: audience,
      ACCESS_ALLOWED: "owner@example.com",
    };
    const names = Object.keys(all) as Array<keyof typeof all>;
    // Every non-empty proper subset: one or two of the three.
    for (let mask = 1; mask < 7; mask++) {
      const partial = Object.fromEntries(
        names.filter((_, i) => mask & (1 << i)).map((n) => [n, all[n]]),
      );
      const response = await call("/admin/tenants", { admin: true, env: partial });
      expect(response.status, JSON.stringify(Object.keys(partial))).toBe(503);
      expect((await json<{ error: { code: string } }>(response)).error.code).toBe(
        "admin_access_misconfigured",
      );
    }
  });

  it("refuses a token whose signature isn't base64 with 403, not an error", async () => {
    const { pair, jwk } = await keyPair("k3");
    const valid = await sign(pair.privateKey, "k3", claims());
    const [header, payload] = valid.split(".");
    const token = `${header}.${payload}.not*base64!`;
    await expect(
      verifyAccessJwt(token, config, { fetch: certs(jwk), now: Date.now() }),
    ).rejects.toBeInstanceOf(AccessError);

    vi.spyOn(globalThis, "fetch").mockImplementation(certs(jwk));
    const response = await call("/admin/tenants", {
      admin: true,
      env: { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: audience, ACCESS_ALLOWED: "owner@example.com" },
      headers: { "cf-access-jwt-assertion": token },
    });
    expect(response.status).toBe(403);
    expect((await json<{ error: { code: string } }>(response)).error.code).toBe("access_denied");
  });

  it("requires the Access token as well as the admin token when configured", async () => {
    const { pair, jwk } = await keyPair("k2");
    vi.spyOn(globalThis, "fetch").mockImplementation(certs(jwk));
    const accessEnv = {
      ACCESS_TEAM_DOMAIN: team,
      ACCESS_AUD: audience,
      ACCESS_ALLOWED: "owner@example.com",
    };
    const token = await sign(pair.privateKey, "k2", claims());

    const withoutAccess = await call("/admin/tenants", { admin: true, env: accessEnv });
    expect(withoutAccess.status).toBe(403);
    const withoutAdmin = await call("/admin/tenants", {
      env: accessEnv,
      headers: { "cf-access-jwt-assertion": token },
    });
    expect(withoutAdmin.status).toBe(401);
    const both = await call("/admin/tenants", {
      admin: true,
      env: accessEnv,
      headers: { "cf-access-jwt-assertion": token },
    });
    expect(both.status).toBe(200);

    const half = await call("/admin/tenants", { admin: true, env: { ACCESS_AUD: audience } });
    expect(half.status).toBe(503);

    // Sites and SES events never go through Access.
    const s = await seed();
    const send = await call("/v1/messages", {
      method: "POST",
      token: s.token,
      env: accessEnv,
      headers: { "idempotency-key": "access-off-for-v1" },
      body: JSON.stringify(sendBody(s.domain)),
    });
    expect(send.status).toBe(202);
  });
});
