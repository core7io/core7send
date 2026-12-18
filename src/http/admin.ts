/**
 * The operator API behind the c7send CLI. It takes the ADMIN_TOKEN, and with Cloudflare Access
 * configured, a valid Access JWT for an allowed operator as well.
 */
import { SCOPES } from "@core7send/contracts";
import { Hono } from "hono";
import { z } from "zod";
import {
  addSuppression,
  adminMessageView,
  audit,
  capturedView,
  createProject,
  createTenant,
  getProject,
  importSuppressions,
  projectView,
  releaseMessage,
  removeSuppression,
  requeueMessage,
  revokeToken,
  suppressionPage,
  updateProject,
} from "../core/admin.ts";
import {
  approveDomains,
  createGrant,
  type GrantRow,
  getGrant,
  grantView,
  removeDomains,
  revokeGrant,
} from "../core/connections.ts";
import {
  checkDomain,
  type DomainRemoval,
  domainRemoval,
  domainView,
  registerDomain,
  removeDomain,
} from "../core/domains.ts";
import { ApiError } from "../core/errors.ts";
import { queryLogs } from "../core/logs.ts";
import { runScheduled } from "../core/maintenance.ts";
import type {
  BindingRow,
  DomainRow,
  MessageRow,
  ProjectRow,
  TenantRow,
  TokenRow,
} from "../core/rows.ts";
import {
  activeBinding,
  allBindings,
  type BindingInput,
  bindingView,
  bindTenant,
  type Connection,
  checkBinding,
  getBinding,
  getTenant,
  REPUTATION_POLICIES,
  recordSesStatus,
  retireBinding,
  setTenantPaused,
  tenantView,
  updateBinding,
} from "../core/tenants.ts";
import { bearerFrom, issueToken, tokenView } from "../core/tokens.ts";
import { resumeScreenedMail } from "../core/volume.ts";
import {
  alertMailFor,
  classifierFor,
  scheduledDepsFor,
  sesClientFor,
  webhookKeysFor,
  webhookPortsFor,
} from "../runtime.ts";
import { secretsEqual } from "../shared/crypto.ts";
import { AccessError, accessConfigFor, verifyAccessJwt } from "./access.ts";
import { KIB, parseBody, readJson } from "./body.ts";
import type { AppEnv } from "./context.ts";
import { control } from "./control.ts";

const MAX_ADMIN_BODY = 16 * KIB;
const MAX_IMPORT_BODY = 256 * KIB;

function limitParam(value: string | undefined, fallback = 50): number {
  const n = Number(value ?? fallback);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 200) : fallback;
}

export const admin = new Hono<AppEnv>();

admin.use("*", async (c, next) => {
  // With Cloudflare Access configured, the request must also carry a valid Access JWT for an
  // allowed operator. Checked first, so the admin token is never tried without it.
  const access = accessConfigFor(c.env);
  if (typeof access === "string") {
    throw new ApiError(503, "admin_access_misconfigured", `Cloudflare Access: ${access}`);
  }
  if (access) {
    const jwt = c.req.header("cf-access-jwt-assertion");
    if (!jwt) throw new ApiError(403, "access_denied", "Cloudflare Access is required");
    try {
      await verifyAccessJwt(jwt, access, {
        fetch: (input, init) => fetch(input, init),
        now: Date.now(),
      });
    } catch (error) {
      if (error instanceof AccessError) throw new ApiError(403, "access_denied", error.message);
      throw error;
    }
  }
  const expected = c.env.ADMIN_TOKEN;
  if (!expected) throw new ApiError(503, "admin_disabled", "ADMIN_TOKEN is not configured");
  const bearer = bearerFrom(c.req.header("authorization"));
  if (!bearer || !(await secretsEqual(bearer, expected))) {
    throw new ApiError(401, "unauthorized", "Invalid admin token");
  }
  await next();
});

/** Seconds since `at`, or null when there is no such message. */
function ageSeconds(at: number | null, now: number): number | null {
  return at === null ? null : Math.max(0, Math.round((now - at) / 1000));
}

