import { describe, expect, it } from "vitest";
import { SES_PACE_MS } from "../../src/cli/context.ts";
import { run } from "../../src/cli/run.ts";
import { ACCOUNT, gaps, REGION, world } from "./fake-world.ts";

const DAY_MS = 24 * 3_600_000;

describe("c7send tenant", () => {
  it("creates a tenant, its SES tenant on the None policy, and records the binding", async () => {
    const w = world();
    const code = await run(["tenant", "create", "Client", "A"], w.deps);
    expect(code).toBe(0);

    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    expect(w.worker.tenants.get(tenantId)?.name).toBe("Client A");
    const sesTenant = w.ses.tenants.get(tenantId);
    expect(sesTenant?.policy).toBe(`arn:aws:ses:${REGION}:aws:reputation-policy/none`);
    expect([...(sesTenant?.resources ?? [])]).toEqual([
      `arn:aws:ses:${REGION}:${ACCOUNT}:configuration-set/core7send`,
    ]);
    const create = w.ses.calls.find((c) => c.path === "/v2/email/tenants");
    expect(create?.body).toEqual({
      TenantName: tenantId,
      Tags: [
        { Key: "managed-by", Value: "core7send" },
        { Key: "core7send-tenant", Value: tenantId },
      ],
    });

    const binding = w.worker.bindingFor(tenantId);
    expect(binding).toMatchObject({
      aws_account_id: ACCOUNT,
      region: REGION,
      credential_ref: "worker-secret:AWS_ACCESS_KEY_ID",
      ses_tenant_name: tenantId,
      ses_tenant_arn: sesTenant?.TenantArn,
      configuration_set: "core7send",
      reputation_policy: "none",
      policy_next: "standard",
      suppression_scope: "ACCOUNT",
      ses_status: "ENABLED",
      ownership: "managed",
    });
    expect(Date.parse(String(binding?.policy_next_at)) - w.clock.now).toBeLessThanOrEqual(
      7 * DAY_MS,
    );
    expect(Date.parse(String(binding?.policy_next_at)) - w.clock.now).toBeGreaterThan(
      7 * DAY_MS - 60_000,
    );
    expect(Math.min(...gaps(w.ses.calls))).toBeGreaterThanOrEqual(SES_PACE_MS);
  });

  it("finishes an interrupted bind by adopting the SES tenant it already made", async () => {
    const w = world();
    const tenantId = w.worker.addTenant("Client B");
    w.ses.addTenant(tenantId, {
      Tags: [
        { Key: "managed-by", Value: "core7send" },
        { Key: "core7send-tenant", Value: tenantId },
      ],
    });
    expect(await run(["tenant", "bind", tenantId, "--policy", "standard"], w.deps)).toBe(0);
    expect(w.worker.bindingFor(tenantId)).toMatchObject({
      ownership: "managed",
      reputation_policy: "standard",
      policy_next: null,
    });
    // Binding again is a no-op.
    const before = w.ses.calls.length;
    expect(await run(["tenant", "bind", tenantId], w.deps)).toBe(0);
    expect(w.ses.calls.length).toBe(before);
  });

  it("waits out SES throttling instead of failing", async () => {
    const w = world();
    w.ses.throttle.set("POST /v2/email/tenants", 2);
    expect(await run(["tenant", "create", "Client C"], w.deps)).toBe(0);
    expect(w.ses.calls.filter((c) => c.path === "/v2/email/tenants")).toHaveLength(3);
    expect(w.worker.bindings.size).toBe(1);
  });

  it("pauses in core7send before SES, and reports SES's status back", async () => {
    const w = world();
    await run(["tenant", "create", "Client D"], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    w.worker.calls = [];
    expect(await run(["tenant", "pause", tenantId], w.deps)).toBe(0);
    expect(w.worker.calls[0]).toMatchObject({ method: "PATCH", body: { paused: true } });
    expect(w.ses.tenants.get(tenantId)?.customer).toBe("DISABLED");
    expect(w.worker.statuses.at(-1)?.status).toBe("DISABLED");

    expect(await run(["tenant", "resume", tenantId], w.deps)).toBe(0);
    expect(w.ses.tenants.get(tenantId)?.customer).toBe("ENABLED");
    expect(w.worker.tenants.get(tenantId)?.paused).toBe(false);
    expect(w.worker.statuses.at(-1)?.status).toBe("ENABLED");
  });

  it("won't override SES's pause for reputation findings unless told to", async () => {
    const w = world();
    await run(["tenant", "create", "Client E"], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    const sesTenant = w.ses.tenants.get(tenantId);
    if (!sesTenant) throw new Error("no SES tenant");
    sesTenant.impact = "HIGH";
    sesTenant.SendingStatus = "DISABLED";
    const workerTenant = w.worker.tenants.get(tenantId);
    if (!workerTenant) throw new Error("no tenant");
    workerTenant.paused = true;

    expect(await run(["tenant", "resume", tenantId], w.deps)).toBe(2);
    expect(sesTenant.customer).toBe("ENABLED");
    expect(w.worker.tenants.get(tenantId)?.paused).toBe(true);
    expect(w.output.join("\n")).toMatch(/--reinstate/);

    expect(await run(["tenant", "resume", tenantId, "--reinstate"], w.deps)).toBe(0);
    expect(sesTenant.customer).toBe("REINSTATED");
    expect(w.worker.tenants.get(tenantId)?.paused).toBe(false);
  });

  it("leaves a tenant AWS has disabled alone", async () => {
    const w = world();
    await run(["tenant", "create", "Client F"], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    const sesTenant = w.ses.tenants.get(tenantId);
    if (!sesTenant) throw new Error("no SES tenant");
    sesTenant.aws = "DISABLED";
    const before = sesTenant.customer;
    expect(await run(["tenant", "resume", tenantId, "--reinstate"], w.deps)).toBe(2);
    expect(sesTenant.customer).toBe(before);
    expect(w.output.join("\n")).toMatch(/Only AWS can re-enable it/);
  });

  it("applies planned policy changes once they are due", async () => {
    const w = world();
    await run(["tenant", "create", "Client G"], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    await run(["tenant", "policy", "--due"], w.deps);
    expect(w.ses.tenants.get(tenantId)?.policy).toMatch(/\/none$/);

    w.clock.now += 7 * DAY_MS + 1;
    expect(await run(["tenant", "policy", "--due"], w.deps)).toBe(0);
    expect(w.ses.tenants.get(tenantId)?.policy).toBe(
      `arn:aws:ses:${REGION}:aws:reputation-policy/standard`,
    );
    expect(w.worker.bindingFor(tenantId)).toMatchObject({
      reputation_policy: "standard",
      policy_next: null,
    });
  });

  it("associates an existing configuration set with the tenant", async () => {
    const w = world();
    await run(["tenant", "create", "Client H"], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    await run(["tenant", "associate", tenantId, "--configuration-set", "legacy-set"], w.deps);
    expect(w.ses.tenants.get(tenantId)?.resources).toContain(
      `arn:aws:ses:${REGION}:${ACCOUNT}:configuration-set/legacy-set`,
    );
  });
});

describe("c7send domain add", () => {
  it("adopts an existing identity, associates it with the tenant, and registers it", async () => {
    const w = world();
    await run(["tenant", "create", "Client I"], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    const projectId = w.worker.addProject(tenantId);
    w.ses.addIdentity("client-i.example");

    // A dry run changes nothing.
    const writesBefore = w.ses.calls.filter((c) => c.method !== "GET").length;
    await run(["domain", "add", "client-i.example", "--project", projectId], w.deps);
    const writes = w.ses.calls.filter(
      (c) => c.method !== "GET" && !c.path.endsWith("/get") && !c.path.endsWith("/list"),
    );
    expect(writes.length).toBe(writesBefore);
    expect(w.worker.domains).toHaveLength(0);

    expect(
      await run(["domain", "add", "client-i.example", "--project", projectId, "--yes"], w.deps),
    ).toBe(0);
    expect(w.ses.tenants.get(tenantId)?.resources).toContain(
      `arn:aws:ses:${REGION}:${ACCOUNT}:identity/client-i.example`,
    );
    // The existing MAIL FROM and DKIM are kept: no identity was created and MAIL FROM wasn't set.
    expect(w.ses.operations()).not.toContain("POST /v2/email/identities");
    expect(w.ses.operations()).not.toContain("PUT /v2/email/identities/:name/mail-from");
    expect(w.worker.domains[0]).toMatchObject({
      name: "client-i.example",
      mail_from_domain: "bounce.client-i.example",
      associated: true,
    });
  });

  it("asks for no DNS for an identity SES has already verified, with no Cloudflare token", async () => {
    const w = world();
    await run(["tenant", "create", "Client V"], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    const projectId = w.worker.addProject(tenantId);
    w.ses.addIdentity("client-v.example");

    await run(["domain", "add", "client-v.example", "--project", projectId, "--yes"], w.deps);
    const text = w.output.join("\n");
    expect(text).toMatch(/= CNAME a\._domainkey\.client-v\.example/);
    expect(text).toMatch(/= MX {4}bounce\.client-v\.example/);
    expect(text).not.toMatch(/^ {2}\+ /m);
    expect(text).not.toMatch(/Add the records marked \+/);
  });

  it("still asks for the records SES hasn't verified", async () => {
    const w = world();
    await run(["tenant", "create", "Client P"], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    const projectId = w.worker.addProject(tenantId);
    w.ses.addIdentity("client-p.example", {
      MailFromAttributes: {
        MailFromDomain: "bounce.client-p.example",
        MailFromDomainStatus: "PENDING",
      },
    });

    await run(["domain", "add", "client-p.example", "--project", projectId, "--yes"], w.deps);
    const text = w.output.join("\n");
    expect(text).toMatch(/= CNAME a\._domainkey\.client-p\.example/);
    expect(text).toMatch(/\+ MX {4}bounce\.client-p\.example/);
    expect(text).toMatch(/Add the records marked \+/);
  });

  it("refuses to add a domain for a tenant with no SES tenant", async () => {
    const w = world();
    const tenantId = w.worker.addTenant("Unbound");
    const projectId = w.worker.addProject(tenantId);
    await expect(
      run(["domain", "add", "unbound.example", "--project", projectId, "--yes"], w.deps),
    ).rejects.toThrow(/tenant bind/);
    expect(w.ses.operations()).not.toContain("POST /v2/email/identities");
  });
});

describe("c7send domain remove", () => {
  const arn = (name: string) => `arn:aws:ses:${REGION}:${ACCOUNT}:identity/${name}`;

  /** A bound client with `name` added through `domain add`, which creates its SES identity. */
  async function added(name: string, client = "Client R") {
    const w = world();
    await run(["tenant", "create", client], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    const projectId = w.worker.addProject(tenantId);
    expect(await run(["domain", "add", name, "--project", projectId, "--yes"], w.deps)).toBe(0);
    w.output.length = 0;
    return { w, tenantId, projectId };
  }

  it("disassociates, removes and deletes the identity core7send created and SES never verified", async () => {
    const { w, tenantId } = await added("remove-me.example");
    expect(w.ses.tenants.get(tenantId)?.resources).toContain(arn("remove-me.example"));

    // The dry run names the client, lists the DNS the owner may delete, and changes nothing.
    const before = w.ses.calls.length;
    expect(await run(["domain", "remove", "remove-me.example"], w.deps)).toBe(0);
    const text = w.output.join("\n");
    expect(text).toMatch(/Client R \(tenant ten_/);
    expect(text).toMatch(/will be disassociated from Client R's SES tenant/);
    expect(text).toMatch(/will be deleted: core7send created it/);
    expect(text).toMatch(/- CNAME x\._domainkey\.remove-me\.example {2}x\.dkim\.amazonses\.com/);
    expect(text).toMatch(/- MX {4}bounce\.remove-me\.example {2}10 feedback-smtp/);
    expect(text).toMatch(/Dry run: nothing was changed/);
    expect(w.ses.writes(before)).toEqual([]);
    expect(w.worker.calls.some((c) => c.method === "DELETE")).toBe(false);

    w.sequence.length = 0;
    expect(await run(["domain", "remove", "remove-me.example", "--yes"], w.deps)).toBe(0);
    expect(w.ses.tenants.get(tenantId)?.resources).not.toContain(arn("remove-me.example"));
    expect(w.worker.domains).toEqual([]);
    expect(w.ses.identities.has("remove-me.example")).toBe(false);
    // SES association first, the record next, the identity last.
    expect(w.sequence.filter((c) => !/GET|\/list$/.test(c))).toEqual([
      "ses POST /v2/email/tenants/resources/delete",
      "worker DELETE /admin/domains/remove-me.example",
      "ses DELETE /v2/email/identities/:name",
    ]);
  });

  it("keeps an identity SES verified or core7send didn't create, and prints no DNS", async () => {
    const w = world();
    await run(["tenant", "create", "Client K"], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    const projectId = w.worker.addProject(tenantId);
    w.ses.addIdentity("adopted.example");
    await run(["domain", "add", "adopted.example", "--project", projectId, "--yes"], w.deps);
    w.output.length = 0;

    expect(await run(["domain", "remove", "adopted.example", "--yes"], w.deps)).toBe(0);
    const text = w.output.join("\n");
    expect(text).toMatch(/stays in SES: SES has verified it; core7send didn't create it/);
    expect(text).not.toMatch(/may delete these records/);
    expect(w.ses.identities.has("adopted.example")).toBe(true);
    expect(w.ses.tenants.get(tenantId)?.resources).not.toContain(arn("adopted.example"));
    expect(w.ses.operations()).not.toContain("DELETE /v2/email/identities/:name");
    expect(w.worker.domains).toEqual([]);
  });

  it("leaves another SES tenant's association alone, and so the identity", async () => {
    const { w, tenantId } = await added("shared.example");
    w.ses.addTenant("legacy-client-tenant").resources.add(arn("shared.example"));

    expect(await run(["domain", "remove", "shared.example", "--yes"], w.deps)).toBe(0);
    expect(w.output.join("\n")).toMatch(
      /legacy-client-tenant, which no core7send tenant is bound to; that stays/,
    );
    expect(w.ses.tenants.get("legacy-client-tenant")?.resources).toContain(arn("shared.example"));
    expect(w.ses.tenants.get(tenantId)?.resources).not.toContain(arn("shared.example"));
    expect(w.ses.identities.has("shared.example")).toBe(true);
  });

  it.each([
    ["domain_has_messages", "core7send has 2 message(s) from busy.example"],
    ["domain_has_tokens", "Unrevoked token(s) tok_1 may send from busy.example"],
    ["domain_operation_in_flight", "Provisioning operation op_1 is waiting_dns for busy.example"],
    ["provisioner_busy", "A provisioning step is running now"],
  ])("refuses, changing nothing, when the Worker reports %s", async (code, message) => {
    const { w, tenantId } = await added("busy.example");
    w.worker.removalRefusals = [{ code, message }];
    const before = w.ses.calls.length;
    for (const args of [["busy.example"], ["busy.example", "--yes"]]) {
      await expect(run(["domain", "remove", ...args], w.deps)).rejects.toThrow(
        new RegExp(
          `Refusing to remove busy\\.example: ${message.replace(/[().]/g, "\\$&")}.*Nothing was changed`,
        ),
      );
    }
    expect(w.ses.calls.slice(before)).toEqual([]);
    expect(w.ses.tenants.get(tenantId)?.resources).toContain(arn("busy.example"));
    expect(w.worker.domains).toHaveLength(1);
  });

  it("refuses a domain core7send doesn't have", async () => {
    const w = world();
    await expect(run(["domain", "remove", "nowhere.example", "--yes"], w.deps)).rejects.toThrow(
      /404 not_found/,
    );
    expect(w.ses.calls).toEqual([]);
  });

  it("removes the record even when SES won't delete the identity, and says so", async () => {
    const { w } = await added("stuck.example");
    w.ses.replies.set(
      "DELETE /v2/email/identities/:name",
      () =>
        new Response(JSON.stringify({ message: "denied" }), {
          status: 403,
          headers: { "x-amzn-errortype": "AccessDeniedException" },
        }),
    );
    expect(await run(["domain", "remove", "stuck.example", "--yes"], w.deps)).toBe(1);
    expect(w.worker.domains).toEqual([]);
    expect(w.output.join("\n")).toMatch(/SES didn't delete the identity stuck\.example: HTTP 403/);
  });
});

describe("c7send domain add: DMARC", () => {
  /** A bound client's project, with a fake Cloudflare zone holding `records` by name. */
  async function withZone(zone: string, records: Record<string, string[]>) {
    const w = world({ CLOUDFLARE_API_TOKEN: "synthetic-zone-token" });
    await run(["tenant", "create", "Client D"], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    const projectId = w.worker.addProject(tenantId);
    const created: Array<{ type: string; name: string; content: string }> = [];
    const read: string[] = [];
    const inner = w.deps.fetch;
    w.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.host !== "api.cloudflare.com") return inner(request);
      if (request.method === "POST") {
        created.push((await request.json()) as (typeof created)[number]);
        return Response.json({ success: true, result: {} });
      }
      if (url.pathname.endsWith("/dns_records")) {
        const name = url.searchParams.get("name") ?? "";
        read.push(name);
        const result = (records[name] ?? []).map((content) => ({ type: "TXT", name, content }));
        return Response.json({ success: true, result });
      }
      const name = url.searchParams.get("name");
      return Response.json({ success: true, result: name === zone ? [{ id: "zone1", name }] : [] });
    }) as typeof fetch;
    return { w, projectId, created, read };
  }
  const dmarcCreated = (created: Array<{ name: string }>) =>
    created.filter((r) => r.name.startsWith("_dmarc.")).map((r) => r.name);

  it("keeps an existing p=reject and adds no DMARC record", async () => {
    const { w, projectId, created } = await withZone("site.example", {
      "_dmarc.site.example": ['"v=DMARC1; p=reject; pct=100"'],
    });
    w.ses.addIdentity("site.example");
    expect(
      await run(["domain", "add", "site.example", "--project", projectId, "--yes"], w.deps),
    ).toBe(0);
    expect(dmarcCreated(created)).toEqual([]);
    expect(w.output.join("\n")).toMatch(/DMARC already published at _dmarc\.site\.example, kept/);
  });

  it("adds no DMARC record under a parent that has one", async () => {
    const { w, projectId, created, read } = await withZone("site.example", {
      "_dmarc.site.example": ['"v=DMARC1; p=reject"'],
    });
    w.ses.addIdentity("mail.news.site.example");
    const args = ["domain", "add", "mail.news.site.example", "--project", projectId, "--yes"];
    expect(await run(args, w.deps)).toBe(0);
    expect(read).toEqual(
      expect.arrayContaining([
        "_dmarc.mail.news.site.example",
        "_dmarc.news.site.example",
        "_dmarc.site.example",
      ]),
    );
    expect(dmarcCreated(created)).toEqual([]);
  });

  it("plans DMARC only when its whole chain is in the zone, and then at the domain's own name", async () => {
    const { w, projectId, created } = await withZone("example.co.uk", {});
    w.ses.addIdentity("mail.example.co.uk");
    const args = ["domain", "add", "mail.example.co.uk", "--project", projectId, "--yes"];
    expect(await run(args, w.deps)).toBe(0);
    // _dmarc.co.uk is above the zone and can't be read, so nothing is planned at all.
    expect(dmarcCreated(created)).toEqual([]);
    expect(w.output.join("\n")).toMatch(/DMARC is not planned/);

    const apex = await withZone("site.example", {});
    apex.w.ses.addIdentity("news.site.example");
    const apexArgs = ["domain", "add", "news.site.example", "--project", apex.projectId, "--yes"];
    expect(await run(apexArgs, apex.w.deps)).toBe(0);
    expect(dmarcCreated(apex.created)).toEqual(["_dmarc.news.site.example"]);
  });

  it("plans no DMARC without a Cloudflare zone, never guessing a domain from its last labels", async () => {
    const w = world();
    await run(["tenant", "create", "Client E"], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    const projectId = w.worker.addProject(tenantId);
    w.ses.addIdentity("example.co.uk");
    expect(
      await run(["domain", "add", "example.co.uk", "--project", projectId, "--yes"], w.deps),
    ).toBe(0);
    const text = w.output.join("\n");
    expect(text).not.toMatch(/_dmarc\./);
    expect(text).toMatch(/DMARC is not planned/);
  });
});

describe("one client's identity never reaches another client's tenant", () => {
  /** Two bound clients, each with a project, as after `tenant create` and `project create`. */
  async function twoClients() {
    const w = world();
    await run(["tenant", "create", "Client A"], w.deps);
    await run(["tenant", "create", "Client B"], w.deps);
    const [a, b] = [...w.worker.tenants.keys()] as [string, string];
    return { w, a, b, projectA: w.worker.addProject(a), projectB: w.worker.addProject(b) };
  }
  const identityArn = (name: string) => `arn:aws:ses:${REGION}:${ACCOUNT}:identity/${name}`;
  const writesAfter = (w: ReturnType<typeof world>, from: number) =>
    w.ses.calls
      .slice(from)
      .filter((c) => c.method !== "GET" && !/\/(get|list)$/.test(c.path))
      .map((c) => `${c.method} ${c.path}`);

  it("names the client in domain add's dry run", async () => {
    const { w, projectB } = await twoClients();
    w.output.length = 0;
    await run(["domain", "add", "client-b.example", "--project", projectB], w.deps);
    expect(w.output.join("\n")).toMatch(/Client B/);
  });

  it("refuses domain add with another client's project when SES has the identity with that client", async () => {
    const { w, a, b, projectB } = await twoClients();
    w.ses.addIdentity("client-a.example");
    // Migration step 1 for Client A.
    expect(await run(["tenant", "associate", a, "--identity", "client-a.example"], w.deps)).toBe(0);
    // Step 2, with Client B's project id pasted by mistake.
    const before = w.ses.calls.length;
    await expect(
      run(["domain", "add", "client-a.example", "--project", projectB, "--yes"], w.deps),
    ).rejects.toThrow(/Client A/);
    expect(writesAfter(w, before)).toEqual([]);
    expect(w.ses.tenants.get(b)?.resources).not.toContain(identityArn("client-a.example"));
    expect(w.worker.domains).toEqual([]);
    // The dry run says so too.
    await expect(
      run(["domain", "add", "client-a.example", "--project", projectB], w.deps),
    ).rejects.toThrow(/Client A/);
  });

  it("refuses domain add for a domain core7send has registered to another client", async () => {
    const { w, b, projectA, projectB } = await twoClients();
    w.ses.addIdentity("client-a.example");
    w.worker.domains.push({ name: "client-a.example", project_id: projectA, status: "verified" });
    const before = w.ses.calls.length;
    await expect(
      run(["domain", "add", "client-a.example", "--project", projectB, "--yes"], w.deps),
    ).rejects.toThrow(/Client A/);
    // A subdomain of it, too: the parent identity covers it in SES.
    await expect(
      run(["domain", "add", "news.client-a.example", "--project", projectB, "--yes"], w.deps),
    ).rejects.toThrow(/Client A/);
    expect(writesAfter(w, before)).toEqual([]);
    expect(w.ses.tenants.get(b)?.resources).not.toContain(identityArn("client-a.example"));
    expect(w.worker.domains).toHaveLength(1);
  });

  it("refuses tenant associate for another client's identity, by core7send or by SES", async () => {
    const { w, a, b, projectA } = await twoClients();
    w.ses.addIdentity("client-a.example");
    w.worker.domains.push({ name: "client-a.example", project_id: projectA, status: "verified" });
    let before = w.ses.calls.length;
    await expect(
      run(["tenant", "associate", b, "--identity", "client-a.example"], w.deps),
    ).rejects.toThrow(/Client A/);
    await expect(
      run(["tenant", "associate", b, "--identity", "info@client-a.example"], w.deps),
    ).rejects.toThrow(/Client A/);
    expect(writesAfter(w, before)).toEqual([]);

    // Not registered in core7send, but associated in SES with Client A's tenant.
    w.ses.addIdentity("legacy-a.example");
    w.ses.tenants.get(a)?.resources.add(identityArn("legacy-a.example"));
    before = w.ses.calls.length;
    await expect(
      run(["tenant", "associate", b, "--identity", "legacy-a.example"], w.deps),
    ).rejects.toThrow(/Client A/);
    expect(writesAfter(w, before)).toEqual([]);
    expect(w.ses.tenants.get(b)?.resources).not.toContain(identityArn("legacy-a.example"));
  });

  it("still associates a client's own identity, and one only an older SES tenant has", async () => {
    const { w, a, projectA } = await twoClients();
    w.ses.addIdentity("client-a.example");
    w.ses.addTenant("legacy-client-tenant").resources.add(identityArn("client-a.example"));
    expect(await run(["tenant", "associate", a, "--identity", "client-a.example"], w.deps)).toBe(0);
    expect(w.output.join("\n")).toMatch(/legacy-client-tenant/);
    expect(
      await run(["domain", "add", "client-a.example", "--project", projectA, "--yes"], w.deps),
    ).toBe(0);
    expect(w.ses.tenants.get(a)?.resources).toContain(identityArn("client-a.example"));
    expect(w.worker.domains[0]).toMatchObject({ name: "client-a.example", associated: true });
  });
});

describe("c7send doctor", () => {
  it("inventories the SES account read-only, mapping each identity to a client", async () => {
    const w = world();
    // A client already bound in core7send, one only associated in SES, one in the map file,
    // and one nobody has claimed yet.
    const bound = w.worker.addTenant("Bound Client");
    const project = w.worker.addProject(bound);
    w.worker.domains.push({ name: "bound.example", project_id: project });
    w.ses.addIdentity("bound.example");
    const sesOnly = w.ses.addTenant("legacy-client-tenant");
    sesOnly.resources.add(`arn:aws:ses:${REGION}:${ACCOUNT}:identity/legacy.example`);
    w.ses.addIdentity("legacy.example", {
      DkimAttributes: { SigningAttributesOrigin: "EXTERNAL", Status: "SUCCESS" },
    });
    w.ses.addIdentity("news.mapped.example", { ConfigurationSetName: "old-set" });
    w.ses.addIdentity("owner@unmapped.example");
    w.ses.accountSuppressions = [
      { EmailAddress: "Bounced@Example.org", Reason: "BOUNCE" },
      { EmailAddress: "complained@example.org", Reason: "COMPLAINT" },
      { EmailAddress: "gone@example.org", Reason: "BOUNCE" },
    ];
    w.files.set("clients.json", JSON.stringify({ "mapped.example": "Mapped Client" }));

    expect(await run(["doctor", "--map", "clients.json", "--json"], w.deps)).toBe(0);
    const inventory = JSON.parse(w.output.at(-1) ?? "{}") as {
      identities: Array<{
        identity: string;
        client: string | null;
        mapped_by: string | null;
        dkim: string;
      }>;
      suppression_list: { total: number; bounce: number; complaint: number };
      unmapped: string[];
      configuration_sets: Array<{ name: string; event_destinations: string[] }>;
    };
    const byName = Object.fromEntries(inventory.identities.map((i) => [i.identity, i]));
    expect(byName["bound.example"]).toMatchObject({
      client: "Bound Client",
      mapped_by: "core7send",
    });
    expect(byName["legacy.example"]).toMatchObject({
      client: "legacy-client-tenant",
      mapped_by: "ses_tenant",
      dkim: "EXTERNAL SUCCESS",
    });
    expect(byName["news.mapped.example"]).toMatchObject({
      client: "Mapped Client",
      mapped_by: "map_file",
    });
    expect(inventory.unmapped).toEqual(["owner@unmapped.example"]);
    expect(inventory.suppression_list).toEqual({ total: 3, bounce: 2, complaint: 1 });
    expect(inventory.configuration_sets[0]?.event_destinations[0]).toMatch(/eventbridge/);

    // Counts only: no suppressed address appears in the output.
    expect(w.output.join("\n")).not.toMatch(/example\.org/i);

    // Read-only: every SES call is a read.
    const reads = /^(GET |POST \/v2\/email\/tenants\/(get|list|resources\/list)$)/;
    for (const op of w.ses.operations()) expect(op).toMatch(reads);
    // Paced at about one call a second.
    expect(Math.min(...gaps(w.ses.calls))).toBeGreaterThanOrEqual(SES_PACE_MS);
  });

  it("flags a policy change that is due", async () => {
    const w = world();
    await run(["tenant", "create", "Client J"], w.deps);
    w.clock.now += 8 * DAY_MS;
    w.output.length = 0;
    expect(await run(["doctor", "--quick"], w.deps)).toBe(1);
    expect(w.output.join("\n")).toMatch(/Policy change due for Client J/);
  });
});

describe("c7send token", () => {
  it("issues a narrowed token, sending its grants to the Worker", async () => {
    const w = world();
    const code = await run(
      [
        "token",
        "create",
        "--project",
        "prj_1",
        "--label",
        "agent",
        "--scopes",
        "messages:send, messages:read",
        "--domains",
        "shop.example",
        "--daily-limit",
        "50",
        "--expires-in",
        "30d",
      ],
      w.deps,
    );
    expect(code).toBe(0);
    const call = w.worker.calls.find((c) => c.path === "/admin/tokens");
    expect(call?.body).toEqual({
      project_id: "prj_1",
      label: "agent",
      mode: "live",
      scopes: ["messages:send", "messages:read"],
      allowed_domains: ["shop.example"],
      daily_limit: 50,
      expires_at: new Date(w.clock.now + 30 * DAY_MS).toISOString(),
    });
    expect(w.output.join("\n")).toMatch(
      /messages:send messages:read; from shop\.example; at most 50 a day; until /,
    );
  });

  it("refuses an expiry it can't read before calling the Worker", async () => {
    const w = world();
    await expect(
      run(["token", "create", "--project", "p", "--expires-in", "soon"], w.deps),
    ).rejects.toThrow(/--expires-in/);
    await expect(
      run(
        ["token", "create", "--project", "p", "--expires-in", "1d", "--expires-at", "2027-01-01"],
        w.deps,
      ),
    ).rejects.toThrow(/not both/);
    expect(w.worker.calls).toHaveLength(0);
  });
});

describe("c7send content screen", () => {
  it("sets a project's screen, refusing a mode it doesn't know before calling the Worker", async () => {
    const w = world();
    expect(await run(["project", "screen", "prj_1", "hold"], w.deps)).toBe(0);
    expect(w.worker.calls.at(-1)).toMatchObject({
      method: "PATCH",
      path: "/admin/projects/prj_1",
      body: { content_screen: "hold" },
    });
    expect(w.output.join("\n")).toMatch(/judged spam is held/);
    const calls = w.worker.calls.length;
    await expect(run(["project", "screen", "prj_1", "strict"], w.deps)).rejects.toThrow(
      /off, observe or hold/,
    );
    expect(w.worker.calls).toHaveLength(calls);
  });

  it("resumes screened mail, releasing held mail only when asked", async () => {
    const w = world();
    await run(["project", "screen-resume", "prj_1"], w.deps);
    expect(w.worker.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/admin/projects/prj_1/screen/resume",
      body: { release_held: false },
    });
    expect(w.output.join("\n")).toMatch(/stays held/);
    await run(["project", "screen-resume", "prj_1", "--release-held"], w.deps);
    expect(w.worker.calls.at(-1)?.body).toEqual({ release_held: true });
    expect(w.output.join("\n")).toMatch(/Released 3 message/);
  });

  it("releases one held message", async () => {
    const w = world();
    expect(await run(["messages", "release", "msg_1"], w.deps)).toBe(0);
    expect(w.worker.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/admin/messages/msg_1/release",
    });
  });
});

describe("c7send grant", () => {
  it("creates a workspace connection for exact domains and prints it once", async () => {
    const w = world();
    const code = await run(
      [
        "grant",
        "create",
        "--label",
        "Agency workspace",
        "--domains",
        "shop.example, blog.example",
        "--site-daily-limit",
        "200",
        "--expires-in",
        "90d",
      ],
      w.deps,
    );
    expect(code).toBe(0);
    const call = w.worker.calls.find((c) => c.path === "/admin/grants");
    expect(call?.body).toEqual({
      label: "Agency workspace",
      domains: ["shop.example", "blog.example"],
      mode: "live",
      site_daily_limit: 200,
      expires_at: new Date(w.clock.now + 90 * DAY_MS).toISOString(),
    });
    const printed = w.output.join("\n");
    expect(printed).toContain("not shown again");
    expect(printed).toContain("c7link.");
    expect(printed).toContain("at most 200 a day each");
  });

  it("requires an explicit choice for the site tokens before revoking", async () => {
    const w = world();
    await expect(run(["grant", "revoke", "cg_1"], w.deps)).rejects.toThrow(/--site-tokens/);
    expect(w.worker.calls.filter((c) => c.path.startsWith("/admin/grants"))).toHaveLength(0);

    expect(await run(["grant", "revoke", "cg_1", "--site-tokens", "keep"], w.deps)).toBe(0);
    expect(w.worker.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/admin/grants/cg_1/revoke",
      body: { site_tokens: "keep" },
    });
    expect(w.output.join("\n")).toContain("keep sending");
  });
});

describe("c7send domain add --grant", () => {
  async function client(name: string) {
    const w = world();
    await run(["tenant", "create", name], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    return { w, projectId: w.worker.addProject(tenantId) };
  }

  it("approves the registered domain for the grant the operator names, keeping the JSON plan", async () => {
    const { w, projectId } = await client("Client G");
    w.worker.addGrant("cg_workspace");

    // The dry run names the grant and approves nothing.
    expect(
      await run(
        ["domain", "add", "new-site.example", "--project", projectId, "--grant", "cg_workspace"],
        w.deps,
      ),
    ).toBe(0);
    expect(w.output.join("\n")).toContain("will be approved for grant cg_workspace");
    expect(w.worker.calls.some((c) => c.path === "/admin/grants/cg_workspace/domains")).toBe(false);

    w.output.length = 0;
    expect(
      await run(
        [
          "domain",
          "add",
          "new-site.example",
          "--project",
          projectId,
          "--grant",
          "cg_workspace",
          "--yes",
          "--json",
        ],
        w.deps,
      ),
    ).toBe(0);
    const approval = w.worker.calls.find((c) => c.path === "/admin/grants/cg_workspace/domains");
    expect(approval?.body).toEqual({ domains: ["new-site.example"] });
    // Approval comes after registration.
    const order = w.worker.calls.map((c) => `${c.method} ${c.path}`);
    expect(order.indexOf("POST /admin/grants/cg_workspace/domains")).toBeGreaterThan(
      order.indexOf("POST /admin/domains"),
    );
    const printed = JSON.parse(w.output.join("\n")) as Record<string, unknown>;
    expect(printed).toMatchObject({
      mailFromDomain: "bounce.new-site.example",
      grant: "cg_workspace",
    });
    expect(printed.plan).toBeTruthy();
  });

  it("preserves the plan if approval is uncertain after registration", async () => {
    const { w, projectId } = await client("Interrupted");
    w.worker.addGrant("cg_workspace");
    w.output.length = 0;
    const original = w.worker.handle.bind(w.worker);
    w.worker.handle = async (request) => {
      if (new URL(request.url).pathname === "/admin/grants/cg_workspace/domains")
        throw new Error("offline");
      return original(request);
    };
    expect(
      await run(
        [
          "domain",
          "add",
          "new-site.example",
          "--project",
          projectId,
          "--grant",
          "cg_workspace",
          "--yes",
          "--json",
        ],
        w.deps,
      ),
    ).toBe(1);
    expect(JSON.parse(w.output.join("\n"))).toMatchObject({
      plan: expect.any(Object),
      approval: "unconfirmed",
    });
  });

  it("refuses a revoked or unknown grant before changing anything", async () => {
    for (const [grant, state] of [
      ["cg_revoked", "revoked"],
      ["cg_missing", null],
    ] as const) {
      const { w, projectId } = await client(`Client ${grant}`);
      if (state) w.worker.addGrant(grant, state);
      const before = w.ses.calls.length;
      await expect(
        run(
          ["domain", "add", "new-site.example", "--project", projectId, "--grant", grant, "--yes"],
          w.deps,
        ),
      ).rejects.toThrow();
      expect(w.ses.writes(before)).toEqual([]);
      expect(w.worker.calls.some((c) => c.path === "/admin/domains" && c.method === "POST")).toBe(
        false,
      );
    }
  });
});
