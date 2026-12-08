import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { acceptMessage } from "../src/core/accept.ts";
import { registerDomain } from "../src/core/domains.ts";
import type { ApiError } from "../src/core/errors.ts";
import { issueToken, type TokenGrants } from "../src/core/tokens.ts";
import { randomSecret, sha256Hex } from "../src/shared/crypto.ts";
import { newId } from "../src/shared/ids.ts";
import { call, json, seed, sendBody } from "./helpers.ts";

type ErrorJson = { error: { code: string; request_id: string; retryable: boolean } };

async function addDomain(projectId: string, verified = true): Promise<string> {
  const name = `extra-${crypto.randomUUID().slice(0, 8)}.example`;
  await registerDomain(env.DB, { projectId, name, mailFromDomain: `bounce.${name}` }, Date.now());
  if (verified) {
    await env.DB.prepare("UPDATE domains SET status = 'verified' WHERE name = ?").bind(name).run();
  }
  return name;
}

async function token(projectId: string, grants: Partial<TokenGrants>) {
  return (await issueToken(env.DB, { projectId, label: "t", mode: "live", grants }, Date.now()))
    .token;
}

function send(tokenValue: string, key: string, body: unknown) {
  return call("/v1/messages", {
    method: "POST",
    token: tokenValue,
    headers: { "idempotency-key": key },
    body: JSON.stringify(body),
  });
}

function find(tokenValue: string, key: string) {
  return call("/v1/messages", { token: tokenValue, headers: { "idempotency-key": key } });
}

async function code(response: Response): Promise<string> {
  return (await json<ErrorJson>(response)).error.code;
}

async function sentBy(tokenId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE token_id = ?")
    .bind(tokenId)
    .first<{ n: number }>();
  return row?.n ?? -1;
}

/** The local D1, with the acceptance INSERT held back by `ms`, as a slow database would. */
function slowInsert(ms: number): D1Database {
  const db = env.DB;
  return {
    batch: (statements: D1PreparedStatement[]) => db.batch(statements),
    prepare(sql: string) {
      const statement = db.prepare(sql);
      if (!sql.trimStart().startsWith("INSERT INTO messages")) return statement;
      return {
        bind: (...values: unknown[]) => {
          const bound = statement.bind(...values);
          return {
            first: async () => {
              await new Promise((resolve) => setTimeout(resolve, ms));
              return bound.first();
            },
          };
        },
      };
    },
  } as unknown as D1Database;
}

describe("scopes", () => {
  it("gives each operation exactly the scope it declares", async () => {
    const s = await seed();
    const sendOnly = await token(s.projectId, { scopes: ["messages:send"] });
    const readOnly = await token(s.projectId, { scopes: ["messages:read"] });
    const domainsOnly = await token(s.projectId, { scopes: ["domains:read"] });

    const sent = await send(sendOnly, "k1", sendBody(s.domain));
    expect(sent.status).toBe(202);
    const { id } = await json<{ id: string }>(sent);

    const refused = await send(readOnly, "k2", sendBody(s.domain));
    expect(refused.status).toBe(403);
    expect(await code(refused)).toBe("insufficient_scope");
    expect(await code(await send(domainsOnly, "k3", sendBody(s.domain)))).toBe(
      "insufficient_scope",
    );

    expect((await call(`/v1/messages/${id}`, { token: readOnly })).status).toBe(200);
    expect((await find(readOnly, "k1")).status).toBe(200);
    expect((await call(`/v1/messages/${id}`, { token: sendOnly })).status).toBe(403);
    expect((await call(`/v1/messages/${id}`, { token: domainsOnly })).status).toBe(403);

    expect((await call("/v1/domains", { token: domainsOnly })).status).toBe(200);
    expect((await call("/v1/domains", { token: readOnly })).status).toBe(403);
  });

  it("keeps every grant on a token issued before scopes existed", async () => {
    const s = await seed();
    // A token as migration 0004 finds it: a row with only the columns 0001 created.
    const id = newId("tok");
    const secret = randomSecret(32);
    await env.DB.prepare(
      `INSERT INTO tokens (id, tenant_id, project_id, secret_sha256, label, mode, created_at)
       VALUES (?, ?, ?, ?, 'legacy', 'live', ?)`,
    )
      .bind(id, s.tenantId, s.projectId, await sha256Hex(secret), Date.now())
      .run();
    const legacy = `c7s.${id}.${secret}`;
    const stored = await env.DB.prepare(
      "SELECT scopes, allowed_domains, daily_limit, expires_at FROM tokens WHERE id = ?",
    )
      .bind(id)
      .first();
    expect(stored).toEqual({
      scopes: "messages:send messages:read domains:read",
      allowed_domains: null,
      daily_limit: null,
      expires_at: null,
    });
    const other = await addDomain(s.projectId);
    const sent = await send(legacy, "legacy-1", sendBody(other));
    expect(sent.status).toBe(202);
    const { id: messageId } = await json<{ id: string }>(sent);
    expect((await call(`/v1/messages/${messageId}`, { token: legacy })).status).toBe(200);
    expect((await call("/v1/domains", { token: legacy })).status).toBe(200);
  });
});

