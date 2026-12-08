/**
 * Minimal Amazon SES v2 client over fetch, signed with aws4fetch.
 *
 * aws4fetch retries on its own by default. That is disabled here: a retried SendEmail can
 * send the same email twice, because SES has no client idempotency token. The engine decides
 * every retry from the classified outcome instead.
 */
import { AwsClient } from "aws4fetch";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface SesClientOptions extends AwsCredentials {
  region: string;
  /** Injected for tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
  timeoutMs?: number;
  /**
   * Awaited before every call except SendEmail. SES throttles management calls, tenant ones at
   * one per second, so callers that make many pass a pacer here.
   */
  pace?: () => Promise<void>;
}

export type ReputationStatus = "ENABLED" | "REINSTATED" | "DISABLED";

export interface SesResponse {
  status: number;
  body: Record<string, unknown>;
  /** The AWS error type, such as `TooManyRequestsException`, when the call failed. */
  errorType: string | null;
  /**
   * The AWS error message, when the call failed. Used only to classify the error; it is never
   * stored or logged, because it can quote request content.
   */
  errorMessage: string | null;
}

/**
 * Why a refusal holds the tenant's mail instead of counting against the message:
 * - `sending_paused`: SES paused the tenant (or the account); SES's status decides when it ends.
 * - `not_associated`, `tenant_resource_missing`, `binding_mismatch`: the setup is wrong, and the
 *   operator resumes the tenant once it is fixed.
 * - `binding_missing`: the message has no binding, so there is no tenant to hold; the message
 *   goes back to wait for its deadline.
 */
export type HoldReason =
  | "sending_paused"
  | "not_associated"
  | "tenant_resource_missing"
  | "binding_mismatch"
  | "binding_missing";

export type SendOutcome =
  | { kind: "accepted"; providerMessageId: string }
  /** SES definitely did not accept the message. */
  | {
      kind: "not_accepted";
      code: string;
      retryable: boolean;
      retryAfterMs?: number;
      hold?: HoldReason;
    }
  /** SES may have accepted the message. It must not be sent again automatically. */
  | { kind: "unknown"; code: string };

export interface SesSendEmailRequest {
  FromEmailAddress: string;
  Destination: { ToAddresses: string[] };
  ReplyToAddresses?: string[];
  Content: {
    Simple: {
      Subject: { Data: string; Charset: "UTF-8" };
      Body: {
        Text?: { Data: string; Charset: "UTF-8" };
        Html?: { Data: string; Charset: "UTF-8" };
      };
      Headers?: Array<{ Name: string; Value: string }>;
    };
  };
  ConfigurationSetName: string;
  EmailTags: Array<{ Name: string; Value: string }>;
  /** The SES tenant the message is sent as. Every identity and configuration set must be associated with it. */
  TenantName?: string;
}

export class SesClient {
  readonly region: string;
  private readonly aws: AwsClient;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly pace: (() => Promise<void>) | undefined;

  constructor(options: SesClientOptions) {
    this.region = options.region;
    this.aws = new AwsClient({
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      ...(options.sessionToken ? { sessionToken: options.sessionToken } : {}),
      service: "ses",
      region: options.region,
      retries: 0,
    });
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.pace = options.pace;
  }

  private get endpoint(): string {
    return `https://email.${this.region}.amazonaws.com`;
  }

