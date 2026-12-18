/**
 * Application tokens. A token is shown once as `c7s.<token id>.<secret>`; only a SHA-256 digest
 * of the 256-bit secret is stored. The token id resolves the tenant and project on the server, so
 * a request can never name its own tenant.
 *
 * A token's grants are fixed when it is issued: its scopes, the project domains it may send from,
 * an optional daily cap and an optional expiry. Only revocation changes a token afterwards, so a
 * grant checked once can't change under the request. Rotation is a new token with the same grants.
 */
import { SCOPES, type Scope } from "@core7send/contracts";
import { randomSecret, secretsEqual, sha256Hex } from "../shared/crypto.ts";
import { newId } from "../shared/ids.ts";
import { ApiError } from "./errors.ts";
import { iso, type TokenMode, type TokenRow } from "./rows.ts";

export interface Principal {
  tokenId: string;
  tenantId: string;
  projectId: string;
  mode: TokenMode;
  scopes: ReadonlySet<Scope>;
  /** The domains the token may send from; null means every domain of its project. */
  allowedDomains: ReadonlySet<string> | null;
}

export interface TokenGrants {
  scopes: readonly Scope[];
  allowedDomains: readonly string[] | null;
  dailyLimit: number | null;
  expiresAt: number | null;
}

/** What a token gets unless the operator narrows it, and what every token issued before had. */
export const DEFAULT_GRANTS: TokenGrants = {
  scopes: ["messages:send", "messages:read", "domains:read"],
  allowedDomains: null,
  dailyLimit: null,
  expiresAt: null,
};

export const MAX_TOKEN_DAILY_LIMIT = 1_000_000;

function invalid(message: string): ApiError {
  return new ApiError(400, "invalid_request", message);
}

function storedScopes(scopes: readonly Scope[]): string {
  return SCOPES.filter((scope) => scopes.includes(scope)).join(" ");
}

function parseScopes(stored: string): Set<Scope> {
  return new Set(SCOPES.filter((scope) => stored.split(" ").includes(scope)));
}

function parseDomains(stored: string | null): string[] | null {
  if (stored === null) return null;
  const parsed: unknown = JSON.parse(stored);
  return Array.isArray(parsed) ? parsed.filter((d): d is string => typeof d === "string") : [];
}