describe("domain grants", () => {
  it("sends, replays and reads only within the token's domains", async () => {
    const s = await seed();
    const other = await addDomain(s.projectId);
    const narrow = await token(s.projectId, { allowedDomains: [s.domain] });

    expect((await send(narrow, "a", sendBody(s.domain))).status).toBe(202);
    const outside = await send(narrow, "b", sendBody(other));
    expect(outside.status).toBe(422);
    expect(await code(outside)).toBe("domain_not_permitted");

    // The project's full token sends from the other domain; the narrow token can neither replay
    // that send nor read it, by id or by key.
    const full = await send(s.token, "c", sendBody(other));
    const { id } = await json<{ id: string }>(full);
    expect(await code(await send(narrow, "c", sendBody(other)))).toBe("domain_not_permitted");
    expect((await call(`/v1/messages/${id}`, { token: narrow })).status).toBe(404);
    expect(await json(await find(narrow, "c"))).toEqual({
      messages: [],
    });

    const domains = await json<{ domains: Array<{ name: string }> }>(
      await call("/v1/domains", { token: narrow }),
    );
    expect(domains.domains.map((d) => d.name)).toEqual([s.domain]);
  });

  it("refuses to issue a grant for a domain outside the project", async () => {
    const s = await seed();
    const elsewhere = await seed();
    const response = await call("/admin/tokens", {
      method: "POST",
      admin: true,
      body: JSON.stringify({ project_id: s.projectId, allowed_domains: [elsewhere.domain] }),
    });
    expect(response.status).toBe(400);
    expect(await code(response)).toBe("invalid_request");
  });
});

