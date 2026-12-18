/**
 * A fake SES account and a fake core7send operator API for CLI tests. Only synthetic data:
 * `example` domains and `example.org` addresses. Nothing here reaches a network.
 */
import type { CliDeps } from "../../src/cli/context.ts";

export const ACCOUNT = "123456789012";
export const REGION = "us-east-1";
const SES_HOST = `email.${REGION}.amazonaws.com`;
const WORKER = "https://core7send.test";

export interface SesCall {
  method: string;
  path: string;
  at: number;
  body: Record<string, unknown>;
}

interface FakeTenant {
  Tags?: Array<{ Key: string; Value: string }>;
  TenantName: string;
  TenantId: string;
  TenantArn: string;
  SendingStatus: string;
  scope: "ACCOUNT" | "TENANT";
  resources: Set<string>;
  policy: string;
  customer: string;
  aws: string;
  impact: string | null;
}

export class FakeSes {
  calls: SesCall[] = [];
  tenants = new Map<string, FakeTenant>();
  identities = new Map<string, Record<string, unknown>>();
  configurationSets = new Map<string, Array<Record<string, unknown>>>([
    [
      "core7send",
      [
        {
          Name: "core7send-eventbridge",
          Enabled: true,
          MatchingEventTypes: ["SEND", "BOUNCE"],
          EventBridgeDestination: {
            EventBusArn: "arn:aws:events:us-east-1:123456789012:event-bus/default",
          },
        },
      ],
    ],
  ]);
  accountSuppressions: Array<{ EmailAddress: string; Reason: string }> = [];
  tenantSuppressions = new Map<string, Map<string, string>>();
  /** Answer the next N calls to this operation with 429. */
  throttle = new Map<string, number>();
  /** Fail the Nth PutSuppressedDestination (1-based) with a 500, to test resuming. */
  failPutAt: number | null = null;
  /** Replies that replace the fake's own for an operation, such as `POST /v2/email/tenants/get`. */
  replies = new Map<string, () => Response>();
  private puts = 0;
  /** SES never reuses a tenant id, even for a name deleted and made again. */
  private tenantIds = 0;
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  addTenant(name: string, overrides: Partial<FakeTenant> = {}): FakeTenant {
    this.tenantIds++;
    const id = `t${this.tenantIds}-${crypto.randomUUID().slice(0, 8)}`;
    const tenant: FakeTenant = {
      TenantName: name,
      TenantId: id,
      TenantArn: `arn:aws:ses:${REGION}:${ACCOUNT}:tenant/${name}/${id}`,
      SendingStatus: "ENABLED",
      scope: "ACCOUNT",
      resources: new Set(),
      policy: "arn:aws:ses:us-east-1:aws:reputation-policy/standard",
      customer: "ENABLED",
      aws: "ENABLED",
      impact: null,
      ...overrides,
    };
    this.tenants.set(name, tenant);
    return tenant;
  }

  addIdentity(name: string, detail: Record<string, unknown> = {}): void {
    this.identities.set(name, {
      IdentityType: name.includes("@") ? "EMAIL_ADDRESS" : "DOMAIN",
      VerifiedForSendingStatus: true,
      DkimAttributes: {
        SigningAttributesOrigin: "AWS_SES",
        Status: "SUCCESS",
        Tokens: ["a", "b", "c"],
      },
      MailFromAttributes: { MailFromDomain: `bounce.${name}`, MailFromDomainStatus: "SUCCESS" },
      ...detail,
    });
  }

  /** The operations called, as `METHOD /path` with ARNs and names left out. */
  operations(): string[] {
    return this.calls.map((c) => `${c.method} ${c.path}`);
  }

  /** The operations from call `from` on that change something: everything but GETs, gets and lists. */
  writes(from = 0): string[] {
    return this.calls
      .slice(from)
      .filter((c) => c.method !== "GET" && !/\/(get|list)$/.test(c.path))
      .map((c) => `${c.method} ${c.path}`);
  }

