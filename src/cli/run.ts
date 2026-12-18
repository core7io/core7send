/** Parses the command line and runs one command. */
import { parseArgs } from "node:util";
import { REPUTATION_POLICIES, type ReputationPolicy } from "../shared/ses-tenants.ts";
import { Cli, type CliDeps, CliError } from "./context.ts";
import { doctor } from "./doctor.ts";
import { domainAdd, domainRemove } from "./domain.ts";
import { suppressionScope, suppressionsCopy, suppressionsExport } from "./suppressions.ts";
import {
  DEFAULT_BIND,
  tenantAssociate,
  tenantBind,
  tenantCreate,
  tenantList,
  tenantPause,
  tenantPolicy,
  tenantResume,
  tenantShow,
} from "./tenant.ts";

export const HELP = `c7send: operate a core7send deployment

Environment:
  CORE7SEND_URL            The Worker's URL, e.g. https://core7send.example.workers.dev
  CORE7SEND_ADMIN_TOKEN    The Worker's ADMIN_TOKEN secret
  CORE7SEND_ACCESS_CLIENT_ID, CORE7SEND_ACCESS_CLIENT_SECRET
                           A Cloudflare Access service token, when /admin is behind Access
  AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN, AWS_REGION (default us-east-1)
                           Provisioning credentials (for doctor, tenant and domain commands)
  SES_CONFIGURATION_SET    The bootstrap stack's configuration set (default core7send)
  CLOUDFLARE_API_TOKEN     Zone DNS edit token (optional; without it, DNS is printed for you)

Every SES call is paced at about one a second.

Commands:
  doctor [--quick] [--map <file>]            Health checks, then a read-only SES inventory
  overview                                   Message, domain, tenant, and webhook counts
  tenant create <name> [--policy <p>] [--observe-days <n>] | [--adopt <ses-tenant>]
                                             A core7send tenant and its SES tenant
  tenant bind <tenant-id> [--policy <p>] [--observe-days <n>] | [--adopt <ses-tenant>]
                                             Create the SES tenant of an existing tenant
                                             --adopt: bind an existing SES tenant by its name,
                                             keeping its policy, suppression scope and status
  tenant list | tenant show <tenant-id>
  tenant pause <tenant-id> | tenant resume <tenant-id> [--reinstate]
  tenant policy <tenant-id> <none|standard|strict> | tenant policy --due
  tenant associate <tenant-id> (--configuration-set <name> | --identity <name>)
  tenant suppression-scope <tenant-id> <tenant|account> [--yes]
                                             TENANT only once the copy below is complete
  project create <name> --tenant <id> [--daily-limit <n>]
  project list [--tenant <id>]
  project pause <id> | project resume <id>
  project limit <id> <n>
  project webhook <id> <https-url|none> [--rotate]
  project screen <id> <off|observe|hold>     The content screen for mail marked visitor_content
  project screen-resume <id> [--release-held]
                                             Resume screened mail the volume breaker paused
  token create --project <id> [--label <text>] [--test] [--scopes <s,...>] [--domains <d,...>]
               [--daily-limit <n>] [--expires-in <n>d|h|m | --expires-at <iso time>]
                                             Scopes: messages:send, messages:read, domains:read
                                             (default all three); domains: the project's (default all)
  token list --project <id> | token revoke <token-id>
  grant create --label <text> --domains <d,...> [--test] [--site-daily-limit <n>]
               [--expires-in <n>d|h|m | --expires-at <iso time>] [--origin <https-origin>]
                                             A workspace connection for exact domains; it may
                                             list them and issue send-only site tokens on them
  grant list | grant show <grant-id>
  grant approve <grant-id> --domains <d,...>
  grant unapprove <grant-id> --domains <d,...> --site-tokens <revoke|keep>
  grant revoke <grant-id> --site-tokens <revoke|keep>
                                             Final; revoke or keep the site tokens it issued
  domain add <domain> --project <id> [--mail-from <label>] [--dmarc-rua <mailto:...>]
             [--grant <grant-id>] [--yes]
                                             --grant: approve it for that workspace once registered
  domain remove <domain> [--yes]             Only a domain that never carried mail; DNS is untouched
  domain list [--project <id>] | domain check <domain>
  messages list [--project <id>] [--state <state>] [--limit <n>]
  messages show <id> | messages captured [--project <id>]
  messages requeue <id> [--confirm-possible-duplicate]
  messages release <id>                      Send a held message after all
  suppressions list --tenant <id>
  suppressions add <address> --tenant <id> | suppressions remove <address> --tenant <id>
  suppressions copy --tenant <id> [--yes]    SES's account list into the tenant's lists; resumable
  suppressions export --tenant <id> --out <file> [--include-ses]
                                             A new file readable only by you
  alerts [--all] | alerts resolve <id>
  run-scheduled                              Run the every-minute task now

New SES tenants start on the None reputation policy for 7 days, then Standard is due
(the owner's default); an adopted one keeps its own. Add --json to print raw responses.`;

