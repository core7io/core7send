/**
 * Dispatch. A worker claims a queued message with a conditional UPDATE that also rechecks
 * suppression, project and tenant pause, the message's SES binding, domain verification, and
 * the dispatch deadline, so a change committed before the claim always prevents the send. Only
 * the claim's winner calls the provider, and only after the claim commits.
 *
 * A held tenant's mail is never claimed, so it stays queued and keeps its attempts. A refusal
 * that means the tenant is held puts the message back with its attempt refunded.
 *
 * An attempt that may have reached SES becomes `uncertain`. It is never resent
 * automatically: SES has no idempotency token, so a resend could deliver twice. A later
 * provider event can still resolve it, and an operator can requeue it deliberately.
 */
import type { BindingRow, MessageRow } from "./rows.ts";
import { BINDING_USABLE_SQL, getBinding, holdStatements, recordSesStatus } from "./tenants.ts";
import { captureTransport, prepare, type Transport, type TransportOutcome } from "./transport.ts";

export const LEASE_MS = 60_000;
export const MAX_ATTEMPTS = 10;

export interface DispatchDeps {
  db: D1Database;
  /** The transport for live-mode messages. Test-mode messages are always captured. */
  live: Transport;
  now: () => number;
}

export type DispatchResult =
  | { claimed: false }
  | { claimed: true; outcome: TransportOutcome["kind"]; state: MessageRow["state"] };

/**
 * What a queued message needs before it may be sent: its project and tenant not paused, its
 * binding usable, and, for live mail, its domain verified. Where mail goes to SES as a tenant,
 * live mail also needs a binding (mail accepted without one, in capture mode, is never sent
 * through an SES tenant it wasn't accepted for) and its domain associated with that binding (SES
 * refuses a tenanted send from an identity not associated with the tenant). Shared by the claim
 * and by the due list, so held mail neither sends nor crowds other tenants' mail out of the
 * cron's batch.
 *
 * Marked mail (screen.ts) also needs its verdict, and its project's screened mail not paused by
 * the volume breaker. Mail judged spam in a `hold` project is `held`, not queued, so isn't here.
 */
function sendableSql(tenanted: boolean): string {
  const unbound = tenanted ? "" : "messages.binding_id IS NULL OR ";
  const association = tenanted ? " AND d.association_binding_id = messages.binding_id" : "";
  return `
  EXISTS (SELECT 1 FROM projects p WHERE p.id = messages.project_id AND p.paused = 0
    AND (messages.screen IS NULL OR p.screen_paused_at IS NULL))
  AND (messages.screen IS NULL OR messages.screen_verdict IS NOT NULL)
  AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = messages.tenant_id AND t.paused = 0)
  AND (messages.mode = 'test' OR ${unbound}EXISTS (
    SELECT 1 FROM tenant_bindings b
    WHERE b.id = messages.binding_id AND ${BINDING_USABLE_SQL}))
  AND (messages.mode = 'test' OR EXISTS (
    SELECT 1 FROM domains d
    WHERE d.project_id = messages.project_id AND d.name = messages.from_domain
      AND d.status = 'verified'${association}))`;
}

export interface SendableOptions {
  /** The live transport sends through SES as a tenant; see Transport.tenanted. */
  tenanted?: boolean | undefined;
}

export async function claimMessage(
  db: D1Database,
  id: string,
  now: number,
  options: SendableOptions = {},
): Promise<MessageRow | null> {
  return db
    .prepare(
      `UPDATE messages
       SET state = 'dispatching', attempts = attempts + 1,
           lease_generation = lease_generation + 1, lease_until = ?2, updated_at = ?3
       WHERE id = ?1 AND state = 'queued' AND next_attempt_at <= ?3 AND not_after > ?3
         AND NOT EXISTS (
           SELECT 1 FROM suppressions s
           WHERE s.tenant_id = messages.tenant_id AND s.address = messages.to_address)
         AND ${sendableSql(options.tenanted === true)}
       RETURNING *`,
    )
    .bind(id, now + LEASE_MS, now)
    .first<MessageRow>();
}

export async function dispatchMessage(deps: DispatchDeps, id: string): Promise<DispatchResult> {
  const row = await claimMessage(deps.db, id, deps.now(), { tenanted: deps.live.tenanted });
  if (!row) return { claimed: false };

  const binding =
    row.mode === "live" && row.binding_id ? await getBinding(deps.db, row.binding_id) : null;
  const prepared = prepare(row, binding);
  let outcome: TransportOutcome;
  if (!prepared) {
    outcome = { kind: "not_accepted", code: "content_missing", retryable: false };
  } else {
    const transport = row.mode === "test" ? captureTransport : deps.live;
    try {
      outcome = await transport.send(prepared);
    } catch {
      outcome = { kind: "unknown", code: "transport_error" };
    }
  }
  const state = await recordOutcome(deps.db, row, outcome, deps.now(), binding);
  return { claimed: true, outcome: outcome.kind, state };
}

