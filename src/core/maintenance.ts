/** The scheduled task, run every minute by a cron trigger. Each step is independent. */
import type { SesClient } from "../providers/ses.ts";
import type { SqsClient } from "../providers/sqs.ts";
import type { SecretKeys } from "../shared/secretbox.ts";
import { type AlertMailConfig, mailNewAlerts } from "./alert-mail.ts";
import { dispatchMessage, dueMessageIds } from "./dispatch.ts";
import { checkDueDomains } from "./domains.ts";
import { type IngestExpectations, ingestSesEvent } from "./events.ts";
import type { BindingRow } from "./rows.ts";
import { type Classifier, screenPending } from "./screen.ts";
import { alertDuePolicyChanges, alertStatement, recordSesStatus } from "./tenants.ts";
import type { Transport } from "./transport.ts";
import { watchVolume } from "./volume.ts";
import { deliverDueWebhooks, resealWebhookSecrets } from "./webhooks.ts";

const DAY_MS = 24 * 3_600_000;
export const BODY_RETENTION_MS = 7 * DAY_MS;
export const RECORD_RETENTION_MS = 90 * DAY_MS;

export interface ScheduledDeps {
  db: D1Database;
  live: Transport;
  ses: SesClient | null;
  sqs: SqsClient | null;
  deadLetterQueueUrl: string | null;
  fetch: typeof fetch;
  now: () => number;
  /** Waits between SES management calls. Injected so tests don't wait. */
  sleep?: (ms: number) => Promise<void>;
  expect: IngestExpectations;
  /** Keys for sealed webhook secrets. */
  webhookKeys: SecretKeys;
  /** Ports webhooks may use besides 443. */
  webhookPorts?: readonly number[];
  /** The content screen's model, or null to screen with rules alone. */
  classifier?: Classifier | null;
  /** Where new volume and screen alerts are mailed; null keeps them in /admin/alerts only. */
  alertMail?: AlertMailConfig | null;
  /** Live mail must have an SES binding where the deployment sends (acceptance's rule). */
  requireBinding?: boolean;
}

export type StepResult = Record<string, number | string>;

