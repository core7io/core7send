/**
 * Connection grants: delegated, revocable authority for one management workspace.
 *
 * The operator creates a grant for exact domains (`c7send grant create`). The workspace receives
 * the connection string once, `c7link.<base64url origin>.<grant id>.<secret>`, and sends it whole
 * as its bearer. With it, the workspace can only:
 *
 * - list the approved domains, whether each is ready, and the site tokens it issued;
 * - issue a site token: `messages:send` from one approved domain of its bound project, nothing
 *   else. A repeated request answers the same token while it is active;
 * - revoke a site token it issued.
 *
 * It never names a tenant, never reaches another domain, and never touches DNS or /admin. Only a
 * SHA-256 digest of the grant's secret is stored. A site token's secret is derived from the grant's
 * secret and the token id (HMAC-SHA256), so a retry can be answered with the same token without
 * storing any token secret: only the holder of the grant secret can derive it again.
 */
import { CONNECTION_PREFIX, GrantId, SiteTokenRequest } from "@core7send/contracts";
import {
  base64Decode,
  base64UrlEncode,
  hmacSha256,
  randomSecret,
  secretsEqual,
  sha256Hex,
} from "../shared/crypto.ts";
import { newId } from "../shared/ids.ts";
import { audit } from "./admin.ts";
import { ApiError } from "./errors.ts";
import { iso, type TokenMode } from "./rows.ts";
import { BINDING_USABLE_SQL } from "./tenants.ts";
import { MAX_TOKEN_DAILY_LIMIT } from "./tokens.ts";

export interface GrantRow {
  id: string;
  label: string;
  origin: string;
  secret_sha256: string;
  token_mode: TokenMode;
  site_daily_limit: number | null;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
}

export interface GrantDomainRow {
  grant_id: string;
  domain: string;
  tenant_id: string;
  project_id: string;
  approved_at: number;
}

/** A grant whose secret matched, for the request that presented it. */
export interface GrantPrincipal {
  grant: GrantRow;
  /** The presented secret: it keys site token secrets, and is never stored. */
  secret: string;
}

/** What happens to the site tokens a grant issued when it, or a domain's approval, goes. */
export type SiteTokenFate = "revoke" | "keep";

/** Unrevoked site tokens one grant may hold at once. */
export const MAX_ACTIVE_SITE_TOKENS = 1000;

/** Domains in one grant. */
export const MAX_GRANT_DOMAINS = 500;

const SITE_TOKEN_CONTEXT = "core7send site token v1\n";
const DAY_MS = 24 * 3_600_000;

function invalid(message: string): ApiError {
  return new ApiError(400, "invalid_request", message);
}

/** Loopback hosts, where local development serves plain HTTP. No deployed Worker is reached so. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * An HTTPS origin, as URL.origin writes it, or a 400. No path, query, fragment or user. Plain HTTP
 * only on a loopback host, for local development and the local proof.
 */
export function normalizeOrigin(value: string): string {
  const problem = invalid("origin: an HTTPS origin, such as https://send.example.com");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw problem;
  }
  const scheme =
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
  if (
    !scheme ||
    url.username !== "" ||
    url.password !== "" ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search !== "" ||
    url.hash !== "" ||
    value.endsWith("?") ||
    value.endsWith("#")
  ) {
    throw problem;
  }
  return url.origin;
}

export function connectionString(origin: string, grantId: string, secret: string): string {
  const encodedOrigin = base64UrlEncode(new TextEncoder().encode(origin));
  return `${CONNECTION_PREFIX}.${encodedOrigin}.${grantId}.${secret}`;
}

