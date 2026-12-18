# Core7 Send API

The application API that sites, apps, and agents call. Its machine-readable specification is the OpenAPI 3.1 document at `GET /v1/openapi.json`, served without a credential and generated from `@core7send/contracts`. Use [`@core7send/client`](../packages/client/README.md) rather than calling HTTP endpoints by hand, and [`core7send-mcp`](../packages/mcp/README.md) for agents.

## Credentials

Applications authenticate with a project token: `Authorization: Bearer c7s.<token id>.<secret>`. The token alone determines the tenant and project; no request field can change them, and unknown fields such as `tenant_id` are refused. Tokens are issued by the operator (`c7send token create`) or onboarding controller with fixed grants:

| Grant     | Meaning                                                                                         | Default             |
| --------- | ----------------------------------------------------------------------------------------------- | ------------------- |
| Scopes    | `messages:send`, `messages:read`, `domains:read`; opt-in `messages:cancel` and `logs:read`.     | Original three      |
| Domains   | Project domains the token may send from, read mail for, and list.                               | All project domains |
| Daily cap | Maximum messages accepted with this token in any 24-hour window (subject to the project limit). | None                |
| Expiry    | Refuses requests from the configured timestamp onward.                                          | None                |
| Mode      | `live` sends through SES in production; `test` always captures.                                 | `live`              |

Only revocation changes a token after issuance. To rotate a token, issue a replacement with the same grants, switch the application, then revoke the old token. Revocation and expiry take effect immediately: every request checks D1's primary, and message acceptance re-checks validity and caps inside the committing `INSERT`. Mail already accepted continues; pause the project to hold queued mail.

## Errors and request IDs

Every response carries `x-request-id`. Every error response uses this envelope:

```json
{
  "error": {
    "code": "token_daily_limit_exceeded",
    "message": "This token's 24-hour sending limit is reached",
    "request_id": "req_01m40000000000000000000000",
    "retryable": true
  }
}
```

`retryable: true` means the identical request may succeed later without external intervention: retry with the same `Idempotency-Key` after `Retry-After` when present.

| Status                              | Codes                                                                                                             | Caller action                                                                                                                           |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `400`                               | `invalid_json`, `invalid_request`, `idempotency_key_required`                                                     | Fix the request; do not retry unchanged.                                                                                                |
| `401`                               | `unauthorized`; `token_revoked` and `token_expired` (when secret matched)                                         | Stop and alert: the token needs replacing.                                                                                              |
| `403`                               | `insufficient_scope`, `project_paused`, `tenant_paused`, `tenant_held`, `tenant_not_connected`                    | Stop using this token for this action and retain queued mail until an operator acts.                                                    |
| `404`                               | `not_found`                                                                                                       | No visible message or unknown route.                                                                                                    |
| `409`                               | `idempotency_conflict`, `message_not_cancellable`                                                                 | Key reused with different content, or cancellation crossed dispatch. Use a new key only for new work.                                   |
| `413`                               | `payload_too_large`                                                                                               | Do not retry.                                                                                                                           |
| `422`                               | `recipient_invalid`, `domain_not_allowed`, `domain_not_permitted`, `domain_not_verified`, `domain_not_associated` | Do not retry: message cannot be sent as configured.                                                                                     |
| `429`                               | `daily_limit_exceeded` (project), `token_daily_limit_exceeded` (token)                                            | Retry after `Retry-After` with the same key.                                                                                            |
| `5xx`, timeout, or malformed answer | `internal_error`, or none                                                                                         | **Unknown**: the message may have been accepted. Retry with the same key. A refusal of that retry does not settle the original attempt. |

`Retry-After` on a `429` indicates when the oldest message in the 24-hour window leaves it. `tenant_held`, `tenant_not_connected`, and `domain_not_associated` apply to live tokens when the deployment is in `DELIVERY_MODE=ses`.

## Send a message

`POST /v1/messages` (`messages:send`) with an `Idempotency-Key` header of 1 to 255 printable ASCII characters:

```json
{
  "from": "Brand <hello@brand.example>",
  "to": "customer@example.org",
  "subject": "Your order has shipped",
  "text": "Order 1001 is on its way.",
  "html": "<p>Order 1001 is on its way.</p>",
  "reply_to": "support@brand.example",
  "headers": { "X-Order": "1001" },
  "tags": { "kind": "shipping" },
  "sensitive": false,
  "screen": "visitor_content"
}
```

| Field          | Rules                                                                                                                                                      |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `from`         | Email address or `Name <address>` on a verified domain allowed by the token.                                                                               |
| `to`           | Exactly one recipient.                                                                                                                                     |
| `text`, `html` | At least one required; combined UTF-8 size up to 512 KiB. Whole HTTP body capped at 1 MiB.                                                                 |
| `reply_to`     | Single address or array of up to 5 addresses.                                                                                                              |
| `headers`      | Up to 10 `X-` custom headers (excluding `X-SES-`).                                                                                                         |
| `tags`         | Up to 5 key/value pairs (`[A-Za-z0-9_-]`).                                                                                                                 |
| `not_after`    | Optional ISO dispatch deadline. Defaults to 24 hours after acceptance; max 7 days.                                                                         |
| `sensitive`    | Drops subject/body content once final and hides subject/body from operator views (for magic links, password resets, etc.).                                 |
| `screen`       | Optional `"visitor_content"` for mail containing user-submitted text. Runs the project's [content screen](CONTENT_SCREEN.md) before dispatch when enabled. |

- `202` means durably accepted now (`queued`, `suppressed`, or `held` if screened and paused).
- `200` means this key was already accepted with the exact same request; returns the original message without resending.
- Idempotency keys are namespaced by project, retained for 90 days after final state, and must identify the business operation rather than the retry attempt.

Mail accepted before a project/tenant pause or domain disassociation remains `queued` with its attempts intact until resumed/re-associated or `not_after` (`expired`).

## Read a message

`GET /v1/messages/:id` (`messages:read`) returns a message belonging to the token's project and allowed domains:

```json
{
  "id": "msg_01m3n1j8wv0rb2q3e6fnssdeeq",
  "idempotency_key": "order-1001-shipped",
  "status": "sent",
  "delivery": "delivered",
  "test": false,
  "created_at": "2026-09-28T22:18:31.195Z",
  "sent_at": "2026-09-28T22:18:31.402Z",
  "not_after": "2026-09-29T22:18:31.195Z",
  "provider_message_id": "0100019a...",
  "error": null
}
```

`GET /v1/messages` (`messages:read`) with an `Idempotency-Key` header returns `{"messages": [...]}` for recovering an unknown send without re-submitting content or placing keys in URLs.

## Cancel queued mail

`POST /v1/messages/:id/cancel` requires `messages:cancel`. Atomically cancels a `queued` or `held` message, returning `200` with `status: "failed"` and `error: "cancelled_by_application"`. Safe to repeat. Returns `409 message_not_cancellable` once dispatch begins or for other final states; dispatched provider mail cannot be recalled. Emits `message.failed` webhook and drops sensitive content. Does not restore consumed quota; calling applications must also prevent future enqueues for withdrawn subscriptions.

## Query operational logs

`GET /v1/logs?limit=50&before=` requires `logs:read`. Returns `{logs: [...], next: string | null}` (limit 1–100). Each entry contains `id`, `at`, `request_id`, `method`, `route` (pattern only), `status`, `code`, `duration_ms`, `token_id`, `project_id`, and `message_id`. Contents, recipients, keys, and tokens are never logged. Scoped strictly to the calling credential within its project, retained for 30 days, and persisted asynchronously.

## List sending domains

`GET /v1/domains` (`domains:read`) lists the project domains accessible to the token:

```json
{
  "domains": [
    {
      "name": "brand.example",
      "status": "verified",
      "mail_from_domain": "bounce.brand.example",
      "verified_at": "2026-09-28T20:00:00.000Z",
      "checked_at": "2026-10-02T08:00:00.000Z",
      "sendable": true
    }
  ]
}
```

