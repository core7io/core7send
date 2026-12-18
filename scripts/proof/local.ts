/**
 * The local runtime proof: no credentials, no remote effects, no mail sent.
 *
 * 1. Packs @core7send/client and @core7send/mcp and installs both tarballs, offline, into a
 *    fresh directory.
 * 2. Starts the Worker with `wrangler dev --local` in capture mode, on a fresh local D1 with every
 *    migration applied.
 * 3. Creates synthetic tenants, projects, domains and tokens through the operator API and the
 *    c7send CLI.
 * 4. Drives the REST API through the packed SDK, and the installed core7send-mcp over stdio
 *    through the official MCP client, in both protocol eras.
 * 5. Loses the answer to an MCP send after the Worker committed it, and revokes the token before
 *    the retry, through a relay between the installed server and the Worker.
 * 6. Sends oversized bodies over raw sockets, runs a modest burst, and checks that no log holds a
 *    token, a key, an address or content.
 *
 * `pnpm proof:local` prints PASS or FAIL lines with counts and timings only, and writes
 * build/proof/<run>/summary.json. Synthetic tokens, keys, addresses and content stay in this
 * process and the processes it starts. Exit code 0 only when every check passed.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { connect as tcpConnect } from "node:net";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assert,
  check,
  type DevServer,
  lossyRelay,
  percentile,
  pool,
  results,
  run,
  sleep,
  startWorker,
  until,
} from "./lib.ts";

type Sdk = typeof import("@core7send/client");
type Json = Record<string, unknown>;

const root = fileURLToPath(new URL("../..", import.meta.url));
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const dir = join(root, "build", "proof", runId);
const marker = `p${randomUUID().slice(0, 8)}`;
const secrets: string[] = [];

/** The environment children get: no cloud credentials, so nothing they run can reach an account. */
const childEnv: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !/^(AWS_|CLOUDFLARE_|CF_|CORE7SEND_)/.test(name) && name !== "WRANGLER_API_TOKEN",
  ),
);

const DOMAIN_A = "proof-a.example";
const DOMAIN_A2 = "proof-a2.example";
const DOMAIN_B = "proof-b.example";

function email(from: string, n: number | string, overrides: Json = {}) {
  return {
    from: `Proof <hello@${from}>`,
    to: `recipient-${marker}-${n}@example.test`,
    subject: `Subject ${marker} ${n}`,
    text: `Body ${marker} ${n}`,
    ...overrides,
  };
}

const key = (name: string) => `${marker}-${name}`;