describe("revocation and expiry", () => {
  it("tells revoked from unknown only to the token's holder", async () => {
    const s = await seed();
    await call(`/admin/tokens/${s.principal.tokenId}`, { method: "DELETE", admin: true });
    expect(await code(await send(s.token, "x", sendBody(s.domain)))).toBe("token_revoked");
    const guessed = `${s.token.slice(0, s.token.lastIndexOf(".") + 1)}${"A".repeat(43)}`;
    expect(await code(await send(guessed, "x", sendBody(s.domain)))).toBe("unauthorized");
  });

  it("refuses an expired token", async () => {
    const s = await seed();
    await env.DB.prepare("UPDATE tokens SET expires_at = ? WHERE id = ?")
      .bind(Date.now() - 1, s.principal.tokenId)
      .run();
    const response = await send(s.token, "x", sendBody(s.domain));
    expect(response.status).toBe(401);
    expect(await code(response)).toBe("token_expired");
    expect((await call("/v1/domains", { token: s.token })).status).toBe(401);
  });

  it("refuses at the INSERT a token revoked after it was authenticated", async () => {
    const s = await seed();
    const principal = s.principal;
    await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
      .bind(Date.now(), principal.tokenId)
      .run();
    const revoked = await acceptMessage(env.DB, principal, "r", sendBody(s.domain), Date.now())
      .then(() => null)
      .catch((e: ApiError) => e);
    expect(revoked?.code).toBe("token_revoked");
    expect(await sentBy(principal.tokenId)).toBe(0);
  });

  it("refuses a token that expires while its message is being accepted", async () => {
    // Valid when acceptance starts, as authentication found it; expired by the time the INSERT
    // runs, because the database was slow.
    const s = await seed();
    const started = Date.now();
    await env.DB.prepare("UPDATE tokens SET expires_at = ? WHERE id = ?")
      .bind(started + 150, s.principal.tokenId)
      .run();
    const expired = await acceptMessage(
      slowInsert(400),
      s.principal,
      "late",
      sendBody(s.domain),
      started,
    )
      .then(() => null)
      .catch((e: ApiError) => e);
    expect(Date.now()).toBeGreaterThan(started + 150);
    expect(expired?.code).toBe("token_expired");
    expect(await sentBy(s.principal.tokenId)).toBe(0);

    // The same delay with a token still valid when the INSERT runs commits: the delay alone
    // refuses nothing.
    const t = await seed();
    await env.DB.prepare("UPDATE tokens SET expires_at = ? WHERE id = ?")
      .bind(Date.now() + 60_000, t.principal.tokenId)
      .run();
    const accepted = await acceptMessage(
      slowInsert(400),
      t.principal,
      "late",
      sendBody(t.domain),
      Date.now(),
    );
    expect(accepted.created).toBe(true);
  });

  it("issues expiring tokens and lists their grants and use without the secret", async () => {
    const s = await seed();
    const expires = new Date(Date.now() + 3_600_000).toISOString();
    const issued = await call("/admin/tokens", {
      method: "POST",
      admin: true,
      body: JSON.stringify({
        project_id: s.projectId,
        label: "agent",
        scopes: ["messages:send", "messages:read"],
        allowed_domains: [s.domain.toUpperCase()],
        daily_limit: 25,
        expires_at: expires,
      }),
    });
    expect(issued.status).toBe(201);
    const created = await json<{ token: string; id: string }>(issued);
    expect(await send(created.token, "one", sendBody(s.domain)).then((r) => r.status)).toBe(202);

    const past = await call("/admin/tokens", {
      method: "POST",
      admin: true,
      body: JSON.stringify({ project_id: s.projectId, expires_at: "2020-01-01T00:00:00Z" }),
    });
    expect(past.status).toBe(400);

    const listed = await call(`/admin/tokens?project_id=${s.projectId}`, { admin: true });
    const text = await listed.text();
    expect(text).not.toContain(created.token.split(".")[2]);
    expect(text).not.toContain("secret_sha256");
    const tokens = (JSON.parse(text) as { tokens: Array<Record<string, unknown>> }).tokens;
    expect(tokens.find((t) => t.id === created.id)).toMatchObject({
      label: "agent",
      state: "active",
      scopes: ["messages:send", "messages:read"],
      allowed_domains: [s.domain],
      daily_limit: 25,
      expires_at: expires,
      used_last_24h: 1,
    });
  });
});