`sendable` indicates whether the token has `messages:send` and (for live tokens in `ses` mode) the domain is verified and associated with the tenant's SES tenant.

## States

`status` tracks the handoff to SES; `delivery` tracks the latest recipient event.

| `status`      | Meaning                                                                                                                                                           |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queued`      | Accepted and waiting to be dispatched or retried.                                                                                                                 |
| `dispatching` | Dispatch attempt currently in progress.                                                                                                                           |
| `sent`        | SES accepted the send request. (Not proof of inbox delivery.)                                                                                                     |
| `failed`      | Definitely refused by SES, retries exhausted, or cancelled by the application.                                                                                    |
| `suppressed`  | Blocked locally at acceptance or dispatch due to a tenant bounce/complaint/operator suppression.                                                                  |
| `uncertain`   | Provider timeout, network failure, or 5xx on send. Never retried automatically; resolved by SES events or explicit operator action.                               |
| `expired`     | Reached `not_after` without dispatching.                                                                                                                          |
| `captured`    | Accepted with a test token or non-sending deployment (`DELIVERY_MODE=capture`).                                                                                   |
| `held`        | Held by the [content screen](CONTENT_SCREEN.md) (`screen_spam` or `screen_paused`). Dispatched only if released by an operator; otherwise expires at `not_after`. |

`delivery` moves forward only: `delayed` → `delivered`, `bounced`, or `complained`. A hard bounce or complaint adds the recipient to the tenant's suppression list.

## Webhooks

When configured, Core7 Send delivers signed state and delivery events to the project's webhook URL:

```json
{
  "type": "message.delivered",
  "timestamp": "2026-09-28T22:18:40.000Z",
  "data": {
    "id": "msg_01m3n1j8wv0rb2q3e6fnssdeeq",
    "idempotency_key": "order-1001-shipped",
    "status": "sent",
    "delivery": "delivered",
    "provider_message_id": "0100019a...",
    "error": null,
    "occurred_at": 1790633920000
  }
}
```

Payloads carry IDs and states only—never recipients or content. Signatures follow **Standard Webhooks** (`webhook-id`, `webhook-timestamp`, `webhook-signature` signed with the `whsec_` secret; verified by `verifyWebhook` in `@core7send/client`). Deduplicate on `webhook-id`.

Webhook URLs must use HTTPS on port 443 (additional ports allowed via `WEBHOOK_PORTS`), target public hosts (blocking loopback, private, link-local, NAT64, 6to4, Teredo, `.local`, `.internal`, `.home.arpa`), and never follow 3xx redirects. Signing secrets are sealed with AES-GCM at rest and displayed once on set/rotate.

## Workspace connections

A management workspace can run its sites' mail
without `ADMIN_TOKEN`. The operator creates a **connection grant** for the exact domains the
workspace may use (`c7send grant create`) and gives it the connection string, shown once:

```
c7link.<base64url of this deployment's HTTPS origin>.<grant id>.<secret>
```

The workspace sends the whole string as its bearer (`Authorization: Bearer c7link....`) to the
origin it names. The grant answers only the three routes below. It can't name a tenant, reach a
domain it wasn't approved for, issue any scope but `messages:send`, touch DNS or `/admin`, or see
another grant's tokens. Every answer carries `Cache-Control: no-store`.

- **Origin:** a grant is bound to the HTTPS origin recorded when it was created. A string presented
  at another origin, or naming another, is refused. Plain HTTP is accepted only on a loopback host
  (`localhost`, `127.0.0.1`, `[::1]`), for local development.
- **Approved domains:** each is bound to the project it belonged to at approval. If the domain later
  belongs to another project, the grant no longer sees it; the operator must remove the approval
  and approve it again.
- **Revocation** is final: no route revives a revoked grant. The operator chooses whether the site
  tokens it issued are revoked with it.

Grant expiry ends workspace access. Issued site tokens keep working until revoked.
Use `keep` only if you trust everyone who has had the connection string. A holder can
derive a site token from the connection secret and its token ID. If you suspect a leak,
revoke the grant with all its site tokens and issue new credentials.

`GET /v1/connections/domains` lists the approved domains and the sites the grant issued tokens for:

```json
{
  "mode": "live",
  "domains": [
    {
      "name": "brand.example",
      "client": "Brand Co",
      "projectId": "prj_01m3n1j8wv0rb2q3e6fnssdeeq",
      "ready": true,
      "dailyLimit": 1000,
      "used": 12
    }
  ],
  "sites": [{ "siteId": "site_42", "domain": "brand.example", "active": true }]
}
```

- `mode` is `live` when the grant's tokens send through SES (`DELIVERY_MODE=ses` and a live grant),
  otherwise `capture`.
- `client` is the tenant's name. `dailyLimit` and `used` are the project's 24-hour limit and the
  messages it accepted in the last 24 hours.
- `ready` is true when mail from the domain would be accepted now: verified, its project and tenant
  not paused, and in `live` mode associated with the tenant's SES tenant in good standing.

`POST /v1/connections/sites` with `{"siteId", "domain", "projectId"}` issues the site's token:
`{"token": "c7s....", "siteId", "domain", "projectId"}`. `siteId` is the workspace's own opaque
name for the site: 1 to 128 of `A-Z a-z 0-9 _ -`. The token has `messages:send` only, may send from
that domain only, has the grant's mode and per-token daily cap, and never expires. While the site's
token for the domain is active, repeating the request answers the same token, so a retry never
makes another. One grant holds at most 1,000 active site tokens.

`DELETE /v1/connections/sites` with the same JSON body revokes the site's token for the domain and
answers `{"revoked": true}`, even if already revoked. A paused domain can still be stopped.
A withdrawn or moved domain returns `403 domain_not_granted`. A later authorized `POST` issues a new token.

| Status | Codes                                                                      |
| ------ | -------------------------------------------------------------------------- |
| `400`  | `invalid_json`, `invalid_request` (an unknown field, or a malformed one)   |
| `401`  | `unauthorized`; `grant_revoked`, `grant_expired` (once the secret matched) |
| `403`  | `domain_not_granted`: not an approved domain of that project               |
| `409`  | `domain_unavailable` when the domain is no longer ready or approved        |
| `409`  | `grant_site_limit`: revoke unused site tokens first                        |

Only the operator approves domains for a grant (`c7send grant create`, `grant approve`, or
`domain add --grant`); no connection route adds one.

### Testing a workspace client locally

`pnpm proof:connection -- <command>` starts the Worker as it is with `wrangler dev --local` in
capture mode, seeing the synthetic origin `https://core7send.test` (`--origin-host` to change it)
while it listens on a loopback port. It creates synthetic tenants, domains and a grant, then runs
the command with `CORE7SEND_TEST_ORIGIN`, `CORE7SEND_TEST_URL` (where to send what the client would
send to the origin), `CORE7SEND_TEST_CONNECTION_FILE` (the connection string, readable only by you)
and `CORE7SEND_TEST_FIXTURE` (which synthetic domains are approved, ready, or not approved), and
prints what the Worker recorded. Without a command it serves until interrupted.

