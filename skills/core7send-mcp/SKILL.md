---

name: core7send-mcp
description: Use the Core7send MCP server to send authorized transactional email, recover an uncertain request, inspect delivery, cancel queued mail, or query redacted email request logs. Applies to an existing Core7send connection; use core7send-mcp-setup for installation and credentials. Campaigns, audience selection, and subscription policy belong to the calling application.
---

# Core7send MCP

Discover the connected server's tools before calling them. Tool prefixes depend on the host;
use the actual callable names. This server provides `send_email`, `get_email_status`,
`list_sending_domains`, `cancel_email`, and `list_email_logs`. Older servers may offer only the
first three. Do not invent missing tools or replace an application credential with admin access.

The host supplies one application credential. It determines project, domains, scopes, cap,
expiry, and live/test mode. Tool arguments cannot select a different tenant or credential.
Keep tokens, recipient data, subjects, and message bodies out of diagnostics and saved evidence.

## Send and recover

Use the user's authorized recipient and content. An authorized send within the configured
credential's grants does not require another per-email confirmation. If recipient or content
is missing, obtain that information before sending. Do not send a live test just to prove the
connection works; use a confirmed test credential for capture checks.

1. Read `list_sending_domains` when the sending domain or its readiness is uncertain. Choose
   an authorized domain with `sendable: true`. A provider hold or suspension requires operator
   resolution; do not switch providers, tenants, or domains to bypass it.
2. Use a stable `idempotency_key` for the business operation, such as `order-1001-shipped`.
   Store/reuse that key; avoid personal data in it. Never generate a fresh key for a retry.
3. Call `send_email` with exactly one recipient, a subject, and text and/or HTML. Set `sensitive`
   for sign-in/reset links and set `not_after` when freshness matters. Do not add tenant IDs,
   credentials, or unsupported fields.
4. Interpret `accepted` as durable queue acceptance; `replayed` returns the original message.
   Neither proves delivery. Report only the fact the tool returned.
5. If `unknown`, preserve the key and unchanged content. Read `get_email_status` with that key
   or retry the identical send. The server retries an unknown answer once automatically.
   `retry_error` describes a refused retry; it does not prove the first request was unaccepted.
6. If `rejected`, follow `error.retryable` and `retry_after_seconds`. A credential problem needs
   operator action. Correct an invalid request before retrying; reuse a key only with its
   original content after acceptance.

`get_email_status` takes exactly one of `id` and `idempotency_key`. Status `sent` means SES
accepted it. `delivery: delivered` means a provider delivery event arrived; it does not prove
that a person read it. `uncertain` means SES may have accepted it and Core7send will not resend
it automatically. `held` means Core7 Send's content screen kept mail sent with `screen: "visitor_content"` from sending (`error` says why); only an operator can release it, so don't resend it under a new key. An empty lookup applies only within this credential's visibility.

## Cancel and diagnose

`cancel_email({id})` requires `messages:cancel`. It succeeds only while queued, then returns
`status: failed` with `error: cancelled_by_application`. Repeating that cancellation is safe.
A 409 means it cannot be recalled. If cancellation is unknown, repeat it with the same ID or
read status; do not report success without confirmation. Subscription withdrawals belong to
the app: it must stop future enqueues as well as cancel known queued IDs.

`list_email_logs({limit?, before?})` requires `logs:read`; limits are 1–100. Pass the returned
`page.next` as `before` for older entries. Logs contain IDs, route patterns, status/error codes,
and timings for this credential and project, retained for 30 days. They contain no email
contents or recipients, and they are asynchronously persisted. Use `request_id` to correlate
with operator diagnostics. Logs are request evidence; delivery status comes from message status.

Do not treat credential scopes as evidence that an arbitrary new campaign or recipient list
is authorized. Preserve the user's task and the application's subscription decisions.