async function main(): Promise<number> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const packDir = join(dir, "packages");
  const installDir = join(dir, "install");
  const state = join(dir, "state");
  await mkdir(packDir, { recursive: true });
  await mkdir(installDir, { recursive: true });
  const facts: Json = { run: runId };

  let sdk: Sdk | undefined;
  let mcpBin = "";
  await check("packages pack and install offline from their tarballs", async () => {
    await run("pnpm", ["--filter", "@core7send/client", "pack", "--pack-destination", packDir], {
      cwd: root,
      env: childEnv,
    });
    await run("pnpm", ["--filter", "@core7send/mcp", "pack", "--pack-destination", packDir], {
      cwd: root,
      env: childEnv,
    });
    const clientTgz = join(packDir, "core7send-client-0.1.0.tgz");
    const mcpTgz = join(packDir, "core7send-mcp-0.1.0.tgz");
    const mcpFiles = (await run("tar", ["-tzf", mcpTgz])).trim().split("\n");
    for (const name of ["core7send-mcp", "core7send-mcp-setup"])
      assert(
        mcpFiles.includes(`package/dist/skills/${name}/SKILL.md`),
        `the ${name} skill is shipped`,
      );
    assert(
      mcpFiles.every((f) =>
        /^package\/(package\.json|README\.md|LICENSE|NOTICE|dist\/core7send-mcp\.mjs|dist\/skills\/(?:core7send-mcp|core7send-mcp-setup)\/(?:SKILL\.md|agents\/openai\.yaml))$/.test(
          f,
        ),
      ),
      "the MCP tarball holds only package metadata, bundle and portable skills",
    );
    await writeFile(
      join(installDir, "package.json"),
      JSON.stringify({
        name: "core7send-proof-install",
        private: true,
        type: "module",
        dependencies: {
          "@core7send/client": `file:${clientTgz}`,
          "@core7send/mcp": `file:${mcpTgz}`,
        },
      }),
    );
    let mode = "offline";
    try {
      await run("pnpm", ["install", "--offline", "--ignore-workspace"], {
        cwd: installDir,
        env: childEnv,
      });
    } catch {
      mode = "prefer-offline";
      await run("pnpm", ["install", "--prefer-offline", "--ignore-workspace"], {
        cwd: installDir,
        env: childEnv,
      });
    }
    mcpBin = join(installDir, "node_modules/@core7send/mcp/dist/core7send-mcp.mjs");
    assert(existsSync(join(installDir, "node_modules/.bin/core7send-mcp")), "the bin is linked");
    sdk = (await import(
      pathToFileURL(join(installDir, "node_modules/@core7send/client/dist/index.js")).href
    )) as Sdk;
    facts.install = mode;
    return { mcp_files: mcpFiles.length, install: mode };
  });
  if (!sdk) return finish(facts);
  const { Core7SendClient } = sdk;

  await check(
    "SDK (packed): a 4xx is a refusal only with every field of core7send's error envelope",
    async () => {
      const complete = {
        code: "insufficient_scope",
        message: "synthetic refusal",
        request_id: "req_synthetic",
        retryable: false,
      };
      const malformed: unknown[] = [
        { error: { code: "proxy_denied", message: "synthetic proxy denial" } },
        { error: { ...complete, request_id: undefined } },
        { error: { ...complete, retryable: undefined } },
        { error: { ...complete, retryable: "false" } },
        { error: { ...complete, request_id: 7 } },
        { error: { ...complete, code: undefined } },
        { error: { ...complete, message: null } },
        complete,
      ];
      // A scripted answer per call: no network, nothing leaves this process.
      const answers = [...malformed, { error: complete }];
      const stubbed = new Core7SendClient({
        url: "https://core7send.invalid",
        token: "c7s.tok_proof.synthetic",
        fetch: async () =>
          new Response(JSON.stringify(answers.shift()), {
            status: 403,
            headers: { "content-type": "application/json" },
          }),
      });
      let refusals = 0;
      for (let i = 0; i < malformed.length; i++) {
        const sent = await stubbed.sendEmail(email(DOMAIN_A, "envelope"), {
          idempotencyKey: key("envelope"),
        });
        if (sent.ok || sent.kind !== "unknown" || sent.reason !== "http_403") refusals++;
      }
      assert(
        refusals === 0,
        `every incomplete envelope is unknown (${refusals} of ${malformed.length} were refusals)`,
      );
      const definite = await stubbed.sendEmail(email(DOMAIN_A, "envelope"), {
        idempotencyKey: key("envelope"),
      });
      assert(
        !definite.ok &&
          definite.kind === "rejected" &&
          definite.code === complete.code &&
          definite.requestId === complete.request_id &&
          definite.retryable === false,
        "the complete envelope is a refusal, with its own request id and retry guidance",
      );
      return { unknown: malformed.length, rejected: 1 };
    },
  );

  // Fresh local D1 with every migration, and synthetic service secrets for this run only.
  const adminToken = randomBytes(24).toString("hex");
  secrets.push(adminToken);
  const envFile = join(dir, "worker.env");
  await writeFile(
    envFile,
    `ADMIN_TOKEN=${adminToken}\nINGRESS_KEY=${randomBytes(24).toString("hex")}\n` +
      `WEBHOOK_SECRET_KEY=${randomBytes(32).toString("base64")}\n`,
    { mode: 0o600 },
  );
  const wrangler = (args: string[]) =>
    run("pnpm", ["exec", "wrangler", ...args], {
      cwd: root,
      env: { ...childEnv, WRANGLER_SEND_METRICS: "false" },
    });

  let worker: DevServer | undefined;
  await check(
    "wrangler dev starts in capture mode on fresh local D1 with migrations 0001-0006, 0008 and 0009",
    async () => {
      const applied = await wrangler([
        "d1",
        "migrations",
        "apply",
        "core7send",
        "--local",
        "--persist-to",
        state,
      ]);
      const migrations = new Set(applied.match(/000\d_[a-z_]+\.sql/g) ?? []).size;
      assert(migrations >= 8, "eight migrations applied");
      worker = await startWorker({
        root,
        persistTo: state,
        envFile,
        logFile: join(dir, "wrangler.log"),
      });
      const health = (await (await fetch(`${worker.url}/health`)).json()) as Json;
      assert(health.delivery_mode === "capture", "the Worker captures");
      return { migrations, delivery_mode: String(health.delivery_mode) };
    },
  );
  if (!worker) return finish(facts);
  const base = worker.url;

  try {
    await prove(sdk, Core7SendClient, base, adminToken, state, wrangler, mcpBin, facts);
  } finally {
    await worker.stop();
    await rm(envFile, { force: true });
  }

  await check("no log line holds a token, key, address, subject or body", async () => {
    const log = await readFile(join(dir, "wrangler.log"), "utf8");
    const requests = log.split("\n").filter((line) => line.includes('"event":"request"')).length;
    assert(requests > 100, "the Worker logged its requests");
    for (const secret of secrets) assert(!log.includes(secret), "no credential in the Worker log");
    assert(!log.includes(marker), "no key, address, subject or body in the Worker log");
    return { request_lines: requests, secrets_checked: secrets.length };
  });

  return finish(facts);
}

