/**
 * Writes the artifacts derived from @core7send/contracts:
 *
 * - packages/contracts/openapi.json, the OpenAPI document the Worker serves;
 * - packages/client/src/wire.ts, the SDK's dependency-free wire types and constants.
 *
 * `node scripts/contracts.ts` writes them; `--check` fails if either differs from what the
 * contracts produce now. The type printer covers the JSON Schema subset the contract schemas
 * produce (objects, records, arrays, unions, enums, references) and fails on anything else, so a
 * new construct is noticed rather than mistranslated.
 */
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  DELIVERY_EVENTS,
  DOMAIN_STATUSES,
  ERRORS,
  MESSAGE_STATUSES,
  OPERATIONS,
  SCOPES,
} from "@core7send/contracts";
import { componentSchemas, type JsonSchema, openApiDocument } from "@core7send/contracts/openapi";

const root = fileURLToPath(new URL("..", import.meta.url));
const OPENAPI_PATH = "packages/contracts/openapi.json";
const WIRE_PATH = "packages/client/src/wire.ts";

function wrap(text: string, indent: string, width = 100): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line && indent.length + 3 + line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function jsdoc(description: unknown, indent: string): string {
  if (typeof description !== "string" || description.length === 0) return "";
  const lines = wrap(description.replace(/\*\//g, "*\\/"), indent);
  if (lines.length === 1) return `${indent}/** ${lines[0]} */\n`;
  return `${indent}/**\n${lines.map((l) => `${indent} * ${l}`).join("\n")}\n${indent} */\n`;
}

function unsupported(schema: JsonSchema): never {
  throw new Error(`scripts/contracts.ts can't print this schema: ${JSON.stringify(schema)}`);
}

/** A nullable field keeps its description on the non-null member of the union. */
function descriptionOf(schema: JsonSchema): unknown {
  if (schema.description !== undefined) return schema.description;
  const members = Array.isArray(schema.anyOf) ? (schema.anyOf as JsonSchema[]) : [];
  return members.find((member) => member.description !== undefined)?.description;
}

/** Joins union members on one line, or one per line when that would be too long. */
function union(members: string[], indent: string): string {
  const line = members.join(" | ");
  if (indent.length + line.length <= 80 || members.some((m) => m.includes("\n"))) return line;
  return members.map((m) => `\n${indent}  | ${m}`).join("");
}

function printType(schema: JsonSchema, indent: string): string {
  if (typeof schema.$ref === "string") {
    const match = /^#\/components\/schemas\/([A-Za-z0-9]+)$/.exec(schema.$ref);
    return match?.[1] ?? unsupported(schema);
  }
  if (Array.isArray(schema.anyOf)) {
    return union(
      (schema.anyOf as JsonSchema[]).map((s) => printType(s, indent)),
      indent,
    );
  }
  if (Array.isArray(schema.enum)) {
    return union(
      schema.enum.map((v) => JSON.stringify(v)),
      indent,
    );
  }
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  return types.map((type) => printSingle(type, schema, indent)).join(" | ");
}

function printSingle(type: unknown, schema: JsonSchema, indent: string): string {
  switch (type) {
    case "string":
      return "string";
    case "integer":
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array":
      return `Array<${printType(schema.items as JsonSchema, indent)}>`;
    case "object": {
      const properties = schema.properties as Record<string, JsonSchema> | undefined;
      if (!properties) {
        const values = schema.additionalProperties;
        if (values && typeof values === "object") {
          return `Record<string, ${printType(values as JsonSchema, indent)}>`;
        }
        return unsupported(schema);
      }
      return printObject(schema, properties, indent);
    }
    default:
      return unsupported(schema);
  }
}

function printObject(
  schema: JsonSchema,
  properties: Record<string, JsonSchema>,
  indent: string,
): string {
  const required = new Set((schema.required as string[] | undefined) ?? []);
  const inner = `${indent}  `;
  const members = Object.entries(properties).map(
    ([name, property]) =>
      // An optional field may hold undefined, which JSON leaves out, as zod's own types allow.
      `${jsdoc(descriptionOf(property), inner)}${inner}${name}${required.has(name) ? `: ${printType(property, inner)}` : `?: ${printType(property, inner)} | undefined`};`,
  );
  return `{\n${members.join("\n")}\n${indent}}`;
}

function printComponent(id: string, schema: JsonSchema): string {
  const doc = jsdoc(schema.description, "");
  if (schema.type === "object" && schema.properties) {
    return `${doc}export interface ${id} ${printType(schema, "")}\n`;
  }
  const type = printType(schema, "");
  return `${doc}export type ${id} =${type.startsWith("\n") ? "" : " "}${type};\n`;
}

/** A literal in TypeScript style: identifier keys unquoted, one entry per line. */
function literal(value: unknown, indent: string): string {
  if (Array.isArray(value)) {
    return `[\n${value.map((v) => `${indent}  ${literal(v, `${indent}  `)},`).join("\n")}\n${indent}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    const key = (k: string) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k));
    const flat = entries.every(([, v]) => v === null || typeof v !== "object");
    const line = `{ ${entries.map(([k, v]) => `${key(k)}: ${JSON.stringify(v)}`).join(", ")} }`;
    if (flat && indent.length + line.length <= 80) return line;
    return `{\n${entries.map(([k, v]) => `${indent}  ${key(k)}: ${literal(v, `${indent}  `)},`).join("\n")}\n${indent}}`;
  }
  return JSON.stringify(value);
}

function constant(name: string, value: unknown): string {
  return `export const ${name} = ${literal(value, "")} as const;\n`;
}

function wireModule(): string {
  const components = Object.entries(componentSchemas())
    .map(([id, schema]) => printComponent(id, schema))
    .join("\n");
  const errors = Object.fromEntries(
    Object.entries(ERRORS).map(([code, spec]) => [
      code,
      { status: spec.status, retryable: spec.retryable },
    ]),
  );
  const operationScopes = Object.fromEntries(
    Object.entries(OPERATIONS).map(([id, operation]) => [id, operation.scope]),
  );
  return [
    "// Generated by scripts/contracts.ts from @core7send/contracts. Do not edit; run",
    "// `pnpm contracts` after changing the contracts.\n",
    components,
    constant("SCOPES", SCOPES),
    constant("MESSAGE_STATUSES", MESSAGE_STATUSES),
    constant("DELIVERY_EVENTS", DELIVERY_EVENTS),
    constant("DOMAIN_STATUSES", DOMAIN_STATUSES),
    "/** Each error code's HTTP status, and whether the identical request may succeed later. */",
    constant("ERRORS", errors),
    "export type ErrorCode = keyof typeof ERRORS;\n",
    "/** The scope each operation requires. */",
    constant("OPERATION_SCOPES", operationScopes),
  ].join("\n");
}

const outputs: Array<[string, string]> = [
  [OPENAPI_PATH, `${JSON.stringify(openApiDocument(), null, 2)}\n`],
  [WIRE_PATH, wireModule()],
];

const check = process.argv.includes("--check");
const drifted: string[] = [];
for (const [path, content] of outputs) {
  const file = `${root}${path}`;
  if (check) {
    const current = await readFile(file, "utf8").catch(() => null);
    if (current !== content) drifted.push(path);
  } else {
    await writeFile(file, content);
  }
}
if (drifted.length > 0) {
  console.error(
    `Out of date: ${drifted.join(", ")}. Run \`pnpm contracts\` and commit the result.`,
  );
  process.exitCode = 1;
} else {
  console.log(check ? "contracts: generated files are current" : "contracts: written");
}
