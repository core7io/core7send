/**
 * What every CLI command gets: the environment, fetch, a clock, output, and file access. The
 * entry point passes the real ones; tests pass fakes, so no command touches the network or disk
 * directly.
 */
import { SesClient, type SesResponse } from "../providers/ses.ts";

export interface CliDeps {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  out: (line: string) => void;
  readFile: (path: string) => Promise<string>;
  /** Creates a new file readable only by the operator. Refuses to overwrite. */
  writeNewFile: (path: string, data: string) => Promise<void>;
}

export class CliError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

/** SES throttles management calls; tenant calls at one per second. This leaves a margin. */
export const SES_PACE_MS = 1100;

export class Cli {
  readonly deps: CliDeps;
  readonly asJson: boolean;
  private sesClient: SesClient | null = null;
  private nextSesCall = 0;
  exitCode = 0;

  constructor(deps: CliDeps, asJson: boolean) {
    this.deps = deps;
    this.asJson = asJson;
  }

  env(name: string): string | undefined {
    const value = this.deps.env[name];
    return value && value.length > 0 ? value : undefined;
  }

  required(name: string): string {
    const value = this.env(name);
    if (!value) throw new CliError(`${name} is not set`);
    return value;
  }

  line(text = ""): void {
    if (!this.asJson) this.deps.out(text);
  }

  /** Prints a value as JSON with --json, otherwise through `render`. */
  print(value: unknown, render?: () => void): void {
    if (this.asJson || !render) this.deps.out(JSON.stringify(value, null, 2));
    else render();
  }

  table(rows: Array<Record<string, unknown>>, columns: string[]): void {
    if (rows.length === 0) {
      this.line("(none)");
      return;
    }
    const cells = rows.map((row) =>
      columns.map((c) => (row[c] === null || row[c] === undefined ? "" : String(row[c]))),
    );
    const widths = columns.map((c, i) =>
      Math.max(c.length, ...cells.map((r) => (r[i] ?? "").length)),
    );
    this.line(
      columns
        .map((c, i) => c.padEnd(widths[i] ?? 0))
        .join("  ")
        .trimEnd(),
    );
    for (const r of cells) {
      this.line(
        r
          .map((v, i) => v.padEnd(widths[i] ?? 0))
          .join("  ")
          .trimEnd(),
      );
    }
  }

  get region(): string {
    return this.env("AWS_REGION") ?? this.env("AWS_DEFAULT_REGION") ?? "us-east-1";
  }

  get configurationSet(): string {
    return this.env("SES_CONFIGURATION_SET") ?? "core7send";
  }

  hasAws(): boolean {
    return this.env("AWS_ACCESS_KEY_ID") !== undefined;
  }

  /** The operator's SES client. Every call but SendEmail, which the CLI never makes, is paced. */
  ses(): SesClient {
    if (!this.sesClient) {
      const sessionToken = this.env("AWS_SESSION_TOKEN");
      this.sesClient = new SesClient({
        accessKeyId: this.required("AWS_ACCESS_KEY_ID"),
        secretAccessKey: this.required("AWS_SECRET_ACCESS_KEY"),
        ...(sessionToken ? { sessionToken } : {}),
        region: this.region,
        fetch: this.deps.fetch,
        pace: () => this.pace(),
      });
    }
    return this.sesClient;
  }

  private async pace(): Promise<void> {
    const now = this.deps.now();
    if (now < this.nextSesCall) await this.deps.sleep(this.nextSesCall - now);
    this.nextSesCall = Math.max(now, this.nextSesCall) + SES_PACE_MS;
  }

  /**
   * Makes a management call, waiting and trying again while SES throttles it. Only management
   * calls go through here: each is safe to repeat, and a repeated create answers AlreadyExists.
   */
  async sesCall(call: () => Promise<SesResponse>): Promise<SesResponse> {
    let response = await call();
    for (let attempt = 1; attempt <= 5 && throttled(response); attempt++) {
      await this.deps.sleep(2_000 * attempt);
      response = await call();
    }
    return response;
  }

  /** Like sesCall, but fails unless SES answered 2xx or one of the `accept`ed error types. */
  async sesOk(what: string, call: () => Promise<SesResponse>, accept: string[] = []) {
    const response = await this.sesCall(call);
    if (response.status >= 200 && response.status < 300) return response;
    if (response.errorType && accept.includes(response.errorType)) return response;
    throw new CliError(`SES ${what} failed: HTTP ${response.status} ${response.errorType ?? ""}`);
  }

  service(): Service {
    return new Service(this);
  }
}

function throttled(response: SesResponse): boolean {
  return (
    response.status === 429 ||
    response.errorType === "TooManyRequestsException" ||
    response.errorType === "ThrottlingException"
  );
}

/** The Worker's operator API. */
export class Service {
  readonly url: string;
  private readonly cli: Cli;
  private readonly token: string;

  constructor(cli: Cli) {
    this.cli = cli;
    this.url = cli.required("CORE7SEND_URL").replace(/\/$/, "");
    this.token = cli.required("CORE7SEND_ADMIN_TOKEN");
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      "content-type": "application/json",
    };
    // With /admin behind Cloudflare Access, a service token gets the request through Access.
    const id = this.cli.env("CORE7SEND_ACCESS_CLIENT_ID");
    const secret = this.cli.env("CORE7SEND_ACCESS_CLIENT_SECRET");
    if (id && secret) {
      headers["cf-access-client-id"] = id;
      headers["cf-access-client-secret"] = secret;
    }
    return headers;
  }

  async request<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const init: RequestInit = { method, headers: this.headers(), redirect: "manual" };
    if (body !== undefined) init.body = JSON.stringify(body);
    const response = await this.cli.deps.fetch(`${this.url}${path}`, init);
    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      throw new CliError(
        `${method} ${path}: HTTP ${response.status}, not JSON. Is /admin behind Cloudflare Access without a service token set?`,
      );
    }
    if (!response.ok) {
      const error = parsed.error as { code?: string; message?: string } | undefined;
      throw new CliError(
        `${method} ${path}: ${response.status} ${error?.code ?? ""} ${error?.message ?? ""}`.trim(),
      );
    }
    return parsed as T;
  }

  async health(): Promise<{ delivery_mode?: string }> {
    const response = await this.cli.deps.fetch(`${this.url}/health`, { method: "GET" });
    return (await response.json()) as { delivery_mode?: string };
  }
}

/** What the Worker reports about a tenant; see src/core/tenants.ts `tenantView`. */
export interface TenantView {
  id: string;
  name: string;
  paused: boolean;
  binding: BindingView | null;
}

export interface BindingView {
  id: string;
  tenant_id: string;
  aws_account_id: string;
  region: string;
  ses_tenant_name: string;
  ses_tenant_id: string;
  ses_tenant_arn: string;
  configuration_set: string;
  reputation_policy: string;
  policy_next: string | null;
  policy_next_at: string | null;
  suppression_scope: "ACCOUNT" | "TENANT";
  ses_status: string | null;
  hold_reason: string | null;
  usable: boolean;
  /** Set once the binding is retired; only `GET /admin/bindings` lists retired ones. */
  retired_at: string | null;
}
