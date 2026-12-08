/**
 * The application API. Authority comes only from the bearer token: it names the tenant and the
 * project, and each route requires the scope its operation declares in @core7send/contracts.
 */
import {
  type DomainList,
  IdempotencyKey,
  OPERATIONS,
  type OperationId,
} from "@core7send/contracts";
import openapi from "@core7send/contracts/openapi.json";
import { Hono, type MiddlewareHandler } from "hono";
import { acceptMessage, findByKey, messageView } from "../core/accept.ts";
import { dispatchMessage } from "../core/dispatch.ts";
import { ApiError } from "../core/errors.ts";
import { queryLogs } from "../core/logs.ts";
import { type DomainRow, iso, type MessageRow } from "../core/rows.ts";
import { screenMessage } from "../core/screen.ts";
import { activeBinding } from "../core/tenants.ts";
import { authenticate, domainPermitted, type Principal } from "../core/tokens.ts";
import { classifierFor, liveTransportFor } from "../runtime.ts";
import { KIB, readJson } from "./body.ts";
import type { AppEnv } from "./context.ts";

/** 512 KiB of content, with room for JSON that escapes non-ASCII as \uXXXX. */
export const MAX_SEND_BODY = 1024 * KIB;

export const v1 = new Hono<AppEnv>();

function principalOf(c: { var: { principal: Principal | undefined } }): Principal {
  const principal = c.var.principal;
  if (!principal) throw new Error("route reached without authorize()");
  return principal;
}

/** Authenticates the token and requires the scope of `operation`. */
function authorize(operation: OperationId): MiddlewareHandler<AppEnv> {
  const scope = OPERATIONS[operation].scope;
  return async (c, next) => {
    const principal = await authenticate(c.env.DB, c.req.header("authorization"), Date.now());
    c.set("principal", principal);
    if (!principal.scopes.has(scope)) {
      throw new ApiError(403, "insufficient_scope", `This token lacks the ${scope} scope`);
    }
    await next();
  };
}

/** A token limited to some domains sees only their mail. */
function visible(principal: Principal, row: MessageRow | null): MessageRow | null {
  return row && domainPermitted(principal, row.from_domain) ? row : null;
}

/** The Idempotency-Key header, required on a send and on a lookup by key. */
function idempotencyKey(c: { req: { header: (name: string) => string | undefined } }): string {
  const key = c.req.header("idempotency-key");
  if (key === undefined || !IdempotencyKey.safeParse(key).success) {
    throw new ApiError(
      400,
      "idempotency_key_required",
      "Send an Idempotency-Key header (1-255 printable ASCII characters)",
    );
  }
  return key;
}

v1.get("/openapi.json", (c) => {
  c.header("cache-control", "public, max-age=300");
  return c.json(openapi);
});

v1.post("/messages", authorize("sendEmail"), async (c) => {
  const principal = principalOf(c);
  const key = idempotencyKey(c);
  const raw = await readJson(c.req.raw, MAX_SEND_BODY);
  const result = await acceptMessage(c.env.DB, principal, key, raw, Date.now(), {
    requireBinding: c.env.DELIVERY_MODE === "ses",
  });
  c.set("messageId", result.row.id);
  if (result.created && result.row.state === "queued") {
    const env = c.env;
    const id = result.row.id;
    const now = () => Date.now();
    // Marked mail is screened first; the claim refuses it until it has a verdict.
    const screened =
      result.row.screen !== null && result.row.screen_verdict === null
        ? screenMessage({ db: env.DB, classifier: classifierFor(env), now }, id)
        : Promise.resolve(null);
    c.executionCtx.waitUntil(
      screened
        .then(() => dispatchMessage({ db: env.DB, live: liveTransportFor(env), now }, id))
        .catch((error: unknown) => {
          // The cron retries it; only the class of failure is logged.
          console.error(
            JSON.stringify({
              event: "dispatch_error",
              message_id: id,
              name: error instanceof Error ? error.name : "unknown",
            }),
          );
        }),
    );
  }
  c.header("location", `/v1/messages/${result.row.id}`);
  return c.json(messageView(result.row), result.created ? 202 : 200);
});

v1.get("/messages", authorize("findMessages"), async (c) => {
  const principal = principalOf(c);
  const key = idempotencyKey(c);
  const row = visible(principal, await findByKey(c.env.DB, principal.projectId, key));
  return c.json({ messages: row ? [messageView(row)] : [] });
});

v1.get("/messages/:id", authorize("getMessage"), async (c) => {
  const principal = principalOf(c);
  const row = await c.env.DB.prepare("SELECT * FROM messages WHERE id = ? AND project_id = ?")
    .bind(c.req.param("id"), principal.projectId)
    .first<MessageRow>();
  const shown = visible(principal, row);
  if (!shown) throw new ApiError(404, "not_found", "Unknown message");
  return c.json(messageView(shown));
});

v1.get("/domains", authorize("listDomains"), async (c) => {
  const principal = principalOf(c);
  const db = c.env.DB;
  const tenanted = c.env.DELIVERY_MODE === "ses" && principal.mode === "live";
  const [{ results }, binding] = await Promise.all([
    db
      .prepare("SELECT * FROM domains WHERE project_id = ? ORDER BY name")
      .bind(principal.projectId)
      .all<DomainRow>(),
    tenanted ? activeBinding(db, principal.tenantId) : Promise.resolve(null),
  ]);
  const canSend = principal.scopes.has("messages:send");
  const body: DomainList = {
    domains: results
      .filter((row) => domainPermitted(principal, row.name))
      .map((row) => ({
        name: row.name,
        status: row.status,
        mail_from_domain: row.mail_from_domain,
        verified_at: iso(row.verified_at),
        checked_at: iso(row.checked_at),
        sendable:
          canSend &&
          (principal.mode === "test" ||
            (row.status === "verified" &&
              (!tenanted || (binding !== null && row.association_binding_id === binding.id)))),
      })),
  };
  return c.json(body);
});

v1.get("/logs", authorize("listLogs"), async (c) =>
  c.json(
    await queryLogs(c.env.DB, {
      tokenId: principalOf(c).tokenId,
      projectId: principalOf(c).projectId,
      ...(c.req.query("before") ? { before: c.req.query("before") } : {}),
      ...(c.req.query("limit") ? { limit: c.req.query("limit") } : {}),
    }),
  ),
);

v1.post("/messages/:id/cancel", authorize("cancelMessage"), async (c) => {
  const principal = principalOf(c);
  const id = c.req.param("id");
  const row = visible(
    principal,
    await c.env.DB.prepare("SELECT * FROM messages WHERE id = ? AND project_id = ?")
      .bind(id, principal.projectId)
      .first<MessageRow>(),
  );
  if (!row) throw new ApiError(404, "not_found", "Unknown message");
  await c.env.DB.prepare(`UPDATE messages SET state = 'failed', last_error = 'cancelled_by_application',
    body_json = CASE WHEN sensitive = 1 THEN NULL ELSE body_json END,
    updated_at = ?, lease_until = NULL
    WHERE id = ? AND project_id = ? AND state IN ('queued', 'held')`)
    .bind(Date.now(), id, principal.projectId)
    .run();
  const current = await c.env.DB.prepare("SELECT * FROM messages WHERE id = ?")
    .bind(id)
    .first<MessageRow>();
  if (current?.state !== "failed" || current.last_error !== "cancelled_by_application") {
    throw new ApiError(409, "message_not_cancellable", "This message cannot be recalled");
  }
  c.set("messageId", id);
  return c.json(messageView(current));
});
