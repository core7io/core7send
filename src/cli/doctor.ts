/**
 * `c7send doctor`: health checks, then a read-only inventory of the SES account for the
 * migration's step 0. It only reads. Every SES call is paced at about one a second.
 */
import { CloudflareDns } from "../dns/cloudflare.ts";
import type { SesResponse } from "../providers/ses.ts";
import type { Cli, TenantView } from "./context.ts";

export interface IdentityRow {
  identity: string;
  type: string;
  verified: boolean | null;
  dkim: string;
  mail_from: string;
  default_configuration_set: string | null;
  ses_tenants: string[];
  client: string | null;
  mapped_by: "core7send" | "ses_tenant" | "map_file" | null;
}

export interface Inventory {
  region: string;
  account: {
    production_access: boolean | null;
    sending_enabled: boolean | null;
    enforcement_status: string | null;
    max_24_hour_send: number | null;
    max_send_rate: number | null;
    suppressed_reasons: string[];
  } | null;
  identities: IdentityRow[];
  configuration_sets: Array<{ name: string; event_destinations: string[] }>;
  tenants: Array<{ name: string; arn: string | null; resources: number }>;
  suppression_list: { total: number; bounce: number; complaint: number };
  unmapped: string[];
}

async function pages<T>(
  cli: Cli,
  what: string,
  fetchPage: (token?: string) => Promise<SesResponse>,
  key: string,
): Promise<T[]> {
  const items: T[] = [];
  let token: string | undefined;
  do {
    const page = await cli.sesOk(what, () => fetchPage(token));
    items.push(...((page.body[key] as T[] | undefined) ?? []));
    token =
      typeof page.body.NextToken === "string" && page.body.NextToken
        ? page.body.NextToken
        : undefined;
  } while (token);
  return items;
}

/** Maps a domain, or an address's domain, to a client from a map of domains to client names. */
function fromMap(map: Record<string, string>, identity: string): string | null {
  let domain = identity.includes("@") ? identity.slice(identity.lastIndexOf("@") + 1) : identity;
  domain = domain.toLowerCase();
  while (domain.includes(".")) {
    const client = map[domain];
    if (client) return client;
    domain = domain.slice(domain.indexOf(".") + 1);
  }
  return null;
}

