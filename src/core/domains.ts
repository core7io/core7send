import type { SesClient } from "../providers/ses.ts";
import { isValidDomain } from "../shared/address.ts";
import { newId } from "../shared/ids.ts";
import { ApiError } from "./errors.ts";
import { type DomainRow, iso } from "./rows.ts";
import { activeBinding } from "./tenants.ts";

/** Sending domains, provisioned through the backend or CLI and rechecked by the sender. */

const PENDING_RECHECK_MS = 5 * 60_000;
const VERIFIED_RECHECK_MS = 24 * 3_600_000;

/**
 * Registers a sending domain with a project. `associated` records that `c7send domain add` has
 * associated the domain's SES identity with the tenant's SES tenant; it needs a binding.
 */
export async function registerDomain(
  db: D1Database,
  input: { projectId: string; name: string; mailFromDomain: string; associated?: boolean },
  now: number,
): Promise<DomainRow> {
  const name = input.name.toLowerCase();
  const mailFrom = input.mailFromDomain.toLowerCase();
  if (!isValidDomain(name)) throw new ApiError(400, "invalid_request", "name: not a domain");
  if (!isValidDomain(mailFrom) || !mailFrom.endsWith(`.${name}`)) {
    throw new ApiError(400, "invalid_request", "mail_from_domain: must be a subdomain of name");
  }
  const project = await db
    .prepare("SELECT tenant_id FROM projects WHERE id = ?")
    .bind(input.projectId)
    .first<{ tenant_id: string }>();
  if (!project) throw new ApiError(404, "not_found", "Unknown project");

  let bindingId: string | null = null;
  if (input.associated) {
    const binding = await activeBinding(db, project.tenant_id);
    if (!binding) {
      throw new ApiError(409, "tenant_not_connected", "The project's tenant has no SES tenant");
    }
    bindingId = binding.id;
  }

  const existing = await db
    .prepare("SELECT * FROM domains WHERE name = ?")
    .bind(name)
    .first<DomainRow>();
  if (existing) {
    if (existing.project_id !== input.projectId) {
      throw new ApiError(409, "domain_taken", `${name} belongs to another project`);
    }
    if (bindingId && existing.association_binding_id !== bindingId) {
      await db
        .prepare("UPDATE domains SET association_binding_id = ?, associated_at = ? WHERE id = ?")
        .bind(bindingId, now, existing.id)
        .run();
      return { ...existing, association_binding_id: bindingId, associated_at: now };
    }
    return existing;
  }
  const id = newId("dom", now);
  await db
    .prepare(
      `INSERT INTO domains (id, tenant_id, project_id, name, mail_from_domain, created_at,
         association_binding_id, associated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      project.tenant_id,
      input.projectId,
      name,
      mailFrom,
      now,
      bindingId,
      bindingId ? now : null,
    )
    .run();
  const row = await db.prepare("SELECT * FROM domains WHERE id = ?").bind(id).first<DomainRow>();
  if (!row) throw new Error("registered domain disappeared");
  return row;
}

/** Reads the SES identity and records whether the domain can send. */
export async function checkDomain(
  db: D1Database,
  ses: SesClient,
  domain: DomainRow,
  now: number,
): Promise<DomainRow> {
  const response = await ses.getEmailIdentity(domain.name);
  let status = domain.status;
  let dkim = domain.dkim_status;
  let mailFrom = domain.mail_from_status;
  if (response.status === 404) {
    status = "failed";
    dkim = "NOT_FOUND";
  } else if (response.status >= 200 && response.status < 300) {
    const body = response.body as {
      VerifiedForSendingStatus?: boolean;
      DkimAttributes?: { Status?: string };
      MailFromAttributes?: { MailFromDomainStatus?: string };
    };
    dkim = body.DkimAttributes?.Status ?? null;
    mailFrom = body.MailFromAttributes?.MailFromDomainStatus ?? null;
    status =
      body.VerifiedForSendingStatus === true
        ? "verified"
        : dkim === "FAILED"
          ? "failed"
          : "pending";
  } else {
    throw new ApiError(
      503,
      "domain_check_failed",
      "The provider did not confirm domain verification",
    );
  }
  await db
    .prepare(
      `UPDATE domains SET status = ?, dkim_status = ?, mail_from_status = ?, checked_at = ?,
         verified_at = CASE WHEN ? = 'verified' THEN COALESCE(verified_at, ?) ELSE verified_at END
       WHERE id = ?`,
    )
    .bind(status, dkim, mailFrom, now, status, now, domain.id)
    .run();
  return { ...domain, status, dkim_status: dkim, mail_from_status: mailFrom, checked_at: now };
}

export async function checkDueDomains(
  db: D1Database,
  ses: SesClient,
  now: number,
  limit = 5,
): Promise<number> {
  const { results } = await db
    .prepare(
      `SELECT * FROM domains
       WHERE (status != 'verified' AND (checked_at IS NULL OR checked_at < ?))
          OR (status = 'verified' AND (checked_at IS NULL OR checked_at < ?))
       ORDER BY checked_at IS NOT NULL, checked_at LIMIT ?`,
    )
    .bind(now - PENDING_RECHECK_MS, now - VERIFIED_RECHECK_MS, limit)
    .all<DomainRow>();
  for (const domain of results) await checkDomain(db, ses, domain, now);
  return results.length;
}

/**
 * What stops a domain's removal, each a subquery that finds it: `?1` is the domain, `?2` now.
 * Mail from it keeps its record as evidence; a token limited to it would be left with a domain it
 * can't send from; an unfinished provisioning operation would register it again; a running
 * provisioning step (the global lease) may be about to; and a connection grant that approved it
 * would see the name again if another project registered it.
 */
const REMOVAL_BLOCKERS = {
  messages: "SELECT id FROM messages WHERE from_domain = ?1",
  tokens: `SELECT t.id FROM tokens t, json_each(t.allowed_domains) j
    WHERE t.revoked_at IS NULL AND j.value = ?1`,
  operations: `SELECT id, state FROM provisioning_operations
    WHERE domain = ?1 AND state NOT IN ('ready', 'blocked', 'cancelled')`,
  lease: "SELECT owner FROM provisioning_lock WHERE lease_until > ?2",
  grants: `SELECT g.id FROM connection_grant_domains gd
    JOIN connection_grants g ON g.id = gd.grant_id
    WHERE gd.domain = ?1 AND g.revoked_at IS NULL`,
} as const;
const REMOVAL_GUARD = Object.values(REMOVAL_BLOCKERS)
  .map((query) => `NOT EXISTS (${query})`)
  .join(" AND ");

export interface DomainRemoval {
  row: DomainRow;
  /** Every provisioning operation for the domain; finished and blocked ones go with it. */
  operations: Array<{ id: string; state: string }>;
  refusals: Array<{ code: string; message: string }>;
}

/** The registered domain and why it can't be removed now, if anything stops it. Only reads. */
export async function domainRemoval(
  db: D1Database,
  nameArg: string,
  now: number,
): Promise<DomainRemoval> {
  const name = nameArg.toLowerCase();
  const row = await db
    .prepare("SELECT * FROM domains WHERE name = ?")
    .bind(name)
    .first<DomainRow>();
  if (!row) throw new ApiError(404, "not_found", "Unknown domain");
  // Each statement binds only the parameters it uses; the lease's is now, alone.
  const [messages, tokens, inFlight, lease, operations, grants] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS n FROM (${REMOVAL_BLOCKERS.messages})`).bind(name),
    db.prepare(`${REMOVAL_BLOCKERS.tokens} ORDER BY t.id`).bind(name),
    db.prepare(`${REMOVAL_BLOCKERS.operations} ORDER BY id`).bind(name),
    db.prepare(REMOVAL_BLOCKERS.lease.replace("?2", "?1")).bind(now),
    db
      .prepare("SELECT id, state FROM provisioning_operations WHERE domain = ? ORDER BY id")
      .bind(name),
    db.prepare(`${REMOVAL_BLOCKERS.grants} ORDER BY g.id`).bind(name),
  ]);
  const refusals: DomainRemoval["refusals"] = [];
  const sent = (messages?.results[0] as { n: number } | undefined)?.n ?? 0;
  if (sent > 0) {
    refusals.push({
      code: "domain_has_messages",
      message: `core7send has ${sent} message(s) from ${name}, which keep its record as evidence.`,
    });
  }
  const tokenIds = (tokens?.results ?? []).map((t) => (t as { id: string }).id);
  if (tokenIds.length > 0) {
    refusals.push({
      code: "domain_has_tokens",
      message: `Unrevoked token(s) ${tokenIds.join(", ")} may send from ${name}; revoke them first.`,
    });
  }
  for (const op of (inFlight?.results ?? []) as Array<{ id: string; state: string }>) {
    refusals.push({
      code: "domain_operation_in_flight",
      message: `Provisioning operation ${op.id} is ${op.state} for ${name} and would register it again.`,
    });
  }
  const grantIds = (grants?.results ?? []).map((g) => (g as { id: string }).id);
  if (grantIds.length > 0) {
    refusals.push({
      code: "domain_has_grants",
      message: `Connection grant(s) ${grantIds.join(", ")} approve ${name}; remove the approval first.`,
    });
  }
  if ((lease?.results.length ?? 0) > 0) {
    refusals.push({
      code: "provisioner_busy",
      message: "A provisioning step is running now; try again in a few minutes.",
    });
  }
  return {
    row,
    operations: (operations?.results ?? []) as DomainRemoval["operations"],
    refusals,
  };
}