export async function issueToken(
  db: D1Database,
  input: { projectId: string; label: string; mode: TokenMode; grants?: Partial<TokenGrants> },
  now: number,
): Promise<{ token: string; row: TokenRow }> {
  const project = await db
    .prepare("SELECT id, tenant_id FROM projects WHERE id = ?")
    .bind(input.projectId)
    .first<{ id: string; tenant_id: string }>();
  if (!project) throw new ApiError(404, "not_found", "Unknown project");
  const grants = { ...DEFAULT_GRANTS, ...input.grants };

  if (grants.scopes.length === 0) throw invalid("scopes: at least one");
  let domains: string[] | null = null;
  if (grants.allowedDomains !== null) {
    domains = [...new Set(grants.allowedDomains.map((d) => d.toLowerCase()))].sort();
    if (domains.length === 0) throw invalid("allowed_domains: at least one, or null for all");
    const { results } = await db
      .prepare(
        "SELECT name FROM domains WHERE project_id = ? AND name IN (SELECT value FROM json_each(?))",
      )
      .bind(project.id, JSON.stringify(domains))
      .all<{ name: string }>();
    const known = new Set(results.map((r) => r.name));
    const unknown = domains.filter((d) => !known.has(d));
    if (unknown.length > 0) {
      throw invalid(`allowed_domains: not a domain of this project: ${unknown.join(", ")}`);
    }
  }
  if (
    grants.dailyLimit !== null &&
    (!Number.isInteger(grants.dailyLimit) ||
      grants.dailyLimit < 1 ||
      grants.dailyLimit > MAX_TOKEN_DAILY_LIMIT)
  ) {
    throw invalid(`daily_limit: a whole number from 1 to ${MAX_TOKEN_DAILY_LIMIT}`);
  }
  if (grants.expiresAt !== null && grants.expiresAt <= now) {
    throw invalid("expires_at: must be in the future");
  }

  const id = newId("tok", now);
  const secret = randomSecret(32);
  const row: TokenRow = {
    id,
    tenant_id: project.tenant_id,
    project_id: project.id,
    secret_sha256: await sha256Hex(secret),
    label: input.label,
    mode: input.mode,
    created_at: now,
    revoked_at: null,
    scopes: storedScopes(grants.scopes),
    allowed_domains: domains === null ? null : JSON.stringify(domains),
    daily_limit: grants.dailyLimit,
    expires_at: grants.expiresAt,
    grant_id: null,
    site_id: null,
  };
  await db
    .prepare(
      `INSERT INTO tokens (id, tenant_id, project_id, secret_sha256, label, mode, created_at,
         scopes, allowed_domains, daily_limit, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id,
      row.tenant_id,
      row.project_id,
      row.secret_sha256,
      row.label,
      row.mode,
      now,
      row.scopes,
      row.allowed_domains,
      row.daily_limit,
      row.expires_at,
    )
    .run();
  return { token: `c7s.${id}.${secret}`, row };
}

export function bearerFrom(header: string | undefined | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

/**
 * Resolves an Authorization header to its token's principal, or throws a 401. It reads the token
 * row on every request: D1 answers from the primary, so a revocation committed before the request
 * is always seen. Revoked and expired are told apart only after the secret matched.
 */
export async function authenticate(
  db: D1Database,
  header: string | undefined,
  now: number,
): Promise<Principal> {
  const unauthorized = new ApiError(401, "unauthorized", "Missing or invalid token");
  const parts = bearerFrom(header)?.split(".");
  if (parts?.length !== 3 || parts[0] !== "c7s") throw unauthorized;
  const [, tokenId, secret] = parts as [string, string, string];
  if (!/^tok_[0-9a-z]{26}$/.test(tokenId) || secret.length < 32) throw unauthorized;
  const row = await db.prepare("SELECT * FROM tokens WHERE id = ?").bind(tokenId).first<TokenRow>();
  // Hash even when the token is unknown, so both paths take similar time.
  const digest = await sha256Hex(secret);
  if (!row || !(await secretsEqual(digest, row.secret_sha256))) throw unauthorized;
  if (row.revoked_at !== null) throw new ApiError(401, "token_revoked", "This token was revoked");
  if (row.expires_at !== null && row.expires_at <= now) {
    throw new ApiError(401, "token_expired", "This token has expired");
  }
  const domains = parseDomains(row.allowed_domains);
  return {
    tokenId: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    mode: row.mode,
    scopes: parseScopes(row.scopes),
    allowedDomains: domains === null ? null : new Set(domains),
  };
}

/** True when the token may send from or read mail of this domain. */
export function domainPermitted(principal: Principal, domain: string): boolean {
  return principal.allowedDomains === null || principal.allowedDomains.has(domain);
}

export type TokenState = "active" | "revoked" | "expired";

export function tokenState(row: TokenRow, now: number): TokenState {
  if (row.revoked_at !== null) return "revoked";
  if (row.expires_at !== null && row.expires_at <= now) return "expired";
  return "active";
}

/** The operator's view of a token. The secret and its digest never leave the database. */
export function tokenView(row: TokenRow, now: number, usedLast24h?: number) {
  return {
    id: row.id,
    project_id: row.project_id,
    label: row.label,
    mode: row.mode,
    state: tokenState(row, now),
    scopes: [...parseScopes(row.scopes)],
    allowed_domains: parseDomains(row.allowed_domains),
    daily_limit: row.daily_limit,
    expires_at: iso(row.expires_at),
    created_at: iso(row.created_at),
    revoked_at: iso(row.revoked_at),
    grant_id: row.grant_id ?? null,
    site_id: row.site_id ?? null,
    ...(usedLast24h === undefined ? {} : { used_last_24h: usedLast24h }),
  };
}
