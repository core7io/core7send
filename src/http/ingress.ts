/** Provider events from EventBridge, authenticated by the shared ingress key. */
import { Hono } from "hono";
import { ApiError } from "../core/errors.ts";
import { ingestSesEvent } from "../core/events.ts";
import { expectationsFor } from "../runtime.ts";
import { secretsEqual } from "../shared/crypto.ts";
import { KIB, readJson } from "./body.ts";
import type { AppEnv } from "./context.ts";

const MAX_EVENT_BODY = 256 * KIB;

export const ingress = new Hono<AppEnv>();

ingress.post("/ses", async (c) => {
  const expected = c.env.INGRESS_KEY;
  const provided = c.req.header("x-core7send-ingress-key");
  if (!expected || !provided || !(await secretsEqual(provided, expected))) {
    throw new ApiError(401, "unauthorized", "Invalid ingress key");
  }
  const event = await readJson(c.req.raw, MAX_EVENT_BODY);
  const outcome = await ingestSesEvent(c.env.DB, event, Date.now(), expectationsFor(c.env));
  if (outcome === "invalid") throw new ApiError(400, "invalid_event", "Not an SES event");
  if (outcome === "foreign")
    throw new ApiError(403, "foreign_event", "Event from another account or region");
  return c.json({ outcome });
});