function policyArg(value: string | undefined): ReputationPolicy {
  if (!value || !REPUTATION_POLICIES.includes(value as ReputationPolicy)) {
    throw new CliError("The policy is none, standard or strict");
  }
  return value as ReputationPolicy;
}

interface TokenView {
  id: string;
  mode: string;
  state: string;
  scopes: string[];
  allowed_domains: string[] | null;
  daily_limit: number | null;
  expires_at: string | null;
}

function list(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function wholeNumber(value: string, flag: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new CliError(`${flag} is a whole number above 0`);
  return n;
}

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** The expiry as an ISO time, from --expires-in (such as 30d) or --expires-at. */
function expiry(expiresIn: string | undefined, expiresAt: string | undefined, now: number) {
  if (expiresIn && expiresAt) throw new CliError("Give --expires-in or --expires-at, not both");
  if (expiresAt) {
    const at = Date.parse(expiresAt);
    if (Number.isNaN(at))
      throw new CliError("--expires-at is an ISO time, such as 2026-12-31T00:00Z");
    return new Date(at).toISOString();
  }
  if (!expiresIn) return undefined;
  const match = /^(\d+)([mhd])$/.exec(expiresIn);
  const amount = Number(match?.[1]);
  if (!match || amount < 1) throw new CliError("--expires-in is like 90m, 12h or 30d");
  return new Date(now + amount * (UNIT_MS[match[2] as string] as number)).toISOString();
}

interface GrantView {
  id: string;
  label: string;
  origin: string;
  state: string;
  mode: string;
  site_daily_limit: number | null;
  expires_at: string | null;
  domains: Array<{ name: string; project_id: string; in_place: boolean }>;
  active_site_tokens: number;
}

function siteTokenFate(value: string | undefined): "revoke" | "keep" {
  if (value !== "revoke" && value !== "keep") {
    throw new CliError(
      "--site-tokens is required: revoke (stop every site token the grant issued for it) or " +
        "keep (sites keep sending until their tokens are revoked)",
    );
  }
  return value;
}

function describeGrant(cli: Cli, grant: GrantView): void {
  cli.line(`Grant ${grant.id} (${grant.label}): ${grant.state}, ${grant.mode} site tokens`);
  cli.line(`  Origin: ${grant.origin}`);
  cli.line(
    `  Site tokens: messages:send only; ${
      grant.site_daily_limit ? `at most ${grant.site_daily_limit} a day each` : "no token cap"
    }; ${grant.active_site_tokens} active`,
  );
  if (grant.expires_at)
    cli.line(
      `  Workspace access expires ${grant.expires_at}. Site tokens keep working until revoked.`,
    );
  for (const d of grant.domains) {
    cli.line(`  ${d.name} (project ${d.project_id})${d.in_place ? "" : " - moved; unusable"}`);
  }
}

function grantsOf(token: TokenView): string {
  const parts = [
    token.scopes.join(" "),
    token.allowed_domains ? `from ${token.allowed_domains.join(", ")}` : "from any project domain",
    token.daily_limit ? `at most ${token.daily_limit} a day` : "no token cap",
    token.expires_at ? `until ${token.expires_at}` : "no expiry",
  ];
  return parts.join("; ");
}

/** Runs one command line. Returns the process exit code. */
export async function run(argv: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      tenant: { type: "string" },
      project: { type: "string" },
      label: { type: "string" },
      test: { type: "boolean" },
      state: { type: "string" },
      limit: { type: "string" },
      "daily-limit": { type: "string" },
      "mail-from": { type: "string" },
      "dmarc-rua": { type: "string" },
      yes: { type: "boolean" },
      rotate: { type: "boolean" },
      "confirm-possible-duplicate": { type: "boolean" },
      "release-held": { type: "boolean" },
      policy: { type: "string" },
      "observe-days": { type: "string" },
      adopt: { type: "string" },
      reinstate: { type: "boolean" },
      due: { type: "boolean" },
      "configuration-set": { type: "string" },
      identity: { type: "string" },
      quick: { type: "boolean" },
      map: { type: "string" },
      all: { type: "boolean" },
      out: { type: "string" },
      "include-ses": { type: "boolean" },
      scopes: { type: "string" },
      domains: { type: "string" },
      "expires-in": { type: "string" },
      "expires-at": { type: "string" },
      origin: { type: "string" },
      "site-tokens": { type: "string" },
      "site-daily-limit": { type: "string" },
      grant: { type: "string" },
    },
  });
  const cli = new Cli(deps, values.json ?? false);
  const [group, command, ...args] = positionals;
  if (values.help || !group) {
    deps.out(HELP);
    return 0;
  }
  const need = (value: string | undefined, what: string): string => {
    if (!value) throw new CliError(`${what} is required`);
    return value;
  };
  const q = (params: Record<string, string | undefined>) => {
    const entries = Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined);
    return entries.length > 0 ? `?${new URLSearchParams(entries)}` : "";
  };
  const bindOptions = () => {
    if (values.adopt !== undefined) {
      if (values.policy !== undefined || values["observe-days"] !== undefined) {
        throw new CliError(
          "--adopt keeps the SES tenant's own policy; change it afterwards with c7send tenant policy",
        );
      }
      return { ...DEFAULT_BIND, adopt: values.adopt };
    }
    const days =
      values["observe-days"] === undefined
        ? DEFAULT_BIND.observeDays
        : Number(values["observe-days"]);
    if (!Number.isInteger(days) || days < 0 || days > 90) {
      throw new CliError("--observe-days is a whole number of days from 0 to 90");
    }
    return {
      policy: values.policy === undefined ? DEFAULT_BIND.policy : policyArg(values.policy),
      observeDays: days,
    };
  };

  switch (`${group} ${command ?? ""}`.trim()) {
    case "doctor":
      await doctor(cli, {
        quick: values.quick ?? false,
        ...(values.map ? { mapFile: values.map } : {}),
      });
      break;
    case "overview":
      cli.print(await cli.service().request("GET", "/admin/overview"));
      break;
    case "run-scheduled":
      cli.print(await cli.service().request("POST", "/admin/run-scheduled"));
      break;

    case "tenant create":
      await tenantCreate(cli, need(args.join(" "), "name"), bindOptions());
      break;
    case "tenant bind":
      await tenantBind(cli, need(args[0], "tenant id"), bindOptions());
      break;
    case "tenant list":
      await tenantList(cli);
      break;
    case "tenant show":
      await tenantShow(cli, need(args[0], "tenant id"));
      break;
    case "tenant pause":
      await tenantPause(cli, need(args[0], "tenant id"));
      break;
    case "tenant resume":
      await tenantResume(cli, need(args[0], "tenant id"), { reinstate: values.reinstate ?? false });
      break;
    case "tenant policy":
      await tenantPolicy(
        cli,
        values.due
          ? { due: true }
          : { tenantId: need(args[0], "tenant id"), policy: policyArg(args[1]) },
      );
      break;
    case "tenant associate": {
      const resource: { configurationSet?: string; identity?: string } = {};
      if (values["configuration-set"]) resource.configurationSet = values["configuration-set"];
      if (values.identity) resource.identity = values.identity;
      await tenantAssociate(cli, need(args[0], "tenant id"), resource);
      break;
    }

    case "tenant suppression-scope": {
      const scope = need(args[1], "scope").toUpperCase();
      if (scope !== "TENANT" && scope !== "ACCOUNT")
        throw new CliError("The scope is tenant or account");
      await suppressionScope(cli, need(args[0], "tenant id"), scope, { yes: values.yes ?? false });
      break;
    }

    case "project create": {
      const body: Record<string, unknown> = {
        tenant_id: need(values.tenant, "--tenant"),
        name: need(args.join(" "), "name"),
      };
      if (values["daily-limit"]) body.daily_limit = Number(values["daily-limit"]);
      const result = await cli.service().request<{ id: string }>("POST", "/admin/projects", body);
      cli.print(result, () => cli.line(`Created project ${result.id}`));
      break;
    }
    case "project list": {
      const result = await cli
        .service()
        .request<{ projects: Array<Record<string, unknown>> }>(
          "GET",
          `/admin/projects${q({ tenant_id: values.tenant })}`,
        );
      cli.print(result, () =>
        cli.table(result.projects, [
          "id",
          "tenant_id",
          "name",
          "daily_limit",
          "paused",
          "content_screen",
          "screen_paused_at",
          "webhook_url",
        ]),
      );
      break;
    }
    case "project pause":
    case "project resume": {
      const id = need(args[0], "project id");
      const result = await cli.service().request("PATCH", `/admin/projects/${id}`, {
        paused: command === "pause",
      });
      cli.print(result, () =>
        cli.line(`Project ${id} ${command === "pause" ? "paused" : "resumed"}`),
      );
      break;
    }
    case "project limit": {
      const id = need(args[0], "project id");
      const result = await cli.service().request("PATCH", `/admin/projects/${id}`, {
        daily_limit: Number(need(args[1], "limit")),
      });
      cli.print(result, () => cli.line(`Project ${id} limit set to ${args[1]} per 24 hours`));
      break;
    }
    case "project webhook": {
      const id = need(args[0], "project id");
      const url = need(args[1], "URL or none");
      const result = await cli
        .service()
        .request<{ webhook_secret: string | null }>("PATCH", `/admin/projects/${id}`, {
          webhook_url: url === "none" ? null : url,
          ...(values.rotate ? { rotate_webhook_secret: true } : {}),
        });
      cli.print(result, () => {
        cli.line(url === "none" ? "Webhook removed." : `Webhook set to ${url}.`);
        if (result.webhook_secret)
          cli.line(`Signing secret (shown once): ${result.webhook_secret}`);
      });
      break;
    }

    case "project screen": {
      const id = need(args[0], "project id");
      const mode = need(args[1], "off, observe or hold");
      if (mode !== "off" && mode !== "observe" && mode !== "hold") {
        throw new CliError("The screen is off, observe or hold");
      }
      const result = await cli
        .service()
        .request("PATCH", `/admin/projects/${id}`, { content_screen: mode });
      cli.print(result, () =>
        cli.line(
          mode === "off"
            ? `Project ${id}: mail marked visitor_content is sent unscreened.`
            : mode === "observe"
              ? `Project ${id}: mail marked visitor_content is screened and the verdict recorded; nothing is held.`
              : `Project ${id}: mail marked visitor_content judged spam is held, and a surge pauses it.`,
        ),
      );
      break;
    }
    case "project screen-resume": {
      const id = need(args[0], "project id");
      const result = await cli
        .service()
        .request<{ resumed: boolean; released: number }>(
          "POST",
          `/admin/projects/${id}/screen/resume`,
          { release_held: values["release-held"] ?? false },
        );
      cli.print(result, () => {
        cli.line(
          result.resumed
            ? `Project ${id}: screened mail resumed.`
            : `Project ${id}: screened mail wasn't paused.`,
        );
        if (values["release-held"]) {
          cli.line(`Released ${result.released} message(s) the pause held.`);
        } else {
          cli.line(
            "Mail the pause held stays held: release it with --release-held, or one by one with c7send messages release.",
          );
        }
      });
      break;
    }

    case "token create": {
      const body: Record<string, unknown> = {
        project_id: need(values.project, "--project"),
        label: values.label ?? "",
        mode: values.test ? "test" : "live",
      };
      if (values.scopes) body.scopes = list(values.scopes);
      if (values.domains) body.allowed_domains = list(values.domains);
      if (values["daily-limit"])
        body.daily_limit = wholeNumber(values["daily-limit"], "--daily-limit");
      const expiresAt = expiry(values["expires-in"], values["expires-at"], deps.now());
      if (expiresAt) body.expires_at = expiresAt;
      const result = await cli
        .service()
        .request<TokenView & { token: string }>("POST", "/admin/tokens", body);
      cli.print(result, () => {
        cli.line(`Created ${result.mode} token ${result.id}: ${grantsOf(result)}.`);
        cli.line("Store it now; it is not shown again:");
        cli.line(result.token);
      });
      break;
    }
    case "token list": {
      const result = await cli
        .service()
        .request<{ tokens: TokenView[] }>(
          "GET",
          `/admin/tokens${q({ project_id: need(values.project, "--project") })}`,
        );
      cli.print(result, () =>
        cli.table(
          result.tokens.map((t) => ({
            ...t,
            scopes: t.scopes.join(" "),
            domains: t.allowed_domains ? t.allowed_domains.join(" ") : "all",
            daily_limit: t.daily_limit ?? "none",
          })),
          [
            "id",
            "label",
            "mode",
            "state",
            "scopes",
            "domains",
            "daily_limit",
            "used_last_24h",
            "expires_at",
            "grant_id",
            "site_id",
          ],
        ),
      );
      break;
    }
    case "token revoke": {
      const id = need(args[0], "token id");
      const result = await cli.service().request("DELETE", `/admin/tokens/${id}`);
      cli.print(result, () =>
        cli.line(`Revoked ${id}. Accepted mail still sends; pause the project to stop it.`),
      );
      break;
    }

    case "grant create": {
      const body: Record<string, unknown> = {
        label: need(values.label, "--label"),
        domains: list(need(values.domains, "--domains")),
        mode: values.test ? "test" : "live",
      };
      if (values.origin) body.origin = values.origin;
      if (values["site-daily-limit"]) {
        body.site_daily_limit = wholeNumber(values["site-daily-limit"], "--site-daily-limit");
      }
      const expiresAt = expiry(values["expires-in"], values["expires-at"], deps.now());
      if (expiresAt) body.expires_at = expiresAt;
      const result = await cli
        .service()
        .request<GrantView & { connection: string }>("POST", "/admin/grants", body);
      cli.print(result, () => {
        describeGrant(cli, result);
        cli.line("Give this connection to the workspace privately; it is not shown again:");
        cli.line(result.connection);
      });
      break;
    }
    case "grant list": {
      const result = await cli.service().request<{ grants: GrantView[] }>("GET", "/admin/grants");
      cli.print(result, () =>
        cli.table(
          result.grants.map((g) => ({
            ...g,
            domains: g.domains.map((d) => d.name).join(" "),
            site_daily_limit: g.site_daily_limit ?? "none",
          })),
          [
            "id",
            "label",
            "state",
            "mode",
            "origin",
            "domains",
            "site_daily_limit",
            "active_site_tokens",
            "expires_at",
          ],
        ),
      );
      break;
    }
    case "grant show": {
      const id = need(args[0], "grant id");
      const result = await cli
        .service()
        .request<GrantView>("GET", `/admin/grants/${encodeURIComponent(id)}`);
      cli.print(result, () => describeGrant(cli, result));
      break;
    }
    case "grant approve": {
      const id = need(args[0], "grant id");
      const result = await cli
        .service()
        .request<GrantView>("POST", `/admin/grants/${encodeURIComponent(id)}/domains`, {
          domains: list(need(values.domains, "--domains")),
        });
      cli.print(result, () => describeGrant(cli, result));
      break;
    }
    case "grant unapprove": {
      const id = need(args[0], "grant id");
      const fate = siteTokenFate(values["site-tokens"]);
      const result = await cli
        .service()
        .request<{ removed: string[]; site_tokens_revoked: number; grant: GrantView }>(
          "POST",
          `/admin/grants/${encodeURIComponent(id)}/domains/remove`,
          { domains: list(need(values.domains, "--domains")), site_tokens: fate },
        );
      cli.print(result, () => {
        cli.line(
          `Removed ${result.removed.length > 0 ? result.removed.join(", ") : "nothing"}; ` +
            `revoked ${result.site_tokens_revoked} site token(s).`,
        );
        describeGrant(cli, result.grant);
      });
      break;
    }
    case "grant revoke": {
      const id = need(args[0], "grant id");
      const fate = siteTokenFate(values["site-tokens"]);
      const result = await cli
        .service()
        .request<{ site_tokens_revoked: number }>(
          "POST",
          `/admin/grants/${encodeURIComponent(id)}/revoke`,
          {
            site_tokens: fate,
          },
        );
      cli.print(result, () =>
        cli.line(
          `Revoked grant ${id} for good; revoked ${result.site_tokens_revoked} site token(s).` +
            (fate === "keep"
              ? " Sites keep sending. If the connection may have leaked, revoke all its site tokens."
              : ""),
        ),
      );
      break;
    }

    case "domain add": {
      const result = await domainAdd(cli, need(args[0], "domain"), {
        project: need(values.project, "--project"),
        mailFrom: values["mail-from"] ?? "bounce",
        yes: values.yes ?? false,
        ...(values["dmarc-rua"] ? { dmarcRua: values["dmarc-rua"] } : {}),
        ...(values.grant ? { grant: values.grant } : {}),
      });
      // With --json, return the plan for owner-reviewed DNS automation.
      cli.print(result, () => {});
      break;
    }
    case "domain remove":
      await domainRemove(cli, need(args[0], "domain"), { yes: values.yes ?? false });
      break;
    case "domain list": {
      const result = await cli
        .service()
        .request<{ domains: Array<Record<string, unknown>> }>(
          "GET",
          `/admin/domains${q({ project_id: values.project })}`,
        );
      cli.print(result, () =>
        cli.table(
          result.domains.map((d) => ({
            ...d,
            associated: d.association_binding_id ? "yes" : "no",
          })),
          [
            "name",
            "project_id",
            "status",
            "dkim_status",
            "mail_from_status",
            "associated",
            "checked_at",
          ],
        ),
      );
      break;
    }
    case "domain check": {
      const name = need(args[0], "domain");
      cli.print(
        await cli.service().request("POST", `/admin/domains/${encodeURIComponent(name)}/check`),
      );
      break;
    }

    case "messages list": {
      const result = await cli
        .service()
        .request<{ messages: Array<Record<string, unknown>> }>(
          "GET",
          `/admin/messages${q({ project_id: values.project, state: values.state, limit: values.limit })}`,
        );
      cli.print(result, () =>
        cli.table(result.messages, [
          "id",
          "status",
          "delivery",
          "to",
          "subject",
          "error",
          "created_at",
        ]),
      );
      break;
    }
    case "messages show":
      cli.print(
        await cli.service().request("GET", `/admin/messages/${need(args[0], "message id")}`),
      );
      break;
    case "messages captured":
      cli.print(
        await cli.service().request("GET", `/admin/captured${q({ project_id: values.project })}`),
      );
      break;
    case "messages requeue": {
      const id = need(args[0], "message id");
      const result = await cli.service().request("POST", `/admin/messages/${id}/requeue`, {
        confirm_possible_duplicate: values["confirm-possible-duplicate"] ?? false,
      });
      cli.print(result, () => cli.line(`Requeued ${id}.`));
      break;
    }

    case "messages release": {
      const id = need(args[0], "message id");
      const result = await cli.service().request("POST", `/admin/messages/${id}/release`, {});
      cli.print(result, () => cli.line(`Released ${id}; it is queued to send.`));
      break;
    }

    case "suppressions list": {
      const result = await cli
        .service()
        .request<{ suppressions: Array<Record<string, unknown>> }>(
          "GET",
          `/admin/suppressions${q({ tenant_id: need(values.tenant, "--tenant") })}`,
        );
      cli.print(result, () => cli.table(result.suppressions, ["address", "reason", "created_at"]));
      break;
    }
    case "suppressions add":
    case "suppressions remove": {
      const path = command === "add" ? "/admin/suppressions" : "/admin/suppressions/remove";
      const result = await cli.service().request("POST", path, {
        tenant_id: need(values.tenant, "--tenant"),
        address: need(args[0], "address"),
      });
      cli.print(result, () => cli.line(command === "add" ? "Suppressed." : "Removed."));
      break;
    }

    case "suppressions copy":
      await suppressionsCopy(cli, need(values.tenant, "--tenant"), { yes: values.yes ?? false });
      break;
    case "suppressions export":
      await suppressionsExport(cli, need(values.tenant, "--tenant"), {
        out: need(values.out, "--out"),
        includeSes: values["include-ses"] ?? false,
      });
      break;

    case "alerts": {
      const result = await cli
        .service()
        .request<{ alerts: Array<Record<string, unknown>> }>(
          "GET",
          `/admin/alerts${values.all ? "?all=1" : ""}`,
        );
      cli.print(result, () =>
        cli.table(result.alerts, [
          "id",
          "kind",
          "tenant_id",
          "detail_json",
          "created_at",
          "resolved_at",
        ]),
      );
      break;
    }
    case "alerts resolve": {
      const id = need(args[0], "alert id");
      const result = await cli.service().request("POST", `/admin/alerts/${id}/resolve`, {});
      cli.print(result, () => cli.line(`Resolved alert ${id}.`));
      break;
    }

    default:
      throw new CliError(`Unknown command: ${positionals.join(" ")}\n\n${HELP}`);
  }
  return cli.exitCode;
}
