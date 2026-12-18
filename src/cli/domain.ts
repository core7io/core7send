/**
 * `c7send domain add`: creates or adopts the SES identity, sets MAIL FROM, plans and applies DNS,
 * associates the identity with the project's SES tenant, and registers the domain.
 * `c7send domain remove`: the reverse, short of DNS, for a domain that never carried mail.
 */
import { CloudflareDns, type Zone } from "../dns/cloudflare.ts";
import {
  type DnsRecord,
  type DomainPlan,
  dmarcNames,
  type PlanStep,
  planDomain,
} from "../dns/plan.ts";
import { isValidDomain } from "../shared/address.ts";
import { parseTenantArn, sesResourceArn } from "../shared/ses-tenants.ts";
import { type BindingView, type Cli, CliError, type Service, type TenantView } from "./context.ts";
import { identityAssociations, refuseForeignIdentity } from "./ownership.ts";

export interface DomainAddOptions {
  project: string;
  mailFrom: string;
  dmarcRua?: string;
  yes: boolean;
  /** A sealed connection is confined to this exact zone. */
  zoneId?: string;
  /**
   * A connection grant to approve the domain for once it is registered: the operator's explicit
   * choice. A workspace can never approve a domain for itself.
   */
  grant?: string;
}
export interface DomainAddResult {
  plan: DomainPlan;
  mailFromDomain: string;
  status?: string;
  /** The grant the registered domain was approved for, with --grant. */
  grant?: string;
  approval?: "unconfirmed";
}

function describeStep(step: PlanStep): string {
  const r = step.record;
  const value = r.type === "MX" ? `${r.priority} ${r.content}` : r.content;
  const mark = step.action === "create" ? "+" : step.action === "exists" ? "=" : "!";
  let text = `  ${mark} ${r.type.padEnd(5)} ${r.name}  ${value}`;
  if (step.action === "conflict") {
    text += `\n      conflict: ${step.reason}; existing: ${step.existing.map((e) => `${e.type} ${e.content}`).join(", ")}`;
  }
  return text;
}

/** The tenant a project belongs to, with the binding it sends through. */
async function projectTenant(service: Service, projectId: string): Promise<TenantView> {
  const { projects } = await service.request<{
    projects: Array<{ id: string; tenant_id: string }>;
  }>("GET", "/admin/projects");
  const project = projects.find((p) => p.id === projectId);
  if (!project) throw new CliError(`Unknown project ${projectId}`);
  return service.request<TenantView>("GET", `/admin/tenants/${project.tenant_id}`);
}

