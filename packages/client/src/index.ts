/**
 * Client for the core7send application API. It has no dependencies and runs anywhere with
 * fetch and Web Crypto: Cloudflare Workers, Node.js, and browsers.
 *
 * Outcomes are reported only as far as they are known. A send is `rejected` only when core7send
 * itself answered a 4xx with its complete error envelope. No answer, a timeout, a redirect, any
 * 5xx, or an answer that isn't core7send's is `unknown`: the message may have been accepted, so
 * retry with the same idempotency key, which can never create a second message. Keys last 90
 * days.
 */
import {
  DELIVERY_EVENTS,
  DOMAIN_STATUSES,
  type Domain,
  type ErrorBody,
  type LogList,
  MESSAGE_STATUSES,
  type MessageStatus,
  type SendEmailRequest,
} from "./wire.js";

export { verifyWebhook, type WebhookEvent, WebhookVerificationError } from "./webhooks.js";
export * from "./wire.js";

/** @deprecated Use MessageStatusValue. */
export type MessageState = MessageStatus["status"];

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface Core7SendOptions {
  /** The core7send base URL, such as https://core7send.example.workers.dev. https only, except for localhost. */
  url: string;
  /** An application token: `c7s.<token id>.<secret>`. */
  token: string;
  fetch?: FetchLike;
  /** Per-request timeout. Defaults to 5 seconds. */
  timeoutMs?: number;
}

/** A send in the SDK's camelCase; {@link toSendEmailRequest} maps it to the wire. */
export interface SendMessage {
  /** `hello@example.com` or `Example <hello@example.com>`, on a verified domain of the project. */
  from: string;
  /** Exactly one recipient. */
  to: string;
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string | string[];
  /** `X-` headers only. */
  headers?: Record<string, string>;
  /** Up to 5 name/value pairs of letters, digits, `_` and `-`, published with provider events. */
  tags?: Record<string, string>;
  /** Do not send after this time. Defaults to 24 hours after acceptance; at most 7 days. */
  notAfter?: Date | string;
  /** Content with sign-in, reset, or download links: core7send drops it as soon as it is sent. */
  sensitive?: boolean;
  /**
   * `visitor_content` when a stranger, such as a website visitor, chose some of the content. A
   * project with its content screen on checks it for spam first and may hold it (status `held`).
   */
  screen?: "visitor_content";
}

/** core7send answered and refused. Retry only when `retryable`, with the same key. */
export interface Rejected {
  ok: false;
  kind: "rejected";
  status: number;
  code: string;
  message: string;
  retryable: boolean;
  /** 401 and 403: stop using this token until an operator fixes it. */
  credentialProblem: boolean;
  retryAfterSeconds?: number;
  requestId: string;
}

/** No usable answer. A send may or may not have been accepted: retry with the same key. */
export interface Unknown {
  ok: false;
  kind: "unknown";
  /** What went wrong, such as `timeout`, `network`, `http_502` or `malformed_response`. */
  reason: string;
  /** core7send's error code, when a 5xx carried one. */
  code?: string;
  requestId?: string;
  /**
   * core7send refused a retry of this send with the same key ({@link retryOutcome}). It says what
   * to fix before trying again, not that this send wasn't accepted.
   */
  retryRefused?: Rejected;
}

export type SendResult =
  /** core7send durably accepted the message. `replayed` means the key was already used. */
  { ok: true; message: MessageStatus; replayed: boolean; requestId?: string } | Rejected | Unknown;

export type ReadResult<T> = { ok: true; value: T; requestId?: string } | Rejected | Unknown;

/**
 * A send's outcome after its unknown answer was retried with the same key. An acceptance or a
 * replay settles it. A refusal doesn't: the first request may have committed before its answer
 * was lost, and a revocation, an expiry or a hold since then refuses the retry all the same. The
 * send stays unknown and carries the refusal as `retryRefused`.
 */
export function retryOutcome(first: Unknown, retry: SendResult): SendResult {
  return retry.ok || retry.kind === "unknown" ? retry : { ...first, retryRefused: retry };
}

/** Responses larger than this are not core7send's and are not read further. */
const MAX_RESPONSE_BYTES = 1024 * 1024;

const PRINTABLE_KEY = /^[\x21-\x7e]{1,255}$/;

function baseUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TypeError("core7send: url is not a URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new TypeError("core7send: url must use https (http only for localhost)");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new TypeError("core7send: url must not carry credentials, a query or a fragment");
  }
  return parsed.href.replace(/\/+$/, "");
}

/** Maps the SDK's camelCase send to the API's snake_case request. The one place they meet. */
export function toSendEmailRequest(message: SendMessage): SendEmailRequest {
  const request: SendEmailRequest = {
    from: message.from,
    to: message.to,
    subject: message.subject,
  };
  if (message.text !== undefined) request.text = message.text;
  if (message.html !== undefined) request.html = message.html;
  if (message.replyTo !== undefined) request.reply_to = message.replyTo;
  if (message.headers !== undefined) request.headers = message.headers;
  if (message.tags !== undefined) request.tags = message.tags;
  if (message.sensitive !== undefined) request.sensitive = message.sensitive;
  if (message.screen !== undefined) request.screen = message.screen;
  if (message.notAfter !== undefined) {
    request.not_after =
      message.notAfter instanceof Date ? message.notAfter.toISOString() : message.notAfter;
  }
  return request;
}

