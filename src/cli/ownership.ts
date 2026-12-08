/**
 * Whose an identity is, checked before the CLI associates it with a client's SES tenant.
 *
 * An identity associated with two SES tenants can be sent from as either, and core7send's own
 * check (a domain belongs to one project) can't see a domain it has never registered. Project and
 * tenant ids are opaque, so one pasted into the wrong command would otherwise hand a client's
 * domain to another client. Both `domain add` and `tenant associate --identity` therefore refuse,
 * before any SES write, when:
 *
 * - core7send has the domain, or a parent or subdomain of it, registered to another tenant's
 *   project (SES lets a domain identity cover its subdomains), or the same domain to another
 *   project; or
 * - SES has the identity associated with an SES tenant core7send has bound to another core7send
 *   tenant, whatever its name (an adopted one keeps its own), even if that binding was retired: SES
 *   keeps a retired SES tenant's associations. An SES tenant is matched by its account, region and
 *   id, so one deleted and made again under the same name is a different one; or
 * - SES has it associated with any other `ten_*` SES tenant but the target's own: that namespace is
 *   core7send's, so an unbound one is a tenant whose bind didn't finish.
 *
 * An association with an SES tenant no core7send tenant was ever bound to is only reported: the
 * migration keeps clients' older tenants until they are retired or adopted.
 *
 * SES documents every field of these lists as optional. A list or entry that can't say which SES
 * tenant or resource it is about is no evidence that nothing is there, so it stops the command.
 *
 * Adopting an SES tenant is refused, likewise, when an identity already associated with it is
 * registered in core7send to another client.
 */
import { isGeneratedTenantName, isSesTenantName } from "../shared/ses-tenants.ts";
import { type BindingView, type Cli, CliError, type TenantView } from "./context.ts";

export interface IdentityTarget {
  /** A domain, or an email address identity. */
  identity: string;
  /** The tenant the identity is about to be associated with. */
  tenant: TenantView;
  /** For `domain add`: the project the domain is about to be registered to. */
  projectId?: string;
  /** The identity's ARN, when SES's associations can be checked; null skips that check. */
  identityArn: string | null;
}

function label(tenants: Map<string, TenantView>, id: string): string {
  const tenant = tenants.get(id);
  return tenant ? `${tenant.name} (${id})` : `the core7send tenant ${id}`;
}

function related(a: string, b: string): boolean {
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/** An SES tenant's key: its id is unique only within an account and region. */
function sesTenantKey(account: string, region: string, id: string): string {
  return `${account}/${region}/${id}`;
}

interface Registrations {
  tenants: Map<string, TenantView>;
  /** The core7send tenant each in-use SES tenant name is bound to. */
  bySesName: Map<string, TenantView>;
  /** Every binding core7send has recorded, retired ones included, by its SES tenant's key. */
  bySesTenant: Map<string, BindingView>;
  projectTenant: Map<string, string>;
  domains: Array<{ name: string; project_id: string }>;
}

async function registrations(cli: Cli): Promise<Registrations> {
  const service = cli.service();
  const [{ tenants }, { bindings }, { projects }, knownDomains] = await Promise.all([
    service.request<{ tenants: TenantView[] }>("GET", "/admin/tenants"),
    service.request<{ bindings: BindingView[] }>("GET", "/admin/bindings"),
    service.request<{ projects: Array<{ id: string; tenant_id: string }> }>(
      "GET",
      "/admin/projects",
    ),
    service.request<{
      domains: Array<{ name: string; project_id: string }>;
      reservations?: Array<{ name: string; project_id: string }>;
    }>("GET", "/admin/domains"),
  ]);
  return {
    tenants: new Map(tenants.map((t) => [t.id, t])),
    bySesName: new Map(
      tenants.flatMap((t) => (t.binding ? [[t.binding.ses_tenant_name, t] as const] : [])),
    ),
    bySesTenant: new Map(
      bindings.map((b) => [sesTenantKey(b.aws_account_id, b.region, b.ses_tenant_id), b]),
    ),
    projectTenant: new Map(projects.map((p) => [p.id, p.tenant_id])),
    domains: [...knownDomains.domains, ...(knownDomains.reservations ?? [])],
  };
}

/**
 * One page of an SES list: its entries, each an object, and the next page's token. A missing list,
 * one that isn't an array, an entry that isn't an object, or a token that isn't a string stops
 * the command through `fail`.
 */
export function listPage(
  body: Record<string, unknown>,
  list: string,
  fail: (what: string) => CliError,
): { entries: Array<Record<string, unknown>>; next: string | undefined } {
  const entries = body[list];
  if (!Array.isArray(entries)) throw fail(`has no ${list} list`);
  for (const entry of entries) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw fail(`has an entry in ${list} that isn't an object`);
    }
  }
  const next = body.NextToken;
  if (next !== undefined && next !== null && typeof next !== "string") {
    throw fail("has a NextToken that isn't a string");
  }
  return { entries: entries as Array<Record<string, unknown>>, next: next || undefined };
}

