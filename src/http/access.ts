/**
 * Cloudflare Access for /admin. Access sits in front of the Worker and forwards each request it
 * lets through with a signed JWT in `Cf-Access-Jwt-Assertion`. The Worker checks that JWT itself,
 * as Cloudflare advises, so a route that bypasses Access (another hostname, workers.dev) is still
 * closed: RS256 signature against the team's published keys, issuer, audience, expiry, and an
 * explicit allowlist of operators or service tokens. The admin token is still required as well.
 *
 * https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
 */
import type { Env } from "../env.ts";

export interface AccessConfig {
  teamDomain: string;
  audience: string;
  /** Lowercased emails, or service token client ids (the JWT's common_name). */
  allowed: string[];
}

export class AccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccessError";
  }
}

/**
 * Null when Access is off, which takes all three settings empty. An error string when only some
 * are set, so /admin is refused rather than left on the admin token alone by a partial setup.
 */
export function accessConfigFor(env: Env): AccessConfig | null | string {
  const team = env.ACCESS_TEAM_DOMAIN?.trim();
  const audience = env.ACCESS_AUD?.trim();
  const allowed = (env.ACCESS_ALLOWED ?? "")
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  if (!team && !audience && allowed.length === 0) return null;
  if (!team || !audience || allowed.length === 0) {
    return "set all three of ACCESS_TEAM_DOMAIN, ACCESS_AUD and ACCESS_ALLOWED, or none";
  }
  return {
    teamDomain: team.replace(/^https:\/\//, "").replace(/\/+$/, ""),
    audience,
    allowed,
  };
}

interface CachedKeys {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
}

const cache = new Map<string, CachedKeys>();
const KEYS_TTL_MS = 10 * 60_000;
const REFETCH_FLOOR_MS = 30_000;

/** For tests. */
export function clearAccessKeyCache(): void {
  cache.clear();
}

async function teamKeys(
  teamDomain: string,
  fetchImpl: typeof fetch,
  now: number,
  force: boolean,
): Promise<Map<string, CryptoKey>> {
  const cached = cache.get(teamDomain);
  if (cached && now - cached.fetchedAt < (force ? REFETCH_FLOOR_MS : KEYS_TTL_MS)) {
    return cached.keys;
  }
  const response = await fetchImpl(`https://${teamDomain}/cdn-cgi/access/certs`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new AccessError(`Access keys unavailable (HTTP ${response.status})`);
  const body = (await response.json()) as { keys?: Array<JsonWebKey & { kid?: string }> };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys ?? []) {
    if (!jwk.kid || jwk.kty !== "RSA" || !jwk.n || !jwk.e) continue;
    keys.set(
      jwk.kid,
      await crypto.subtle.importKey(
        "jwk",
        { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      ),
    );
  }
  cache.set(teamDomain, { keys, fetchedAt: now });
  return keys;
}

/** Decodes one base64url part of a token. A part that isn't base64url is a malformed token. */
function decodePart(part: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(part)) throw new AccessError("Malformed Access token");
  const padded = part.replace(/-/g, "+").replace(/_/g, "/");
  let binary: string;
  try {
    binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  } catch {
    throw new AccessError("Malformed Access token");
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function decodeJson(part: string): Record<string, unknown> {
  try {
    return JSON.parse(new TextDecoder().decode(decodePart(part))) as Record<string, unknown>;
  } catch {
    throw new AccessError("Malformed Access token");
  }
}

const LEEWAY_S = 60;

/** Verifies an Access JWT and returns who it is for. Throws AccessError otherwise. */
export async function verifyAccessJwt(
  token: string,
  config: AccessConfig,
  options: { fetch: typeof fetch; now: number },
): Promise<{ identity: string }> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new AccessError("Malformed Access token");
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = decodeJson(headerPart);
  if (header.alg !== "RS256" || typeof header.kid !== "string") {
    throw new AccessError("Unexpected Access token algorithm");
  }
  let keys = await teamKeys(config.teamDomain, options.fetch, options.now, false);
  if (!keys.has(header.kid))
    keys = await teamKeys(config.teamDomain, options.fetch, options.now, true);
  const key = keys.get(header.kid);
  if (!key) throw new AccessError("Unknown Access signing key");
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    decodePart(signaturePart),
    new TextEncoder().encode(`${headerPart}.${payloadPart}`),
  );
  if (!valid) throw new AccessError("Bad Access token signature");

  const claims = decodeJson(payloadPart);
  const nowS = Math.floor(options.now / 1000);
  if (claims.iss !== `https://${config.teamDomain}`) throw new AccessError("Wrong Access issuer");
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(config.audience)) throw new AccessError("Wrong Access audience");
  if (typeof claims.exp !== "number" || claims.exp + LEEWAY_S < nowS) {
    throw new AccessError("Expired Access token");
  }
  if (typeof claims.nbf === "number" && claims.nbf - LEEWAY_S > nowS) {
    throw new AccessError("Access token not yet valid");
  }
  const identity =
    typeof claims.email === "string" && claims.email
      ? claims.email.toLowerCase()
      : typeof claims.common_name === "string"
        ? claims.common_name.toLowerCase()
        : "";
  if (!identity || !config.allowed.includes(identity)) {
    throw new AccessError("Not an allowed operator");
  }
  return { identity };
}
