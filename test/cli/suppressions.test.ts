import { describe, expect, it } from "vitest";
import { SES_PACE_MS } from "../../src/cli/context.ts";
import { run } from "../../src/cli/run.ts";
import { gaps, world } from "./fake-world.ts";

const ACCOUNT_LIST = [
  { EmailAddress: "Bounced@Example.org", Reason: "BOUNCE" },
  { EmailAddress: "complained@example.org", Reason: "COMPLAINT" },
  { EmailAddress: "gone@example.org", Reason: "BOUNCE" },
];

async function migratingTenant() {
  const w = world();
  await run(["tenant", "create", "Client"], w.deps);
  const [tenantId] = [...w.worker.tenants.keys()] as [string];
  w.ses.accountSuppressions = ACCOUNT_LIST.map((e) => ({ ...e }));
  w.output.length = 0;
  return { w, tenantId };
}

const puts = (w: ReturnType<typeof world>) =>
  w.ses.calls.filter((c) => c.method === "PUT" && c.path === "/v2/email/suppression/addresses");

describe("c7send suppressions copy", () => {
  it("shows what it would copy without changing anything", async () => {
    const { w, tenantId } = await migratingTenant();
    expect(await run(["suppressions", "copy", "--tenant", tenantId], w.deps)).toBe(0);
    expect(w.output.join("\n")).toMatch(/Account list: 3\. .*To copy: 3/);
    expect(puts(w)).toHaveLength(0);
    expect(w.worker.suppressions.get(tenantId)).toBeUndefined();
  });

  it("copies the account list into the tenant's SES list and core7send's, paced", async () => {
    const { w, tenantId } = await migratingTenant();
    expect(await run(["suppressions", "copy", "--tenant", tenantId, "--yes"], w.deps)).toBe(0);

    // SES stores addresses with their case, and matches them exactly.
    expect([...(w.ses.tenantSuppressions.get(tenantId)?.entries() ?? [])]).toEqual([
      ["Bounced@Example.org", "BOUNCE"],
      ["complained@example.org", "COMPLAINT"],
      ["gone@example.org", "BOUNCE"],
    ]);
    expect([...(w.worker.suppressions.get(tenantId)?.entries() ?? [])]).toEqual([
      ["bounced@example.org", "bounce"],
      ["complained@example.org", "complaint"],
      ["gone@example.org", "bounce"],
    ]);
    expect(Math.min(...gaps(puts(w)))).toBeGreaterThanOrEqual(SES_PACE_MS);
    expect(w.output.join("\n")).toMatch(/Complete: all 3 account entries/);
    expect(w.output.join("\n")).not.toMatch(/example\.org/i);
  });

  it("resumes after an interruption without repeating what it copied", async () => {
    const { w, tenantId } = await migratingTenant();
    w.ses.failPutAt = 2;
    await expect(
      run(["suppressions", "copy", "--tenant", tenantId, "--yes"], w.deps),
    ).rejects.toThrow(/after 1 of 3\. Re-run to resume/);
    expect(w.ses.tenantSuppressions.get(tenantId)?.size).toBe(1);

    const before = puts(w).length;
    expect(await run(["suppressions", "copy", "--tenant", tenantId, "--yes"], w.deps)).toBe(0);
    expect(puts(w).length - before).toBe(2);
    expect(w.ses.tenantSuppressions.get(tenantId)?.size).toBe(3);
  });
});

describe("c7send tenant suppression-scope", () => {
  it("refuses TENANT scope until the copy is complete, then switches", async () => {
    const { w, tenantId } = await migratingTenant();
    await expect(
      run(["tenant", "suppression-scope", tenantId, "tenant", "--yes"], w.deps),
    ).rejects.toThrow(/3 of 3 account entries are not in the tenant's list/);
    expect(w.ses.tenants.get(tenantId)?.scope).toBe("ACCOUNT");

    await run(["suppressions", "copy", "--tenant", tenantId, "--yes"], w.deps);
    expect(await run(["tenant", "suppression-scope", tenantId, "tenant", "--yes"], w.deps)).toBe(0);
    expect(w.ses.tenants.get(tenantId)?.scope).toBe("TENANT");
    expect(w.worker.bindingFor(tenantId)?.suppression_scope).toBe("TENANT");
    const call = w.ses.calls.find((c) => c.path === "/v2/email/tenant/suppression");
    expect(call?.body).toEqual({
      TenantName: tenantId,
      SuppressionScope: "TENANT",
      SuppressedReasons: ["BOUNCE", "COMPLAINT"],
    });
  });
});

describe("c7send suppressions export", () => {
  it("writes the tenant's lists to a new private file and prints only a count", async () => {
    const { w, tenantId } = await migratingTenant();
    await run(["suppressions", "copy", "--tenant", tenantId, "--yes"], w.deps);
    w.ses.tenantSuppressions.get(tenantId)?.set("ses-only@example.org", "COMPLAINT");
    w.output.length = 0;

    expect(
      await run(
        ["suppressions", "export", "--tenant", tenantId, "--out", "client.json", "--include-ses"],
        w.deps,
      ),
    ).toBe(0);
    const exported = JSON.parse(w.files.get("client.json") ?? "{}") as {
      count: number;
      suppressions: Array<{ address: string; sources: string[] }>;
    };
    expect(exported.count).toBe(4);
    expect(
      exported.suppressions.find((s) => s.address === "ses-only@example.org")?.sources,
    ).toEqual(["ses_tenant"]);
    expect(exported.suppressions.find((s) => s.address === "gone@example.org")?.sources).toEqual([
      "core7send",
      "ses_tenant",
    ]);
    expect(w.output.join("\n")).toBe("Wrote 4 suppressions to client.json (readable only by you).");

    // Never overwrites an existing file.
    await expect(
      run(["suppressions", "export", "--tenant", tenantId, "--out", "client.json"], w.deps),
    ).rejects.toThrow(/exists/);
  });
});
