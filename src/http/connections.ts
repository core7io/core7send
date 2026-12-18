/**
 * The connection API under /v1/connections. Authority comes only from the connection string, sent
 * whole as the bearer: it names the grant, and the grant names the domains its workspace may use.
 * No request field can name a tenant, and nothing here reaches /admin, DNS or another grant.
 */
import { type ConnectionDomainList, type SiteToken, SiteTokenRevoked } from "@core7send/contracts";
import { Hono, type MiddlewareHandler } from "hono";
import {
  authenticateGrant,
  connectionDomains,
  type GrantPrincipal,
  issueSiteToken,
  parseSiteRequest,
  revokeSiteToken,
} from "../core/connections.ts";
import { bearerFrom } from "../core/tokens.ts";
import { KIB, readJson } from "./body.ts";
import type { AppEnv } from "./context.ts";

const MAX_CONNECTION_BODY = 4 * KIB;

type ConnectionEnv = AppEnv & { Variables: { grant: GrantPrincipal } };

export const connections = new Hono<ConnectionEnv>();

const authorizeGrant: MiddlewareHandler<ConnectionEnv> = async (c, next) => {
  c.header("cache-control", "no-store");
  const grant = await authenticateGrant(
    c.env.DB,
    bearerFrom(c.req.header("authorization")),
    new URL(c.req.url).origin,
    Date.now(),
  );
  c.set("grant", grant);
  await next();
};

connections.use("*", authorizeGrant);

connections.get("/domains", async (c) => {
  const body: ConnectionDomainList = await connectionDomains(
    c.env.DB,
    c.var.grant,
    c.env.DELIVERY_MODE === "ses" ? "ses" : "capture",
    Date.now(),
  );
  return c.json(body);
});

connections.post("/sites", async (c) => {
  const request = parseSiteRequest(await readJson(c.req.raw, MAX_CONNECTION_BODY));
  const body: SiteToken = await issueSiteToken(
    c.env.DB,
    c.var.grant,
    request,
    Date.now(),
    c.env.DELIVERY_MODE === "ses" ? "ses" : "capture",
  );
  return c.json(body);
});

connections.delete("/sites", async (c) => {
  const request = parseSiteRequest(await readJson(c.req.raw, MAX_CONNECTION_BODY));
  const body = await revokeSiteToken(c.env.DB, c.var.grant, request, Date.now());
  return c.json(SiteTokenRevoked.parse(body));
});