function base64UrlDecode(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  try {
    return base64Decode(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  } catch {
    return null;
  }
}

/** The parts of a connection string, or null when it isn't one. */
export function parseConnection(
  value: string,
): { origin: string; grantId: string; secret: string } | null {
  const parts = value.split(".");
  if (parts.length !== 4 || parts[0] !== CONNECTION_PREFIX) return null;
  const [, encodedOrigin, grantId, secret] = parts as [string, string, string, string];
  if (!GrantId.safeParse(grantId).success) return null;
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(secret)) return null;
  const bytes = base64UrlDecode(encodedOrigin);
  if (!bytes) return null;
  let origin: string;
  try {
    origin = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
  return { origin, grantId, secret };
}

export type GrantState = "active" | "revoked" | "expired";

export function grantState(row: GrantRow, now: number): GrantState {
  if (row.revoked_at !== null) return "revoked";
  if (row.expires_at !== null && row.expires_at <= now) return "expired";
  return "active";
}

/**
 * Resolves the bearer to its grant, or throws a 401. The connection must name this deployment's
 * origin, both in the string and as recorded for the grant, so a string made for one deployment
 * is refused by every other. Revoked and expired are told apart only after the secret matched.
 */
export async function authenticateGrant(
  db: D1Database,
  bearer: string | null,
  requestOrigin: string,
  now: number,
): Promise<GrantPrincipal> {
  const unauthorized = new ApiError(401, "unauthorized", "Missing or invalid connection");
  const parsed = bearer ? parseConnection(bearer) : null;
  if (!parsed) throw unauthorized;
  const row = await db
    .prepare("SELECT * FROM connection_grants WHERE id = ?")
    .bind(parsed.grantId)
    .first<GrantRow>();
  // Hash even when the grant is unknown, so both paths take similar time.
  const digest = await sha256Hex(parsed.secret);
  if (!row || !(await secretsEqual(digest, row.secret_sha256))) throw unauthorized;
  if (parsed.origin !== row.origin || row.origin !== requestOrigin) {
    throw new ApiError(401, "unauthorized", "This connection is for another core7send origin");
  }
  if (row.revoked_at !== null) {
    throw new ApiError(401, "grant_revoked", "This connection was revoked");
  }
  if (row.expires_at !== null && row.expires_at <= now) {
    throw new ApiError(401, "grant_expired", "This connection has expired");
  }
  return { grant: row, secret: parsed.secret };
}

/** The domain names, lowercased, deduplicated and sorted, or a 400. */
function domainNames(names: readonly string[]): string[] {
  const out = [...new Set(names.map((n) => n.trim().toLowerCase()))].sort();
  if (out.length === 0) throw invalid("domains: at least one");
  if (out.length > MAX_GRANT_DOMAINS) throw invalid(`domains: at most ${MAX_GRANT_DOMAINS}`);
  return out;
}

/**
 * Reads the domains to approve, refusing any core7send doesn't have and any the grant already
 * approved for another project.
 */
async function approvalsFor(
  db: D1Database,
  grantId: string | null,
  names: readonly string[],
): Promise<Array<{ name: string; tenant_id: string; project_id: string }>> {
  const list = JSON.stringify(names);
  const [found, existing] = await db.batch([
    db
      .prepare(
        `SELECT name, tenant_id, project_id FROM domains
         WHERE name IN (SELECT value FROM json_each(?)) ORDER BY name`,
      )
      .bind(list),
    db
      .prepare(
        `SELECT domain, project_id FROM connection_grant_domains
         WHERE grant_id = ? AND domain IN (SELECT value FROM json_each(?))`,
      )
      .bind(grantId ?? "", list),
  ]);
  const rows = (found?.results ?? []) as Array<{
    name: string;
    tenant_id: string;
    project_id: string;
  }>;
  const known = new Set(rows.map((r) => r.name));
  const unknown = names.filter((n) => !known.has(n));
  if (unknown.length > 0) throw invalid(`domains: not a registered domain: ${unknown.join(", ")}`);
  for (const approved of (existing?.results ?? []) as Array<{
    domain: string;
    project_id: string;
  }>) {
    const current = rows.find((r) => r.name === approved.domain);
    if (current && current.project_id !== approved.project_id) {
      throw new ApiError(
        409,
        "grant_domain_moved",
        `${approved.domain} was approved for project ${approved.project_id} and now belongs to ` +
          `${current.project_id}; remove its approval first`,
      );
    }
  }
  return rows;
}

function approvalStatements(
  db: D1Database,
  grantId: string,
  rows: ReadonlyArray<{ name: string; tenant_id: string; project_id: string }>,
  now: number,
): D1PreparedStatement[] {
  return rows.map((row) =>
    db
      .prepare(
        `INSERT INTO connection_grant_domains (grant_id, domain, tenant_id, project_id, approved_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (grant_id, domain) DO NOTHING`,
      )
      .bind(grantId, row.name, row.tenant_id, row.project_id, now),
  );
}

async function writeApprovals(db: D1Database, statements: D1PreparedStatement[]) {
  try {
    await db.batch(statements);
  } catch (error) {
    if (error instanceof Error && error.message.includes("grant_binding_changed")) {
      throw new ApiError(
        409,
        "grant_binding_changed",
        "Check the grant and domain ownership again",
      );
    }
    throw error;
  }
}

export interface GrantInput {
  label: string;
  origin: string;
  domains: readonly string[];
  mode: TokenMode;
  siteDailyLimit: number | null;
  expiresAt: number | null;
}

/** Creates a grant for exact domains. Returns the connection string, shown this once. */
export async function createGrant(
  db: D1Database,
  input: GrantInput,
  now: number,
): Promise<{ connection: string; row: GrantRow }> {
  const label = input.label.trim();
  if (label.length === 0 || label.length > 200) throw invalid("label: 1 to 200 characters");
  const origin = normalizeOrigin(input.origin);
  if (
    input.siteDailyLimit !== null &&
    (!Number.isInteger(input.siteDailyLimit) ||
      input.siteDailyLimit < 1 ||
      input.siteDailyLimit > MAX_TOKEN_DAILY_LIMIT)
  ) {
    throw invalid(`site_daily_limit: a whole number from 1 to ${MAX_TOKEN_DAILY_LIMIT}`);
  }
  if (input.expiresAt !== null && input.expiresAt <= now) {
    throw invalid("expires_at: must be in the future");
  }
  const domains = await approvalsFor(db, null, domainNames(input.domains));
  const secret = randomSecret(32);
  const row: GrantRow = {
    id: newId("cg", now),
    label,
    origin,
    secret_sha256: await sha256Hex(secret),
    token_mode: input.mode,
    site_daily_limit: input.siteDailyLimit,
    created_at: now,
    expires_at: input.expiresAt,
    revoked_at: null,
  };
  await writeApprovals(db, [
    db
      .prepare(
        `INSERT INTO connection_grants (id, label, origin, secret_sha256, token_mode,
           site_daily_limit, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.id,
        row.label,
        row.origin,
        row.secret_sha256,
        row.token_mode,
        row.site_daily_limit,
        now,
        row.expires_at,
      ),
    ...approvalStatements(db, row.id, domains, now),
  ]);
  await audit(db, now, "grant.create", row.id, {
    label: row.label,
    origin: row.origin,
    token_mode: row.token_mode,
    site_daily_limit: row.site_daily_limit,
    expires_at: iso(row.expires_at),
    domains: domains.map((d) => ({ name: d.name, project_id: d.project_id })),
  });
  return { connection: connectionString(origin, row.id, secret), row };
}

export async function getGrant(db: D1Database, id: string): Promise<GrantRow> {
  const row = await db
    .prepare("SELECT * FROM connection_grants WHERE id = ?")
    .bind(id)
    .first<GrantRow>();
  if (!row) throw new ApiError(404, "not_found", "Unknown grant");
  return row;
}

function refuseRevoked(row: GrantRow): void {
  if (row.revoked_at !== null) {
    throw new ApiError(409, "grant_revoked", "The grant was revoked; create a new one");
  }
}

/** Approves more exact domains for a grant. Approving one again changes nothing. */
export async function approveDomains(
  db: D1Database,
  id: string,
  names: readonly string[],
  now: number,
): Promise<void> {
  refuseRevoked(await getGrant(db, id));
  const domains = await approvalsFor(db, id, domainNames(names));
  await writeApprovals(db, approvalStatements(db, id, domains, now));
  await audit(db, now, "grant.approve", id, {
    domains: domains.map((d) => ({ name: d.name, project_id: d.project_id })),
  });
}

function revokeSiteTokensStatement(
  db: D1Database,
  grantId: string,
  domain: string | null,
  now: number,
): D1PreparedStatement {
  return domain === null
    ? db
        .prepare("UPDATE tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL")
        .bind(now, grantId)
    : db
        .prepare(
          `UPDATE tokens SET revoked_at = ?
           WHERE grant_id = ? AND allowed_domains = json_array(?) AND revoked_at IS NULL`,
        )
        .bind(now, grantId, domain);
}

/**
 * Withdraws approvals. With `revoke`, the grant's site tokens for those domains are revoked in
 * the same transaction; with `keep`, they keep sending until revoked one by one.
 */
export async function removeDomains(
  db: D1Database,
  id: string,
  names: readonly string[],
  siteTokens: SiteTokenFate,
  now: number,
): Promise<{ removed: string[]; site_tokens_revoked: number }> {
  await getGrant(db, id);
  const domains = domainNames(names);
  const statements: D1PreparedStatement[] = [];
  for (const domain of domains) {
    statements.push(
      db
        .prepare("DELETE FROM connection_grant_domains WHERE grant_id = ? AND domain = ?")
        .bind(id, domain),
    );
    if (siteTokens === "revoke") statements.push(revokeSiteTokensStatement(db, id, domain, now));
  }
  const results = await db.batch(statements);
  const removed: string[] = [];
  let revoked = 0;
  let i = 0;
  for (const domain of domains) {
    if ((results[i++]?.meta.changes ?? 0) > 0) removed.push(domain);
    if (siteTokens === "revoke") revoked += results[i++]?.meta.changes ?? 0;
  }
  await audit(db, now, "grant.remove_domains", id, {
    removed,
    site_tokens: siteTokens,
    site_tokens_revoked: revoked,
  });
  return { removed, site_tokens_revoked: revoked };
}

/**
 * Revokes a grant for good. With `revoke`, every site token it issued is revoked in the same
 * transaction; with `keep`, sites keep sending, and only the operator can revoke their tokens.
 * Repeating it changes nothing but may revoke site tokens kept before.
 */
export async function revokeGrant(
  db: D1Database,
  id: string,
  siteTokens: SiteTokenFate,
  now: number,
): Promise<{ revoked_at: string | null; site_tokens_revoked: number }> {
  await getGrant(db, id);
  const results = await db.batch([
    db
      .prepare("UPDATE connection_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .bind(now, id),
    ...(siteTokens === "revoke" ? [revokeSiteTokensStatement(db, id, null, now)] : []),
  ]);
  const revoked = siteTokens === "revoke" ? (results[1]?.meta.changes ?? 0) : 0;
  await audit(db, now, "grant.revoke", id, {
    site_tokens: siteTokens,
    site_tokens_revoked: revoked,
  });
  const row = await getGrant(db, id);
  return { revoked_at: iso(row.revoked_at), site_tokens_revoked: revoked };
}

/** The operator's view of a grant. The secret and its digest never leave the database. */
export async function grantView(db: D1Database, row: GrantRow, now: number) {
  const [domains, tokens] = await db.batch([
    db
      .prepare(
        `SELECT gd.domain, gd.tenant_id, gd.project_id, gd.approved_at,
           d.project_id IS gd.project_id AS bound
         FROM connection_grant_domains gd LEFT JOIN domains d ON d.name = gd.domain
         WHERE gd.grant_id = ? ORDER BY gd.domain`,
      )
      .bind(row.id),
    db
      .prepare(`SELECT COUNT(*) AS active FROM tokens WHERE grant_id = ? AND revoked_at IS NULL`)
      .bind(row.id),
  ]);
  return {
    id: row.id,
    label: row.label,
    origin: row.origin,
    state: grantState(row, now),
    mode: row.token_mode,
    site_daily_limit: row.site_daily_limit,
    created_at: iso(row.created_at),
    expires_at: iso(row.expires_at),
    revoked_at: iso(row.revoked_at),
    domains: ((domains?.results ?? []) as Array<GrantDomainRow & { bound: number }>).map((d) => ({
      name: d.domain,
      tenant_id: d.tenant_id,
      project_id: d.project_id,
      approved_at: iso(d.approved_at),
      // False when the domain is gone or now belongs to another project: the grant can't use it.
      in_place: d.bound === 1,
    })),
    active_site_tokens: (tokens?.results[0] as { active: number } | undefined)?.active ?? 0,
  };
}

/** The approved domains still in place: in the project they were approved for. */
const IN_PLACE = `FROM connection_grant_domains gd
  JOIN domains d ON d.name = gd.domain AND d.project_id = gd.project_id
    AND d.tenant_id = gd.tenant_id
  JOIN projects p ON p.id = gd.project_id
  JOIN tenants t ON t.id = gd.tenant_id`;

// Use the same decision in inventory, issuance and the replay of an existing credential.
function readySql(live: boolean) {
  const associated = live
    ? `AND EXISTS (SELECT 1 FROM tenant_bindings b WHERE b.tenant_id = gd.tenant_id
              AND b.id = d.association_binding_id AND ${BINDING_USABLE_SQL})`
    : "";
  return `(d.status = 'verified' AND p.paused = 0 AND t.paused = 0 ${associated})`;
}

/**
 * What GET /v1/connections/domains answers: the approved domains in place, whether each is ready
 * for the tokens this grant issues, and the sites it issued tokens for.
 */
export async function connectionDomains(
  db: D1Database,
  principal: GrantPrincipal,
  deliveryMode: "ses" | "capture",
  now: number,
) {
  const { grant } = principal;
  const live = deliveryMode === "ses" && grant.token_mode === "live";
  const [domains, sites] = await db.batch([
    db
      .prepare(
        `SELECT gd.domain AS name, t.name AS client, gd.project_id, p.daily_limit,
           (SELECT COUNT(*) FROM messages m WHERE m.project_id = gd.project_id
              AND m.created_at > ?2) AS used,
           ${readySql(live)} AS ready
         ${IN_PLACE}
         WHERE gd.grant_id = ?1 ORDER BY gd.domain`,
      )
      .bind(grant.id, now - DAY_MS),
    db
      .prepare(
        `SELECT site_id, json_extract(allowed_domains, '$[0]') AS domain,
           MAX(revoked_at IS NULL) AS active
         FROM tokens WHERE grant_id = ? AND EXISTS
             (SELECT 1 ${IN_PLACE} WHERE gd.grant_id = tokens.grant_id
              AND gd.domain = json_extract(tokens.allowed_domains, '$[0]')
              AND gd.project_id = tokens.project_id)
           GROUP BY site_id, domain ORDER BY site_id, domain`,
      )
      .bind(grant.id),
  ]);
  type DomainRead = {
    name: string;
    client: string;
    project_id: string;
    ready: number;
    daily_limit: number;
    used: number;
  };
  return {
    mode: live ? ("live" as const) : ("capture" as const),
    domains: ((domains?.results ?? []) as DomainRead[]).map((d) => ({
      name: d.name,
      client: d.client,
      projectId: d.project_id,
      ready: d.ready === 1,
      dailyLimit: d.daily_limit,
      used: d.used,
    })),
    sites: (
      (sites?.results ?? []) as Array<{ site_id: string; domain: string; active: number }>
    ).map((s) => ({ siteId: s.site_id, domain: s.domain, active: s.active === 1 })),
  };
}

/** A site token's secret: only the holder of the grant secret can derive it. */
async function siteTokenSecret(grantSecret: string, tokenId: string): Promise<string> {
  const key = new TextEncoder().encode(grantSecret);
  return base64UrlEncode(await hmacSha256(key, `${SITE_TOKEN_CONTEXT}${tokenId}`));
}

function notApproved(domain: string): ApiError {
  return new ApiError(
    403,
    "domain_not_granted",
    `This connection may not manage tokens for ${domain} in that project`,
  );
}

export function parseSiteRequest(raw: unknown): SiteTokenRequest {
  const parsed = SiteTokenRequest.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw invalid(`${issue?.path.join(".") || "body"}: ${issue?.message ?? "invalid"}`);
  }
  return parsed.data;
}

/**
 * Issues the site's token for one approved domain, or answers the one it already has. The INSERT
 * re-checks the grant, the approval and the cap in the same statement, so a revocation committed
 * first always wins, and the unique index means concurrent requests settle on one token.
 */
export async function issueSiteToken(
  db: D1Database,
  principal: GrantPrincipal,
  request: SiteTokenRequest,
  now: number,
  deliveryMode: "ses" | "capture",
): Promise<{ token: string; siteId: string; domain: string; projectId: string }> {
  const { grant, secret } = principal;
  const ready = readySql(deliveryMode === "ses" && grant.token_mode === "live");
  const approval = await db
    .prepare(`SELECT gd.domain, gd.tenant_id, gd.project_id ${IN_PLACE}
      WHERE gd.grant_id = ? AND gd.domain = ? AND gd.project_id = ?`)
    .bind(grant.id, request.domain, request.projectId)
    .first<GrantDomainRow>();
  if (!approval) throw notApproved(request.domain);
  const allowed = JSON.stringify([approval.domain]);

  const existing = () =>
    db
      .prepare(
        `SELECT id, project_id FROM tokens WHERE grant_id = ? AND site_id = ?
           AND allowed_domains = ? AND project_id = ? AND revoked_at IS NULL
           AND EXISTS (SELECT 1 FROM connection_grants WHERE id = tokens.grant_id
             AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?))
           AND EXISTS (SELECT 1 ${IN_PLACE}
             WHERE gd.grant_id = tokens.grant_id AND gd.domain = ?
             AND gd.project_id = tokens.project_id AND ${ready})`,
      )
      .bind(grant.id, request.siteId, allowed, request.projectId, now, request.domain)
      .first<{ id: string; project_id: string }>();
  const answer = async (row: { id: string; project_id: string }) => {
    if (row.project_id !== approval.project_id) throw notApproved(request.domain);
    return {
      token: `c7s.${row.id}.${await siteTokenSecret(secret, row.id)}`,
      siteId: request.siteId,
      domain: approval.domain,
      projectId: approval.project_id,
    };
  };

  const found = await existing();
  if (found) return answer(found);

  const id = newId("tok", now);
  const label = `grant ${grant.id} site ${request.siteId}`;
  const result = await db
    .prepare(
      `INSERT INTO tokens (id, tenant_id, project_id, secret_sha256, label, mode, created_at,
         scopes, allowed_domains, daily_limit, expires_at, grant_id, site_id)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, 'messages:send', ?8, ?9, NULL, ?10, ?11
       WHERE EXISTS (SELECT 1 FROM connection_grants WHERE id = ?10 AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?7))
         AND EXISTS (SELECT 1 ${IN_PLACE}
           WHERE gd.grant_id = ?10 AND gd.domain = ?12 AND gd.project_id = ?3 AND ${ready})
         AND (SELECT COUNT(*) FROM tokens WHERE grant_id = ?10 AND revoked_at IS NULL) < ?13
       ON CONFLICT DO NOTHING`,
    )
    .bind(
      id,
      approval.tenant_id,
      approval.project_id,
      await sha256Hex(await siteTokenSecret(secret, id)),
      label,
      grant.token_mode,
      now,
      allowed,
      grant.site_daily_limit,
      grant.id,
      request.siteId,
      approval.domain,
      MAX_ACTIVE_SITE_TOKENS,
    )
    .run();
  if (result.meta.changes > 0) {
    await audit(db, now, "token.create", id, {
      project_id: approval.project_id,
      mode: grant.token_mode,
      scopes: ["messages:send"],
      allowed_domains: [approval.domain],
      daily_limit: grant.site_daily_limit,
      grant_id: grant.id,
      site_id: request.siteId,
    });
    return answer({ id, project_id: approval.project_id });
  }
  // Another request made it first, or something changed: say which.
  const raced = await existing();
  if (raced) return answer(raced);
  const current = await getGrant(db, grant.id);
  if (current.revoked_at !== null) {
    throw new ApiError(401, "grant_revoked", "This connection was revoked");
  }
  if (current.expires_at !== null && current.expires_at <= now) {
    throw new ApiError(401, "grant_expired", "This connection has expired");
  }
  const active = await db
    .prepare("SELECT COUNT(*) AS n FROM tokens WHERE grant_id = ? AND revoked_at IS NULL")
    .bind(grant.id)
    .first<{ n: number }>();
  if ((active?.n ?? 0) >= MAX_ACTIVE_SITE_TOKENS) {
    throw new ApiError(
      409,
      "grant_site_limit",
      `This connection already has ${MAX_ACTIVE_SITE_TOKENS} active site tokens; revoke unused ones`,
    );
  }
  throw new ApiError(409, "domain_unavailable", "Check the sending domain and its approval");
}

/** Revokes the site's token for the domain, if it has one. Safe to repeat. */
export async function revokeSiteToken(
  db: D1Database,
  principal: GrantPrincipal,
  request: SiteTokenRequest,
  now: number,
): Promise<{ revoked: true }> {
  const { results } = await db
    .prepare(
      `UPDATE tokens SET revoked_at = ?1
       WHERE grant_id = ?2 AND site_id = ?3 AND allowed_domains = json_array(?4) AND project_id = ?5
         AND revoked_at IS NULL
         AND EXISTS (SELECT 1 FROM connection_grants WHERE id = ?2 AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?1))
         AND EXISTS (SELECT 1 ${IN_PLACE} WHERE gd.grant_id = ?2 AND gd.domain = ?4
           AND gd.project_id = ?5 AND gd.tenant_id = tokens.tenant_id)
       RETURNING id`,
    )
    .bind(now, principal.grant.id, request.siteId, request.domain, request.projectId)
    .all<{ id: string }>();
  // Only an authorized retry can report success when no token changed.
  if (!results.length) {
    const current = await getGrant(db, principal.grant.id);
    if (current.revoked_at !== null)
      throw new ApiError(401, "grant_revoked", "This connection was revoked");
    if (current.expires_at !== null && current.expires_at <= now) {
      throw new ApiError(401, "grant_expired", "This connection has expired");
    }
    const approved = await db
      .prepare(`SELECT 1 ${IN_PLACE}
      WHERE gd.grant_id = ? AND gd.domain = ? AND gd.project_id = ?`)
      .bind(current.id, request.domain, request.projectId)
      .first();
    if (!approved) throw notApproved(request.domain);
  }
  for (const row of results) {
    await audit(db, now, "token.revoke", row.id, {
      grant_id: principal.grant.id,
      site_id: request.siteId,
    });
  }
  return { revoked: true };
}