async function prove(
  sdk: Sdk,
  Core7SendClient: Sdk["Core7SendClient"],
  base: string,
  adminToken: string,
  state: string,
  wrangler: (args: string[]) => Promise<string>,
  mcpBin: string,
  facts: Json,
): Promise<void> {
  const admin = async <T = Json>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert(response.ok, `operator API ${method} ${path.split("?")[0]} answered ${response.status}`);
    return (await response.json()) as T;
  };
  const cli = async <T = Json>(args: string[]): Promise<T> => {
    const out = await run(process.execPath, ["src/cli/main.ts", ...args, "--json"], {
      cwd: root,
      env: { ...childEnv, CORE7SEND_URL: base, CORE7SEND_ADMIN_TOKEN: adminToken },
    });
    return JSON.parse(out) as T;
  };

  // Synthetic tenants, projects, domains and tokens.
  const tokens: Record<string, { id: string; token: string }> = {};
  const issue = async (name: string, project: string, flags: string[] = []) => {
    const issued = await cli<{ id: string; token: string }>([
      "token",
      "create",
      "--project",
      project,
      "--label",
      `proof-${name}`,
      ...flags,
    ]);
    tokens[name] = { id: issued.id, token: issued.token };
    secrets.push(issued.token, issued.token.split(".")[2] as string);
  };
  let projectA = "";
  await check(
    "operator API and CLI set up two tenants, three domains and nine tokens",
    async () => {
      const tenantA = await admin<{ id: string }>("POST", "/admin/tenants", { name: "Proof A" });
      const tenantB = await admin<{ id: string }>("POST", "/admin/tenants", { name: "Proof B" });
      projectA = (
        await cli<{ id: string }>(["project", "create", "Proof A", "--tenant", tenantA.id])
      ).id;
      const projectB = (
        await cli<{ id: string }>(["project", "create", "Proof B", "--tenant", tenantB.id])
      ).id;
      for (const [project, name] of [
        [projectA, DOMAIN_A],
        [projectA, DOMAIN_A2],
        [projectB, DOMAIN_B],
      ] as const) {
        await admin("POST", "/admin/domains", {
          project_id: project,
          name,
          mail_from_domain: `bounce.${name}`,
        });
      }
      // In production SES verifies domains; here the harness marks its synthetic ones verified.
      const now = Date.now();
      await wrangler([
        "d1",
        "execute",
        "core7send",
        "--local",
        "--persist-to",
        state,
        "--command",
        `UPDATE domains SET status = 'verified', verified_at = ${now}, checked_at = ${now}`,
      ]);
      await issue("rest", projectA);
      await issue("agent", projectA, [
        "--scopes",
        "messages:send,messages:read,domains:read",
        "--domains",
        DOMAIN_A,
        "--daily-limit",
        "40",
        "--expires-in",
        "1d",
      ]);
      await issue("status", projectA, ["--scopes", "messages:read"]);
      await issue("capped", projectA, ["--daily-limit", "10"]);
      await issue("preview", projectA, ["--test"]);
      await issue("burst", projectA);
      await issue("revoke", projectA);
      await issue("expire", projectA, ["--expires-at", new Date(Date.now() + 4_000).toISOString()]);
      await issue("b", projectB);
      const listed = await cli<{ tokens: Json[] }>(["token", "list", "--project", projectA]);
      const agent = listed.tokens.find((t) => t.id === tokens.agent?.id);
      assert(listed.tokens.length === 8, "token list shows project A's eight tokens");
      assert(
        JSON.stringify(agent?.allowed_domains) === JSON.stringify([DOMAIN_A]) &&
          agent?.daily_limit === 40 &&
          agent?.state === "active",
        "token list shows the agent token's grants",
      );
      assert(!JSON.stringify(listed).includes("c7s."), "token list holds no token");
      return { tenants: 2, projects: 2, domains: 3, tokens: Object.keys(tokens).length };
    },
  );
  const token = (name: string) => tokens[name]?.token ?? "";
  const restA = new Core7SendClient({ url: base, token: token("rest") });
  const restB = new Core7SendClient({ url: base, token: token("b") });

  // REST through the packed SDK.
  let restId = "";
  await check("REST: send, same-key replay and changed-content conflict", async () => {
    const first = await restA.sendEmail(email(DOMAIN_A, "rest"), { idempotencyKey: key("rest") });
    assert(first.ok && !first.replayed, "the first send is accepted");
    restId = first.message.id;
    assert(first.requestId?.startsWith("req_"), "the answer carries a request id");
    const again = await restA.sendEmail(email(DOMAIN_A, "rest"), { idempotencyKey: key("rest") });
    assert(again.ok && again.replayed && again.message.id === restId, "the replay is the original");
    const changed = await restA.sendEmail(email(DOMAIN_A, "rest", { subject: "changed" }), {
      idempotencyKey: key("rest"),
    });
    assert(
      !changed.ok && changed.kind === "rejected" && changed.code === "idempotency_conflict",
      "changed content under the key conflicts",
    );
    return { accepted: 1, replayed: 1, conflicts: 1 };
  });

  await check(
    "REST: status by id and by key reaches captured through waitUntil dispatch",
    async () => {
      const waited = await until("REST message captured", async () => {
        const read = await restA.getMessage(restId);
        return read.ok && read.value.status === "captured";
      });
      const found = await restA.findMessage(key("rest"));
      assert(found.ok && found.value?.id === restId, "the key finds the message");
      const none = await restA.findMessage(key("never-sent"));
      assert(none.ok && none.value === null, "an unused key finds nothing");
      return { ms_to_captured: waited };
    },
  );

  await check(
    "REST: another tenant's token sees no message, key or domain of this one",
    async () => {
      const read = await restB.getMessage(restId);
      assert(!read.ok && read.kind === "rejected" && read.code === "not_found", "id not found");
      const found = await restB.findMessage(key("rest"));
      assert(found.ok && found.value === null, "key finds nothing");
      const domains = await restB.listDomains();
      assert(
        domains.ok && domains.value.map((d) => d.name).join() === DOMAIN_B,
        "only its own domain is listed",
      );
      const sent = await restB.sendEmail(email(DOMAIN_A, "cross"), {
        idempotencyKey: key("cross"),
      });
      assert(
        !sent.ok && sent.kind === "rejected" && sent.code === "domain_not_allowed",
        "can't send",
      );
      return { checks: 4 };
    },
  );

  await check("REST: forged tenant and project fields are refused, not ignored", async () => {
    let refused = 0;
    for (const forged of [{ tenant_id: "ten_x" }, { project_id: "prj_x" }]) {
      const response = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token("b")}`,
          "idempotency-key": key(`forged-${refused}`),
          "content-type": "application/json",
        },
        body: JSON.stringify({ ...email(DOMAIN_B, "forged"), ...forged }),
      });
      const body = (await response.json()) as { error: { code: string } };
      assert(response.status === 400 && body.error.code === "invalid_request", "refused");
      refused++;
    }
    return { refused };
  });

  await check("REST: scopes and sender grants are enforced by the Worker", async () => {
    const status = new Core7SendClient({ url: base, token: token("status") });
    const sent = await status.sendEmail(email(DOMAIN_A, "scope"), { idempotencyKey: key("scope") });
    assert(
      !sent.ok &&
        sent.kind === "rejected" &&
        sent.code === "insufficient_scope" &&
        sent.credentialProblem,
      "a status-only token can't send",
    );
    assert((await status.getMessage(restId)).ok, "a status-only token reads");
    const domains = await status.listDomains();
    assert(!domains.ok && domains.kind === "rejected", "a status-only token can't list domains");
    const agent = new Core7SendClient({ url: base, token: token("agent") });
    const outside = await agent.sendEmail(email(DOMAIN_A2, "grant"), {
      idempotencyKey: key("grant"),
    });
    assert(
      !outside.ok && outside.kind === "rejected" && outside.code === "domain_not_permitted",
      "the agent token can't send from a domain outside its grant",
    );
    return { checks: 4 };
  });

  await check("REST: revocation and expiry take effect on the next request", async () => {
    const revocable = new Core7SendClient({ url: base, token: token("revoke") });
    assert(
      (await revocable.sendEmail(email(DOMAIN_A, "rv1"), { idempotencyKey: key("rv1") })).ok,
      "the token sends before revocation",
    );
    await cli(["token", "revoke", tokens.revoke?.id ?? ""]);
    const after = await revocable.sendEmail(email(DOMAIN_A, "rv2"), { idempotencyKey: key("rv2") });
    assert(!after.ok && after.kind === "rejected" && after.code === "token_revoked", "revoked");
    const expiring = new Core7SendClient({ url: base, token: token("expire") });
    assert(
      (await expiring.sendEmail(email(DOMAIN_A, "ex1"), { idempotencyKey: key("ex1") })).ok,
      "the token sends before it expires",
    );
    await sleep(4_500);
    const expired = await expiring.sendEmail(email(DOMAIN_A, "ex2"), {
      idempotencyKey: key("ex2"),
    });
    assert(
      !expired.ok && expired.kind === "rejected" && expired.code === "token_expired",
      "expired",
    );
    return { revoked: 1, expired: 1 };
  });

  await check(
    "connections: a grant lists its domain and issues, replays and revokes a site token",
    async () => {
      const grant = await cli<{ id: string; connection: string; origin: string }>([
        "grant",
        "create",
        "--label",
        "Proof workspace",
        "--domains",
        DOMAIN_B,
      ]);
      secrets.push(grant.connection, grant.connection.split(".")[3] as string);
      assert(grant.origin === new URL(base).origin, "the grant is bound to this origin");
      const connection = async <T = Json>(method: string, path: string, body?: unknown) => {
        const response = await fetch(`${base}/v1/connections${path}`, {
          method,
          headers: {
            authorization: `Bearer ${grant.connection}`,
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: response.status, body: (await response.json()) as T };
      };
      const listed = await connection<{
        mode: string;
        domains: Array<{ name: string; projectId: string; ready: boolean }>;
      }>("GET", "/domains");
      assert(listed.status === 200 && listed.body.mode === "capture", "the grant lists in capture");
      assert(
        listed.body.domains.length === 1 &&
          listed.body.domains[0]?.name === DOMAIN_B &&
          listed.body.domains[0]?.ready,
        "only the approved domain, ready",
      );
      const request = {
        siteId: "proof-site",
        domain: DOMAIN_B,
        projectId: listed.body.domains[0]?.projectId,
      };
      const first = await connection<{ token: string }>("POST", "/sites", request);
      const again = await connection<{ token: string }>("POST", "/sites", request);
      secrets.push(first.body.token, first.body.token.split(".")[2] as string);
      assert(first.status === 200 && again.body.token === first.body.token, "a retry replays");
      const site = new Core7SendClient({ url: base, token: first.body.token });
      const sent = await site.sendEmail(email(DOMAIN_B, "site"), { idempotencyKey: key("site") });
      assert(sent.ok, "the site token sends from its domain");
      const refused = await site.sendEmail(email(DOMAIN_A, "site-a"), {
        idempotencyKey: key("site-a"),
      });
      assert(!refused.ok && refused.kind === "rejected", "the site token can't send from A");
      const revoked = await connection("DELETE", "/sites", request);
      assert(revoked.status === 200, "the workspace revokes the site token");
      const after = await site.sendEmail(email(DOMAIN_B, "site2"), {
        idempotencyKey: key("site2"),
      });
      assert(!after.ok && after.kind === "rejected" && after.code === "token_revoked", "revoked");
      await cli(["grant", "revoke", grant.id, "--site-tokens", "revoke"]);
      const gone = await connection<{ error: { code: string } }>("GET", "/domains");
      assert(gone.status === 401 && gone.body.error.code === "grant_revoked", "grant revoked");
      return { checks: 8 };
    },
  );

  await check("REST: a token's daily cap holds exactly under 40 concurrent sends", async () => {
    const capped = new Core7SendClient({ url: base, token: token("capped") });
    const sends = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        capped.sendEmail(email(DOMAIN_A, `cap-${i}`), { idempotencyKey: key(`cap-${i}`) }),
      ),
    );
    const accepted = sends.filter((s) => s.ok);
    const capRefusals = sends.filter(
      (s) => !s.ok && s.kind === "rejected" && s.code === "token_daily_limit_exceeded",
    );
    assert(accepted.length === 10 && capRefusals.length === 30, "exactly 10 accepted, 30 refused");
    const i = sends.findIndex((s) => s.ok);
    const replay = await capped.sendEmail(email(DOMAIN_A, `cap-${i}`), {
      idempotencyKey: key(`cap-${i}`),
    });
    assert(replay.ok && replay.replayed, "a replay at the cap returns the original");
    return { concurrent: 40, accepted: accepted.length, refused: capRefusals.length };
  });

  await check("REST: a test token's mail is captured, never sent", async () => {
    const preview = new Core7SendClient({ url: base, token: token("preview") });
    const sent = await preview.sendEmail(email(DOMAIN_A, "preview"), {
      idempotencyKey: key("preview"),
    });
    assert(sent.ok && sent.message.test, "accepted as test mail");
    await until("test mail captured", async () => {
      const read = await preview.getMessage(sent.message.id);
      return read.ok && read.value.status === "captured";
    });
    return { captured: 1 };
  });

  // The installed MCP server over stdio, through the official MCP client.
  const stderrs: string[] = [];
  const mcp = async (
    credential: { token?: string; tokenFile?: string },
    versionNegotiation?: { mode: { pin: string } },
    url = base,
  ) => {
    const env: Record<string, string> = { ...getDefaultEnvironment(), CORE7SEND_URL: url };
    if (credential.token) env.CORE7SEND_TOKEN = credential.token;
    if (credential.tokenFile) env.CORE7SEND_TOKEN_FILE = credential.tokenFile;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpBin],
      env,
      stderr: "pipe",
    });
    const index = stderrs.push("") - 1;
    transport.stderr?.on("data", (chunk) => {
      stderrs[index] += String(chunk);
    });
    const client = new Client(
      { name: "core7send-proof", version: "1" },
      versionNegotiation ? { versionNegotiation } : {},
    );
    await client.connect(transport);
    return client;
  };
  type ToolOutput = Json & { message?: Json | null; error?: Json | null };
  const call = async (client: Client, name: string, args: Json) => {
    const result = await client.callTool({ name, arguments: args });
    return {
      isError: result.isError === true,
      out: (result.structuredContent ?? {}) as ToolOutput,
    };
  };

  const agentClient = await mcp({ token: token("agent") });
  let mcpId = "";
  await check("MCP: the installed server negotiates 2025-11-25 and lists five tools", async () => {
    assert(agentClient.getProtocolEra() === "legacy", "the default client uses initialize");
    const version = agentClient.getNegotiatedProtocolVersion();
    assert(version === "2025-11-25", "negotiated 2025-11-25");
    const { tools } = await agentClient.listTools();
    assert(
      tools
        .map((t) => t.name)
        .sort()
        .join() === "cancel_email,get_email_status,list_email_logs,list_sending_domains,send_email",
      "five tools",
    );
    assert(
      tools.every((t) => t.outputSchema),
      "every tool has an output schema",
    );
    facts.mcp_legacy_version = String(version);
    return { protocol: String(version), tools: tools.length };
  });

  await check(
    "MCP: send_email accepts, replays under the same key, and refuses changed content",
    async () => {
      const args = { idempotency_key: key("mcp"), ...email(DOMAIN_A, "mcp") };
      const first = await call(agentClient, "send_email", args);
      assert(!first.isError && first.out.outcome === "accepted", "accepted");
      mcpId = String(first.out.message?.id);
      const again = await call(agentClient, "send_email", args);
      assert(
        again.out.outcome === "replayed" && again.out.message?.id === mcpId,
        "the replay returns the original",
      );
      const changed = await call(agentClient, "send_email", { ...args, subject: "changed" });
      assert(
        changed.isError &&
          changed.out.outcome === "rejected" &&
          changed.out.error?.code === "idempotency_conflict",
        "conflict",
      );
      return { accepted: 1, replayed: 1, conflicts: 1 };
    },
  );

  await check("MCP: get_email_status by id and key, and list_sending_domains", async () => {
    const waited = await until("MCP message captured", async () => {
      const read = await call(agentClient, "get_email_status", { id: mcpId });
      return read.out.found === true && read.out.message?.status === "captured";
    });
    const byKey = await call(agentClient, "get_email_status", { idempotency_key: key("mcp") });
    assert(byKey.out.found === true && byKey.out.message?.id === mcpId, "found by key");
    const domains = await call(agentClient, "list_sending_domains", {});
    const listed = domains.out.domains as Array<{ name: string; sendable: boolean }>;
    assert(
      listed.length === 1 && listed[0]?.name === DOMAIN_A && listed[0].sendable,
      "the agent sees only its granted, sendable domain",
    );
    const outside = await call(agentClient, "send_email", {
      idempotency_key: key("mcp-outside"),
      ...email(DOMAIN_A2, "mcp-outside"),
    });
    assert(outside.out.error?.code === "domain_not_permitted", "outside the grant is refused");
    return { ms_to_captured: waited };
  });

  await check(
    "MCP: a status-only credential, from a token file, can read but not send",
    async () => {
      const file = join(dir, "status.token");
      await writeFile(file, `${token("status")}\n`, { mode: 0o600 });
      await chmod(file, 0o600);
      const client = await mcp({ tokenFile: file });
      try {
        const sent = await call(client, "send_email", {
          idempotency_key: key("mcp-scope"),
          ...email(DOMAIN_A, "mcp-scope"),
        });
        assert(
          sent.isError &&
            sent.out.error?.code === "insufficient_scope" &&
            sent.out.error?.credential_problem === true,
          "insufficient_scope",
        );
        const read = await call(client, "get_email_status", { id: mcpId });
        assert(read.out.found === true, "reads the status");
      } finally {
        await client.close();
        await rm(file, { force: true });
      }
      return { refused: 1, read: 1 };
    },
  );

  await check(
    "MCP: another tenant's credential finds neither the message nor its key",
    async () => {
      const client = await mcp({ token: token("b") });
      try {
        const byId = await call(client, "get_email_status", { id: mcpId });
        const byKey = await call(client, "get_email_status", { idempotency_key: key("mcp") });
        assert(byId.out.found === false && byKey.out.found === false, "nothing found");
      } finally {
        await client.close();
      }
      return { found: 0 };
    },
  );

  await check("MCP: a 2026-07-28 client is served through server/discover", async () => {
    const client = await mcp({ token: token("agent") }, { mode: { pin: "2026-07-28" } });
    try {
      assert(client.getProtocolEra() === "modern", "modern era");
      const read = await call(client, "get_email_status", { id: mcpId });
      assert(read.out.found === true, "reads the status");
      facts.mcp_modern_version = String(client.getNegotiatedProtocolVersion());
    } finally {
      await client.close();
    }
    return { protocol: String(facts.mcp_modern_version) };
  });

  await check(
    "MCP: an answer lost after the commit stays unknown when the retry is refused, and the key holds one message",
    async () => {
      // The installed server reaches the Worker through a relay that loses the first send's
      // answer after the Worker gave it, and revokes the token, through the CLI, before the
      // server's retry with the same key.
      await issue("lost", projectA);
      const lostKey = key("mcp-lost");
      const relay = await lossyRelay(base, () => cli(["token", "revoke", tokens.lost?.id ?? ""]));
      const client = await mcp({ token: token("lost") }, undefined, relay.url);
      let sent: Awaited<ReturnType<typeof call>>;
      try {
        sent = await call(client, "send_email", {
          idempotency_key: lostKey,
          ...email(DOMAIN_A, "mcp-lost"),
        });
      } finally {
        await client.close();
        await relay.close();
      }
      assert(
        relay.lostStatus === 202,
        "the Worker accepted the first request before its answer was lost",
      );
      assert(
        relay.keys.length === 2 && relay.keys.every((k) => k === lostKey),
        "the server retried once, with the original key",
      );

      // The ledger: the first request committed, once, and its mail was captured.
      const reader = new Core7SendClient({ url: base, token: token("status") });
      const waited = await until("the lost send captured", async () => {
        const found = await reader.findMessage(lostKey);
        return found.ok && found.value?.status === "captured";
      });
      const listed = await admin<{ tokens: Array<{ id: string; used_last_24h: number }> }>(
        "GET",
        `/admin/tokens?project_id=${projectA}`,
      );
      const used = listed.tokens.find((t) => t.id === tokens.lost?.id)?.used_last_24h;
      assert(used === 1, "the ledger holds exactly one message from the token");

      // What the agent was told: not a refusal, but an unknown outcome with the retry's refusal
      // as guidance.
      const out = sent.out;
      assert(
        out.outcome !== "rejected",
        "a committed send whose answer was lost isn't reported as rejected",
      );
      assert(
        sent.isError && out.outcome === "unknown" && out.message === null && out.attempts === 2,
        "the outcome stays unknown after two requests",
      );
      const retryError = out.retry_error as Json | null | undefined;
      assert(
        out.error?.kind === "unknown" &&
          retryError?.code === "token_revoked" &&
          retryError.credential_problem === true,
        "the retry's refusal is kept as guidance, apart from the outcome",
      );
      const step = String(out.next_step);
      assert(
        step.includes("may have been accepted") && step.includes("idempotency_key"),
        "the next step says it may have been accepted and to keep the key",
      );
      return {
        worker_status: relay.lostStatus,
        requests: relay.keys.length,
        outcome: String(out.outcome),
        retry_refusal: String(retryError.code),
        messages_from_token: used,
        ms_to_captured: waited,
      };
    },
  );

  await check(
    "REST and MCP sends share one ledger and one capture path, each sent once",
    async () => {
      const listed = await admin<{
        messages: Array<{ id: string; status: string; attempts: number }>;
      }>("GET", `/admin/messages?project_id=${projectA}&limit=200`);
      const rest = listed.messages.find((m) => m.id === restId);
      const viaMcp = listed.messages.find((m) => m.id === mcpId);
      assert(rest?.status === "captured" && viaMcp?.status === "captured", "both captured");
      const captured = await admin<{ messages: Array<{ id: string }> }>(
        "GET",
        `/admin/captured?project_id=${projectA}&limit=200`,
      );
      const ids = new Set(captured.messages.map((m) => m.id));
      assert(ids.has(restId) && ids.has(mcpId), "both in the captured mail");
      const attempts = listed.messages
        .filter((m) => m.status === "captured")
        .map((m) => m.attempts);
      assert(
        attempts.every((a) => a === 1),
        "every captured message took one attempt",
      );
      return { captured: attempts.length };
    },
  );

  await check("MCP: 20 sequential sends", async () => {
    const latencies: number[] = [];
    for (let i = 0; i < 20; i++) {
      const started = performance.now();
      const sent = await call(agentClient, "send_email", {
        idempotency_key: key(`mcp-seq-${i}`),
        ...email(DOMAIN_A, `mcp-seq-${i}`),
      });
      latencies.push(performance.now() - started);
      assert(sent.out.outcome === "accepted", "accepted");
    }
    return { sends: 20, p50_ms: percentile(latencies, 50), max_ms: percentile(latencies, 100) };
  });
  await agentClient.close();

  await check("MCP: no server process printed a credential or content", async () => {
    const all = stderrs.join("\n");
    for (const secret of secrets) assert(!all.includes(secret), "no credential on stderr");
    assert(!all.includes(marker), "no content on stderr");
    return { processes: stderrs.length };
  });

  // Request bodies over raw sockets, as an untrusted client would send them.
  /** Sends `head`, then whatever `write` sends, and resolves on the answer's status line. */
  const raw = (
    head: string,
    write: (socket: ReturnType<typeof tcpConnect>, progress: { sent: number }) => Promise<unknown>,
  ) =>
    new Promise<{ status: number; sent: number; ms: number }>((resolve, reject) => {
      const { hostname, port } = new URL(base);
      const started = performance.now();
      const socket = tcpConnect(Number(port), hostname);
      let answer = "";
      const progress = { sent: 0 };
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        socket.destroy();
        const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(answer)?.[1] ?? 0);
        resolve({ status, sent: progress.sent, ms: Math.round(performance.now() - started) });
      };
      socket.on("data", (chunk) => {
        answer += String(chunk);
        if (/\r\n\r\n/.test(answer)) finish();
      });
      socket.on("error", () => finish());
      socket.on("close", () => finish());
      socket.on("connect", () => {
        socket.write(head);
        write(socket, progress).catch(() => undefined);
      });
      setTimeout(() => (done ? undefined : reject(new Error("no answer"))), 30_000);
    });
  const head = (extra: string, auth = true) =>
    `POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n` +
    `Idempotency-Key: ${key("raw")}\r\n${auth ? `Authorization: Bearer ${token("rest")}\r\n` : ""}${extra}\r\n`;

  // wrangler dev's local proxy hands the Worker a declared-length body only once all of it has
  // arrived, so these send it whole. The service tests show the Worker refuses an over-limit
  // declaration without reading; chunked bodies stream through and are cut off below.
  const whole =
    (size: number) => async (socket: ReturnType<typeof tcpConnect>, progress: { sent: number }) => {
      const chunk = Buffer.alloc(64 * 1024, 0x20);
      while (progress.sent < size && !socket.destroyed) {
        const n = Math.min(chunk.length, size - progress.sent);
        if (!socket.write(chunk.subarray(0, n))) await new Promise((r) => socket.once("drain", r));
        progress.sent += n;
      }
    };

  await check("bodies: an unauthenticated 2 MB body is refused with 401", async () => {
    const result = await raw(head("Content-Length: 2000000\r\n", false), whole(2_000_000));
    assert(result.status === 401, "401");
    return { status: result.status, ms: result.ms };
  });

  await check("bodies: a declared length over 1 MiB is refused with 413", async () => {
    const result = await raw(head("Content-Length: 2000000\r\n"), whole(2_000_000));
    assert(result.status === 413, "413");
    return { status: result.status, ms: result.ms };
  });

  await check("bodies: a chunked body is cut off once it passes 1 MiB", async () => {
    const chunk = Buffer.alloc(64 * 1024, 0x20);
    const limit = 16 * 1024 * 1024;
    const result = await raw(head("Transfer-Encoding: chunked\r\n"), async (socket, progress) => {
      let answered = false;
      socket.once("data", () => {
        answered = true;
      });
      while (!answered && progress.sent < limit && !socket.destroyed) {
        const header = `${chunk.length.toString(16)}\r\n`;
        const headerOk = socket.write(header);
        const chunkOk = socket.write(chunk);
        const endOk = socket.write("\r\n");
        const ok = headerOk && chunkOk && endOk;
        progress.sent += chunk.length;
        if (!ok) await new Promise((r) => socket.once("drain", r));
        // Let the proxy deliver its response before queuing another chunk. Flooding the
        // socket after the Worker cancels its reader can turn the local proxy's 413 into
        // a reset; this check measures bounded streaming reads, not socket-flood behavior.
        await sleep(2);
      }
    });
    assert(result.status === 413, `413 (received ${result.status})`);
    assert(result.sent < limit, "answered before the client finished sending");
    return {
      status: result.status,
      client_kib_queued_before_answer: Math.round(result.sent / 1024),
      ms: result.ms,
    };
  });

  // A modest burst in capture mode: local numbers, not a production promise.
  await check("burst: 200 REST sends at concurrency 20, then dispatch drains", async () => {
    const burst = new Core7SendClient({ url: base, token: token("burst") });
    const latencies: number[] = [];
    let retried = 0;
    const started = performance.now();
    const sends = await pool(
      20,
      Array.from({ length: 200 }, (_, i) => async () => {
        const send = () =>
          burst.sendEmail(email(DOMAIN_A, `burst-${i}`), { idempotencyKey: key(`burst-${i}`) });
        const t = performance.now();
        let sent = await send();
        // As any client must: an unknown outcome is retried with the same key.
        if (!sent.ok && sent.kind === "unknown") {
          retried++;
          sent = await send();
        }
        latencies.push(performance.now() - t);
        return sent;
      }),
    );
    const wall = performance.now() - started;
    assert(
      sends.every((s) => s.ok),
      "all 200 accepted",
    );
    const ids = new Set(sends.map((s) => (s.ok ? s.message.id : "")));
    assert(ids.size === 200, "200 distinct messages");
    const drained = await until(
      "the burst to be captured",
      async () => {
        const overview = await admin<{ queue: { queued: number; dispatching: number } }>(
          "GET",
          "/admin/overview",
        );
        return overview.queue.queued === 0 && overview.queue.dispatching === 0;
      },
      60_000,
    );
    const listed = await admin<{ tokens: Array<{ id: string; used_last_24h: number }> }>(
      "GET",
      `/admin/tokens?project_id=${projectA}`,
    );
    const used = listed.tokens.find((t) => t.id === tokens.burst?.id)?.used_last_24h;
    assert(used === 200, "the ledger holds exactly 200 messages for the burst token");
    return {
      accepted: 200,
      unknown_retried: retried,
      p50_ms: percentile(latencies, 50),
      p95_ms: percentile(latencies, 95),
      max_ms: percentile(latencies, 100),
      per_second: Math.round((200 / wall) * 1000),
      drain_ms: drained,
    };
  });

  await check(
    "the scheduled task finds nothing left: no queued, in-flight or uncertain mail",
    async () => {
      const summary = await admin<Json>("POST", "/admin/run-scheduled");
      const overview = await admin<{ queue: Json; messages_last_24h: Json }>(
        "GET",
        "/admin/overview",
      );
      assert(summary.dispatched === 0, "nothing for the cron to dispatch");
      assert(
        overview.queue.queued === 0 &&
          overview.queue.dispatching === 0 &&
          overview.queue.uncertain === 0,
        "an empty outbox",
      );
      const captured = Number(overview.messages_last_24h.captured ?? 0);
      return { captured, uncertain: 0 };
    },
  );

  facts.sdk = sdk.ERRORS ? "packed @core7send/client" : "unknown";
}

async function finish(facts: Json): Promise<number> {
  const failed = results.filter((r) => !r.ok);
  const summary = {
    ...facts,
    node: process.version,
    passed: results.length - failed.length,
    failed: failed.length,
    checks: results,
  };
  await writeFile(join(dir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(
    `${failed.length === 0 ? "PASS" : "FAIL"} local proof: ${summary.passed} passed, ` +
      `${summary.failed} failed; build/proof/${runId}/summary.json`,
  );
  return failed.length === 0 ? 0 : 1;
}

process.exitCode = await main();