function absent(value: unknown): boolean {
  return value === undefined || value === null;
}

/** A registered domain that covers `domain` and belongs to another tenant than `tenantId`. */
function registeredElsewhere(
  known: Registrations,
  domain: string,
  tenantId: string | null,
): { name: string; projectId: string; owner: string | undefined } | null {
  for (const registered of known.domains) {
    const name = registered.name.toLowerCase();
    if (!related(name, domain)) continue;
    const owner = known.projectTenant.get(registered.project_id);
    if (owner !== tenantId) return { name, projectId: registered.project_id, owner };
  }
  return null;
}

function domainOf(identity: string): string {
  const lower = identity.toLowerCase();
  return lower.includes("@") ? (lower.split("@").pop() ?? lower) : lower;
}

/** Every SES tenant SES has the identity associated with, read whole before anything is decided. */
async function associations(
  cli: Cli,
  identity: string,
  arn: string,
): Promise<Array<{ name: string; id: string }>> {
  const fail = (what: string) =>
    new CliError(`SES's ListResourceTenants reply for ${identity} ${what}. Nothing was changed.`);
  const ses = cli.ses();
  const found: Array<{ name: string; id: string }> = [];
  let nextToken: string | undefined;
  do {
    const token = nextToken;
    const page = await cli.sesOk("ListResourceTenants", () => ses.listResourceTenants(arn, token), [
      "NotFoundException",
    ]);
    if (page.errorType === "NotFoundException") return [];
    const { entries, next } = listPage(page.body, "ResourceTenants", fail);
    for (const entry of entries) {
      const name = entry.TenantName;
      const id = entry.TenantId;
      if (typeof name !== "string" || !isSesTenantName(name)) {
        throw fail("has an association without its SES tenant's name");
      }
      if (typeof id !== "string" || id === "") {
        throw fail(`has an association with ${name} without its SES tenant id`);
      }
      if (!absent(entry.ResourceArn) && entry.ResourceArn !== arn) {
        throw fail("has an association of another resource");
      }
      found.push({ name, id });
    }
    nextToken = next;
  } while (nextToken);
  return found;
}

