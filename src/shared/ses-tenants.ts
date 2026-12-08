/**
 * SES tenant naming and ARNs, shared by the Worker and the CLI. No runtime dependencies.
 */

export type ReputationPolicy = "none" | "standard" | "strict";

export const REPUTATION_POLICIES: readonly ReputationPolicy[] = ["none", "standard", "strict"];

/** The Worker's one AWS credential pair, held as the AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY secrets. */
export const WORKER_CREDENTIAL_REF = "worker-secret:AWS_ACCESS_KEY_ID";

const TENANT_ID = /^ten_[0-9a-z]{26}$/;

/**
 * The SES tenant name for a core7send tenant: its id. SES allows up to 64 letters, digits, `-`
 * and `_`, and the `ten_` prefix is what the sender's IAM condition matches.
 */
export function sesTenantNameFor(tenantId: string): string {
  if (!TENANT_ID.test(tenantId)) throw new Error("not a core7send tenant id");
  return tenantId;
}

/** What CreateTenant allows in a name: up to 64 letters, digits, `-` and `_`. */
export const SES_TENANT_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function isSesTenantName(name: string): boolean {
  return SES_TENANT_NAME.test(name);
}

/**
 * True for names in core7send's own namespace, `ten_*`. The sender's IAM condition allows every
 * such name, so only core7send makes SES tenants with them; an adopted SES tenant may carry one
 * only if it is the adopting tenant's own id.
 */
export function isGeneratedTenantName(name: string): boolean {
  return name.startsWith("ten_");
}

/**
 * The bootstrap's `AdoptedTenantNames` parameter: empty, or up to 15 SES tenant names separated by
 * commas. Only name characters can pass, so no IAM wildcard (`*`, `?`) or policy variable (`${...}`)
 * can reach the sender's `ses:TenantName` condition. The count is bounded, not only the length:
 * each name adds to the sender's inline policy, which IAM limits to 2,048 characters, and 15 of
 * the longest fit (test/cli/bootstrap.test.ts renders it). The template's AllowedPattern is this one.
 */
export const ADOPTED_TENANT_NAMES = /^$|^[A-Za-z0-9_-]{1,64}(,[A-Za-z0-9_-]{1,64}){0,14}$/;

/** The ARN of an SES-managed reputation policy, in the form the SES tenants guide gives. */
export function reputationPolicyArn(
  region: string,
  policy: ReputationPolicy,
  partition = "aws",
): string {
  return `arn:${partition}:ses:${region}:aws:reputation-policy/${policy}`;
}

/** The policy an SES-managed policy ARN names, or null for anything else. */
export function parseReputationPolicyArn(
  arn: string,
  region: string,
  partition: string,
): ReputationPolicy | null {
  for (const policy of REPUTATION_POLICIES) {
    if (arn === reputationPolicyArn(region, policy, partition)) return policy;
  }
  return null;
}

export interface TenantArn {
  partition: string;
  region: string;
  account: string;
  /** Present when the ARN has the `tenant/<name>/<id>` form that SES events carry. */
  name: string | null;
  /** The tenant id, in the same form. */
  id: string | null;
  resource: string;
}

export function parseTenantArn(arn: string): TenantArn | null {
  const match = /^arn:(aws[a-z-]*):ses:([a-z0-9-]+):(\d{12}):tenant\/([A-Za-z0-9_/-]{1,200})$/.exec(
    arn,
  );
  if (!match) return null;
  const partition = match[1] as string;
  const region = match[2] as string;
  const account = match[3] as string;
  const resource = match[4] as string;
  const parts = resource.split("/");
  const named = parts.length === 2 && parts[0] !== "" && parts[1] !== "";
  return {
    partition,
    region,
    account,
    resource,
    name: named ? (parts[0] ?? null) : null,
    id: named ? (parts[1] ?? null) : null,
  };
}

/** The kinds of resource SES associates with a tenant, by their ARN's resource type. */
export type SesResourceKind = "identity" | "configuration-set" | "template";

export interface SesResourceArn {
  partition: string;
  region: string;
  account: string;
  kind: SesResourceKind;
  name: string;
}

/** An identity's, configuration set's or template's ARN, or null for anything else. */
export function parseSesResourceArn(arn: string): SesResourceArn | null {
  const match =
    /^arn:(aws[a-z-]*):ses:([a-z0-9-]+):(\d{12}):(identity|configuration-set|template)\/([^/]+)$/.exec(
      arn,
    );
  if (!match) return null;
  return {
    partition: match[1] as string,
    region: match[2] as string,
    account: match[3] as string,
    kind: match[4] as SesResourceKind,
    name: match[5] as string,
  };
}

/** The ARN of an SES resource in the tenant's account and region. */
export function sesResourceArn(
  tenant: Pick<TenantArn, "partition" | "region" | "account">,
  kind: "identity" | "configuration-set",
  name: string,
): string {
  return `arn:${tenant.partition}:ses:${tenant.region}:${tenant.account}:${kind}/${name}`;
}
