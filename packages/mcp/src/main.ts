#!/usr/bin/env node
/**
 * core7send-mcp: a local stdio MCP server for core7send. An agent host starts it with the
 * credential in its environment; see packages/mcp/README.md. stdout carries only the protocol;
 * problems go to stderr, without the token or any message content.
 */
import { readFileSync, statSync } from "node:fs";
import { Core7SendClient } from "@core7send/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import packageJson from "../package.json" with { type: "json" };
import { readConfig } from "./config.ts";
import { buildServer } from "./server.ts";

function fail(message: string): never {
  process.stderr.write(`core7send-mcp: ${message}\n`);
  process.exit(1);
}

let client: Core7SendClient;
try {
  const config = readConfig({
    env: process.env,
    readFile: (path) => readFileSync(path, "utf8"),
    fileMode: (path) => statSync(path).mode,
  });
  for (const warning of config.warnings) process.stderr.write(`core7send-mcp: ${warning}\n`);
  client = new Core7SendClient({
    url: config.url,
    token: config.token,
    timeoutMs: config.timeoutMs,
  });
} catch (error) {
  fail(error instanceof Error ? error.message : "invalid configuration");
}

serveStdio(() => buildServer(client, packageJson.version), {
  // Only the error's class: a protocol error's message can quote the input it failed on.
  onerror: (error) => process.stderr.write(`core7send-mcp: ${error.name}\n`),
});
