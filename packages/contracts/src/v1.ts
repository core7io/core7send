/**
 * The v1 application API: what applications and agents send and receive. These schemas are the
 * one definition of the wire. The Worker validates with them, the MCP server builds its tools on
 * them, and scripts/contracts.ts derives the OpenAPI document and the SDK's types from them.
 *
 * Request objects are strict: a field core7send doesn't know, such as a tenant or project id, is
 * refused rather than ignored. Response objects may gain fields; clients ignore what they don't
 * know.
 */
import { z } from "zod";

/** The named schemas, by component id, in the order the OpenAPI document lists them. */
export const components = z.registry<{ id: string }>();

function component<T extends z.ZodType>(id: string, schema: T): T {
  components.add(schema, { id });
  return schema;
}

const timestamp = (description: string) =>
  z.string().meta({ format: "date-time" }).describe(description);

export const SCOPES = [
  "messages:send",
  "messages:read",
  "domains:read",
  "messages:cancel",
  "logs:read",
] as const;

export const Scope = component(
  "Scope",
  z
    .enum(SCOPES)
    .describe(
      "What an application credential may do. messages:send sends; messages:read reads a " +
        "message's status; domains:read lists the sending domains; messages:cancel cancels " +
        "queued mail; logs:read reads this credential's operational logs.",
    ),
);
export type Scope = z.infer<typeof Scope>;

export const IdempotencyKey = component(
  "IdempotencyKey",
  z
    .string()
    .regex(/^[\x21-\x7e]{1,255}$/, { error: "1 to 255 printable ASCII characters" })
    .describe(
      "Names the business operation, such as one order's confirmation, never one attempt. " +
        "1 to 255 printable ASCII characters, unique per project. Retrying with the same key " +
        "and the same request returns the original message.",
    ),
);

/** No CR or LF: a line break in a header value would let a caller add headers. */
const NO_LINE_BREAK = /^[^\r\n]*$/;

export const SCREENS = ["visitor_content"] as const;

export const SendEmailRequest = component(
  "SendEmailRequest",
  z
    .object({
      from: z
        .string()
        .min(3)
        .max(320)
        .describe(
          "An address, or `Name <address>`, on a verified domain of the credential's project " +
            "that the credential may send from.",
        ),
      to: z.string().min(3).max(320).describe("Exactly one recipient address."),
      reply_to: z
        .union([z.string().max(320), z.array(z.string().max(320)).max(5)])
        .optional()
        .describe("One address, or a list of up to 5."),
      subject: z
        .string()
        .min(1)
        .max(998)
        .regex(NO_LINE_BREAK, { error: "must not contain line breaks" }),
      text: z.string().optional().describe("Plain-text body. text and html: at least one."),
      html: z
        .string()
        .optional()
        .describe("HTML body. text and html together: at most 512 KiB of UTF-8."),
      headers: z
        .record(
          z.string().regex(/^X-(?![Ss][Ee][Ss]-)[A-Za-z0-9-]{1,64}$/, {
            error: "only X- headers are allowed, and not X-SES-",
          }),
          z.string().max(998).regex(NO_LINE_BREAK, { error: "must not contain line breaks" }),
        )
        .optional()
        .describe("Up to 10 extra X- headers. X-SES- headers are refused."),
      tags: z
        .record(
          z.string().regex(/^(?!c7s)[A-Za-z0-9_-]{1,64}$/, {
            error: "names use letters, digits, _ and -, and don't start with c7s",
          }),
          z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, {
            error: "values use letters, digits, _ and -",
          }),
        )
        .optional()
        .describe("Up to 5 name/value pairs, returned in provider events."),
      not_after: z.iso
        .datetime({ offset: true })
        .optional()
        .describe(
          "The dispatch deadline. Mail not handed to the provider by then is expired, never " +
            "sent late. Defaults to 24 hours after acceptance; at most 7 days.",
        ),
      sensitive: z
        .boolean()
        .optional()
        .describe(
          "For sign-in, reset or download links: the content is dropped as soon as the message " +
            "is final, and operators never see its subject or body.",
        ),
      screen: z
        .enum(SCREENS)
        .optional()
        .describe(
          "visitor_content: a stranger, such as a website visitor, chose some of this content. " +
            "Where the operator has turned on the project's content screen, core7send checks it " +
            "for spam before sending and holds what it judges spam (status held, error " +
            "screen_spam). Leave it out for mail the application wrote itself.",
        ),
    })
    .strict()
    .describe("A transactional email to one recipient."),
);
export type SendEmailRequest = z.infer<typeof SendEmailRequest>;

export const MESSAGE_STATUSES = [
  "queued",
  "dispatching",
  "sent",
  "failed",
  "suppressed",
  "uncertain",
  "expired",
  "captured",
  "held",
] as const;

