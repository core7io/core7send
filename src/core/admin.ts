/** Operator operations behind the /admin API. */
import { addressKey, normalizeAddress } from "../shared/address.ts";
import { newId } from "../shared/ids.ts";
import { webhookUrlProblem } from "../shared/netguard.ts";
import type { SecretKeys } from "../shared/secretbox.ts";
import { DEFAULT_VALIDITY_MS } from "./accept.ts";
import { ApiError } from "./errors.ts";
import {
  type ContentScreenMode,
  iso,
  type MessageBody,
  type MessageRow,
  maskAddress,
  type ProjectRow,
} from "./rows.ts";
import type { ScreenDetail } from "./screen.ts";
import { newWebhookSecret, sealWebhookSecret } from "./webhooks.ts";

export async function audit(
  db: D1Database,
  now: number,
  action: string,
  target: string,
  detail?: Record<string, unknown>,
): Promise<void> {
  await db
    .prepare("INSERT INTO audit_log (at, action, target, detail_json) VALUES (?, ?, ?, ?)")
    .bind(now, action, target, detail ? JSON.stringify(detail) : null)
    .run();
}

export async function createTenant(db: D1Database, name: string, now: number) {
  const id = newId("ten", now);
  await db
    .prepare("INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?)")
    .bind(id, name, now)
    .run();
  await audit(db, now, "tenant.create", id);
  return { id, name, paused: false, created_at: iso(now), binding: null };
}

export async function createProject(
  db: D1Database,
  input: { tenantId: string; name: string; dailyLimit?: number },
  now: number,
) {
  const tenant = await db
    .prepare("SELECT id FROM tenants WHERE id = ?")
    .bind(input.tenantId)
    .first<{ id: string }>();
  if (!tenant) throw new ApiError(404, "not_found", "Unknown tenant");
  const id = newId("prj", now);
  await db
    .prepare(
      "INSERT INTO projects (id, tenant_id, name, daily_limit, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(id, input.tenantId, input.name, input.dailyLimit ?? 1000, now)
    .run();
  await audit(db, now, "project.create", id);
  return projectView(await getProject(db, id));
}

export async function getProject(db: D1Database, id: string): Promise<ProjectRow> {
  const row = await db.prepare("SELECT * FROM projects WHERE id = ?").bind(id).first<ProjectRow>();
  if (!row) throw new ApiError(404, "not_found", "Unknown project");
  return row;
}

export function projectView(row: ProjectRow) {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    name: row.name,
    daily_limit: row.daily_limit,
    paused: row.paused === 1,
    webhook_url: row.webhook_url,
    created_at: iso(row.created_at),
    content_screen: row.content_screen,
    screen_paused_at: iso(row.screen_paused_at),
    screen_resumed_at: iso(row.screen_resumed_at),
  };
}

export async function updateProject(
  db: D1Database,
  id: string,
  input: {
    paused?: boolean;
    dailyLimit?: number;
    webhookUrl?: string | null;
    rotateWebhookSecret?: boolean;
    contentScreen?: ContentScreenMode;
  },
  now: number,
  keys: SecretKeys = {},
  webhookPorts: readonly number[] = [],
) {
  const project = await getProject(db, id);
  let secret: string | null = null;
  let url = project.webhook_url;
  let storedSecret = project.webhook_secret;
  if (input.webhookUrl !== undefined) {
    if (input.webhookUrl !== null) {
      const problem = webhookUrlProblem(input.webhookUrl, { ports: webhookPorts });
      if (problem) throw new ApiError(400, "invalid_request", `webhook_url: ${problem}`);
    }
    url = input.webhookUrl;
    if (url === null) storedSecret = null;
  }
  if (url && (!storedSecret || input.rotateWebhookSecret)) {
    if (!keys.current) {
      throw new ApiError(
        503,
        "webhook_key_missing",
        "Set the WEBHOOK_SECRET_KEY secret before configuring webhooks",
      );
    }
    secret = newWebhookSecret();
    storedSecret = await sealWebhookSecret(secret, keys, id);
  }
  await db
    .prepare(
      `UPDATE projects SET paused = ?, daily_limit = ?, webhook_url = ?, webhook_secret = ?,
         content_screen = ?
       WHERE id = ?`,
    )
    .bind(
      input.paused === undefined ? project.paused : input.paused ? 1 : 0,
      input.dailyLimit ?? project.daily_limit,
      url,
      storedSecret,
      input.contentScreen ?? project.content_screen,
      id,
    )
    .run();
  await audit(db, now, "project.update", id, {
    paused: input.paused,
    daily_limit: input.dailyLimit,
    webhook_url_changed: input.webhookUrl !== undefined,
    webhook_secret_rotated: secret !== null,
    content_screen: input.contentScreen,
  });
  return { project: projectView(await getProject(db, id)), webhook_secret: secret };
}

