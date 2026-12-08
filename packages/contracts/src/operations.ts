/**
 * The operations of the v1 application API: route, required scope, request and answers. The
 * Worker authorizes each route by its operation's scope, and the OpenAPI document is built from
 * this table.
 */
import { z } from "zod";
import type { ErrorCode } from "./errors.ts";
import {
  DomainList,
  IdempotencyKey,
  LogList,
  MessageList,
  MessageStatus,
  type Scope,
  SendEmailRequest,
} from "./v1.ts";

export interface Parameter {
  name: string;
  in: "header" | "path" | "query";
  required: boolean;
  schema: z.ZodType;
  description: string;
}

export interface Operation {
  method: "get" | "post";
  /** The OpenAPI path, with `{name}` parameters. */
  path: string;
  scope: Scope;
  summary: string;
  description: string;
  parameters: readonly Parameter[];
  body?: z.ZodType;
  responses: Partial<Record<200 | 202, { schema: z.ZodType; description: string }>>;
  errors: readonly ErrorCode[];
}

/** Errors every authenticated operation can answer. */
const AUTH_ERRORS: readonly ErrorCode[] = [
  "unauthorized",
  "token_revoked",
  "token_expired",
  "insufficient_scope",
  "internal_error",
];

export const OPERATIONS = {
  cancelMessage: {
    method: "post",
    path: "/v1/messages/{id}/cancel",
    scope: "messages:cancel",
    summary: "Cancel queued mail",
    description:
      "Stops queued mail atomically before dispatch. Repeats return the cancelled message. " +
      "A cancelled message has status failed and error cancelled_by_application. " +
      "Dispatching, uncertain, sent and other final messages cannot be recalled.",
    parameters: [
      {
        name: "id",
        in: "path",
        required: true,
        schema: MessageStatus.shape.id,
        description: "The message to cancel.",
      },
    ],
    responses: { 200: { schema: MessageStatus, description: "The cancelled message." } },
    errors: [...AUTH_ERRORS, "not_found", "message_not_cancellable"],
  },
  listLogs: {
    method: "get",
    path: "/v1/logs",
    scope: "logs:read",
    summary: "Read operational logs",
    description:
      "Only this credential's logs, newest first. Follow next as before; logs are retained 30 days.",
    parameters: [
      {
        name: "before",
        in: "query",
        required: false,
        schema: z.string(),
        description: "The next cursor from a previous page.",
      },
      {
        name: "limit",
        in: "query",
        required: false,
        schema: z.string(),
        description: "1 to 100; default 50.",
      },
    ],
    responses: { 200: { schema: LogList, description: "A redacted page." } },
    errors: [...AUTH_ERRORS, "invalid_request"],
  },
  sendEmail: {
    method: "post",
    path: "/v1/messages",
    scope: "messages:send",
    summary: "Send an email",
    description:
      "Accepts one transactional email durably and queues it for the provider. 202 means it " +
      "was accepted now; 200 means this key was already accepted with this exact request, and " +
      "the original is returned. Acceptance is not provider acceptance (status sent) and not " +
      "delivery (delivery delivered). With no answer, a timeout or any 5xx, the outcome is " +
      "unknown: retry with the same key, which can never create a second message.",
    parameters: [
      {
        name: "Idempotency-Key",
        in: "header",
        required: true,
        schema: IdempotencyKey,
        description: "The business operation's key. Reuse it on every retry of this email.",
      },
    ],
    body: SendEmailRequest,
    responses: {
      202: {
        schema: MessageStatus,
        description:
          "Accepted durably: queued, suppressed, or held when the project's screened mail is paused.",
      },
      200: { schema: MessageStatus, description: "Already accepted with this key and request." },
    },
    errors: [
      ...AUTH_ERRORS,
      "invalid_json",
      "invalid_request",
      "idempotency_key_required",
      "project_paused",
      "tenant_paused",
      "tenant_held",
      "tenant_not_connected",
      "idempotency_conflict",
      "payload_too_large",
      "recipient_invalid",
      "domain_not_allowed",
      "domain_not_permitted",
      "domain_not_verified",
      "domain_not_associated",
      "daily_limit_exceeded",
      "token_daily_limit_exceeded",
    ],
  },
  getMessage: {
    method: "get",
    path: "/v1/messages/{id}",
    scope: "messages:read",
    summary: "Get a message's status",
    description: "A message of the credential's project. Another project's id is not found.",
    parameters: [
      {
        name: "id",
        in: "path",
        required: true,
        schema: MessageStatus.shape.id,
        description: "The message id from the send answer.",
      },
    ],
    responses: { 200: { schema: MessageStatus, description: "The message." } },
    errors: [...AUTH_ERRORS, "not_found"],
  },
  findMessages: {
    method: "get",
    path: "/v1/messages",
    scope: "messages:read",
    summary: "Find a message by idempotency key",
    description:
      "The message accepted under a key in the credential's project, if any. Use it to recover " +
      "after a lost answer without sending the content again. An empty list means no message " +
      "was accepted under the key: sending with it is then the first acceptance. The key goes " +
      "in a header, as on a send, so it never appears in a URL or a request log.",
    parameters: [
      {
        name: "Idempotency-Key",
        in: "header",
        required: true,
        schema: IdempotencyKey,
        description: "The key to look up.",
      },
    ],
    responses: { 200: { schema: MessageList, description: "Zero or one message." } },
    errors: [...AUTH_ERRORS, "idempotency_key_required"],
  },
  listDomains: {
    method: "get",
    path: "/v1/domains",
    scope: "domains:read",
    summary: "List sending domains",
    description:
      "The project's sending domains this credential may send from, and whether it can send " +
      "from each now.",
    parameters: [],
    responses: { 200: { schema: DomainList, description: "The domains." } },
    errors: AUTH_ERRORS,
  },
} as const satisfies Record<string, Operation>;

export type OperationId = keyof typeof OPERATIONS;
