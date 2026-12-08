/** Private control plane. No sending credentials, public routes, or message bodies. */
import { Cli } from "../cli/context.ts";
import { ApiError } from "../core/errors.ts";
import type { Env } from "../env.ts";
import { app } from "../http/app.ts";

export interface ProvisionerEnv extends Env {
  PROVISIONING_MODE?: string;
  DNS_SECRET_KEY?: string;
  DNS_SECRET_KEY_PREVIOUS?: string;
}
export interface ProvisionerDeps {
  fetch: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}
export const liveDeps: ProvisionerDeps = {
  fetch: (input, init) => fetch(input, init),
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export function requireProvisioning(env: ProvisionerEnv) {
  if (env.PROVISIONING_MODE !== "ses" || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) {
    throw new ApiError(503, "provisioner_not_configured", "Live provisioning is not configured");
  }
}

/** Global lease serializes remote management writes. Renew before each request. */
export async function withLease<T>(
  env: ProvisionerEnv,
  deps: ProvisionerDeps,
  work: (renew: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const owner = crypto.randomUUID();
  const now = deps.now();
  const acquired = await env.DB.prepare(
    "UPDATE provisioning_lock SET owner = ?, lease_until = ? WHERE id = 1 AND lease_until <= ?",
  )
    .bind(owner, now + 600_000, now)
    .run();
  if (!acquired.meta.changes)
    throw new ApiError(503, "provisioner_busy", "Another provisioning step is running");
  const renew = async () => {
    const at = deps.now();
    const result = await env.DB.prepare(
      "UPDATE provisioning_lock SET lease_until = ? WHERE id = 1 AND owner = ? AND lease_until > ?",
    )
      .bind(at + 600_000, owner, at)
      .run();
    if (!result.meta.changes)
      throw new ApiError(409, "provisioning_lease_lost", "The management lease expired");
  };
  try {
    return await work(renew);
  } finally {
    await env.DB.prepare(
      "UPDATE provisioning_lock SET owner = NULL, lease_until = 0 WHERE id = 1 AND owner = ?",
    )
      .bind(owner)
      .run();
  }
}

/** Reuses CLI ownership checks through the local admin router; nothing traverses the public URL. */
export function managementCli(
  env: ProvisionerEnv,
  ctx: Parameters<typeof app.fetch>[2],
  deps: ProvisionerDeps,
  renew: () => Promise<void>,
  dnsToken?: string,
) {
  const adminToken = crypto.randomUUID();
  return new Cli(
    {
      env: {
        AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID,
        AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY,
        AWS_REGION: env.AWS_REGION,
        SES_CONFIGURATION_SET: env.SES_CONFIGURATION_SET,
        CORE7SEND_URL: "https://management.internal",
        CORE7SEND_ADMIN_TOKEN: adminToken,
        CLOUDFLARE_API_TOKEN: dnsToken,
      },
      fetch: async (input, init) => {
        await renew();
        const request = new Request(input, init);
        if (new URL(request.url).hostname === "management.internal") {
          return app.fetch(
            request,
            {
              ...env,
              DELIVERY_MODE: "capture",
              ADMIN_TOKEN: adminToken,
              AWS_ACCESS_KEY_ID: "",
              AWS_SECRET_ACCESS_KEY: "",
              ACCESS_TEAM_DOMAIN: "",
              ACCESS_AUD: "",
              ACCESS_ALLOWED: "",
            },
            ctx,
          );
        }
        return deps.fetch(request);
      },
      now: deps.now,
      sleep: deps.sleep,
      out: () => {},
      readFile: async () => {
        throw new Error("File access is unavailable");
      },
      writeNewFile: async () => {
        throw new Error("File access is unavailable");
      },
    },
    false,
  );
}