export async function revokeToken(db: D1Database, id: string, now: number) {
  const result = await db
    .prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(now, id)
    .run();
  if (result.meta.changes === 0) throw new ApiError(404, "not_found", "Unknown or revoked token");
  await audit(db, now, "token.revoke", id);
}

/** An operator's view of a message: recipient masked, and content never shown for live mail. */
export function adminMessageView(row: MessageRow) {
  return {
    id: row.id,
    project_id: row.project_id,
    idempotency_key: row.idempotency_key,
    test: row.mode === "test",
    from: row.from_address,
    to: maskAddress(row.to_address),
    subject: row.sensitive ? "(sensitive)" : row.subject,
    status: row.state,
    delivery: row.delivery,
    attempts: row.attempts,
    error: row.last_error,
    provider_message_id: row.provider_message_id,
    created_at: iso(row.created_at),
    sent_at: iso(row.sent_at),
    not_after: iso(row.not_after),
    content_retained: row.body_json !== null,
    screen: row.screen,
    screen_verdict: row.screen_verdict,
    // Reason codes and the model only: an operator decides on a held message without its content.
    screen_detail: row.screen_detail ? (JSON.parse(row.screen_detail) as ScreenDetail) : null,
  };
}

/**
 * The operator's release of a held message: back to the queue, before its deadline. Mail held as
 * spam keeps its verdict, so it isn't screened again; mail the breaker held before it was screened
 * is screened now. A project whose screened mail is paused must be resumed first, since the claim
 * wouldn't take the message meanwhile.
 */
export async function releaseMessage(db: D1Database, id: string, now: number) {
  const row = await db
    .prepare(
      `SELECT m.state, m.not_after, m.last_error, p.screen_paused_at FROM messages m
       JOIN projects p ON p.id = m.project_id WHERE m.id = ?`,
    )
    .bind(id)
    .first<{
      state: string;
      not_after: number;
      last_error: string | null;
      screen_paused_at: number | null;
    }>();
  if (!row) throw new ApiError(404, "not_found", "Unknown message");
  if (row.state !== "held") {
    throw new ApiError(409, "not_held", `A ${row.state} message is not held`);
  }
  if (row.screen_paused_at !== null) {
    throw new ApiError(
      409,
      "screen_paused",
      "This project's screened mail is paused; resume it first (c7send project screen-resume)",
    );
  }
  if (row.not_after <= now) {
    throw new ApiError(409, "message_expired", "The message's deadline has passed");
  }
  const result = await db
    .prepare(
      `UPDATE messages SET state = 'queued', next_attempt_at = ?1, updated_at = ?1,
         last_error = 'operator_released'
       WHERE id = ?2 AND state = 'held' AND not_after > ?1
         AND (SELECT screen_paused_at FROM projects WHERE id = messages.project_id) IS NULL`,
    )
    .bind(now, id)
    .run();
  if (result.meta.changes === 0) throw new ApiError(409, "conflict", "The message changed; retry");
  await audit(db, now, "message.release", id, { reason: row.last_error });
}

/** Captured test mail, shown in full: it was never sent, and it is how previews are inspected. */
export function capturedView(row: MessageRow) {
  const body = row.body_json ? (JSON.parse(row.body_json) as MessageBody) : null;
  return {
    id: row.id,
    project_id: row.project_id,
    created_at: iso(row.created_at),
    from: body?.from ?? row.from_address,
    to: row.to_address,
    reply_to: body?.reply_to ?? [],
    subject: row.subject,
    text: body?.text ?? null,
    html: body?.html ?? null,
    headers: body?.headers ?? [],
  };
}

const REQUEUEABLE = new Set(["uncertain", "failed", "expired"]);

