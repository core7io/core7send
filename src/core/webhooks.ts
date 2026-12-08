/**
 * Outgoing webhooks. A database trigger enqueues one delivery per meaningful message change,
 * in the same transaction as the change. This module sends due deliveries, signed with the
 * Standard Webhooks scheme (the scheme Svix uses), and retries with backoff.
 *
 * Payloads carry ids and states only. They never include recipients or message content.
 * Signing secrets are stored sealed (src/shared/secretbox.ts). Every delivery re-checks its URL
 * against the address rules, and redirects are never followed: a 3xx stops the delivery.
 */
import { base64Decode, base64Encode, hmacSha256 } from "../shared/crypto.ts";
import { webhookUrlProblem } from "../shared/netguard.ts";
import { isSealed, keyId, openSecret, type SecretKeys, sealSecret } from "../shared/secretbox.ts";

/** What a sealed webhook secret is bound to: its project. */
export function webhookSecretContext(projectId: string): string {
  return `webhook-secret:${projectId}`;
}

export function sealWebhookSecret(secret: string, keys: SecretKeys, projectId: string) {
  return sealSecret(secret, keys, webhookSecretContext(projectId));
}

/** Opens a stored secret. A plaintext `whsec_` value is from before 0003 and is resealed by the cron. */
export async function openWebhookSecret(stored: string, keys: SecretKeys, projectId: string) {
  return isSealed(stored) ? openSecret(stored, keys, webhookSecretContext(projectId)) : stored;
}

/**
 * Reseals stored secrets that are plaintext or sealed under a previous key, a few per run, so a
 * key rotation completes on its own. Needs the current key; does nothing without it.
 */
export async function resealWebhookSecrets(db: D1Database, keys: SecretKeys, limit = 25) {
  if (!keys.current) return 0;
  const current = `c7s1.${await keyId(keys.current)}.`;
  const { results } = await db
    .prepare(
      `SELECT id, webhook_secret FROM projects
       WHERE webhook_secret IS NOT NULL AND substr(webhook_secret, 1, ?) != ? LIMIT ?`,
    )
    .bind(current.length, current, limit)
    .all<{ id: string; webhook_secret: string }>();
  let resealed = 0;
  for (const row of results) {
    let plain: string;
    try {
      plain = await openWebhookSecret(row.webhook_secret, keys, row.id);
    } catch {
      continue; // Sealed under a key no longer configured; the operator rotates it.
    }
    const sealed = await sealWebhookSecret(plain, keys, row.id);
    const result = await db
      .prepare("UPDATE projects SET webhook_secret = ? WHERE id = ? AND webhook_secret = ?")
      .bind(sealed, row.id, row.webhook_secret)
      .run();
    resealed += result.meta.changes;
  }
  return resealed;
}

const RETRY_DELAYS_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  3_600_000,
  3 * 3_600_000,
  6 * 3_600_000,
  12 * 3_600_000,
];

/** A Standard Webhooks secret: `whsec_` and 32 random bytes in base64. */
export function newWebhookSecret(): string {
  return `whsec_${base64Encode(crypto.getRandomValues(new Uint8Array(32)))}`;
}

export async function signWebhook(
  secret: string,
  id: string,
  timestampSeconds: number,
  body: string,
): Promise<string> {
  const key = base64Decode(secret.startsWith("whsec_") ? secret.slice(6) : secret);
  const signature = await hmacSha256(key, `${id}.${timestampSeconds}.${body}`);
  return `v1,${base64Encode(signature)}`;
}

interface DueDelivery {
  id: string;
  project_id: string;
  type: string;
  payload_json: string;
  attempts: number;
  created_at: number;
  webhook_url: string | null;
  webhook_secret: string | null;
}

