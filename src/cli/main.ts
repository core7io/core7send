#!/usr/bin/env node
/**
 * c7send: the operator CLI.
 *
 * Provisioning runs here, on the operator's machine, with the operator's own AWS and
 * Cloudflare credentials. The deployed Worker never holds rights to create identities or
 * tenants, change reputation policies, or edit DNS. See docs/CLI.md.
 */
import { open, readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { CliError } from "./context.ts";
import { run } from "./run.ts";

run(process.argv.slice(2), {
  env: process.env,
  fetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
  sleep: (ms) => sleep(ms),
  out: (line) => console.log(line),
  readFile: (path) => readFile(path, "utf8"),
  writeNewFile: async (path, data) => {
    // "wx": fail if the file exists. 0o600: readable only by the operator.
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(data, "utf8");
    } finally {
      await handle.close();
    }
  },
}).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    if (error instanceof CliError) {
      console.error(`c7send: ${error.message}`);
      process.exitCode = error.exitCode;
    } else {
      console.error(error);
      process.exitCode = 1;
    }
  },
);
