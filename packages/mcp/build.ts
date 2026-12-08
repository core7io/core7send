/**
 * Bundles the server into one file, dist/core7send-mcp.mjs. The SDK client and the contracts are
 * compiled in from their TypeScript source; the MCP server SDK and zod stay runtime dependencies,
 * installed from npm at the versions package.json pins.
 */

import { cp, rm } from "node:fs/promises";
import { build } from "esbuild";

await build({
  entryPoints: [new URL("./src/main.ts", import.meta.url).pathname],
  outfile: new URL("./dist/core7send-mcp.mjs", import.meta.url).pathname,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  conditions: ["@core7send/source"],
  external: ["@modelcontextprotocol/server", "zod"],
  legalComments: "none",
  logLevel: "warning",
});
await rm(new URL("./dist/skills/", import.meta.url), { recursive: true, force: true });
for (const name of ["core7send-mcp", "core7send-mcp-setup"]) {
  await cp(
    new URL(`../../skills/${name}/`, import.meta.url),
    new URL(`./dist/skills/${name}/`, import.meta.url),
    { recursive: true },
  );
}