export async function domainAdd(
  cli: Cli,
  domainArg: string,
  options: DomainAddOptions,
): Promise<DomainAddResult> {
  const domain = domainArg.toLowerCase();
  if (!isValidDomain(domain)) throw new CliError(`${domainArg} is not a domain`);
  if (
    !isValidDomain(`${options.mailFrom}.${domain}`) ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(options.mailFrom)
  ) {
    throw new CliError("--mail-from must be one DNS label");
  }
  const ses = cli.ses();
  const service = options.yes || options.grant || cli.env("CORE7SEND_URL") ? cli.service() : null;

  // The grant is checked before anything changes, so a typo or a revoked grant stops the run.
  if (options.grant && service) {
    const grant = await service.request<{ id: string; label: string; state: string }>(
      "GET",
      `/admin/grants/${encodeURIComponent(options.grant)}`,
    );
    if (grant.state !== "active") {
      throw new CliError(`Grant ${grant.id} is ${grant.state}; it can't be given more domains`);
    }
    cli.line(`Once registered, ${domain} will be approved for grant ${grant.id} (${grant.label}).`);
  }

  // The project's tenant must be bound first: the identity is associated with its SES tenant.
  // Its name is shown, because a project id alone doesn't say whose domain this becomes.
  let tenant: TenantView | null = null;
  let binding: BindingView | null = null;
  if (service) {
    tenant = await projectTenant(service, options.project);
    binding = tenant.binding;
    cli.line(`Project ${options.project} belongs to ${tenant.name} (tenant ${tenant.id}).`);
    if (!binding && options.yes) {
      throw new CliError(
        "The project's tenant has no SES tenant yet. Run c7send tenant bind <tenant id> first.",
      );
    }
  }
  const tenantArn = binding ? parseTenantArn(binding.ses_tenant_arn) : null;
  if (binding && !tenantArn) throw new CliError(`Unexpected tenant ARN ${binding.ses_tenant_arn}`);
  const identityArn = tenantArn ? sesResourceArn(tenantArn, "identity", domain) : null;

  const account = await cli.sesOk("GetAccount", () => ses.getAccount());
  const a = account.body as { ProductionAccessEnabled?: boolean; SendingEnabled?: boolean };
  if (a.SendingEnabled === false) {
    throw new CliError(`SES sending is disabled in ${cli.region}; resolve that first`);
  }
  if (a.ProductionAccessEnabled === false) {
    cli.line(
      `Note: SES in ${cli.region} is in the sandbox and can only send to verified addresses.`,
    );
  }

  let identity = await cli.sesCall(() => ses.getEmailIdentity(domain));
  if (identity.status !== 200 && identity.status !== 404) {
    throw new CliError(
      `SES GetEmailIdentity failed: HTTP ${identity.status} ${identity.errorType ?? ""}`,
    );
  }
  // Before anything is written: the domain must not be another client's, in core7send or, for an
  // identity that already exists, in SES.
  if (tenant) {
    await refuseForeignIdentity(cli, {
      identity: domain,
      tenant,
      projectId: options.project,
      identityArn: identity.status === 200 ? identityArn : null,
    });
  }
  if (identity.status === 404 && options.yes) {
    await cli.sesOk("CreateEmailIdentity", () =>
      ses.createEmailIdentity({
        identity: domain,
        configurationSetName: cli.configurationSet,
        tags: [{ Key: "managed-by", Value: "core7send" }],
      }),
    );
    cli.line(`Created the SES identity ${domain} with 2048-bit Easy DKIM.`);
    identity = await cli.sesCall(() => ses.getEmailIdentity(domain));
  } else if (identity.status === 200) {
    cli.line(`Using the existing SES identity ${domain}.`);
  }

  const body =
    identity.status === 200
      ? (identity.body as {
          DkimAttributes?: { Tokens?: string[]; SigningAttributesOrigin?: string; Status?: string };
          MailFromAttributes?: { MailFromDomain?: string; MailFromDomainStatus?: string };
        })
      : null;
  if (body?.DkimAttributes?.SigningAttributesOrigin === "EXTERNAL") {
    cli.line("Note: this identity uses its own DKIM keys, so no DKIM records are planned.");
  }
  const tokens = body
    ? body.DkimAttributes?.SigningAttributesOrigin === "EXTERNAL"
      ? []
      : (body.DkimAttributes?.Tokens ?? [])
    : null;
  const existingMailFrom = body?.MailFromAttributes?.MailFromDomain || null;
  const mailFromDomain = existingMailFrom ?? `${options.mailFrom}.${domain}`;
  if (!isValidDomain(mailFromDomain) || !mailFromDomain.endsWith(`.${domain}`)) {
    throw new CliError(
      "The identity's MAIL FROM domain is outside the sending domain; review it before proceeding",
    );
  }
  if (existingMailFrom && existingMailFrom !== `${options.mailFrom}.${domain}`) {
    cli.line(`Note: keeping the identity's existing MAIL FROM domain ${existingMailFrom}.`);
  }

  const token = cli.env("CLOUDFLARE_API_TOKEN");
  const cf = token ? new CloudflareDns(token, cli.deps.fetch) : null;
  let zone: Zone | null = null;
  if (cf) {
    zone = options.zoneId ? await cf.getZone(options.zoneId) : await cf.findZone(domain);
    if (zone && options.zoneId && domain !== zone.name && !domain.endsWith(`.${zone.name}`)) {
      throw new CliError("The domain is outside the connected DNS zone");
    }
    if (!zone)
      cli.line(`No Cloudflare zone found for ${domain} with this token; DNS will be printed.`);
  }
  const inZone = (name: string) => !!zone && (name === zone.name || name.endsWith(`.${zone.name}`));
  if (zone && !inZone(mailFromDomain)) {
    throw new CliError("The identity's MAIL FROM domain is outside the connected DNS zone");
  }
  // DMARC is planned only when the whole chain can be read in this zone; a parent above it, or
  // no zone at all, leaves DMARC out rather than risk weakening a policy core7send can't see.
  const chain = dmarcNames(domain);
  const dmarcVisible = chain.every((name) => inZone(name.slice("_dmarc.".length)));
  const planInput = {
    domain,
    mailFromDomain,
    region: cli.region,
    dkimTokens: tokens,
    dmarcNames: cf && zone && dmarcVisible ? chain : null,
    existing: new Map<string, DnsRecord[]>(),
    // Without a zone to read, what SES has verified is known to be published.
    verified: {
      dkim: !zone && body?.DkimAttributes?.Status === "SUCCESS",
      mailFrom:
        !zone && !!existingMailFrom && body?.MailFromAttributes?.MailFromDomainStatus === "SUCCESS",
    },
    ...(options.dmarcRua ? { dmarcRua: options.dmarcRua } : {}),
  };
  if (cf && zone) {
    const names = new Set([
      ...(tokens ?? []).map((t) => `${t}._domainkey.${domain}`),
      mailFromDomain,
      ...(planInput.dmarcNames ?? []),
    ]);
    for (const name of names) {
      planInput.existing.set(name.toLowerCase(), await cf.listRecords(zone.id, name));
    }
  }
  const plan: DomainPlan = planDomain(planInput);

  cli.line(`\nDNS for ${domain}${zone ? ` (Cloudflare zone ${zone.name})` : " (manual)"}:`);
  if (tokens === null) cli.line("  + CNAME  3 DKIM records, known once the SES identity exists");
  for (const step of plan.steps) cli.line(describeStep(step));
  cli.line(
    plan.dmarc.state === "exists"
      ? `  DMARC already published at ${plan.dmarc.name}, kept as it is: ${plan.dmarc.existing}`
      : plan.dmarc.state === "planned"
        ? `  DMARC will be created at ${plan.dmarc.name} in monitoring mode (p=none)`
        : "  DMARC is not planned: core7send can't read the _dmarc records of this domain and every parent. Keep any policy they have; add one only if none of them has one.",
  );
  cli.line(
    tenant && binding
      ? `\nThe identity will be associated with ${tenant.name}'s SES tenant ${binding.ses_tenant_name}.`
      : "\nThe identity will be associated with the project's SES tenant.",
  );

  if (!options.yes || !service || !binding || !identityArn) {
    cli.line(
      "\nDry run: nothing was changed. Re-run with --yes to create or adopt the SES identity, set MAIL FROM, apply DNS, associate the identity with the tenant, and register the domain.",
    );
    return { plan, mailFromDomain };
  }

  if (plan.conflicts > 0) {
    cli.line(`${plan.conflicts} conflicting DNS record(s); resolve them and re-run.`);
    cli.exitCode = 2;
    return { plan, mailFromDomain };
  }

  if (!existingMailFrom) {
    await cli.sesOk("PutEmailIdentityMailFromAttributes", () =>
      ses.putEmailIdentityMailFrom(domain, mailFromDomain),
    );
    cli.line(`Set the MAIL FROM domain to ${mailFromDomain}.`);
  }

  if (cf && zone) {
    let created = 0;
    for (const step of plan.steps) {
      if (step.action !== "create") continue;
      await cf.createRecord(zone.id, step.record, `core7send ${domain} ${step.record.purpose}`);
      created++;
    }
    cli.line(`Created ${created} DNS record(s) in ${zone.name}.`);
  } else if (plan.steps.some((s) => s.action === "create")) {
    cli.line(
      "\nAdd the records marked + at your DNS host. core7send checks verification every few minutes.",
    );
  }

  // Associating an identity doesn't re-verify it or change its DNS.
  const associated = await cli.sesOk(
    "CreateTenantResourceAssociation",
    () => ses.createTenantResourceAssociation(binding.ses_tenant_name, identityArn),
    ["AlreadyExistsException"],
  );
  cli.line(
    associated.errorType === "AlreadyExistsException"
      ? `The identity was already associated with ${binding.ses_tenant_name}.`
      : `Associated the identity with ${binding.ses_tenant_name}.`,
  );

  const registered = await service.request<{ status: string }>("POST", "/admin/domains", {
    project_id: options.project,
    name: domain,
    mail_from_domain: mailFromDomain,
    associated: true,
  });
  cli.line(`Registered ${domain} with core7send (status ${registered.status}).`);
  try {
    const checked = await service.request<{ status: string; dkim_status: string | null }>(
      "POST",
      `/admin/domains/${encodeURIComponent(domain)}/check`,
    );
    cli.line(
      `Verification: ${checked.status} (DKIM ${checked.dkim_status ?? "unknown"}). DNS can take a while to propagate.`,
    );
  } catch (error) {
    cli.line(`Verification check skipped: ${(error as Error).message}`);
  }
  if (options.grant) {
    try {
      await service.request("POST", `/admin/grants/${encodeURIComponent(options.grant)}/domains`, {
        domains: [domain],
      });
    } catch {
      cli.line(`Registered ${domain}. Check grant ${options.grant} before retrying approval.`);
      cli.exitCode = 1;
      return { plan, mailFromDomain, status: registered.status, approval: "unconfirmed" };
    }
    cli.line(
      `Approved ${domain} for grant ${options.grant}: its workspace sees it, ready once verified.`,
    );
    return { plan, mailFromDomain, status: registered.status, grant: options.grant };
  }
  return { plan, mailFromDomain, status: registered.status };
}

