/**
 * The application tools. Each call is one operation on the core7send API through the SDK: the server
 * keeps no state and no queue. Inputs extend the contract's schemas; outputs are structured and
 * never carry the credential, the recipient or the content.
 *
 * An unknown outcome is retried once with the same key. Only an acceptance or a replay settles it;
 * otherwise it is reported as unknown, with what to do.
 */
import { type Core7SendClient, type Rejected, retryOutcome, type Unknown } from "@core7send/client";
import {
  Domain,
  IdempotencyKey,
  LogList,
  MessageStatus,
  SendEmailRequest,
} from "@core7send/contracts";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";

export const RETRY_DELAY_MS = 500;

const ErrorInfo = z
  .object({
    kind: z
      .enum(["rejected", "unknown"])
      .describe("rejected: core7send refused. unknown: no usable answer, so it may have worked."),
    code: z.string().describe("core7send's error code, or why there was no usable answer."),
    message: z.string(),
    retryable: z.boolean().describe("Whether the identical call may succeed later."),
    credential_problem: z
      .boolean()
      .describe("True when this credential can't do this until an operator acts."),
    retry_after_seconds: z.number().int().nullable(),
  })
  .describe("Why the call didn't succeed.");
type ErrorInfo = z.infer<typeof ErrorInfo>;

const requestId = z
  .string()
  .nullable()
  .describe("core7send's request id, for reporting a problem.");
const nextStep = z.string().describe("What to do now.");

export const SendEmailInput = z
  .object({ idempotency_key: IdempotencyKey, ...SendEmailRequest.shape })
  .strict();

export const SendEmailOutput = z.object({
  outcome: z
    .enum(["accepted", "replayed", "rejected", "unknown"])
    .describe(
      "accepted: stored durably for sending now. replayed: this key was already accepted with " +
        "this content, and this is the original. rejected: refused; this call sent nothing. " +
        "unknown: it may or may not have been accepted.",
    ),
  message: MessageStatus.nullable(),
  error: ErrorInfo.nullable(),
  retry_error: ErrorInfo.nullable().describe(
    "When the first request had no usable answer and core7send refused the retry: what to fix " +
      "before trying again. It doesn't mean the email wasn't accepted.",
  ),
  attempts: z.number().int().describe("Requests made: 2 when the first had no usable answer."),
  request_id: requestId,
  next_step: nextStep,
});
type SendEmailOutput = z.infer<typeof SendEmailOutput>;

export const GetEmailStatusInput = z
  .object({
    id: MessageStatus.shape.id.optional(),
    idempotency_key: IdempotencyKey.optional(),
  })
  .strict()
  .describe("Exactly one of id and idempotency_key.");

export const GetEmailStatusOutput = z.object({
  found: z.boolean(),
  message: MessageStatus.nullable(),
  error: ErrorInfo.nullable(),
  request_id: requestId,
  next_step: nextStep,
});
type GetEmailStatusOutput = z.infer<typeof GetEmailStatusOutput>;

export const ListSendingDomainsInput = z.object({}).strict();

export const ListSendingDomainsOutput = z.object({
  domains: z.array(Domain),
  error: ErrorInfo.nullable(),
  request_id: requestId,
  next_step: nextStep,
});
type ListSendingDomainsOutput = z.infer<typeof ListSendingDomainsOutput>;

function errorInfo(failure: Rejected | Unknown): ErrorInfo {
  if (failure.kind === "rejected") {
    return {
      kind: "rejected",
      code: failure.code,
      message: failure.message,
      retryable: failure.retryable,
      credential_problem: failure.credentialProblem,
      retry_after_seconds: failure.retryAfterSeconds ?? null,
    };
  }
  return {
    kind: "unknown",
    code: failure.code ?? failure.reason,
    message: `No usable answer from core7send (${failure.reason})`,
    retryable: true,
    credential_problem: false,
    retry_after_seconds: null,
  };
}