admin.get("/overview", async (c) => {
  const db = c.env.DB;
  const now = Date.now();
  const since = now - 24 * 3_600_000;
  const [states, domains, webhooks] = await Promise.all([
    db
      .prepare("SELECT state, COUNT(*) AS n FROM messages WHERE created_at > ? GROUP BY state")
      .bind(since)
      .all<{ state: string; n: number }>(),
    db
      .prepare("SELECT status, COUNT(*) AS n FROM domains GROUP BY status")
      .all<{ status: string; n: number }>(),
    db
      .prepare("SELECT state, COUNT(*) AS n FROM webhook_deliveries GROUP BY state")
      .all<{ state: string; n: number }>(),
  ]);
  const [queue, tenants, alerts, screen] = await Promise.all([
    // The outbox's health: work due now (held mail included), attempts in flight, and uncertain
    // attempts waiting for evidence or an operator.
    db
      .prepare(
        `SELECT
           SUM(CASE WHEN state = 'queued' THEN 1 ELSE 0 END) AS queued,
           SUM(CASE WHEN state = 'queued' AND next_attempt_at <= ?1 THEN 1 ELSE 0 END) AS due,
           MIN(CASE WHEN state = 'queued' AND next_attempt_at <= ?1 THEN next_attempt_at END)
             AS oldest_due_at,
           SUM(CASE WHEN state = 'dispatching' THEN 1 ELSE 0 END) AS dispatching,
           SUM(CASE WHEN state = 'uncertain' THEN 1 ELSE 0 END) AS uncertain,
           MIN(CASE WHEN state = 'uncertain' THEN updated_at END) AS oldest_uncertain_at
         FROM messages WHERE state IN ('queued', 'dispatching', 'uncertain')`,
      )
      .bind(now)
      .first<{
        queued: number | null;
        due: number | null;
        oldest_due_at: number | null;
        dispatching: number | null;
        uncertain: number | null;
        oldest_uncertain_at: number | null;
      }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS total,
           SUM(CASE WHEN t.paused = 1 THEN 1 ELSE 0 END) AS paused,
           SUM(CASE WHEN b.id IS NULL THEN 1 ELSE 0 END) AS unbound,
           SUM(CASE WHEN b.hold_reason IS NOT NULL OR b.ses_status IN ('DISABLED', 'NOT_FOUND')
             THEN 1 ELSE 0 END) AS held
         FROM tenants t LEFT JOIN tenant_bindings b ON b.tenant_id = t.id AND b.retired_at IS NULL`,
      )
      .first<{
        total: number;
        paused: number | null;
        unbound: number | null;
        held: number | null;
      }>(),
    db
      .prepare("SELECT COUNT(*) AS n FROM operator_alerts WHERE resolved_at IS NULL")
      .first<{ n: number }>(),
    // The content screen: verdicts of marked mail accepted in 24 hours (pending: no verdict
    // yet), what is held now, and projects whose screened mail the breaker paused.
    db
      .prepare(
        `SELECT
           (SELECT json_group_object(v, n) FROM (
              SELECT COALESCE(screen_verdict, 'pending') AS v, COUNT(*) AS n FROM messages
              WHERE screen IS NOT NULL AND created_at > ?1 GROUP BY v)) AS verdicts,
           (SELECT COUNT(*) FROM messages WHERE state = 'held') AS held,
           (SELECT COUNT(*) FROM projects WHERE content_screen != 'off') AS screening_projects,
           (SELECT COUNT(*) FROM projects WHERE screen_paused_at IS NOT NULL) AS paused_projects`,
      )
      .bind(since)
      .first<{
        verdicts: string | null;
        held: number;
        screening_projects: number;
        paused_projects: number;
      }>(),
  ]);
  const classifier = classifierFor(c.env);
  return c.json({
    delivery_mode: c.env.DELIVERY_MODE === "ses" ? "ses" : "capture",
    ses_configured: sesClientFor(c.env) !== null,
    messages_last_24h: Object.fromEntries(states.results.map((r) => [r.state, r.n])),
    uncertain_total: queue?.uncertain ?? 0,
    queue: {
      queued: queue?.queued ?? 0,
      due_now: queue?.due ?? 0,
      oldest_due_seconds: ageSeconds(queue?.oldest_due_at ?? null, now),
      dispatching: queue?.dispatching ?? 0,
      uncertain: queue?.uncertain ?? 0,
      oldest_uncertain_seconds: ageSeconds(queue?.oldest_uncertain_at ?? null, now),
    },
    tenants: {
      total: tenants?.total ?? 0,
      paused: tenants?.paused ?? 0,
      unbound: tenants?.unbound ?? 0,
      held: tenants?.held ?? 0,
    },
    open_alerts: alerts?.n ?? 0,
    alert_mail: alertMailFor(c.env) !== null,
    screen: {
      model: classifier?.model ?? null,
      projects: screen?.screening_projects ?? 0,
      paused_projects: screen?.paused_projects ?? 0,
      held: screen?.held ?? 0,
      verdicts_last_24h: screen?.verdicts
        ? (JSON.parse(screen.verdicts) as Record<string, number>)
        : {},
    },
    domains: Object.fromEntries(domains.results.map((r) => [r.status, r.n])),
    webhooks: Object.fromEntries(webhooks.results.map((r) => [r.state, r.n])),
  });
});

admin.post("/tenants", async (c) => {
  const body = parseBody(
    z.object({ name: z.string().min(1).max(200) }),
    await readJson(c.req.raw, MAX_ADMIN_BODY),
  );
  return c.json(await createTenant(c.env.DB, body.name, Date.now()), 201);
});

admin.get("/tenants", async (c) => {
  const db = c.env.DB;
  const [tenants, bindings] = await Promise.all([
    db.prepare("SELECT * FROM tenants ORDER BY created_at").all<TenantRow>(),
    db.prepare("SELECT * FROM tenant_bindings WHERE retired_at IS NULL").all<BindingRow>(),
  ]);
  const byTenant = new Map(bindings.results.map((b) => [b.tenant_id, b]));
  return c.json({
    tenants: tenants.results.map((t) => tenantView(t, byTenant.get(t.id) ?? null)),
  });
});

admin.get("/tenants/:id", async (c) => {
  const db = c.env.DB;
  const tenant = await getTenant(db, c.req.param("id"));
  const binding = await activeBinding(db, tenant.id);
  const [alerts, events, held] = await Promise.all([
    db
      .prepare(
        `SELECT id, kind, detail_json, created_at FROM operator_alerts
         WHERE tenant_id = ? AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 50`,
      )
      .bind(tenant.id)
      .all(),
    binding
      ? db
          .prepare(
            `SELECT id, type, outcome, detail_json, occurred_at, received_at FROM provider_events
             WHERE binding_id = ? ORDER BY received_at DESC LIMIT 20`,
          )
          .bind(binding.id)
          .all()
      : Promise.resolve({ results: [] }),
    db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND state = 'queued'")
      .bind(tenant.id)
      .first<{ n: number }>(),
  ]);
  return c.json({
    ...tenantView(tenant, binding),
    queued: held?.n ?? 0,
    open_alerts: alerts.results,
    tenant_events: events.results,
  });
});

admin.patch("/tenants/:id", async (c) => {
  const body = parseBody(
    z.object({ paused: z.boolean() }),
    await readJson(c.req.raw, MAX_ADMIN_BODY),
  );
  const id = c.req.param("id");
  await setTenantPaused(c.env.DB, id, body.paused, Date.now());
  const tenant = await getTenant(c.env.DB, id);
  return c.json(tenantView(tenant, await activeBinding(c.env.DB, id)));
});

const Policy = z
  .enum(REPUTATION_POLICIES as [string, ...string[]])
  .transform((v) => v as (typeof REPUTATION_POLICIES)[number]);
const SesStatus = z.enum(["ENABLED", "REINSTATED", "DISABLED"]);

const BindingBody = z.object({
  aws_account_id: z.string().regex(/^\d{12}$/),
  region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/),
  credential_ref: z.string().max(100),
  ses_tenant_name: z.string().max(64),
  ses_tenant_id: z.string().min(1).max(128),
  ses_tenant_arn: z.string().max(300),
  configuration_set: z.string().max(64),
  reputation_policy: Policy,
  policy_next: Policy.nullable().optional(),
  policy_next_at: z.iso.datetime({ offset: true }).nullable().optional(),
  suppression_scope: z.enum(["ACCOUNT", "TENANT"]),
  ses_status: SesStatus.nullable(),
  ownership: z.enum(["managed", "adopted"]).optional(),
});

function bindingInput(body: z.infer<typeof BindingBody>): BindingInput {
  return {
    awsAccountId: body.aws_account_id,
    region: body.region,
    credentialRef: body.credential_ref,
    sesTenantName: body.ses_tenant_name,
    sesTenantId: body.ses_tenant_id,
    sesTenantArn: body.ses_tenant_arn,
    configurationSet: body.configuration_set,
    reputationPolicy: body.reputation_policy,
    policyNext: body.policy_next ?? null,
    policyNextAt: body.policy_next_at ? Date.parse(body.policy_next_at) : null,
    suppressionScope: body.suppression_scope,
    sesStatus: body.ses_status,
    ownership: body.ownership ?? "managed",
  };
}

function connectionFor(env: AppEnv["Bindings"]): Connection {
  return { accountId: env.AWS_ACCOUNT_ID || undefined, region: env.AWS_REGION };
}

admin.post("/tenants/:id/binding", async (c) => {
  const body = parseBody(BindingBody, await readJson(c.req.raw, MAX_ADMIN_BODY));
  const binding = await bindTenant(
    c.env.DB,
    connectionFor(c.env),
    c.req.param("id"),
    bindingInput(body),
    Date.now(),
  );
  return c.json(bindingView(binding), 201);
});

// Every check of the binding above, without recording it. The CLI asks before it writes in SES;
// `tenant_id` is null for a tenant `tenant create --adopt` hasn't created yet. Answers the
// tenant's binding when it already records this SES tenant, otherwise null; a conflict is an error.
admin.post("/bindings/check", async (c) => {
  const body = parseBody(
    BindingBody.extend({ tenant_id: z.string().max(64).nullable() }),
    await readJson(c.req.raw, MAX_ADMIN_BODY),
  );
  const existing = await checkBinding(
    c.env.DB,
    connectionFor(c.env),
    body.tenant_id,
    bindingInput(body),
  );
  return c.json({ binding: existing ? bindingView(existing) : null });
});

// Every binding, retired ones included, with its SES tenant's account, region and id. The tenant
// views above show only the binding in use; the CLI's identity guards read this, because a retired
// binding's SES tenant keeps its identities in SES.
admin.get("/bindings", async (c) =>
  c.json({ bindings: (await allBindings(c.env.DB)).map(bindingView) }),
);

async function bindingOrThrow(db: D1Database, id: string): Promise<BindingRow> {
  const binding = await getBinding(db, id);
  if (!binding) throw new ApiError(404, "not_found", "Unknown binding");
  return binding;
}

admin.patch("/bindings/:id", async (c) => {
  const body = parseBody(
    z.object({
      reputation_policy: Policy.optional(),
      policy_next: Policy.nullable().optional(),
      policy_next_at: z.iso.datetime({ offset: true }).nullable().optional(),
      suppression_scope: z.enum(["ACCOUNT", "TENANT"]).optional(),
    }),
    await readJson(c.req.raw, MAX_ADMIN_BODY),
  );
  const input: Parameters<typeof updateBinding>[2] = {};
  if (body.reputation_policy !== undefined) input.reputationPolicy = body.reputation_policy;
  if (body.policy_next !== undefined) input.policyNext = body.policy_next;
  if (body.policy_next_at !== undefined) {
    input.policyNextAt = body.policy_next_at ? Date.parse(body.policy_next_at) : null;
  }
  if (body.suppression_scope !== undefined) input.suppressionScope = body.suppression_scope;
  const updated = await updateBinding(c.env.DB, c.req.param("id"), input, Date.now());
  return c.json(bindingView(updated));
});

// The CLI reports the status it read from SES right after changing it, so a resume takes
// effect without waiting for the event or the next poll. SES remains the authority: a later
// event or poll overwrites this.
admin.post("/bindings/:id/status", async (c) => {
  const body = parseBody(
    z.object({ ses_status: SesStatus, cause: z.string().max(200).nullable().optional() }),
    await readJson(c.req.raw, MAX_ADMIN_BODY),
  );
  const binding = await bindingOrThrow(c.env.DB, c.req.param("id"));
  const now = Date.now();
  await c.env.DB.batch(
    recordSesStatus(
      c.env.DB,
      binding,
      { status: body.ses_status, origin: "operator", cause: body.cause ?? null, at: now },
      now,
      { force: true },
    ),
  );
  return c.json(bindingView(await bindingOrThrow(c.env.DB, binding.id)));
});

admin.post("/bindings/:id/retire", async (c) => {
  await retireBinding(c.env.DB, c.req.param("id"), Date.now());
  return c.json({ retired: true });
});

admin.get("/alerts", async (c) => {
  const all = c.req.query("all") === "1";
  const { results } = await c.env.DB.prepare(
    `SELECT id, kind, tenant_id, binding_id, project_id, detail_json, created_at, resolved_at,
       notified_at
     FROM operator_alerts ${all ? "" : "WHERE resolved_at IS NULL"}
     ORDER BY created_at DESC LIMIT ${limitParam(c.req.query("limit"), 100)}`,
  ).all();
  return c.json({ alerts: results });
});

admin.post("/alerts/:id/resolve", async (c) => {
  const result = await c.env.DB.prepare(
    "UPDATE operator_alerts SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL",
  )
    .bind(Date.now(), Number(c.req.param("id")))
    .run();
  if (result.meta.changes === 0) throw new ApiError(404, "not_found", "Unknown or resolved alert");
  return c.json({ resolved: true });
});

admin.post("/projects", async (c) => {
  const body = parseBody(
    z.object({
      tenant_id: z.string(),
      name: z.string().min(1).max(200),
      daily_limit: z.number().int().positive().max(1_000_000).optional(),
    }),
    await readJson(c.req.raw, MAX_ADMIN_BODY),
  );
  const input: { tenantId: string; name: string; dailyLimit?: number } = {
    tenantId: body.tenant_id,
    name: body.name,
  };
  if (body.daily_limit !== undefined) input.dailyLimit = body.daily_limit;
  return c.json(await createProject(c.env.DB, input, Date.now()), 201);
});

admin.get("/projects", async (c) => {
  const tenant = c.req.query("tenant_id");
  const statement = tenant
    ? c.env.DB.prepare("SELECT * FROM projects WHERE tenant_id = ? ORDER BY created_at").bind(
        tenant,
      )
    : c.env.DB.prepare("SELECT * FROM projects ORDER BY created_at");
  const { results } = await statement.all<ProjectRow>();
  return c.json({ projects: results.map(projectView) });
});

admin.patch("/projects/:id", async (c) => {
  const body = parseBody(
    z.object({
      paused: z.boolean().optional(),
      daily_limit: z.number().int().positive().max(1_000_000).optional(),
      webhook_url: z.string().max(2048).nullable().optional(),
      rotate_webhook_secret: z.boolean().optional(),
      content_screen: z.enum(["off", "observe", "hold"]).optional(),
    }),
    await readJson(c.req.raw, MAX_ADMIN_BODY),
  );
  const input: Parameters<typeof updateProject>[2] = {};
  if (body.paused !== undefined) input.paused = body.paused;
  if (body.daily_limit !== undefined) input.dailyLimit = body.daily_limit;
  if (body.webhook_url !== undefined) input.webhookUrl = body.webhook_url;
  if (body.rotate_webhook_secret !== undefined)
    input.rotateWebhookSecret = body.rotate_webhook_secret;
  if (body.content_screen !== undefined) input.contentScreen = body.content_screen;
  return c.json(
    await updateProject(
      c.env.DB,
      c.req.param("id"),
      input,
      Date.now(),
      webhookKeysFor(c.env),
      webhookPortsFor(c.env),
    ),
  );
});

// The operator's resume of a project's screened mail after the volume breaker paused it.
admin.post("/projects/:id/screen/resume", async (c) => {
  const body = parseBody(
    z.object({ release_held: z.boolean().optional() }),
    await readJson(c.req.raw, MAX_ADMIN_BODY, true),
  );
  const id = c.req.param("id");
  const now = Date.now();
  await getProject(c.env.DB, id);
  const result = await resumeScreenedMail(c.env.DB, id, body.release_held ?? false, now);
  await audit(c.env.DB, now, "project.screen_resume", id, result);
  return c.json({ ...result, project: projectView(await getProject(c.env.DB, id)) });
});

admin.post("/domains", async (c) => {
  const body = parseBody(
    z.object({
      project_id: z.string(),
      name: z.string(),
      mail_from_domain: z.string(),
      associated: z.boolean().optional(),
    }),
    await readJson(c.req.raw, MAX_ADMIN_BODY),
  );
  const row = await registerDomain(
    c.env.DB,
    {
      projectId: body.project_id,
      name: body.name,
      mailFromDomain: body.mail_from_domain,
      associated: body.associated ?? false,
    },
    Date.now(),
  );
  return c.json(domainView(row), 201);
});

admin.get("/domains", async (c) => {
  const project = c.req.query("project_id");
  const statement = project
    ? c.env.DB.prepare("SELECT * FROM domains WHERE project_id = ? ORDER BY name").bind(project)
    : c.env.DB.prepare("SELECT * FROM domains ORDER BY name");
  const { results } = await statement.all<DomainRow>();
  const reservations =
    await c.env.DB.prepare(`SELECT domain AS name, project_id FROM provisioning_operations
    ${project ? "WHERE project_id = ?" : ""}`)
      .bind(...(project ? [project] : []))
      .all<{ name: string; project_id: string }>();
  return c.json({ domains: results.map(domainView), reservations: reservations.results });
});

admin.post("/domains/:name/check", async (c) => {
  const row = await c.env.DB.prepare("SELECT * FROM domains WHERE name = ?")
    .bind(c.req.param("name").toLowerCase())
    .first<DomainRow>();
  if (!row) throw new ApiError(404, "not_found", "Unknown domain");
  const ses = sesClientFor(c.env);
  if (!ses) throw new ApiError(503, "ses_not_configured", "AWS credentials are not configured");
  return c.json(domainView(await checkDomain(c.env.DB, ses, row, Date.now())));
});

function removalView(removal: DomainRemoval) {
  return {
    domain: domainView(removal.row),
    tenant_id: removal.row.tenant_id,
    operations: removal.operations,
    refusals: removal.refusals,
  };
}

// What `c7send domain remove` reads before it changes anything in SES: the domain, whose it is,
// and why it can't be removed now, if anything stops it.
admin.get("/domains/:name/removal", async (c) =>
  c.json(removalView(await domainRemoval(c.env.DB, c.req.param("name"), Date.now()))),
);

admin.delete("/domains/:name", async (c) => {
  const now = Date.now();
  const removal = await removeDomain(c.env.DB, c.req.param("name"), now);
  const view = removalView(removal);
  await audit(c.env.DB, now, "domain.remove", removal.row.id, {
    name: view.domain.name,
    project_id: view.domain.project_id,
    tenant_id: view.tenant_id,
    status: view.domain.status,
    association_binding_id: view.domain.association_binding_id,
    operations_removed: view.operations.map((o) => o.id),
  });
  return c.json({ removed: true, ...view });
});

admin.post("/tokens", async (c) => {
  const body = parseBody(
    z.object({
      project_id: z.string(),
      label: z.string().max(200).optional(),
      mode: z.enum(["live", "test"]).optional(),
      scopes: z.array(z.enum(SCOPES)).min(1).optional(),
      allowed_domains: z.array(z.string().max(253)).min(1).max(100).nullable().optional(),
      daily_limit: z.number().int().positive().nullable().optional(),
      expires_at: z.iso.datetime({ offset: true }).nullable().optional(),
    }),
    await readJson(c.req.raw, MAX_ADMIN_BODY),
  );
  const now = Date.now();
  const grants: Parameters<typeof issueToken>[1]["grants"] = {};
  if (body.scopes !== undefined) grants.scopes = body.scopes;
  if (body.allowed_domains !== undefined) grants.allowedDomains = body.allowed_domains;
  if (body.daily_limit !== undefined) grants.dailyLimit = body.daily_limit;
  if (body.expires_at !== undefined) {
    grants.expiresAt = body.expires_at === null ? null : Date.parse(body.expires_at);
  }
  const issued = await issueToken(
    c.env.DB,
    { projectId: body.project_id, label: body.label ?? "", mode: body.mode ?? "live", grants },
    now,
  );
  const view = tokenView(issued.row, now);
  await audit(c.env.DB, now, "token.create", view.id, {
    project_id: view.project_id,
    mode: view.mode,
    scopes: view.scopes,
    allowed_domains: view.allowed_domains,
    daily_limit: view.daily_limit,
    expires_at: view.expires_at,
  });
  return c.json({ token: issued.token, ...view }, 201);
});

admin.get("/tokens", async (c) => {
  const project = c.req.query("project_id");
  if (!project) throw new ApiError(400, "invalid_request", "project_id is required");
  const now = Date.now();
  const { results } = await c.env.DB.prepare(
    `SELECT t.*, (SELECT COUNT(*) FROM messages m WHERE m.token_id = t.id AND m.created_at > ?)
       AS used_last_24h
     FROM tokens t WHERE t.project_id = ? ORDER BY t.created_at`,
  )
    .bind(now - 24 * 3_600_000, project)
    .all<TokenRow & { used_last_24h: number }>();
  return c.json({ tokens: results.map((row) => tokenView(row, now, row.used_last_24h)) });
});

admin.delete("/tokens/:id", async (c) => {
  await revokeToken(c.env.DB, c.req.param("id"), Date.now());
  return c.json({ revoked: true });
});

// Connection grants: delegated, revocable authority for one management workspace over exact
// domains (src/core/connections.ts). The connection string is answered once, on creation.
const siteTokenFate = z.enum(["revoke", "keep"]);

admin.post("/grants", async (c) => {
  c.header("cache-control", "no-store");
  const body = parseBody(
    z.strictObject({
      label: z.string().max(200),
      domains: z.array(z.string().max(253)).min(1).max(500),
      origin: z.string().max(300).optional(),
      mode: z.enum(["live", "test"]).optional(),
      site_daily_limit: z.number().int().positive().nullable().optional(),
      expires_at: z.iso.datetime({ offset: true }).nullable().optional(),
    }),
    await readJson(c.req.raw, MAX_ADMIN_BODY),
  );
  const now = Date.now();
  const created = await createGrant(
    c.env.DB,
    {
      label: body.label,
      // By default, the origin the operator reached: the one the workspace will call.
      origin: body.origin ?? new URL(c.req.url).origin,
      domains: body.domains,
      mode: body.mode ?? "live",
      siteDailyLimit: body.site_daily_limit ?? null,
      expiresAt: body.expires_at ? Date.parse(body.expires_at) : null,
    },
    now,
  );
  return c.json(
    { connection: created.connection, ...(await grantView(c.env.DB, created.row, now)) },
    201,
  );
});

admin.get("/grants", async (c) => {
  const now = Date.now();
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM connection_grants ORDER BY created_at",
  ).all<GrantRow>();
  const grants = [];
  for (const row of results) grants.push(await grantView(c.env.DB, row, now));
  return c.json({ grants });
});

admin.get("/grants/:id", async (c) =>
  c.json(await grantView(c.env.DB, await getGrant(c.env.DB, c.req.param("id")), Date.now())),
);

admin.post("/grants/:id/domains", async (c) => {
  const body = parseBody(
    z.strictObject({ domains: z.array(z.string().max(253)).min(1).max(500) }),
    await readJson(c.req.raw, MAX_ADMIN_BODY),
  );
  const now = Date.now();
  await approveDomains(c.env.DB, c.req.param("id"), body.domains, now);
  return c.json(await grantView(c.env.DB, await getGrant(c.env.DB, c.req.param("id")), now));
});

admin.post("/grants/:id/domains/remove", async (c) => {
  const body = parseBody(
    z.strictObject({
      domains: z.array(z.string().max(253)).min(1).max(500),
      site_tokens: siteTokenFate,
    }),
    await readJson(c.req.raw, MAX_ADMIN_BODY),
  );
  const now = Date.now();
  const id = c.req.param("id");
  const result = await removeDomains(c.env.DB, id, body.domains, body.site_tokens, now);
  return c.json({ ...result, grant: await grantView(c.env.DB, await getGrant(c.env.DB, id), now) });
});

admin.post("/grants/:id/revoke", async (c) => {
  const body = parseBody(
    z.strictObject({ site_tokens: siteTokenFate }),
    await readJson(c.req.raw, 4 * KIB),
  );
  const result = await revokeGrant(c.env.DB, c.req.param("id"), body.site_tokens, Date.now());
  return c.json({ revoked: true, ...result });
});

admin.get("/messages", async (c) => {
  const project = c.req.query("project_id");
  const state = c.req.query("state");
  const clauses: string[] = [];
  const values: string[] = [];
  if (project) {
    clauses.push("project_id = ?");
    values.push(project);
  }
  if (state) {
    clauses.push("state = ?");
    values.push(state);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM messages ${where} ORDER BY created_at DESC LIMIT ${limitParam(c.req.query("limit"))}`,
  )
    .bind(...values)
    .all<MessageRow>();
  return c.json({ messages: results.map(adminMessageView) });
});

admin.get("/messages/:id", async (c) => {
  const row = await c.env.DB.prepare("SELECT * FROM messages WHERE id = ?")
    .bind(c.req.param("id"))
    .first<MessageRow>();
  if (!row) throw new ApiError(404, "not_found", "Unknown message");
  const { results: events } = await c.env.DB.prepare(
    "SELECT id, type, outcome, detail_json, occurred_at, received_at FROM provider_events WHERE message_id = ? ORDER BY received_at",
  )
    .bind(row.id)
    .all();
  return c.json({ message: adminMessageView(row), events });
});

admin.post("/messages/:id/requeue", async (c) => {
  const body = parseBody(
    z.object({ confirm_possible_duplicate: z.boolean().optional() }),
    await readJson(c.req.raw, MAX_ADMIN_BODY),
  );
  await requeueMessage(
    c.env.DB,
    c.req.param("id"),
    body.confirm_possible_duplicate ?? false,
    Date.now(),
  );
  return c.json({ requeued: true });
});

admin.post("/messages/:id/release", async (c) => {
  parseBody(z.object({}), await readJson(c.req.raw, MAX_ADMIN_BODY, true));
  await releaseMessage(c.env.DB, c.req.param("id"), Date.now());
  return c.json({ released: true });
});

admin.get("/captured", async (c) => {
  const project = c.req.query("project_id");
  const statement = project
    ? c.env.DB.prepare(
        `SELECT * FROM messages WHERE state = 'captured' AND project_id = ? ORDER BY created_at DESC LIMIT ${limitParam(c.req.query("limit"), 20)}`,
      ).bind(project)
    : c.env.DB.prepare(
        `SELECT * FROM messages WHERE state = 'captured' ORDER BY created_at DESC LIMIT ${limitParam(c.req.query("limit"), 20)}`,
      );
  const { results } = await statement.all<MessageRow>();
  return c.json({ messages: results.map(capturedView) });
});

admin.get("/suppressions", async (c) => {
  const tenant = c.req.query("tenant_id");
  if (!tenant) throw new ApiError(400, "invalid_request", "tenant_id is required");
  const { results } = await c.env.DB.prepare(
    "SELECT address, reason, source_message_id, created_at FROM suppressions WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 500",
  )
    .bind(tenant)
    .all();
  return c.json({ suppressions: results });
});

const SuppressionBody = z.object({ tenant_id: z.string(), address: z.string().max(320) });

admin.post("/suppressions", async (c) => {
  const body = parseBody(SuppressionBody, await readJson(c.req.raw, MAX_ADMIN_BODY));
  await getTenantOrThrow(c.env.DB, body.tenant_id);
  await addSuppression(c.env.DB, body.tenant_id, body.address, Date.now());
  return c.json({ suppressed: true }, 201);
});

admin.get("/tenants/:id/suppressions", async (c) => {
  const tenant = await getTenant(c.env.DB, c.req.param("id"));
  const requested = Number(c.req.query("limit") ?? 1000);
  const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 1000) : 1000;
  const page = await suppressionPage(c.env.DB, tenant.id, c.req.query("after") ?? "", limit);
  return c.json({ tenant_id: tenant.id, ...page });
});