  /** Performs one signed call. Throws on network failure or timeout. */
  async call(method: string, path: string, body?: unknown): Promise<SesResponse> {
    if (this.pace && path !== SEND_PATH) await this.pace();
    const init: RequestInit = { method, headers: { "content-type": "application/json" } };
    if (body !== undefined) init.body = JSON.stringify(body);
    const signed = await this.aws.sign(`${this.endpoint}${path}`, init);
    const response = await this.fetchImpl(signed, { signal: AbortSignal.timeout(this.timeoutMs) });
    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        const value: unknown = JSON.parse(text);
        if (value && typeof value === "object") parsed = value as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }
    return {
      status: response.status,
      body: parsed,
      errorType: response.ok ? null : errorTypeOf(response.headers, parsed),
      errorMessage: response.ok ? null : errorMessageOf(parsed),
    };
  }

  /** Sends one message. Never throws; every failure is classified. */
  async sendEmail(request: SesSendEmailRequest): Promise<SendOutcome> {
    let response: SesResponse;
    try {
      response = await this.call("POST", SEND_PATH, request);
    } catch (error) {
      const code =
        error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
          ? "timeout"
          : "network_error";
      return { kind: "unknown", code };
    }
    return classifySendResponse(response, { tenanted: request.TenantName !== undefined });
  }

  getEmailIdentity(identity: string): Promise<SesResponse> {
    return this.call("GET", `/v2/email/identities/${encodeURIComponent(identity)}`);
  }

  createEmailIdentity(input: {
    identity: string;
    configurationSetName?: string;
    tags?: Array<{ Key: string; Value: string }>;
  }): Promise<SesResponse> {
    return this.call("POST", "/v2/email/identities", {
      EmailIdentity: input.identity,
      DkimSigningAttributes: {
        DomainSigningAttributesOrigin: "AWS_SES",
        NextSigningKeyLength: "RSA_2048_BIT",
      },
      ...(input.configurationSetName ? { ConfigurationSetName: input.configurationSetName } : {}),
      ...(input.tags ? { Tags: input.tags } : {}),
    });
  }

  deleteEmailIdentity(identity: string): Promise<SesResponse> {
    return this.call("DELETE", `/v2/email/identities/${encodeURIComponent(identity)}`);
  }

  putEmailIdentityMailFrom(identity: string, mailFromDomain: string): Promise<SesResponse> {
    return this.call("PUT", `/v2/email/identities/${encodeURIComponent(identity)}/mail-from`, {
      MailFromDomain: mailFromDomain,
      BehaviorOnMxFailure: "USE_DEFAULT_VALUE",
    });
  }

  getAccount(): Promise<SesResponse> {
    return this.call("GET", "/v2/email/account");
  }

  getConfigurationSet(name: string): Promise<SesResponse> {
    return this.call("GET", `/v2/email/configuration-sets/${encodeURIComponent(name)}`);
  }

  getConfigurationSetEventDestinations(name: string): Promise<SesResponse> {
    return this.call(
      "GET",
      `/v2/email/configuration-sets/${encodeURIComponent(name)}/event-destinations`,
    );
  }

  listConfigurationSets(nextToken?: string): Promise<SesResponse> {
    return this.call(
      "GET",
      `/v2/email/configuration-sets${query({ PageSize: "1000", NextToken: nextToken })}`,
    );
  }

  listEmailIdentities(nextToken?: string): Promise<SesResponse> {
    return this.call(
      "GET",
      `/v2/email/identities${query({ PageSize: "1000", NextToken: nextToken })}`,
    );
  }

  // Tenants. https://docs.aws.amazon.com/ses/latest/dg/tenants.html

  createTenant(input: {
    tenantName: string;
    tags: Array<{ Key: string; Value: string }>;
  }): Promise<SesResponse> {
    return this.call("POST", "/v2/email/tenants", {
      TenantName: input.tenantName,
      Tags: input.tags,
    });
  }

  getTenant(tenantName: string): Promise<SesResponse> {
    return this.call("POST", "/v2/email/tenants/get", { TenantName: tenantName });
  }

  listTenants(nextToken?: string): Promise<SesResponse> {
    return this.call("POST", "/v2/email/tenants/list", {
      PageSize: 100,
      ...(nextToken ? { NextToken: nextToken } : {}),
    });
  }

  createTenantResourceAssociation(tenantName: string, resourceArn: string): Promise<SesResponse> {
    return this.call("POST", "/v2/email/tenants/resources", {
      TenantName: tenantName,
      ResourceArn: resourceArn,
    });
  }

  deleteTenantResourceAssociation(tenantName: string, resourceArn: string): Promise<SesResponse> {
    return this.call("POST", "/v2/email/tenants/resources/delete", {
      TenantName: tenantName,
      ResourceArn: resourceArn,
    });
  }

  listTenantResources(tenantName: string, nextToken?: string): Promise<SesResponse> {
    return this.call("POST", "/v2/email/tenants/resources/list", {
      TenantName: tenantName,
      PageSize: 100,
      ...(nextToken ? { NextToken: nextToken } : {}),
    });
  }

  /** The SES tenants a resource, such as an identity, is associated with. */
  listResourceTenants(resourceArn: string, nextToken?: string): Promise<SesResponse> {
    return this.call("POST", "/v2/email/resources/tenants/list", {
      ResourceArn: resourceArn,
      PageSize: 100,
      ...(nextToken ? { NextToken: nextToken } : {}),
    });
  }

  putTenantSuppressionAttributes(
    tenantName: string,
    scope: "ACCOUNT" | "TENANT",
    reasons: Array<"BOUNCE" | "COMPLAINT">,
  ): Promise<SesResponse> {
    return this.call("POST", "/v2/email/tenant/suppression", {
      TenantName: tenantName,
      SuppressionScope: scope,
      SuppressedReasons: reasons,
    });
  }

  // Reputation entities: a tenant's policy and its customer-managed sending status.

  getReputationEntity(resourceArn: string): Promise<SesResponse> {
    return this.call(
      "GET",
      `/v2/email/reputation/entities/RESOURCE/${encodeURIComponent(resourceArn)}`,
    );
  }

  updateReputationEntityPolicy(resourceArn: string, policyArn: string): Promise<SesResponse> {
    return this.call(
      "PUT",
      `/v2/email/reputation/entities/RESOURCE/${encodeURIComponent(resourceArn)}/policy`,
      { ReputationEntityPolicy: policyArn },
    );
  }

  updateReputationEntityCustomerManagedStatus(
    resourceArn: string,
    status: ReputationStatus,
  ): Promise<SesResponse> {
    return this.call(
      "PUT",
      `/v2/email/reputation/entities/RESOURCE/${encodeURIComponent(resourceArn)}/customer-managed-status`,
      { SendingStatus: status },
    );
  }

  // Suppression lists: the account's, or a tenant's when a tenant name is given.

  listSuppressedDestinations(input: {
    tenantName?: string;
    nextToken?: string;
    pageSize?: number;
  }): Promise<SesResponse> {
    return this.call(
      "GET",
      `/v2/email/suppression/addresses${query({
        PageSize: String(input.pageSize ?? 1000),
        NextToken: input.nextToken,
        TenantName: input.tenantName,
      })}`,
    );
  }

  getSuppressedDestination(address: string, tenantName: string): Promise<SesResponse> {
    return this.call(
      "GET",
      `/v2/email/suppression/addresses/${encodeURIComponent(address)}${query({ TenantName: tenantName })}`,
    );
  }

  putSuppressedDestination(input: {
    address: string;
    reason: "BOUNCE" | "COMPLAINT";
    tenantName?: string;
  }): Promise<SesResponse> {
    return this.call("PUT", "/v2/email/suppression/addresses", {
      EmailAddress: input.address,
      Reason: input.reason,
      ...(input.tenantName ? { TenantName: input.tenantName } : {}),
    });
  }
}

