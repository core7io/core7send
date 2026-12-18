import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createProject } from "../src/core/admin.ts";
import {
  approveDomains,
  authenticateGrant,
  connectionString,
  issueSiteToken,
  removeDomains,
  revokeSiteToken,
} from "../src/core/connections.ts";
import { registerDomain } from "../src/core/domains.ts";
import type { Env } from "../src/env.ts";
import worker from "../src/worker.ts";
import { bind, call, json, seed, sendBody } from "./helpers.ts";

const ORIGIN = "https://core7send.test";

type ErrorJson = { error: { code: string; message: string } };
type GrantJson = {
  connection: string;
  id: string;
  origin: string;
  state: string;
  mode: string;
  domains: Array<{ name: string; project_id: string; in_place: boolean }>;
  active_site_tokens: number;
};
type DomainsJson = {
  mode: "capture" | "live";
  domains: Array<{
    name: string;
    client: string;
    projectId: string;
    ready: boolean;
    dailyLimit: number | null;
    used: number | null;
  }>;
  sites: Array<{ siteId: string; domain: string; active: boolean }>;
};
type SiteTokenJson = { token: string; siteId: string; domain: string; projectId: string };

async function code(response: Response): Promise<string> {
  return (await json<ErrorJson>(response)).error.code;
}

async function createGrant(body: Record<string, unknown>): Promise<GrantJson> {
  const response = await call("/admin/grants", {
    method: "POST",
    admin: true,
    body: JSON.stringify({ label: "Agency workspace", ...body }),
  });
  expect(response.status).toBe(201);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return json<GrantJson>(response);
}

