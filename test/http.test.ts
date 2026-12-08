import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/worker.ts";
import { getMessage, seed, sendBody, sesEvent } from "./helpers.ts";

async function call(path: string, init: RequestInit & { token?: string; admin?: boolean } = {}) {
  const headers = new Headers(init.headers);
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  if (init.admin) headers.set("authorization", "Bearer test-admin-token");
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://core7send.test${path}`, { ...init, headers }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

async function json<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

describe("application API", () => {
  it("accepts a send, dispatches it in the background, and reports its status", async () => {
    const s = await seed();
    const response = await call("/v1/messages", {
      method: "POST",
      token: s.token,
      headers: { "idempotency-key": "order-1001" },
      body: JSON.stringify(sendBody(s.domain)),
    });
    expect(response.status).toBe(202);
    const accepted = await json<{ id: string; status: string }>(response);
    expect(accepted.status).toBe("queued");

    // Tests run with DELIVERY_MODE=capture, so the background dispatch captured it.
    const status = await call(`/v1/messages/${accepted.id}`, { token: s.token });
    expect((await json(status)).status).toBe("captured");

    const replay = await call("/v1/messages", {
      method: "POST",
      token: s.token,
      headers: { "idempotency-key": "order-1001" },
      body: JSON.stringify(sendBody(s.domain)),
    });
    expect(replay.status).toBe(200);
    expect((await json(replay)).id).toBe(accepted.id);
  });

  it("requires a valid token and an idempotency key", async () => {
    const s = await seed();
    expect((await call("/v1/messages", { method: "POST", body: "{}" })).status).toBe(401);
    expect(
      (await call("/v1/messages", { method: "POST", token: "c7s.tok_x.y", body: "{}" })).status,
    ).toBe(401);
    const noKey = await call("/v1/messages", {
      method: "POST",
      token: s.token,
      body: JSON.stringify(sendBody(s.domain)),
    });
    expect(noKey.status).toBe(400);
    expect((await json<{ error: { code: string } }>(noKey)).error.code).toBe(
      "idempotency_key_required",
    );
  });

  it("never shows one project's messages to another project's token", async () => {
    const a = await seed();
    const b = await seed();
    const sent = await call("/v1/messages", {
      method: "POST",
      token: a.token,
      headers: { "idempotency-key": "x" },
      body: JSON.stringify(sendBody(a.domain)),
    });
    const { id } = await json<{ id: string }>(sent);
    expect((await call(`/v1/messages/${id}`, { token: b.token })).status).toBe(404);
    const domains = await json<{ domains: Array<{ name: string }> }>(
      await call("/v1/domains", { token: b.token }),
    );
    expect(domains.domains.map((d) => d.name)).toEqual([b.domain]);
  });

  it("stops accepting a revoked token immediately", async () => {
    const s = await seed();
    const revoke = await call(`/admin/tokens/${s.principal.tokenId}`, {
      method: "DELETE",
      admin: true,
    });
    expect(revoke.status).toBe(200);
    const response = await call("/v1/messages", {
      method: "POST",
      token: s.token,
      headers: { "idempotency-key": "x" },
      body: JSON.stringify(sendBody(s.domain)),
    });
    expect(response.status).toBe(401);
  });

  it("answers a paused project with 403 so the site pauses its credential", async () => {
    const s = await seed();
    await call(`/admin/projects/${s.projectId}`, {
      method: "PATCH",
      admin: true,
      body: JSON.stringify({ paused: true }),
    });
    const response = await call("/v1/messages", {
      method: "POST",
      token: s.token,
      headers: { "idempotency-key": "x" },
      body: JSON.stringify(sendBody(s.domain)),
    });
    expect(response.status).toBe(403);
  });
});

describe("event ingress", () => {
  it("requires the ingress key and applies verified events", async () => {
    const s = await seed();
    const sent = await call("/v1/messages", {
      method: "POST",
      token: s.token,
      headers: { "idempotency-key": "x" },
      body: JSON.stringify(sendBody(s.domain)),
    });
    const { id } = await json<{ id: string }>(sent);
    await env.DB.prepare("UPDATE messages SET state = 'uncertain' WHERE id = ?").bind(id).run();
    const event = JSON.stringify(sesEvent("Send", { messageId: id }));

    expect((await call("/ingress/ses", { method: "POST", body: event })).status).toBe(401);
    expect(
      (
        await call("/ingress/ses", {
          method: "POST",
          body: event,
          headers: { "x-core7send-ingress-key": "wrong" },
        })
      ).status,
    ).toBe(401);
    const ok = await call("/ingress/ses", {
      method: "POST",
      body: event,
      headers: { "x-core7send-ingress-key": "test-ingress-key" },
    });
    expect(await json(ok)).toEqual({ outcome: "applied" });
    expect((await getMessage(id))?.state).toBe("sent");
  });
});

describe("operator API", () => {
  it("reports the outbox's health in the overview", async () => {
    const s = await seed();
    const now = Date.now();
    const ids: string[] = [];
    for (const key of ["due", "later", "unsure"]) {
      const sent = await call("/v1/messages", {
        method: "POST",
        token: s.token,
        headers: { "idempotency-key": key },
        body: JSON.stringify(sendBody(s.domain)),
      });
      ids.push((await json<{ id: string }>(sent)).id);
    }
    const [due, later, unsure] = ids;
    await env.DB.batch([
      env.DB.prepare("UPDATE messages SET state = 'queued', next_attempt_at = ? WHERE id = ?").bind(
        now - 90_000,
        due,
      ),
      env.DB.prepare("UPDATE messages SET state = 'queued', next_attempt_at = ? WHERE id = ?").bind(
        now + 600_000,
        later,
      ),
      env.DB.prepare("UPDATE messages SET state = 'uncertain', updated_at = ? WHERE id = ?").bind(
        now - 300_000,
        unsure,
      ),
    ]);
    const overview = await json<{
      queue: Record<string, number | null>;
      uncertain_total: number;
    }>(await call("/admin/overview", { admin: true }));
    expect(overview.queue.queued).toBeGreaterThanOrEqual(2);
    expect(overview.queue.due_now).toBeGreaterThanOrEqual(1);
    expect(overview.queue.oldest_due_seconds).toBeGreaterThanOrEqual(90);
    expect(overview.queue.uncertain).toBe(overview.uncertain_total);
    expect(overview.queue.oldest_uncertain_seconds).toBeGreaterThanOrEqual(300);
  });

  it("rejects requests without the admin token", async () => {
    expect((await call("/admin/tenants")).status).toBe(401);
    expect(
      (await call("/admin/tenants", { headers: { authorization: "Bearer nope" } })).status,
    ).toBe(401);
  });

  it("sets up a tenant, project, domain, and token end to end", async () => {
    const tenant = await json<{ id: string }>(
      await call("/admin/tenants", {
        method: "POST",
        admin: true,
        body: JSON.stringify({ name: "Idea7" }),
      }),
    );
    const project = await json<{ id: string }>(
      await call("/admin/projects", {
        method: "POST",
        admin: true,
        body: JSON.stringify({ tenant_id: tenant.id, name: "Brand site" }),
      }),
    );
    const domainName = `brand-${crypto.randomUUID().slice(0, 6)}.example`;
    const domain = await call("/admin/domains", {
      method: "POST",
      admin: true,
      body: JSON.stringify({
        project_id: project.id,
        name: domainName,
        mail_from_domain: `bounce.${domainName}`,
      }),
    });
    expect(domain.status).toBe(201);
    expect((await json(domain)).status).toBe("pending");

    const token = await json<{ token: string; mode: string }>(
      await call("/admin/tokens", {
        method: "POST",
        admin: true,
        body: JSON.stringify({ project_id: project.id, label: "preview", mode: "test" }),
      }),
    );
    expect(token.token).toMatch(/^c7s\.tok_[0-9a-z]{26}\./);
    expect(token.mode).toBe("test");

    const webhook = await json<{ webhook_secret: string }>(
      await call(`/admin/projects/${project.id}`, {
        method: "PATCH",
        admin: true,
        body: JSON.stringify({ webhook_url: "https://site.example/hooks" }),
      }),
    );
    expect(webhook.webhook_secret).toMatch(/^whsec_/);
    const insecure = await call(`/admin/projects/${project.id}`, {
      method: "PATCH",
      admin: true,
      body: JSON.stringify({ webhook_url: "http://site.example/hooks" }),
    });
    expect(insecure.status).toBe(400);

    // A test token can send from the still-pending domain, and the mail is captured.
    const sent = await call("/v1/messages", {
      method: "POST",
      token: token.token,
      headers: { "idempotency-key": "invite-1" },
      body: JSON.stringify(sendBody(domainName, { sensitive: true })),
    });
    expect(sent.status).toBe(202);
    const captured = await json<{ messages: Array<{ subject: string; text: string }> }>(
      await call(`/admin/captured?project_id=${project.id}`, { admin: true }),
    );
    expect(captured.messages[0]?.text).toBe("Hello there");
  });

  it("requires explicit confirmation before requeueing an uncertain message", async () => {
    const s = await seed();
    const sent = await call("/v1/messages", {
      method: "POST",
      token: s.token,
      headers: { "idempotency-key": "x" },
      body: JSON.stringify(sendBody(s.domain)),
    });
    const { id } = await json<{ id: string }>(sent);
    await env.DB.prepare("UPDATE messages SET state = 'uncertain' WHERE id = ?").bind(id).run();

    const refused = await call(`/admin/messages/${id}/requeue`, {
      method: "POST",
      admin: true,
      body: "{}",
    });
    expect(refused.status).toBe(409);
    expect((await json<{ error: { code: string } }>(refused)).error.code).toBe(
      "confirmation_required",
    );

    const confirmed = await call(`/admin/messages/${id}/requeue`, {
      method: "POST",
      admin: true,
      body: JSON.stringify({ confirm_possible_duplicate: true }),
    });
    expect(confirmed.status).toBe(200);
    expect((await getMessage(id))?.state).toBe("queued");

    const view = await json<{ message: { to: string } }>(
      await call(`/admin/messages/${id}`, { admin: true }),
    );
    expect(view.message.to).toBe("v***@example.org");
  });
});