function refusalStep(error: ErrorInfo): string {
  if (error.credential_problem) {
    return `This credential can't do this until an operator acts (${error.code}). Don't retry.`;
  }
  if (error.retryable) {
    const after = error.retry_after_seconds ? ` after ${error.retry_after_seconds} seconds` : "";
    return `Retry${after} with the same arguments.`;
  }
  return `core7send refused it (${error.code}): fix the request; retrying it unchanged fails again.`;
}

const KEEP_THE_KEY = "Never use a new key for this email.";

/** After an unknown answer, and maybe a refused retry: the email may have been accepted. */
function unknownStep(refused: ErrorInfo | null): string {
  if (!refused) {
    return (
      "It may or may not have been accepted. Call send_email again with the same " +
      `idempotency_key and content, or get_email_status with the idempotency_key. ${KEEP_THE_KEY}`
    );
  }
  const why = refused.credential_problem
    ? "this credential can't send until an operator acts"
    : refused.retryable
      ? `it may succeed later${refused.retry_after_seconds ? `, after ${refused.retry_after_seconds} seconds` : ""}`
      : "it won't succeed unchanged";
  return (
    "The first request had no usable answer, so this email may have been accepted. core7send " +
    `refused the retry (${refused.code}): ${why}. Don't count the email as unsent. With a ` +
    "working credential for the same project, get_email_status with this idempotency_key says " +
    "whether it was accepted, and send_email with the same key and content never sends it " +
    `twice. ${KEEP_THE_KEY}`
  );
}

function result<T extends object>(structured: T, isError: boolean): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(structured) }],
    structuredContent: structured as Record<string, unknown>,
    ...(isError ? { isError: true } : {}),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const CancelEmailInput = z.object({ id: MessageStatus.shape.id }).strict();
