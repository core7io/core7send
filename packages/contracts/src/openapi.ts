/**
 * Builds the OpenAPI 3.1 document of the v1 application API from the operation table and the
 * named schemas. scripts/contracts.ts writes it to openapi.json, which the Worker serves.
 */
import { z } from "zod";
import { ERRORS, type ErrorCode } from "./errors.ts";
import { OPERATIONS, type Operation } from "./operations.ts";
import { components } from "./v1.ts";

export const API_VERSION = "1.0.0";

export type JsonSchema = { [key: string]: unknown };

const ref = (id: string) => ({ $ref: `#/components/schemas/${id}` });

function withoutDialect(schema: JsonSchema): JsonSchema {
  const { $schema: _dialect, $id: _id, ...rest } = schema;
  return rest;
}

/** Every named schema as JSON Schema 2020-12, referring to the others by component id. */
export function componentSchemas(): Record<string, JsonSchema> {
  const { schemas } = z.toJSONSchema(components, {
    io: "input",
    uri: (id) => `#/components/schemas/${id}`,
  });
  return Object.fromEntries(
    Object.entries(schemas).map(([id, schema]) => [id, withoutDialect(schema as JsonSchema)]),
  );
}

/** A reference to a named schema, or the schema inline when it has no name. */
function schemaOf(schema: z.ZodType): JsonSchema {
  const id = components.get(schema)?.id;
  return id ? ref(id) : withoutDialect(z.toJSONSchema(schema, { io: "input" }) as JsonSchema);
}

const REQUEST_ID_HEADER = {
  description: "The request's id. Quote it when reporting a problem.",
  schema: { type: "string" },
};

function errorResponses(codes: readonly ErrorCode[]) {
  const byStatus = new Map<number, ErrorCode[]>();
  for (const code of codes) {
    const status = ERRORS[code].status;
    byStatus.set(status, [...(byStatus.get(status) ?? []), code]);
  }
  return Object.fromEntries(
    [...byStatus.entries()]
      .sort(([a], [b]) => a - b)
      .map(([status, list]) => [
        String(status),
        {
          description: list.map((code) => `\`${code}\`: ${ERRORS[code].description}`).join("\n\n"),
          headers: {
            "x-request-id": REQUEST_ID_HEADER,
            ...(status === 429
              ? {
                  "retry-after": {
                    description: "Seconds until the limit has room again.",
                    schema: { type: "integer" },
                  },
                }
              : {}),
          },
          content: { "application/json": { schema: ref("ErrorBody") } },
        },
      ]),
  );
}

function operationObject(operationId: string, operation: Operation) {
  return {
    operationId,
    summary: operation.summary,
    description: operation.description,
    security: [{ bearer: [operation.scope] }],
    "x-core7send-scope": operation.scope,
    ...(operation.parameters.length > 0
      ? {
          parameters: operation.parameters.map((p) => ({
            name: p.name,
            in: p.in,
            required: p.required,
            description: p.description,
            schema: schemaOf(p.schema),
          })),
        }
      : {}),
    ...(operation.body
      ? {
          requestBody: {
            required: true,
            content: { "application/json": { schema: schemaOf(operation.body) } },
          },
        }
      : {}),
    responses: {
      ...Object.fromEntries(
        Object.entries(operation.responses).map(([status, response]) => [
          status,
          {
            description: response.description,
            headers: { "x-request-id": REQUEST_ID_HEADER },
            content: { "application/json": { schema: schemaOf(response.schema) } },
          },
        ]),
      ),
      ...errorResponses(operation.errors),
    },
  };
}

export function openApiDocument() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [operationId, operation] of Object.entries(OPERATIONS) as Array<[string, Operation]>) {
    paths[operation.path] ??= {};
    (paths[operation.path] as Record<string, unknown>)[operation.method] = operationObject(
      operationId,
      operation,
    );
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "core7send application API",
      version: API_VERSION,
      description:
        "Transactional email for applications and agents. Each credential is scoped on the " +
        "server to one project, its operations, and the domains it may send from; no request " +
        "field can change them. Every error has the ErrorBody shape, with a code from " +
        "x-core7send-errors.",
    },
    servers: [{ url: "/" }],
    paths,
    components: {
      schemas: componentSchemas(),
      securitySchemes: {
        bearer: {
          type: "http",
          scheme: "bearer",
          description: "An application credential: `c7s.<token id>.<secret>`.",
        },
      },
    },
    "x-core7send-errors": Object.fromEntries(
      Object.entries(ERRORS).map(([code, spec]) => [
        code,
        { status: spec.status, retryable: spec.retryable },
      ]),
    ),
  };
}
