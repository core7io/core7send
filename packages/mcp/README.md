# core7send-mcp

A local MCP server that lets an agent send transactional email through core7send, read what
happened to it, cancel queued mail, and query request logs. It speaks MCP over stdio, so an agent
host starts it as a child process. It is a thin,
stateless bridge to the core7send API: no queue, no database, no provider access of its own.

The credential is an ordinary core7send application token, issued by the operator with exactly
the grants the agent should have. Issuing it is the owner's pre-authorization: the agent sends
without asking per email, within the token's scopes, domains, daily cap and expiry, which the
core7send Worker enforces.

## Tools

| Tool                   | Does                                                           | Needs             |
| ---------------------- | -------------------------------------------------------------- | ----------------- |
| `send_email`           | Sends one email to one recipient under an `idempotency_key`.   | `messages:send`   |
| `get_email_status`     | Reads a message by `id` or by `idempotency_key` (exactly one). | `messages:read`   |
| `list_sending_domains` | Lists the domains the token may send from, with `sendable`.    | `domains:read`    |
| `cancel_email`         | Cancels a queued message by ID; cannot recall dispatched mail. | `messages:cancel` |
| `list_email_logs`      | Reads redacted request metadata with backward pagination.      | `logs:read`       |

Every tool has an input and an output schema, built from the API's contract, and returns
structured content (also as JSON text, for hosts that show only text). Arguments outside the
schema, such as a token or a tenant id, are refused before anything is sent.

`send_email` answers with `outcome`:

- `accepted`: core7send stored it durably for sending. Not delivery: `get_email_status` shows
  `status` (the handoff to SES) and `delivery` (what happened at the recipient).
- `replayed`: this `idempotency_key` was already accepted with the same content; this is the
  original, and nothing is sent twice.
- `rejected`: refused, with `error.code`, `error.retryable` and `error.credential_problem`.
- `unknown`: no usable answer, and the one automatic retry with the same key didn't settle it. It
  may have been accepted. Call again with the same key and content, or look it up by key. If
  core7send refused the retry, such as for a token revoked or expired since the first request,
  `retry_error` holds that refusal: what to fix before trying again, not a sign that the email
  wasn't accepted.

The `idempotency_key` names the email's business purpose, such as `order-1001-shipped`, and stays
the same on every retry of that email. The server never makes one up.

## Install

From this repository:

```sh
pnpm --filter @core7send/mcp pack --pack-destination build/packages
npm install -g build/packages/core7send-mcp-0.1.0.tgz   # or add the tarball to a project
```

The tarball holds one bundled server and two portable skill folders; installing it brings its runtime dependencies,
`@modelcontextprotocol/server` and `zod`, at the pinned versions. Node.js 20 or later.

## Configure

| Variable               | Meaning                                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `CORE7SEND_URL`        | The core7send Worker, such as `https://core7send.example.workers.dev`. https only, except for `localhost`.                                 |
| `CORE7SEND_TOKEN`      | The application token.                                                                                                                     |
| `CORE7SEND_TOKEN_FILE` | Instead of `CORE7SEND_TOKEN`: a file holding it, readable only by you (`chmod 600`). Keeps the token out of the host's configuration file. |
| `CORE7SEND_TIMEOUT_MS` | Per-request timeout, 1000 to 60000. Default 10000.                                                                                         |

Issue a token for the agent, narrowed to what it needs:

```sh
pnpm c7send token create --project <project id> --label "support agent" \
  --scopes messages:send,messages:read,domains:read --domains brand.example \
  --daily-limit 50 --expires-in 30d
```

Claude Code:

```sh
claude mcp add core7send --env CORE7SEND_URL=https://core7send.example.workers.dev \
  --env CORE7SEND_TOKEN_FILE=$HOME/.config/core7send/agent.token -- core7send-mcp
```

Claude Desktop, or another host with a JSON configuration:

```json
{
  "mcpServers": {
    "core7send": {
      "command": "core7send-mcp",
      "env": {
        "CORE7SEND_URL": "https://core7send.example.workers.dev",
        "CORE7SEND_TOKEN_FILE": "/home/you/.config/core7send/agent.token"
      }
    }
  }
}
```

Try it first with a test token (`--test`): core7send captures that mail and never sends it.

## Skills

Portable usage and setup skills are maintained in [skills/](../../skills/).
The tarball includes both folders in `dist/skills`; copy them to the host's skill directory.
`core7send-mcp` covers sending, unknown outcomes, delivery, cancellation and logs.
`core7send-mcp-setup` covers credentials, host configuration and capture verification.
Skills guide use of a connected server; they do not configure its credentials automatically.

Cancellation succeeds as `failed` / `cancelled_by_application`; a 409 means the message cannot
be recalled. An unknown cancellation remains unconfirmed. Log queries take `limit` (1–100)
and `before`, returning `page.next` for older entries. Both scopes are opt-in; existing tokens
keep their original grants.

## Protocol

Built on the official TypeScript MCP SDK, `@modelcontextprotocol/server` 2.2.0. Observed with the
SDK's own client over stdio: a default (2025-era) client negotiates protocol version
`2025-11-25` through `initialize`, and a client pinned to `2026-07-28` is served through
`server/discover`. By the SDK's source, its `initialize` list also has `2025-06-18`, `2025-03-26`,
`2024-11-05` and `2024-10-07`; those weren't exercised. The server offers tools only: no
resources, prompts, sampling, elicitation or tasks.

## What it never does

- Take the credential from a tool argument, or put it in a result, a log or stderr.
- Write anything but the protocol to stdout. Startup problems go to stderr and exit with 1;
  protocol errors are reported by class only, since their messages can quote input.
- Follow a redirect, or send the token anywhere but `CORE7SEND_URL`.
- Retry anything but an unknown outcome, once, with the same key, or report a refused retry as
  the outcome of a send whose first answer was lost.
