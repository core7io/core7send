# Tenants and SES isolation

Core7 Send isolates each organization or client into its own tenant, backed by a dedicated Amazon SES tenant in your AWS account (`us-east-1` by default).

## The model

- A **Core7 Send tenant** (`ten_...`) owns projects (sites or apps), each with domains and scoped tokens. Verified bearer tokens decide tenant and project server-side; request payloads cannot override them.
- Each Core7 Send tenant sends as **one Amazon SES tenant** ([AWS SES tenants](https://docs.aws.amazon.com/ses/latest/dg/tenants.html)). SES tenants isolate reputation findings, automatic and manual pauses, CloudWatch/EventBridge metrics, and (when set to `TENANT` scope) suppressions, while sharing the underlying account quota and billing.
- A **binding** (`tenant_bindings`) records the AWS account, region, Worker credential reference (`worker-secret:AWS_ACCESS_KEY_ID`), SES tenant name/ID/ARN, configuration set, reputation policy and planned transition, suppression scope, SES sending status, and any configuration hold.
- **Managed vs. adopted SES tenants:**
  - **Managed SES tenants** are created with the Core7 Send tenant ID (`ten_*`) as their SES tenant name.
  - **Adopted SES tenants** (`c7send tenant create|bind --adopt <name>`) preserve an existing SES tenant under its own name, policy, suppression scope, and status without recreating or renaming it.
- The `SenderUser` IAM policy permits `ses:SendEmail` only when `ses:TenantName` matches `ten_*` or an exact name in the stack's `AdoptedTenantNames` parameter (up to 15 names within IAM's 2,048-character inline policy limit).
- One active binding per Core7 Send tenant and one Core7 Send tenant per SES tenant (`409 binding_exists`, `ses_tenant_bound`, `binding_retired`). Retired bindings remain recorded so `c7send` continues preventing cross-tenant reuse of identities still attached in SES.

## Sending & binding lifecycle

- **Acceptance:** `POST /v1/messages` binds `messages.binding_id` inside the committing `INSERT`. Queued messages are never rerouted to a newer binding.
- In `DELIVERY_MODE=ses`, live mail from an unbound tenant returns `403 tenant_not_connected`, and mail from a domain not associated with the active binding returns `422 domain_not_associated`. Capture mode and test tokens require neither.
- **Dispatch:** `SendEmail` sets `TenantName` and the binding's configuration set, tagging messages with `c7s_msg`, `c7s_project`, and `c7s_tenant`. If a domain loses its SES tenant association after acceptance, affected queued messages stay queued (without holding the rest of the tenant) until re-associated or expired.
- Live mail accepted while in capture mode without a binding stays queued once switched to `ses` and emits a daily `unbound_mail` alert rather than leaking outside a tenant.

## What holds a tenant's mail

Held mail remains `queued` with attempts intact (up to `not_after`) and is excluded from the cron claim query so a blocked tenant cannot starve other tenants.

| Hold                                 | Set by                                                                                  | Cleared by                                                 | New mail                                    |
| ------------------------------------ | --------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------- |
| Operator pause (`tenants.paused`)    | `c7send tenant pause` or `POST /admin/tenants/:id/pause`                                | `c7send tenant resume` or `POST /admin/tenants/:id/resume` | `403 tenant_paused` (including test tokens) |
| SES status `DISABLED` or `NOT_FOUND` | `Sending Status Disabled` event, `GetTenant` poll, or `SendingPausedException`          | SES `Sending Status Enabled` event or `GetTenant` poll     | `403 tenant_held` (live)                    |
| Configuration hold (`hold_reason`)   | Misconfiguration refusal (`NotFoundException`, unassociated resource, binding mismatch) | Operator resume after fixing setup                         | `403 tenant_held` (live)                    |

## SES status events & polling

- EventBridge forwards SES `Sending Status ...` and `Advisor Recommendation Status ...` events to `/ingress/ses`.
- Status events update the binding unless a newer timestamp is already recorded; future timestamps are clamped to +5 minutes, and `SendingPausedException` refusals take effect immediately.
- Finding events raise or resolve `reputation_finding` alerts without keeping free-text descriptions.
- Because EventBridge delivery is best-effort, the minute cron polls `GetTenant` every 15 minutes (every 5 minutes while held, paced at 1.1 s) as authoritative state reconciliation.

## Suppression & reputation defaults

- Core7 Send maintains its own per-tenant suppression ledger in D1, checked at acceptance, claim, and dispatch, so withdrawals and blocks survive provider changes.
- New managed SES tenants start with suppression copied from the AWS account list into the tenant's list (`suppressions copy` / onboarding runner) and switch from `ACCOUNT` to `TENANT` scope only after the copy completes. The shared configuration set defines no suppression options so each tenant's scope applies.
- New managed SES tenants start on the **None** reputation policy and transition automatically to **Standard** after 7 days (handled by the private provisioner cron or `c7send tenant policy --due`). Adopted SES tenants keep their existing policy and suppression scope.
- `c7send suppressions export --tenant <id> --out <file> [--include-ses]` exports a tenant's list cleanly.

## Moving existing clients onto Core7 Send

To migrate an existing SES domain/tenant onto Core7 Send one client at a time:

1. **Inventory (read-only):** Run `pnpm c7send doctor [--map clients.json]` to map identities, configuration sets, and account suppression coverage (`BOUNCE` and `COMPLAINT`).
2. **Create or adopt the tenant:**
   - Existing SES tenant: `pnpm c7send tenant create "Client Name" --adopt <ses-tenant-name>` and add `<ses-tenant-name>` to the stack's `AdoptedTenantNames` parameter.
   - New SES tenant: `pnpm c7send tenant create "Client Name"`, then associate any legacy configuration set or identity (`c7send tenant associate <ten_id> --identity <domain> --configuration-set <set>`).
3. **Pre-seed suppressions:** Copy account suppressions into Core7 Send and the SES tenant (`c7send suppressions copy --tenant <ten_id> --yes`) before switching traffic.
4. **Add domain & issue scoped tokens:** Create the project (`project create`), verify/associate the domain (`domain add ... --yes`), issue scoped project tokens (`token create`), and configure the client's application (`@core7send/client`, HTTP API, or EmDash plugin).
5. **Switch to tenant suppression scope & lock down:** Once the copy completes, run `c7send tenant suppression-scope <ten_id> tenant --yes` (if managed or previously `ACCOUNT`), then retire legacy IAM credentials and monitor `c7send doctor --quick` and `c7send alerts`.

## Known limits

- **Re-binding a retired tenant:** A retired binding cannot be reused for the same SES tenant ID/ARN (`409 binding_retired`). To move a managed tenant onto a fresh SES tenant, export suppressions, pause, retire the binding (`POST /admin/bindings/:id/retire`), delete the old SES tenant in AWS (which deletes its SES suppression list), run `c7send tenant bind <ten_id>`, re-add domains, and re-copy suppressions. Never delete an _adopted_ SES tenant unless leaving AWS; bind to a new managed SES tenant instead.
- **Configuration set overrides:** If an adopted site continues sending with a legacy configuration set that defines `SuppressionOptions`, AWS applies the configuration set's suppression setting ahead of the tenant's `TENANT` scope. Verify associated sets carry no overriding `SuppressionOptions`.
- **Undocumented SES send errors:** `classifySendResponse` treats `SendingPausedException`, `NotFoundException`, and tenant/association `BadRequestException` errors as tenant holds; other unexpected provider error types fall back to normal failure/retry handling until the periodic `GetTenant` poll observes the disabled state.
- **Cloudflare account transfers:** When moving a client domain between Cloudflare accounts, disable DNSSEC, export/import DKIM (`CNAME` DNS-only), MAIL FROM (`MX`/`TXT`), and DMARC records, update nameservers, then verify with `c7send domain check <domain>`.