function backoffMs(attempt: number): number {
  const base = Math.min(30_000 * 2 ** Math.max(0, attempt - 1), 30 * 60_000);
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

/** Records an attempt's outcome, fenced by the lease generation the claim returned. */
export async function recordOutcome(
  db: D1Database,
  row: MessageRow,
  outcome: TransportOutcome,
  now: number,
  binding: BindingRow | null = null,
): Promise<MessageRow["state"]> {
  const fence = "WHERE id = ? AND state = 'dispatching' AND lease_generation = ?";
  if (outcome.kind === "not_accepted" && outcome.hold) {
    // SES refused because of the tenant, not the message: put it back, refund the attempt,
    // and hold the tenant so the rest of its mail waits too. The refusal is what SES says now,
    // so it is recorded like the poll, even over a status dated ahead of now (event times are
    // only clamped to five minutes ahead); otherwise the tenant would stay usable and every due
    // message would be sent to be refused again. A message with no binding has no tenant to
    // hold; it goes back and waits for its deadline.
    const tenantEffects = !binding
      ? []
      : outcome.hold === "sending_paused"
        ? recordSesStatus(
            db,
            binding,
            { status: "DISABLED", origin: "dispatch", cause: "SendingPausedException", at: now },
            now,
            { force: true },
          )
        : holdStatements(db, binding, outcome.hold, now);
    await db.batch([
      db
        .prepare(
          `UPDATE messages SET state = 'queued', attempts = MAX(attempts - 1, 0),
             next_attempt_at = ?, lease_until = NULL, last_error = ?, updated_at = ? ${fence}`,
        )
        .bind(now, outcome.code, now, row.id, row.lease_generation),
      ...tenantEffects,
    ]);
    return "queued";
  }
  switch (outcome.kind) {
    case "captured": {
      await db
        .prepare(
          `UPDATE messages SET state = 'captured', lease_until = NULL, last_error = NULL,
             updated_at = ? ${fence}`,
        )
        .bind(now, row.id, row.lease_generation)
        .run();
      return "captured";
    }
    case "accepted": {
      const set = `SET state = 'sent', provider_message_id = ?, sent_at = ?, lease_until = NULL,
          last_error = NULL, updated_at = ?,
          body_json = CASE WHEN sensitive = 1 THEN NULL ELSE body_json END`;
      const fenced = await db
        .prepare(`UPDATE messages ${set} ${fence}`)
        .bind(outcome.providerMessageId, now, now, row.id, row.lease_generation)
        .run();
      if (fenced.meta.changes === 0) {
        // The lease expired and the attempt was marked uncertain. A definite acceptance,
        // however late, resolves it.
        await db
          .prepare(`UPDATE messages ${set} WHERE id = ? AND state = 'uncertain'`)
          .bind(outcome.providerMessageId, now, now, row.id)
          .run();
      }
      return "sent";
    }
    case "not_accepted": {
      if (outcome.retryable && row.attempts < MAX_ATTEMPTS) {
        const next = now + Math.max(outcome.retryAfterMs ?? 0, backoffMs(row.attempts));
        await db
          .prepare(
            `UPDATE messages SET state = 'queued', next_attempt_at = ?, lease_until = NULL,
               last_error = ?, updated_at = ? ${fence}`,
          )
          .bind(next, outcome.code, now, row.id, row.lease_generation)
          .run();
        return "queued";
      }
      await db
        .prepare(
          `UPDATE messages SET state = 'failed', lease_until = NULL, last_error = ?,
             updated_at = ? ${fence}`,
        )
        .bind(
          outcome.retryable ? `${outcome.code}_attempts_exhausted` : outcome.code,
          now,
          row.id,
          row.lease_generation,
        )
        .run();
      return "failed";
    }
    case "unknown": {
      await db
        .prepare(
          `UPDATE messages SET state = 'uncertain', lease_until = NULL, last_error = ?,
             updated_at = ? ${fence}`,
        )
        .bind(outcome.code, now, row.id, row.lease_generation)
        .run();
      return "uncertain";
    }
  }
}

/** Due queued messages that may be sent now, oldest first. Held mail is left out. */
export async function dueMessageIds(
  db: D1Database,
  now: number,
  limit: number,
  options: SendableOptions = {},
): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT id FROM messages WHERE state = 'queued' AND next_attempt_at <= ?
         AND ${sendableSql(options.tenanted === true)}
       ORDER BY next_attempt_at LIMIT ?`,
    )
    .bind(now, limit)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}
