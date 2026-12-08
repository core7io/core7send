---

name: core7send-mcp-setup
description: Install, configure, or troubleshoot the Core7send stdio MCP server using a scoped application token and a non-sending connection check. Use for host configuration, token-file setup, missing tools, or authentication errors. Does not provision SES infrastructure or authorize live test mail.
---

# Core7send MCP setup

The server is `core7send-mcp`, supplied by the `@core7send/mcp` package. It speaks stdio and
requires Node.js 20 or newer. Use the repository or a packed tarball; do not assume the package
is published on npm yet. From a Core7 Send checkout, build and pack with:

```sh
pnpm --filter @core7send/mcp pack --pack-destination build/packages
npm install -g build/packages/core7send-mcp-0.1.0.tgz
```

Use the package's current version if it differs. An existing project-local installation is
also valid. Consult the host's actual configuration format before editing it; preserve other
servers and user settings.

## Credential and configuration

Use an application token issued by the operator for the intended project. Never use ADMIN_TOKEN,
AWS credentials, DNS tokens, or an admin endpoint as the MCP credential. The default scopes are
`messages:send,messages:read,domains:read`; cancellation and logs require explicit grants
`messages:cancel` and `logs:read`. Restrict domains, cap, and expiry to the operator's task.

Prefer a private token file (mode 0600 in a private directory) supplied to the process via
`CORE7SEND_TOKEN_FILE`. `CORE7SEND_TOKEN` is an alternative; do not configure both. Do not read
or print the token into model context, logs, command arguments, or screenshots. Use a private
process to transfer an existing secret into the file. A token is opaque: its string does not
prove whether it is a test or live credential. Get that fact from issuance metadata.

Example generic host configuration, using synthetic paths:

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

The URL must be HTTPS, except HTTP on localhost/loopback. Do not put credentials, query strings,
or fragments in the URL. Optional `CORE7SEND_TIMEOUT_MS` is 1000–60000, default 10000.
The process writes only protocol traffic to stdout. Do not add shell output around it.

## Verify and troubleshoot

Reconnect the host, discover tools, then call `list_sending_domains`. The current server offers
five tools: send, status, domains, cancellation, and logs. A confirmed test token can exercise a
synthetic email: it must reach `captured` and never a live provider. A read-only check is enough
when no test token is available. Installation alone is not authorization for a live email.

- Missing executable: resolve the installed binary or use its absolute path; preserve stdio.
- Startup credential error: check that exactly one token source is configured, the file exists
  and is privately readable, and the URL/timeout are valid. Report the error class, not secrets.
- 401/revoked/expired: have the operator issue a replacement with the same intended grants;
  switch the host, then revoke the old token. The server itself cannot mint credentials.
- 403/insufficient_scope: request the needed grant from the operator. Do not replace the token with
  broader admin credentials. Holds require operator remediation.
- Network/timeout/5xx on send: acceptance is unknown. Preserve the original idempotency key;
  reconnecting or rotating a credential does not justify a new key.

The package includes these portable skills in `dist/skills`. Copy the skill folders into the
host's supported skill directory if needed. A skill does not create an MCP connection: host
configuration and discovery remain separate. Use `core7send-mcp` for ongoing operation.
