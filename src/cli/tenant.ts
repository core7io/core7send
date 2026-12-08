/**
 * Tenant commands. A core7send tenant sends as one SES tenant: one these commands make, named
 * after its id, or an existing one the operator adopts by its name. They make and change that SES
 * tenant with the operator's credentials, then tell the Worker what they did. See
 * docs/TENANTS.md.
 */
import {
  isGeneratedTenantName,
  isSesTenantName,
  parseReputationPolicyArn,
  parseSesResourceArn,
  parseTenantArn,
  type ReputationPolicy,
  reputationPolicyArn,
  type SesResourceKind,
  sesResourceArn,
  sesTenantNameFor,
  type TenantArn,
  WORKER_CREDENTIAL_REF,
} from "../shared/ses-tenants.ts";
import { type BindingView, type Cli, CliError, type TenantView } from "./context.ts";
import { listPage, refuseForeignAdoption, refuseForeignIdentity } from "./ownership.ts";

const DAY_MS = 24 * 3_600_000;

export interface BindOptions {
  /** The policy to start with. The owner's default is None for a first week, then Standard. */
  policy: ReputationPolicy;
  /** Days until the planned switch to Standard; 0 applies `policy` with no planned change. */
  observeDays: number;
  /** The name of an existing SES tenant to adopt as it is, instead of making one. */
  adopt?: string;
}

export const DEFAULT_BIND: BindOptions = { policy: "none", observeDays: 7 };

interface SesTenant {
  TenantName?: string;
  TenantId?: string;
  TenantArn?: string;
  SendingStatus?: string;
  SuppressionAttributes?: { SuppressionScope?: string };
  Tags?: Array<{ Key: string; Value: string }>;
}

export async function tenantCreate(cli: Cli, name: string, options: BindOptions): Promise<void> {
  const service = cli.service();
  // An adoption is checked before the tenant exists, so a refusal leaves nothing behind.
  const adopted =
    options.adopt !== undefined ? await observeAdoption(cli, options.adopt, null) : null;
  const tenant = await service.request<TenantView>("POST", "/admin/tenants", { name });
  cli.line(`Created tenant ${tenant.id} (${name}).`);
  if (adopted) await completeAdoption(cli, tenant.id, adopted);
  else await tenantBind(cli, tenant.id, options);
}

/**
 * Creates the tenant's SES tenant, or adopts the one with its name after an interrupted run,
 * applies the reputation policy, associates core7send's configuration set, and records the
 * binding. With `adopt`, binds an existing SES tenant instead (see `observeAdoption`). Every step
 * is safe to repeat.
 */
