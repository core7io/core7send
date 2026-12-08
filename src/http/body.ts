/**
 * Request bodies, read with a byte limit. A declared Content-Length over the limit is refused
 * before anything is read; a chunked body, or one longer than it claimed, is cancelled as soon as
 * it passes the limit. So no request makes the Worker hold more than the limit in memory.
 */
import type { z } from "zod";
import { ApiError } from "../core/errors.ts";

export const KIB = 1024;

function tooLarge(maxBytes: number): ApiError {
  return new ApiError(413, "payload_too_large", `The request body is over ${maxBytes} bytes`);
}

function notJson(): ApiError {
  return new ApiError(400, "invalid_json", "The request body is not JSON in UTF-8");
}

/** Reads at most `maxBytes` of the body, or throws 413. */
export async function readBytes(
  request: Pick<Request | Response, "headers" | "body">,
  maxBytes: number,
): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    throw tooLarge(maxBytes);
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge(maxBytes);
    }
    chunks.push(value);
  }
  if (chunks.length === 1) return chunks[0] as Uint8Array;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Reads and parses a JSON body of at most `maxBytes`, decoded as strict UTF-8. */
export async function readJson(
  request: Request,
  maxBytes: number,
  emptyObject = false,
): Promise<unknown> {
  const bytes = await readBytes(request, maxBytes);
  if (emptyObject && bytes.length === 0) return {};
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw notJson();
  }
  try {
    return JSON.parse(text);
  } catch {
    throw notJson();
  }
}

/** Validates a parsed body, answering 400 with the first problem's field. */
export function parseBody<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ApiError(
      400,
      "invalid_request",
      `${issue?.path.join(".") || "body"}: ${issue?.message ?? "invalid"}`,
    );
  }
  return parsed.data;
}
