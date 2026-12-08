/**
 * Plans the DNS records an SES sending domain needs, against what already exists.
 *
 * Rules: never overwrite or delete; a record that already matches is left alone; anything
 * that would clash is reported as a conflict for a person to resolve. The root domain's own
 * SPF and MX records are never touched: SES uses the MAIL FROM subdomain for SPF.
 */

export interface DnsRecord {
  type: string;
  name: string;
  content: string;
  priority?: number;
}

export interface PlannedRecord extends DnsRecord {
  type: "CNAME" | "MX" | "TXT";
  purpose: "dkim" | "mail_from_mx" | "mail_from_spf" | "dmarc";
}

export type PlanStep =
  | { action: "create"; record: PlannedRecord }
  | { action: "exists"; record: PlannedRecord }
  | { action: "conflict"; record: PlannedRecord; existing: DnsRecord[]; reason: string };

/**
 * `exists`: the domain or a parent already publishes this policy, which is kept as it is.
 * `planned`: nothing in the domain's chain publishes one, so a monitoring policy goes at the
 * domain's own name. `unknown`: part of the chain couldn't be read, so nothing is planned.
 */
export type DmarcStatus =
  | { state: "exists"; name: string; existing: string }
  | { state: "planned"; name: string }
  | { state: "unknown" };

export interface DomainPlan {
  steps: PlanStep[];
  dmarc: DmarcStatus;
  conflicts: number;
}

export interface PlanInput {
  domain: string;
  mailFromDomain: string;
  region: string;
  /** SES Easy DKIM tokens, or null when the identity does not exist yet. */
  dkimTokens: string[] | null;
  dmarcRua?: string;
  /**
   * The names `dmarcNames(domain)` gives, all of them read into `existing`; null when any of them
   * couldn't be read, so that no DMARC record is planned.
   */
  dmarcNames: string[] | null;
  /** Existing records by lowercased name. */
  existing: Map<string, DnsRecord[]>;
  /**
   * What SES reports verified for an existing identity, when DNS can't be read. Those records are
   * published, so they are planned as existing: a domain another sender already uses needs none.
   */
  verified?: { dkim: boolean; mailFrom: boolean };
}

/**
 * Where a receiver may find the domain's DMARC policy: the domain itself and each parent below its
 * top-level domain, from the domain up. Without a public suffix list core7send can't tell which
 * parent is the organizational domain, so it reads them all.
 */
export function dmarcNames(domain: string): string[] {
  const labels = domain.toLowerCase().split(".");
  return labels.slice(0, -1).map((_, i) => `_dmarc.${labels.slice(i).join(".")}`);
}

export function unquoteTxt(content: string): string {
  const parts = content.match(/"((?:[^"\\]|\\.)*)"/g);
  if (!parts) return content.trim();
  return parts.map((p) => p.slice(1, -1).replace(/\\(.)/g, "$1")).join("");
}

function normalizeHost(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "");
}

export function desiredRecords(input: PlanInput): PlannedRecord[] {
  const records: PlannedRecord[] = [];
  for (const token of input.dkimTokens ?? []) {
    records.push({
      type: "CNAME",
      name: `${token}._domainkey.${input.domain}`,
      content: `${token}.dkim.amazonses.com`,
      purpose: "dkim",
    });
  }
  records.push(
    {
      type: "MX",
      name: input.mailFromDomain,
      content: `feedback-smtp.${input.region}.amazonses.com`,
      priority: 10,
      purpose: "mail_from_mx",
    },
    {
      type: "TXT",
      name: input.mailFromDomain,
      content: "v=spf1 include:amazonses.com ~all",
      purpose: "mail_from_spf",
    },
  );
  return records;
}

export function planDomain(input: PlanInput): DomainPlan {
  const steps: PlanStep[] = desiredRecords(input).map((record) =>
    (record.purpose === "dkim" ? input.verified?.dkim : input.verified?.mailFrom)
      ? { action: "exists", record }
      : planRecord(record, input.existing.get(record.name.toLowerCase()) ?? []),
  );

  // A monitoring policy only where nothing in the domain's chain has one: an existing policy,
  // here or on a parent, is never weakened or duplicated, and an unread chain plans nothing.
  const dmarc = dmarcStatus(input);
  if (dmarc.state === "planned") {
    const content = `v=DMARC1; p=none;${input.dmarcRua ? ` rua=${input.dmarcRua};` : ""}`;
    const record: PlannedRecord = { type: "TXT", name: dmarc.name, content, purpose: "dmarc" };
    const cname = (input.existing.get(dmarc.name) ?? []).filter((r) => r.type === "CNAME");
    steps.push(
      cname.length > 0
        ? {
            action: "conflict",
            record,
            existing: cname,
            reason: "a CNAME already exists at this name",
          }
        : { action: "create", record },
    );
  }

  return { steps, dmarc, conflicts: steps.filter((s) => s.action === "conflict").length };
}

function dmarcStatus(input: PlanInput): DmarcStatus {
  if (input.dmarcNames === null) return { state: "unknown" };
  for (const name of input.dmarcNames) {
    const found = (input.existing.get(name.toLowerCase()) ?? []).find(
      (r) => r.type === "TXT" && /^v=DMARC1/i.test(unquoteTxt(r.content)),
    );
    if (found) return { state: "exists", name, existing: unquoteTxt(found.content) };
  }
  return { state: "planned", name: `_dmarc.${input.domain.toLowerCase()}` };
}

function planRecord(record: PlannedRecord, existing: DnsRecord[]): PlanStep {
  const cnames = existing.filter((r) => r.type === "CNAME");
  if (record.type === "CNAME") {
    if (cnames.some((r) => normalizeHost(r.content) === normalizeHost(record.content))) {
      return { action: "exists", record };
    }
    if (existing.length > 0) {
      return {
        action: "conflict",
        record,
        existing,
        reason: "another record already uses this name",
      };
    }
    return { action: "create", record };
  }
  if (cnames.length > 0) {
    return {
      action: "conflict",
      record,
      existing: cnames,
      reason: "a CNAME already exists at this name",
    };
  }
  if (record.type === "MX") {
    const mx = existing.filter((r) => r.type === "MX");
    if (mx.some((r) => normalizeHost(r.content) === normalizeHost(record.content))) {
      return { action: "exists", record };
    }
    if (mx.length > 0) {
      return {
        action: "conflict",
        record,
        existing: mx,
        reason: "this name already receives mail elsewhere",
      };
    }
    return { action: "create", record };
  }
  const spf = existing.filter((r) => r.type === "TXT" && /^v=spf1/i.test(unquoteTxt(r.content)));
  if (spf.some((r) => unquoteTxt(r.content) === record.content))
    return { action: "exists", record };
  if (spf.length > 0) {
    return {
      action: "conflict",
      record,
      existing: spf,
      reason: "a different SPF record exists at this name",
    };
  }
  return { action: "create", record };
}
