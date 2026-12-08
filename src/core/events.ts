/**
 * SES event ingestion. EventBridge delivers each event at least once, possibly out of order,
 * and on a best-effort basis. The event's envelope id deduplicates it, and the insert of that
 * id commits in the same batch as its effects, so a crash can't record an event without
 * applying it.
 *
 * An event is evidence only when it names a stored message by tag, agrees with any provider
 * message id already recorded, and lists that message's recipient. Anything else is kept for
 * inspection but changes nothing. Suppressions only ever target the matched message's own
 * recipient, never an address taken from the event alone.
 */
import { z } from "zod";
import { addressKey } from "../shared/address.ts";
import { parseTenantArn } from "../shared/ses-tenants.ts";
import type { BindingRow, Delivery, MessageRow, SesTenantStatus } from "./rows.ts";
import { alertStatement, getBinding, recordSesStatus } from "./tenants.ts";

const EnvelopeSchema = z.object({
  id: z.string().min(1).max(128),
  source: z.string(),
  account: z.string().optional(),
  region: z.string().optional(),
  "detail-type": z.string().optional(),
  detail: z
    .object({
      eventType: z.string(),
      mail: z
        .object({
          messageId: z.string().optional(),
          timestamp: z.string().optional(),
          destination: z.array(z.string()).optional(),
          tags: z.record(z.string(), z.array(z.string())).optional(),
        })
        .loose(),
      bounce: z
        .object({
          bounceType: z.string().optional(),
          bounceSubType: z.string().optional(),
          timestamp: z.string().optional(),
        })
        .loose()
        .optional(),
      complaint: z
        .object({
          complaintFeedbackType: z.string().optional(),
          complaintSubType: z.string().nullable().optional(),
          timestamp: z.string().optional(),
        })
        .loose()
        .optional(),
      delivery: z.object({ timestamp: z.string().optional() }).loose().optional(),
      deliveryDelay: z
        .object({ delayType: z.string().optional(), timestamp: z.string().optional() })
        .loose()
        .optional(),
      reject: z.object({ reason: z.string().optional() }).loose().optional(),
    })
    .loose(),
});

export type IngestOutcome =
  | "applied"
  | "duplicate"
  | "unmatched"
  | "mismatch"
  | "ignored"
  | "stale"
  | "invalid"
  | "foreign";

export interface IngestExpectations {
  accountId?: string | undefined;
  region?: string | undefined;
}

const RANK: Record<Delivery, number> = { delayed: 1, delivered: 2, bounced: 3, complained: 4 };

/** Event types that prove SES accepted the message. */
const ACCEPTANCE_EVENTS = new Set(["Send", "Delivery", "DeliveryDelay", "Bounce", "Complaint"]);

/** Detail types SES uses for tenant sending status changes and reputation findings. */
function isTenantEvent(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const type = (raw as Record<string, unknown>)["detail-type"];
  return (
    typeof type === "string" &&
    (type.startsWith("Sending Status ") || type.startsWith("Advisor Recommendation Status "))
  );
}