export const CancelEmailOutput = z.object({
  message: MessageStatus.nullable(),
  error: ErrorInfo.nullable(),
  request_id: requestId,
  next_step: nextStep,
});
export const ListEmailLogsInput = z
  .object({
    before: z
      .string()
      .regex(/^[0-9]{1,15}$/)
      .optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export const ListEmailLogsOutput = z.object({
  page: LogList.nullable(),
  error: ErrorInfo.nullable(),
  request_id: requestId,
  next_step: nextStep,
});

export async function cancelEmail(
  client: Core7SendClient,
  input: z.infer<typeof CancelEmailInput>,
  delayMs = RETRY_DELAY_MS,
): Promise<CallToolResult> {
  const { result: cancelled } = await atMostTwice(() => client.cancelMessage(input.id), delayMs);
  return result(
    {
      message: cancelled.ok ? cancelled.value : null,
      error: cancelled.ok ? null : errorInfo(cancelled),
      request_id: cancelled.requestId ?? null,
      next_step: cancelled.ok
        ? "The queued message was cancelled. It will not be dispatched."
        : cancelled.kind === "unknown"
          ? "Cancellation is unconfirmed. Repeat cancel_email with this id or check its status."
          : refusalStep(errorInfo(cancelled)),
    },
    !cancelled.ok,
  );
}
export async function listEmailLogs(
  client: Core7SendClient,
  input: z.infer<typeof ListEmailLogsInput>,
  delayMs = RETRY_DELAY_MS,
): Promise<CallToolResult> {
  const options = {
    ...(input.before === undefined ? {} : { before: input.before }),
    ...(input.limit === undefined ? {} : { limit: input.limit }),
  };
  const { result: listed } = await atMostTwice(() => client.listLogs(options), delayMs);
  return result(
    {
      page: listed.ok ? listed.value : null,
      error: listed.ok ? null : errorInfo(listed),
      request_id: listed.requestId ?? null,
      next_step: listed.ok
        ? "Use next as before for older entries. Logs contain request metadata, not email contents."
        : listed.kind === "unknown"
          ? "Try again shortly."
          : refusalStep(errorInfo(listed)),
    },
    !listed.ok,
  );
}

/**
 * A read: once, and once more after a pause if the first answer was unknown. Reading again changes
 * nothing, so the second answer stands. Sends settle their retry with retryOutcome instead.
 */
async function atMostTwice<T extends { ok: boolean; kind?: string }>(
  call: () => Promise<T>,
  delayMs: number,
): Promise<{ result: T; attempts: number }> {
  const first = await call();
  if (first.ok || first.kind !== "unknown") return { result: first, attempts: 1 };
  await sleep(delayMs);
  return { result: await call(), attempts: 2 };
}

export async function sendEmail(
  client: Core7SendClient,
  input: z.infer<typeof SendEmailInput>,
  delayMs = RETRY_DELAY_MS,
): Promise<CallToolResult> {
  const { idempotency_key: idempotencyKey, ...request } = input;
  const send = () => client.sendEmail(request, { idempotencyKey });
  let sent = await send();
  let attempts = 1;
  if (!sent.ok && sent.kind === "unknown") {
    await sleep(delayMs);
    sent = retryOutcome(sent, await send());
    attempts = 2;
  }
  let output: SendEmailOutput;
  if (sent.ok) {
    output = {
      outcome: sent.replayed ? "replayed" : "accepted",
      message: sent.message,
      error: null,
      retry_error: null,
      attempts,
      request_id: sent.requestId ?? null,
      next_step: sent.replayed
        ? "This key was already accepted with this content; this is the original. Don't send it again."
        : "Accepted for sending. Acceptance isn't delivery: get_email_status shows sent and delivery.",
    };
  } else {
    const error = errorInfo(sent);
    const refused = sent.kind === "unknown" ? sent.retryRefused : undefined;
    const retryError = refused ? errorInfo(refused) : null;
    output = {
      outcome: sent.kind,
      message: null,
      error,
      retry_error: retryError,
      attempts,
      request_id: sent.requestId ?? refused?.requestId ?? null,
      next_step: sent.kind === "unknown" ? unknownStep(retryError) : refusalStep(error),
    };
  }
  return result(output, !sent.ok);
}

export async function getEmailStatus(
  client: Core7SendClient,
  input: z.infer<typeof GetEmailStatusInput>,
  delayMs = RETRY_DELAY_MS,
): Promise<CallToolResult> {
  const notOne: GetEmailStatusOutput = {
    found: false,
    message: null,
    error: {
      kind: "rejected",
      code: "invalid_request",
      message: "Give exactly one of id and idempotency_key",
      retryable: false,
      credential_problem: false,
      retry_after_seconds: null,
    },
    request_id: null,
    next_step: "Call again with exactly one of id and idempotency_key.",
  };
  if ((input.id === undefined) === (input.idempotency_key === undefined)) {
    return result(notOne, true);
  }
  const { id, idempotency_key: key } = input;
  const { result: read } = await atMostTwice(
    () => (id !== undefined ? client.getMessage(id) : client.findMessage(key as string)),
    delayMs,
  );
  let output: GetEmailStatusOutput;
  if (read.ok || (read.kind === "rejected" && read.code === "not_found")) {
    const message = read.ok ? read.value : null;
    output = {
      found: message !== null,
      message,
      error: null,
      request_id: read.requestId ?? null,
      next_step: message
        ? "status is the handoff to the provider; delivery is what happened at the recipient."
        : "No message of this credential's project matches. With an idempotency_key, nothing " +
          "was accepted under it, so sending with it now is the first send.",
    };
  } else {
    const error = errorInfo(read);
    output = {
      found: false,
      message: null,
      error,
      request_id: read.requestId ?? null,
      next_step: read.kind === "unknown" ? "Try again shortly." : refusalStep(error),
    };
  }
  return result(output, output.error !== null);
}

export async function listSendingDomains(
  client: Core7SendClient,
  delayMs = RETRY_DELAY_MS,
): Promise<CallToolResult> {
  const { result: listed } = await atMostTwice(() => client.listDomains(), delayMs);
  let output: ListSendingDomainsOutput;
  if (listed.ok) {
    output = {
      domains: listed.value,
      error: null,
      request_id: listed.requestId ?? null,
      next_step: "Send from an address on a domain whose sendable is true.",
    };
  } else {
    const error = errorInfo(listed);
    output = {
      domains: [],
      error,
      request_id: listed.requestId ?? null,
      next_step: listed.kind === "unknown" ? "Try again shortly." : refusalStep(error),
    };
  }
  return result(output, !listed.ok);
}
