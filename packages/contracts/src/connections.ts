/**
 * The connection API: what a management workspace, such as Core7web, sends and receives with a
 * connection grant. Its credential is the whole connection string the operator gave it once,
 * `c7link.<base64url of the HTTPS origin>.<grant id>.<secret>`, sent as the bearer.
 *
 * A grant lists the domains the operator approved for it and issues one send-only token per site
 * and domain. It can't reach another domain, a tenant, DNS, or the operator API.
 *
 * These field names are camelCase, unlike /v1's application API: the wire was agreed with its
 * first client. Requests are strict; responses may gain fields.
 */
import { z } from "zod";

export const CONNECTION_PREFIX = "c7link";

/** A grant id: what the operator sees in `c7send grant list`. */
export const GrantId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** The workspace's own name for a site. Opaque to core7send. */
export const SiteId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, {
  error: "1 to 128 of A-Z, a-z, 0-9, _ and -",
});

export const ConnectionMode = z.enum(["capture", "live"]);

export const ConnectionDomain = z.object({
  name: z.string(),
  /** The tenant's name: the client the domain belongs to. */
  client: z.string(),
  projectId: z.string(),
  /**
   * True when mail from the domain would be accepted now: verified, its project and tenant not
   * paused, and where the deployment sends live, associated with a provider tenant in good
   * standing. In capture mode a verified domain is ready.
   */
  ready: z.boolean(),
  /** The project's 24-hour limit. */
  dailyLimit: z.number().int().nullable(),
  /** Messages the project accepted in the last 24 hours. */
  used: z.number().int().nullable(),
});

export const ConnectionSite = z.object({
  siteId: z.string(),
  domain: z.string(),
  /** True while the site has an unrevoked token for the domain. */
  active: z.boolean(),
});

export const ConnectionDomainList = z.object({
  /** capture: issued tokens' mail is recorded, never sent. live: it is sent. */
  mode: ConnectionMode,
  domains: z.array(ConnectionDomain),
  sites: z.array(ConnectionSite),
});

const domainName = z
  .string()
  .min(1)
  .max(253)
  .transform((value) => value.toLowerCase());

export const SiteTokenRequest = z.strictObject({
  siteId: SiteId,
  domain: domainName,
  projectId: z.string().min(1).max(64),
});

export const SiteToken = z.object({
  /** `c7s.<token id>.<secret>`: messages:send from this domain only. The same while active. */
  token: z.string(),
  siteId: z.string(),
  domain: z.string(),
  projectId: z.string(),
});

export const SiteTokenRevokeRequest = SiteTokenRequest;

export const SiteTokenRevoked = z.object({ revoked: z.literal(true) });

export type ConnectionDomainList = z.infer<typeof ConnectionDomainList>;
export type SiteTokenRequest = z.infer<typeof SiteTokenRequest>;
export type SiteToken = z.infer<typeof SiteToken>;