/** Calls the Worker at any origin, to prove a connection is refused away from its own. */
async function callAt(
  origin: string,
  path: string,
  init: RequestInit & { bearer?: string; env?: Partial<Env> } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.bearer) headers.set("authorization", `Bearer ${init.bearer}`);
  if (init.body) headers.set("content-type", "application/json");
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${origin}${path}`, { ...init, headers }),
    { ...env, ...init.env },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

function domainsOf(connection: string, envOverride?: Partial<Env>) {
  return call("/v1/connections/domains", {
    token: connection,
    ...(envOverride ? { env: envOverride } : {}),
  });
}

function issue(connection: string, body: Record<string, unknown>) {
  return call("/v1/connections/sites", {
    method: "POST",
    token: connection,
    body: JSON.stringify(body),
  });
}

function revoke(connection: string, body: Record<string, unknown>) {
  return call("/v1/connections/sites", {
    method: "DELETE",
    token: connection,
    body: JSON.stringify(body),
  });
}

function send(token: string, key: string, domain: string, envOverride?: Partial<Env>) {
  return call("/v1/messages", {
    method: "POST",
    token,
    headers: { "idempotency-key": key },
    body: JSON.stringify(sendBody(domain)),
    ...(envOverride ? { env: envOverride } : {}),
  });
}

async function siteTokenRows(grantId: string) {
  const { results } = await env.DB.prepare(
    "SELECT id, scopes, allowed_domains, mode, daily_limit, revoked_at, site_id FROM tokens WHERE grant_id = ? ORDER BY created_at",
  )
    .bind(grantId)
    .all<{
      id: string;
      scopes: string;
      allowed_domains: string;
      mode: string;
      daily_limit: number | null;
      revoked_at: number | null;
      site_id: string;
    }>();
  return results;
}

async function addDomain(projectId: string, verified = true): Promise<string> {
  const name = `more-${crypto.randomUUID().slice(0, 8)}.example`;
  await registerDomain(env.DB, { projectId, name, mailFromDomain: `bounce.${name}` }, Date.now());
  if (verified) {
    await env.DB.prepare("UPDATE domains SET status = 'verified' WHERE name = ?").bind(name).run();
  }
  return name;
}

describe("connection grants: operator", () => {
  it("creates a grant bound to the operator's origin and approved domains, shown once", async () => {
    const a = await seed();
    const grant = await createGrant({ domains: [a.domain.toUpperCase()] });

    const [prefix, encodedOrigin, grantId, secret] = grant.connection.split(".");
    expect(prefix).toBe("c7link");
    expect(atob((encodedOrigin ?? "").replace(/-/g, "+").replace(/_/g, "/"))).toBe(ORIGIN);
    expect(grantId).toBe(grant.id);
    expect(grantId).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(secret?.length).toBeGreaterThanOrEqual(43);
    expect(grant).toMatchObject({ origin: ORIGIN, state: "active", mode: "live" });
    expect(grant.domains).toEqual([
      expect.objectContaining({ name: a.domain, project_id: a.projectId, in_place: true }),
    ]);

    // The secret is never shown again, and only its digest is stored.
    const listed = await call("/admin/grants", { admin: true });
    const text = await listed.text();
    expect(text).not.toContain(secret);
    expect(text).not.toContain("connection");
    const stored = await env.DB.prepare("SELECT * FROM connection_grants WHERE id = ?")
      .bind(grant.id)
      .first<Record<string, unknown>>();
    expect(JSON.stringify(stored)).not.toContain(secret);
  });

  it("refuses unknown domains, non-HTTPS origins and unknown fields", async () => {
    const a = await seed();
    const unknown = await call("/admin/grants", {
      method: "POST",
      admin: true,
      body: JSON.stringify({ label: "x", domains: [a.domain, "nobody.example"] }),
    });
    expect(unknown.status).toBe(400);
    expect((await json<ErrorJson>(unknown)).error.message).toContain("nobody.example");
    for (const origin of [
      "http://core7send.test",
      "http://10.0.0.1:8787",
      "https://core7send.test/path",
      "https://core7send.test/?x",
      "https://user@core7send.test",
      "not a url",
    ]) {
      const response = await call("/admin/grants", {
        method: "POST",
        admin: true,
        body: JSON.stringify({ label: "x", domains: [a.domain], origin }),
      });
      expect(response.status, origin).toBe(400);
    }
    const extra = await call("/admin/grants", {
      method: "POST",
      admin: true,
      body: JSON.stringify({ label: "x", domains: [a.domain], tenant_id: a.tenantId }),
    });
    expect(extra.status).toBe(400);
    // Without the admin token, nothing.
    const anonymous = await call("/admin/grants", {
      method: "POST",
      body: JSON.stringify({ label: "x", domains: [a.domain] }),
    });
    expect(anonymous.status).toBe(401);
  });

  it("accepts plain HTTP only on a loopback origin, for local development", async () => {
    const a = await seed();
    const local = "http://127.0.0.1:8787";
    const grant = await createGrant({ domains: [a.domain], origin: `${local}/` });
    expect(grant.origin).toBe(local);
    const here = await callAt(local, "/v1/connections/domains", { bearer: grant.connection });
    expect(here.status).toBe(200);
    const there = await callAt(ORIGIN, "/v1/connections/domains", { bearer: grant.connection });
    expect(there.status).toBe(401);
  });

  it("keeps an approved domain from being removed while the grant approves it", async () => {
    const a = await seed();
    const grant = await createGrant({ domains: [a.domain] });
    const removal = await json<{ refusals: Array<{ code: string }> }>(
      await call(`/admin/domains/${a.domain}/removal`, { admin: true }),
    );
    expect(removal.refusals.map((r) => r.code)).toContain("domain_has_grants");
    const removed = await call(`/admin/domains/${a.domain}`, { method: "DELETE", admin: true });
    expect(removed.status).toBe(409);

    await call(`/admin/grants/${grant.id}/revoke`, {
      method: "POST",
      admin: true,
      body: JSON.stringify({ site_tokens: "revoke" }),
    });
    const after = await json<{ refusals: Array<{ code: string }> }>(
      await call(`/admin/domains/${a.domain}/removal`, { admin: true }),
    );
    expect(after.refusals.map((r) => r.code)).not.toContain("domain_has_grants");
  });
});

describe("connection grants: the workspace", () => {
  it("lists only its approved domains, with the client, readiness and usage", async () => {
    const a = await seed();
    const pending = await addDomain(a.projectId, false);
    const b = await seed();
    const other = await seed();
    const grant = await createGrant({ domains: [a.domain, pending, b.domain] });
    await send(a.token, "k-1", a.domain);

    const response = await domainsOf(grant.connection);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await json<DomainsJson>(response);
    expect(body.mode).toBe("capture");
    expect(body.sites).toEqual([]);
    const names = body.domains.map((d) => d.name);
    expect(names).toEqual([a.domain, b.domain, pending].sort());
    expect(names).not.toContain(other.domain);
    const tenantA = await env.DB.prepare("SELECT name FROM tenants WHERE id = ?")
      .bind(a.tenantId)
      .first<{ name: string }>();
    expect(body.domains.find((d) => d.name === a.domain)).toEqual({
      name: a.domain,
      client: tenantA?.name,
      projectId: a.projectId,
      ready: true,
      dailyLimit: 1000,
      used: 1,
    });
    expect(body.domains.find((d) => d.name === pending)?.ready).toBe(false);
  });

  it("is ready live only when the domain is associated with a usable provider tenant", async () => {
    const a = await seed();
    const grant = await createGrant({ domains: [a.domain] });
    const ses = { DELIVERY_MODE: "ses" };

    let body = await json<DomainsJson>(await domainsOf(grant.connection, ses));
    expect(body.mode).toBe("live");
    expect(body.domains[0]?.ready).toBe(false);

    const binding = await bind(a.tenantId);
    body = await json<DomainsJson>(await domainsOf(grant.connection, ses));
    expect(body.domains[0]?.ready).toBe(true);

    await env.DB.prepare("UPDATE tenant_bindings SET ses_status = 'DISABLED' WHERE id = ?")
      .bind(binding.id)
      .run();
    body = await json<DomainsJson>(await domainsOf(grant.connection, ses));
    expect(body.domains[0]?.ready).toBe(false);
    await env.DB.prepare("UPDATE tenant_bindings SET ses_status = 'ENABLED' WHERE id = ?")
      .bind(binding.id)
      .run();

    await env.DB.prepare("UPDATE projects SET paused = 1 WHERE id = ?").bind(a.projectId).run();
    body = await json<DomainsJson>(await domainsOf(grant.connection, ses));
    expect(body.domains[0]?.ready).toBe(false);

    // A test grant's tokens always capture, so it reports capture even where the Worker sends.
    const testGrant = await createGrant({ domains: [a.domain], mode: "test" });
    expect((await json<DomainsJson>(await domainsOf(testGrant.connection, ses))).mode).toBe(
      "capture",
    );
  });

  it("issues a send-only token locked to one domain, and answers the same one again", async () => {
    const a = await seed();
    const second = await addDomain(a.projectId);
    const grant = await createGrant({ domains: [a.domain, second], site_daily_limit: 50 });

    const request = { siteId: "site_01-A", domain: a.domain, projectId: a.projectId };
    const first = await issue(grant.connection, request);
    expect(first.status).toBe(200);
    const issued = await json<SiteTokenJson>(first);
    expect(issued).toEqual({
      token: expect.stringMatching(/^c7s\.tok_[0-9a-z]{26}\.[A-Za-z0-9_-]{43}$/),
      ...request,
    });

    const again = await json<SiteTokenJson>(await issue(grant.connection, request));
    expect(again.token).toBe(issued.token);
    const rows = await siteTokenRows(grant.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      scopes: "messages:send",
      allowed_domains: JSON.stringify([a.domain]),
      mode: "live",
      daily_limit: 50,
      revoked_at: null,
      site_id: "site_01-A",
    });
    // The token's secret is not stored, only its digest.
    const stored = await env.DB.prepare("SELECT * FROM tokens WHERE grant_id = ?")
      .bind(grant.id)
      .first<Record<string, unknown>>();
    expect(JSON.stringify(stored)).not.toContain(issued.token.split(".")[2]);

    // It sends from its domain, and nothing else.
    expect((await send(issued.token, "s-1", a.domain)).status).toBe(202);
    const elsewhere = await send(issued.token, "s-2", second);
    expect(await code(elsewhere)).toBe("domain_not_permitted");
    expect(await code(await call("/v1/domains", { token: issued.token }))).toBe(
      "insufficient_scope",
    );
    expect(await code(await call("/v1/messages/msg_x", { token: issued.token }))).toBe(
      "insufficient_scope",
    );

    // The same site on the second domain gets its own token.
    const other = await json<SiteTokenJson>(
      await issue(grant.connection, { ...request, domain: second }),
    );
    expect(other.token).not.toBe(issued.token);

    const listed = await json<DomainsJson>(await domainsOf(grant.connection));
    expect(listed.sites).toEqual(
      [
        { siteId: "site_01-A", domain: a.domain, active: true },
        { siteId: "site_01-A", domain: second, active: true },
      ].sort((x, y) => x.domain.localeCompare(y.domain)),
    );
  });

  it("checks readiness again before issuing or replaying a site token", async () => {
    const a = await seed();
    const pending = await addDomain(a.projectId, false);
    const grant = await createGrant({ domains: [a.domain, pending] });
    const request = { siteId: "first", domain: a.domain, projectId: a.projectId };
    expect((await issue(grant.connection, { ...request, domain: pending })).status).toBe(409);
    expect(
      (
        await call("/v1/connections/sites", {
          method: "POST",
          token: grant.connection,
          body: JSON.stringify(request),
          env: { DELIVERY_MODE: "ses" },
        })
      ).status,
    ).toBe(409);
    expect((await issue(grant.connection, request)).status).toBe(200);
    await env.DB.prepare("UPDATE projects SET paused = 1 WHERE id = ?").bind(a.projectId).run();
    expect((await issue(grant.connection, request)).status).toBe(409);
    expect((await issue(grant.connection, { ...request, siteId: "next" })).status).toBe(409);
    expect(await siteTokenRows(grant.id)).toHaveLength(1);
    expect((await revoke(grant.connection, request)).status).toBe(200);
  });

  it("answers the winner's token when another request inserts first", async () => {
    const a = await seed();
    const grant = await createGrant({ domains: [a.domain] });
    const request = { siteId: "late", domain: a.domain, projectId: a.projectId };
    const winner = await json<SiteTokenJson>(await issue(grant.connection, request));
    // A database whose first look for the site's token misses it, as a request racing the
    // winner's INSERT would: the guarded INSERT then conflicts, and the winner's token is answered.
    let missed = false;
    const racing = {
      batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
      prepare(sql: string) {
        const statement = env.DB.prepare(sql);
        if (missed || !sql.trimStart().startsWith("SELECT id, project_id FROM tokens")) {
          return statement;
        }
        missed = true;
        return { bind: () => ({ first: async () => null }) };
      },
    } as unknown as D1Database;
    const now = Date.now();
    const principal = await authenticateGrant(env.DB, grant.connection, ORIGIN, now);
    const answer = await issueSiteToken(racing, principal, request, now, "capture");
    expect(missed).toBe(true);
    expect(answer.token).toBe(winner.token);
    expect(await siteTokenRows(grant.id)).toHaveLength(1);
  });

  it("settles concurrent requests on one token", async () => {
    const a = await seed();
    const grant = await createGrant({ domains: [a.domain] });
    const request = { siteId: "race", domain: a.domain, projectId: a.projectId };
    const answers = await Promise.all(
      Array.from({ length: 5 }, () => issue(grant.connection, request)),
    );
    const tokens = await Promise.all(answers.map((r) => json<SiteTokenJson>(r)));
    expect(new Set(tokens.map((t) => t.token)).size).toBe(1);
    expect(await siteTokenRows(grant.id)).toHaveLength(1);
  });

  it("refuses domains and projects it wasn't approved for", async () => {
    const a = await seed();
    const unapproved = await addDomain(a.projectId);
    const other = await seed();
    const grant = await createGrant({ domains: [a.domain] });
    const site = { siteId: "s1" };

    for (const body of [
      { ...site, domain: unapproved, projectId: a.projectId },
      { ...site, domain: other.domain, projectId: other.projectId },
      { ...site, domain: a.domain, projectId: other.projectId },
      { ...site, domain: "nobody.example", projectId: a.projectId },
    ]) {
      const response = await issue(grant.connection, body);
      expect(response.status, JSON.stringify(body)).toBe(403);
      expect(await code(response)).toBe("domain_not_granted");
    }
    expect(await siteTokenRows(grant.id)).toHaveLength(0);
    // The other tenant's tokens are out of reach of a revocation too.
    expect(
      (
        await revoke(grant.connection, {
          siteId: "test",
          domain: other.domain,
          projectId: other.projectId,
        })
      ).status,
    ).toBe(403);
    expect((await send(other.token, "o-1", other.domain)).status).toBe(202);
  });

  it("refuses fields it doesn't know and malformed site ids", async () => {
    const a = await seed();
    const grant = await createGrant({ domains: [a.domain] });
    const base = { siteId: "s1", domain: a.domain, projectId: a.projectId };
    for (const body of [
      { ...base, tenantId: a.tenantId },
      { ...base, scopes: ["messages:read"] },
      { ...base, siteId: "" },
      { ...base, siteId: "has space" },
      { ...base, siteId: "x".repeat(129) },
      { domain: a.domain, projectId: a.projectId },
    ]) {
      const response = await issue(grant.connection, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await code(response)).toBe("invalid_request");
    }
    const ok = await issue(grant.connection, { ...base, siteId: "x".repeat(128) });
    expect(ok.status).toBe(200);
  });

  it("revokes a site's token, idempotently, and a later request issues a new one", async () => {
    const a = await seed();
    const grant = await createGrant({ domains: [a.domain] });
    const request = { siteId: "s1", domain: a.domain, projectId: a.projectId };
    const issued = await json<SiteTokenJson>(await issue(grant.connection, request));

    for (let i = 0; i < 2; i++) {
      const response = await revoke(grant.connection, request);
      expect(response.status).toBe(200);
      expect(await json(response)).toEqual({ revoked: true });
    }
    expect(await code(await send(issued.token, "r-1", a.domain))).toBe("token_revoked");
    let listed = await json<DomainsJson>(await domainsOf(grant.connection));
    expect(listed.sites).toEqual([{ siteId: "s1", domain: a.domain, active: false }]);

    const fresh = await json<SiteTokenJson>(await issue(grant.connection, request));
    expect(fresh.token).not.toBe(issued.token);
    expect((await send(fresh.token, "r-2", a.domain)).status).toBe(202);
    listed = await json<DomainsJson>(await domainsOf(grant.connection));
    expect(listed.sites).toEqual([{ siteId: "s1", domain: a.domain, active: true }]);
  });

  it("can't revoke another grant's site tokens", async () => {
    const a = await seed();
    const one = await createGrant({ domains: [a.domain] });
    const two = await createGrant({ domains: [a.domain] });
    const request = { siteId: "shared-name", domain: a.domain, projectId: a.projectId };
    const issued = await json<SiteTokenJson>(await issue(one.connection, request));
    await revoke(two.connection, request);
    expect((await send(issued.token, "g-1", a.domain)).status).toBe(202);
    // Each grant's token for the same site id is its own.
    const theirs = await json<SiteTokenJson>(await issue(two.connection, request));
    expect(theirs.token).not.toBe(issued.token);
    const listed = await json<DomainsJson>(await domainsOf(two.connection));
    expect(listed.sites).toEqual([{ siteId: "shared-name", domain: a.domain, active: true }]);
  });

  it("stops seeing a domain that moved to another project", async () => {
    const a = await seed();
    const grant = await createGrant({ domains: [a.domain] });
    const request = { siteId: "s", domain: a.domain, projectId: a.projectId };
    expect((await issue(grant.connection, request)).status).toBe(200);
    const moved = await createProject(
      env.DB,
      { tenantId: a.tenantId, name: "Elsewhere", dailyLimit: 10 },
      Date.now(),
    );
    await env.DB.prepare("UPDATE domains SET project_id = ? WHERE name = ?")
      .bind(moved.id, a.domain)
      .run();
    expect((await json<DomainsJson>(await domainsOf(grant.connection))).domains).toEqual([]);
    for (const projectId of [a.projectId, moved.id]) {
      const response = await issue(grant.connection, { siteId: "s", domain: a.domain, projectId });
      expect(await code(response)).toBe("domain_not_granted");
    }
    const view = await json<GrantJson>(await call(`/admin/grants/${grant.id}`, { admin: true }));
    expect(view.domains[0]?.in_place).toBe(false);
    // Approving it again would silently rebind the grant: refused.
    const again = await call(`/admin/grants/${grant.id}/domains`, {
      method: "POST",
      admin: true,
      body: JSON.stringify({ domains: [a.domain] }),
    });
    expect(again.status).toBe(409);
    expect(await code(again)).toBe("grant_domain_moved");
    expect((await revoke(grant.connection, request)).status).toBe(403);
    await removeDomains(env.DB, grant.id, [a.domain], "keep", Date.now());
    await approveDomains(env.DB, grant.id, [a.domain], Date.now());
    const next = { ...request, projectId: moved.id };
    expect((await issue(grant.connection, next)).status).toBe(200);
    expect((await revoke(grant.connection, request)).status).toBe(403);
    expect((await revoke(grant.connection, next)).status).toBe(200);
    expect((await siteTokenRows(grant.id)).filter((t) => t.revoked_at === null)).toHaveLength(1);
  });
});

describe("connection grants: authentication", () => {
  it("refuses anything that isn't this grant's connection at this origin", async () => {
    const a = await seed();
    const grant = await createGrant({ domains: [a.domain] });
    const [, encoded, id, secret] = grant.connection.split(".") as [string, string, string, string];
    const wrongSecret = `${secret.slice(0, -2)}${secret.endsWith("AA") ? "BB" : "AA"}`;
    for (const bearer of [
      undefined,
      "",
      a.token,
      `c7link.${encoded}.${id}`,
      `c7link.${encoded}.${id}.${wrongSecret}`,
      `c7link.${encoded}.cg_unknown.${secret}`,
      `c7link.${encoded}.${id}.${secret}.extra`,
      `c7lnk.${encoded}.${id}.${secret}`,
      connectionString("https://other.example", id, secret),
      `c7link.%%%.${id}.${secret}`,
    ]) {
      const response = await call("/v1/connections/domains", {
        ...(bearer === undefined ? {} : { headers: { authorization: `Bearer ${bearer}` } }),
      });
      expect(response.status, String(bearer)).toBe(401);
      expect(await code(response)).toBe("unauthorized");
    }
    // The right connection at another origin is refused too.
    const elsewhere = await callAt("https://another.example", "/v1/connections/domains", {
      bearer: grant.connection,
    });
    expect(elsewhere.status).toBe(401);
  });

  it("opens nothing but the connection routes", async () => {
    const a = await seed();
    const grant = await createGrant({ domains: [a.domain] });
    for (const [method, path] of [
      ["GET", "/v1/domains"],
      ["POST", "/v1/messages"],
      ["GET", "/admin/grants"],
      ["GET", "/admin/tenants"],
      ["GET", "/admin/dns-connections"],
    ] as const) {
      const response = await call(path, {
        method,
        token: grant.connection,
        headers: { "idempotency-key": "k" },
        ...(method === "POST" ? { body: JSON.stringify(sendBody(a.domain)) } : {}),
      });
      expect(response.status, path).toBe(401);
    }
  });

  it("refuses an expired grant", async () => {
    const a = await seed();
    const grant = await createGrant({
      domains: [a.domain],
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    expect((await domainsOf(grant.connection)).status).toBe(200);
    await env.DB.prepare("UPDATE connection_grants SET expires_at = ? WHERE id = ?")
      .bind(Date.now() - 1, grant.id)
      .run();
    expect(await code(await domainsOf(grant.connection))).toBe("grant_expired");
  });
});

describe("connection grants: revocation", () => {
  it("rolls back the entire approval batch if a domain moves after preflight", async () => {
    const a = await seed();
    const grant = await createGrant({ domains: [a.domain] });
    const first = await addDomain(a.projectId);
    const second = await addDomain(a.projectId);
    const other = await seed();
    let batches = 0;
    const racing = {
      prepare: (sql: string) => env.DB.prepare(sql),
      async batch(statements: D1PreparedStatement[]) {
        if (++batches === 2) {
          await env.DB.prepare("UPDATE domains SET tenant_id=?,project_id=? WHERE name=?")
            .bind(other.tenantId, other.projectId, second)
            .run();
        }
        return env.DB.batch(statements);
      },
    } as unknown as D1Database;
    await expect(
      approveDomains(racing, grant.id, [first, second], Date.now()),
    ).rejects.toMatchObject({ code: "grant_binding_changed" });
    const view = await json<GrantJson>(await call(`/admin/grants/${grant.id}`, { admin: true }));
    expect(view.domains.map((d) => d.name)).toEqual([a.domain]);
  });

  it("preserves kept tokens after a domain leaves the workspace", async () => {
    const a = await seed();
    const grant = await createGrant({ domains: [a.domain] });
    const request = { siteId: "s", domain: a.domain, projectId: a.projectId };
    const issued = await json<SiteTokenJson>(await issue(grant.connection, request));
    await removeDomains(env.DB, grant.id, [a.domain], "keep", Date.now());
    expect(await code(await revoke(grant.connection, request))).toBe("domain_not_granted");
    expect((await send(issued.token, "kept-domain", a.domain)).status).toBe(202);
  });

  it.each(["revoked", "expired"])(
    "guards a pending revoke if the grant is %s after authentication",
    async (state) => {
      const a = await seed();
      const until = Date.now() + 60_000;
      const grant = await createGrant({
        domains: [a.domain],
        expires_at: new Date(until).toISOString(),
      });
      const request = { siteId: "s", domain: a.domain, projectId: a.projectId };
      const issued = await json<SiteTokenJson>(await issue(grant.connection, request));
      const principal = await authenticateGrant(env.DB, grant.connection, ORIGIN, Date.now());
      if (state === "revoked") {
        await call(`/admin/grants/${grant.id}/revoke`, {
          method: "POST",
          admin: true,
          body: JSON.stringify({ site_tokens: "keep" }),
        });
      }
      await expect(
        revokeSiteToken(env.DB, principal, request, state === "expired" ? until : Date.now()),
      ).rejects.toMatchObject({ code: `grant_${state}` });
      expect((await send(issued.token, "kept-site", a.domain)).status).toBe(202);
    },
  );

  it("revokes the grant and every site token it issued", async () => {
    const a = await seed();
    const grant = await createGrant({ domains: [a.domain] });
    const request = { siteId: "s1", domain: a.domain, projectId: a.projectId };
    const issued = await json<SiteTokenJson>(await issue(grant.connection, request));

    const response = await call(`/admin/grants/${grant.id}/revoke`, {
      method: "POST",
      admin: true,
      body: JSON.stringify({ site_tokens: "revoke" }),
    });
    expect(await json(response)).toMatchObject({ revoked: true, site_tokens_revoked: 1 });
    expect(await code(await domainsOf(grant.connection))).toBe("grant_revoked");
    expect(await code(await issue(grant.connection, request))).toBe("grant_revoked");
    expect(await code(await send(issued.token, "x-1", a.domain))).toBe("token_revoked");
  });

  it("keeps sites sending when told to, and never revives a revoked grant", async () => {
    const a = await seed();
    const grant = await createGrant({ domains: [a.domain] });
    const request = { siteId: "s1", domain: a.domain, projectId: a.projectId };
    const issued = await json<SiteTokenJson>(await issue(grant.connection, request));

    const missing = await call(`/admin/grants/${grant.id}/revoke`, {
      method: "POST",
      admin: true,
      body: JSON.stringify({}),
    });
    expect(missing.status).toBe(400);

    await call(`/admin/grants/${grant.id}/revoke`, {
      method: "POST",
      admin: true,
      body: JSON.stringify({ site_tokens: "keep" }),
    });
    expect((await send(issued.token, "k-1", a.domain)).status).toBe(202);
    expect(await code(await revoke(grant.connection, request))).toBe("grant_revoked");

    const approve = await call(`/admin/grants/${grant.id}/domains`, {
      method: "POST",
      admin: true,
      body: JSON.stringify({ domains: [a.domain] }),
    });
    expect(await code(approve)).toBe("grant_revoked");
    const view = await json<GrantJson>(await call(`/admin/grants/${grant.id}`, { admin: true }));
    expect(view.state).toBe("revoked");
    expect(view.active_site_tokens).toBe(1);

    // Revoking again, now with the site tokens, finishes the job.
    const again = await json<{ site_tokens_revoked: number }>(
      await call(`/admin/grants/${grant.id}/revoke`, {
        method: "POST",
        admin: true,
        body: JSON.stringify({ site_tokens: "revoke" }),
      }),
    );
    expect(again.site_tokens_revoked).toBe(1);
    expect(await code(await send(issued.token, "k-2", a.domain))).toBe("token_revoked");
    expect(await code(await domainsOf(grant.connection))).toBe("grant_revoked");
  });

  it("withdraws a domain's approval and, when told to, its site tokens", async () => {
    const a = await seed();
    const second = await addDomain(a.projectId);
    const grant = await createGrant({ domains: [a.domain] });
    const added = await call(`/admin/grants/${grant.id}/domains`, {
      method: "POST",
      admin: true,
      body: JSON.stringify({ domains: [second] }),
    });
    expect((await json<GrantJson>(added)).domains.map((d) => d.name).sort()).toEqual(
      [a.domain, second].sort(),
    );
    const one = await json<SiteTokenJson>(
      await issue(grant.connection, { siteId: "s", domain: a.domain, projectId: a.projectId }),
    );
    const two = await json<SiteTokenJson>(
      await issue(grant.connection, { siteId: "s", domain: second, projectId: a.projectId }),
    );

    const removed = await json<{ removed: string[]; site_tokens_revoked: number }>(
      await call(`/admin/grants/${grant.id}/domains/remove`, {
        method: "POST",
        admin: true,
        body: JSON.stringify({ domains: [a.domain], site_tokens: "revoke" }),
      }),
    );
    expect(removed).toMatchObject({ removed: [a.domain], site_tokens_revoked: 1 });
    expect(await code(await send(one.token, "w-1", a.domain))).toBe("token_revoked");
    expect((await send(two.token, "w-2", second)).status).toBe(202);
    const listed = await json<DomainsJson>(await domainsOf(grant.connection));
    expect(listed.domains.map((d) => d.name)).toEqual([second]);
    expect(listed.sites.map((s) => s.domain)).toEqual([second]);
    expect(
      await code(
        await issue(grant.connection, { siteId: "s", domain: a.domain, projectId: a.projectId }),
      ),
    ).toBe("domain_not_granted");
  });
});
