import { describe, expect, it } from "vitest";
import { type DnsRecord, dmarcNames, planDomain, unquoteTxt } from "../src/dns/plan.ts";

function plan(
  existing: Record<string, DnsRecord[]> = {},
  overrides: Partial<Parameters<typeof planDomain>[0]> = {},
) {
  const domain = overrides.domain ?? "site.example";
  return planDomain({
    domain,
    mailFromDomain: `bounce.${domain}`,
    region: "us-east-1",
    dkimTokens: ["aaa", "bbb", "ccc"],
    dmarcNames: dmarcNames(domain),
    existing: new Map(Object.entries(existing)),
    ...overrides,
  });
}

describe("DNS plan", () => {
  it("creates every record on an empty zone, including a monitoring DMARC policy", () => {
    const result = plan();
    expect(result.conflicts).toBe(0);
    expect(result.steps.map((s) => [s.action, s.record.type, s.record.name])).toEqual([
      ["create", "CNAME", "aaa._domainkey.site.example"],
      ["create", "CNAME", "bbb._domainkey.site.example"],
      ["create", "CNAME", "ccc._domainkey.site.example"],
      ["create", "MX", "bounce.site.example"],
      ["create", "TXT", "bounce.site.example"],
      ["create", "TXT", "_dmarc.site.example"],
    ]);
    expect(result.steps.at(-1)?.record.content).toBe("v=DMARC1; p=none;");
  });

  it("leaves matching records alone and keeps an existing DMARC policy", () => {
    const result = plan({
      "aaa._domainkey.site.example": [
        { type: "CNAME", name: "aaa._domainkey.site.example", content: "aaa.dkim.amazonses.com." },
      ],
      "bounce.site.example": [
        {
          type: "MX",
          name: "bounce.site.example",
          content: "feedback-smtp.us-east-1.amazonses.com",
          priority: 10,
        },
        {
          type: "TXT",
          name: "bounce.site.example",
          content: '"v=spf1 include:amazonses.com ~all"',
        },
      ],
      "_dmarc.site.example": [
        { type: "TXT", name: "_dmarc.site.example", content: '"v=DMARC1; p=reject;"' },
      ],
    });
    expect(result.steps.filter((s) => s.action === "exists")).toHaveLength(3);
    expect(result.steps.some((s) => s.record.purpose === "dmarc")).toBe(false);
    expect(result.dmarc).toEqual({
      state: "exists",
      name: "_dmarc.site.example",
      existing: "v=DMARC1; p=reject;",
    });
  });

  it("reports clashes instead of overwriting them", () => {
    const result = plan({
      "bounce.site.example": [
        {
          type: "MX",
          name: "bounce.site.example",
          content: "mx.other-provider.example",
          priority: 5,
        },
        {
          type: "TXT",
          name: "bounce.site.example",
          content: '"v=spf1 include:other.example -all"',
        },
      ],
      "bbb._domainkey.site.example": [
        { type: "TXT", name: "bbb._domainkey.site.example", content: '"v=DKIM1; p=..."' },
      ],
    });
    expect(result.conflicts).toBe(3);
    const reasons = result.steps
      .filter((s) => s.action === "conflict")
      .map((s) => s.record.purpose);
    expect(reasons.sort()).toEqual(["dkim", "mail_from_mx", "mail_from_spf"]);
  });

  it("never plans DMARC under a parent that has a policy, at any depth", () => {
    const reject = (name: string) => ({
      [name]: [{ type: "TXT", name, content: '"v=DMARC1; p=reject; pct=100"' }],
    });
    for (const domain of ["news.site.example", "a.b.news.site.example"]) {
      const result = plan(reject("_dmarc.site.example"), { domain });
      expect(result.dmarc).toMatchObject({ state: "exists", name: "_dmarc.site.example" });
      expect(result.steps.some((s) => s.record.purpose === "dmarc")).toBe(false);
    }
    // A policy on an intermediate parent, not only the zone's apex, is found and kept.
    const result = plan(reject("_dmarc.news.site.example"), { domain: "a.b.news.site.example" });
    expect(result.dmarc).toMatchObject({ state: "exists", name: "_dmarc.news.site.example" });
    expect(result.steps.some((s) => s.record.purpose === "dmarc")).toBe(false);
  });

  it("reads every parent below the TLD, and plans only at the domain's own name", () => {
    expect(dmarcNames("mail.example.co.uk")).toEqual([
      "_dmarc.mail.example.co.uk",
      "_dmarc.example.co.uk",
      "_dmarc.co.uk",
    ]);
    const result = plan({}, { domain: "example.co.uk" });
    expect(result.dmarc).toEqual({ state: "planned", name: "_dmarc.example.co.uk" });
    expect(
      result.steps.filter((s) => s.record.purpose === "dmarc").map((s) => s.record.name),
    ).toEqual(["_dmarc.example.co.uk"]);
    expect(result.steps.some((s) => s.record.name === "_dmarc.co.uk")).toBe(false);
  });

  it("plans no DMARC when the chain couldn't be read", () => {
    const result = plan({}, { domain: "example.co.uk", dmarcNames: null });
    expect(result.dmarc).toEqual({ state: "unknown" });
    expect(result.steps.some((s) => s.record.purpose === "dmarc")).toBe(false);
  });

  it("joins split TXT strings", () => {
    expect(unquoteTxt('"v=spf1 " "include:amazonses.com ~all"')).toBe(
      "v=spf1 include:amazonses.com ~all",
    );
  });
});
