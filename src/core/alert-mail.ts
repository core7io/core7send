/**
 * Operator alert mail. New volume and screen alerts are mailed to the operator, so a surge is
 * noticed even when nobody is watching /admin. The mail is an ordinary message of the operator's
 * own project, accepted with that project's token (ALERT_EMAIL_TOKEN) through the same durable
 * acceptance as any other: its caps, domain checks and SES binding apply, and the idempotency key
 * names the alert, so a rerun after a crash never mails twice. It isn't marked for the screen, so
 * the breaker never pauses it, and it carries ids, counts and thresholds only: no recipient, no
 * content.
 *
 * It depends on core7send's own sending. When SES pauses the operator's tenant or the account,
 * the alert stays in /admin/alerts and the overview, which remain the record.
 */
import { acceptMessage } from "./accept.ts";
import { authenticate } from "./tokens.ts";

export interface AlertMailConfig {
  to: string;
  from: string;
  token: string;
}

/** The kinds that are mailed: those of the volume watch and the screen (volume.ts). */
export const MAILED_ALERT_KINDS = [
  "volume_surge",
  "daily_limit_near",
  "visitor_mail_surge",
  "screen_paused",
  "spam_surge",
  "screen_errors",
] as const;

/** An alert older than this is not mailed any more; it stays in /admin/alerts. */
const MAIL_WINDOW_MS = 24 * 3_600_000;

interface AlertRow {
  id: number;
  kind: string;
  project_id: string | null;
  detail_json: string | null;
  created_at: number;
}

const ADVICE: Record<string, string> = {
  volume_surge:
    "Nothing was paused: only mail marked visitor_content is paused automatically. To stop all " +
    "of this project's mail: c7send project pause <project>.",
  daily_limit_near:
    "At the limit, core7send refuses new mail from this project with 429 until the window moves.",
  visitor_mail_surge:
    "Mail marked visitor_content passed the breaker's threshold, but the project's screen isn't " +
    "hold, so nothing was paused. c7send project screen <project> hold turns it on.",
  screen_paused:
    "This project's mail marked visitor_content is held, not sent, until you resume it. Review: " +
    "c7send messages list --project <project> --state held. Resume: c7send project " +
    "screen-resume <project> [--release-held].",
  spam_surge:
    "The content screen judged an unusual number of this project's messages spam. Review: " +
    "c7send messages list --project <project> --state held.",
  screen_errors:
    "The content screen's classifier failed repeatedly; those messages were sent unscreened. " +
    "Check the Workers AI binding and c7send overview.",
};

export function alertMailBody(alert: AlertRow, config: AlertMailConfig) {
  const detail = alert.detail_json
    ? (JSON.parse(alert.detail_json) as Record<string, unknown>)
    : {};
  const project = alert.project_id ?? "(none)";
  const facts = Object.entries(detail)
    .map(([name, value]) => `  ${name}: ${String(value)}`)
    .join("\n");
  const advice = (ADVICE[alert.kind] ?? "").replaceAll("<project>", project);
  return {
    from: config.from,
    to: config.to,
    subject: `core7send alert: ${alert.kind} (${project})`,
    text: [
      `core7send raised a ${alert.kind} alert at ${new Date(alert.created_at).toISOString()}.`,
      "",
      `Project: ${project}`,
      facts,
      "",
      advice,
      "",
      `See every open alert with c7send alerts; resolve this one with c7send alerts resolve ${alert.id}.`,
    ].join("\n"),
    tags: { kind: "operator-alert" },
  };
}

/** Mails alerts not yet mailed, a few per run. Returns how many were handed to the outbox. */
export async function mailNewAlerts(
  db: D1Database,
  config: AlertMailConfig,
  now: number,
  options: { requireBinding: boolean },
  limit = 10,
): Promise<number> {
  const kinds = MAILED_ALERT_KINDS.map(() => "?").join(", ");
  const { results } = await db
    .prepare(
      `SELECT id, kind, project_id, detail_json, created_at FROM operator_alerts
       WHERE notified_at IS NULL AND resolved_at IS NULL AND created_at > ? AND kind IN (${kinds})
       ORDER BY id LIMIT ?`,
    )
    .bind(now - MAIL_WINDOW_MS, ...MAILED_ALERT_KINDS, limit)
    .all<AlertRow>();
  if (results.length === 0) return 0;
  const principal = await authenticate(db, `Bearer ${config.token}`, now);
  let mailed = 0;
  for (const alert of results) {
    try {
      await acceptMessage(
        db,
        principal,
        `core7send-alert-${alert.id}`,
        alertMailBody(alert, config),
        now,
        options,
      );
    } catch {
      // Refused (a cap, a domain, a paused project): the alert stays unmailed and is tried again
      // on the next run while it is recent. Only the count is reported.
      continue;
    }
    await db
      .prepare("UPDATE operator_alerts SET notified_at = ? WHERE id = ?")
      .bind(now, alert.id)
      .run();
    mailed++;
  }
  return mailed;
}