## Operator API

See [Backend onboarding](ONBOARDING.md) for `/admin/onboarding`, operations, DNS connections, and provider pause/resume, and [Self-hosting](SELF_HOSTING.md) for private provisioner setup.

`/admin/*` requires `Authorization: Bearer <ADMIN_TOKEN>` (plus Cloudflare Access `Cf-Access-Jwt-Assertion` when `ACCESS_*` variables are configured). Operator views mask recipient addresses.

### Provisioning actions

| Route                                    | Request / response                                                                                                   |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `POST /admin/onboarding`                 | `Idempotency-Key` + [onboarding payload](ONBOARDING.md). `202` durable operation; replay `200`.                      |
| `GET /admin/operations/:id`              | Current operation state, safe result/DNS instructions, and error code (`404` if unknown).                            |
| `GET /admin/operations?limit=50&before=` | Paginated operations (`{operations, next}`, 1–100 rows).                                                             |
| `POST /admin/operations/:id/retry`       | Retries a blocked step; optional `dns_connection_id` or `manual_dns: true`. `503 provisioner_busy` if locked.        |
| `POST /admin/run-provisioning`           | Runs one due management step (`{mode, processed}` or `{busy: true}`).                                                |
| `POST /admin/dns-connections`            | `{tenant_id, zone_id, token}` — validates zone, seals token at rest, returns metadata only.                          |
| `GET /admin/dns-connections`             | Lists connection metadata (never sealed tokens).                                                                     |
| `DELETE /admin/dns-connections/:id`      | Erases sealed token and marks revoked (`503 provisioner_busy` if locked).                                            |
| `POST /admin/tenants/:id/pause`          | `{}` — pauses locally, then pauses the SES tenant.                                                                   |
| `POST /admin/tenants/:id/resume`         | `{reinstate?: false}` — resumes locally and in SES; refuses findings/AWS blocks unless reviewed (`reinstate: true`). |