/** Throws CliError if the identity is another client's. Makes only reads. */
export async function refuseForeignIdentity(cli: Cli, target: IdentityTarget): Promise<void> {
  const known = await registrations(cli);
  const own = `${target.tenant.name} (${target.tenant.id})`;
  const domain = domainOf(target.identity);

  const elsewhere = registeredElsewhere(known, domain, target.tenant.id);
  if (elsewhere) {
    throw new CliError(
      `${elsewhere.name} is registered in core7send to ${elsewhere.owner ? label(known.tenants, elsewhere.owner) : "an unknown tenant"}, ` +
        `project ${elsewhere.projectId}, not to ${own}. Check the id you gave; nothing was changed.`,
    );
  }
  if (target.projectId) {
    const sameTenant = known.domains.find(
      (d) => d.name.toLowerCase() === domain && d.project_id !== target.projectId,
    );
    if (sameTenant) {
      throw new CliError(
        `${domain} is already registered to ${own}'s project ${sameTenant.project_id}, not ` +
          `${target.projectId}. Nothing was changed.`,
      );
    }
  }

  const binding = target.tenant.binding;
  if (!target.identityArn || !binding) return;
  const foreign = (name: string, whose: string) =>
    new CliError(
      `SES has ${target.identity} associated with the SES tenant ${name} of ${whose}, not ${own}. ` +
        "Check the id you gave; nothing was changed.",
    );
  for (const { name, id } of await associations(cli, target.identity, target.identityArn)) {
    const recorded = known.bySesTenant.get(
      sesTenantKey(binding.aws_account_id, binding.region, id),
    );
    if (recorded) {
      if (recorded.ses_tenant_name !== name) {
        throw new CliError(
          `SES's ListResourceTenants reply for ${target.identity} names the SES tenant ${id} ` +
            `${name}, which core7send bound as ${recorded.ses_tenant_name}. Nothing was changed.`,
        );
      }
      if (recorded.tenant_id !== target.tenant.id) {
        const whose = label(known.tenants, recorded.tenant_id);
        throw foreign(name, recorded.retired_at ? `${whose}, whose binding was retired` : whose);
      }
      if (recorded.retired_at) {
        cli.line(
          `Note: SES also has ${target.identity} associated with ${name}, this tenant's SES tenant until its binding was retired.`,
        );
      }
      continue;
    }
    if (name === binding.ses_tenant_name) {
      throw new CliError(
        `SES's tenant ${name} is now ${id}, not the bound ${binding.ses_tenant_id}: it was deleted ` +
          "and made again. Nothing was changed; see docs/TENANTS.md, Known limits.",
      );
    }
    if (isGeneratedTenantName(name)) throw foreign(name, label(known.tenants, name));
    cli.line(
      `Note: SES also has ${target.identity} associated with the SES tenant ${name}, which no core7send tenant is bound to.`,
    );
  }
}

/**
 * For `domain remove`: the SES tenants SES has the identity associated with, split into the
 * tenant's own (any of its bindings, retired ones included, matched by account, region and SES
 * tenant id) and everyone else's, which are named. Makes only reads; a reply that names a bound
 * SES tenant under another name stops the command, as it does above.
 */
export async function identityAssociations(
  cli: Cli,
  target: { identity: string; identityArn: string; tenantId: string; binding: BindingView },
): Promise<{ own: string[]; others: string[] }> {
  const { aws_account_id: account, region } = target.binding;
  const known = await registrations(cli);
  const own: string[] = [];
  const others: string[] = [];
  for (const { name, id } of await associations(cli, target.identity, target.identityArn)) {
    const recorded = known.bySesTenant.get(sesTenantKey(account, region, id));
    if (recorded && recorded.ses_tenant_name !== name) {
      throw new CliError(
        `SES's ListResourceTenants reply for ${target.identity} names the SES tenant ${id} ` +
          `${name}, which core7send bound as ${recorded.ses_tenant_name}. Nothing was changed.`,
      );
    }
    if (recorded?.tenant_id === target.tenantId) own.push(name);
    else if (recorded) others.push(`${name} of ${label(known.tenants, recorded.tenant_id)}`);
    else others.push(`${name}, which no core7send tenant is bound to`);
  }
  return { own, others };
}

/**
 * Throws CliError if an SES tenant about to be adopted is bound to another core7send tenant, or has
 * an identity associated that core7send has registered to another client. `tenantId` is null for
 * a tenant `tenant create --adopt` hasn't created yet. Makes only reads; the Worker's binding check
 * that follows refuses an SES tenant a retired binding holds.
 */
export async function refuseForeignAdoption(
  cli: Cli,
  target: { sesTenantName: string; tenantId: string | null; identities: string[] },
): Promise<void> {
  const known = await registrations(cli);
  const boundTo = known.bySesName.get(target.sesTenantName);
  if (boundTo && boundTo.id !== target.tenantId) {
    throw new CliError(
      `The SES tenant ${target.sesTenantName} is already bound to ${boundTo.name} (${boundTo.id}). ` +
        "An SES tenant sends for one core7send tenant; nothing was changed.",
    );
  }
  for (const identity of target.identities) {
    const elsewhere = registeredElsewhere(known, domainOf(identity), target.tenantId);
    if (elsewhere) {
      throw new CliError(
        `The SES tenant ${target.sesTenantName} has ${identity} associated, and core7send has ` +
          `${elsewhere.name} registered to ${elsewhere.owner ? label(known.tenants, elsewhere.owner) : "an unknown tenant"}. ` +
          "Adopting it would let one client send as another's domain; nothing was changed.",
      );
    }
  }
}
