/**
 * The application API's error catalog. Every error answer is an ErrorBody whose code is one of
 * these. `retryable` means the identical request may succeed later with no change by the caller or
 * an operator. 401 and 403 mean the credential can't do this until an operator acts: hold the
 * mail and stop using the credential for it.
 */
export interface ErrorSpec {
  status: number;
  retryable: boolean;
  description: string;
}

export const ERRORS = {
  invalid_json: {
    status: 400,
    retryable: false,
    description: "The body is not JSON in UTF-8.",
  },
  invalid_request: {
    status: 400,
    retryable: false,
    description: "A field is missing or invalid; the message names it. Fix the request.",
  },
  idempotency_key_required: {
    status: 400,
    retryable: false,
    description:
      "The Idempotency-Key header is missing or not 1 to 255 printable ASCII characters.",
  },
  unauthorized: {
    status: 401,
    retryable: false,
    description: "No credential, or one core7send doesn't recognize.",
  },
  token_revoked: {
    status: 401,
    retryable: false,
    description: "The credential was revoked. It needs replacing.",
  },
  token_expired: {
    status: 401,
    retryable: false,
    description: "The credential expired. It needs replacing.",
  },
  insufficient_scope: {
    status: 403,
    retryable: false,
    description: "The credential lacks the scope this operation needs.",
  },
  project_paused: {
    status: 403,
    retryable: false,
    description: "The operator paused the project. Hold the mail until it is resumed.",
  },
  tenant_paused: {
    status: 403,
    retryable: false,
    description: "The operator paused the tenant. Hold the mail until it is resumed.",
  },
  tenant_held: {
    status: 403,
    retryable: false,
    description:
      "The provider paused the tenant, or its setup needs the operator. Live credentials only.",
  },
  tenant_not_connected: {
    status: 403,
    retryable: false,
    description:
      "The tenant has no provider account yet, and this deployment sends. Live credentials only.",
  },
  not_found: {
    status: 404,
    retryable: false,
    description: "No such message for this credential's project, or no such route.",
  },
  idempotency_conflict: {
    status: 409,
    retryable: false,
    description:
      "The key was already used with a different request. Use a new key only for new work.",
  },
  payload_too_large: {
    status: 413,
    retryable: false,
    description: "The body is over 1 MiB, or text and html together over 512 KiB.",
  },
  recipient_invalid: {
    status: 422,
    retryable: false,
    description: "The recipient is not a valid address.",
  },
  domain_not_allowed: {
    status: 422,
    retryable: false,
    description: "The from domain is not a sending domain of the credential's project.",
  },
  domain_not_permitted: {
    status: 422,
    retryable: false,
    description: "The credential may not send from this domain.",
  },
  domain_not_verified: {
    status: 422,
    retryable: false,
    description: "The from domain is not verified yet. Live credentials only.",
  },
  domain_not_associated: {
    status: 422,
    retryable: false,
    description:
      "This deployment sends, and the domain isn't set up with the tenant's provider account " +
      "yet. Live credentials only.",
  },
  daily_limit_exceeded: {
    status: 429,
    retryable: true,
    description: "The project's 24-hour limit is reached. Retry after Retry-After, same key.",
  },
  token_daily_limit_exceeded: {
    status: 429,
    retryable: true,
    description: "The credential's 24-hour limit is reached. Retry after Retry-After, same key.",
  },
  internal_error: {
    status: 500,
    retryable: true,
    description:
      "Something failed in core7send. A send may or may not have been accepted: retry with the " +
      "same key.",
  },
  message_not_cancellable: {
    status: 409,
    retryable: false,
    description: "The message has crossed dispatch or is already final. It cannot be recalled.",
  },
} as const satisfies Record<string, ErrorSpec>;

export type ErrorCode = keyof typeof ERRORS;

export function isErrorCode(code: string): code is ErrorCode {
  return Object.hasOwn(ERRORS, code);
}
