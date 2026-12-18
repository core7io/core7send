/**
 * A local core7send for testing a workspace client against a connection grant: no credentials,
 * no remote effects, no mail sent.
 *
 * Starts the Worker as it is with `wrangler dev --local` in capture mode on a fresh local D1, and
 * makes it see a synthetic HTTPS origin (`https://core7send.test` by default) through
 * `--local-upstream`, while it listens on a loopback port. It creates synthetic tenants, projects
 * and domains, and one connection grant approving some of them, then checks the grant answers.
 *
 * pnpm proof:connection [--origin-host <host>] [--port <n>] [-- <command> [args...]]
 *
 * With a command, it runs the command with the environment below, prints what the Worker
 * recorded, stops the Worker, and exits with the command's code. Without one, it prints the same
 * environment and serves until interrupted.
 *
 * - CORE7SEND_TEST_ORIGIN: the grant's origin, which the connection string names.
 * - CORE7SEND_TEST_URL: where that origin is served locally. A client under test sends the
 *   requests it would send to the origin here instead.
 * - CORE7SEND_TEST_CONNECTION_FILE: a file readable only by you holding the connection string.
 * - CORE7SEND_TEST_FIXTURE: a JSON file naming the synthetic domains and projects: which are
 *   approved and ready, which are approved and pending, and which are not approved.
 *
 * Output is names, counts and paths only. Everything is synthetic and stays under
 * build/proof/connection-<run>/.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { assert, check, type DevServer, results, run, startWorker } from "./lib.ts";

type Json = Record<string, unknown>;

const root = fileURLToPath(new URL("../..", import.meta.url));
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const dir = join(root, "build", "proof", `connection-${runId}`);

/** No cloud credentials reach the Worker or the command. */
const childEnv: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !/^(AWS_|CLOUDFLARE_|CF_|CORE7SEND_)/.test(name) && name !== "WRANGLER_API_TOKEN",
  ),
);