export async function tenantBind(cli: Cli, tenantId: string, options: BindOptions): Promise<void> {
  const service = cli.service();
  const view = await service.request<TenantView>("GET", `/admin/tenants/${tenantId}`);
  if (view.binding) {
    const bound = view.binding;
    if (options.adopt !== undefined) {
      if (bound.ses_tenant_name !== options.adopt) {
        throw new CliError(
          `Tenant ${tenantId} is already bound to the SES tenant ${bound.ses_tenant_name}, not ${options.adopt}. Nothing was changed.`,
        );
      }
      const current = await readSesTenant(cli, options.adopt);
      if (current.arn !== bound.ses_tenant_arn) {
        throw new CliError(
          `SES's tenant ${options.adopt} is now ${current.arn}, not the bound ${bound.ses_tenant_arn}: ` +
            "it was deleted and made again. Nothing was changed; see docs/TENANTS.md, Known limits.",
        );
      }
    }
    cli.print(bound, () =>
      cli.line(`Tenant ${tenantId} is already bound to ${bound.ses_tenant_arn}.`),
    );
    return;
  }
  if (options.adopt !== undefined) {
    await completeAdoption(cli, tenantId, await observeAdoption(cli, options.adopt, tenantId));
    return;
  }
  const ses = cli.ses();
  const name = sesTenantNameFor(tenantId);

  const created = await cli.sesOk(
    "CreateTenant",
    () =>
      ses.createTenant({
        tenantName: name,
        tags: [
          { Key: "managed-by", Value: "core7send" },
          { Key: "core7send-tenant", Value: tenantId },
        ],
      }),
    ["AlreadyExistsException"],
  );
  let info: SesTenant;
  if (created.errorType === "AlreadyExistsException") {
    const got = await cli.sesOk("GetTenant", () => ses.getTenant(name));
    info = (got.body.Tenant ?? {}) as SesTenant;
    if (
      !info.Tags?.some((t) => t.Key === "managed-by" && t.Value === "core7send") ||
      !info.Tags.some((t) => t.Key === "core7send-tenant" && t.Value === tenantId)
    ) {
      throw new CliError(
        "An existing generated SES tenant has no matching ownership tags; adopt it explicitly after review",
      );
    }
    cli.line(`The SES tenant ${name} already exists; adopting it.`);
  } else {
    info = created.body as SesTenant;
    cli.line(`Created the SES tenant ${name}.`);
  }
  const arn = info.TenantArn ? parseTenantArn(info.TenantArn) : null;
  if (!info.TenantArn || !info.TenantId || !arn) {
    throw new CliError("SES did not return the tenant's ARN and id");
  }
  if (arn.region !== cli.region) {
    throw new CliError(`SES returned a tenant in ${arn.region}, not ${cli.region}`);
  }

  await cli.sesOk("UpdateReputationEntityPolicy", () =>
    ses.updateReputationEntityPolicy(
      info.TenantArn as string,
      reputationPolicyArn(arn.region, options.policy, arn.partition),
    ),
  );
  cli.line(`Set its reputation policy to ${options.policy}.`);

  const configurationSetArn = sesResourceArn(arn, "configuration-set", cli.configurationSet);
  await cli.sesOk(
    "CreateTenantResourceAssociation",
    () => ses.createTenantResourceAssociation(name, configurationSetArn),
    ["AlreadyExistsException"],
  );
  cli.line(`Associated the configuration set ${cli.configurationSet}.`);

  const planned = options.policy !== "standard" && options.observeDays > 0;
  const binding = await service.request<BindingView>("POST", `/admin/tenants/${tenantId}/binding`, {
    aws_account_id: arn.account,
    region: arn.region,
    credential_ref: WORKER_CREDENTIAL_REF,
    ses_tenant_name: name,
    ses_tenant_id: info.TenantId,
    ses_tenant_arn: info.TenantArn,
    configuration_set: cli.configurationSet,
    reputation_policy: options.policy,
    policy_next: planned ? "standard" : null,
    policy_next_at: planned
      ? new Date(cli.deps.now() + options.observeDays * DAY_MS).toISOString()
      : null,
    suppression_scope:
      info.SuppressionAttributes?.SuppressionScope === "TENANT" ? "TENANT" : "ACCOUNT",
    ses_status: sendingStatus(info.SendingStatus),
    ownership: "managed",
  });
  cli.print(binding, () => {
    cli.line(`Bound tenant ${tenantId} to ${binding.ses_tenant_arn}.`);
    if (planned) {
      cli.line(
        `Standard is due on ${binding.policy_next_at?.slice(0, 10)}; apply it then with: c7send tenant policy --due`,
      );
    }
  });
}

