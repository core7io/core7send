/**
 * The volume watch and the screened-mail breaker, run by the cron. Each project's live mail in
 * the last 24 hours is compared with its own baseline: the daily average of the 7 days before,
 * never less than a floor, so a quiet or new project has a sensible threshold. Counting is per
 * project and global, never per sender or IP: an abuser who paces themselves still adds up.
 *
 * - Alerts, at most one per project and kind each UTC day while the condition holds: all mail
 *   over ALERT_MULTIPLE times baseline; 80% of the project's daily_limit; marked mail over
 *   PAUSE_MULTIPLE times its baseline in a project whose screen doesn't hold; spam verdicts over
 *   SPAM_MULTIPLE times their baseline; classifier failures at SCREEN_ERRORS_PER_DAY.
 * - The breaker: in a project whose screen is `hold`, marked mail (`screen: visitor_content`)
 *   over PAUSE_MULTIPLE times its baseline pauses that project's marked mail. Queued marked mail
 *   becomes `held` (error `screen_paused`), so do new marked messages, and the pause is sticky
 *   until the operator resumes it. Only marked mail pauses: a project's own mail, such as sign-in
 *   links, is never paused automatically; a surge of it is alerted, and the operator decides.
 *
 * The thresholds are first defaults (architecture §15.6: tune them from real traffic). They
 * follow the owner's contact-form breaker: with a baseline of about one a day, it alerts above
 * 30 messages in 24 hours and pauses above 50.
 */
import type { ContentScreenMode } from "./rows.ts";
import { alertStatement } from "./tenants.ts";

const DAY_MS = 24 * 3_600_000;
export const BASELINE_DAYS = 7;
export const FLOOR_PER_DAY = 10;
export const ALERT_MULTIPLE = 3;
export const PAUSE_MULTIPLE = 5;
export const SPAM_MULTIPLE = 3;
export const SCREEN_ERRORS_PER_DAY = 5;
export const DAILY_LIMIT_SHARE = 0.8;

/** The count above which a 24-hour window is unusual: a multiple of the baseline, floored. */
export function threshold(baselineDays: number, multiple: number): number {
  return multiple * Math.max(baselineDays / BASELINE_DAYS, FLOOR_PER_DAY);
}

interface ProjectVolume {
  id: string;
  tenant_id: string;
  name: string;
  daily_limit: number;
  content_screen: ContentScreenMode;
  screen_paused_at: number | null;
  day_total: number;
  prior_total: number;
  day_marked: number;
  prior_marked: number;
  day_spam: number;
  prior_spam: number;
  day_errors: number;
}

export async function watchVolume(db: D1Database, now: number): Promise<number> {
  const day = now - DAY_MS;
  const since = now - (BASELINE_DAYS + 1) * DAY_MS;
  // Live mail only: a test credential never sends. Marked mail after the last resume counts
  // toward the breaker, so a resume starts the window afresh.
  const { results } = await db
    .prepare(
      `SELECT p.id, p.tenant_id, p.name, p.daily_limit, p.content_screen, p.screen_paused_at,
         SUM(m.created_at > ?1) AS day_total,
         SUM(m.created_at <= ?1) AS prior_total,
         SUM(m.screen IS NOT NULL AND m.created_at > MAX(?1, COALESCE(p.screen_resumed_at, 0)))
           AS day_marked,
         SUM(m.screen IS NOT NULL AND m.created_at <= ?1) AS prior_marked,
         SUM(m.screen_verdict = 'spam' AND m.created_at > ?1) AS day_spam,
         SUM(m.screen_verdict = 'spam' AND m.created_at <= ?1) AS prior_spam,
         SUM(m.screen_verdict = 'error' AND m.created_at > ?1) AS day_errors
       FROM projects p JOIN messages m ON m.project_id = p.id
       WHERE m.mode = 'live' AND m.created_at > ?2
       GROUP BY p.id`,
    )
    .bind(day, since)
    .all<ProjectVolume>();

  const date = new Date(now).toISOString().slice(0, 10);
  const statements: D1PreparedStatement[] = [];
  for (const p of results) {
    const alert = (kind: string, detail: Record<string, unknown>) =>
      alertStatement(db, now, {
        key: `${kind}:${p.id}:${date}`,
        kind,
        tenantId: p.tenant_id,
        projectId: p.id,
        detail: { project: p.name, ...detail },
      });

    const total = threshold(p.prior_total, ALERT_MULTIPLE);
    if (p.day_total > total) {
      statements.push(
        alert("volume_surge", {
          last_24h: p.day_total,
          threshold: total,
          ...baseline(p.prior_total),
        }),
      );
    }
    if (p.day_total >= p.daily_limit * DAILY_LIMIT_SHARE) {
      statements.push(
        alert("daily_limit_near", { last_24h: p.day_total, daily_limit: p.daily_limit }),
      );
    }
    const marked = threshold(p.prior_marked, PAUSE_MULTIPLE);
    if (p.day_marked > marked) {
      const detail = { last_24h: p.day_marked, threshold: marked, ...baseline(p.prior_marked) };
      if (p.content_screen === "hold" && p.screen_paused_at === null) {
        statements.push(...pauseStatements(db, p, now, detail));
      } else if (p.content_screen !== "hold") {
        statements.push(alert("visitor_mail_surge", { ...detail, screen: p.content_screen }));
      }
    }
    const spam = threshold(p.prior_spam, SPAM_MULTIPLE);
    if (p.day_spam > spam) {
      statements.push(
        alert("spam_surge", { last_24h: p.day_spam, threshold: spam, ...baseline(p.prior_spam) }),
      );
    }
    if (p.day_errors >= SCREEN_ERRORS_PER_DAY) {
      statements.push(alert("screen_errors", { last_24h: p.day_errors }));
    }
  }
  if (statements.length === 0) return 0;
  const outcome = await db.batch(statements);
  return outcome.reduce((sum, r) => sum + r.meta.changes, 0);
}

