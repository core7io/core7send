# Architecture

Core7 Send is a headless email delivery and tenant-isolation service built on **Cloudflare Workers**, **Cloudflare D1**, and **Amazon SES**.

## Design principles

- **Dual-Worker privilege separation:** The public delivery Worker (`core7send`) handles `/v1/*`, `/admin/*`, `/ingress/ses`, and the minute cron using a send-only AWS IAM user (`SenderUser`) restricted by `ses:TenantName`. Privileged SES provisioning and sealed Cloudflare DNS writes live behind an internal `PROVISIONER` service binding on `core7send-provisioner`, which has no public route, `workers.dev` URL, or send permissions.
- **Credential-derived authority:** Application tokens (`c7s.<id>.<secret>`) determine tenant, project, scopes, allowed domains, daily caps, expiry, and `live`/`test` mode on the server from D1's primary. Request bodies cannot specify or override tenant or project identity.
- **Workspace connections** use an origin-bound grant to manage send-only site tokens for operator-approved domains and projects. The grant cannot administer clients or read messages.
- **Message row as atomic outbox:** `POST /v1/messages` verifies token validity, expiry (`unixepoch('subsec')`), daily caps, idempotency, domain verification/association, and tenant suppressions inside a guarded D1 `batch()` write before returning `202` or attempting dispatch.
- **Uncertain outcomes preserved:** Because Amazon SES `SendEmail` offers no idempotency token and EventBridge delivery is best-effort, `aws4fetch` retries are disabled (`retries: 0`) on sends. Network errors, timeouts, and 5xx responses transition messages to `uncertain`, never auto-retried, and resolved only by matching SES events or explicit operator confirmation (`messages requeue --confirm-possible-duplicate`).
- **Capture-by-default safety:** Local development, previews, tests, and `--test` tokens run in `capture` mode; only `DELIVERY_MODE=ses` with a live token and bound SES tenant dispatches real mail.
- **Single source of truth for v1 API:** `@core7send/contracts` defines all Zod wire schemas, scopes, operations, and errors; `scripts/contracts.ts` generates `packages/contracts/openapi.json` (served at `/v1/openapi.json`) and `@core7send/client`'s dependency-free TypeScript wire types (`packages/client/src/wire.ts`), enforced in CI by `pnpm contracts:check`.

## Runtime flow

```mermaid
flowchart LR
  App[Sites, Apps & MCP Agents] -->|POST /v1/messages + Idempotency-Key| Worker[Delivery Worker]
  Worker -->|Atomic outbox + idempotency| D1[(Cloudflare D1)]
  Worker -->|Optional visitor_content screen| AI[Workers AI + Rules]
  Worker -->|SendEmail with TenantName| SES[Amazon SES]
  SES -->|Email & Tenant events| EB[EventBridge + SQS DLQ]
  EB -->|POST /ingress/ses| Worker
  D1 -->|DB trigger| WH[Standard Webhooks]
  Worker -->|Service binding| Prov[Private Provisioner Worker]
  Prov -->|SES tenants, domains & Cloudflare DNS| AWS[SES Management + CF DNS]
```

## Key subsystems

| Area                              | Implementation                                                                                                                                                                                                                                                                                                    |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **HTTP API & Auth**               | Hono router (`src/http/`), streaming 1 MiB body guard, token grants checked on D1 primary (`src/core/tokens.ts`), optional Cloudflare Access JWT check on `/admin/*` (`src/http/access.ts`), redacted request logging (`src/core/logs.ts`, 30-day retention).                                                     |
| **Dispatch & Cron**               | Immediate `waitUntil` dispatch after acceptance plus 1-minute cron sweep (`src/core/dispatch.ts`, `src/core/maintenance.ts`), lease locking, exponential backoff for transient refusals (`Throttling`, paused sending), and retention cleanup (7-day content, instant drop for `sensitive` mail).                 |
| **Event Ingress & Polls**         | Shared-secret `/ingress/ses` handler (`src/http/ingress.ts`) matching SES IDs, tags, and recipients, paired with SQS DLQ drain (`src/providers/sqs.ts`) and periodic `GetTenant` polling every 15m (5m while held) to override stale or missed events.                                                            |
| **Webhooks**                      | SQLite triggers enqueue webhook deliveries atomically inside state transitions (`migrations/0001_initial.sql`). Signed with Standard Webhooks (`whsec_` AES-GCM sealed at rest via `WEBHOOK_SECRET_KEY`), blocking private/link-local hosts and 3xx redirects (`src/shared/netguard.ts`, `src/core/webhooks.ts`). |
| **Tenant & Domain Provisioning**  | Durable onboarding operations (`src/core/onboarding.ts`, `src/provisioning/`), AES-GCM sealed Cloudflare zone tokens (`DNS_SECRET_KEY`), paced SES management calls (`1.1s`), cross-tenant identity ownership guards (`src/cli/ownership.ts`), and `c7send` operator CLI (`src/cli/`).                            |
| **Content Screen & Volume Watch** | Optional `visitor_content` rule + Workers AI spam classifier (`src/core/screen.ts`), 7-day baseline volume watch and sticky breaker (`src/core/volume.ts`), and self-delivered operator alert mail (`src/core/alert-mail.ts`).                                                                                    |
| **Packages & MCP**                | `@core7send/contracts`, dependency-free `@core7send/client` + EmDash plugin (`packages/client/`), and stdio `@core7send/mcp` bundling `@modelcontextprotocol/server` + `zod` + portable skills (`packages/mcp/`, `skills/`).                                                                                      |