  private tenantByArn(arn: string): FakeTenant | undefined {
    return [...this.tenants.values()].find((t) => t.TenantArn === arn);
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const text = await request.text();
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    // Split before decoding: an ARN in the path is one segment with encoded slashes.
    const segments = url.pathname.split("/").map(decodeURIComponent);
    const key = routeKey(segments);
    const op = `${request.method} ${key}`;
    this.calls.push({ method: request.method, path: key, at: this.clock.now, body });
    if (!request.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256")) {
      return error(403, "MissingAuthenticationTokenException");
    }
    const replacement = this.replies.get(op);
    if (replacement) return replacement();
    const throttled = this.throttle.get(op) ?? 0;
    if (throttled > 0) {
      this.throttle.set(op, throttled - 1);
      return error(429, "TooManyRequestsException");
    }
    const q = url.searchParams;

    if (op === "GET /v2/email/account") {
      return ok({
        ProductionAccessEnabled: true,
        SendingEnabled: true,
        EnforcementStatus: "HEALTHY",
        SendQuota: { Max24HourSend: 50000, MaxSendRate: 14, SentLast24Hours: 10 },
        SuppressionAttributes: { SuppressedReasons: ["BOUNCE", "COMPLAINT"] },
      });
    }
    if (op === "GET /v2/email/configuration-sets/:name") {
      const name = segments[4] ?? "";
      return this.configurationSets.has(name)
        ? ok({ ConfigurationSetName: name })
        : error(404, "NotFoundException");
    }
    if (op === "GET /v2/email/configuration-sets") {
      return ok({ ConfigurationSets: [...this.configurationSets.keys()] });
    }
    if (op === "GET /v2/email/configuration-sets/:name/event-destinations") {
      const name = segments[4] ?? "";
      return ok({ EventDestinations: this.configurationSets.get(name) ?? [] });
    }
    if (op === "GET /v2/email/identities") {
      return ok({
        EmailIdentities: [...this.identities.keys()].map((IdentityName) => ({ IdentityName })),
      });
    }
    if (op === "GET /v2/email/identities/:name") {
      const identity = this.identities.get(segments[4] ?? "");
      return identity ? ok(identity) : error(404, "NotFoundException");
    }
    if (op === "POST /v2/email/identities") {
      const name = body.EmailIdentity as string;
      this.addIdentity(name, {
        VerifiedForSendingStatus: false,
        DkimAttributes: {
          SigningAttributesOrigin: "AWS_SES",
          Status: "PENDING",
          Tokens: ["x", "y", "z"],
        },
        MailFromAttributes: {},
        ...(body.Tags ? { Tags: body.Tags } : {}),
      });
      return ok({ IdentityType: "DOMAIN", VerifiedForSendingStatus: false });
    }
    if (op === "DELETE /v2/email/identities/:name") {
      return this.identities.delete(segments[4] ?? "") ? ok({}) : error(404, "NotFoundException");
    }
    if (op === "PUT /v2/email/identities/:name/mail-from") {
      const identity = this.identities.get(segments[4] ?? "");
      if (identity)
        identity.MailFromAttributes = {
          MailFromDomain: body.MailFromDomain,
          MailFromDomainStatus: "PENDING",
        };
      return ok({});
    }
    if (op === "POST /v2/email/tenants") {
      const name = body.TenantName as string;
      if (this.tenants.has(name)) return error(400, "AlreadyExistsException");
      const t = this.addTenant(name);
      t.Tags = body.Tags as Array<{ Key: string; Value: string }>;
      return ok({
        TenantName: t.TenantName,
        TenantId: t.TenantId,
        TenantArn: t.TenantArn,
        SendingStatus: t.SendingStatus,
        Tags: body.Tags,
      });
    }
    if (op === "POST /v2/email/tenants/get") {
      const t = this.tenants.get(body.TenantName as string);
      if (!t) return error(404, "NotFoundException");
      return ok({
        Tenant: {
          Tags: t.Tags,
          TenantName: t.TenantName,
          TenantId: t.TenantId,
          TenantArn: t.TenantArn,
          SendingStatus: t.SendingStatus,
          SuppressionAttributes: {
            SuppressionScope: t.scope,
            SuppressedReasons: ["BOUNCE", "COMPLAINT"],
          },
        },
      });
    }
    if (op === "POST /v2/email/tenants/list") {
      return ok({
        Tenants: [...this.tenants.values()].map((t) => ({
          TenantName: t.TenantName,
          TenantArn: t.TenantArn,
        })),
      });
    }
    if (op === "POST /v2/email/tenants/resources") {
      const t = this.tenants.get(body.TenantName as string);
      if (!t) return error(404, "NotFoundException");
      const arn = body.ResourceArn as string;
      if (t.resources.has(arn)) return error(400, "AlreadyExistsException");
      t.resources.add(arn);
      return ok({});
    }
    if (op === "POST /v2/email/tenants/resources/delete") {
      const t = this.tenants.get(body.TenantName as string);
      if (!t?.resources.delete(body.ResourceArn as string)) return error(404, "NotFoundException");
      return ok({});
    }
    if (op === "POST /v2/email/resources/tenants/list") {
      const arn = body.ResourceArn as string;
      return ok({
        ResourceTenants: [...this.tenants.values()]
          .filter((t) => t.resources.has(arn))
          .map((t) => ({
            TenantName: t.TenantName,
            TenantId: t.TenantId,
            ResourceArn: arn,
            AssociatedTimestamp: 1_790_000_000,
          })),
      });
    }
    if (op === "POST /v2/email/tenants/resources/list") {
      const t = this.tenants.get(body.TenantName as string);
      return ok({
        TenantResources: [...(t?.resources ?? [])].map((ResourceArn) => ({ ResourceArn })),
      });
    }
    if (op === "POST /v2/email/tenant/suppression") {
      const t = this.tenants.get(body.TenantName as string);
      if (!t) return error(404, "NotFoundException");
      t.scope = body.SuppressionScope as "ACCOUNT" | "TENANT";
      return ok({});
    }
    if (op === "GET /v2/email/reputation/entities/RESOURCE/:arn") {
      const t = this.tenantByArn(segments[6] ?? "");
      if (!t) return error(404, "NotFoundException");
      const aggregate =
        t.aws === "DISABLED" ||
        t.customer === "DISABLED" ||
        (t.impact === "HIGH" && t.customer !== "REINSTATED")
          ? "DISABLED"
          : t.customer;
      return ok({
        ReputationEntity: {
          ReputationEntityReference: t.TenantArn,
          ReputationManagementPolicy: t.policy,
          CustomerManagedStatus: { Status: t.customer },
          AwsSesManagedStatus: {
            Status: t.aws,
            Cause: t.aws === "DISABLED" ? "Under review" : undefined,
          },
          SendingStatusAggregate: aggregate,
          ...(t.impact ? { ReputationImpact: t.impact } : {}),
        },
      });
    }
    if (op === "PUT /v2/email/reputation/entities/RESOURCE/:arn/policy") {
      const t = this.tenantByArn(segments[6] ?? "");
      if (!t) return error(404, "NotFoundException");
      t.policy = body.ReputationEntityPolicy as string;
      return ok({});
    }
    if (op === "PUT /v2/email/reputation/entities/RESOURCE/:arn/customer-managed-status") {
      const t = this.tenantByArn(segments[6] ?? "");
      if (!t) return error(404, "NotFoundException");
      t.customer = body.SendingStatus as string;
      t.SendingStatus = t.aws === "DISABLED" ? "DISABLED" : t.customer;
      return ok({});
    }
    if (op === "GET /v2/email/suppression/addresses") {
      const tenant = q.get("TenantName");
      const list = tenant
        ? [...(this.tenantSuppressions.get(tenant) ?? new Map()).entries()].map(
            ([EmailAddress, Reason]) => ({
              EmailAddress,
              Reason,
            }),
          )
        : this.accountSuppressions;
      // Two entries a page, so paging is exercised.
      const start = Number(q.get("NextToken") ?? "0");
      const page = list.slice(start, start + 2);
      return ok({
        SuppressedDestinationSummaries: page,
        NextToken: start + 2 < list.length ? String(start + 2) : null,
      });
    }
    if (op === "PUT /v2/email/suppression/addresses") {
      this.puts++;
      if (this.failPutAt === this.puts) return error(500, "InternalFailure");
      const tenant = body.TenantName as string | undefined;
      if (!tenant) return error(400, "BadRequestException");
      const list = this.tenantSuppressions.get(tenant) ?? new Map<string, string>();
      list.set(body.EmailAddress as string, body.Reason as string);
      this.tenantSuppressions.set(tenant, list);
      return ok({});
    }
    if (
      request.method === "GET" &&
      segments[3] === "suppression" &&
      segments[4] === "addresses" &&
      segments[5]
    ) {
      const reason = this.tenantSuppressions.get(q.get("TenantName") ?? "")?.get(segments[5]);
      return reason
        ? ok({ SuppressedDestination: { EmailAddress: segments[5], Reason: reason } })
        : error(404, "NotFoundException");
    }
    return error(400, `UnhandledInFake ${op}`);
  }
}

