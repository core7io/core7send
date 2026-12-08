/**
 * core7send email provider for EmDash.
 *
 * Delivers EmDash email (magic links, invites, recovery, notifications) through core7send
 * by registering the exclusive `email:deliver` hook. core7send accepts durably and sends
 * in the background, so the hook returns well inside EmDash's 5-second hook timeout.
 *
 * @example
 * ```js
 * // astro.config.mjs
 * import { core7sendEmail } from "@core7send/client/emdash";
 *
 * emdash({
 *   plugins: [
 *     core7sendEmail({
 *       url: "https://core7send.example.workers.dev",
 *       from: { email: "hello@example.com", name: "Example" },
 *     }),
 *   ],
 * });
 * ```
 *
 * Then activate the plugin, paste the site's core7send token into its settings (stored
 * encrypted by EmDash), and select it under Settings > Email. A `CORE7SEND_TOKEN` Worker
 * secret works too, when the site's deployment allows one.
 */
import type { PluginContext, PluginDescriptor, ResolvedPlugin } from "emdash";
import { definePlugin } from "emdash";
import type { EmailDeliverEvent } from "emdash/plugin";
import { Core7SendClient, type FetchLike, retryOutcome, type SendMessage } from "./index.js";

export interface Core7SendEmailConfig {
  /** The core7send base URL. */
  url: string;
  /** Sender on one of the project's verified domains. */
  from: string | { email: string; name?: string };
  /** Default Reply-To. A message's own replyTo wins. */
  replyTo?: string;
  /** Environment variable consulted when the token setting is empty. */
  tokenEnv?: string;
}

const PLUGIN_ID = "core7send-email";
const PLUGIN_VERSION = "0.1.0";
const CAPABILITIES = ["hooks.email-transport:register", "network:request"];

export interface DeliverDeps {
  fetch?: FetchLike;
  readEnv?: (name: string) => string | undefined;
  newKey?: () => string;
}

function formatFrom(from: Core7SendEmailConfig["from"]): string {
  if (typeof from === "string") return from;
  if (!from.name) return from.email;
  return `"${from.name.replace(/(["\\])/g, "\\$1")}" <${from.email}>`;
}

function processEnv(name: string): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  return env?.[name];
}

function sourceTag(source: string): string {
  return source.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "unknown";
}

/**
 * Builds the `email:deliver` handler. Exported for tests; sites use {@link core7sendEmail}.
 * @internal
 */
export function createCore7SendDeliver(
  config: Core7SendEmailConfig,
  deps: DeliverDeps = {},
): (event: EmailDeliverEvent, ctx: PluginContext) => Promise<void> {
  const readEnv = deps.readEnv ?? processEnv;
  const newKey = deps.newKey ?? (() => `emdash-${crypto.randomUUID()}`);
  const from = formatFrom(config.from);

  return async (event, ctx) => {
    const { message } = event;
    const token =
      (await ctx.settings.get<string>("token")) || readEnv(config.tokenEnv ?? "CORE7SEND_TOKEN");
    if (!token) {
      throw new Error(
        `[${PLUGIN_ID}] no core7send token: set it in the plugin's settings or as ${config.tokenEnv ?? "CORE7SEND_TOKEN"}`,
      );
    }
    if (message.cc && message.cc.length > 0) {
      throw new Error(`[${PLUGIN_ID}] core7send sends to one recipient; cc is not supported`);
    }
    const http = ctx.http;
    const fetchImpl: FetchLike | undefined =
      deps.fetch ?? (http ? (url, init) => http.fetch(url, init) : undefined);
    const client = new Core7SendClient({
      url: config.url,
      token,
      timeoutMs: 2_000,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });

    const replyTo = message.replyTo ?? config.replyTo;
    const request: SendMessage = {
      from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      // Auth mail carries sign-in and reset links: never keep it after sending.
      sensitive: event.source === "system",
      tags: { emdash_source: sourceTag(event.source) },
    };
    if (message.html) request.html = message.html;
    if (replyTo) request.replyTo = replyTo;

    // One retry, with the same key, if core7send's answer was unknown. A refusal of the retry
    // leaves it unknown: the first request may have been accepted.
    const idempotencyKey = newKey();
    let result = await client.send(request, { idempotencyKey });
    if (!result.ok && result.kind === "unknown") {
      result = retryOutcome(result, await client.send(request, { idempotencyKey }));
    }

    if (!result.ok && result.kind === "rejected") {
      throw new Error(
        `[${PLUGIN_ID}] core7send did not accept the email (${result.code}: ${result.message})`,
      );
    }
    if (!result.ok) {
      const refused = result.retryRefused;
      throw new Error(
        `[${PLUGIN_ID}] could not confirm core7send accepted the email (${result.reason}); it may still be sent` +
          (refused ? `. core7send refused the retry (${refused.code}: ${refused.message})` : ""),
      );
    }
    if (result.message.status === "suppressed") {
      throw new Error(`[${PLUGIN_ID}] the recipient is suppressed after a bounce or complaint`);
    }
    ctx.log.info("email accepted by core7send", {
      id: result.message.id,
      status: result.message.status,
      test: result.message.test,
    });
  };
}

function assertConfig(config: Core7SendEmailConfig): void {
  let url: URL;
  try {
    url = new URL(config.url);
  } catch {
    throw new Error(`[${PLUGIN_ID}] config.url must be the core7send URL`);
  }
  if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
    throw new Error(`[${PLUGIN_ID}] config.url must use https`);
  }
  const email = typeof config.from === "string" ? config.from : config.from?.email;
  if (!email?.includes("@")) {
    throw new Error(`[${PLUGIN_ID}] config.from must be an address on a verified core7send domain`);
  }
}

const SETTINGS = {
  token: {
    type: "secret",
    label: "core7send token",
    description: "The site's application token from `c7send token create`. Stored encrypted.",
  },
} as const;

/** Called by EmDash with the descriptor's options. Sites use {@link core7sendEmail}. */
export function createPlugin(config: Core7SendEmailConfig): ResolvedPlugin {
  assertConfig(config);
  return definePlugin({
    id: PLUGIN_ID,
    version: PLUGIN_VERSION,
    capabilities: CAPABILITIES as ["hooks.email-transport:register", "network:request"],
    allowedHosts: [new URL(config.url).host],
    admin: { settingsSchema: SETTINGS },
    hooks: {
      "email:deliver": { exclusive: true, handler: createCore7SendDeliver(config) },
    },
  });
}

/** The descriptor to list in `emdash({ plugins: [...] })`. */
export function core7sendEmail(
  config: Core7SendEmailConfig,
): PluginDescriptor<Core7SendEmailConfig> {
  assertConfig(config);
  return {
    id: PLUGIN_ID,
    version: PLUGIN_VERSION,
    entrypoint: "@core7send/client/emdash",
    format: "native",
    options: config,
    capabilities: CAPABILITIES,
    allowedHosts: [new URL(config.url).host],
    settingsSchema: SETTINGS,
  };
}

export default core7sendEmail;
