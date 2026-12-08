# @core7send/client

A dependency-free client for the [Core7 Send API](../../docs/API.md), webhook
verification, and an EmDash email provider plugin. It runs on Cloudflare Workers, Node.js 24, and
browsers. Its wire types (`SendEmailRequest`, `MessageStatus`, `Domain`, the error catalog) are
generated from the API's contract, so they match the OpenAPI document the Worker serves.

Not yet published to npm; pack a tarball from this repository
(`pnpm --filter @core7send/client pack`), install from your own package registry, or vendor `src/`.

## Sending

```ts
import { Core7SendClient } from "@core7send/client";

const core7send = new Core7SendClient({ url: env.CORE7SEND_URL, token: env.CORE7SEND_TOKEN });

const result = await core7send.send(
  { from: "Brand <hello@brand.example>", to: "customer@example.org", subject: "Hi", text: "Hello" },
  { idempotencyKey: `order-${orderId}-confirmation` },
);

if (result.ok) {
  // Accepted durably (or `replayed`: this key was accepted before). result.message.status is
  // "queued", or "suppressed" for a known-bad address. Accepted is not delivered. Mail sent with
  // `screen: "visitor_content"` may become "held" when core7send's content screen holds it.
} else if (result.kind === "unknown") {
  // No usable answer: it may have been accepted. Retry later with the same idempotency key.
} else if (result.retryable) {
  // 429: retry after result.retryAfterSeconds, same key.
} else if (result.credentialProblem) {
  // 401 or 403: stop using this token until an operator fixes it, and keep the mail.
} else {
  // A definite refusal, such as an unverified domain: record it as failed.
}
```

Derive the idempotency key from the work, not from the attempt, so every retry of one email
uses one key. `send` throws only for a key that isn't 1 to 255 printable ASCII characters, before
anything is sent. `sendEmail` takes the API's own snake_case request instead of `send`'s
camelCase; `toSendEmailRequest` is the one place the two meet.

### What counts as known

A result is `rejected` only when core7send itself answered a 4xx with its complete error envelope:
string `code`, `message` and `request_id`, and a boolean `retryable`. These are all `unknown`,
because the message may have been accepted:

- no answer, a network error, or the timeout (5 seconds by default);
- any 5xx, even core7send's own `internal_error`, which can follow a commit;
- a 2xx whose body isn't a valid message status for the key that was sent;
- a redirect: the client never follows one, so the token is only ever sent to the base URL;
- a 4xx without that complete envelope, such as a proxy's error page;
- an answer over 1 MiB.

### Retrying an unknown send

Retry with the same key. Only an acceptance or a replay settles an unknown send. A refusal of the
retry doesn't: the first request may have committed before its answer was lost, and a revocation,
an expiry or a hold since then refuses the retry all the same. `retryOutcome` keeps such a send
`unknown` and carries the refusal as `retryRefused`, which says what to fix before trying again:

```ts
import { retryOutcome } from "@core7send/client";

let result = await core7send.send(message, { idempotencyKey });
if (!result.ok && result.kind === "unknown") {
  result = retryOutcome(result, await core7send.send(message, { idempotencyKey }));
}
// result.kind === "unknown" && result.retryRefused?.credentialProblem: the email may have been
// accepted; keep the key, and look it up with findMessage once a working token is in place.
```

The base URL must be `https`, or `http` to `localhost`, `127.0.0.1` or `[::1]`, and carry no
credentials, query or fragment.

## Reading

```ts
const status = await core7send.getMessage(id); // { ok: true, value: MessageStatus } | rejected | unknown
const found = await core7send.findMessage("order-1001-confirmation"); // value: MessageStatus | null
const domains = await core7send.listDomains(); // value: Domain[], with `sendable` per domain
```

Reads return the same `rejected` and `unknown` shapes as `send`; a message the token can't see is
`rejected` with `code: "not_found"`. `findMessage` recovers a lost send answer: `null` means
nothing was accepted under the key, so sending with it now is the first send.

## Webhooks

```ts
import { verifyWebhook } from "@core7send/client";

const body = await request.text();
const event = await verifyWebhook(env.CORE7SEND_WEBHOOK_SECRET, request.headers, body);
// Deduplicate on the webhook-id header; apply event.data.status and event.data.delivery.
```

## EmDash sites

`@core7send/client/emdash` registers core7send as EmDash's exclusive `email:deliver`
provider. EmDash's magic links, invites, recovery links, and notifications then go through
core7send.

```js
// astro.config.mjs
import { core7sendEmail } from "@core7send/client/emdash";

export default defineConfig({
  integrations: [
    emdash({
      plugins: [
        core7sendEmail({
          url: "https://core7send.example.workers.dev",
          from: { email: "hello@brand.example", name: "Brand" },
          replyTo: "owner@brand.example",
        }),
      ],
    }),
  ],
});
```

1. Activate the plugin under Admin > Extensions.
2. Paste the project's token into the plugin's **core7send token** setting. EmDash stores it
   encrypted with the site's `EMDASH_ENCRYPTION_KEY`. A `CORE7SEND_TOKEN` environment
   variable is used when the setting is empty. A token with only `messages:send`, limited to the
   site's domain, is enough.
3. Select the plugin under Settings > Email, and send the test email.

Use a test token for local and preview sites: core7send captures that mail, and
`c7send messages captured` shows it, links included.

Behavior worth knowing:

- Auth mail (EmDash source `system`) is sent as `sensitive`, so core7send drops its content
  once sent and never shows it to operators.
- EmDash sends each email once, with no outbox of its own, so each hook call is one email and
  gets a fresh idempotency key. If core7send is unreachable, the plugin retries once with the
  same key, inside EmDash's 5-second hook limit.
- core7send sends to one recipient per message, so a message with `cc` is refused.
- A suppressed recipient, an unverified domain, or a paused project makes the send throw, so
  EmDash reports the failure instead of claiming success. An unknown outcome throws too, saying
  the email may still be sent; when core7send refused the retry, such as for a revoked token, the
  error names that refusal without claiming the email wasn't accepted.

## Cancellation and request logs

`client.cancelMessage(id)` atomically stops queued mail with an explicit `messages:cancel`
grant. A success returns `failed` / `cancelled_by_application`; a 409 means it cannot be
recalled, and an unknown result needs retry/status recovery. Repeating cancellation is safe.
`client.listLogs({limit: 50, before})` needs `logs:read` and returns a typed redacted page.
Use `value.next` for older entries. Both return the SDK's `ReadResult` union.
Backend provisioning uses the separate [administration API](../../docs/ONBOARDING.md);
this application SDK never handles provider-management credentials.
