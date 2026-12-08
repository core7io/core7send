/**
 * Suppression commands for the migration and for leaving.
 *
 * SES's account-level list doesn't record which client caused an entry, so every entry is copied
 * into every tenant: into core7send's list for the tenant and into the SES tenant's own list.
 * Only then does the tenant switch to TENANT scope, when SES stops checking the account list for
 * it. The SES tenant's own list, which an adopted tenant arrives with, goes into core7send's list
 * too. The copy is resumable by construction: each run lists both SES lists and puts only what the
 * tenant's list lacks, one call at a time at about one a second. SES entries are only added,
 * never changed or removed. Addresses are never printed.
 */
import type { SesResponse } from "../providers/ses.ts";
import { type BindingView, type Cli, CliError, type TenantView } from "./context.ts";

interface Suppressed {
  EmailAddress: string;
  Reason: "BOUNCE" | "COMPLAINT";
}

async function listAll(cli: Cli, tenantName?: string): Promise<Suppressed[]> {
  const ses = cli.ses();
  const entries: Suppressed[] = [];
  let token: string | undefined;
  do {
    const page: SesResponse = await cli.sesOk("ListSuppressedDestinations", () =>
      ses.listSuppressedDestinations({
        ...(tenantName ? { tenantName } : {}),
        ...(token ? { nextToken: token } : {}),
      }),
    );
    const items = (page.body.SuppressedDestinationSummaries ?? []) as Suppressed[];
    entries.push(...items.filter((e) => e.Reason === "BOUNCE" || e.Reason === "COMPLAINT"));
    token =
      typeof page.body.NextToken === "string" && page.body.NextToken
        ? page.body.NextToken
        : undefined;
  } while (token);
  return entries;
}

async function bound(cli: Cli, tenantId: string): Promise<BindingView> {
  const view = await cli.service().request<TenantView>("GET", `/admin/tenants/${tenantId}`);
  if (!view.binding) {
    throw new CliError(
      `Tenant ${tenantId} has no SES tenant yet. Run: c7send tenant bind ${tenantId}`,
    );
  }
  return view.binding;
}

/** Account entries that the tenant's SES list lacks. SES compares addresses case-sensitively. */
async function missingFromTenant(cli: Cli, binding: BindingView) {
  const account = await listAll(cli);
  const own = await listAll(cli, binding.ses_tenant_name);
  const tenant = new Set(own.map((e) => e.EmailAddress));
  return {
    account,
    own,
    missing: account.filter((e) => !tenant.has(e.EmailAddress)),
    tenantCount: tenant.size,
  };
}

/** Imports SES entries into core7send's list for the tenant, 500 a request. Returns how many were new. */
async function importInto(
  cli: Cli,
  tenantId: string,
  source: "ses_account" | "ses_tenant",
  entries: Suppressed[],
): Promise<number> {
  let inserted = 0;
  for (let i = 0; i < entries.length; i += 500) {
    const batch = entries.slice(i, i + 500).map((e) => ({
      address: e.EmailAddress,
      reason: e.Reason === "COMPLAINT" ? "complaint" : "bounce",
    }));
    const result = await cli
      .service()
      .request<{ inserted: number }>("POST", `/admin/tenants/${tenantId}/suppressions/import`, {
        source,
        entries: batch,
      });
    inserted += result.inserted;
  }
  return inserted;
}

function duration(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  return minutes < 90 ? `${minutes} min` : `${(minutes / 60).toFixed(1)} h`;
}

export async function suppressionsCopy(
  cli: Cli,
  tenantId: string,
  options: { yes: boolean },
): Promise<void> {
  const binding = await bound(cli, tenantId);
  const { account, own, missing, tenantCount } = await missingFromTenant(cli, binding);
  cli.line(
    `Account list: ${account.length}. Tenant ${binding.ses_tenant_name}'s list: ${tenantCount}. To copy: ${missing.length} (about ${duration(missing.length * 1100)}).`,
  );
  if (!options.yes) {
    cli.line(
      "Dry run: nothing was changed. Re-run with --yes to copy, and to import both lists into core7send's list for the tenant.",
    );
    return;
  }

  // core7send's own list for the tenant first: it applies at acceptance at once. The tenant's own
  // SES list too, so suppressions an adopted tenant arrived with apply in core7send as well.
  const fromAccount = await importInto(cli, tenantId, "ses_account", account);
  const fromTenant = await importInto(cli, tenantId, "ses_tenant", own);
  cli.line(
    `core7send's list for the tenant gained ${fromAccount + fromTenant} entries (${fromAccount} from the account list, ${fromTenant} from the tenant's own).`,
  );

  const ses = cli.ses();
  let copied = 0;
  for (const entry of missing) {
    const response = await cli.sesCall(() =>
      ses.putSuppressedDestination({
        address: entry.EmailAddress,
        reason: entry.Reason,
        tenantName: binding.ses_tenant_name,
      }),
    );
    if (response.status < 200 || response.status >= 300) {
      throw new CliError(
        `SES PutSuppressedDestination failed (HTTP ${response.status} ${response.errorType ?? ""}) after ${copied} of ${missing.length}. Re-run to resume; entries already copied are skipped.`,
      );
    }
    copied++;
    if (copied % 100 === 0) cli.line(`Copied ${copied} of ${missing.length}.`);
  }

  const after = await missingFromTenant(cli, binding);
  if (after.missing.length === 0) {
    cli.line(
      `Complete: all ${after.account.length} account entries are in the tenant's list (${after.tenantCount} entries). The tenant can switch to TENANT scope.`,
    );
  } else {
    cli.line(`${after.missing.length} entries are still missing. Re-run to copy them.`);
    cli.exitCode = 2;
  }
}

