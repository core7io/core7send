/**
 * The bootstrap's AdoptedTenantNames parameter, which extends the sender's `ses:TenantName`
 * condition. What CloudFormation renders from it is inspected with cfn-lint's own YAML reader;
 * see docs/TENANTS.md.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ADOPTED_TENANT_NAMES, SES_TENANT_NAME } from "../../src/shared/ses-tenants.ts";

const template = readFileSync(new URL("../../infra/aws/bootstrap.yaml", import.meta.url), "utf8");

/** The value of `key:` in the `AdoptedTenantNames` parameter block. */
function parameterField(key: string): string | undefined {
  const block = /\n {2}AdoptedTenantNames:\n((?: {4}.*\n| {6}.*\n)+)/.exec(template)?.[1] ?? "";
  return new RegExp(`\\n? {4}${key}: (.*)\\n`).exec(block)?.[1];
}

describe("AdoptedTenantNames", () => {
  it("is validated by the same pattern core7send uses, defaulting to none", () => {
    expect(parameterField("AllowedPattern")).toBe(JSON.stringify(ADOPTED_TENANT_NAMES.source));
    expect(parameterField("Type")).toBe("String");
    expect(parameterField("Default")).toBe('""');
  });

  it("takes exact SES tenant names and nothing IAM would read as a pattern or variable", () => {
    const accepted = ["", "acme-mail", "acme-mail,contoso_mail", "A,b-2,c_3", "x".repeat(64)];
    const refused = [
      "*",
      "ten_*",
      "acme-*",
      "acme?",
      "acme-mail,*",
      `\${aws:username}`,
      `\${*}`,
      "acme mail",
      "acme-mail, contoso_mail",
      "acme-mail,",
      ",acme-mail",
      "acme-mail,,contoso_mail",
      "acme.mail",
      "acme/mail",
      "x".repeat(65),
      "acme-mail\ncontoso",
    ];
    for (const value of accepted) expect(ADOPTED_TENANT_NAMES.test(value), value).toBe(true);
    for (const value of refused) expect(ADOPTED_TENANT_NAMES.test(value), value).toBe(false);
    // Each listed name is one that SES itself allows.
    for (const name of "acme-mail,contoso_mail".split(","))
      expect(SES_TENANT_NAME.test(name)).toBe(true);
  });

  it("feeds only the sender's ses:TenantName condition, after ten_*", () => {
    const uses = template.match(/\$\{AdoptedTenantNames\}|!Ref AdoptedTenantNames/g) ?? [];
    expect(uses).toEqual(["!Ref AdoptedTenantNames", `\${AdoptedTenantNames}`]);
    expect(template).toMatch(
      /ses:TenantName: !If\n\s+- HasAdoptedTenants\n\s+- !Split \[",", !Sub "ten_\*,\$\{AdoptedTenantNames\}"\]\n\s+- ten_\*\n/,
    );
    expect(template).toMatch(/HasAdoptedTenants: !Not \[!Equals \[!Ref AdoptedTenantNames, ""\]\]/);
  });
});

/**
 * The sender policy as CloudFormation renders it from the template, read with a reader for the
 * small part of YAML the template's SenderUser and Conditions use. Anything else in them fails
 * the test rather than being guessed.
 */
type Yaml = string | Yaml[] | { [key: string]: Yaml };
type Line = { indent: number; text: string };

const KEY = /^([A-Za-z0-9_:.-]+):(?: (.*))?$/;

function blockLines(heading: string): Line[] {
  const all = template.split("\n");
  const start = all.indexOf(heading);
  if (start < 0) throw new Error(`no ${heading.trim()} in the template`);
  const indent = heading.length - heading.trimStart().length;
  const lines: Line[] = [];
  for (const raw of all.slice(start + 1)) {
    const text = raw.trim();
    if (text === "" || text.startsWith("#")) continue;
    const at = raw.length - raw.trimStart().length;
    if (at <= indent) break;
    lines.push({ indent: at, text });
  }
  return lines;
}

function tagged(name: string, value: Yaml): Yaml {
  if (name === "Ref") return { Ref: value };
  return {
    [`Fn::${name}`]: name === "GetAtt" && typeof value === "string" ? value.split(".") : value,
  };
}