const SEND_PATH = "/v2/email/outbound-emails";

function query(params: Record<string, string | undefined>): string {
  const entries = Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined);
  return entries.length > 0 ? `?${new URLSearchParams(entries)}` : "";
}

function errorMessageOf(body: Record<string, unknown>): string | null {
  const value = body.message ?? body.Message;
  return typeof value === "string" ? value : null;
}

export function errorTypeOf(headers: Headers, body: Record<string, unknown>): string {
  const raw =
    headers.get("x-amzn-errortype") ??
    (typeof body.__type === "string" ? body.__type : null) ??
    (typeof body.code === "string" ? body.code : null) ??
    (typeof body.Code === "string" ? body.Code : null) ??
    "UnknownError";
  const withoutUrl = raw.split(":")[0] ?? raw;
  return withoutUrl.split("#").pop() ?? withoutUrl;
}

/** Errors meaning SES refused the request before accepting it, and will accept it later. */
const RETRYABLE_REFUSALS: Record<string, number> = {
  TooManyRequestsException: 30_000,
  ThrottlingException: 30_000,
  Throttling: 30_000,
  LimitExceededException: 15 * 60_000,
  SendingPausedException: 15 * 60_000,
};

/** Errors meaning the credentials were refused, so nothing was accepted. */
const CREDENTIAL_REFUSALS = new Set([
  "AccessDeniedException",
  "AccessDenied",
  "UnrecognizedClientException",
  "InvalidSignatureException",
  "SignatureDoesNotMatch",
  "IncompleteSignature",
  "ExpiredTokenException",
  "NotAuthorized",
  "OptInRequired",
  "MissingAuthenticationToken",
]);

/**
 * Classifies a SendEmail response. With a tenant, some refusals hold the tenant instead of
 * spending the message's attempts. AWS does not document which errors a paused tenant or an
 * unassociated resource returns; these rules follow the documented error list and are to be
 * confirmed on the mailbox simulator (docs/ARCHITECTURE.md).
 */
export function classifySendResponse(
  response: SesResponse,
  options: { tenanted?: boolean } = {},
): SendOutcome {
  if (response.status >= 200 && response.status < 300) {
    const id = response.body.MessageId;
    return typeof id === "string" && id.length > 0
      ? { kind: "accepted", providerMessageId: id }
      : { kind: "unknown", code: "missing_message_id" };
  }
  const type = response.errorType ?? "UnknownError";
  if (options.tenanted) {
    if (type === "SendingPausedException") {
      return {
        kind: "not_accepted",
        code: "sending_paused",
        retryable: true,
        retryAfterMs: 15 * 60_000,
        hold: "sending_paused",
      };
    }
    if (type === "NotFoundException") {
      return {
        kind: "not_accepted",
        code: "not_found",
        retryable: true,
        hold: "tenant_resource_missing",
      };
    }
    if (type === "BadRequestException" && /tenant|associat/i.test(response.errorMessage ?? "")) {
      return {
        kind: "not_accepted",
        code: "tenant_not_associated",
        retryable: true,
        hold: "not_associated",
      };
    }
  }
  const retryAfter = RETRYABLE_REFUSALS[type];
  if (retryAfter !== undefined || response.status === 429) {
    return {
      kind: "not_accepted",
      code: snake(type),
      retryable: true,
      retryAfterMs: retryAfter ?? 30_000,
    };
  }
  if (CREDENTIAL_REFUSALS.has(type) || response.status === 401 || response.status === 403) {
    return { kind: "not_accepted", code: snake(type), retryable: true, retryAfterMs: 5 * 60_000 };
  }
  // A 4xx is a definite refusal of this request. A 5xx may hide an acceptance.
  if (response.status >= 400 && response.status < 500) {
    return { kind: "not_accepted", code: snake(type), retryable: false };
  }
  return { kind: "unknown", code: snake(type) };
}

function snake(type: string): string {
  return type
    .replace(/Exception$/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}