export const MessageStatusValue = component(
  "MessageStatusValue",
  z
    .enum(MESSAGE_STATUSES)
    .describe(
      "The handoff to the provider. queued: accepted by core7send and waiting to be sent. " +
        "dispatching: an attempt is in progress. sent: the provider accepted it, which is not " +
        "delivery. failed: the provider refused it, or retries ran out. suppressed: the " +
        "recipient bounced or complained before, so it was not sent. uncertain: the provider " +
        "may have accepted it; it is never resent automatically. expired: not sent before " +
        "not_after. captured: recorded and never sent (a test credential or a non-sending " +
        "deployment). held: core7send's content screen kept it from sending (error " +
        "screen_spam: judged spam; screen_paused: the project's screened mail is paused after " +
        "a surge). It is sent only if the operator releases it, and expires at not_after " +
        "otherwise.",
    ),
);
export type MessageStatusValue = z.infer<typeof MessageStatusValue>;

export const DELIVERY_EVENTS = ["delayed", "delivered", "bounced", "complained"] as const;

export const DeliveryEvent = component(
  "DeliveryEvent",
  z
    .enum(DELIVERY_EVENTS)
    .describe(
      "The latest fact the provider reported about the recipient. It only moves forward: " +
        "delayed, then delivered, bounced or complained.",
    ),
);

export const MessageStatus = component(
  "MessageStatus",
  z
    .object({
      id: z.string().describe("core7send's message id, msg_ and 26 characters."),
      idempotency_key: z.string().describe("The key the message was accepted under."),
      status: MessageStatusValue,
      delivery: DeliveryEvent.nullable(),
      test: z.boolean().describe("True when it was accepted with a test credential."),
      created_at: timestamp("When core7send accepted the message."),
      sent_at: timestamp("When the provider accepted it.").nullable(),
      not_after: timestamp("The dispatch deadline."),
      provider_message_id: z.string().nullable().describe("The provider's id, once sent."),
      error: z
        .string()
        .nullable()
        .describe("Why it failed, expired or waits, as a code such as recipient_suppressed."),
    })
    .describe("A message's current state. Status is the handoff; delivery is the recipient."),
);
export type MessageStatus = z.infer<typeof MessageStatus>;

export const MessageList = component(
  "MessageList",
  z
    .object({ messages: z.array(MessageStatus) })
    .describe("Messages matching a filter. An idempotency key matches at most one."),
);
export type MessageList = z.infer<typeof MessageList>;

export const DOMAIN_STATUSES = ["pending", "verified", "failed"] as const;

export const Domain = component(
  "Domain",
  z
    .object({
      name: z.string().describe("The domain mail is sent from."),
      status: z.enum(DOMAIN_STATUSES).describe("Verification of the domain with the provider."),
      mail_from_domain: z.string().describe("The bounce (MAIL FROM) subdomain."),
      verified_at: timestamp("When it was first verified.").nullable(),
      checked_at: timestamp("When verification was last checked.").nullable(),
      sendable: z
        .boolean()
        .describe(
          "True when this credential may send from the domain now: it has messages:send, and " +
            "for a live credential the domain is verified and, where the deployment sends, set " +
            "up with the tenant's provider account. A paused project or tenant is not reflected.",
        ),
    })
    .describe("A sending domain this credential may use."),
);
export type Domain = z.infer<typeof Domain>;

export const DomainList = component(
  "DomainList",
  z
    .object({ domains: z.array(Domain) })
    .describe("The project's sending domains that this credential may send from."),
);
export type DomainList = z.infer<typeof DomainList>;

export const ErrorBody = component(
  "ErrorBody",
  z
    .object({
      error: z.object({
        code: z.string().describe("A stable code from the error catalog."),
        message: z.string().describe("For people. Don't parse it."),
        request_id: z.string().describe("The request's id, also in the x-request-id header."),
        retryable: z
          .boolean()
          .describe(
            "True when the identical request may succeed later with no change: retry with the " +
              "same idempotency key, after Retry-After when present.",
          ),
      }),
    })
    .describe("Every error answer."),
);
export type ErrorBody = z.infer<typeof ErrorBody>;

export const LogEntry = component(
  "LogEntry",
  z
    .object({
      id: z.number().int(),
      at: timestamp("When the request started."),
      request_id: z.string(),
      method: z.string(),
      route: z.string(),
      status: z.number().int(),
      code: z.string().nullable(),
      duration_ms: z.number(),
      token_id: z.string().nullable(),
      project_id: z.string().nullable(),
      message_id: z.string().nullable(),
    })
    .describe(
      "Redacted operational evidence. No addresses, content, keys, query strings or credentials.",
    ),
);
export const LogList = component(
  "LogList",
  z.object({ logs: z.array(LogEntry), next: z.string().nullable() }),
);