/** What `GET /admin/domains/:name/removal` answers; see src/core/domains.ts `domainRemoval`. */
interface RemovalView {
  domain: {
    name: string;
    project_id: string;
    mail_from_domain: string;
    status: string;
    association_binding_id: string | null;
  };
  tenant_id: string;
  operations: Array<{ id: string; state: string }>;
  refusals: Array<{ code: string; message: string }>;
}

export interface DomainRemoveResult {
  removed: boolean;
  /** The SES tenants the identity was (or, in a dry run, would be) disassociated from. */
  disassociated: string[];
  /** `to_delete`: a dry run's plan. */
  identity: "absent" | "kept" | "to_delete" | "deleted" | "delete_failed";
}

/**
 * Removes a domain from core7send, the reverse of `domain add` for one that never carried mail:
 * disassociates its identity from the tenant's own SES tenants, removes core7send's record, and
 * deletes the identity only when core7send created it and SES never verified it. Never touches
 * DNS. The Worker's refusals (mail, tokens limited to it, provisioning in flight) are read first,
 * so a refused removal changes nothing.
 */
export async function domainRemove(
  cli: Cli,
  domainArg: string,
  options: { yes: boolean },
): Promise<DomainRemoveResult> {
  const domain = domainArg.toLowerCase();
  if (!isValidDomain(domain)) throw new CliError(`${domainArg} is not a domain`);
  const service = cli.service();
  const path = `/admin/domains/${encodeURIComponent(domain)}`;
  const removal = await service.request<RemovalView>("GET", `${path}/removal`);
  const tenant = await service.request<TenantView>("GET", `/admin/tenants/${removal.tenant_id}`);
  cli.line(
    `${domain} is registered to project ${removal.domain.project_id} of ${tenant.name} ` +
      `(tenant ${tenant.id}), status ${removal.domain.status}.`,
  );
  if (removal.refusals.length > 0) {
    throw new CliError(
      `Refusing to remove ${domain}: ${removal.refusals.map((r) => r.message).join(" ")} ` +
        "Nothing was changed.",
    );
  }
  if (removal.operations.length > 0) {
    cli.line(
      `Its finished provisioning operation(s) ${removal.operations.map((o) => o.id).join(", ")} ` +
        "go with it, so the name is free again.",
    );
  }

  const ses = cli.ses();
  const identity = await cli.sesCall(() => ses.getEmailIdentity(domain));
  if (identity.status !== 200 && identity.status !== 404) {
    throw new CliError(
      `SES GetEmailIdentity failed: HTTP ${identity.status} ${identity.errorType ?? ""}`,
    );
  }
  let own: string[] = [];
  let identityArn: string | null = null;
  let deleteIdentity = false;
  let plan: DomainPlan | null = null;
  if (identity.status === 404) {
    cli.line(`SES has no identity ${domain}.`);
  } else {
    // The identity's ARN comes from one of the tenant's bindings: the one the domain was
    // associated through, else the one in use, else a retired one.
    const { bindings } = await service.request<{ bindings: BindingView[] }>(
      "GET",
      "/admin/bindings",
    );
    const mine = bindings.filter((b) => b.tenant_id === tenant.id);
    const binding =
      mine.find((b) => b.id === removal.domain.association_binding_id) ??
      mine.find((b) => !b.retired_at) ??
      mine[0] ??
      null;
    const tenantArn = binding ? parseTenantArn(binding.ses_tenant_arn) : null;
    if (binding && !tenantArn) {
      throw new CliError(`Unexpected tenant ARN ${binding.ses_tenant_arn}`);
    }
    identityArn = tenantArn ? sesResourceArn(tenantArn, "identity", domain) : null;
    let others: string[] = [];
    if (binding && identityArn) {
      ({ own, others } = await identityAssociations(cli, {
        identity: domain,
        identityArn,
        tenantId: tenant.id,
        binding,
      }));
    }
    for (const name of own) {
      cli.line(`The identity will be disassociated from ${tenant.name}'s SES tenant ${name}.`);
    }
    for (const other of others) {
      cli.line(`SES also has it associated with the SES tenant ${other}; that stays.`);
    }

    const body = identity.body as {
      Tags?: Array<{ Key?: string; Value?: string }>;
      VerifiedForSendingStatus?: boolean;
      VerificationStatus?: string;
      DkimAttributes?: { Tokens?: string[]; SigningAttributesOrigin?: string; Status?: string };
      MailFromAttributes?: { MailFromDomain?: string };
    };
    const created =
      Array.isArray(body.Tags) &&
      body.Tags.some((t) => t?.Key === "managed-by" && t.Value === "core7send");
    // Anything short of SES saying it isn't verified counts as verified.
    const verified =
      body.VerifiedForSendingStatus !== false ||
      body.VerificationStatus === "SUCCESS" ||
      body.DkimAttributes?.Status === "SUCCESS";
    const kept = [
      ...(verified ? ["SES has verified it"] : []),
      ...(created ? [] : ["core7send didn't create it (it was adopted)"]),
      ...(others.length > 0 ? ["another SES tenant still has it"] : []),
      ...(binding ? [] : ["the tenant has no SES tenant to read its associations through"]),
    ];
    deleteIdentity = kept.length === 0;
    if (deleteIdentity) {
      cli.line(
        `The SES identity ${domain} will be deleted: core7send created it and SES never verified it.`,
      );
      // Without the identity, its DKIM and MAIL FROM records serve nothing.
      plan = planDomain({
        domain,
        mailFromDomain: body.MailFromAttributes?.MailFromDomain || removal.domain.mail_from_domain,
        region: cli.region,
        dkimTokens:
          body.DkimAttributes?.SigningAttributesOrigin === "EXTERNAL"
            ? []
            : (body.DkimAttributes?.Tokens ?? []),
        dmarcNames: null,
        existing: new Map(),
      });
    } else {
      cli.line(`The SES identity ${domain} stays in SES: ${kept.join("; ")}.`);
    }
  }
  if (plan) {
    cli.line(
      "\nDNS is never changed by this command. Once the identity is deleted, the owner may delete these records if nothing else uses them:",
    );
    for (const step of plan.steps) {
      const r = step.record;
      cli.line(
        `  - ${r.type.padEnd(5)} ${r.name}  ${r.type === "MX" ? `${r.priority} ` : ""}${r.content}`,
      );
    }
  }

  if (!options.yes) {
    cli.line(
      "\nDry run: nothing was changed. Re-run with --yes to disassociate the identity, remove the domain from core7send" +
        `${deleteIdentity ? ", and delete the SES identity" : ""}.`,
    );
    return {
      removed: false,
      disassociated: own,
      identity: identity.status === 404 ? "absent" : deleteIdentity ? "to_delete" : "kept",
    };
  }

  // SES first, so a failure here leaves the record to run the command again with.
  cli.line();
  for (const name of own) {
    await cli.sesOk(
      "DeleteTenantResourceAssociation",
      () => ses.deleteTenantResourceAssociation(name, identityArn as string),
      ["NotFoundException"],
    );
    cli.line(`Disassociated the identity from ${name}.`);
  }
  await service.request("DELETE", path);
  cli.line(`Removed ${domain} from core7send.`);
  if (!deleteIdentity) {
    return {
      removed: true,
      disassociated: own,
      identity: identity.status === 404 ? "absent" : "kept",
    };
  }
  // Last, once nothing in core7send can send from it. A failure leaves only an unused identity.
  const deleted = await cli.sesCall(() => ses.deleteEmailIdentity(domain));
  if ((deleted.status >= 200 && deleted.status < 300) || deleted.status === 404) {
    cli.line(`Deleted the SES identity ${domain}.`);
    return { removed: true, disassociated: own, identity: "deleted" };
  }
  cli.line(
    `SES didn't delete the identity ${domain}: HTTP ${deleted.status} ${deleted.errorType ?? ""}. ` +
      "It is unused now; delete it in SES when you can.",
  );
  cli.exitCode = 1;
  return { removed: true, disassociated: own, identity: "delete_failed" };
}