function inUse(removal: DomainRemoval): ApiError {
  return new ApiError(409, "domain_in_use", removal.refusals.map((r) => r.message).join(" "));
}

/**
 * Removes core7send's record of a domain, and the finished or blocked provisioning operations that
 * still reserve its name, unless something in REMOVAL_BLOCKERS stops it. The guard is checked
 * again in the same transaction as the deletes. SES and DNS are the CLI's.
 */
export async function removeDomain(
  db: D1Database,
  name: string,
  now: number,
): Promise<DomainRemoval> {
  const removal = await domainRemoval(db, name, now);
  if (removal.refusals.length > 0) throw inUse(removal);
  const { row } = removal;
  const [, deleted] = await db.batch([
    db
      .prepare(`DELETE FROM provisioning_operations WHERE domain = ?1 AND ${REMOVAL_GUARD}`)
      .bind(row.name, now),
    db
      .prepare(`DELETE FROM domains WHERE id = ?3 AND ${REMOVAL_GUARD}`)
      .bind(row.name, now, row.id),
  ]);
  if (!deleted?.meta.changes) {
    const again = await domainRemoval(db, row.name, now);
    if (again.refusals.length > 0) throw inUse(again);
    throw new ApiError(409, "domain_changed", "The domain changed while it was being removed");
  }
  return removal;
}

export function domainView(row: DomainRow) {
  return {
    id: row.id,
    project_id: row.project_id,
    name: row.name,
    mail_from_domain: row.mail_from_domain,
    status: row.status,
    dkim_status: row.dkim_status,
    mail_from_status: row.mail_from_status,
    checked_at: iso(row.checked_at),
    verified_at: iso(row.verified_at),
    association_binding_id: row.association_binding_id,
    associated_at: iso(row.associated_at),
  };
}