function sendingStatus(value: unknown): "ENABLED" | "REINSTATED" | "DISABLED" | null {
  return value === "ENABLED" || value === "REINSTATED" || value === "DISABLED" ? value : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** An existing SES tenant, as SES described it, checked for consistency. */
interface ObservedTenant {
  name: string;
  id: string;
  arn: string;
  parsed: TenantArn;
  status: "ENABLED" | "REINSTATED" | "DISABLED";
  scope: "ACCOUNT" | "TENANT";
}

interface Adoption extends ObservedTenant {
  policy: ReputationPolicy;
  /** SES's aggregate of its own and the customer-managed status, shown to the operator. */
  aggregate: string | null;
}

/**
 * Reads an existing SES tenant with GetTenant. A reply that is missing a field, names another
 * tenant, or carries an ARN that isn't `tenant/<name>/<id>` for it in this region stops the
 * command: nothing is guessed.
 */
async function readSesTenant(cli: Cli, name: string): Promise<ObservedTenant> {
  const got = await cli.sesCall(() => cli.ses().getTenant(name));
  if (got.errorType === "NotFoundException" || got.status === 404) {
    throw new CliError(
      `SES has no tenant named ${name} in ${cli.region}. --adopt binds an existing SES tenant; ` +
        "leave it out to make a new one. Nothing was changed.",
    );
  }
  if (got.status !== 200) {
    throw new CliError(`SES GetTenant failed: HTTP ${got.status} ${got.errorType ?? ""}`.trim());
  }
  const fail = (what: string) =>
    new CliError(`SES's GetTenant reply for ${name} ${what}. Nothing was changed.`);
  const tenant = record(got.body.Tenant);
  if (!tenant) throw fail("has no tenant");
  if (tenant.TenantName !== name) throw fail("names another tenant");
  const id = tenant.TenantId;
  if (typeof id !== "string" || id === "") throw fail("has no tenant id");
  const arn = typeof tenant.TenantArn === "string" ? tenant.TenantArn : "";
  const parsed = parseTenantArn(arn);
  if (!parsed || parsed.name !== name || parsed.id !== id) {
    throw fail("has an ARN that isn't tenant/<name>/<id> for this tenant");
  }
  if (parsed.region !== cli.region) throw fail(`is in ${parsed.region}, not ${cli.region}`);
  const status = sendingStatus(tenant.SendingStatus);
  if (!status) throw fail("has no sending status core7send knows");
  const scope = record(tenant.SuppressionAttributes)?.SuppressionScope;
  if (scope !== "ACCOUNT" && scope !== "TENANT") throw fail("doesn't give its suppression scope");
  return { name, id, arn, parsed, status, scope };
}

/** The tenant's reputation policy, from GetReputationEntity; an unknown one stops the command. */
async function readReputation(
  cli: Cli,
  tenant: ObservedTenant,
): Promise<{ policy: ReputationPolicy; aggregate: string | null }> {
  const got = await cli.sesOk("GetReputationEntity", () =>
    cli.ses().getReputationEntity(tenant.arn),
  );
  const fail = (what: string) =>
    new CliError(
      `SES's GetReputationEntity reply for ${tenant.name} ${what}. Nothing was changed.`,
    );
  const entity = record(got.body.ReputationEntity);
  if (!entity) throw fail("has no reputation entity");
  if (entity.ReputationEntityReference !== tenant.arn) throw fail("is about another resource");
  if (entity.ReputationEntityType !== undefined && entity.ReputationEntityType !== "RESOURCE") {
    throw fail("is not about a resource");
  }
  const policyArn = entity.ReputationManagementPolicy;
  const policy =
    typeof policyArn === "string"
      ? parseReputationPolicyArn(policyArn, tenant.parsed.region, tenant.parsed.partition)
      : null;
  if (!policy) throw fail("names a reputation policy core7send doesn't know");
  const aggregate = entity.SendingStatusAggregate;
  return { policy, aggregate: typeof aggregate === "string" ? aggregate : null };
}

/**
 * The resource type the SES API reference documents for each kind of resource it associates with a
 * tenant. SES itself answered with the ARN's own kind (`identity`, `configuration-set`) in
 * us-east-1 on 2026-10-22, so either is accepted.
 */
const RESOURCE_TYPES: Record<SesResourceKind, string> = {
  identity: "EMAIL_IDENTITY",
  "configuration-set": "CONFIGURATION_SET",
  template: "EMAIL_TEMPLATE",
};

/**
 * The identities associated with an SES tenant. Every resource listed must be one SES can
 * associate, named by an ARN in the tenant's account and region and of the type it is given: a
 * resource that can't be named could be an identity, so the command stops. Configuration sets and
 * templates are kept out.
 */
async function tenantIdentities(cli: Cli, tenant: ObservedTenant): Promise<string[]> {
  const fail = (what: string) =>
    new CliError(
      `SES's ListTenantResources reply for ${tenant.name} ${what}. Nothing was changed.`,
    );
  const identities: string[] = [];
  let nextToken: string | undefined;
  do {
    const token = nextToken;
    const page = await cli.sesOk("ListTenantResources", () =>
      cli.ses().listTenantResources(tenant.name, token),
    );
    const { entries, next } = listPage(page.body, "TenantResources", fail);
    for (const resource of entries) {
      const arn =
        typeof resource.ResourceArn === "string" ? parseSesResourceArn(resource.ResourceArn) : null;
      if (!arn) throw fail("has a resource without an SES resource ARN");
      const home = tenant.parsed;
      if (
        arn.partition !== home.partition ||
        arn.account !== home.account ||
        arn.region !== home.region
      ) {
        throw fail(`has a ${arn.kind} in another account or region`);
      }
      const type = resource.ResourceType;
      if (
        type !== undefined &&
        type !== null &&
        type !== RESOURCE_TYPES[arn.kind] &&
        type !== arn.kind
      ) {
        throw fail(`has a ${arn.kind} given the type ${String(type)}`);
      }
      if (arn.kind === "identity") identities.push(arn.name);
    }
    nextToken = next;
  } while (nextToken);
  return identities;
}

function adoptionBody(cli: Cli, adoption: Adoption) {
  return {
    aws_account_id: adoption.parsed.account,
    region: adoption.parsed.region,
    credential_ref: WORKER_CREDENTIAL_REF,
    ses_tenant_name: adoption.name,
    ses_tenant_id: adoption.id,
    ses_tenant_arn: adoption.arn,
    configuration_set: cli.configurationSet,
    reputation_policy: adoption.policy,
    policy_next: null,
    policy_next_at: null,
    suppression_scope: adoption.scope,
    ses_status: adoption.status,
    ownership: "adopted",
  };
}

/**
 * Reads an existing SES tenant and checks, without writing anything, that it can be adopted for
 * `tenantId` (null for a tenant `tenant create --adopt` makes next): SES's description of it, its
 * associated identities against core7send's registrations, and the Worker's own check of the
 * binding (account, region, name and ARN, and every SES tenant already bound).
 */
async function observeAdoption(cli: Cli, name: string, tenantId: string | null): Promise<Adoption> {
  if (!isSesTenantName(name)) {
    throw new CliError(`${name} isn't an SES tenant name: up to 64 letters, digits, - and _`);
  }
  if (isGeneratedTenantName(name) && name !== tenantId) {
    throw new CliError(
      `${name} is in core7send's own ten_ namespace and isn't this tenant's; it can't be adopted.`,
    );
  }
  const tenant = await readSesTenant(cli, name);
  const reputation = await readReputation(cli, tenant);
  const identities = await tenantIdentities(cli, tenant);
  await refuseForeignAdoption(cli, { sesTenantName: name, tenantId, identities });
  const adoption: Adoption = { ...tenant, ...reputation };
  await cli.service().request("POST", "/admin/bindings/check", {
    tenant_id: tenantId,
    ...adoptionBody(cli, adoption),
  });
  return adoption;
}

/**
 * Associates core7send's configuration set with the adopted SES tenant, its only SES write, and
 * records the binding with the policy, suppression scope and status SES reported.
 */
async function completeAdoption(cli: Cli, tenantId: string, adoption: Adoption): Promise<void> {
  const configurationSetArn = sesResourceArn(
    adoption.parsed,
    "configuration-set",
    cli.configurationSet,
  );
  const associated = await cli.sesOk(
    "CreateTenantResourceAssociation",
    () => cli.ses().createTenantResourceAssociation(adoption.name, configurationSetArn),
    ["AlreadyExistsException"],
  );
  cli.line(
    associated.errorType === "AlreadyExistsException"
      ? `The configuration set ${cli.configurationSet} was already associated with ${adoption.name}.`
      : `Associated the configuration set ${cli.configurationSet} with ${adoption.name}.`,
  );
  const binding = await cli
    .service()
    .request<BindingView>(
      "POST",
      `/admin/tenants/${tenantId}/binding`,
      adoptionBody(cli, adoption),
    );
  cli.print(binding, () => {
    cli.line(`Bound tenant ${tenantId} to the existing SES tenant ${adoption.name}, adopted.`);
    cli.line(
      `Kept as SES has it: ${adoption.policy} policy, ${adoption.scope} suppression scope, ` +
        `${adoption.status} (aggregate ${adoption.aggregate ?? "not given"}). Nothing else in SES changed.`,
    );
    if (adoption.status === "DISABLED") {
      cli.line("SES has it disabled, so its mail through core7send is held until SES enables it.");
    }
    if (!isGeneratedTenantName(adoption.name)) {
      cli.line(
        `Before core7send sends as ${adoption.name}, add it to the bootstrap stack's AdoptedTenantNames (docs/SELF_HOSTING.md).`,
      );
    }
  });
}

/** For an adopted SES tenant, which other senders may share: what pausing it in SES reaches. */
function sharedTenantNote(cli: Cli, binding: BindingView, action: string): void {
  if (isGeneratedTenantName(binding.ses_tenant_name)) return;
  cli.line(
    `Note: ${binding.ses_tenant_name} is an adopted SES tenant. ${action} it in SES applies to every sender that sends as it, not only core7send.`,
  );
}

async function boundTenant(
  cli: Cli,
  tenantId: string,
): Promise<{ view: TenantView; binding: BindingView }> {
  const view = await cli.service().request<TenantView>("GET", `/admin/tenants/${tenantId}`);
  if (!view.binding) {
    throw new CliError(
      `Tenant ${tenantId} has no SES tenant yet. Run: c7send tenant bind ${tenantId}`,
    );
  }
  return { view, binding: view.binding };
}

/** Reads the tenant's status back from SES and gives it to the Worker. */
async function reportStatus(cli: Cli, binding: BindingView): Promise<string | null> {
  const got = await cli.sesCall(() => cli.ses().getTenant(binding.ses_tenant_name));
  const status = sendingStatus((got.body.Tenant as SesTenant | undefined)?.SendingStatus);
  if (status) {
    await cli
      .service()
      .request("POST", `/admin/bindings/${binding.id}/status`, { ses_status: status });
  }
  return status;
}

/** Stops the tenant in core7send first, so nothing more is claimed, then in SES. */
export async function tenantPause(cli: Cli, tenantId: string): Promise<void> {
  const service = cli.service();
  await service.request("PATCH", `/admin/tenants/${tenantId}`, { paused: true });
  cli.line(`Paused tenant ${tenantId} in core7send. Its mail stays queued.`);
  const view = await service.request<TenantView>("GET", `/admin/tenants/${tenantId}`);
  if (!view.binding) return;
  sharedTenantNote(cli, view.binding, "Pausing");
  await cli.sesOk("UpdateReputationEntityCustomerManagedStatus", () =>
    cli
      .ses()
      .updateReputationEntityCustomerManagedStatus(view.binding?.ses_tenant_arn ?? "", "DISABLED"),
  );
  const status = await reportStatus(cli, view.binding);
  cli.line(`Paused its SES tenant; SES reports ${status ?? "an unknown status"}.`);
}

interface StatusRecord {
  Status?: string;
  Cause?: string;
}

/**
 * Resumes the tenant. If SES paused it after reputation findings, the operator must say so with
 * --reinstate after reviewing them: core7send never quietly overrides SES's protection. If AWS
 * itself has disabled the tenant, only AWS can lift it.
 */
export async function tenantResume(
  cli: Cli,
  tenantId: string,
  options: { reinstate: boolean },
): Promise<void> {
  const service = cli.service();
  const view = await service.request<TenantView>("GET", `/admin/tenants/${tenantId}`);
  const binding = view.binding;
  if (binding) {
    const ses = cli.ses();
    const entity = await cli.sesOk("GetReputationEntity", () =>
      ses.getReputationEntity(binding.ses_tenant_arn),
    );
    const record = (entity.body.ReputationEntity ?? {}) as {
      AwsSesManagedStatus?: StatusRecord;
      CustomerManagedStatus?: StatusRecord;
      ReputationImpact?: string;
      SendingStatusAggregate?: string;
    };
    const sesDisabled = record.AwsSesManagedStatus?.Status === "DISABLED";
    const pausedByFindings =
      !sesDisabled &&
      record.SendingStatusAggregate === "DISABLED" &&
      record.CustomerManagedStatus?.Status !== "DISABLED";
    const findings = record.ReputationImpact !== undefined && record.ReputationImpact !== null;

    if (sesDisabled) {
      cli.line(
        `AWS has disabled this SES tenant (${record.AwsSesManagedStatus?.Cause ?? "no cause given"}). ` +
          "Only AWS can re-enable it; see the case in the AWS Support Center. Its mail stays held.",
      );
      cli.exitCode = 2;
      return;
    } else if ((pausedByFindings || findings) && !options.reinstate) {
      cli.line(
        `SES reports ${record.ReputationImpact ?? "active"} reputation findings for this tenant. ` +
          "Review them (c7send tenant show), fix the cause, then re-run with --reinstate.",
      );
      cli.exitCode = 2;
      return;
    } else {
      const next = pausedByFindings || findings ? "REINSTATED" : "ENABLED";
      sharedTenantNote(cli, binding, "Resuming");
      await cli.sesOk("UpdateReputationEntityCustomerManagedStatus", () =>
        ses.updateReputationEntityCustomerManagedStatus(binding.ses_tenant_arn, next),
      );
      cli.line(`Set the SES tenant's status to ${next}.`);
    }
  }
  await service.request("PATCH", `/admin/tenants/${tenantId}`, { paused: false });
  cli.line(`Resumed tenant ${tenantId} in core7send; any configuration hold is cleared.`);
  if (binding) {
    const status = await reportStatus(cli, binding);
    cli.line(`SES reports ${status ?? "an unknown status"}.`);
  }
}

/** Sets a tenant's reputation policy now, or applies every planned change that is due. */
export async function tenantPolicy(
  cli: Cli,
  target: { tenantId: string; policy: ReputationPolicy } | { due: true },
): Promise<void> {
  const service = cli.service();
  let changes: Array<{ binding: BindingView; policy: ReputationPolicy }>;
  if ("due" in target) {
    const { tenants } = await service.request<{ tenants: TenantView[] }>("GET", "/admin/tenants");
    const now = cli.deps.now();
    changes = tenants.flatMap((t) =>
      t.binding?.policy_next &&
      t.binding.policy_next_at &&
      Date.parse(t.binding.policy_next_at) <= now
        ? [{ binding: t.binding, policy: t.binding.policy_next as ReputationPolicy }]
        : [],
    );
    if (changes.length === 0) cli.line("No policy changes are due.");
  } else {
    const { binding } = await boundTenant(cli, target.tenantId);
    changes = [{ binding, policy: target.policy }];
  }
  for (const { binding, policy } of changes) {
    const arn = parseTenantArn(binding.ses_tenant_arn);
    if (!arn) throw new CliError(`Unexpected tenant ARN ${binding.ses_tenant_arn}`);
    await cli.sesOk("UpdateReputationEntityPolicy", () =>
      cli
        .ses()
        .updateReputationEntityPolicy(
          binding.ses_tenant_arn,
          reputationPolicyArn(arn.region, policy, arn.partition),
        ),
    );
    await service.request("PATCH", `/admin/bindings/${binding.id}`, {
      reputation_policy: policy,
      policy_next: null,
      policy_next_at: null,
    });
    cli.line(`Tenant ${binding.tenant_id}: reputation policy is now ${policy}.`);
  }
}

/**
 * Associates another resource with the tenant's SES tenant, such as a configuration set a
 * client's existing site already sends with. An identity that is another client's is refused
 * before anything is written (see ownership.ts).
 */
export async function tenantAssociate(
  cli: Cli,
  tenantId: string,
  resource: { configurationSet?: string; identity?: string },
): Promise<void> {
  const { view, binding } = await boundTenant(cli, tenantId);
  const arn = parseTenantArn(binding.ses_tenant_arn);
  if (!arn) throw new CliError(`Unexpected tenant ARN ${binding.ses_tenant_arn}`);
  const resourceArn = resource.configurationSet
    ? sesResourceArn(arn, "configuration-set", resource.configurationSet)
    : resource.identity
      ? sesResourceArn(arn, "identity", resource.identity)
      : null;
  if (!resourceArn) throw new CliError("Name a --configuration-set or an --identity");
  if (resource.identity && !resource.configurationSet) {
    await refuseForeignIdentity(cli, {
      identity: resource.identity,
      tenant: view,
      identityArn: resourceArn,
    });
  }
  cli.line(`Associating ${resourceArn} with ${view.name}'s SES tenant ${binding.ses_tenant_name}.`);
  const response = await cli.sesOk(
    "CreateTenantResourceAssociation",
    () => cli.ses().createTenantResourceAssociation(binding.ses_tenant_name, resourceArn),
    ["AlreadyExistsException"],
  );
  cli.line(
    response.errorType === "AlreadyExistsException"
      ? `${resourceArn} was already associated.`
      : `Associated ${resourceArn} with ${binding.ses_tenant_name}.`,
  );
}

export async function tenantList(cli: Cli): Promise<void> {
  const result = await cli.service().request<{ tenants: TenantView[] }>("GET", "/admin/tenants");
  cli.print(result, () =>
    cli.table(
      result.tenants.map((t) => ({
        id: t.id,
        name: t.name,
        paused: t.paused ? "yes" : "",
        ses_status: t.binding?.ses_status ?? (t.binding ? "?" : "unbound"),
        hold: t.binding?.hold_reason ?? "",
        policy: t.binding
          ? `${t.binding.reputation_policy}${t.binding.policy_next ? ` -> ${t.binding.policy_next} ${t.binding.policy_next_at?.slice(0, 10)}` : ""}`
          : "",
        suppression: t.binding?.suppression_scope ?? "",
      })),
      ["id", "name", "paused", "ses_status", "hold", "policy", "suppression"],
    ),
  );
}

/** The Worker's view of a tenant and, with AWS credentials, SES's reputation view of it. */
export async function tenantShow(cli: Cli, tenantId: string): Promise<void> {
  const view = await cli.service().request<TenantView>("GET", `/admin/tenants/${tenantId}`);
  let reputation: unknown = null;
  if (cli.hasAws() && view.binding) {
    const arn = view.binding.ses_tenant_arn;
    const entity = await cli.sesCall(() => cli.ses().getReputationEntity(arn));
    reputation = entity.status === 200 ? (entity.body.ReputationEntity ?? null) : null;
  }
  cli.print({ ...view, ses_reputation: reputation });
  if (reputation) {
    cli.line(
      "Findings are listed in the SES console under Tenants, and by `aws sesv2 list-recommendations`.",
    );
  }
}
