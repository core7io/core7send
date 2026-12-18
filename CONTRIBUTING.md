# Contributing

Thank you for contributing to Core7 Send.

## Toolchain

Node.js 24 (`>=24.21.0 <25`) and pnpm 12 are pinned in `.mise.toml` (and `packageManager` in
`package.json`). After cloning:

```sh
mise install
pnpm install --frozen-lockfile
```

## Verification

Run the fast gate and local runtime proof before opening a pull request:

```sh
pnpm verify       # Biome check, contract drift check, all typechecks, all unit/integration suites
pnpm proof:local  # End-to-end local Worker, packed SDK, and installed MCP server proof (capture mode)
pnpm proof:connection -- <command>  # A local Worker at a synthetic HTTPS origin with a connection grant, for testing a workspace client
```

To auto-format files with Biome:

```sh
pnpm format
```

When changing `@core7send/contracts`, regenerate the derived OpenAPI schema and SDK wire types and
commit the updated files:

```sh
pnpm contracts
```

## Pull requests

1. Branch from `main`.
2. Keep changes focused and add or update tests for behavior changes.
3. Preserve the `/v1/*` API wire contract, tenant isolation boundaries, and uncertain-outcome safety rules.
4. Run `pnpm verify` and `pnpm proof:local` so CI passes cleanly.
5. Keep secrets, real recipient data, personal emails, and account IDs out of code, tests, and config templates.

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