type Exchange =
  | { status: number; headers: Headers; body: unknown; requestId?: string }
  | { failure: string };

export class Core7SendClient {
  private readonly base: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: Core7SendOptions) {
    this.base = baseUrl(options.url);
    if (!/^[\x21-\x7e]+$/.test(options.token)) {
      throw new TypeError("core7send: token is empty or has characters a header can't carry");
    }
    this.token = options.token;
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  /**
   * Sends one email under a key that names the business operation, never one attempt: every
   * retry of this email uses the same key. Throws only for a key that isn't 1 to 255 printable
   * ASCII characters, before anything is sent.
   */
  send(message: SendMessage, options: { idempotencyKey: string }): Promise<SendResult> {
    return this.sendEmail(toSendEmailRequest(message), options);
  }

  /** {@link send}, taking the API's own snake_case request. */
  async sendEmail(
    request: SendEmailRequest,
    options: { idempotencyKey: string },
  ): Promise<SendResult> {
    const key = options.idempotencyKey;
    if (!PRINTABLE_KEY.test(key)) {
      throw new TypeError("core7send: idempotencyKey must be 1 to 255 printable ASCII characters");
    }
    const exchange = await this.exchange("POST", "/v1/messages", {
      headers: { "idempotency-key": key, "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    if ("failure" in exchange) return { ok: false, kind: "unknown", reason: exchange.failure };
    const { status, body } = exchange;
    if (status === 200 || status === 202) {
      // A success that doesn't describe the message sent under this key proves nothing.
      if (!isMessageStatus(body) || body.idempotency_key !== key) {
        return unknown(exchange, "malformed_response");
      }
      return withRequestId(
        { ok: true, message: body, replayed: status === 200 },
        exchange.requestId,
      );
    }
    return failure(exchange);
  }

  /** A message of this token's project. A message it can't see is `rejected` with `not_found`. */
  async getMessage(id: string): Promise<ReadResult<MessageStatus>> {
    return this.read(`/v1/messages/${encodeURIComponent(id)}`, (body) =>
      isMessageStatus(body) ? body : undefined,
    );
  }

  /** The message accepted under a key, or null when none was. */
  async findMessage(idempotencyKey: string): Promise<ReadResult<MessageStatus | null>> {
    if (!PRINTABLE_KEY.test(idempotencyKey)) {
      throw new TypeError("core7send: idempotencyKey must be 1 to 255 printable ASCII characters");
    }
    return this.read(
      "/v1/messages",
      (body) => {
        if (!isObject(body) || !Array.isArray(body.messages) || body.messages.length > 1) {
          return undefined;
        }
        const [message] = body.messages as unknown[];
        if (message === undefined) return null;
        return isMessageStatus(message) && message.idempotency_key === idempotencyKey
          ? message
          : undefined;
      },
      { "idempotency-key": idempotencyKey },
    );
  }

  /** The domains this token may send from, and whether it can send from each now. */
  async listDomains(): Promise<ReadResult<Domain[]>> {
    return this.read("/v1/domains", (body) =>
      isObject(body) && Array.isArray(body.domains) && body.domains.every(isDomain)
        ? (body.domains as Domain[])
        : undefined,
    );
  }

  /** Stops a queued message. Repeating cancellation is safe; it cannot recall provider mail. */
  async cancelMessage(id: string): Promise<ReadResult<MessageStatus>> {
    return this.read(
      `/v1/messages/${encodeURIComponent(id)}/cancel`,
      (body) =>
        isMessageStatus(body) &&
        body.id === id &&
        body.status === "failed" &&
        body.error === "cancelled_by_application"
          ? body
          : undefined,
      {},
      "POST",
    );
  }

  /** Redacted request metadata for this token and project, newest first. */
  async listLogs(options: { before?: string; limit?: number } = {}): Promise<ReadResult<LogList>> {
    if (
      options.limit !== undefined &&
      (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100)
    )
      throw new TypeError("core7send: limit must be 1 to 100");
    if (options.before !== undefined && !/^[0-9]{1,15}$/.test(options.before))
      throw new TypeError("core7send: invalid log cursor");
    const query = new URLSearchParams();
    if (options.before !== undefined) query.set("before", options.before);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    return this.read(`/v1/logs${query.size ? `?${query}` : ""}`, (body) => {
      if (!isObject(body) || !Array.isArray(body.logs) || !isNullableString(body.next))
        return undefined;
      const fields = {
        id: (v: unknown) => Number.isSafeInteger(v),
        at: isString,
        request_id: isString,
        method: isString,
        route: isString,
        status: (v: unknown) => Number.isInteger(v),
        code: isNullableString,
        duration_ms: (v: unknown) => typeof v === "number" && v >= 0,
        token_id: isNullableString,
        project_id: isNullableString,
        message_id: isNullableString,
      };
      return body.logs.every((log) => matches(log, fields))
        ? (body as unknown as LogList)
        : undefined;
    });
  }

  private async read<T>(
    path: string,
    parse: (body: unknown) => T | undefined,
    headers: Record<string, string> = {},
    method = "GET",
  ): Promise<ReadResult<T>> {
    const exchange = await this.exchange(method, path, { headers });
    if ("failure" in exchange) return { ok: false, kind: "unknown", reason: exchange.failure };
    if (exchange.status === 200) {
      const value = parse(exchange.body);
      if (value === undefined) return unknown(exchange, "malformed_response");
      return withRequestId({ ok: true, value }, exchange.requestId);
    }
    return failure(exchange);
  }

  private async exchange(
    method: string,
    path: string,
    init: { headers?: Record<string, string>; body?: string },
  ): Promise<Exchange> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.base}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, ...init.headers },
        ...(init.body !== undefined ? { body: init.body } : {}),
        // A redirect is never followed, so the token never goes anywhere but the base URL.
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      return { failure: failureName(error) };
    }
    const requestId = response.headers.get("x-request-id") ?? undefined;
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => undefined);
      return { failure: "redirect_refused" };
    }
    let body: unknown = null;
    try {
      const text = await readLimited(response);
      body = text === null ? undefined : text.length > 0 ? JSON.parse(text) : null;
    } catch (error) {
      if (error instanceof SyntaxError) body = null;
      else return { failure: failureName(error) };
    }
    if (body === undefined) return { failure: "response_too_large" };
    return {
      status: response.status,
      headers: response.headers,
      body,
      ...(requestId ? { requestId } : {}),
    };
  }
}

