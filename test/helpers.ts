import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { createProject, createTenant, updateProject } from "../src/core/admin.ts";
import { registerDomain } from "../src/core/domains.ts";
import type { BindingRow, MessageRow, TokenMode } from "../src/core/rows.ts";
import { type BindingInput, bindTenant, WORKER_CREDENTIAL_REF } from "../src/core/tenants.ts";
import { authenticate, issueToken, type Principal, type TokenGrants } from "../src/core/tokens.ts";
import type { PreparedMessage, Transport, TransportOutcome } from "../src/core/transport.ts";
import type { Env } from "../src/env.ts";
import worker from "../src/worker.ts";

let counter = 0;

export interface Seeded {
  tenantId: string;
  projectId: string;
  domain: string;
  token: string;
  principal: Principal;
  /** The plaintext signing secret, when the project was given a webhook. */
  webhookSecret: string | null;
}

/** A fresh tenant, project, verified domain, and token. Names are unique per call. */
export async function seed(
  options: {
    verified?: boolean;
    mode?: TokenMode;
    dailyLimit?: number;
    webhookUrl?: string;
    grants?: Partial<TokenGrants>;
  } = {},
): Promise<Seeded> {
  const now = Date.now();
  counter++;
  const tenant = await createTenant(env.DB, `Tenant ${counter}`, now);
  const project = await createProject(
    env.DB,
    { tenantId: tenant.id, name: `Site ${counter}`, dailyLimit: options.dailyLimit ?? 1000 },
    now,
  );
  const domain = `site${counter}-${crypto.randomUUID().slice(0, 8)}.example`;
  await registerDomain(
    env.DB,
    { projectId: project.id, name: domain, mailFromDomain: `bounce.${domain}` },
    now,
  );
  if (options.verified ?? true) {
    await env.DB.prepare("UPDATE domains SET status = 'verified' WHERE name = ?")
      .bind(domain)
      .run();
  }
  let webhookSecret: string | null = null;
  if (options.webhookUrl) {
    const updated = await updateProject(
      env.DB,
      project.id,
      { webhookUrl: options.webhookUrl },
      now,
      webhookKeys,
    );
    webhookSecret = updated.webhook_secret;
  }
  const issued = await issueToken(
    env.DB,
    {
      projectId: project.id,
      label: "test",
      mode: options.mode ?? "live",
      ...(options.grants ? { grants: options.grants } : {}),
    },
    now,
  );
  return {
    tenantId: tenant.id,
    projectId: project.id,
    domain,
    token: issued.token,
    principal: await authenticate(env.DB, `Bearer ${issued.token}`, now),
    webhookSecret,
  };
}

export const webhookKeys = { current: env.WEBHOOK_SECRET_KEY };

export function sendBody(domain: string, overrides: Record<string, unknown> = {}) {
  return {
    from: `Site <hello@${domain}>`,
    to: "Visitor@Example.org",
    subject: "Hello",
    text: "Hello there",
    html: "<p>Hello there</p>",
    ...overrides,
  };
}

export function getMessage(id: string): Promise<MessageRow | null> {
  return env.DB.prepare("SELECT * FROM messages WHERE id = ?").bind(id).first<MessageRow>();
}

/** A transport that returns scripted outcomes and records what it was asked to send. */
export function fakeTransport(...outcomes: TransportOutcome[]): Transport & {
  sent: PreparedMessage[];
} {
  const sent: PreparedMessage[] = [];
  return {
    name: "fake",
    sent,
    async send(message) {
      sent.push(message);
      const next = outcomes.shift();
      if (!next) throw new Error("fake transport has no scripted outcome");
      return next;
    },
  };
}

export function sesEvent(
  eventType: string,
  options: {
    messageId: string;
    providerMessageId?: string;
    to?: string;
    id?: string;
    account?: string;
    extra?: Record<string, unknown>;
    tags?: Record<string, string[]>;
  },
) {
  return {
    version: "0",
    id: options.id ?? crypto.randomUUID(),
    "detail-type": `Email ${eventType}`,
    source: "aws.ses",
    account: options.account ?? "123456789012",
    time: new Date().toISOString(),
    region: "us-east-1",
    resources: [],
    detail: {
      eventType,
      mail: {
        timestamp: new Date().toISOString(),
        messageId: options.providerMessageId ?? "ses-provider-id-1",
        destination: [options.to ?? "visitor@example.org"],
        tags: {
          "ses:configuration-set": ["core7send"],
          c7s_msg: [options.messageId],
          ...options.tags,
        },
      },
      ...options.extra,
    },
  };
}

