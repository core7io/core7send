/**
 * Secrets at rest. A stored secret is sealed with AES-256-GCM under a key held as a Worker
 * secret, never in D1, so a copy of the database (a backup, a Time Travel restore, an export)
 * doesn't carry usable webhook signing secrets.
 *
 * Sealed form: `c7s1.<key id>.<iv>.<ciphertext>`, base64url. The key id is the first 8 hex
 * characters of the key's SHA-256, so a rotated-out key can still open what it sealed. The
 * associated data binds a sealed value to its row, so it can't be moved to another project.
 */
import { base64Decode, base64UrlEncode, sha256Hex, toHex } from "./crypto.ts";

export interface SecretKeys {
  /** Base64 of 32 random bytes: `openssl rand -base64 32`. */
  current?: string | undefined;
  /** The key before the last rotation, kept until everything is resealed. */
  previous?: string | undefined;
}

export class SecretKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretKeyError";
  }
}

const PREFIX = "c7s1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface LoadedKey {
  id: string;
  key: CryptoKey;
}

async function load(material: string): Promise<LoadedKey> {
  let raw: Uint8Array;
  try {
    raw = base64Decode(material.trim());
  } catch {
    throw new SecretKeyError("The secret key is not base64");
  }
  if (raw.length !== 32) throw new SecretKeyError("The secret key must be 32 bytes");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
  const key = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  return { id: toHex(digest).slice(0, 8), key };
}

function fromBase64Url(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  return base64Decode(padded + "=".repeat((4 - (padded.length % 4)) % 4));
}

export async function keyId(material: string): Promise<string> {
  return (await load(material)).id;
}

export async function sealSecret(plaintext: string, keys: SecretKeys, context: string) {
  if (!keys.current) throw new SecretKeyError("No secret key is configured");
  const { id, key } = await load(keys.current);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
      key,
      encoder.encode(plaintext),
    ),
  );
  return `${PREFIX}.${id}.${base64UrlEncode(iv)}.${base64UrlEncode(sealed)}`;
}

export function isSealed(value: string): boolean {
  return value.startsWith(`${PREFIX}.`);
}

/** Opens a sealed secret with whichever configured key sealed it. */
export async function openSecret(sealed: string, keys: SecretKeys, context: string) {
  const parts = sealed.split(".");
  if (parts.length !== 4 || parts[0] !== PREFIX) throw new SecretKeyError("Not a sealed secret");
  const [, id, iv, data] = parts as [string, string, string, string];
  for (const material of [keys.current, keys.previous]) {
    if (!material) continue;
    const loaded = await load(material);
    if (loaded.id !== id) continue;
    try {
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromBase64Url(iv), additionalData: encoder.encode(context) },
        loaded.key,
        fromBase64Url(data),
      );
      return decoder.decode(plain);
    } catch {
      throw new SecretKeyError("The sealed secret does not open with its key and context");
    }
  }
  throw new SecretKeyError(`No configured key has id ${id}`);
}

/** A short fingerprint of a secret for logs and audit, never the secret itself. */
export async function fingerprint(secret: string): Promise<string> {
  return (await sha256Hex(secret)).slice(0, 12);
}