export async function ingestSesEvent(
  db: D1Database,
  raw: unknown,
  now: number,
  expect: IngestExpectations,
): Promise<IngestOutcome> {
  if (isTenantEvent(raw)) return ingestTenantEvent(db, raw, now, expect);
  const parsed = EnvelopeSchema.safeParse(raw);
  if (!parsed.success || parsed.data.source !== "aws.ses") return "invalid";
  const envelope = parsed.data;
  if (expect.accountId && envelope.account !== expect.accountId) return "foreign";
  if (expect.region && envelope.region && envelope.region !== expect.region) return "foreign";

  const detail = envelope.detail;
  const type = detail.eventType;
  const providerMessageId = detail.mail.messageId ?? null;
  const taggedId = detail.mail.tags?.c7s_msg?.[0] ?? null;
  const occurredAt = timestampOf(detail) ?? now;

  const message = taggedId
    ? await db.prepare("SELECT * FROM messages WHERE id = ?").bind(taggedId).first<MessageRow>()
    : null;

  // Tenant tags. core7send tags each send with its tenant; SES adds ses:tenant-name to bounces
  // and complaints of a tenant's mail. A tag naming another tenant means the event is not this
  // message's. SES documents ses:tenant-name only for bounces and complaints, so a missing one
  // is recorded rather than refused, and S5 checks it on the mailbox simulator.
  const ourTenantTag = detail.mail.tags?.c7s_tenant?.[0];
  const sesTenantTag = detail.mail.tags?.["ses:tenant-name"]?.[0];
  let tenantTag: "matched" | "absent" | "mismatch" | null = null;
  if (message?.binding_id && (type === "Bounce" || type === "Complaint")) {
    const binding = await getBinding(db, message.binding_id);
    tenantTag =
      sesTenantTag === undefined
        ? "absent"
        : sesTenantTag === binding?.ses_tenant_name
          ? "matched"
          : "mismatch";
  }

  let outcome: IngestOutcome;
  if (!message) {
    outcome = "unmatched";
  } else if (!wasHandedToSes(message)) {
    // Test mail, and mail that never reached the dispatch boundary, cannot have SES events.
    outcome = "mismatch";
  } else if (
    (message.provider_message_id && providerMessageId !== message.provider_message_id) ||
    !(detail.mail.destination ?? []).some((d) => addressKey(d) === message.to_address) ||
    (ourTenantTag !== undefined && ourTenantTag !== message.tenant_id) ||
    tenantTag === "mismatch"
  ) {
    outcome = "mismatch";
  } else if (!ACCEPTANCE_EVENTS.has(type) && type !== "Reject") {
    outcome = "ignored";
  } else {
    outcome = "applied";
  }

  const minimal: Record<string, string> = {};
  if (tenantTag) minimal.tenant_tag = tenantTag;
  if (detail.bounce?.bounceType) minimal.bounce_type = detail.bounce.bounceType;
  if (detail.bounce?.bounceSubType) minimal.bounce_sub_type = detail.bounce.bounceSubType;
  if (detail.complaint?.complaintFeedbackType) {
    minimal.complaint_type = detail.complaint.complaintFeedbackType;
  }
  if (detail.deliveryDelay?.delayType) minimal.delay_type = detail.deliveryDelay.delayType;

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO provider_events
           (id, type, provider_message_id, message_id, outcome, detail_json, occurred_at, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        envelope.id,
        type,
        providerMessageId,
        message?.id ?? null,
        outcome,
        Object.keys(minimal).length > 0 ? JSON.stringify(minimal) : null,
        occurredAt,
        now,
      ),
  ];

  if (outcome === "applied" && message) {
    statements.push(...effects(db, message, type, providerMessageId, detail, now));
  }

  try {
    await db.batch(statements);
  } catch (error) {
    if (error instanceof Error && /UNIQUE|PRIMARY KEY|constraint/i.test(error.message)) {
      return "duplicate";
    }
    throw error;
  }
  return outcome;
}

function effects(
  db: D1Database,
  message: MessageRow,
  type: string,
  providerMessageId: string | null,
  detail: z.infer<typeof EnvelopeSchema>["detail"],
  now: number,
): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];

  if (type === "Reject") {
    out.push(
      db
        .prepare(
          `UPDATE messages SET state = 'failed', last_error = 'ses_rejected', lease_until = NULL,
             provider_message_id = COALESCE(provider_message_id, ?), updated_at = ?
           WHERE id = ? AND state IN ('dispatching', 'uncertain', 'sent')`,
        )
        .bind(providerMessageId, now, message.id),
    );
    return out;
  }

  // Any of these events proves SES accepted the message, which resolves an attempt that
  // was still dispatching or had become uncertain.
  out.push(
    db
      .prepare(
        `UPDATE messages SET state = 'sent', provider_message_id = COALESCE(provider_message_id, ?),
           sent_at = COALESCE(sent_at, ?), lease_until = NULL, last_error = NULL, updated_at = ?,
           body_json = CASE WHEN sensitive = 1 THEN NULL ELSE body_json END
         WHERE id = ? AND state IN ('dispatching', 'uncertain')`,
      )
      .bind(providerMessageId, now, now, message.id),
  );

  const delivery = deliveryFor(type);
  if (delivery) {
    out.push(
      db
        .prepare(
          `UPDATE messages SET delivery = ?, updated_at = ?
           WHERE id = ? AND (CASE delivery WHEN 'delayed' THEN 1 WHEN 'delivered' THEN 2
             WHEN 'bounced' THEN 3 WHEN 'complained' THEN 4 ELSE 0 END) < ?`,
        )
        .bind(delivery, now, message.id, RANK[delivery]),
    );
  }

  const suppressReason =
    type === "Bounce" && detail.bounce?.bounceType === "Permanent"
      ? "bounce"
      : type === "Complaint" && detail.complaint?.complaintFeedbackType !== "not-spam"
        ? "complaint"
        : null;
  if (suppressReason) {
    out.push(
      db
        .prepare(
          `INSERT INTO suppressions (tenant_id, address, reason, source_message_id, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, address) DO UPDATE SET
             reason = CASE WHEN excluded.reason = 'complaint' THEN 'complaint' ELSE suppressions.reason END`,
        )
        .bind(message.tenant_id, message.to_address, suppressReason, message.id, now),
      db
        .prepare(
          `UPDATE messages SET state = 'suppressed', last_error = 'recipient_suppressed',
             updated_at = ?
           WHERE tenant_id = ? AND to_address = ? AND state = 'queued'`,
        )
        .bind(now, message.tenant_id, message.to_address),
    );
  }
  return out;
}