export const CONNECTION = { accountId: "123456789012", region: "us-east-1" };

/** Binds a tenant to a synthetic SES tenant in the test account, as `c7send tenant create` does. */
export function bindInput(tenantId: string, overrides: Partial<BindingInput> = {}): BindingInput {
  const sesTenantId = crypto.randomUUID().replace(/-/g, "").slice(0, 20);
  return {
    awsAccountId: CONNECTION.accountId,
    region: CONNECTION.region,
    credentialRef: WORKER_CREDENTIAL_REF,
    sesTenantName: tenantId,
    sesTenantId,
    sesTenantArn: `arn:aws:ses:us-east-1:123456789012:tenant/${tenantId}/${sesTenantId}`,
    configurationSet: "core7send",
    reputationPolicy: "none",
    policyNext: "standard",
    policyNextAt: Date.now() + 7 * 24 * 3_600_000,
    suppressionScope: "ACCOUNT",
    sesStatus: "ENABLED",
    ownership: "managed",
    ...overrides,
  };
}

/**
 * Binds a tenant and associates its registered domains with the new SES tenant, as `c7send tenant
 * create` followed by `c7send domain add` does. Use bindTenant directly for a binding whose
 * domains are not associated.
 */
export async function bind(
  tenantId: string,
  overrides: Partial<BindingInput> = {},
): Promise<BindingRow> {
  const now = Date.now();
  const binding = await bindTenant(
    env.DB,
    CONNECTION,
    tenantId,
    bindInput(tenantId, overrides),
    now,
  );
  await env.DB.prepare(
    "UPDATE domains SET association_binding_id = ?, associated_at = ? WHERE tenant_id = ?",
  )
    .bind(binding.id, now, tenantId)
    .run();
  return binding;
}

/** Calls the Worker in-process. `admin` sends the test ADMIN_TOKEN; `env` overrides bindings. */
export async function call(
  path: string,
  init: RequestInit & { token?: string; admin?: boolean; env?: Partial<Env> } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  if (init.admin) headers.set("authorization", "Bearer test-admin-token");
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://core7send.test${path}`, { ...init, headers }),
    { ...env, ...init.env },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

export async function json<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

/** A tenant status event in the shape the SES tenants guide documents. */
export function tenantStatusEvent(
  binding: { ses_tenant_arn: string },
  status: "ENABLED" | "DISABLED" | "REINSTATED",
  options: { at?: number; origin?: string; account?: string; id?: string } = {},
) {
  const at = new Date(options.at ?? Date.now());
  return {
    version: "0",
    id: options.id ?? crypto.randomUUID(),
    "detail-type": status === "DISABLED" ? "Sending Status Disabled" : "Sending Status Enabled",
    source: "aws.ses",
    account: options.account ?? "123456789012",
    time: at.toISOString().replace(/\.\d{3}Z$/, "Z"),
    region: "us-east-1",
    resources: [binding.ses_tenant_arn],
    detail: {
      version: "1.0.0",
      data: {
        origin: options.origin ?? "AWS_MANAGED",
        record: {
          status,
          cause: status === "DISABLED" ? "Reputation finding" : "Status manually updated.",
          lastUpdatedTimestamp: [
            at.getUTCFullYear(),
            at.getUTCMonth() + 1,
            at.getUTCDate(),
            at.getUTCHours(),
            at.getUTCMinutes(),
            at.getUTCSeconds(),
            at.getUTCMilliseconds() * 1_000_000,
          ],
        },
      },
    },
  };
}

/** A reputation finding event in the shape the SES tenants guide documents. */
export function findingEvent(
  binding: { ses_tenant_arn: string },
  open: boolean,
  options: { impact?: string; type?: string; id?: string } = {},
) {
  return {
    version: "0",
    id: options.id ?? crypto.randomUUID(),
    "detail-type": open
      ? "Advisor Recommendation Status Open"
      : "Advisor Recommendation Status Resolved",
    source: "aws.ses",
    account: "123456789012",
    time: new Date().toISOString(),
    region: "us-east-1",
    resources: [binding.ses_tenant_arn],
    detail: {
      version: "1.0.0",
      data: "The bounce rate exceeded 15.0% based on a representative volume of 197 emails.",
      metadata: { impact: options.impact ?? "HIGH", type: options.type ?? "BOUNCE" },
    },
  };
}