admin.post("/tenants/:id/suppressions/import", async (c) => {
  const tenant = await getTenant(c.env.DB, c.req.param("id"));
  const body = parseBody(
    z.object({
      source: z.enum(["ses_account", "ses_tenant"]),
      entries: z
        .array(z.object({ address: z.string().max(320), reason: z.enum(["bounce", "complaint"]) }))
        .max(500),
    }),
    await readJson(c.req.raw, MAX_IMPORT_BODY),
  );
  return c.json(
    await importSuppressions(c.env.DB, tenant.id, body.entries, body.source, Date.now()),
  );
});

admin.post("/suppressions/remove", async (c) => {
  const body = parseBody(SuppressionBody, await readJson(c.req.raw, MAX_ADMIN_BODY));
  await removeSuppression(c.env.DB, body.tenant_id, body.address, Date.now());
  return c.json({ removed: true });
});

admin.post("/run-scheduled", async (c) => c.json(await runScheduled(scheduledDepsFor(c.env))));
admin.route("/", control);

admin.get("/logs", async (c) =>
  c.json(
    await queryLogs(c.env.DB, {
      ...Object.fromEntries(
        ["before", "limit"].flatMap((k) =>
          c.req.query(k) === undefined ? [] : [[k, c.req.query(k)]],
        ),
      ),
      ...(c.req.query("project_id") ? { projectId: c.req.query("project_id") } : {}),
      ...(c.req.query("request_id") ? { requestId: c.req.query("request_id") } : {}),
      ...(c.req.query("message_id") ? { messageId: c.req.query("message_id") } : {}),
    }),
  ),
);

async function getTenantOrThrow(db: D1Database, id: string) {
  const row = await db.prepare("SELECT id FROM tenants WHERE id = ?").bind(id).first();
  if (!row) throw new ApiError(404, "not_found", "Unknown tenant");
}
