/**
 * Durable acceptance. A message row is the ledger entry and its own outbox job, so one guarded
 * INSERT makes acceptance atomic: idempotency, the token's validity and daily cap, the project's
 * daily limit, the tenant binding the message will send through, and the queued job commit
 * together or not at all. No provider call happens before that commit.
 */
import { type MessageStatus, SendEmailRequest } from "@core7send/contracts";
import {
  addressKey,
  domainOf,
  formatMailbox,
  type Mailbox,
  normalizeAddress,
  parseMailbox,
} from "../shared/address.ts";
import { sha256Hex } from "../shared/crypto.ts";
import { newId } from "../shared/ids.ts";
import { ApiError } from "./errors.ts";
import { type BindingRow, iso, isoAt, type MessageBody, type MessageRow } from "./rows.ts";
import { activeBindingStatement, bindingUsable } from "./tenants.ts";
import { domainPermitted, type Principal } from "./tokens.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_VALIDITY_MS = DAY_MS;
export const MAX_VALIDITY_MS = 7 * DAY_MS;
export const MAX_CONTENT_BYTES = 512 * 1024;

/**
 * The database's clock in epoch milliseconds, read as the statement runs. A token's expiry is
 * judged by it, not by the request's start: a slow request can outlive its token.
 */
const DB_NOW_MS = "unixepoch('subsec') * 1000";

/** In the acceptance INSERT: queued marked mail of a project whose screened mail is paused. */
const SCREEN_PAUSED = `?15 = 'queued' AND ?20 IS NOT NULL
  AND (SELECT screen_paused_at FROM projects WHERE id = ?3) IS NOT NULL`;

export interface SendRequest {
  from: Mailbox;
  to: string;
  replyTo: string[];
  subject: string;
  text?: string;
  html?: string;
  headers: Array<[string, string]>;
  tags: Array<[string, string]>;
  notAfter?: number;
  sensitive: boolean;
  /** The client says a stranger chose some of this content; see screen.ts. */
  screen: "visitor_content" | null;
}

function invalid(message: string): ApiError {
  return new ApiError(400, "invalid_request", message);
}

/**
 * Validates and normalizes a send request. The contract schema checks the shape; this adds what a
 * schema can't say: parsed mailboxes, at least one body, sizes in bytes, and counts.
 */