export async function inventory(cli: Cli, map: Record<string, string>): Promise<Inventory> {
  const ses = cli.ses();

  const accountResponse = await cli.sesCall(() => ses.getAccount());
  const a = accountResponse.body as {
    ProductionAccessEnabled?: boolean;
    SendingEnabled?: boolean;
    EnforcementStatus?: string;
    SendQuota?: { Max24HourSend?: number; MaxSendRate?: number };
    SuppressionAttributes?: { SuppressedReasons?: string[] };
  };
  const account =
    accountResponse.status === 200
      ? {
          production_access: a.ProductionAccessEnabled ?? null,
          sending_enabled: a.SendingEnabled ?? null,
          enforcement_status: a.EnforcementStatus ?? null,
          max_24_hour_send: a.SendQuota?.Max24HourSend ?? null,
          max_send_rate: a.SendQuota?.MaxSendRate ?? null,
          suppressed_reasons: a.SuppressionAttributes?.SuppressedReasons ?? [],
        }
      : null;

  // SES tenants and what each is associated with.
  const tenantInfos = await pages<{ TenantName: string; TenantArn?: string }>(
    cli,
    "ListTenants",
    (t) => ses.listTenants(t),
    "Tenants",
  );
  const identityTenants = new Map<string, string[]>();
  const tenants: Inventory["tenants"] = [];
  for (const tenant of tenantInfos) {
    const resources = await pages<{ ResourceArn: string }>(
      cli,
      "ListTenantResources",
      (t) => ses.listTenantResources(tenant.TenantName, t),
      "TenantResources",
    );
    tenants.push({
      name: tenant.TenantName,
      arn: tenant.TenantArn ?? null,
      resources: resources.length,
    });
    for (const r of resources) {
      const match = /:identity\/(.+)$/.exec(r.ResourceArn);
      if (!match?.[1]) continue;
      const name = match[1].toLowerCase();
      identityTenants.set(name, [...(identityTenants.get(name) ?? []), tenant.TenantName]);
    }
  }

  // What core7send already knows: registered domains and tenant names.
  const core7send = new Map<string, string>();
  const tenantNames = new Map<string, string>();
  if (cli.env("CORE7SEND_URL")) {
    const service = cli.service();
    const [{ domains }, { projects }, { tenants: known }] = await Promise.all([
      service.request<{ domains: Array<{ name: string; project_id: string }> }>(
        "GET",
        "/admin/domains",
      ),
      service.request<{ projects: Array<{ id: string; tenant_id: string }> }>(
        "GET",
        "/admin/projects",
      ),
      service.request<{ tenants: TenantView[] }>("GET", "/admin/tenants"),
    ]);
    for (const t of known) tenantNames.set(t.id, t.name);
    const projectTenant = new Map(projects.map((p) => [p.id, p.tenant_id]));
    for (const d of domains) {
      const tenantId = projectTenant.get(d.project_id);
      if (tenantId) core7send.set(d.name, tenantNames.get(tenantId) ?? tenantId);
    }
  }

  const listed = await pages<{ IdentityName: string; IdentityType?: string }>(
    cli,
    "ListEmailIdentities",
    (t) => ses.listEmailIdentities(t),
    "EmailIdentities",
  );
  const identities: IdentityRow[] = [];
  for (const item of listed) {
    const name = item.IdentityName;
    const detail = await cli.sesCall(() => ses.getEmailIdentity(name));
    const body = detail.body as {
      IdentityType?: string;
      VerifiedForSendingStatus?: boolean;
      ConfigurationSetName?: string;
      DkimAttributes?: { SigningAttributesOrigin?: string; Status?: string };
      MailFromAttributes?: { MailFromDomain?: string; MailFromDomainStatus?: string };
    };
    const sesTenants = identityTenants.get(name.toLowerCase()) ?? [];
    let client: string | null = core7send.get(name.toLowerCase()) ?? null;
    let mappedBy: IdentityRow["mapped_by"] = client ? "core7send" : null;
    if (!client && sesTenants.length > 0) {
      const first = sesTenants[0] as string;
      client = tenantNames.get(first) ?? first;
      mappedBy = "ses_tenant";
    }
    if (!client) {
      client = fromMap(map, name);
      mappedBy = client ? "map_file" : null;
    }
    identities.push({
      identity: name,
      type: body.IdentityType ?? item.IdentityType ?? "?",
      verified: detail.status === 200 ? (body.VerifiedForSendingStatus ?? false) : null,
      dkim:
        detail.status === 200
          ? `${body.DkimAttributes?.SigningAttributesOrigin ?? "none"} ${body.DkimAttributes?.Status ?? ""}`.trim()
          : `unreadable (${detail.errorType ?? detail.status})`,
      mail_from: body.MailFromAttributes?.MailFromDomain
        ? `${body.MailFromAttributes.MailFromDomain} ${body.MailFromAttributes.MailFromDomainStatus ?? ""}`.trim()
        : "default (amazonses.com)",
      default_configuration_set: body.ConfigurationSetName ?? null,
      ses_tenants: sesTenants,
      client,
      mapped_by: mappedBy,
    });
  }

  const setNames = await pages<string>(
    cli,
    "ListConfigurationSets",
    (t) => ses.listConfigurationSets(t),
    "ConfigurationSets",
  );
  const configurationSets: Inventory["configuration_sets"] = [];
  for (const name of setNames) {
    const response = await cli.sesCall(() => ses.getConfigurationSetEventDestinations(name));
    const destinations = (response.body.EventDestinations ?? []) as Array<{
      Name?: string;
      Enabled?: boolean;
      MatchingEventTypes?: string[];
      EventBridgeDestination?: unknown;
      SnsDestination?: unknown;
      CloudWatchDestination?: unknown;
      KinesisFirehoseDestination?: unknown;
      PinpointDestination?: unknown;
    }>;
    configurationSets.push({
      name,
      event_destinations: destinations.map((d) => {
        const kind = d.EventBridgeDestination
          ? "eventbridge"
          : d.SnsDestination
            ? "sns"
            : d.CloudWatchDestination
              ? "cloudwatch"
              : d.KinesisFirehoseDestination
                ? "firehose"
                : d.PinpointDestination
                  ? "pinpoint"
                  : "other";
        return `${d.Name ?? "?"}: ${kind}${d.Enabled === false ? " (disabled)" : ""} [${(d.MatchingEventTypes ?? []).join(",")}]`;
      }),
    });
  }

  // Counts only. The addresses themselves are never printed.
  const suppressed = await pages<{ Reason?: string }>(
    cli,
    "ListSuppressedDestinations",
    (t) => ses.listSuppressedDestinations(t ? { nextToken: t } : {}),
    "SuppressedDestinationSummaries",
  );
  const suppressionList = {
    total: suppressed.length,
    bounce: suppressed.filter((s) => s.Reason === "BOUNCE").length,
    complaint: suppressed.filter((s) => s.Reason === "COMPLAINT").length,
  };

  return {
    region: cli.region,
    account,
    identities,
    configuration_sets: configurationSets,
    tenants,
    suppression_list: suppressionList,
    unmapped: identities.filter((i) => i.client === null).map((i) => i.identity),
  };
}

