# Backend onboarding

A trusted controller backend can provision tenants, projects, SES identities, and Cloudflare DNS records programmatically through Core7 Send's administration API. This requires `ADMIN_TOKEN` (and Cloudflare Access service credentials when enabled). Keep these credentials strictly on the controller backend; applications and agents only receive scoped project tokens after onboarding completes.

See [API reference](API.md) for `/v1/*` and [Self-hosting](SELF_HOSTING.md) for private provisioning Worker setup. Always authenticate and authorize the caller on your controller before resolving tenant or project IDs.

## Manual DNS or existing verified identity

`POST /admin/onboarding` requires a stable `Idempotency-Key` header:

```json
{
  "tenant_name": "Example client",
  "project_name": "Website transactional mail",
  "domain": "mail.client.example",
  "daily_limit": 100,
  "mail_from": "bounce"
}
```

Core7 Send persists local resources and the operation atomically and returns `202` before any remote AWS or DNS call. Repeating the same key and body returns `200` with the existing operation; changing the body returns `409 idempotency_conflict`.

```json
{
  "id": "op_01m00000000000000000000001",
  "tenant_id": "ten_01m00000000000000000000001",
  "project_id": "prj_01m00000000000000000000001",
  "domain": "mail.client.example",
  "state": "pending",
  "step": "tenant",
  "result": null,
  "error": null,
  "created_at": "2026-10-04T00:00:00.000Z",
  "updated_at": "2026-10-04T00:00:00.000Z"
}
```

- In `waiting_dns`, `result.dns` exposes intended DNS records (`action`, `type`, `name`, `content`, `purpose`, optional `priority`) and any detected conflicts.
- In `ready`, `result.verification` confirms `status: "verified"`, `dkim: "SUCCESS"`, and `mail_from: "SUCCESS"`.
- Add a project to an existing tenant by sending `tenant_id` + `project_name`; add a domain to an existing project by sending `project_id` alone.
- Existing identities preserve their MAIL FROM domain; conflicting domains or cross-tenant parent/subdomain overlaps are refused (`409 domain_taken`).

## Automatic Cloudflare DNS

To let the private provisioner write DKIM, MAIL FROM, and monitoring DMARC records automatically:

1. Create the tenant (`POST /admin/tenants {"name": "Example client"}`) and obtain its ID.
2. Submit a zone-scoped Cloudflare token (Zone Read + DNS Edit) via a private server-to-server call to `POST /admin/dns-connections`:

```json
{
  "tenant_id": "<created tenant ID>",
  "zone_id": "<32-character Cloudflare zone ID>",
  "token": "<zone-scoped Cloudflare API token>"
}
```

The private provisioning Worker validates the zone, seals the token with AES-GCM bound to the connection row (`DNS_SECRET_KEY`), and returns metadata only (`id`, `tenant_id`, `zone_id`, `zone_name`). Pass `dns_connection_id` in `POST /admin/onboarding`.

- Existing matching DNS records are preserved; records are never deleted or overwritten.
- A monitoring `p=none` DMARC record is added at `_dmarc.<domain>` only when the zone contains the domain and every parent below the TLD and none already publishes DMARC.
- `GET /admin/dns-connections` lists metadata only; `DELETE /admin/dns-connections/:id` erases the sealed token.
- Blocked or waiting operations can switch connections or fall back to manual DNS via `POST /admin/operations/:id/retry` with `{"dns_connection_id": "..."}` or `{"manual_dns": true}`.

## Progress and recovery

| State / step                   | Meaning and next action                                                                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending` / `tenant`           | Create or recover tagged SES tenant, set `None` policy for week 1, associate configuration set.                                                                                 |
| `pending` / `suppressions`     | Copy AWS account suppressions into tenant/local ledger in bounded 10-entry pages, then switch to `TENANT` scope.                                                                |
| `pending` / `domain`           | Create/reuse SES identity, plan or apply DNS, associate and register domain.                                                                                                    |
| `waiting_dns` / `verification` | Poll SES verification (`DKIM`, `MAIL FROM`, sending status); times out to `blocked` (`verification_pending`) after 72h.                                                         |
| `ready` / `complete`           | Ready for token issuance (`POST /admin/tokens`).                                                                                                                                |
| `blocked`                      | Inspect `error` (for example `dns_conflict`, `dns_zone_mismatch`, `dns_connection_revoked`, `verification_pending`), resolve the cause, and `POST /admin/operations/:id/retry`. |

The delivery Worker's minute cron invokes one bounded provisioning step over the `PROVISIONER` service binding under a global lease. Operators can also advance one step immediately with `POST /admin/run-provisioning`.

## Issuing application credentials & delivery controls

Once `state` reaches `ready`, issue a scoped token via `POST /admin/tokens` (shown once in the response; use `mode: "test"` for capture verification) and pass it privately to the target application.

To let a management workspace issue its sites' tokens itself, without this controller's credentials, create a [connection grant](API.md#workspace-connections) for the ready domains instead (`POST /admin/grants` or `c7send grant create`).

Use `POST /admin/tenants/:id/pause` and `POST /admin/tenants/:id/resume` (`{"reinstate": false}`) for provider-aware tenant holds; SES-disabled tenants stay paused, and reputation findings require explicit `reinstate: true` after review.

## Controller request example

```ts
async function onboard(env, { tenantId, projectName, domain, key, dnsConnectionId }) {
  const headers = {
    Authorization: `Bearer ${env.CORE7SEND_ADMIN_TOKEN}`,
    "Content-Type": "application/json",
    "Idempotency-Key": key,
    ...(env.ACCESS_CLIENT_ID
      ? {
          "CF-Access-Client-Id": env.ACCESS_CLIENT_ID,
          "CF-Access-Client-Secret": env.ACCESS_CLIENT_SECRET,
        }
      : {}),
  };
  const response = await fetch(`${env.CORE7SEND_URL}/admin/onboarding`, {
    method: "POST",
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      tenant_id: tenantId,
      project_name: projectName,
      domain,
      daily_limit: 100,
      ...(dnsConnectionId ? { dns_connection_id: dnsConnectionId } : {}),
    }),
  });
  if (response.status !== 200 && response.status !== 202) {
    throw new Error("Onboarding request was not confirmed");
  }
  return response.json();
}
```