describe("daily caps", () => {
  it("holds a token's cap exactly under concurrent sends", async () => {
    const s = await seed();
    const capped = await token(s.projectId, { dailyLimit: 5 });
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) => send(capped, `burst-${i}`, sendBody(s.domain))),
    );
    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((st) => st === 202)).toHaveLength(5);
    expect(statuses.filter((st) => st === 429)).toHaveLength(15);
    const refused = responses.find((r) => r.status === 429) as Response;
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(86_000);
    const body = await json<ErrorJson>(refused);
    expect(body.error).toMatchObject({ code: "token_daily_limit_exceeded", retryable: true });
  });

  it("holds the project's limit across tokens under concurrent sends", async () => {
    const s = await seed({ dailyLimit: 4 });
    const second = await token(s.projectId, {});
    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        send(i % 2 ? second : s.token, `p-${i}`, sendBody(s.domain)),
      ),
    );
    expect(responses.filter((r) => r.status === 202)).toHaveLength(4);
    const codes = await Promise.all(responses.filter((r) => r.status === 429).map(code));
    expect(new Set(codes)).toEqual(new Set(["daily_limit_exceeded"]));
  });

  it("never spends quota on a replay, even at the cap or under concurrency", async () => {
    const s = await seed();
    const capped = await token(s.projectId, { dailyLimit: 1 });
    const racing = await Promise.all(
      Array.from({ length: 8 }, () => send(capped, "same", sendBody(s.domain))),
    );
    const ids = await Promise.all(racing.map((r) => json<{ id: string }>(r).then((b) => b.id)));
    expect(new Set(ids).size).toBe(1);
    expect(racing.filter((r) => r.status === 202)).toHaveLength(1);
    expect(racing.filter((r) => r.status === 200)).toHaveLength(7);

    expect((await send(capped, "same", sendBody(s.domain))).status).toBe(200);
    expect(await code(await send(capped, "next", sendBody(s.domain)))).toBe(
      "token_daily_limit_exceeded",
    );
    // A changed request under the same key still conflicts at the cap.
    expect(await code(await send(capped, "same", sendBody(s.domain, { subject: "x" })))).toBe(
      "idempotency_conflict",
    );
  });
});

describe("tenant and project isolation", () => {
  it("keeps messages, keys and domains inside the token's project", async () => {
    const a = await seed();
    const b = await seed();
    const sentA = await json<{ id: string }>(await send(a.token, "shared-key", sendBody(a.domain)));
    const sentB = await json<{ id: string }>(await send(b.token, "shared-key", sendBody(b.domain)));
    expect(sentA.id).not.toBe(sentB.id);

    expect((await call(`/v1/messages/${sentA.id}`, { token: b.token })).status).toBe(404);
    const foundByB = await json<{ messages: Array<{ id: string }> }>(
      await find(b.token, "shared-key"),
    );
    expect(foundByB.messages.map((m) => m.id)).toEqual([sentB.id]);
    expect(await code(await send(b.token, "k", sendBody(a.domain)))).toBe("domain_not_allowed");
    const domains = await json<{ domains: Array<{ name: string }> }>(
      await call("/v1/domains", { token: b.token }),
    );
    expect(domains.domains.map((d) => d.name)).toEqual([b.domain]);
  });

  it("refuses forged tenant and project fields instead of ignoring them", async () => {
    const a = await seed();
    const b = await seed();
    for (const forged of [{ tenant_id: b.tenantId }, { project_id: b.projectId }]) {
      const response = await send(a.token, crypto.randomUUID(), sendBody(a.domain, forged));
      expect(response.status).toBe(400);
      expect(await code(response)).toBe("invalid_request");
    }
    // Query parameters name nothing either: the token alone decides the project.
    const sent = await json<{ id: string }>(await send(b.token, "q", sendBody(b.domain)));
    const viaQuery = await call(`/v1/messages/${sent.id}?project_id=${b.projectId}`, {
      token: a.token,
    });
    expect(viaQuery.status).toBe(404);
  });
});

describe("lookup by idempotency key", () => {
  it("finds the message for a key, or none, and requires the key", async () => {
    const s = await seed();
    const sent = await json<{ id: string }>(await send(s.token, "order-7", sendBody(s.domain)));
    const found = await json<{ messages: Array<{ id: string; idempotency_key: string }> }>(
      await find(s.token, "order-7"),
    );
    expect(found.messages).toEqual([
      expect.objectContaining({ id: sent.id, idempotency_key: "order-7" }),
    ]);
    expect(await json(await find(s.token, "never-used"))).toEqual({ messages: [] });
    expect(await code(await call("/v1/messages", { token: s.token }))).toBe(
      "idempotency_key_required",
    );
  });
});