/** Replaces names and ARNs in a path with placeholders, so tests can match operations. */
function routeKey(segments: string[]): string {
  const out = [...segments];
  if ((out[3] === "identities" || out[3] === "configuration-sets") && out[4]) out[4] = ":name";
  if (out[3] === "reputation" && out[6]) out[6] = ":arn";
  return out.join("/");
}

export function ok(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function error(status: number, type: string): Response {
  return new Response(JSON.stringify({ message: type }), {
    status,
    headers: { "x-amzn-errortype": type, "content-type": "application/json" },
  });
}

export interface WorkerCall {
  method: string;
  path: string;
  body: unknown;
}

function refusal(status: number, code: string, message = code): Response {
  return new Response(JSON.stringify({ error: { code, message } }), { status });
}

/**
 * A small stand-in for the Worker's /admin API: enough state for the CLI's commands. Its binding
 * checks are a sketch of the Worker's (src/core/tenants.ts), which the service tests prove.
 */
export class FakeWorker {
  calls: WorkerCall[] = [];
  tenants = new Map<string, { id: string; name: string; paused: boolean }>();
  bindings = new Map<string, Record<string, unknown>>();
  projects = new Map<string, { id: string; tenant_id: string }>();
  domains: Array<Record<string, unknown>> = [];
  suppressions = new Map<string, Map<string, string>>();
  statuses: Array<{ binding: string; status: string }> = [];
  /** What `GET /admin/domains/:name/removal` reports stops a removal; the Worker tests prove each. */
  removalRefusals: Array<{ code: string; message: string }> = [];
  grants: Array<Record<string, unknown>> = [];
  private counter = 0;

  addTenant(name: string): string {
    this.counter++;
    const id = `ten_${String(this.counter).padStart(26, "0")}`;
    this.tenants.set(id, { id, name, paused: false });
    return id;
  }

  /** A grant as `POST /admin/grants` records it, for `domain add --grant`. */
  addGrant(id: string, state = "active"): void {
    this.grants.push({ id, label: "Synthetic workspace", state, domains: [] });
  }

  addProject(tenantId: string): string {
    const id = `prj_${tenantId.slice(4)}`;
    this.projects.set(id, { id, tenant_id: tenantId });
    return id;
  }

  /** The tenant's binding in use; retired ones stay in `bindings`, as in the Worker. */
  bindingFor(tenantId: string): Record<string, unknown> | null {
    return (
      [...this.bindings.values()].find((b) => b.tenant_id === tenantId && !b.retired_at) ?? null
    );
  }

  /** Retires a binding as `POST /admin/bindings/:id/retire` does; the SES tenant is untouched. */
  retire(bindingId: string): void {
    const binding = this.bindings.get(bindingId);
    if (!binding || binding.retired_at) throw new Error(`no binding ${bindingId} in use`);
    binding.retired_at = "2026-09-30T00:00:00.000Z";
    binding.usable = false;
  }

  /** The tenant's own binding of the same SES tenant, null if it may be bound, or a refusal. */
  private checkBinding(
    tenantId: string | null,
    body: Record<string, unknown>,
  ): Record<string, unknown> | null | Response {
    if (body.aws_account_id !== ACCOUNT || body.region !== REGION) {
      return refusal(400, "invalid_request", "not this Worker's account and region");
    }
    const own = tenantId ? this.bindingFor(tenantId) : null;
    if (own) {
      return own.ses_tenant_arn === body.ses_tenant_arn ? own : refusal(409, "binding_exists");
    }
    // By ARN or id, retired or not; by name only while in use, so a recreated one can follow.
    const taken = [...this.bindings.values()].find(
      (b) =>
        b.ses_tenant_arn === body.ses_tenant_arn ||
        b.ses_tenant_id === body.ses_tenant_id ||
        (b.ses_tenant_name === body.ses_tenant_name && !b.retired_at),
    );
    if (!taken) return null;
    return taken.retired_at ? refusal(409, "binding_retired") : refusal(409, "ses_tenant_bound");
  }

  private view(id: string) {
    const t = this.tenants.get(id);
    return t ? { ...t, binding: this.bindingFor(id) } : null;
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const text = await request.text();
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    const path = url.pathname;
    this.calls.push({ method: request.method, path: `${path}${url.search}`, body });
    if (path === "/health") return ok({ ok: true, delivery_mode: "ses" });
    if (request.headers.get("authorization") !== "Bearer admin-token")
      return error(401, "unauthorized");
    const parts = path.split("/").filter(Boolean);

    if (request.method === "POST" && path === "/admin/tenants") {
      const id = this.addTenant(String(body?.name));
      return ok(this.view(id));
    }
    if (request.method === "GET" && path === "/admin/tenants") {
      return ok({ tenants: [...this.tenants.keys()].map((id) => this.view(id)) });
    }
    if (parts[1] === "tenants" && parts[2]) {
      const id = parts[2];
      const tenant = this.tenants.get(id);
      if (!tenant)
        return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
      if (request.method === "GET" && parts.length === 3) return ok(this.view(id));
      if (request.method === "PATCH" && parts.length === 3) {
        tenant.paused = Boolean(body?.paused);
        return ok(this.view(id));
      }
      if (request.method === "POST" && parts[3] === "binding") {
        const checked = this.checkBinding(id, body ?? {});
        if (checked instanceof Response) return checked;
        if (checked) return ok(checked);
        const bindingId = `bnd_${id.slice(4)}_${this.bindings.size + 1}`;
        const binding = {
          id: bindingId,
          tenant_id: id,
          ...body,
          hold_reason: null,
          usable: true,
          retired_at: null,
        };
        this.bindings.set(bindingId, binding);
        return ok(binding);
      }
      if (parts[3] === "suppressions" && request.method === "POST" && parts[4] === "import") {
        const list = this.suppressions.get(id) ?? new Map<string, string>();
        let inserted = 0;
        for (const entry of (body?.entries ?? []) as Array<{ address: string; reason: string }>) {
          if (!list.has(entry.address.toLowerCase())) {
            list.set(entry.address.toLowerCase(), entry.reason);
            inserted++;
          }
        }
        this.suppressions.set(id, list);
        return ok({ inserted });
      }
      if (parts[3] === "suppressions" && request.method === "GET") {
        const after = url.searchParams.get("after") ?? "";
        const all = [...(this.suppressions.get(id) ?? new Map()).entries()]
          .map(([address, reason]) => ({ address, reason, source: "event" }))
          .sort((a, b) => (a.address < b.address ? -1 : 1))
          .filter((s) => s.address > after);
        const page = all.slice(0, 2);
        return ok({ suppressions: page, next: all.length > 2 ? page.at(-1)?.address : null });
      }
    }
    if (request.method === "POST" && path === "/admin/bindings/check") {
      const tenantId = (body?.tenant_id as string | null) ?? null;
      if (tenantId && !this.tenants.has(tenantId)) return refusal(404, "not_found");
      const checked = this.checkBinding(tenantId, body ?? {});
      return checked instanceof Response ? checked : ok({ binding: checked });
    }
    if (request.method === "GET" && path === "/admin/bindings") {
      return ok({ bindings: [...this.bindings.values()] });
    }
    if (parts[1] === "bindings" && parts[2]) {
      const binding = this.bindings.get(parts[2]);
      if (!binding)
        return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
      if (request.method === "POST" && parts[3] === "retire") {
        this.retire(parts[2]);
        return ok({ retired: true });
      }
      if (request.method === "PATCH") {
        Object.assign(binding, body);
        return ok(binding);
      }
      if (parts[3] === "status") {
        this.statuses.push({ binding: parts[2], status: String(body?.ses_status) });
        binding.ses_status = body?.ses_status;
        return ok(binding);
      }
    }
    if (request.method === "GET" && path === "/admin/projects") {
      return ok({ projects: [...this.projects.values()] });
    }
    if (request.method === "POST" && path === "/admin/domains") {
      const project = this.projects.get(String(body?.project_id));
      if (body?.associated && project && !this.bindingFor(project.tenant_id)) {
        return new Response(JSON.stringify({ error: { code: "tenant_not_connected" } }), {
          status: 409,
        });
      }
      const bindingId = body?.associated && project ? this.bindingFor(project.tenant_id)?.id : null;
      this.domains.push({ ...body, status: "pending", association_binding_id: bindingId ?? null });
      return ok({ ...body, status: "pending" });
    }
    if (parts[1] === "domains" && parts[2] && (parts[3] === "removal" || parts.length === 3)) {
      const domain = this.domains.find((d) => d.name === parts[2]);
      if (!domain) return refusal(404, "not_found");
      const view = {
        domain: { association_binding_id: null, ...domain },
        tenant_id: this.projects.get(String(domain.project_id))?.tenant_id,
        operations: [],
        refusals: this.removalRefusals,
      };
      if (request.method === "GET") return ok(view);
      if (request.method === "DELETE") {
        if (this.removalRefusals.length > 0) return refusal(409, "domain_in_use");
        this.domains = this.domains.filter((d) => d !== domain);
        return ok({ removed: true, ...view });
      }
    }
    if (request.method === "GET" && path === "/admin/domains") {
      return ok({ domains: this.domains });
    }
    if (request.method === "POST" && path.endsWith("/check"))
      return ok({ status: "pending", dkim_status: "PENDING" });
    if (request.method === "POST" && path === "/admin/tokens") {
      // The Worker's view of a token it issued, with the grants it was asked for.
      return ok({
        token: "c7s.tok_00000000000000000000000001.synthetic",
        id: "tok_00000000000000000000000001",
        project_id: body?.project_id,
        label: body?.label,
        mode: body?.mode,
        state: "active",
        scopes: body?.scopes ?? ["messages:send", "messages:read", "domains:read"],
        allowed_domains: body?.allowed_domains ?? null,
        daily_limit: body?.daily_limit ?? null,
        expires_at: body?.expires_at ?? null,
      });
    }
    if (request.method === "POST" && path === "/admin/grants") {
      // The Worker's view of a grant it created; the service tests prove the grant itself.
      const domains = ((body?.domains ?? []) as string[]).map((name) => ({
        name,
        project_id: "prj_00000000000000000000000001",
        in_place: true,
      }));
      const grant = {
        connection: "c7link.aHR0cHM6Ly9jb3JlN3NlbmQudGVzdA.cg_00000000000000000000000001.synthetic",
        id: "cg_00000000000000000000000001",
        label: body?.label,
        origin: body?.origin ?? WORKER,
        state: "active",
        mode: body?.mode,
        site_daily_limit: body?.site_daily_limit ?? null,
        expires_at: body?.expires_at ?? null,
        domains,
        active_site_tokens: 0,
      };
      this.grants.push(grant);
      return ok(grant);
    }
    if (request.method === "GET" && /^\/admin\/grants\/[^/]+$/.test(path)) {
      const grant = this.grants.find((g) => g.id === parts[2]);
      return grant ? ok(grant) : refusal(404, "not_found", "Unknown grant");
    }
    if (request.method === "POST" && /^\/admin\/grants\/[^/]+\/domains$/.test(path)) {
      const grant = this.grants.find((g) => g.id === parts[2]);
      if (!grant) return refusal(404, "not_found", "Unknown grant");
      if (grant.state !== "active") return refusal(409, "grant_revoked");
      const domains = grant.domains as Array<Record<string, unknown>>;
      for (const name of (body?.domains ?? []) as string[]) {
        if (!domains.some((d) => d.name === name)) domains.push({ name, in_place: true });
      }
      return ok(grant);
    }
    if (request.method === "POST" && /^\/admin\/grants\/[^/]+\/revoke$/.test(path)) {
      return ok({
        revoked: true,
        revoked_at: "2026-09-29T12:00:00.000Z",
        site_tokens_revoked: body?.site_tokens === "revoke" ? 2 : 0,
      });
    }
    if (request.method === "PATCH" && path.startsWith("/admin/projects/")) {
      return ok({ project: { id: path.split("/")[3], ...body }, webhook_secret: null });
    }
    if (request.method === "POST" && /^\/admin\/projects\/[^/]+\/screen\/resume$/.test(path)) {
      return ok({ resumed: true, released: body?.release_held ? 3 : 0 });
    }
    if (request.method === "POST" && /^\/admin\/messages\/[^/]+\/release$/.test(path)) {
      return ok({ released: true });
    }
    if (request.method === "GET" && path === "/admin/overview") {
      return ok({
        ses_configured: true,
        uncertain_total: 0,
        tenants: { total: this.tenants.size, unbound: 0, held: 0, paused: 0 },
        open_alerts: 0,
      });
    }
    return new Response(
      JSON.stringify({ error: { code: "not_found", message: `fake: ${request.method} ${path}` } }),
      {
        status: 404,
      },
    );
  }
}

export class Clock {
  now = Date.UTC(2026, 8, 29, 12, 0, 0);
}

export interface World {
  ses: FakeSes;
  worker: FakeWorker;
  clock: Clock;
  output: string[];
  files: Map<string, string>;
  /** Every request in order, as `ses <METHOD /path>` or `worker <METHOD /path>`. */
  sequence: string[];
  deps: CliDeps;
}

export function world(env: Record<string, string> = {}): World {
  const clock = new Clock();
  const ses = new FakeSes(clock);
  const worker = new FakeWorker();
  const output: string[] = [];
  const files = new Map<string, string>();
  const sequence: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const host = new URL(request.url).host;
    if (host === SES_HOST) {
      const response = await ses.handle(request);
      const last = ses.calls.at(-1);
      sequence.push(`ses ${last?.method} ${last?.path}`);
      return response;
    }
    if (`https://${host}` === WORKER) {
      sequence.push(`worker ${request.method} ${new URL(request.url).pathname}`);
      return worker.handle(request);
    }
    throw new Error(`the test world has no ${host}`);
  }) as typeof fetch;
  const deps: CliDeps = {
    env: {
      CORE7SEND_URL: WORKER,
      CORE7SEND_ADMIN_TOKEN: "admin-token",
      AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
      AWS_SECRET_ACCESS_KEY: "example-secret",
      AWS_REGION: REGION,
      ...env,
    },
    fetch: fetchImpl,
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
    out: (line) => output.push(line),
    readFile: async (path) => {
      const content = files.get(path);
      if (content === undefined) throw new Error(`no file ${path}`);
      return content;
    },
    writeNewFile: async (path, data) => {
      if (files.has(path)) throw new Error(`${path} exists`);
      files.set(path, data);
    },
  };
  return { ses, worker, clock, output, files, sequence, deps };
}

/** The gaps between consecutive SES calls, in milliseconds. */
export function gaps(calls: SesCall[]): number[] {
  return calls.slice(1).map((c, i) => c.at - (calls[i] as SesCall).at);
}
