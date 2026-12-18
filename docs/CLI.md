# The `c7send` CLI

`c7send` runs on an operator's machine with local AWS and optional Cloudflare credentials. The deployed delivery Worker never holds permissions to create SES identities or tenants, alter reputation policies, or edit DNS directly. Run it from the repository:

```sh
pnpm c7send <command> [options]
pnpm c7send --help
```

## Environment

| Variable                                                          | Purpose                                                                                                                                   |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `CORE7SEND_URL`                                                   | Worker URL, such as `https://send.example.com`                                                                                            |
| `CORE7SEND_ADMIN_TOKEN`                                           | Worker's `ADMIN_TOKEN`                                                                                                                    |
| `CORE7SEND_ACCESS_CLIENT_ID`, `CORE7SEND_ACCESS_CLIENT_SECRET`    | Cloudflare Access service token (when `/admin` requires Access)                                                                           |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` | Identity with `ProvisionerPolicy`. Export from an assumed role (`eval "$(aws configure export-credentials --profile <p> --format env)"`). |
| `AWS_REGION`                                                      | Defaults to `us-east-1`                                                                                                                   |
| `SES_CONFIGURATION_SET`                                           | Defaults to `core7send`                                                                                                                   |
| `CLOUDFLARE_API_TOKEN`                                            | Optional: Zone DNS Edit on zones you manage; without it, DNS records are printed                                                          |

Keep credentials in your shell only; never commit them or place them in files inside the repository.

## Pacing and safety

- SES management calls are paced at 1.1 seconds to stay under SES's 1 req/s rate limit, retrying throttled calls up to five times.
- The CLI never calls `SendEmail`.
- `domain add`, `domain remove`, `suppressions copy`, and `tenant suppression-scope` run a dry run first and require `--yes` to apply changes.
- Suppressed recipient addresses are never printed to stdout; exports write to a new `0600` file and refuse to overwrite existing files.
- Exit codes: `0` success, `1` error or failed check, `2` paused for operator decision (DNS conflict, SES findings requiring `--reinstate`, incomplete suppression copy).

## Checking

| Command                                 | What it does                                                                                                                                                                                              |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `doctor`                                | Health checks (SES production access, sending status, quota, configuration set, Cloudflare token, Worker health, bound/held tenants, open alerts, policy changes due) plus a read-only account inventory. |
| `doctor --quick`                        | Health checks only.                                                                                                                                                                                       |
| `doctor --map <file>`                   | Maps identities to tenant names using a JSON map (`{"example.com": "Client A"}`).                                                                                                                         |
| `doctor --json`                         | Machine-readable JSON output.                                                                                                                                                                             |
| `overview`                              | Message, domain, tenant, webhook, queue, and alert counts.                                                                                                                                                |
| `alerts [--all]`, `alerts resolve <id>` | Lists or resolves open operator alerts.                                                                                                                                                                   |

## Tenants

| Command                                                                                     | What it does                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tenant create <name> [--policy <p>] [--observe-days <n>]`                                  | Creates a local tenant and binds a new SES tenant (below).                                                                                                                                                                                 |
| `tenant bind <tenant-id> [--policy <p>] [--observe-days <n>]`                               | Creates the `ten_*` SES tenant, applies the reputation policy (default `none`, transitioning to `standard` after 7 days unless `--observe-days 0`), associates the `core7send` configuration set, and records the binding. Safe to repeat. |
| `tenant create <name> --adopt <ses-tenant>`, `tenant bind <tenant-id> --adopt <ses-tenant>` | Adopts an existing SES tenant as-is (see [Adopting an existing SES tenant](#adopting-an-existing-ses-tenant)).                                                                                                                             |
| `tenant list`, `tenant show <tenant-id>`                                                    | Lists tenants with SES status, holds, policy, suppression scope, alerts, and reputation details.                                                                                                                                           |
| `tenant pause <tenant-id>`                                                                  | Pauses locally, then sets SES tenant customer-managed status to `DISABLED`.                                                                                                                                                                |
| `tenant resume <tenant-id> [--reinstate]`                                                   | Sets SES status back to `ENABLED` (or `REINSTATED` with `--reinstate` after SES reputation findings), then resumes locally and clears configuration holds.                                                                                 |
| `tenant policy <tenant-id> <none\|standard\|strict>`                                        | Sets the tenant reputation policy immediately.                                                                                                                                                                                             |
| `tenant policy --due`                                                                       | Applies all planned reputation policy transitions whose scheduled timestamp has passed.                                                                                                                                                    |
| `tenant associate <tenant-id> --configuration-set <name>`                                   | Associates an additional configuration set or `--identity <name>` (refusing identities belonging to another tenant).                                                                                                                       |
| `tenant suppression-scope <tenant-id> tenant\|account [--yes]`                              | Switches SES suppression scope; `tenant` requires `suppressions copy` to finish first.                                                                                                                                                     |

## Projects, tokens, and domains

| Command                                                                                                                                                             | What it does                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project create <name> --tenant <id> [--daily-limit <n>]`, `project list [--tenant <id>]`                                                                           | Creates or lists projects (sites).                                                                                                                                                                                                                                          |
| `project pause <id>`, `project resume <id>`, `project limit <id> <n>`                                                                                               | Pauses sending, resumes, or updates the 24-hour project limit.                                                                                                                                                                                                              |
| `project screen <id> <off\|observe\|hold>`                                                                                                                          | Configures the [content screen](CONTENT_SCREEN.md) for mail marked `screen: "visitor_content"`.                                                                                                                                                                             |
| `project screen-resume <id> [--release-held]`                                                                                                                       | Resumes marked mail paused by the volume breaker and resets its window (`--release-held` queues held surge mail, not spam).                                                                                                                                                 |
| `project webhook <id> <https-url\|none> [--rotate]`                                                                                                                 | Sets or rotates the project webhook; signing secret is printed once.                                                                                                                                                                                                        |
| `token create --project <id> [--label <text>] [--test] [--scopes <s,...>] [--domains <d,...>] [--daily-limit <n>] [--expires-in <n>d\|h\|m \| --expires-at <time>]` | Issues an application token (printed once). Default scopes: `messages:send,messages:read,domains:read`. Add `messages:cancel` or `logs:read` explicitly when needed.                                                                                                        |
| `token list --project <id>`                                                                                                                                         | Lists tokens with grants, state (`active`, `revoked`, `expired`), and 24-hour usage.                                                                                                                                                                                        |
| `token revoke <token-id>`                                                                                                                                           | Revokes a token immediately.                                                                                                                                                                                                                                                |
| `domain add <domain> --project <id> [--mail-from <label>] [--dmarc-rua <mailto:...>] [--grant <grant-id>] [--yes]`                                                  | Creates or adopts the SES identity (2048-bit Easy DKIM), sets MAIL FROM `bounce.<domain>` if absent, writes missing DNS via Cloudflare (or prints records), associates with the tenant's SES tenant, and registers the domain. Refuses domains belonging to another tenant. |
| `domain remove <domain> [--yes]`                                                                                                                                    | Removes a domain that has never carried mail (see [Removing a domain](#removing-a-domain)).                                                                                                                                                                                 |
| `domain list [--project <id>]`, `domain check <domain>`                                                                                                             | Lists domains or refreshes SES verification status.                                                                                                                                                                                                                         |

### Workspace connections

A connection grant lets a management workspace list exact domains and issue a
send-only token per site on them without `CORE7SEND_ADMIN_TOKEN`. See
[Workspace connections](API.md#workspace-connections).

| Command                                                                                                                                                      | What it does                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `grant create --label <text> --domains <d,...> [--test] [--site-daily-limit <n>] [--expires-in <n>d\|h\|m \| --expires-at <time>] [--origin <https-origin>]` | Creates a grant for exactly these domains, bound to `CORE7SEND_URL`'s origin (or `--origin`). Prints the connection string once: give it to the workspace privately. `--test` makes every site token capture. |
| `grant list`, `grant show <grant-id>`                                                                                                                        | Lists grants with their state, origin, approved domains, and active site tokens.                                                                                                                              |
| `grant approve <grant-id> --domains <d,...>`                                                                                                                 | Approves more exact domains. A revoked grant can't be extended.                                                                                                                                               |
| `grant unapprove <grant-id> --domains <d,...> --site-tokens <revoke\|keep>`                                                                                  | Withdraws approvals; `revoke` also revokes the grant's site tokens for those domains.                                                                                                                         |
| `grant revoke <grant-id> --site-tokens <revoke\|keep>`                                                                                                       | Revokes the grant for good. `revoke` stops every site token it issued; `keep` lets its sites keep sending until their tokens are revoked (`token revoke`).                                                    |

Grant expiry ends workspace access. Issued site tokens keep working until revoked.
Use `keep` only if you trust everyone who has had the connection string. A holder can
derive a site token from the connection secret and its token ID. If you suspect a leak,
revoke the grant with all its site tokens and issue new credentials.

#### A new domain for a workspace

Only the operator approves a domain for a grant: a workspace can list and use what it was given,
never add to it. To set up a new domain for a connected workspace:

1. **Register it and approve it in one run:**
   `pnpm c7send domain add <domain> --project <id> --grant <grant-id> --yes --json`. The grant is
   checked before anything changes; a revoked or unknown grant stops the run. The domain is
   approved only after it is registered, and the JSON output is the usual plan with `grant` added.
   Without `CLOUDFLARE_API_TOKEN`, no DNS is written: the plan's `create` steps are the records to
   publish.
   If approval cannot be confirmed after registration, the command exits with an error and
   preserves the plan with `approval: "unconfirmed"`. Check the grant before retrying approval.
2. **Publish the missing records** through the owner's DNS automation or at the domain's DNS host.
   Review conflicting records before making changes.
3. **Wait for verification.** core7send checks pending domains every few minutes
   (`c7send domain check <domain>` checks now). The workspace sees the domain at once in
   `GET /v1/connections/domains`, with `ready: false` until it is verified and associated.

If the domain was registered without `--grant`, approve it with `grant approve` instead.

### Removing a domain

`domain remove` reverses `domain add` for domains with no sent/accepted messages, no active domain-scoped tokens, no unrevoked grant approving them, and no in-flight onboarding operations:

1. Checks `GET /admin/domains/:name/removal` and reads SES tenant associations via `ListResourceTenants`.
2. Disassociates the identity from the tenant's own SES tenants.
3. Deletes the domain record and stale onboarding operations (`DELETE /admin/domains/:name`).
4. Deletes the SES identity only if created by Core7 Send (`managed-by: core7send`), never verified by SES, and unused by other SES tenants. Otherwise prints why the identity was kept. Never modifies DNS records directly.

### Adopting an existing SES tenant

`--adopt` binds an existing SES tenant without modifying its name, tags, reputation policy, suppression scope, or identities:

1. Reads `GetTenant`, `GetReputationEntity`, and `ListTenantResources`; aborts if required fields or ownership ARNs are absent.
2. Verifies the SES tenant and its identities do not conflict with another tenant (`POST /admin/bindings/check`).
3. Associates the `core7send` configuration set with the SES tenant.
4. Records the binding as `adopted` with no planned policy transition.

Before sending through an adopted SES tenant, add its exact name to `AdoptedTenantNames` in the AWS CloudFormation stack ([Self-hosting](SELF_HOSTING.md#2-deploy-the-aws-bootstrap-stack)).

### Cross-tenant identity guards

Before making any SES write, `domain add` and `tenant associate --identity` refuse any domain or parent/subdomain already registered to another tenant in Core7 Send or associated in SES with another bound SES tenant (including retired bindings).

## Messages and suppressions

| Command                                                                               | What it does                                                                                                                                           |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `messages list`, `messages show <id>`, `messages captured`                            | Inspects message state and events (recipients masked; sensitive bodies hidden).                                                                        |
| `messages requeue <id> [--confirm-possible-duplicate]`                                | Requeues failed/expired/uncertain mail with retained content (`uncertain` requires explicit confirmation).                                             |
| `messages release <id>`                                                               | Releases a `held` message into `queued` before `not_after`.                                                                                            |
| `suppressions list --tenant <id>`, `suppressions add\|remove <address> --tenant <id>` | Manages Core7 Send's local per-tenant suppression list.                                                                                                |
| `suppressions copy --tenant <id> [--yes]`                                             | Paced, resumable copy of AWS account suppressions into the tenant's SES suppression list and local ledger (plus any existing tenant SES suppressions). |
| `suppressions export --tenant <id> --out <file> [--include-ses]`                      | Exports tenant suppressions to a new `0600` file.                                                                                                      |
| `run-scheduled`                                                                       | Triggers the delivery/maintenance tick on demand.                                                                                                      |
