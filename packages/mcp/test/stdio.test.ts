/**
 * The built server, over stdio, with the official MCP client: the bundle starts, negotiates the
 * protocol, and calls the REST API it is configured with. Here that API is a local stand-in; the
 * proof against the real Worker is scripts/proof/local.ts.
 */
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TOKEN = "c7s.tok_0000000000000000000000stdio.synthetic-stdio-secret-000000000000";
const bundle = fileURLToPath(new URL("../dist/core7send-mcp.mjs", import.meta.url));

let api: Server;
let url: string;
const seen: Array<{ method: string; path: string; authorized: boolean }> = [];

beforeAll(async () => {
  execFileSync(process.execPath, [fileURLToPath(new URL("../build.ts", import.meta.url))]);
  api = createServer((request, response) => {
    seen.push({
      method: request.method ?? "",
      path: request.url ?? "",
      authorized: request.headers.authorization === `Bearer ${TOKEN}`,
    });
    response.setHeader("content-type", "application/json");
    response.setHeader("x-request-id", "req_stdio");
    response.end(
      JSON.stringify({
        domains: [
          {
            name: "shop.example",
            status: "verified",
            mail_from_domain: "bounce.shop.example",
            verified_at: null,
            checked_at: null,
            sendable: true,
          },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => api.close(resolve));
});

async function connect(versionNegotiation?: { mode: "auto" | { pin: string } }) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bundle],
    env: { ...getDefaultEnvironment(), CORE7SEND_URL: url, CORE7SEND_TOKEN: TOKEN },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const client = new Client(
    { name: "core7send-stdio-test", version: "1" },
    versionNegotiation ? { versionNegotiation } : {},
  );
  await client.connect(transport);
  return { client, stderr: () => stderr };
}

describe("the built stdio server", () => {
  it("serves a 2025-era client through initialize", async () => {
    const { client, stderr } = await connect();
    expect(client.getProtocolEra()).toBe("legacy");
    expect(client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
    expect(client.getServerVersion()).toMatchObject({ name: "core7send", version: "0.1.0" });
    const result = await client.callTool({ name: "list_sending_domains", arguments: {} });
    expect(result.structuredContent).toMatchObject({ domains: [{ name: "shop.example" }] });
    await client.close();
    expect(stderr()).not.toContain("synthetic-stdio-secret");
    expect(seen.at(-1)).toEqual({ method: "GET", path: "/v1/domains", authorized: true });
  });

  it("serves a 2026-07-28 client through server/discover", async () => {
    const { client } = await connect({ mode: { pin: "2026-07-28" } });
    expect(client.getProtocolEra()).toBe("modern");
    expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "cancel_email",
      "get_email_status",
      "list_email_logs",
      "list_sending_domains",
      "send_email",
    ]);
    const result = await client.callTool({ name: "list_sending_domains", arguments: {} });
    expect(result.isError).toBeFalsy();
    await client.close();
  });

  it("refuses to start without its configuration", () => {
    let failed: { status: number | null; stderr: string } | null = null;
    try {
      execFileSync(process.execPath, [bundle], {
        env: { PATH: process.env.PATH ?? "" },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      const e = error as { status: number | null; stderr: Buffer };
      failed = { status: e.status, stderr: String(e.stderr) };
    }
    expect(failed?.status).toBe(1);
    expect(failed?.stderr).toMatch(/CORE7SEND_URL is not set/);
  });
});