function wasHandedToSes(message: MessageRow): boolean {
  if (message.mode !== "live") return false;
  if (
    message.state === "dispatching" ||
    message.state === "uncertain" ||
    message.state === "sent"
  ) {
    return true;
  }
  return message.state === "failed" && message.provider_message_id !== null;
}

function deliveryFor(type: string): Delivery | null {
  switch (type) {
    case "Delivery":
      return "delivered";
    case "DeliveryDelay":
      return "delayed";
    case "Bounce":
      return "bounced";
    case "Complaint":
      return "complained";
    default:
      return null;
  }
}

function timestampOf(detail: z.infer<typeof EnvelopeSchema>["detail"]): number | null {
  const value =
    detail.bounce?.timestamp ??
    detail.complaint?.timestamp ??
    detail.delivery?.timestamp ??
    detail.deliveryDelay?.timestamp ??
    detail.mail.timestamp;
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

const TenantEnvelopeSchema = z.object({
  id: z.string().min(1).max(128),
  source: z.literal("aws.ses"),
  account: z.string().optional(),
  region: z.string().optional(),
  time: z.string().optional(),
  "detail-type": z.string(),
  resources: z.array(z.string()).min(1),
  detail: z
    .object({
      data: z.unknown().optional(),
      metadata: z
        .object({ impact: z.string().optional(), type: z.string().optional() })
        .loose()
        .optional(),
    })
    .loose(),
});

const StatusDataSchema = z
  .object({
    origin: z.string().optional(),
    record: z
      .object({
        status: z.string().optional(),
        cause: z.string().nullable().optional(),
        lastUpdatedTimestamp: z.unknown().optional(),
      })
      .loose()
      .optional(),
  })
  .loose();

/** SES has sent this timestamp as an ISO string, epoch milliseconds, and a [y, m, d, h, mi, s, ns] array. */
export function eventTime(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  if (Array.isArray(value) && value.length >= 6 && value.every((n) => typeof n === "number")) {
    const [y, mo, d, h, mi, sec, ns = 0] = value as number[];
    return Date.UTC(
      y as number,
      (mo as number) - 1,
      d,
      h,
      mi,
      sec,
      Math.floor((ns as number) / 1e6),
    );
  }
  return null;
}

/**
 * A tenant's sending status change or reputation finding. A status is recorded on the binding
 * unless a newer one is already there, so late events can't undo a pause. A DISABLED status
 * holds the tenant's queue and alerts the operator; an open finding alerts. Findings never hold
 * mail themselves: the tenant's reputation policy decides whether SES pauses it, and that
 * arrives as a status change.
 */
async function ingestTenantEvent(
  db: D1Database,
  raw: unknown,
  now: number,
  expect: IngestExpectations,
): Promise<IngestOutcome> {
  const parsed = TenantEnvelopeSchema.safeParse(raw);
  if (!parsed.success) return "invalid";
  const envelope = parsed.data;
  if (expect.accountId && envelope.account !== expect.accountId) return "foreign";
  if (expect.region && envelope.region && envelope.region !== expect.region) return "foreign";
  const detailType = envelope["detail-type"];

  const arnText = envelope.resources.find((r) => parseTenantArn(r) !== null) ?? null;
  const arn = arnText ? parseTenantArn(arnText) : null;
  if (arn && expect.accountId && arn.account !== expect.accountId) return "foreign";

  let binding: BindingRow | null = null;
  if (arnText) {
    binding = await db
      .prepare("SELECT * FROM tenant_bindings WHERE ses_tenant_arn = ?")
      .bind(arnText)
      .first<BindingRow>();
  }
  if (!binding && arn?.name) {
    binding = await db
      .prepare(
        `SELECT * FROM tenant_bindings
         WHERE ses_tenant_name = ? AND aws_account_id = ? AND region = ?
         ORDER BY retired_at IS NULL DESC, created_at DESC LIMIT 1`,
      )
      .bind(arn.name, arn.account, arn.region)
      .first<BindingRow>();
  }

  const detail: Record<string, string> = {};
  const effects: D1PreparedStatement[] = [];
  let outcome: IngestOutcome = binding ? "applied" : "unmatched";
  // Never trust a time from the future: it would make every genuine later event look stale.
  const at = Math.min(eventTime(envelope.time) ?? now, now + 5 * 60_000);

  if (detailType.startsWith("Sending Status ")) {
    const data = StatusDataSchema.safeParse(envelope.detail.data);
    const record = data.success ? data.data.record : undefined;
    const fromType = detailType.endsWith("Disabled")
      ? "DISABLED"
      : detailType.endsWith("Reinstated")
        ? "REINSTATED"
        : "ENABLED";
    const status = (
      ["ENABLED", "REINSTATED", "DISABLED"].includes(record?.status ?? "")
        ? record?.status
        : fromType
    ) as SesTenantStatus;
    const statusAt = Math.min(eventTime(record?.lastUpdatedTimestamp) ?? at, now + 5 * 60_000);
    const origin = `event:${(data.success && data.data.origin) || "unknown"}`;
    const cause = record?.cause ?? null;
    detail.status = status;
    detail.origin = origin;
    if (cause) detail.cause = cause.slice(0, 200);
    if (binding) {
      if (binding.status_at !== null && statusAt < binding.status_at) {
        outcome = "stale";
      } else {
        effects.push(...recordSesStatus(db, binding, { status, origin, cause, at: statusAt }, now));
      }
    }
  } else {
    const impact = envelope.detail.metadata?.impact ?? "UNKNOWN";
    const findingType = envelope.detail.metadata?.type ?? "UNKNOWN";
    const open = detailType.endsWith("Open");
    detail.impact = impact.slice(0, 20);
    detail.finding_type = findingType.slice(0, 50);
    detail.finding_status = open ? "open" : "resolved";
    if (binding) {
      effects.push(
        open
          ? alertStatement(db, now, {
              key: `finding:${binding.id}:${findingType}:${at}`,
              kind: "reputation_finding",
              tenantId: binding.tenant_id,
              bindingId: binding.id,
              detail: { impact, finding_type: findingType },
            })
          : db
              .prepare(
                `UPDATE operator_alerts SET resolved_at = ?
                 WHERE binding_id = ? AND kind = 'reputation_finding' AND resolved_at IS NULL
                   AND json_extract(detail_json, '$.finding_type') = ?`,
              )
              .bind(now, binding.id, findingType),
      );
    }
  }

  const statements = [
    db
      .prepare(
        `INSERT INTO provider_events
           (id, type, provider_message_id, message_id, binding_id, outcome, detail_json,
            occurred_at, received_at)
         VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
      )
      .bind(
        envelope.id,
        detailType.slice(0, 64),
        binding?.id ?? null,
        outcome,
        JSON.stringify(detail),
        at,
        now,
      ),
    ...effects,
  ];
  try {
    await db.batch(statements);
  } catch (error) {
    if (error instanceof Error && /UNIQUE|PRIMARY KEY|constraint/i.test(error.message)) {
      return "duplicate";
    }
    throw error;
  }
  return outcome;
}