export async function doctor(
  cli: Cli,
  options: { quick: boolean; mapFile?: string },
): Promise<void> {
  let failures = 0;
  const check = (ok: boolean | null, label: string, detail = "") => {
    const mark = ok === null ? "-" : ok ? "ok" : "!!";
    if (ok === false) failures++;
    cli.line(`${mark.padEnd(3)}${label}${detail ? `: ${detail}` : ""}`);
  };

  if (cli.hasAws()) {
    const ses = cli.ses();
    const account = await cli.sesCall(() => ses.getAccount());
    if (account.status === 200) {
      const a = account.body as {
        ProductionAccessEnabled?: boolean;
        SendingEnabled?: boolean;
        EnforcementStatus?: string;
        SendQuota?: { Max24HourSend?: number; MaxSendRate?: number; SentLast24Hours?: number };
      };
      check(true, `SES account in ${cli.region}`);
      check(
        a.ProductionAccessEnabled === true,
        "Production access",
        a.ProductionAccessEnabled ? "yes" : "no, the account is in the sandbox",
      );
      check(a.SendingEnabled === true, "Sending enabled", String(a.SendingEnabled));
      check(
        a.EnforcementStatus === "HEALTHY",
        "Enforcement status",
        a.EnforcementStatus ?? "unknown",
      );
      const q = a.SendQuota ?? {};
      check(
        null,
        "Quota",
        `${q.SentLast24Hours ?? "?"} of ${q.Max24HourSend ?? "?"} per 24 h, ${q.MaxSendRate ?? "?"} per second`,
      );
    } else {
      check(false, "SES account", `HTTP ${account.status} ${account.errorType ?? ""}`);
    }
    const set = await cli.sesCall(() => ses.getConfigurationSet(cli.configurationSet));
    check(
      set.status === 200,
      `Configuration set ${cli.configurationSet}`,
      set.status === 200 ? "found" : "missing; deploy infra/aws/bootstrap.yaml",
    );
    const options = (set.body.SuppressionOptions ?? null) as { SuppressionScope?: string } | null;
    if (options?.SuppressionScope) {
      check(
        false,
        "Configuration set suppression",
        `scope ${options.SuppressionScope} overrides every tenant's; remove it`,
      );
    }
  } else {
    check(null, "AWS", "credentials not set; skipped");
  }

  const token = cli.env("CLOUDFLARE_API_TOKEN");
  if (token) {
    try {
      const status = await new CloudflareDns(token, cli.deps.fetch).verifyToken();
      check(status.status === "active", "Cloudflare token", status.status);
    } catch (error) {
      check(false, "Cloudflare token", (error as Error).message);
    }
  } else {
    check(null, "Cloudflare", "CLOUDFLARE_API_TOKEN not set; DNS will be printed for manual entry");
  }

  if (cli.env("CORE7SEND_URL")) {
    const service = cli.service();
    const health = await service.health();
    check(true, "Service reachable", `delivery mode ${health.delivery_mode}`);
    const overview = await service.request<{
      ses_configured: boolean;
      uncertain_total: number;
      tenants?: { total: number; unbound: number; held: number; paused: number };
      open_alerts?: number;
    }>("GET", "/admin/overview");
    check(overview.ses_configured, "Service has SES credentials");
    check(overview.uncertain_total === 0, "Uncertain messages", String(overview.uncertain_total));
    if (overview.tenants) {
      const t = overview.tenants;
      check(
        t.unbound === 0,
        "Tenants bound to SES tenants",
        `${t.total - t.unbound} of ${t.total}`,
      );
      check(t.held === 0, "Held tenants", String(t.held));
      check(null, "Paused tenants", String(t.paused));
    }
    check(
      (overview.open_alerts ?? 0) === 0,
      "Open alerts",
      `${overview.open_alerts ?? 0}; see c7send alerts`,
    );
    const { tenants } = await service.request<{ tenants: TenantView[] }>("GET", "/admin/tenants");
    for (const tenant of tenants) {
      const b = tenant.binding;
      if (b?.policy_next && b.policy_next_at && Date.parse(b.policy_next_at) <= cli.deps.now()) {
        check(
          false,
          `Policy change due for ${tenant.name}`,
          `${b.reputation_policy} -> ${b.policy_next}; run c7send tenant policy --due`,
        );
      }
    }
  } else {
    check(null, "Service", "CORE7SEND_URL not set; skipped");
  }

  if (!options.quick && cli.hasAws()) {
    const map = options.mapFile
      ? (JSON.parse(await cli.deps.readFile(options.mapFile)) as Record<string, string>)
      : {};
    cli.line("\nReading the SES account (read-only, about one call a second)...");
    const result = await inventory(cli, map);
    cli.print(result, () => renderInventory(cli, result));
  }
  if (failures > 0) cli.exitCode = 1;
}