export async function runScheduled(deps: ScheduledDeps): Promise<StepResult> {
  const summary: StepResult = {};
  const step = async (name: string, fn: () => Promise<number>) => {
    try {
      summary[name] = await fn();
    } catch (error) {
      summary[name] = `error: ${error instanceof Error ? error.name : "unknown"}`;
    }
  };

  await step("leases_expired", () => expireLeases(deps.db, deps.now()));
  await step("expired", () => expireOverdue(deps.db, deps.now()));
  await step("suppressed", () => suppressQueued(deps.db, deps.now()));
  await step("screened", () =>
    screenPending({ db: deps.db, classifier: deps.classifier ?? null, now: deps.now }),
  );
  await step("volume_alerts", () => watchVolume(deps.db, deps.now()));
  if (deps.alertMail) {
    const config = deps.alertMail;
    await step("alerts_mailed", () =>
      mailNewAlerts(deps.db, config, deps.now(), { requireBinding: deps.requireBinding ?? false }),
    );
  }
  await step("dispatched", async () => {
    let count = 0;
    for (const id of await dueMessageIds(deps.db, deps.now(), 25, {
      tenanted: deps.live.tenanted,
    })) {
      const result = await dispatchMessage(deps, id);
      if (result.claimed) count++;
    }
    return count;
  });
  if (deps.live.tenanted) {
    await step("unbound_mail_alerts", () => alertUnboundMail(deps.db, deps.now()));
  }
  if (deps.sqs && deps.deadLetterQueueUrl) {
    const sqs = deps.sqs;
    const url = deps.deadLetterQueueUrl;
    await step("dead_letters", () => drainDeadLetters(deps.db, sqs, url, deps.now, deps.expect));
  }
  if (deps.ses) {
    const ses = deps.ses;
    await step("domains_checked", () => checkDueDomains(deps.db, ses, deps.now()));
    await step("tenants_polled", () =>
      pollTenantStatuses(deps.db, ses, deps.now, deps.sleep ?? defaultSleep),
    );
  }
  await step("webhook_secrets_resealed", () => resealWebhookSecrets(deps.db, deps.webhookKeys));
  await step("webhooks", async () => {
    const tally = await deliverDueWebhooks(
      deps.db,
      deps.now(),
      deps.fetch,
      deps.webhookKeys,
      25,
      deps.webhookPorts ?? [],
    );
    return tally.delivered + tally.failed + tally.retried;
  });
  await step("policy_reviews_due", () => alertDuePolicyChanges(deps.db, deps.now()));
  await step("retention", () => applyRetention(deps.db, deps.now()));
  await step(
    "logs_purged",
    async () =>
      (
        await deps.db
          .prepare(
            "DELETE FROM operational_logs WHERE id IN (SELECT id FROM operational_logs WHERE at < ? LIMIT 1000)",
          )
          .bind(deps.now() - 30 * DAY_MS)
          .run()
      ).meta.changes,
  );
  return summary;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const POLL_INTERVAL_MS = 15 * 60_000;
export const HELD_POLL_INTERVAL_MS = 5 * 60_000;
/** SES throttles tenant calls at one per second. */
const POLL_PACE_MS = 1100;

/**
 * The backstop for tenant events, which EventBridge delivers on a best-effort basis: read each
 * bound tenant's status with GetTenant every 15 minutes, or every 5 while it is held, a couple of
 * tenants per run. What SES reports is recorded as current, so it also corrects a stale or
 * forged event. A tenant SES no longer has is held and alerted. A failed read changes nothing.
 */
export async function pollTenantStatuses(
  db: D1Database,
  ses: Pick<SesClient, "getTenant">,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
  limit = 2,
): Promise<number> {
  const start = now();
  const { results } = await db
    .prepare(
      `SELECT * FROM tenant_bindings
       WHERE retired_at IS NULL AND (
         status_checked_at IS NULL OR status_checked_at < ?
         OR (ses_status IN ('DISABLED', 'NOT_FOUND') AND status_checked_at < ?))
       ORDER BY status_checked_at IS NOT NULL, status_checked_at LIMIT ?`,
    )
    .bind(start - POLL_INTERVAL_MS, start - HELD_POLL_INTERVAL_MS, limit)
    .all<BindingRow>();
  let polled = 0;
  for (const [index, binding] of results.entries()) {
    if (index > 0) await sleep(POLL_PACE_MS);
    const at = now();
    let response: Awaited<ReturnType<SesClient["getTenant"]>> | null = null;
    try {
      response = await ses.getTenant(binding.ses_tenant_name);
    } catch {
      response = null;
    }
    const statements: D1PreparedStatement[] = [];
    const tenant =
      response?.status === 200
        ? (response.body.Tenant as Record<string, unknown> | undefined)
        : undefined;
    const status = tenant?.SendingStatus;
    if (status === "ENABLED" || status === "REINSTATED" || status === "DISABLED") {
      statements.push(
        ...recordSesStatus(db, binding, { status, origin: "poll", cause: null, at }, at, {
          force: true,
        }),
      );
      const scope = (tenant?.SuppressionAttributes as { SuppressionScope?: string } | undefined)
        ?.SuppressionScope;
      if ((scope === "ACCOUNT" || scope === "TENANT") && scope !== binding.suppression_scope) {
        statements.push(
          db
            .prepare("UPDATE tenant_bindings SET suppression_scope = ? WHERE id = ?")
            .bind(scope, binding.id),
        );
      }
    } else if (response?.status === 404) {
      statements.push(
        ...recordSesStatus(
          db,
          binding,
          { status: "NOT_FOUND", origin: "poll", cause: "GetTenant: NotFoundException", at },
          at,
          { force: true },
        ),
      );
    } else {
      statements.push(
        db
          .prepare("UPDATE tenant_bindings SET status_checked_at = ? WHERE id = ?")
          .bind(at, binding.id),
      );
      if (response && (response.status === 403 || response.status === 401)) {
        statements.push(
          alertStatement(db, at, {
            key: `poll_refused:${binding.id}:${new Date(at).toISOString().slice(0, 10)}`,
            kind: "poll_refused",
            tenantId: binding.tenant_id,
            bindingId: binding.id,
            detail: { status: response.status, error: response.errorType },
          }),
        );
      }
    }
    await db.batch(statements);
    polled++;
  }
  return polled;
}

/**
 * Where mail goes to SES, live mail accepted without a binding (while the deployment only
 * captured) is never claimed: it waits for its deadline rather than going through an SES tenant
 * it wasn't accepted for. One alert per tenant a day says how much is waiting, and resolves once
 * none is.
 */
export async function alertUnboundMail(db: D1Database, now: number): Promise<number> {
  const unbound = "state = 'queued' AND mode = 'live' AND binding_id IS NULL";
  const { results } = await db
    .prepare(
      `SELECT tenant_id, COUNT(*) AS queued FROM messages WHERE ${unbound} GROUP BY tenant_id`,
    )
    .all<{ tenant_id: string; queued: number }>();
  const day = new Date(now).toISOString().slice(0, 10);
  const outcome = await db.batch([
    db
      .prepare(
        `UPDATE operator_alerts SET resolved_at = ?
         WHERE kind = 'unbound_mail' AND resolved_at IS NULL AND NOT EXISTS (
           SELECT 1 FROM messages WHERE tenant_id = operator_alerts.tenant_id AND ${unbound})`,
      )
      .bind(now),
    ...results.map((r) =>
      alertStatement(db, now, {
        key: `unbound_mail:${r.tenant_id}:${day}`,
        kind: "unbound_mail",
        tenantId: r.tenant_id,
        detail: { queued: r.queued },
      }),
    ),
  ]);
  return outcome.reduce((sum, r) => sum + r.meta.changes, 0);
}

/** An attempt whose worker vanished may have reached SES, so it becomes uncertain. */
export async function expireLeases(db: D1Database, now: number): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE messages SET state = 'uncertain', last_error = 'lease_expired', lease_until = NULL,
         updated_at = ?
       WHERE state = 'dispatching' AND lease_until < ?`,
    )
    .bind(now, now)
    .run();
  return result.meta.changes;
}

/** Queued mail, and held mail nobody released, expires at its deadline; held keeps its reason. */
export async function expireOverdue(db: D1Database, now: number): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE messages SET state = 'expired',
         last_error = COALESCE(last_error, 'not_after_passed'), updated_at = ?
       WHERE state IN ('queued', 'held') AND not_after <= ?`,
    )
    .bind(now, now)
    .run();
  return result.meta.changes;
}

