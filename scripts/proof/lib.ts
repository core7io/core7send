/**
 * Helpers for the local proof: checks that print only names, counts and timings; child processes
 * that never echo what they print; and a Worker started with `wrangler dev --local`.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";

export interface CheckResult {
  name: string;
  ok: boolean;
  ms: number;
  detail: Record<string, number | string | boolean>;
  error?: string;
}

export const results: CheckResult[] = [];

/** Thrown by `assert`. Its message is the harness's own words, never data from a response. */
export class ProofFailure extends Error {
  override readonly name = "ProofFailure";
}

export function assert(condition: unknown, what: string): asserts condition {
  if (!condition) throw new ProofFailure(what);
}

/** Runs one named check and prints PASS or FAIL with its counts and timing. */
export async function check(
  name: string,
  fn: () => Promise<Record<string, number | string | boolean> | undefined>,
): Promise<void> {
  const started = performance.now();
  try {
    const detail = (await fn()) ?? {};
    const ms = Math.round(performance.now() - started);
    results.push({ name, ok: true, ms, detail });
    console.log(`PASS ${name} (${ms} ms)${format(detail)}`);
  } catch (error) {
    const ms = Math.round(performance.now() - started);
    // A ProofFailure says what was expected; anything else is reported by its class only.
    const message = error instanceof ProofFailure ? error.message : (error as Error)?.name;
    results.push({ name, ok: false, ms, detail: {}, error: message });
    console.log(`FAIL ${name} (${ms} ms): ${message}`);
  }
}

function format(detail: Record<string, unknown>): string {
  const entries = Object.entries(detail);
  return entries.length === 0 ? "" : ` ${entries.map(([k, v]) => `${k}=${v}`).join(" ")}`;
}

/** Runs a command and returns its stdout, which may hold secrets and is never printed. */
export function run(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { env: options.env ?? process.env, cwd: options.cwd, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(new ProofFailure(`${command} ${args.slice(0, 3).join(" ")} failed`));
        else resolve(stdout);
      },
    );
  });
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

export interface DevServer {
  url: string;
  stop: () => Promise<void>;
}

/** Starts `wrangler dev --local` in its own process group, logging to `logFile`. */
export async function startWorker(options: {
  root: string;
  persistTo: string;
  envFile: string;
  logFile: string;
  /** A fixed port; a free one otherwise. */
  port?: number;
  /** More `wrangler dev` arguments, such as `--local-upstream`. */
  args?: string[];
}): Promise<DevServer> {
  const [port, inspector] = [options.port ?? (await freePort()), await freePort()];
  const log = createWriteStream(options.logFile);
  const child: ChildProcess = spawn(
    "pnpm",
    [
      "exec",
      "wrangler",
      "dev",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      String(inspector),
      "--persist-to",
      options.persistTo,
      "--env-file",
      options.envFile,
      "--show-interactive-dev-session=false",
      ...(options.args ?? []),
    ],
    {
      cwd: options.root,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  const url = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (child.pid && child.exitCode === null) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 5_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve(undefined);
        });
      });
    }
    log.end();
  };
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) return { url, stop };
    } catch {
      // Not listening yet.
    }
    await sleep(250);
  }
  await stop();
  throw new ProofFailure("wrangler dev did not answer /health within 60 s");
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface LossyRelay {
  url: string;
  /** The idempotency key of each send relayed, in order. Never printed. */
  keys: string[];
  /** The Worker's status for the send whose answer was lost, once it was lost. */
  lostStatus: number | null;
  close: () => Promise<void>;
}

/**
 * A relay to the Worker that loses one answer, as a network failure after a commit would: it
 * forwards the first POST /v1/messages, lets the Worker answer it, runs `meanwhile`, then closes
 * the connection without relaying the answer. Everything else passes through unchanged.
 */
export async function lossyRelay(
  target: string,
  meanwhile: () => Promise<unknown>,
): Promise<LossyRelay> {
  const relay: Omit<LossyRelay, "url" | "close"> = { keys: [], lostStatus: null };
  const hopByHop = ["host", "connection", "content-length", "transfer-encoding", "keep-alive"];
  const server = createHttpServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === "string" && !hopByHop.includes(name)) headers.set(name, value);
      }
      const send = request.method === "POST" && request.url === "/v1/messages";
      if (send) relay.keys.push(String(request.headers["idempotency-key"]));
      const answer = await fetch(`${target}${request.url}`, {
        method: request.method ?? "GET",
        headers,
        redirect: "manual",
        ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
      });
      const body = Buffer.from(await answer.arrayBuffer());
      if (send && relay.lostStatus === null) {
        relay.lostStatus = answer.status;
        await meanwhile();
        request.socket.destroy();
        return;
      }
      const forwarded = [...answer.headers].filter(
        ([name]) => !hopByHop.includes(name) && name !== "content-encoding",
      );
      response.writeHead(answer.status, Object.fromEntries(forwarded));
      response.end(body);
    } catch {
      request.socket.destroy();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return Object.assign(relay, {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
}

/** Polls until `done` returns true, or fails after `timeoutMs`. */
export async function until(
  what: string,
  done: () => Promise<boolean>,
  timeoutMs = 20_000,
): Promise<number> {
  const started = performance.now();
  while (performance.now() - started < timeoutMs) {
    if (await done()) return Math.round(performance.now() - started);
    await sleep(100);
  }
  throw new ProofFailure(`timed out waiting for ${what}`);
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, index)] as number);
}

/** Runs `tasks` with at most `limit` in flight. */
export async function pool<T>(limit: number, tasks: Array<() => Promise<T>>): Promise<T[]> {
  const out: T[] = new Array(tasks.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      const index = next++;
      out[index] = await (tasks[index] as () => Promise<T>)();
    }
  });
  await Promise.all(workers);
  return out;
}
