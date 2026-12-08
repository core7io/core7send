import { ApiError } from "./errors.ts";
import { iso } from "./rows.ts";

export interface RequestLog {
  request_id: string;
  method: string;
  route: string;
  status: number;
  code: string | null;
  duration_ms: number;
  token_id: string | null;
  project_id: string | null;
  message_id: string | null;
}

export async function writeRequestLog(db: D1Database, at: number, log: RequestLog) {
  await db
    .prepare(`INSERT INTO operational_logs
    (at, request_id, method, route, status, code, duration_ms, token_id, project_id, message_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(
      at,
      log.request_id,
      log.method,
      log.route,
      log.status,
      log.code,
      log.duration_ms,
      log.token_id,
      log.project_id,
      log.message_id,
    )
    .run();
}

export async function queryLogs(
  db: D1Database,
  input: {
    tokenId?: string | undefined;
    projectId?: string | undefined;
    requestId?: string | undefined;
    messageId?: string | undefined;
    before?: string | undefined;
    limit?: string | undefined;
  },
) {
  const limit = input.limit === undefined ? 50 : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new ApiError(400, "invalid_request", "limit must be 1 to 100");
  }
  const conditions: string[] = [];
  const values: (string | number)[] = [];
  for (const [column, value] of [
    ["token_id", input.tokenId],
    ["project_id", input.projectId],
    ["request_id", input.requestId],
    ["message_id", input.messageId],
  ] as const) {
    if (value !== undefined) {
      if (!/^[a-z]+_[a-z0-9]{26}$/.test(value)) {
        throw new ApiError(400, "invalid_request", `Invalid ${column}`);
      }
      conditions.push(`${column} = ?`);
      values.push(value);
    }
  }
  if (input.before !== undefined) {
    if (!/^[1-9][0-9]{0,14}$/.test(input.before)) {
      throw new ApiError(400, "invalid_request", "Invalid before cursor");
    }
    conditions.push("id < ?");
    values.push(Number(input.before));
  }
  const { results } = await db
    .prepare(`SELECT * FROM operational_logs
    ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
    ORDER BY id DESC LIMIT ?`)
    .bind(...values, limit + 1)
    .all<RequestLog & { id: number; at: number }>();
  const page = results.slice(0, limit);
  return {
    logs: page.map(({ at, ...row }) => ({ ...row, at: iso(at) })),
    next: results.length > limit ? String(page.at(-1)?.id) : null,
  };
}
