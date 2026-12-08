/**
 * Adopting an existing SES tenant: `tenant create --adopt` and `tenant bind --adopt`, against the
 * fake SES account and the fake Worker. Every name and domain is synthetic.
 */
import { describe, expect, it } from "vitest";
import { SES_PACE_MS } from "../../src/cli/context.ts";
import { run } from "../../src/cli/run.ts";
import { ACCOUNT, gaps, ok, REGION, type World, world } from "./fake-world.ts";

const policyArn = (policy: string, region = REGION) =>
  `arn:aws:ses:${region}:aws:reputation-policy/${policy}`;
const identityArn = (name: string) => `arn:aws:ses:${REGION}:${ACCOUNT}:identity/${name}`;
const CONFIGURATION_SET = `arn:aws:ses:${REGION}:${ACCOUNT}:configuration-set/core7send`;

/** The reads an adoption makes, then its one write. */
const ADOPTION_READS = [
  "POST /v2/email/tenants/get",
  "GET /v2/email/reputation/entities/RESOURCE/:arn",
  "POST /v2/email/tenants/resources/list",
];
const ASSOCIATE = "POST /v2/email/tenants/resources";

/** An SES tenant as the owner's existing ones are: business-named, Standard, TENANT, enabled. */
function existingTenant(w: World, name = "northwind-mail") {
  const tenant = w.ses.addTenant(name, { scope: "TENANT", policy: policyArn("standard") });
  w.ses.addIdentity("northwind.example");
  tenant.resources.add(identityArn("northwind.example"));
  return tenant;
}

