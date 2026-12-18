/** Row shapes as stored in D1. */
import type { ReputationPolicy } from "../shared/ses-tenants.ts";

export type MessageState =
  | "queued"
  | "dispatching"
  | "sent"
  | "failed"
  | "suppressed"
  | "uncertain"
  | "expired"
  | "captured"
  | "held";

export type Delivery = "delayed" | "delivered" | "bounced" | "complained";

export type TokenMode = "live" | "test";

export interface MessageRow {
  id: string;
  tenant_id: string;
  project_id: string;
  token_id: string;
  idempotency_key: string;
  request_sha256: string;
  mode: TokenMode;
  from_address: string;
  from_domain: string;
  to_address: string;
  subject: string;
  body_json: string | null;
  sensitive: number;
  not_after: number;
  state: MessageState;
  delivery: Delivery | null;
  provider_message_id: string | null;
  attempts: number;
  next_attempt_at: number;
  lease_generation: number;
  lease_until: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  sent_at: number | null;
  /** The tenant binding fixed at acceptance; null for mail accepted without one. */
  binding_id: string | null;
  /** What the client asked to be screened; null for ordinary mail. */
  screen: "visitor_content" | null;
  /** Null while marked mail waits for the screen. See migration 0008. */
  screen_verdict: ScreenVerdict | null;
  /** JSON of ScreenDetail: reason codes and the model, never content. */
  screen_detail: string | null;
  screened_at: number | null;
}

export type ScreenVerdict = "ham" | "spam" | "error" | "not_screened";

/** off: marked mail is sent unscreened. observe: classified, never held. hold: spam is held. */
export type ContentScreenMode = "off" | "observe" | "hold";

/** Content kept apart from the searchable columns, and purged by retention. */
export interface MessageBody {
  from: string;
  reply_to: string[];
  text?: string;
  html?: string;
  headers: Array<[string, string]>;
  tags: Array<[string, string]>;
}

export interface ProjectRow {
  id: string;
  tenant_id: string;
  name: string;
  daily_limit: number;
  paused: number;
  webhook_url: string | null;
  webhook_secret: string | null;
  created_at: number;
  content_screen: ContentScreenMode;
  /** The volume breaker's pause of the project's marked mail, until the operator resumes it. */
  screen_paused_at: number | null;
  screen_resumed_at: number | null;
}

export interface DomainRow {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  mail_from_domain: string;
  status: "pending" | "verified" | "failed";
  dkim_status: string | null;
  mail_from_status: string | null;
  checked_at: number | null;
  verified_at: number | null;
  created_at: number;
  association_binding_id: string | null;
  associated_at: number | null;
}

export interface TenantRow {
  id: string;
  name: string;
  paused: number;
  created_at: number;
}

export type { ReputationPolicy };
export type SesTenantStatus = "ENABLED" | "REINSTATED" | "DISABLED" | "NOT_FOUND";
export type SuppressionScope = "ACCOUNT" | "TENANT";

export interface BindingRow {
  id: string;
  tenant_id: string;
  provider: "ses";
  aws_account_id: string;
  region: string;
  credential_ref: string;
  ses_tenant_name: string;
  ses_tenant_id: string;
  ses_tenant_arn: string;
  configuration_set: string;
  reputation_policy: ReputationPolicy;
  policy_next: ReputationPolicy | null;
  policy_next_at: number | null;
  suppression_scope: SuppressionScope;
  ses_status: SesTenantStatus | null;
  status_origin: string | null;
  status_cause: string | null;
  status_at: number | null;
  status_checked_at: number | null;
  hold_reason: string | null;
  hold_at: number | null;
  ownership: "managed" | "adopted";
  created_at: number;
  retired_at: number | null;
}

export interface TokenRow {
  id: string;
  tenant_id: string;
  project_id: string;
  secret_sha256: string;
  label: string;
  mode: TokenMode;
  created_at: number;
  revoked_at: number | null;
  /** Space-separated scopes. */
  scopes: string;
  /** A JSON array of domain names, or null for every domain of the project. */
  allowed_domains: string | null;
  daily_limit: number | null;
  expires_at: number | null;
  /** The connection grant that issued it, for a site token; null for an operator's token. */
  grant_id: string | null;
  /** The workspace's opaque site id, for a site token. */
  site_id: string | null;
}

export function iso(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

export function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

/** `jane@example.com` becomes `j***@example.com`, for operator views and logs. */
export function maskAddress(address: string): string {
  const at = address.lastIndexOf("@");
  if (at <= 0) return "***";
  return `${address[0]}***${address.slice(at)}`;
}
