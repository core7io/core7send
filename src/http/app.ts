/**
 * The Worker's HTTP surface: the application API under /v1, delegated workspace connections under
 * /v1/connections, provider events under /ingress, and the operator API under /admin. Every
 * response carries x-request-id, and every error has the same shape. Each request logs one line
 * of ids, classes and timings; never a key, an address, a subject, a body or a credential.
 */
import { ERRORS, isErrorCode } from "@core7send/contracts";
import { Hono } from "hono";
import { routePath } from "hono/route";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ApiError } from "../core/errors.ts";
import { writeRequestLog } from "../core/logs.ts";
import { newId } from "../shared/ids.ts";
import { admin } from "./admin.ts";
import { connections } from "./connections.ts";
import type { AppEnv } from "./context.ts";
import { ingress } from "./ingress.ts";
import { v1 } from "./v1.ts";

export const app = new Hono<AppEnv>();

app.use("*", async (c, next) => {
  const started = Date.now();
  const requestId = newId("req", started);
  c.set("requestId", requestId);
  c.header("x-request-id", requestId);
  await next();
  const principal = c.var.principal;
  const log = {
    request_id: requestId,
    method: ["GET", "POST", "PATCH", "DELETE", "PUT", "OPTIONS", "HEAD"].includes(c.req.method)
      ? c.req.method
      : "OTHER",
    route: routePath(c).includes("*") ? "(unmatched)" : routePath(c),
    status: c.res.status,
    code: c.var.errorCode ?? null,
    duration_ms: Date.now() - started,
    token_id: principal?.tokenId ?? null,
    project_id: principal?.projectId ?? null,
    message_id: c.var.messageId ?? null,
  };
  c.executionCtx.waitUntil(
    writeRequestLog(c.env.DB, started, log).catch(() => {
      console.error(JSON.stringify({ event: "log_persistence_failed", request_id: requestId }));
    }),
  );
  console.log(
    JSON.stringify({
      event: "request",
      ...log,
    }),
  );
});

function errorBody(requestId: string, code: string, message: string, status: number) {
  const retryable = isErrorCode(code) ? ERRORS[code].retryable : status === 429 || status >= 500;
  return { error: { code, message, request_id: requestId, retryable } };
}

app.onError((error, c) => {
  if (error instanceof ApiError) {
    c.set("errorCode", error.code);
    for (const [name, value] of Object.entries(error.headers)) c.header(name, value);
    return c.json(
      errorBody(c.var.requestId, error.code, error.message, error.status),
      error.status as ContentfulStatusCode,
    );
  }
  c.set("errorCode", "internal_error");
  console.error(
    JSON.stringify({ event: "internal_error", request_id: c.var.requestId, name: "Error" }),
  );
  return c.json(errorBody(c.var.requestId, "internal_error", "Internal error", 500), 500);
});

app.notFound((c) => {
  c.set("errorCode", "not_found");
  return c.json(errorBody(c.var.requestId, "not_found", "No such route", 404), 404);
});

app.get("/health", (c) =>
  c.json({ ok: true, delivery_mode: c.env.DELIVERY_MODE === "ses" ? "ses" : "capture" }),
);

app.route("/v1/connections", connections);
app.route("/v1", v1);
app.route("/ingress", ingress);
app.route("/admin", admin);