describe("c7send tenant create --adopt", () => {
  it("binds an existing SES tenant as it is, with one SES write after every check", async () => {
    const w = world();
    const sesTenant = existingTenant(w);
    const before = { ...sesTenant, resources: [...sesTenant.resources] };

    expect(await run(["tenant", "create", "Northwind", "--adopt", "northwind-mail"], w.deps)).toBe(
      0,
    );

    // Three reads, then the association of core7send's configuration set; nothing else.
    expect(w.ses.operations()).toEqual([...ADOPTION_READS, ASSOCIATE]);
    expect(w.ses.calls.at(-1)?.body).toEqual({
      TenantName: "northwind-mail",
      ResourceArn: CONFIGURATION_SET,
    });
    expect(Math.min(...gaps(w.ses.calls))).toBeGreaterThanOrEqual(SES_PACE_MS);
    // Its policy, scope, statuses, name and identity association are untouched.
    expect(sesTenant).toMatchObject({
      TenantName: before.TenantName,
      TenantId: before.TenantId,
      policy: before.policy,
      scope: "TENANT",
      SendingStatus: "ENABLED",
      customer: "ENABLED",
    });
    expect([...sesTenant.resources]).toEqual([...before.resources, CONFIGURATION_SET]);

    // The Worker checked before the tenant was made and before the SES write.
    const order = w.sequence.filter((c) =>
      /bindings\/check|POST \/admin\/tenants$|resources$|\/binding$/.test(c),
    );
    expect(order).toEqual([
      "worker POST /admin/bindings/check",
      "worker POST /admin/tenants",
      `ses ${ASSOCIATE}`,
      expect.stringMatching(/^worker POST \/admin\/tenants\/ten_\w+\/binding$/),
    ]);
    const check = w.worker.calls.find((c) => c.path === "/admin/bindings/check");
    expect(check?.body).toMatchObject({ tenant_id: null, ownership: "adopted" });

    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    expect(w.worker.bindingFor(tenantId)).toMatchObject({
      aws_account_id: ACCOUNT,
      region: REGION,
      ses_tenant_name: "northwind-mail",
      ses_tenant_id: sesTenant.TenantId,
      ses_tenant_arn: sesTenant.TenantArn,
      configuration_set: "core7send",
      reputation_policy: "standard",
      policy_next: null,
      policy_next_at: null,
      suppression_scope: "TENANT",
      ses_status: "ENABLED",
      ownership: "adopted",
    });
    expect(w.output.join("\n")).toMatch(/AdoptedTenantNames/);
  });

  it("keeps a Strict policy, ACCOUNT scope and a disabled status as SES reports them", async () => {
    const w = world();
    const tenantId = w.worker.addTenant("Contoso");
    const sesTenant = w.ses.addTenant("contoso_mail", {
      policy: policyArn("strict"),
      scope: "ACCOUNT",
      SendingStatus: "DISABLED",
      customer: "DISABLED",
    });
    expect(await run(["tenant", "bind", tenantId, "--adopt", "contoso_mail"], w.deps)).toBe(0);
    expect(w.ses.operations()).toEqual([...ADOPTION_READS, ASSOCIATE]);
    expect(sesTenant).toMatchObject({
      policy: policyArn("strict"),
      scope: "ACCOUNT",
      SendingStatus: "DISABLED",
      customer: "DISABLED",
    });
    expect(w.worker.bindingFor(tenantId)).toMatchObject({
      reputation_policy: "strict",
      policy_next: null,
      suppression_scope: "ACCOUNT",
      ses_status: "DISABLED",
      ownership: "adopted",
    });
    expect(w.output.join("\n")).toMatch(/held until SES enables it/);
  });

  it("leaves the generated path for new businesses as it was", async () => {
    const w = world();
    existingTenant(w);
    await run(["tenant", "create", "Northwind", "--adopt", "northwind-mail"], w.deps);
    expect(await run(["tenant", "create", "New Business"], w.deps)).toBe(0);
    const id = [...w.worker.tenants.keys()].at(-1) as string;
    expect(w.ses.tenants.get(id)?.policy).toBe(policyArn("none"));
    expect(w.worker.bindingFor(id)).toMatchObject({
      ses_tenant_name: id,
      reputation_policy: "none",
      policy_next: "standard",
      ownership: "managed",
    });
    expect(w.ses.tenants.get("northwind-mail")?.policy).toBe(policyArn("standard"));
  });

  it("refuses --adopt with a policy, and a name SES can't have or core7send reserves", async () => {
    const cases: Array<[string[], RegExp]> = [
      [["--adopt", "northwind-mail", "--policy", "none"], /keeps the SES tenant's own policy/],
      [["--adopt", "northwind-mail", "--observe-days", "0"], /keeps the SES tenant's own policy/],
      [["--adopt", "north*"], /isn't an SES tenant name/],
      [["--adopt", ""], /isn't an SES tenant name/],
      [["--adopt", "x".repeat(65)], /isn't an SES tenant name/],
      [["--adopt", `ten_${"0".repeat(25)}9`], /core7send's own ten_ namespace/],
    ];
    for (const [flags, message] of cases) {
      const w = world();
      existingTenant(w);
      await expect(run(["tenant", "create", "Northwind", ...flags], w.deps)).rejects.toThrow(
        message,
      );
      expect(w.ses.calls, flags.join(" ")).toEqual([]);
      expect(w.worker.tenants.size).toBe(0);
    }
  });
});

describe("an adoption stops on anything SES or the Worker doesn't confirm", () => {
  /** Replaces SES's GetTenant reply for the synthetic tenant with `tenant`. */
  const getTenantReply = (tenant: Record<string, unknown>) => () => ok({ Tenant: tenant });
  const good = {
    TenantName: "northwind-mail",
    TenantId: "t1",
    TenantArn: `arn:aws:ses:${REGION}:${ACCOUNT}:tenant/northwind-mail/t1`,
    SendingStatus: "ENABLED",
    SuppressionAttributes: { SuppressionScope: "TENANT" },
  };

  const cases: Array<[string, (w: World) => void, RegExp]> = [
    ["a missing tenant", (w) => w.ses.tenants.delete("northwind-mail"), /no tenant named/],
    [
      "a reply without the tenant",
      (w) => w.ses.replies.set("POST /v2/email/tenants/get", () => ok({})),
      /has no tenant/,
    ],
    [
      "a reply that isn't JSON",
      (w) =>
        w.ses.replies.set(
          "POST /v2/email/tenants/get",
          () => new Response("<html>", { status: 200 }),
        ),
      /has no tenant/,
    ],
    [
      "another tenant's name",
      (w) =>
        w.ses.replies.set(
          "POST /v2/email/tenants/get",
          getTenantReply({ ...good, TenantName: "Northwind-Mail" }),
        ),
      /names another tenant/,
    ],
    [
      "no tenant id",
      (w) =>
        w.ses.replies.set("POST /v2/email/tenants/get", getTenantReply({ ...good, TenantId: "" })),
      /has no tenant id/,
    ],
    [
      "an ARN naming another id",
      (w) =>
        w.ses.replies.set(
          "POST /v2/email/tenants/get",
          getTenantReply({ ...good, TenantArn: good.TenantArn.replace("/t1", "/t2") }),
        ),
      /ARN that isn't tenant\/<name>\/<id>/,
    ],
    [
      "an ARN without the name",
      (w) =>
        w.ses.replies.set(
          "POST /v2/email/tenants/get",
          getTenantReply({ ...good, TenantArn: `arn:aws:ses:${REGION}:${ACCOUNT}:tenant/t1` }),
        ),
      /ARN that isn't tenant\/<name>\/<id>/,
    ],
    [
      "another region",
      (w) =>
        w.ses.replies.set(
          "POST /v2/email/tenants/get",
          getTenantReply({ ...good, TenantArn: good.TenantArn.replace(REGION, "eu-west-1") }),
        ),
      /is in eu-west-1, not us-east-1/,
    ],
    [
      "an unknown sending status",
      (w) =>
        w.ses.replies.set(
          "POST /v2/email/tenants/get",
          getTenantReply({ ...good, SendingStatus: "PAUSED" }),
        ),
      /no sending status core7send knows/,
    ],
    [
      "no suppression scope",
      (w) =>
        w.ses.replies.set(
          "POST /v2/email/tenants/get",
          getTenantReply({ ...good, SuppressionAttributes: undefined }),
        ),
      /doesn't give its suppression scope/,
    ],
    [
      "an unknown reputation policy",
      (w) => {
        const t = w.ses.tenants.get("northwind-mail");
        if (t) t.policy = policyArn("lenient");
      },
      /reputation policy core7send doesn't know/,
    ],
    [
      "another region's reputation policy",
      (w) => {
        const t = w.ses.tenants.get("northwind-mail");
        if (t) t.policy = policyArn("standard", "eu-west-1");
      },
      /reputation policy core7send doesn't know/,
    ],
    [
      "a reputation entity for another resource",
      (w) =>
        w.ses.replies.set("GET /v2/email/reputation/entities/RESOURCE/:arn", () =>
          ok({
            ReputationEntity: {
              ReputationEntityReference: `${good.TenantArn}x`,
              ReputationManagementPolicy: policyArn("standard"),
            },
          }),
        ),
      /is about another resource/,
    ],
    [
      "a refused reputation read",
      (w) =>
        w.ses.replies.set(
          "GET /v2/email/reputation/entities/RESOURCE/:arn",
          () =>
            new Response("{}", {
              status: 403,
              headers: { "x-amzn-errortype": "AccessDeniedException" },
            }),
        ),
      /GetReputationEntity failed: HTTP 403/,
    ],
    [
      "another account than the Worker's",
      (w) => {
        const other = good.TenantArn.replace(ACCOUNT, "999999999999");
        w.ses.replies.set(
          "POST /v2/email/tenants/get",
          getTenantReply({ ...good, TenantArn: other }),
        );
        w.ses.replies.set("GET /v2/email/reputation/entities/RESOURCE/:arn", () =>
          ok({
            ReputationEntity: {
              ReputationEntityReference: other,
              ReputationManagementPolicy: policyArn("standard"),
            },
          }),
        );
        // Its identity is in that account too, so the reply is consistent and the Worker decides.
        w.ses.replies.set("POST /v2/email/tenants/resources/list", () =>
          ok({
            TenantResources: [
              { ResourceArn: identityArn("northwind.example").replace(ACCOUNT, "999999999999") },
            ],
          }),
        );
      },
      /400 invalid_request/,
    ],
  ];

  for (const [what, arrange, message] of cases) {
    it(`refuses ${what} before any write`, async () => {
      for (const command of [
        ["tenant", "create", "Northwind"],
        ["tenant", "bind"],
      ]) {
        const w = world();
        existingTenant(w);
        const argv =
          command[1] === "bind" ? [...command, w.worker.addTenant("Northwind")] : [...command];
        arrange(w);
        await expect(run([...argv, "--adopt", "northwind-mail"], w.deps)).rejects.toThrow(message);
        expect(w.ses.writes()).toEqual([]);
        expect(w.worker.bindings.size).toBe(0);
        // `tenant create` refuses before it makes the core7send tenant.
        expect(w.worker.tenants.size).toBe(command[1] === "bind" ? 1 : 0);
      }
    });
  }
});

describe("adopting the same SES tenant again", () => {
  async function adopted() {
    const w = world();
    const sesTenant = existingTenant(w);
    await run(["tenant", "create", "Northwind", "--adopt", "northwind-mail"], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    return { w, sesTenant, tenantId };
  }

  it("is a no-op that only reads", async () => {
    const { w, tenantId } = await adopted();
    const before = w.ses.calls.length;
    expect(await run(["tenant", "bind", tenantId, "--adopt", "northwind-mail"], w.deps)).toBe(0);
    expect(w.ses.operations().slice(before)).toEqual(["POST /v2/email/tenants/get"]);
    expect(w.worker.bindings.size).toBe(1);
    expect(w.output.at(-1)).toMatch(/already bound/);
  });

  it("refuses another SES tenant for a bound tenant", async () => {
    const { w, tenantId } = await adopted();
    w.ses.addTenant("other-mail");
    const before = w.ses.calls.length;
    await expect(
      run(["tenant", "bind", tenantId, "--adopt", "other-mail"], w.deps),
    ).rejects.toThrow(/already bound to the SES tenant northwind-mail, not other-mail/);
    expect(w.ses.calls.length).toBe(before);
  });

  it("refuses an SES tenant that was deleted and made again under the name", async () => {
    const { w, tenantId } = await adopted();
    w.ses.tenants.delete("northwind-mail");
    w.ses.addTenant("northwind-mail", {
      TenantId: "t9",
      TenantArn: `arn:aws:ses:${REGION}:${ACCOUNT}:tenant/northwind-mail/t9`,
    });
    const before = w.ses.calls.length;
    await expect(
      run(["tenant", "bind", tenantId, "--adopt", "northwind-mail"], w.deps),
    ).rejects.toThrow(/deleted and made again/);
    expect(w.ses.writes(before)).toEqual([]);
  });

  it("refuses it for another client, before any write or new tenant", async () => {
    const { w } = await adopted();
    const other = w.worker.addTenant("Other Client");
    const before = w.ses.calls.length;
    await expect(
      run(["tenant", "create", "Other", "--adopt", "northwind-mail"], w.deps),
    ).rejects.toThrow(/already bound to Northwind/);
    await expect(
      run(["tenant", "bind", other, "--adopt", "northwind-mail"], w.deps),
    ).rejects.toThrow(/already bound to Northwind/);
    expect(w.ses.writes(before)).toEqual([]);
    expect(w.worker.tenants.size).toBe(2);
    expect(w.worker.bindingFor(other)).toBeNull();
  });

  it("refuses an alias the CLI can't see when the Worker's check does", async () => {
    // The Worker holds a binding under another name for the same SES tenant id.
    const { w, sesTenant } = await adopted();
    const [binding] = [...w.worker.bindings.values()] as [Record<string, unknown>];
    binding.ses_tenant_name = "renamed-record";
    binding.ses_tenant_arn = `${sesTenant.TenantArn}-old`;
    const other = w.worker.addTenant("Other Client");
    const before = w.ses.calls.length;
    await expect(
      run(["tenant", "bind", other, "--adopt", "northwind-mail"], w.deps),
    ).rejects.toThrow(/409 ses_tenant_bound/);
    expect(w.ses.writes(before)).toEqual([]);
  });
});

describe("adoption and other clients' identities", () => {
  it("refuses an SES tenant carrying an identity core7send has registered to another client", async () => {
    const w = world();
    const client = w.worker.addTenant("Client B");
    const project = w.worker.addProject(client);
    w.worker.domains.push({ name: "b.example", project_id: project, status: "verified" });
    const shared = w.ses.addTenant("shared-mail", { scope: "TENANT" });
    w.ses.addIdentity("news.b.example");
    shared.resources.add(identityArn("news.b.example"));

    await expect(
      run(["tenant", "create", "Client A", "--adopt", "shared-mail"], w.deps),
    ).rejects.toThrow(
      /news\.b\.example associated, and core7send has b\.example registered to Client B/,
    );
    expect(w.ses.writes()).toEqual([]);
    expect(w.worker.tenants.size).toBe(1);
  });

  /** Client A adopted its SES tenant, which carries a domain core7send hasn't registered yet. */
  async function adoptedAndManaged() {
    const w = world();
    existingTenant(w);
    await run(["tenant", "create", "Northwind", "--adopt", "northwind-mail"], w.deps);
    await run(["tenant", "create", "Client B"], w.deps);
    const [a, b] = [...w.worker.tenants.keys()] as [string, string];
    return { w, a, b, projectA: w.worker.addProject(a), projectB: w.worker.addProject(b) };
  }

  it("refuses tenant associate --identity of an adopted client's domain to another client", async () => {
    const { w, b } = await adoptedAndManaged();
    const before = w.ses.calls.length;
    await expect(
      run(["tenant", "associate", b, "--identity", "northwind.example"], w.deps),
    ).rejects.toThrow(/SES tenant northwind-mail of Northwind/);
    expect(w.ses.writes(before)).toEqual([]);
    expect(w.ses.tenants.get(b)?.resources).not.toContain(identityArn("northwind.example"));
  });

  it("refuses domain add of an adopted client's domain to another client", async () => {
    const { w, projectB } = await adoptedAndManaged();
    const before = w.ses.calls.length;
    await expect(
      run(["domain", "add", "northwind.example", "--project", projectB, "--yes"], w.deps),
    ).rejects.toThrow(/SES tenant northwind-mail of Northwind/);
    await expect(
      run(["domain", "add", "northwind.example", "--project", projectB], w.deps),
    ).rejects.toThrow(/Northwind/);
    expect(w.ses.writes(before)).toEqual([]);
    expect(w.worker.domains).toEqual([]);
  });

  it("still onboards the adopted client's own domain", async () => {
    const { w, a, projectA } = await adoptedAndManaged();
    expect(
      await run(["domain", "add", "northwind.example", "--project", projectA, "--yes"], w.deps),
    ).toBe(0);
    expect(w.ses.tenants.get("northwind-mail")?.resources).toContain(
      identityArn("northwind.example"),
    );
    expect(w.worker.domains[0]).toMatchObject({ name: "northwind.example", associated: true });
    expect(w.ses.tenants.get(a)).toBeUndefined();
  });

  it("prints domain add's plan with --json, its records ready for core7web", async () => {
    const { w, projectA } = await adoptedAndManaged();
    w.output.length = 0;
    expect(
      await run(
        ["domain", "add", "northwind.example", "--project", projectA, "--yes", "--json"],
        w.deps,
      ),
    ).toBe(0);
    const printed = JSON.parse(w.output.join("\n")) as {
      plan: { steps: Array<{ action: string; record: { purpose: string } }> };
      mailFromDomain: string;
    };
    expect(printed.mailFromDomain).toBe("bounce.northwind.example");
    expect(printed.plan.steps.map((s) => s.record.purpose)).toEqual(
      expect.arrayContaining(["dkim", "mail_from_mx", "mail_from_spf"]),
    );
  });

  it("still refuses an identity associated with an unbound ten_ SES tenant", async () => {
    const { w, b } = await adoptedAndManaged();
    w.ses.addIdentity("orphan.example");
    w.ses.addTenant(`ten_${"z".repeat(26)}`).resources.add(identityArn("orphan.example"));
    const before = w.ses.calls.length;
    await expect(
      run(["tenant", "associate", b, "--identity", "orphan.example"], w.deps),
    ).rejects.toThrow(/the core7send tenant ten_z+/);
    expect(w.ses.writes(before)).toEqual([]);
  });
});

describe("an adopted tenant's pause and suppressions", () => {
  it("pauses and resumes as before, saying who else it reaches", async () => {
    const w = world();
    const sesTenant = existingTenant(w);
    await run(["tenant", "create", "Northwind", "--adopt", "northwind-mail"], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    w.output.length = 0;
    expect(await run(["tenant", "pause", tenantId], w.deps)).toBe(0);
    expect(sesTenant.customer).toBe("DISABLED");
    expect(w.worker.tenants.get(tenantId)?.paused).toBe(true);
    expect(w.output.join("\n")).toMatch(/every sender that sends as it, not only core7send/);
    expect(await run(["tenant", "resume", tenantId], w.deps)).toBe(0);
    expect(sesTenant.customer).toBe("ENABLED");
    expect(w.worker.tenants.get(tenantId)?.paused).toBe(false);
  });

  it("seeds core7send's list from the tenant's own SES list, changing no SES entry", async () => {
    const w = world();
    existingTenant(w);
    await run(["tenant", "create", "Northwind", "--adopt", "northwind-mail"], w.deps);
    const [tenantId] = [...w.worker.tenants.keys()] as [string];
    w.ses.accountSuppressions = [{ EmailAddress: "Account-Only@Example.org", Reason: "BOUNCE" }];
    const own = new Map([
      ["Tenant-Only@Example.org", "COMPLAINT"],
      ["shared@example.org", "BOUNCE"],
    ]);
    w.ses.tenantSuppressions.set("northwind-mail", new Map(own));
    w.output.length = 0;

    expect(await run(["suppressions", "copy", "--tenant", tenantId, "--yes"], w.deps)).toBe(0);
    expect([...(w.worker.suppressions.get(tenantId)?.entries() ?? [])].sort()).toEqual([
      ["account-only@example.org", "bounce"],
      ["shared@example.org", "bounce"],
      ["tenant-only@example.org", "complaint"],
    ]);
    const imports = w.worker.calls.filter((c) => c.path.endsWith("/suppressions/import"));
    expect(imports.map((c) => (c.body as { source: string }).source)).toEqual([
      "ses_account",
      "ses_tenant",
    ]);
    // The tenant's existing entries are as they were; the account's was added.
    const after = w.ses.tenantSuppressions.get("northwind-mail");
    for (const [address, reason] of own) expect(after?.get(address)).toBe(reason);
    expect(after?.get("Account-Only@Example.org")).toBe("BOUNCE");
    expect(w.ses.writes().filter((op) => /suppression/.test(op))).toEqual([
      "PUT /v2/email/suppression/addresses",
    ]);
    expect(w.output.join("\n")).toMatch(
      /gained 3 entries \(1 from the account list, 2 from the tenant's own\)/,
    );
    expect(w.output.join("\n")).not.toMatch(/example\.org/i);
  });
});

describe("a retired binding keeps its SES tenant's identities its client's", () => {
  /**
   * Client A adopted northwind-mail, which carries northwind.example, a domain core7send hasn't
   * registered. A's binding was then retired and the SES tenant kept in AWS, as the refusal to
   * bind it again says to.
   */
  async function retiredAdoption() {
    const w = world();
    const sesTenant = existingTenant(w);
    await run(["tenant", "create", "Northwind", "--adopt", "northwind-mail"], w.deps);
    await run(["tenant", "create", "Client B"], w.deps);
    const [a, b] = [...w.worker.tenants.keys()] as [string, string];
    const projectA = w.worker.addProject(a);
    const projectB = w.worker.addProject(b);
    w.worker.retire(String(w.worker.bindingFor(a)?.id));
    return { w, a, b, projectA, projectB, sesTenant };
  }

  it("refuses tenant associate --identity, domain add and adoption by another client", async () => {
    const { w, b, projectB } = await retiredAdoption();
    const before = w.ses.calls.length;
    await expect(
      run(["tenant", "associate", b, "--identity", "northwind.example"], w.deps),
    ).rejects.toThrow(
      /SES tenant northwind-mail of Northwind \(ten_\w+\), whose binding was retired/,
    );
    await expect(
      run(["domain", "add", "northwind.example", "--project", projectB, "--yes"], w.deps),
    ).rejects.toThrow(
      /SES tenant northwind-mail of Northwind \(ten_\w+\), whose binding was retired/,
    );
    await expect(
      run(["tenant", "create", "Other", "--adopt", "northwind-mail"], w.deps),
    ).rejects.toThrow(/409 binding_retired/);
    expect(w.ses.writes(before)).toEqual([]);
    expect(w.ses.tenants.get(b)?.resources).not.toContain(identityArn("northwind.example"));
    expect(w.worker.domains).toEqual([]);
    expect(w.worker.tenants.size).toBe(2);
  });

  it("lets the same client use it with its next SES tenant", async () => {
    const { w, a, projectA } = await retiredAdoption();
    expect(await run(["tenant", "bind", a], w.deps)).toBe(0);
    expect(
      await run(["domain", "add", "northwind.example", "--project", projectA, "--yes"], w.deps),
    ).toBe(0);
    expect(w.ses.tenants.get(a)?.resources).toContain(identityArn("northwind.example"));
    expect(w.worker.domains[0]).toMatchObject({ name: "northwind.example", project_id: projectA });
  });

  it("tells an SES tenant made again under the name from the retired one", async () => {
    const { w, b, sesTenant } = await retiredAdoption();
    // The owner deleted northwind-mail in AWS, made it again and associated the domain with it.
    w.ses.tenants.delete("northwind-mail");
    const recreated = w.ses.addTenant("northwind-mail", { scope: "TENANT" });
    recreated.resources.add(identityArn("northwind.example"));
    expect(recreated.TenantId).not.toBe(sesTenant.TenantId);
    // Unbound, it is only noted, like any SES tenant no core7send tenant is bound to.
    w.output.length = 0;
    expect(await run(["tenant", "associate", b, "--identity", "northwind.example"], w.deps)).toBe(
      0,
    );
    expect(w.output.join("\n")).toMatch(/northwind-mail, which no core7send tenant is bound to/);
    expect(w.ses.tenants.get(b)?.resources).toContain(identityArn("northwind.example"));
  });

  it("lets another client adopt the SES tenant made again, and use its domain", async () => {
    const { w, b } = await retiredAdoption();
    w.ses.tenants.delete("northwind-mail");
    w.ses
      .addTenant("northwind-mail", { scope: "TENANT" })
      .resources.add(identityArn("northwind.example"));
    expect(await run(["tenant", "create", "Contoso", "--adopt", "northwind-mail"], w.deps)).toBe(0);
    const c = [...w.worker.tenants.keys()].at(-1) as string;
    const projectC = w.worker.addProject(c);
    expect(
      await run(["domain", "add", "northwind.example", "--project", projectC, "--yes"], w.deps),
    ).toBe(0);
    expect(w.worker.domains).toEqual([
      expect.objectContaining({ name: "northwind.example", project_id: projectC }),
    ]);
    // It is now Contoso's, not Northwind's.
    await expect(
      run(["tenant", "associate", b, "--identity", "northwind.example"], w.deps),
    ).rejects.toThrow(/northwind\.example is registered in core7send to Contoso/);
  });

  it("refuses an identity of the target's own SES tenant made again without a re-bind", async () => {
    const w = world();
    await run(["tenant", "create", "Client A"], w.deps);
    const [a] = [...w.worker.tenants.keys()] as [string];
    // Deleted in AWS and made again under the name, while the binding still records the old one.
    w.ses.tenants.delete(a);
    w.ses.addTenant(a).resources.add(identityArn("news.a.example"));
    w.ses.addIdentity("news.a.example");
    const before = w.ses.calls.length;
    await expect(
      run(["tenant", "associate", a, "--identity", "news.a.example"], w.deps),
    ).rejects.toThrow(
      /SES's tenant ten_\w+ is now t[\w-]+, not the bound t[\w-]+: it was deleted and made again/,
    );
    expect(w.ses.writes(before)).toEqual([]);
  });

  it("keeps the managed re-bind of a ten_ SES tenant made again working", async () => {
    const w = world();
    await run(["tenant", "create", "Client A"], w.deps);
    await run(["tenant", "create", "Client B"], w.deps);
    const [a, b] = [...w.worker.tenants.keys()] as [string, string];
    w.ses.addIdentity("news.a.example");
    expect(await run(["tenant", "associate", a, "--identity", "news.a.example"], w.deps)).toBe(0);
    // The re-bind procedure: retire, delete the SES tenant in AWS, bind again.
    const old = w.ses.tenants.get(a);
    w.worker.retire(String(w.worker.bindingFor(a)?.id));
    w.ses.tenants.delete(a);
    expect(await run(["tenant", "bind", a], w.deps)).toBe(0);
    const renewed = w.ses.tenants.get(a);
    expect(renewed?.TenantId).not.toBe(old?.TenantId);
    expect(w.worker.bindingFor(a)).toMatchObject({
      ses_tenant_name: a,
      ses_tenant_id: renewed?.TenantId,
    });
    expect(await run(["tenant", "associate", a, "--identity", "news.a.example"], w.deps)).toBe(0);
    const before = w.ses.calls.length;
    await expect(
      run(["tenant", "associate", b, "--identity", "news.a.example"], w.deps),
    ).rejects.toThrow(/SES tenant ten_\w+ of Client A/);
    expect(w.ses.writes(before)).toEqual([]);
  });
});

/** An SES reply for a list operation that answers `pages` in turn, then the last again. */
function pages(...bodies: unknown[]) {
  let call = 0;
  return () => ok(bodies[Math.min(call++, bodies.length - 1)]);
}

describe("an SES tenant's resource list that can't show whose its identities are stops adoption", () => {
  /** Client B has b.example registered; shared-mail carries news.b.example. */
  function arrange() {
    const w = world();
    const client = w.worker.addTenant("Client B");
    w.worker.domains.push({
      name: "b.example",
      project_id: w.worker.addProject(client),
      status: "verified",
    });
    const shared = w.ses.addTenant("shared-mail", { scope: "TENANT" });
    w.ses.addIdentity("news.b.example");
    shared.resources.add(identityArn("news.b.example"));
    return w;
  }
  const LIST = "POST /v2/email/tenants/resources/list";
  const foreign = identityArn("news.b.example");

  const cases: Array<[string, () => Response]> = [
    [
      "an identity without its ARN",
      pages({ TenantResources: [{ ResourceType: "EMAIL_IDENTITY" }] }),
    ],
    ["an entry with neither ARN nor type", pages({ TenantResources: [{}] })],
    ["an entry that isn't an object", pages({ TenantResources: ["news.b.example"] })],
    [
      "an ARN in another account",
      pages({
        TenantResources: [
          { ResourceType: "EMAIL_IDENTITY", ResourceArn: foreign.replace(ACCOUNT, "999999999999") },
        ],
      }),
    ],
    [
      "an ARN that isn't an SES resource's",
      pages({ TenantResources: [{ ResourceArn: "news.b.example" }] }),
    ],
    [
      "a type its ARN contradicts",
      pages({ TenantResources: [{ ResourceType: "CONFIGURATION_SET", ResourceArn: foreign }] }),
    ],
    [
      "a type its ARN contradicts, in SES's own form",
      pages({ TenantResources: [{ ResourceType: "configuration-set", ResourceArn: foreign }] }),
    ],
    ["a list that isn't one", pages({ TenantResources: { ResourceArn: foreign } })],
    ["no list", pages({})],
    ["a next token that isn't one", pages({ TenantResources: [], NextToken: 42 })],
    [
      "a malformed second page",
      pages(
        {
          TenantResources: [{ ResourceType: "CONFIGURATION_SET", ResourceArn: CONFIGURATION_SET }],
          NextToken: "page-2",
        },
        { TenantResources: [{ ResourceType: "EMAIL_IDENTITY" }] },
      ),
    ],
  ];

  for (const [what, reply] of cases) {
    it(`refuses ${what} before anything is recorded or written`, async () => {
      for (const command of ["create", "bind"]) {
        const w = arrange();
        w.ses.replies.set(LIST, reply);
        const argv =
          command === "bind"
            ? ["tenant", "bind", w.worker.addTenant("Client A")]
            : ["tenant", "create", "Client A"];
        await expect(run([...argv, "--adopt", "shared-mail"], w.deps)).rejects.toThrow(
          /SES's ListTenantResources reply for shared-mail .*Nothing was changed/,
        );
        expect(w.ses.writes(), `${command}: ${what}`).toEqual([]);
        expect(w.worker.bindings.size).toBe(0);
        expect(w.worker.tenants.size).toBe(command === "bind" ? 2 : 1);
        expect(w.worker.calls.some((c) => c.path === "/admin/bindings/check")).toBe(false);
      }
    });
  }

  it("still adopts with configuration sets, templates and untyped identities, or nothing", async () => {
    for (const list of [
      [
        {
          ResourceType: "CONFIGURATION_SET",
          ResourceArn: `arn:aws:ses:${REGION}:${ACCOUNT}:configuration-set/legacy-site`,
        },
        {
          ResourceType: "EMAIL_TEMPLATE",
          ResourceArn: `arn:aws:ses:${REGION}:${ACCOUNT}:template/welcome`,
        },
        { ResourceArn: identityArn("northwind.example") },
        { ResourceType: "EMAIL_IDENTITY", ResourceArn: identityArn("orders@northwind.example") },
      ],
      // As SES answers: each resource typed by its ARN's kind.
      [
        { ResourceType: "identity", ResourceArn: identityArn("northwind.example") },
        {
          ResourceType: "configuration-set",
          ResourceArn: `arn:aws:ses:${REGION}:${ACCOUNT}:configuration-set/legacy-site`,
        },
      ],
      [],
    ]) {
      const w = world();
      existingTenant(w);
      w.ses.replies.set(LIST, pages({ TenantResources: list }));
      expect(
        await run(["tenant", "create", "Northwind", "--adopt", "northwind-mail"], w.deps),
      ).toBe(0);
      expect(w.ses.writes()).toEqual([ASSOCIATE]);
    }
  });
});

describe("an identity's SES tenant list that can't show whose it is stops the identity guard", () => {
  /** Northwind adopted northwind-mail, which carries the unregistered northwind.example. */
  async function arrange() {
    const w = world();
    const sesTenant = existingTenant(w);
    await run(["tenant", "create", "Northwind", "--adopt", "northwind-mail"], w.deps);
    await run(["tenant", "create", "Client B"], w.deps);
    const b = [...w.worker.tenants.keys()].at(-1) as string;
    return { w, b, projectB: w.worker.addProject(b), sesTenant };
  }
  const LIST = "POST /v2/email/resources/tenants/list";
  const arn = identityArn("northwind.example");

  const cases: Array<[string, (id: string) => () => Response]> = [
    [
      "another client's SES tenant id without its name",
      (id) => pages({ ResourceTenants: [{ TenantId: id, ResourceArn: arn }] }),
    ],
    [
      "a name without the SES tenant id",
      () => pages({ ResourceTenants: [{ TenantName: "northwind-mail", ResourceArn: arn }] }),
    ],
    [
      "an SES tenant id core7send bound under another name",
      (id) =>
        pages({
          ResourceTenants: [{ TenantName: "renamed-mail", TenantId: id, ResourceArn: arn }],
        }),
    ],
    ["an entry that isn't an object", () => pages({ ResourceTenants: [null] })],
    [
      "an association of another resource",
      () =>
        pages({
          ResourceTenants: [
            {
              TenantName: "legacy-mail",
              TenantId: "t77",
              ResourceArn: identityArn("other.example"),
            },
          ],
        }),
    ],
    ["a list that isn't one", () => pages({ ResourceTenants: "northwind-mail" })],
    ["no list", () => pages({})],
    ["a next token that isn't one", () => pages({ ResourceTenants: [], NextToken: 42 })],
    [
      "a malformed second page",
      (id) =>
        pages(
          { ResourceTenants: [], NextToken: "page-2" },
          { ResourceTenants: [{ TenantId: id }] },
        ),
    ],
  ];

  for (const [what, reply] of cases) {
    it(`refuses ${what}, for tenant associate and domain add, before any write`, async () => {
      const { w, b, projectB, sesTenant } = await arrange();
      w.ses.replies.set(LIST, reply(sesTenant.TenantId));
      const before = w.ses.calls.length;
      for (const argv of [
        ["tenant", "associate", b, "--identity", "northwind.example"],
        ["domain", "add", "northwind.example", "--project", projectB, "--yes"],
      ]) {
        await expect(run(argv, w.deps), argv.join(" ")).rejects.toThrow(
          /SES's ListResourceTenants reply for northwind\.example .*Nothing was changed/,
        );
      }
      expect(w.ses.writes(before)).toEqual([]);
      expect(w.ses.tenants.get(b)?.resources).not.toContain(arn);
      expect(w.worker.domains).toEqual([]);
    });
  }

  it("goes on with an empty list", async () => {
    const { w, b, projectB } = await arrange();
    w.ses.addIdentity("fresh.example");
    w.ses.replies.set(LIST, pages({ ResourceTenants: [] }));
    expect(await run(["tenant", "associate", b, "--identity", "fresh.example"], w.deps)).toBe(0);
    expect(
      await run(["domain", "add", "fresh.example", "--project", projectB, "--yes"], w.deps),
    ).toBe(0);
    expect(w.worker.domains).toEqual([
      expect.objectContaining({ name: "fresh.example", project_id: projectB }),
    ]);
  });
});