function renderInventory(cli: Cli, inv: Inventory): void {
  cli.line(`\nIdentities in ${inv.region} (${inv.identities.length}):`);
  cli.table(
    inv.identities.map((i) => ({
      identity: i.identity,
      type: i.type,
      verified: i.verified === null ? "?" : i.verified ? "yes" : "no",
      dkim: i.dkim,
      mail_from: i.mail_from,
      default_config_set: i.default_configuration_set ?? "",
      ses_tenant: i.ses_tenants.join(","),
      client: i.client ?? "(unmapped)",
    })),
    [
      "identity",
      "type",
      "verified",
      "dkim",
      "mail_from",
      "default_config_set",
      "ses_tenant",
      "client",
    ],
  );
  cli.line(`\nConfiguration sets (${inv.configuration_sets.length}):`);
  cli.table(
    inv.configuration_sets.map((c) => ({
      name: c.name,
      event_destinations: c.event_destinations.join("; ") || "(none)",
    })),
    ["name", "event_destinations"],
  );
  cli.line(`\nSES tenants (${inv.tenants.length}):`);
  cli.table(
    inv.tenants.map((t) => ({ name: t.name, resources: t.resources })),
    ["name", "resources"],
  );
  const s = inv.suppression_list;
  cli.line(
    `\nAccount suppression list: ${s.total} addresses (${s.bounce} bounces, ${s.complaint} complaints).`,
  );
  if (inv.unmapped.length > 0) {
    cli.line(
      `\n${inv.unmapped.length} identities are not mapped to a client. Write a JSON file of domain to client name, such as {"example.com": "Client A"}, and re-run with --map <file>.`,
    );
  }
}
