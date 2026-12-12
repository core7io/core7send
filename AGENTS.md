# Working in core7send

Read `README.md`, `docs/SELF_HOSTING.md`, `docs/ARCHITECTURE.md`, and `docs/API.md` before changing this repository.

## Stage: validate

Core7 Send is in active validation with internal Core7 callers (`core7web`'s email module and
`core7mail`). Keep working for them: `POST /v1/messages` with its bearer tokens and scopes,
`Idempotency-Key` and `not_after`, the responses documented in `docs/API.md`, delivery status,
the `c7send domain add --json` plan output, the MCP tools, and suppressions and withdrawals. A
change to any of those updates callers in the same change or preserves the existing form until they
move. Everything else may change freely. Live-provider runs are checkpoints, never routine tests.
A change to the send path proves before it reaches real recipients that it cannot send wrongly, or
that queued mail can be cancelled.

## Engineering boundaries

- Tenant identity and permissions come from verified credentials, never trusted request fields.
  Test cross-tenant access and domain authorization explicitly.
- Persist message acceptance and its outbox atomically before sending.
- Provider timeouts can mean the email was sent. Preserve uncertain outcomes; never silently retry
  them or route around a provider suspension.
- Subscription withdrawals and suppressions survive provider changes.
- Keep this service independent of WordPress and of any single Core7 application.
- Keep credentials, recipient data, and message contents out of source, logs, model context, and
  test evidence. Use synthetic data and redacted fixtures.
- Tests and local dev default to `DELIVERY_MODE=capture`. Deployments, live sends, and DNS changes
  must stay within the explicitly authorized task and environment.
- Preserve Apache-2.0 licensing and attribution (`LICENSE`, `NOTICE`).
- Report evidence accurately. Do not claim runtime verification from static review.

## Working here

- Keep implementation work on a branch and use a pull request.
- Fast gate: `pnpm verify`. End-to-end local runtime check: `pnpm proof:local`.
- Keep worktrees inside `.worktrees/` or `.claude/worktrees/` (both gitignored), and never run
  Git in a parent multi-repo directory.
- `t3.json` defines install, dev, verify, and local-proof scripts (`runOnWorktreeCreate: true`,
  `async: false`).

## Shared guidance

If the Core7 Way MCP server is available, start each task with its `context`
tool using project `core7send` and a short, non-sensitive description.
Use `get` with the returned revision for relevant guides and Skills. Refresh
context if the revision changes. This project's instructions take precedence.
If Way is unavailable, continue with this guide.