function withRequestId<T extends object>(value: T, requestId: string | undefined): T {
  return requestId ? { ...value, requestId } : value;
}

function unknown(
  exchange: { status: number; body: unknown; requestId?: string },
  reason: string,
): Unknown {
  const code = isErrorBody(exchange.body) ? exchange.body.error.code : undefined;
  return withRequestId(
    { ok: false, kind: "unknown", reason, ...(code ? { code } : {}) },
    exchange.requestId,
  );
}

/** A 4xx with core7send's complete error envelope is a definite refusal; anything else is unknown. */
function failure(exchange: {
  status: number;
  headers: Headers;
  body: unknown;
  requestId?: string;
}): Rejected | Unknown {
  const { status, body } = exchange;
  if (status < 400 || status >= 500 || !isErrorBody(body)) {
    return unknown(exchange, `http_${status}`);
  }
  const retryAfter = Number(exchange.headers.get("retry-after"));
  return {
    ok: false,
    kind: "rejected",
    status,
    code: body.error.code,
    message: body.error.message,
    retryable: body.error.retryable,
    credentialProblem: status === 401 || status === 403,
    ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
    requestId: body.error.request_id,
  };
}

function failureName(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "timeout";
    return "network";
  }
  return "network";
}

/** The body as text, or null when it is larger than core7send ever answers. */
async function readLimited(response: Response): Promise<string | null> {
  if (!response.body) return "";
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body.cancel().catch(() => undefined);
    return null;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isString = (v: unknown) => typeof v === "string";
const isBoolean = (v: unknown) => typeof v === "boolean";
const isNullableString = (v: unknown) => v === null || typeof v === "string";
const oneOf =
  (values: readonly unknown[], nullable = false) =>
  (v: unknown) =>
    (nullable && v === null) || values.includes(v);

function matches(value: unknown, fields: Record<string, (v: unknown) => boolean>): boolean {
  return isObject(value) && Object.entries(fields).every(([name, check]) => check(value[name]));
}

const MESSAGE_FIELDS = {
  id: isString,
  idempotency_key: isString,
  status: oneOf(MESSAGE_STATUSES),
  delivery: oneOf(DELIVERY_EVENTS, true),
  test: isBoolean,
  created_at: isString,
  sent_at: isNullableString,
  not_after: isString,
  provider_message_id: isNullableString,
  error: isNullableString,
};

const DOMAIN_FIELDS = {
  name: isString,
  status: oneOf(DOMAIN_STATUSES),
  mail_from_domain: isString,
  verified_at: isNullableString,
  checked_at: isNullableString,
  sendable: isBoolean,
};

export function isMessageStatus(value: unknown): value is MessageStatus {
  return matches(value, MESSAGE_FIELDS);
}

export function isDomain(value: unknown): value is Domain {
  return matches(value, DOMAIN_FIELDS);
}

/** Every field the contract's ErrorBody requires, with its type. */
const ERROR_FIELDS = {
  code: isString,
  message: isString,
  request_id: isString,
  retryable: isBoolean,
};

function isErrorBody(value: unknown): value is ErrorBody {
  return isObject(value) && matches(value.error, ERROR_FIELDS);
}