function baseline(priorDays: number) {
  return { baseline_per_day: Math.round((priorDays / BASELINE_DAYS) * 10) / 10 };
}

/**
 * Pauses a project's marked mail and holds what of it is queued, in one batch. The pause is
 * conditional, so two runs can't both pause, and the alert is raised only by the run whose pause
 * took effect.
 */
function pauseStatements(
  db: D1Database,
  p: ProjectVolume,
  now: number,
  detail: Record<string, unknown>,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE projects SET screen_paused_at = ?
         WHERE id = ? AND screen_paused_at IS NULL AND content_screen = 'hold'`,
      )
      .bind(now, p.id),
    db
      .prepare(
        `UPDATE messages SET state = 'held', last_error = 'screen_paused', updated_at = ?1
         WHERE project_id = ?2 AND state = 'queued' AND screen IS NOT NULL
           AND (SELECT screen_paused_at FROM projects WHERE id = ?2) = ?1`,
      )
      .bind(now, p.id),
    alertStatement(
      db,
      now,
      {
        key: `screen_paused:${p.id}:${now}`,
        kind: "screen_paused",
        tenantId: p.tenant_id,
        projectId: p.id,
        detail: { project: p.name, ...detail },
      },
      {
        sql: "(SELECT screen_paused_at FROM projects WHERE id = ?) = ?",
        values: [p.id, now],
      },
    ),
  ];
}

/**
 * The operator's resume of a project's marked mail. It clears the pause, restarts the breaker's
 * window, and resolves the pause alert. With `releaseHeld`, mail the pause held goes back to the
 * queue (and through the screen, if it had no verdict yet); mail held as spam stays held either
 * way: release it one by one.
 */
export async function resumeScreenedMail(
  db: D1Database,
  projectId: string,
  releaseHeld: boolean,
  now: number,
): Promise<{ resumed: boolean; released: number }> {
  const statements = [
    db
      .prepare(
        `UPDATE projects SET screen_paused_at = NULL, screen_resumed_at = ?
         WHERE id = ? AND screen_paused_at IS NOT NULL`,
      )
      .bind(now, projectId),
    db
      .prepare(
        `UPDATE operator_alerts SET resolved_at = ?
         WHERE project_id = ? AND kind = 'screen_paused' AND resolved_at IS NULL`,
      )
      .bind(now, projectId),
  ];
  if (releaseHeld) {
    statements.push(
      db
        .prepare(
          `UPDATE messages SET state = 'queued', next_attempt_at = ?1, updated_at = ?1,
             last_error = 'operator_released'
           WHERE project_id = ?2 AND state = 'held' AND last_error = 'screen_paused'
             AND not_after > ?1`,
        )
        .bind(now, projectId),
    );
  }
  const [paused, , released] = await db.batch(statements);
  return { resumed: (paused?.meta.changes ?? 0) > 0, released: released?.meta.changes ?? 0 };
}