const FIXTURE = {
  clientA: "Synthetic Client A",
  clientB: "Synthetic Client B",
  outsider: "Synthetic Outsider",
  readyA: "client-a.example",
  pendingA: "pending-a.example",
  unapprovedA: "unapproved-a.example",
  readyB: "client-b.example",
  outsiderDomain: "outsider.example",
};

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      "origin-host": { type: "string", default: "core7send.test" },
      port: { type: "string" },
    },
  });
  const host = values["origin-host"] ?? "core7send.test";
  if (!/^[a-z0-9.-]+$/.test(host)) throw new Error("--origin-host is a host name");
  const origin = `https://${host}`;
  const command = positionals;

  await mkdir(dir, { recursive: true, mode: 0o700 });
  const state = join(dir, "state");
  const adminToken = randomBytes(24).toString("hex");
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
  await check(`wrangler dev serves ${origin} in capture mode on a fresh local D1`, async () => {
    await wrangler(["d1", "migrations", "apply", "core7send", "--local", "--persist-to", state]);
    worker = await startWorker({
      root,
      persistTo: state,
      envFile,
      logFile: join(dir, "wrangler.log"),
      ...(values.port ? { port: Number(values.port) } : {}),
      args: ["--local-upstream", host, "--upstream-protocol", "https"],
    });
    const health = (await (await fetch(`${worker.url}/health`)).json()) as Json;
    assert(health.delivery_mode === "capture", "the Worker captures");
    return { delivery_mode: String(health.delivery_mode) };
  });
  if (!worker) return 1;
  const base = worker.url;

  const admin = async <T = Json>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert(response.ok, `operator API ${method} ${path.split("?")[0]} answered ${response.status}`);
    return (await response.json()) as T;
  };

  const connectionFile = join(dir, "connection.txt");
  const fixtureFile = join(dir, "fixture.json");
  let grantId = "";
  let code = 1;
  const projects: Record<string, string> = {};
  try {
    await check("synthetic tenants, projects and domains, and a grant for some", async () => {
      for (const [client, domains] of [
        [FIXTURE.clientA, [FIXTURE.readyA, FIXTURE.pendingA, FIXTURE.unapprovedA]],
        [FIXTURE.clientB, [FIXTURE.readyB]],
        [FIXTURE.outsider, [FIXTURE.outsiderDomain]],
      ] as const) {
        const tenant = await admin<{ id: string }>("POST", "/admin/tenants", { name: client });
        const project = await admin<{ id: string }>("POST", "/admin/projects", {
          tenant_id: tenant.id,
          name: `${client} site`,
          daily_limit: 100,
        });
        projects[client] = project.id;
        for (const name of domains) {
          await admin("POST", "/admin/domains", {
            project_id: project.id,
            name,
            mail_from_domain: `bounce.${name}`,
          });
        }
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
        `UPDATE domains SET status = 'verified', verified_at = ${now}, checked_at = ${now}
         WHERE name <> '${FIXTURE.pendingA}'`,
      ]);
      const grant = await admin<{ id: string; connection: string; origin: string }>(
        "POST",
        "/admin/grants",
        {
          label: "Synthetic workspace",
          domains: [FIXTURE.readyA, FIXTURE.pendingA, FIXTURE.readyB],
        },
      );
      assert(grant.origin === origin, "the Worker sees the synthetic origin");
      grantId = grant.id;
      await writeFile(connectionFile, `${grant.connection}\n`, { mode: 0o600 });
      await writeFile(
        fixtureFile,
        `${JSON.stringify(
          {
            origin,
            url: base,
            grantId,
            approved: [
              {
                name: FIXTURE.readyA,
                client: FIXTURE.clientA,
                projectId: projects[FIXTURE.clientA],
                ready: true,
              },
              {
                name: FIXTURE.pendingA,
                client: FIXTURE.clientA,
                projectId: projects[FIXTURE.clientA],
                ready: false,
              },
              {
                name: FIXTURE.readyB,
                client: FIXTURE.clientB,
                projectId: projects[FIXTURE.clientB],
                ready: true,
              },
            ],
            notApproved: [
              { name: FIXTURE.unapprovedA, projectId: projects[FIXTURE.clientA] },
              { name: FIXTURE.outsiderDomain, projectId: projects[FIXTURE.outsider] },
            ],
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      );
      return { tenants: 3, domains: 5, approved: 3 };
    });

    await check("the grant answers at the local URL for its origin", async () => {
      const connection = (await readFile(connectionFile, "utf8")).trim();
      const response = await fetch(`${base}/v1/connections/domains`, {
        headers: { authorization: `Bearer ${connection}` },
      });
      assert(response.status === 200, `GET /v1/connections/domains answered ${response.status}`);
      const body = (await response.json()) as {
        mode: string;
        domains: Array<{ name: string; ready: boolean }>;
      };
      assert(body.mode === "capture", "capture mode");
      assert(
        body.domains.map((d) => `${d.name}:${d.ready}`).join(" ") ===
          [`${FIXTURE.readyA}:true`, `${FIXTURE.readyB}:true`, `${FIXTURE.pendingA}:false`]
            .sort()
            .join(" "),
        "the approved domains, ready as fixed",
      );
      return { domains: body.domains.length };
    });

    if (results.some((r) => !r.ok)) return 1;
    const env = {
      ...childEnv,
      CORE7SEND_TEST_ORIGIN: origin,
      CORE7SEND_TEST_URL: base,
      CORE7SEND_TEST_CONNECTION_FILE: connectionFile,
      CORE7SEND_TEST_FIXTURE: fixtureFile,
    };
    for (const name of [
      "CORE7SEND_TEST_ORIGIN",
      "CORE7SEND_TEST_URL",
      "CORE7SEND_TEST_CONNECTION_FILE",
      "CORE7SEND_TEST_FIXTURE",
    ] as const) {
      console.log(`${name}=${env[name]}`);
    }

    if (command.length === 0) {
      console.log("Serving until interrupted (Ctrl-C).");
      await new Promise<void>((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
      });
      code = 0;
    } else {
      code = await new Promise<number>((resolve) => {
        const child = spawn(command[0] as string, command.slice(1), {
          cwd: process.cwd(),
          env,
          stdio: "inherit",
        });
        child.once("exit", (exit) => resolve(exit ?? 1));
        child.once("error", () => resolve(1));
      });
      console.log(`The command exited with ${code}.`);
    }

    await check("what the Worker recorded", async () => {
      const grant = await admin<{ state: string; active_site_tokens: number }>(
        "GET",
        `/admin/grants/${grantId}`,
      );
      const detail: Record<string, number | string> = {
        grant: grant.state,
        active_site_tokens: grant.active_site_tokens,
      };
      for (const [client, projectId] of Object.entries(projects)) {
        const { messages } = await admin<{ messages: unknown[] }>(
          "GET",
          `/admin/messages?limit=200&project_id=${encodeURIComponent(projectId)}`,
        );
        detail[`messages_${client.toLowerCase().replace(/[^a-z]+/g, "_")}`] = messages.length;
      }
      return detail;
    });
  } finally {
    await worker.stop();
    await rm(envFile, { force: true });
  }
  return code;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`proof:connection failed: ${(error as Error)?.name ?? "error"}`);
    process.exitCode = 1;
  },
);