export async function suppressQueued(db: D1Database, now: number): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE messages SET state = 'suppressed', last_error = 'recipient_suppressed', updated_at = ?
       WHERE state = 'queued' AND EXISTS (
         SELECT 1 FROM suppressions s
         WHERE s.tenant_id = messages.tenant_id AND s.address = messages.to_address)`,
    )
    .bind(now)
    .run();
  return result.meta.changes;
}

/** Replays events EventBridge could not deliver. Ingestion is idempotent, so replays are safe. */
export async function drainDeadLetters(
  db: D1Database,
  sqs: SqsClient,
  queueUrl: string,
  now: () => number,
  expect: IngestExpectations,
): Promise<number> {
  const messages = await sqs.receive(queueUrl, 10);
  let processed = 0;
  for (const message of messages) {
    let event: unknown;
    try {
      event = JSON.parse(message.Body);
    } catch {
      continue;
    }
    const outcome = await ingestSesEvent(db, event, now(), expect);
    if (outcome !== "invalid") {
      await sqs.delete(queueUrl, message.ReceiptHandle);
      processed++;
    }
  }
  return processed;
}

const FINAL_STATES = "('sent', 'failed', 'suppressed', 'expired', 'captured')";

export async function applyRetention(db: D1Database, now: number): Promise<number> {
  const results = await db.batch([
    // Sensitive bodies (sign-in and reset links) go as soon as their message is final.
    db.prepare(
      `UPDATE messages SET body_json = NULL
       WHERE body_json IS NOT NULL AND sensitive = 1 AND mode = 'live' AND state IN ${FINAL_STATES}`,
    ),
    db
      .prepare(
        `UPDATE messages SET body_json = NULL
         WHERE body_json IS NOT NULL AND state IN ${FINAL_STATES} AND updated_at < ?`,
      )
      .bind(now - BODY_RETENTION_MS),
    db
      .prepare(
        `DELETE FROM messages WHERE id IN (
           SELECT id FROM messages
           WHERE created_at < ? AND state IN ${FINAL_STATES} LIMIT 1000)`,
      )
      .bind(now - RECORD_RETENTION_MS),
    db
      .prepare(
        `DELETE FROM provider_events WHERE id IN (
           SELECT id FROM provider_events WHERE received_at < ? LIMIT 1000)`,
      )
      .bind(now - RECORD_RETENTION_MS),
    db
      .prepare(
        `DELETE FROM webhook_deliveries WHERE id IN (
           SELECT id FROM webhook_deliveries WHERE state != 'pending' AND created_at < ? LIMIT 1000)`,
      )
      .bind(now - 30 * DAY_MS),
    db
      .prepare(
        `DELETE FROM operator_alerts WHERE id IN (
           SELECT id FROM operator_alerts WHERE resolved_at < ? LIMIT 1000)`,
      )
      .bind(now - RECORD_RETENTION_MS),
  ]);
  return results.reduce((sum, r) => sum + r.meta.changes, 0);
}
