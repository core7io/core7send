import { describe, expect, it } from "vitest";
import { formatMailbox, normalizeAddress, parseMailbox } from "../src/shared/address.ts";

describe("addresses", () => {
  it("normalizes the domain and refuses unsafe input", () => {
    expect(normalizeAddress("Jane@Example.COM")).toBe("Jane@example.com");
    expect(normalizeAddress("a@b")).toBeNull();
    expect(normalizeAddress("a@b.c\r\nBcc: x@y.z")).toBeNull();
    expect(normalizeAddress("a..b@example.com")).toBeNull();
    expect(normalizeAddress("<a@example.com>")).toBeNull();
  });

  it("parses and formats display names", () => {
    expect(parseMailbox("Site Name <hello@site.example>")).toEqual({
      address: "hello@site.example",
      name: "Site Name",
    });
    expect(parseMailbox('"Smith, Jane" <j@site.example>')).toEqual({
      address: "j@site.example",
      name: "Smith, Jane",
    });
    expect(formatMailbox({ address: "j@site.example", name: "Smith, Jane" })).toBe(
      '"Smith, Jane" <j@site.example>',
    );
    expect(formatMailbox({ address: "c@site.example", name: "Café" })).toBe(
      "=?UTF-8?B?Q2Fmw6k=?= <c@site.example>",
    );
  });
});