export async function deliverDueWebhooks(
  db: D1Database,
  now: number,
  fetchImpl: typeof fetch,
  keys: SecretKeys,
  limit = 25,
  /** Ports allowed besides 443 (WEBHOOK_PORTS). */
  ports: readonly number[] = [],
): Promise<{ delivered: number; failed: number; retried: number }> {
  const { results } = await db
    .prepare(
      `SELECT w.id, w.project_id, w.type, w.payload_json, w.attempts, w.created_at,
              p.webhook_url, p.webhook_secret
       FROM webhook_deliveries w JOIN projects p ON p.id = w.project_id
       WHERE w.state = 'pending' AND w.next_attempt_at <= ?
       ORDER BY w.next_attempt_at LIMIT ?`,
    )
    .bind(now, limit)
    .all<DueDelivery>();

  const tally = { delivered: 0, failed: 0, retried: 0 };
  const stop = async (id: string, error: string, status: number | null = null) => {
    await db
      .prepare(
        `UPDATE webhook_deliveries SET state = 'failed', attempts = attempts + ?, last_status = ?,
           last_error = ? WHERE id = ?`,
      )
      .bind(status === null ? 0 : 1, status, error, id)
      .run();
    tally.failed++;
  };
  for (const delivery of results) {
    if (!delivery.webhook_url || !delivery.webhook_secret) {
      await stop(delivery.id, "webhook_removed");
      continue;
    }
    if (webhookUrlProblem(delivery.webhook_url, { ports })) {
      await stop(delivery.id, "url_refused");
      continue;
    }
    let secret: string;
    try {
      secret = await openWebhookSecret(delivery.webhook_secret, keys, delivery.project_id);
    } catch {
      // A missing or rotated-out key is the operator's to fix; keep the delivery for later.
      const attempts = delivery.attempts + 1;
      if (attempts > RETRY_DELAYS_MS.length) {
        await stop(delivery.id, "secret_unavailable");
      } else {
        await db
          .prepare(
            `UPDATE webhook_deliveries SET attempts = ?, last_error = 'secret_unavailable',
               next_attempt_at = ? WHERE id = ?`,
          )
          .bind(attempts, now + (RETRY_DELAYS_MS[attempts - 1] ?? 3_600_000), delivery.id)
          .run();
        tally.retried++;
      }
      continue;
    }
    const body = JSON.stringify({
      type: delivery.type,
      timestamp: new Date(delivery.created_at).toISOString(),
      data: JSON.parse(delivery.payload_json) as unknown,
    });
    const timestamp = Math.floor(now / 1000);
    let status = 0;
    try {
      const response = await fetchImpl(delivery.webhook_url, {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          "user-agent": "core7send-webhooks/1",
          "webhook-id": delivery.id,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": await signWebhook(secret, delivery.id, timestamp, body),
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      status = response.status;
      await response.body?.cancel();
    } catch {
      status = 0;
    }

    const attempts = delivery.attempts + 1;
    if (status >= 300 && status < 400) {
      // Redirects are refused, not followed, so a response can't point a delivery elsewhere.
      await stop(delivery.id, "redirect_refused", status);
    } else if (status >= 200 && status < 300) {
      await db
        .prepare(
          "UPDATE webhook_deliveries SET state = 'delivered', attempts = ?, last_status = ? WHERE id = ?",
        )
        .bind(attempts, status, delivery.id)
        .run();
      tally.delivered++;
    } else if (attempts > RETRY_DELAYS_MS.length) {
      await db
        .prepare(
          "UPDATE webhook_deliveries SET state = 'failed', attempts = ?, last_status = ? WHERE id = ?",
        )
        .bind(attempts, status, delivery.id)
        .run();
      tally.failed++;
    } else {
      const delay = RETRY_DELAYS_MS[attempts - 1] ?? 3_600_000;
      await db
        .prepare(
          "UPDATE webhook_deliveries SET attempts = ?, last_status = ?, next_attempt_at = ? WHERE id = ?",
        )
        .bind(attempts, status, now + delay, delivery.id)
        .run();
      tally.retried++;
    }
  }
  return tally;
}