export function parseSendRequest(raw: unknown): SendRequest {
  const parsed = SendEmailRequest.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join(".") || "body";
    throw invalid(`${where}: ${issue?.message ?? "invalid"}`);
  }
  const input = parsed.data;

  const from = parseMailbox(input.from);
  if (!from) throw invalid("from: not a valid mailbox");
  const to = normalizeAddress(input.to);
  if (!to) throw new ApiError(422, "recipient_invalid", "to: not a valid address");

  const replyToInput =
    input.reply_to === undefined
      ? []
      : typeof input.reply_to === "string"
        ? [input.reply_to]
        : input.reply_to;
  const replyTo: string[] = [];
  for (const value of replyToInput) {
    const mailbox = parseMailbox(value);
    if (!mailbox) throw invalid("reply_to: not a valid mailbox");
    replyTo.push(formatMailbox(mailbox));
  }

  if (input.text === undefined && input.html === undefined) {
    throw invalid("text or html is required");
  }
  const size = new TextEncoder().encode(`${input.text ?? ""}${input.html ?? ""}`).length;
  if (size > MAX_CONTENT_BYTES) {
    throw new ApiError(413, "payload_too_large", "text and html together exceed 512 KiB");
  }

  const headers = Object.entries(input.headers ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (headers.length > 10) throw invalid("headers: at most 10");
  const tags = Object.entries(input.tags ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (tags.length > 5) throw invalid("tags: at most 5");

  const request: SendRequest = {
    from,
    to: addressKey(to),
    replyTo,
    subject: input.subject,
    headers,
    tags,
    sensitive: input.sensitive ?? false,
    screen: input.screen ?? null,
  };
  if (input.text !== undefined) request.text = input.text;
  if (input.html !== undefined) request.html = input.html;
  if (input.not_after !== undefined) request.notAfter = Date.parse(input.not_after);
  return request;
}

/**
 * The hash covers only what the caller sent, so a server-side change cannot make a retry conflict.
 * A field added later joins only when present, so a request without it hashes as it always did.
 */
export function requestHash(request: SendRequest): Promise<string> {
  return sha256Hex(
    JSON.stringify([
      request.from.address,
      request.from.name ?? null,
      request.to,
      request.replyTo,
      request.subject,
      request.text ?? null,
      request.html ?? null,
      request.headers,
      request.tags,
      request.notAfter ?? null,
      request.sensitive,
      ...(request.screen ? [request.screen] : []),
    ]),
  );
}

/** The application's view of a message: its states and ids, never its recipient or content. */
export function messageView(row: MessageRow): MessageStatus {
  return {
    id: row.id,
    idempotency_key: row.idempotency_key,
    status: row.state,
    delivery: row.delivery,
    test: row.mode === "test",
    created_at: isoAt(row.created_at),
    sent_at: iso(row.sent_at),
    not_after: isoAt(row.not_after),
    provider_message_id: row.provider_message_id,
    error: row.last_error,
  };
}

export interface AcceptResult {
  created: boolean;
  row: MessageRow;
}

export interface AcceptOptions {
  /**
   * Refuse live mail from a tenant with no SES binding. True where the deployment sends through
   * SES; capture-only deployments accept without one, since nothing reaches SES.
   */
  requireBinding?: boolean;
}

export async function acceptMessage(
  db: D1Database,
  principal: Principal,
  idempotencyKey: string,
  raw: unknown,
  now: number,
  options: AcceptOptions = {},
): Promise<AcceptResult> {
  const request = parseSendRequest(raw);
  const fromDomain = domainOf(request.from.address);
  // Before the replay lookup, so a token can't replay what it couldn't send.
  if (!domainPermitted(principal, fromDomain)) {
    throw new ApiError(422, "domain_not_permitted", `This token may not send from ${fromDomain}`);
  }
  const hash = await requestHash(request);

  // Everything acceptance reads, in one round trip to the database.
  const [existingRead, projectRead, bindingRead, domainRead, suppressedRead] = await db.batch([
    findByKeyStatement(db, principal.projectId, idempotencyKey),
    db
      .prepare(
        `SELECT p.paused, t.paused AS tenant_paused FROM projects p
         JOIN tenants t ON t.id = p.tenant_id WHERE p.id = ? AND t.id = ?`,
      )
      .bind(principal.projectId, principal.tenantId),
    activeBindingStatement(db, principal.tenantId),
    db
      .prepare(
        "SELECT status, association_binding_id FROM domains WHERE project_id = ? AND name = ?",
      )
      .bind(principal.projectId, fromDomain),
    db
      .prepare("SELECT 1 AS hit FROM suppressions WHERE tenant_id = ? AND address = ?")
      .bind(principal.tenantId, request.to),
  ]);

  const existing = firstOf<MessageRow>(existingRead);
  if (existing) return replay(existing, hash);

  const project = firstOf<{ paused: number; tenant_paused: number }>(projectRead);
  if (!project) throw new ApiError(401, "unauthorized", "Unknown project");
  if (project.paused)
    throw new ApiError(403, "project_paused", "Sending is paused for this project");
  if (project.tenant_paused)
    throw new ApiError(403, "tenant_paused", "Sending is paused for this tenant");

  const requireBinding = options.requireBinding === true && principal.mode === "live";
  const binding = principal.mode === "live" ? firstOf<BindingRow>(bindingRead) : null;
  if (binding && !bindingUsable(binding)) {
    throw new ApiError(
      403,
      "tenant_held",
      "Sending is held for this tenant until the operator resolves it",
    );
  }
  if (!binding && requireBinding) {
    throw new ApiError(
      403,
      "tenant_not_connected",
      "This tenant has no SES tenant yet; the operator must run c7send tenant create",
    );
  }

  const domain = firstOf<{ status: string; association_binding_id: string | null }>(domainRead);
  if (!domain) {
    throw new ApiError(
      422,
      "domain_not_allowed",
      `${fromDomain} is not a sending domain of this project`,
    );
  }
  if (domain.status !== "verified" && principal.mode === "live") {
    throw new ApiError(422, "domain_not_verified", `${fromDomain} is not verified for sending yet`);
  }
  // SES refuses a tenanted send from an identity not associated with the tenant. Refusing here
  // keeps that one domain's mail out, instead of letting SES's refusal hold the whole tenant.
  if (requireBinding && binding && domain.association_binding_id !== binding.id) {
    throw new ApiError(
      422,
      "domain_not_associated",
      `${fromDomain} is not associated with this tenant's SES tenant yet; the operator must run c7send domain add`,
    );
  }
  const suppressed = firstOf<{ hit: number }>(suppressedRead) !== null;

  const notAfter = request.notAfter ?? now + DEFAULT_VALIDITY_MS;
  if (notAfter <= now) throw invalid("not_after: must be in the future");
  if (notAfter > now + MAX_VALIDITY_MS) throw invalid("not_after: at most 7 days ahead");

  const body: MessageBody = {
    from: formatMailbox(request.from),
    reply_to: request.replyTo,
    headers: request.headers,
    tags: request.tags,
  };
  if (request.text !== undefined) body.text = request.text;
  if (request.html !== undefined) body.html = request.html;

  const id = newId("msg", now);
  const state = suppressed ? "suppressed" : "queued";
  // Marked mail of a project whose screened sending the volume breaker paused is held, and marked
  // mail of a project whose screen is off needs no verdict; both are read as the INSERT runs.
  // The binding is read inside the INSERT, so the one the message keeps is the one in force when
  // it committed. Live mail keeps it for good; test mail never reaches SES and has none. The
  // token is read here too: a revocation or a full token cap committed before this statement, or
  // an expiry passed by the time it runs, refuses the message, however many requests race.
  const inserted = await db
    .prepare(
      `INSERT INTO messages (
         id, tenant_id, project_id, token_id, idempotency_key, request_sha256, mode,
         from_address, from_domain, to_address, subject, body_json, sensitive, not_after,
         state, next_attempt_at, created_at, updated_at, last_error, binding_id,
         screen, screen_verdict
       )
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
         CASE WHEN ${SCREEN_PAUSED} THEN 'held' ELSE ?15 END, ?16, ?16, ?16,
         CASE WHEN ${SCREEN_PAUSED} THEN 'screen_paused' ELSE ?17 END,
         CASE WHEN ?7 = 'live' THEN (
           SELECT id FROM tenant_bindings WHERE tenant_id = ?2 AND retired_at IS NULL) END,
         ?20,
         CASE WHEN ?20 IS NOT NULL
           AND (SELECT content_screen FROM projects WHERE id = ?3) = 'off' THEN 'not_screened' END
       WHERE (SELECT COUNT(*) FROM messages WHERE project_id = ?3 AND created_at > ?18)
             < (SELECT daily_limit FROM projects WHERE id = ?3)
         AND EXISTS (
           SELECT 1 FROM tokens k
           WHERE k.id = ?4 AND k.revoked_at IS NULL
             AND (k.expires_at IS NULL OR k.expires_at > ${DB_NOW_MS})
             AND (k.daily_limit IS NULL OR k.daily_limit >
               (SELECT COUNT(*) FROM messages WHERE token_id = ?4 AND created_at > ?18)))
         AND (?19 = 0 OR EXISTS (
           SELECT 1 FROM tenant_bindings WHERE tenant_id = ?2 AND retired_at IS NULL))
       ON CONFLICT (project_id, idempotency_key) DO NOTHING
       RETURNING *`,
    )
    .bind(
      id,
      principal.tenantId,
      principal.projectId,
      principal.tokenId,
      idempotencyKey,
      hash,
      principal.mode,
      request.from.address,
      fromDomain,
      request.to,
      request.subject,
      JSON.stringify(body),
      request.sensitive ? 1 : 0,
      notAfter,
      state,
      now,
      suppressed ? "recipient_suppressed" : null,
      now - DAY_MS,
      requireBinding ? 1 : 0,
      request.screen,
    )
    .first<MessageRow>();
  if (inserted) return { created: true, row: inserted };

  // Nothing inserted: a concurrent request won the key, or a guard refused it.
  const raced = await findByKey(db, principal.projectId, idempotencyKey);
  if (raced) return replay(raced, hash);
  throw await refusal(db, principal, now, requireBinding);
}

interface GuardState {
  revoked_at: number | null;
  /** 1 when the token had expired by the database's clock; null when it never expires. */
  expired: number | null;
  token_limit: number | null;
  token_used: number;
  token_oldest: number | null;
  project_limit: number;
  project_used: number;
  project_oldest: number | null;
  bound: number;
}

/** Seconds until the oldest message in the 24-hour window ages out of it. */
function retryAfter(oldest: number | null, now: number): Record<string, string> {
  const seconds = oldest === null ? 60 : Math.ceil((oldest + DAY_MS - now) / 1000);
  return { "retry-after": String(Math.max(1, seconds)) };
}

/** Says which guard of the acceptance INSERT refused, read after the fact. */
async function refusal(
  db: D1Database,
  principal: Principal,
  now: number,
  requireBinding: boolean,
): Promise<ApiError> {
  const since = now - DAY_MS;
  const state = await db
    .prepare(
      `SELECT k.revoked_at, k.expires_at <= ${DB_NOW_MS} AS expired, k.daily_limit AS token_limit,
         (SELECT COUNT(*) FROM messages WHERE token_id = k.id AND created_at > ?2) AS token_used,
         (SELECT MIN(created_at) FROM messages WHERE token_id = k.id AND created_at > ?2)
           AS token_oldest,
         p.daily_limit AS project_limit,
         (SELECT COUNT(*) FROM messages WHERE project_id = p.id AND created_at > ?2)
           AS project_used,
         (SELECT MIN(created_at) FROM messages WHERE project_id = p.id AND created_at > ?2)
           AS project_oldest,
         EXISTS (SELECT 1 FROM tenant_bindings
           WHERE tenant_id = p.tenant_id AND retired_at IS NULL) AS bound
       FROM tokens k JOIN projects p ON p.id = k.project_id WHERE k.id = ?1`,
    )
    .bind(principal.tokenId, since)
    .first<GuardState>();
  if (!state) return new ApiError(401, "unauthorized", "Unknown token");
  if (state.revoked_at !== null)
    return new ApiError(401, "token_revoked", "This token was revoked");
  if (state.expired) return new ApiError(401, "token_expired", "This token has expired");
  if (requireBinding && !state.bound) {
    return new ApiError(403, "tenant_not_connected", "This tenant has no SES tenant yet");
  }
  if (state.token_limit !== null && state.token_used >= state.token_limit) {
    return new ApiError(
      429,
      "token_daily_limit_exceeded",
      "This token's 24-hour sending limit is reached",
      retryAfter(state.token_oldest, now),
    );
  }
  if (state.project_used >= state.project_limit) {
    return new ApiError(
      429,
      "daily_limit_exceeded",
      "The project's 24-hour sending limit is reached",
      retryAfter(state.project_oldest, now),
    );
  }
  // Every guard passes now, so whatever refused has changed since: the caller retries the key.
  return new ApiError(
    500,
    "internal_error",
    "The message was not accepted; retry with the same key",
  );
}

function replay(row: MessageRow, hash: string): AcceptResult {
  if (row.request_sha256 !== hash) {
    throw new ApiError(
      409,
      "idempotency_conflict",
      "This idempotency key was already used with a different request",
    );
  }
  return { created: false, row };
}

function findByKeyStatement(db: D1Database, projectId: string, key: string) {
  return db
    .prepare("SELECT * FROM messages WHERE project_id = ? AND idempotency_key = ?")
    .bind(projectId, key);
}

export function findByKey(
  db: D1Database,
  projectId: string,
  key: string,
): Promise<MessageRow | null> {
  return findByKeyStatement(db, projectId, key).first<MessageRow>();
}

function firstOf<T>(result: D1Result | undefined): T | null {
  return (result?.results[0] as T | undefined) ?? null;
}
