/**
 * The server's configuration, from its environment only. The token is a credential: it comes from
 * CORE7SEND_TOKEN or from the file CORE7SEND_TOKEN_FILE names, never from a tool argument, and it
 * is never printed.
 */
export interface Config {
  url: string;
  token: string;
  timeoutMs: number;
  /** Things worth telling the operator on stderr, without the token. */
  warnings: string[];
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export interface ConfigSources {
  env: Record<string, string | undefined>;
  readFile: (path: string) => string;
  /** The file's permission bits, to warn when others can read the token. */
  fileMode?: (path: string) => number | undefined;
}

const DEFAULT_TIMEOUT_MS = 10_000;

export function readConfig({ env, readFile, fileMode }: ConfigSources): Config {
  const url = env.CORE7SEND_URL?.trim();
  if (!url) throw new ConfigError("CORE7SEND_URL is not set: the core7send Worker's URL");
  const inline = env.CORE7SEND_TOKEN?.trim();
  const file = env.CORE7SEND_TOKEN_FILE?.trim();
  if (inline && file) {
    throw new ConfigError("Set CORE7SEND_TOKEN or CORE7SEND_TOKEN_FILE, not both");
  }
  const warnings: string[] = [];
  let token = inline;
  if (file) {
    try {
      token = readFile(file).trim();
    } catch {
      throw new ConfigError("CORE7SEND_TOKEN_FILE can't be read");
    }
    const mode = fileMode?.(file);
    if (mode !== undefined && (mode & 0o077) !== 0) {
      warnings.push("CORE7SEND_TOKEN_FILE is readable by other users; chmod 600 it");
    }
  }
  if (!token) {
    throw new ConfigError("Set CORE7SEND_TOKEN, or CORE7SEND_TOKEN_FILE to a file holding it");
  }
  const timeout = env.CORE7SEND_TIMEOUT_MS;
  const timeoutMs = timeout === undefined || timeout === "" ? DEFAULT_TIMEOUT_MS : Number(timeout);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 60_000) {
    throw new ConfigError("CORE7SEND_TIMEOUT_MS is milliseconds from 1000 to 60000");
  }
  return { url, token, timeoutMs, warnings };
}