export async function requeueMessage(
  db: D1Database,
  id: string,
  confirmPossibleDuplicate: boolean,
  now: number,
) {
  const row = await db.prepare("SELECT * FROM messages WHERE id = ?").bind(id).first<MessageRow>();
  if (!row) throw new ApiError(404, "not_found", "Unknown message");
  if (!REQUEUEABLE.has(row.state) || row.last_error === "cancelled_by_application") {
    throw new ApiError(409, "not_requeueable", `A ${row.state} message cannot be requeued`);
  }
  if (row.state === "uncertain" && !confirmPossibleDuplicate) {
    throw new ApiError(
      409,
      "confirmation_required",
      "SES may already have accepted this message. Requeueing can deliver it twice; " +
        "confirm with confirm_possible_duplicate.",
    );
  }
  if (!row.body_json) throw new ApiError(409, "content_purged", "The message content was purged");
  const result = await db
    .prepare(
      `UPDATE messages SET state = 'queued', attempts = 0, next_attempt_at = ?, not_after = ?,
         last_error = 'operator_requeued', updated_at = ?
       WHERE id = ? AND state = ?`,
    )
    .bind(now, now + DEFAULT_VALIDITY_MS, now, id, row.state)
    .run();
  if (result.meta.changes === 0) throw new ApiError(409, "conflict", "The message changed; retry");
  await audit(db, now, "message.requeue", id, { from_state: row.state });
}

export async function removeSuppression(
  db: D1Database,
  tenantId: string,
  address: string,
  now: number,
) {
  const normalized = normalizeAddress(address);
  if (!normalized) throw new ApiError(400, "invalid_request", "address: not valid");
  const result = await db
    .prepare("DELETE FROM suppressions WHERE tenant_id = ? AND address = ?")
    .bind(tenantId, addressKey(normalized))
    .run();
  if (result.meta.changes === 0) throw new ApiError(404, "not_found", "Not suppressed");
  await audit(db, now, "suppression.remove", tenantId, { address: maskAddress(normalized) });
}

export async function addSuppression(
  db: D1Database,
  tenantId: string,
  address: string,
  now: number,
) {
  const normalized = normalizeAddress(address);
  if (!normalized) throw new ApiError(400, "invalid_request", "address: not valid");
  await db
    .prepare(
      `INSERT INTO suppressions (tenant_id, address, reason, created_at) VALUES (?, ?, 'manual', ?)
       ON CONFLICT (tenant_id, address) DO NOTHING`,
    )
    .bind(tenantId, addressKey(normalized), now)
    .run();
  await audit(db, now, "suppression.add", tenantId, { address: maskAddress(normalized) });
}

export interface SuppressionEntry {
  address: string;
  reason: string;
  source: string | null;
  source_message_id: string | null;
  created_at: number;
}

/**
 * One page of a tenant's suppressions in address order, for export (P17: the list must survive
 * the tenant leaving) and for the migration's suppression copy.
 */
export async function suppressionPage(
  db: D1Database,
  tenantId: string,
  after: string,
  limit: number,
): Promise<{ suppressions: SuppressionEntry[]; next: string | null }> {
  const { results } = await db
    .prepare(
      `SELECT address, reason, source, source_message_id, created_at FROM suppressions
       WHERE tenant_id = ? AND address > ? ORDER BY address LIMIT ?`,
    )
    .bind(tenantId, after, limit + 1)
    .all<SuppressionEntry>();
  const page = results.slice(0, limit);
  return {
    suppressions: page,
    next: results.length > limit ? (page.at(-1)?.address ?? null) : null,
  };
}

/**
 * Adds entries copied from SES's account suppression list to a tenant's list. Existing entries,
 * including an operator's or a complaint, are left as they are. Returns counts only.
 */
export async function importSuppressions(
  db: D1Database,
  tenantId: string,
  entries: Array<{ address: string; reason: "bounce" | "complaint" }>,
  source: string,
  now: number,
): Promise<{ received: number; inserted: number; invalid: number }> {
  const rows: Array<{ address: string; reason: string }> = [];
  let invalid = 0;
  for (const entry of entries) {
    const normalized = normalizeAddress(entry.address);
    if (normalized) rows.push({ address: addressKey(normalized), reason: entry.reason });
    else invalid++;
  }
  // One statement for the whole page, however many entries it holds.
  const result =
    rows.length > 0
      ? await db
          .prepare(
            `INSERT INTO suppressions (tenant_id, address, reason, source, created_at)
             SELECT ?1, json_extract(value, '$.address'), json_extract(value, '$.reason'), ?2, ?3
             FROM json_each(?4) WHERE true
             ON CONFLICT (tenant_id, address) DO NOTHING`,
          )
          .bind(tenantId, source, now, JSON.stringify(rows))
          .run()
      : null;
  const inserted = result?.meta.changes ?? 0;
  await audit(db, now, "suppression.import", tenantId, {
    received: entries.length,
    inserted,
    invalid,
    source,
  });
  return { received: entries.length, inserted, invalid };
}