function inline(source: string): Yaml {
  const text = source.trim();
  const tag = /^!(\w+) (.+)$/.exec(text);
  if (tag) return tagged(tag[1] as string, inline(tag[2] as string));
  if (text.startsWith("[") && text.endsWith("]")) {
    const items: string[] = [];
    let depth = 0;
    let quoted = false;
    let from = 1;
    for (let i = 1; i < text.length - 1; i++) {
      const c = text[i];
      if (c === '"') quoted = !quoted;
      else if (!quoted && c === "[") depth++;
      else if (!quoted && c === "]") depth--;
      else if (!quoted && depth === 0 && c === ",") {
        items.push(text.slice(from, i));
        from = i + 1;
      }
    }
    items.push(text.slice(from, -1));
    return items.map(inline);
  }
  if (text.startsWith('"')) return JSON.parse(text) as string;
  if (/^[{|>&*]/.test(text)) throw new Error(`YAML this reader doesn't take: ${text}`);
  return text;
}

function node(lines: Line[], at: { i: number }, indent: number): Yaml {
  if ((lines[at.i] as Line).text.startsWith("- ")) {
    const items: Yaml[] = [];
    while (lines[at.i]?.indent === indent && lines[at.i]?.text.startsWith("- ")) {
      const rest = (lines[at.i] as Line).text.slice(2);
      if (KEY.test(rest)) {
        lines[at.i] = { indent: indent + 2, text: rest };
        items.push(node(lines, at, indent + 2));
      } else {
        at.i++;
        items.push(value(rest, lines, at, indent));
      }
    }
    return items;
  }
  const map: Record<string, Yaml> = {};
  while (lines[at.i]?.indent === indent) {
    const entry = KEY.exec((lines[at.i] as Line).text);
    if (!entry) throw new Error(`not a mapping entry: ${lines[at.i]?.text}`);
    at.i++;
    map[entry[1] as string] = value(entry[2] ?? "", lines, at, indent);
  }
  return map;
}

/** What follows `key:` or `- `: inline, or a block on the lines below, possibly tagged. */
function value(text: string, lines: Line[], at: { i: number }, indent: number): Yaml {
  const below = () => {
    const next = lines[at.i];
    if (!next || next.indent <= indent) throw new Error(`nothing below ${text}`);
    return node(lines, at, next.indent);
  };
  const bareTag = /^!(\w+)$/.exec(text);
  if (bareTag) return tagged(bareTag[1] as string, below());
  return text === "" ? below() : inline(text);
}

interface Deployment {
  partition: string;
  region: string;
  account: string;
  configurationSet: string;
  queueName: string;
}

function render(names: string, at: Deployment) {
  const lines = blockLines("  SenderUser:");
  const sender = node(lines, { i: 0 }, lines[0]?.indent ?? 0) as {
    Properties: { Policies: Array<{ PolicyDocument: Yaml }> };
  };
  const conditions = node(blockLines("Conditions:"), { i: 0 }, 2) as Record<string, Yaml>;
  const refs: Record<string, string> = {
    "AWS::Partition": at.partition,
    "AWS::Region": at.region,
    "AWS::AccountId": at.account,
    ConfigurationSetName: at.configurationSet,
    AdoptedTenantNames: names,
  };
  const ref = (name: string) => {
    const found = refs[name];
    if (found === undefined) throw new Error(`no value for ${name}`);
    return found;
  };
  const resolve = (yaml: Yaml): unknown => {
    if (typeof yaml === "string") return yaml;
    if (Array.isArray(yaml)) return yaml.map(resolve);
    const [key, arg] = Object.entries(yaml)[0] ?? [];
    const args = arg as Yaml[];
    switch (Object.keys(yaml).length === 1 ? key : "") {
      case "Ref":
        return ref(arg as string);
      case "Fn::Sub":
        return (arg as string).replace(/\$\{([^}]+)\}/g, (_, name: string) => ref(name));
      case "Fn::If":
        return resolve(
          resolve(conditions[args[0] as string] as Yaml) ? (args[1] as Yaml) : (args[2] as Yaml),
        );
      case "Fn::Split":
        return String(resolve(args[1] as Yaml)).split(args[0] as string);
      case "Fn::Not":
        return !resolve(args[0] as Yaml);
      case "Fn::Equals":
        return resolve(args[0] as Yaml) === resolve(args[1] as Yaml);
      case "Fn::GetAtt":
        if ((args as string[]).join(".") !== "EventsDeadLetterQueue.Arn") break;
        return `arn:${at.partition}:sqs:${at.region}:${at.account}:${at.queueName}`;
      default:
        if (!key?.startsWith("Fn::")) {
          return Object.fromEntries(Object.entries(yaml).map(([k, v]) => [k, resolve(v)]));
        }
    }
    throw new Error(`an intrinsic this test doesn't resolve: ${JSON.stringify(yaml)}`);
  };
  const policies = sender.Properties.Policies;
  const documents = policies.map((p) => resolve(p.PolicyDocument)) as Array<{
    Statement: Array<{ Condition?: { StringLike: { "ses:TenantName": unknown } } }>;
  }>;
  return {
    policies: policies.length,
    tenantNames: documents[0]?.Statement[0]?.Condition?.StringLike["ses:TenantName"],
    // IAM doesn't count whitespace; every inline policy of a user counts toward one limit.
    characters: documents.reduce((sum, d) => sum + JSON.stringify(d).length, 0),
  };
}