/**
 * Switches a tenant between the account's suppression list and its own. TENANT scope is refused
 * until the copy is complete, since SES then stops checking the account list for the tenant.
 */
export async function suppressionScope(
  cli: Cli,
  tenantId: string,
  scope: "TENANT" | "ACCOUNT",
  options: { yes: boolean },
): Promise<void> {
  const binding = await bound(cli, tenantId);
  if (scope === "TENANT") {
    const { missing, account } = await missingFromTenant(cli, binding);
    if (missing.length > 0) {
      throw new CliError(
        `${missing.length} of ${account.length} account entries are not in the tenant's list yet. Run c7send suppressions copy --tenant ${tenantId} --yes first.`,
      );
    }
    cli.line(`The tenant's list holds every account entry (${account.length}).`);
  }
  if (!options.yes) {
    cli.line(`Dry run: re-run with --yes to set the suppression scope to ${scope}.`);
    return;
  }
  await cli.sesOk("PutTenantSuppressionAttributes", () =>
    cli
      .ses()
      .putTenantSuppressionAttributes(binding.ses_tenant_name, scope, ["BOUNCE", "COMPLAINT"]),
  );
  await cli
    .service()
    .request("PATCH", `/admin/bindings/${binding.id}`, { suppression_scope: scope });
  cli.line(
    `Tenant ${tenantId} now uses ${scope === "TENANT" ? "its own" : "the account's"} suppression list.`,
  );
}

/**
 * Writes a tenant's suppressions to a new file readable only by the operator: core7send's list
 * and, with --include-ses, the SES tenant's own list, which SES deletes with the tenant.
 */
export async function suppressionsExport(
  cli: Cli,
  tenantId: string,
  options: { out: string; includeSes: boolean },
): Promise<void> {
  const service = cli.service();
  const view = await service.request<TenantView>("GET", `/admin/tenants/${tenantId}`);
  const merged = new Map<string, { address: string; reasons: Set<string>; sources: Set<string> }>();
  const add = (address: string, reason: string, source: string) => {
    const key = address.toLowerCase();
    const entry = merged.get(key) ?? { address, reasons: new Set(), sources: new Set() };
    entry.reasons.add(reason.toLowerCase());
    entry.sources.add(source);
    merged.set(key, entry);
  };

  let after = "";
  for (;;) {
    const page = await service.request<{
      suppressions: Array<{ address: string; reason: string }>;
      next: string | null;
    }>(
      "GET",
      `/admin/tenants/${tenantId}/suppressions?after=${encodeURIComponent(after)}&limit=1000`,
    );
    for (const s of page.suppressions) add(s.address, s.reason, "core7send");
    if (!page.next) break;
    after = page.next;
  }
  if (options.includeSes) {
    if (!view.binding) throw new CliError("The tenant has no SES tenant to export from");
    for (const e of await listAll(cli, view.binding.ses_tenant_name)) {
      add(e.EmailAddress, e.Reason, "ses_tenant");
    }
  }

  const suppressions = [...merged.values()]
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0))
    .map((e) => ({ address: e.address, reasons: [...e.reasons], sources: [...e.sources] }));
  const document = {
    tenant_id: tenantId,
    tenant_name: view.name,
    exported_at: new Date(cli.deps.now()).toISOString(),
    count: suppressions.length,
    suppressions,
  };
  await cli.deps.writeNewFile(options.out, `${JSON.stringify(document, null, 2)}\n`);
  cli.print({ tenant_id: tenantId, count: suppressions.length, file: options.out }, () =>
    cli.line(`Wrote ${suppressions.length} suppressions to ${options.out} (readable only by you).`),
  );
}
