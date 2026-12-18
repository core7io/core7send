<img src="docs/core7-icon.svg" alt="" width="64" height="64">

# Core7 Send

**Own your core.** Self-hosted, tenant-isolated email sending on Cloudflare Workers, D1, and Amazon SES — with an atomic outbox, scoped tokens, automated domain onboarding, a TypeScript SDK, and an MCP server.

Built by [Idea7](https://idea7.cc) for [Core7](https://core7.io).

```mermaid
flowchart LR
  App["Sites, Apps & Agents"] -->|"POST /v1/messages + Idempotency-Key"| Worker["Delivery Worker (core7send)"]
  Worker -->|"Atomic outbox & suppressions"| D1[("Cloudflare D1")]
  Worker -->|"Optional visitor_content screen"| AI["Rules + Workers AI"]
  Worker -->|"SendEmail (ses:TenantName)"| SES["Amazon SES"]
  SES -->|"Email & Tenant events"| EB["EventBridge + SQS DLQ"]
  EB -->|"POST /ingress/ses"| Worker
  D1 -->|"DB trigger"| WH["Signed Webhooks"]
  Worker -->|"PROVISIONER service binding"| Prov["Private Provisioner Worker"]
  Prov -->|"SES Tenants & Sealed Cloudflare DNS"| AWS["SES Management + CF DNS"]
```

## What makes it different

- **Per-tenant SES isolation without sharing credentials:** Each organization or client gets its own Amazon SES tenant (`ten_*` or an adopted existing SES tenant) and scoped `c7s.*` project tokens. IAM conditions on `SenderUser` restrict `ses:SendEmail` to bound `ses:TenantName` values, and tokens enforce scopes, allowed domains, 24-hour caps, and expiry server-side on D1's primary.
- **Atomic outbox that preserves uncertain outcomes:** `POST /v1/messages` checks token grants, idempotency, domain verification/association, daily caps, and tenant suppressions in one guarded D1 transaction before sending. Provider timeouts or 5xx responses enter `uncertain` and are never silently retried twice.
- **Private provisioning & automated Cloudflare DNS:** Privileged SES setup and DNS management live in a separate private Worker (`core7send-provisioner`) with no public route or send permissions. It creates or recovers SES tenants, copies suppressions, schedules the 7-day `None` → `Standard` reputation ramp, and writes DKIM, MAIL FROM, and monitoring DMARC records using AES-GCM sealed zone tokens.
- **Built-in visitor content protection & volume breaker:** Optional `screen: "visitor_content"` runs zero-cost deterministic spam rules plus optional Workers AI classification before dispatch, while a 7-day baseline circuit breaker pauses anomalous visitor mail without blocking login links or transactional receipts.
- **One contract across OpenAPI, SDK, EmDash, and MCP:** `@core7send/contracts` generates `/v1/openapi.json`, the dependency-free `@core7send/client` SDK (with an EmDash email provider), and `core7send-mcp` (a 5-tool stdio MCP server with portable agent skills), verified against drift on every check.
- **Capture-by-default safety:** Local development, previews, tests, and `--test` tokens record mail in D1 instead of sending. Only `DELIVERY_MODE=ses` with a live token and bound SES tenant sends through Amazon SES.

## What this is / What this isn't

- **What this is:** A headless delivery, tenant-isolation, suppression, domain-onboarding, and operational-visibility layer for sites, apps, and agents running on your own Cloudflare and AWS accounts.
- **What this isn't:** A campaign builder, audience/newsletter UI, or SMTP relay server. Subscription lists, templates, and campaign scheduling stay in your consuming applications (`messages:cancel` lets apps cancel queued mail on withdrawal).

## Cost & requirements

Requires a Cloudflare account (Workers, D1, and optional Workers AI) and an AWS account with Amazon SES production access in one region (`us-east-1` by default).

- **Cloudflare Workers & D1:** Runs comfortably inside Workers Paid ($5/month base) for typical multi-site workloads; optional content screening uses `@cf/meta/llama-3.2-3b-instruct` inside the 10,000 neurons/day free Workers AI allocation at small-site volumes.
- **Amazon SES:** Standard SES outbound pricing ($0.10 per 1,000 emails) plus SES tenant management ($0.005/tenant/month and $0.005 per 1,000 emails) and minimal EventBridge/SQS DLQ usage.

## 5-minute quickstart

### Local development (capture mode)

Use Node.js 24 (`>=24.21.0 <25`) and pnpm 12 (`.mise.toml` pins both):

```sh
mise install
pnpm install --frozen-lockfile
printf 'ADMIN_TOKEN=%s\nINGRESS_KEY=%s\nWEBHOOK_SECRET_KEY=%s\n' \
  "$(openssl rand -hex 16)" "$(openssl rand -hex 16)" "$(openssl rand -base64 32)" > .dev.vars
pnpm db:migrate:local
pnpm dev
```

Local dev runs in `DELIVERY_MODE=capture`: no AWS credentials are required and no email is ever sent externally. Run `pnpm proof:local` to exercise the local Worker, packed SDK, and installed MCP server end to end.

### Self-host on Cloudflare & AWS

```sh
# 1. Copy production templates (or keep them in a private ops overlay repo)
cp wrangler.example.jsonc wrangler.local.jsonc
cp wrangler.provisioner.example.jsonc wrangler.provisioner.local.jsonc

# 2. Create D1 database, apply migrations, and deploy infra/aws/bootstrap.yaml
pnpm exec wrangler d1 create core7send
pnpm exec wrangler d1 migrations apply core7send --config wrangler.local.jsonc --remote

# 3. Upload secrets via stdin / private files, then deploy provisioner first, delivery second
pnpm exec wrangler deploy --config wrangler.provisioner.local.jsonc
pnpm exec wrangler deploy --config wrangler.local.jsonc
```

See [Self-hosting](docs/SELF_HOSTING.md) for the complete AWS CloudFormation setup, IAM access key steps, Cloudflare Access protection on `/admin/*`, key rotation, and zero-fork private config overlays.

## SDK, EmDash & MCP server

- **`@core7send/client`:** Dependency-free TypeScript client, Standard Webhooks signature verifier (`verifyWebhook`), and `@core7send/client/emdash` email provider plugin. See [Client README](packages/client/README.md).
- **`@core7send/mcp` (`core7send-mcp`):** Five-tool stdio MCP server (`send_email`, `get_email_status`, `list_sending_domains`, `cancel_email`, `list_email_logs`) bundled with portable usage and setup skills. See [MCP README](packages/mcp/README.md) and [Skills](skills/README.md).

## Documentation

- [Self-hosting & operations](docs/SELF_HOSTING.md) — Cloudflare D1, AWS CloudFormation bootstrap, private provisioner deployment, Access, and zero-fork overlays
- [Application & operator API](docs/API.md) — `/v1/*` endpoints (served as OpenAPI 3.1 at `/v1/openapi.json`), states, Standard Webhooks, and `/admin/*`
- [Tenants & SES isolation](docs/TENANTS.md) — per-tenant SES bindings, existing-tenant adoption, suppression scope, holds, and migrating existing domains
- [Backend onboarding](docs/ONBOARDING.md) — programmatic tenant/domain provisioning and AES-GCM sealed Cloudflare DNS connections
- [The `c7send` CLI](docs/CLI.md) — operator provisioning, diagnostics, adoption, domain removal, workspace connection grants, and suppression management
- [Content screen & volume alerts](docs/CONTENT_SCREEN.md) — `visitor_content` rule/AI classification, baseline breaker, and operator alert mail
- [Architecture](docs/ARCHITECTURE.md) — dual-Worker boundary, atomic outbox, uncertain-outcome model, and subsystems

## Repository layout

| Path                      | What it holds                                                                                                                                                                                                                                                                     |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/`                    | Delivery Worker (`worker.ts`), private provisioner (`provisioner.ts`), `c7send` CLI (`cli/`), core outbox/dispatch/screen/volume/webhook logic (`core/`), HTTP routers (`http/`), SES/SQS providers (`providers/`), Cloudflare DNS (`dns/`), and shared crypto/guards (`shared/`) |
| `migrations/`             | D1 SQL migrations (`0001`–`0006`, `0008`–`0009`)                                                                                                                                                                                                                                  |
| `infra/aws/`              | `bootstrap.yaml` CloudFormation stack (SES configuration set, EventBridge rules + API destination, SQS DLQ, `SenderUser`, `ProvisionerUser`, `ProvisionerPolicy`)                                                                                                                 |
| `packages/contracts/`     | Zod v1 wire schemas, scopes, operations, errors, and generated `openapi.json`                                                                                                                                                                                                     |
| `packages/client/`        | `@core7send/client` dependency-free SDK, generated `wire.ts`, webhook verifier, and EmDash email provider                                                                                                                                                                         |
| `packages/mcp/`           | `@core7send/mcp` (`core7send-mcp`) stdio MCP server over `@core7send/client`                                                                                                                                                                                                      |
| `skills/`                 | Portable `core7send-mcp` and `core7send-mcp-setup` agent skill folders                                                                                                                                                                                                            |
| `scripts/`                | `contracts.ts` (OpenAPI & SDK type generator + drift check) and `proof/local.ts` (credential-free runtime proof)                                                                                                                                                                  |
| `test/`                   | Workers runtime integration suite (`workerd` + local D1) and CLI Node suite (`test/cli/`)                                                                                                                                                                                         |
| `wrangler*.example.jsonc` | Production self-hosting templates for the delivery Worker and private provisioning Worker                                                                                                                                                                                         |

## Verification

```sh
pnpm verify       # Biome check, contract drift check, all typechecks, 372 tests (Workers, CLI, SDK, MCP)
pnpm proof:local  # 29 end-to-end runtime checks: local Worker, D1 migrations, packed SDK, installed MCP server, connection grants
```

See [CONTRIBUTING.md](CONTRIBUTING.md) to contribute and [SECURITY.md](SECURITY.md) to report a vulnerability.

Built by [Idea7](https://idea7.cc) for [Core7](https://core7.io). Own your core. Licensed under [Apache-2.0](LICENSE).