### Local resources and project configuration

JSON bodies are limited to 16 KiB (256 KiB for suppression import; 4 KiB for retry/pause/resume).

| Route                                                         | Request / response                                                                                                                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /admin/tenants`                                         | `{name}` (1–200 chars); `201` local tenant (`binding: null`).                                                                                                      |
| `POST /admin/projects`                                        | `{tenant_id, name, daily_limit?}` (default 1000, max 1,000,000).                                                                                                   |
| `GET /admin/projects?tenant_id=`                              | Lists projects with limits, pause state, webhook URL, and content screen status.                                                                                   |
| `PATCH /admin/projects/:id`                                   | `{paused?, daily_limit?, webhook_url?, rotate_webhook_secret?, content_screen?}`; returns `{project, webhook_secret}`.                                             |
| `POST /admin/projects/:id/screen/resume`                      | `{release_held?: false}`; resumes screened mail paused by volume breaker and restarts baseline window.                                                             |
| `POST /admin/domains`                                         | `{project_id, name, mail_from_domain, associated?}`; registers domain ownership locally.                                                                           |
| `GET /admin/domains?project_id=`                              | `{domains, reservations}`.                                                                                                                                         |
| `POST /admin/domains/:name/check`                             | Refreshes verification/DKIM/MAIL FROM status from SES.                                                                                                             |
| `GET /admin/domains/:name/removal`                            | Checks whether a domain can be safely removed (`domain_has_messages`, `domain_has_tokens`, `domain_has_grants`, `domain_operation_in_flight`, `provisioner_busy`). |
| `DELETE /admin/domains/:name`                                 | Deletes domain record and remaining operations when safe (`409 domain_in_use` otherwise).                                                                          |
| `POST /admin/tokens`                                          | `{project_id, label?, mode?, scopes?, allowed_domains?, daily_limit?, expires_at?}`; returns token once.                                                           |
| `GET /admin/tokens?project_id=`                               | Lists project tokens with grants, state (`active`, `revoked`, `expired`), and 24h usage.                                                                           |
| `DELETE /admin/tokens/:id`                                    | Revokes a token immediately.                                                                                                                                       |
| `POST /admin/grants`                                          | `{label, domains, origin?, mode?, site_daily_limit?, expires_at?}`; `201` with `connection`, shown once. `origin` defaults to the one called.                      |
| `GET /admin/grants`, `GET /admin/grants/:id`                  | Grants with their state, approved domains (`in_place: false` once moved), and active site tokens. Never the secret.                                                |
| `POST /admin/grants/:id/domains`                              | `{domains}` — approves more exact domains (`409 grant_revoked`, `409 grant_domain_moved`).                                                                         |
| `POST /admin/grants/:id/domains/remove`                       | `{domains, site_tokens: "revoke" \| "keep"}` — withdraws approvals, revoking or keeping their site tokens.                                                         |
| `POST /admin/grants/:id/revoke`                               | `{site_tokens: "revoke" \| "keep"}` — revokes the grant for good.                                                                                                  |
| `GET /admin/tenants`, `GET /admin/tenants/:id`                | Lists tenants with active binding, queued count, alerts, and recent tenant events.                                                                                 |
| `PATCH /admin/tenants/:id`                                    | `{paused}` — toggles operator pause and clears configuration holds on resume.                                                                                      |
| `POST /admin/tenants/:id/binding`                             | Records a created or adopted SES tenant binding (`201`).                                                                                                           |
| `POST /admin/bindings/check`                                  | Dry-runs binding rules without recording (`200` or `409`).                                                                                                         |
| `GET /admin/bindings`                                         | Lists all bindings (including retired ones) for SES identity ownership guards.                                                                                     |
| `PATCH /admin/bindings/:id`                                   | Updates recorded reputation policy, planned transition, or suppression scope.                                                                                      |
| `POST /admin/bindings/:id/status`                             | Records SES sending status read back by CLI/poll.                                                                                                                  |
| `POST /admin/bindings/:id/retire`                             | Retires a binding (`{"retired": true}`) without deleting SES history.                                                                                              |
| `GET /admin/tenants/:id/suppressions?after=&limit=`           | Paginated tenant suppression export (up to 1,000/page).                                                                                                            |
| `POST /admin/tenants/:id/suppressions/import`                 | Imports up to 500 `{address, reason}` entries while preserving existing entries.                                                                                   |
| `GET /admin/alerts[?all=1]`, `POST /admin/alerts/:id/resolve` | Lists or resolves operator alerts.                                                                                                                                 |

### Messages, suppressions, and operational evidence

| Route                                                                  | Request / response                                                                                                                               |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /admin/messages?project_id=&state=&limit=50`                      | Lists up to 200 messages (recipients masked, sensitive subjects hidden).                                                                         |
| `GET /admin/messages/:id`                                              | Message details, screen verdict/reason codes, and provider events.                                                                               |
| `POST /admin/messages/:id/requeue`                                     | `{confirm_possible_duplicate?: false}`; requeues failed/expired/uncertain mail with retained content (uncertain requires explicit confirmation). |
| `POST /admin/messages/:id/release`                                     | Releases a `held` message into `queued` before `not_after`.                                                                                      |
| `GET /admin/captured?project_id=&limit=20`                             | Lists captured test/dev messages.                                                                                                                |
| `GET /admin/suppressions?tenant_id=`                                   | Latest 500 suppressions for a tenant.                                                                                                            |
| `POST /admin/suppressions`, `POST /admin/suppressions/remove`          | `{tenant_id, address}`; manages durable local operator blocks (does not alter SES suppression list).                                             |
| `GET /admin/logs?project_id=&request_id=&message_id=&limit=50&before=` | Filtered, paginated redacted request metadata.                                                                                                   |
| `GET /admin/overview`                                                  | Delivery mode, 24h counts, queue health, tenant holds, open alerts, content screen stats, and alert mail status.                                 |
| `POST /admin/run-scheduled`                                            | Triggers the delivery/maintenance tick on demand.                                                                                                |

`GET /health` is public and returns `{ok: true, delivery_mode}`. `POST /ingress/ses` verifies `x-core7send-ingress-key` and accepts EventBridge email and tenant status/finding events only when matched to recorded sends or bindings.

### Bindings

A binding body describes an SES tenant in the configured AWS account and region:

```json
{
  "aws_account_id": "111122223333",
  "region": "us-east-1",
  "credential_ref": "worker-secret:AWS_ACCESS_KEY_ID",
  "ses_tenant_name": "northwind-mail",
  "ses_tenant_id": "t1",
  "ses_tenant_arn": "arn:aws:ses:us-east-1:111122223333:tenant/northwind-mail/t1",
  "configuration_set": "core7send",
  "reputation_policy": "standard",
  "policy_next": null,
  "policy_next_at": null,
  "suppression_scope": "TENANT",
  "ses_status": "ENABLED",
  "ownership": "adopted"
}
```

One SES tenant binds to at most one Core7 Send tenant (`binding_exists`, `ses_tenant_bound`, `binding_retired`, `binding_conflict`). See [Tenants](TENANTS.md).