/** IAM's limit on all of an IAM user's inline policies together, in characters. */
const IAM_USER_INLINE_LIMIT = 2048;
/** Every ARN part at or beyond its longest: the longest partition, a region code longer than any AWS has, the longest names the template and SQS allow. */
const LONGEST: Deployment = {
  partition: "aws-us-gov",
  region: "xx-xxxxxxxxxxxxxx-1",
  account: "123456789012",
  configurationSet: "c".repeat(64),
  queueName: "q".repeat(80),
};
const SHORT: Deployment = {
  partition: "aws",
  region: "us-east-1",
  account: "123456789012",
  configurationSet: "core7send",
  queueName: "core7send-EventsDeadLetterQueue-ABCDEFGHIJKL",
};

/** Whether CloudFormation takes the value: the template's own pattern and length. */
function accepted(value: string): boolean {
  const pattern = new RegExp(JSON.parse(parameterField("AllowedPattern") ?? '""') as string);
  return pattern.test(value) && value.length <= Number(parameterField("MaxLength"));
}

/** `count` distinct valid SES tenant names of `length` characters, or 2 where 1 can't be distinct. */
function names(count: number, length: number): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
  return Array.from({ length: count }, (_, i) => {
    const head =
      (alphabet[i % 64] as string) + (i >= 64 ? (alphabet[Math.floor(i / 64)] as string) : "");
    return head.padEnd(length, "x").slice(0, Math.max(length, head.length));
  }).join(",");
}

describe("the sender policy CloudFormation renders", () => {
  it("is ten_* alone without adopted names, and ten_* plus exactly the names with them", () => {
    expect(render("", SHORT)).toMatchObject({ policies: 1, tenantNames: "ten_*" });
    expect(render("acme-mail,contoso_mail", SHORT).tenantNames).toEqual([
      "ten_*",
      "acme-mail",
      "contoso_mail",
    ]);
  });

  it("stays within IAM's inline limit for every list the parameter accepts", () => {
    // The parameter bounds the count, at 15, and each name, at 64: the worst list is 15 of 64.
    for (let count = 1; count <= 15; count++) {
      for (const length of [1, 64]) {
        const list = names(count, length);
        expect(accepted(list), `${count} of ${length}`).toBe(true);
        const rendered = render(list, LONGEST);
        expect(rendered.tenantNames).toEqual(["ten_*", ...list.split(",")]);
        expect(rendered.characters, `${count} of ${length}`).toBeLessThanOrEqual(
          IAM_USER_INLINE_LIMIT,
        );
      }
    }
    expect(render(names(15, 64), LONGEST).characters).toBeGreaterThan(1800);
  });

  it("refuses a 16th name, however short, which is what keeps it within the limit", () => {
    for (const length of [1, 2, 64])
      expect(accepted(names(16, length)), `16 of ${length}`).toBe(false);
    // The review's list: 350 short names in 985 characters, under the length limit alone.
    const many = names(350, 1);
    expect(many.length).toBe(985);
    expect(accepted(many)).toBe(false);
    expect(render(many, SHORT).characters).toBeGreaterThan(IAM_USER_INLINE_LIMIT);
    expect(accepted(names(15, 65))).toBe(false);
  });
});
