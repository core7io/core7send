# Content screen and volume alerts

Core7 Send includes an optional protection layer for mail whose text comes from untrusted visitors (such as contact form notifications mailed to a site owner) alongside per-project volume anomaly alerts.

## Client contract

Applications mark visitor-written mail by passing `"screen": "visitor_content"` on `POST /v1/messages`. Unmarked mail (sign-in links, invitations, receipts) is never screened and never paused by the content breaker.

| Moment                                                 | `status`               | `error`                          | Webhook                          |
| ------------------------------------------------------ | ---------------------- | -------------------------------- | -------------------------------- |
| Accepted (screen pending or project screen `off`)      | `queued`               | `null`                           | —                                |
| Accepted while project's screened mail is paused       | `held`                 | `screen_paused`                  | —                                |
| Content screen judged spam (project in `hold`)         | `held`                 | `screen_spam`                    | `message.held`                   |
| Volume breaker paused project while message was queued | `held`                 | `screen_paused`                  | `message.held`                   |
| Operator released held message                         | `queued` → final state | `operator_released`              | `message.sent` / `failed` / etc. |
| Expired before release (`not_after`)                   | `expired`              | `screen_spam` or `screen_paused` | `message.expired`                |
| Application cancelled held message                     | `failed`               | `cancelled_by_application`       | `message.failed`                 |

Held messages wait up to `not_after` (default 24h, max 7d) and expire rather than sending automatically. Applications must not resend held messages under a new idempotency key.

## How screening works

1. **Acceptance:** Commits the message atomically as before (`not_screened` if screen is `off`; `held` immediately if screened mail is paused).
2. **Classification:** Runs after acceptance (via `waitUntil` or minute cron sweep) before dispatch can claim the message:
   - **Deterministic rules first (zero cost):** Scores link count/density, URL shorteners, messenger links, raw IP/punycode hosts, risky TLDs, BBCode/HTML links in plain text, common spam phrase families, and prompt-injection attempts. A score `>= 4` marks spam immediately.
   - **Workers AI fallback:** Below score 4, if the `AI` binding is configured, `@cf/meta/llama-3.2-3b-instruct` classifies subject + body (truncated to 6,000 chars, wrapped in `<notification>` delimiters, `temperature: 0`, strict `SPAM`/`HAM` output parsing).
   - **Fail open:** Without an `AI` binding, or on timeout (8s) or invalid model output, the message proceeds (`error` verdict counted toward `screen_errors` alerts) so legitimate submissions are not silently dropped.
3. **Verdict logging:** Only rule codes, rule score, model ID, and outcome (`ham`, `spam`, `error`, `not_screened`) are saved—never message text or raw LLM output. Sensitive held messages mask subject/body in operator views and drop content immediately on expiry or cancellation.

## Volume watch and circuit breaker

Every minute, the cron compares each project's trailing 24-hour live traffic against its 7-day daily baseline (with a minimum floor of 10 messages/day):

| Alert kind           | Trigger (24h window)                                                    |
| -------------------- | ----------------------------------------------------------------------- |
| `volume_surge`       | Total live mail `> 3x` baseline                                         |
| `daily_limit_near`   | `>= 80%` of project `daily_limit`                                       |
| `visitor_mail_surge` | Marked mail `> 5x` baseline (when screen is `off` or `observe`)         |
| `screen_paused`      | Marked mail `> 5x` baseline while screen is `hold` — pauses marked mail |
| `spam_surge`         | Spam verdicts `> 3x` baseline                                           |
| `screen_errors`      | `>= 5` classifier errors in 24h                                         |

The breaker is sticky and pauses **only** `screen: "visitor_content"` mail; unmarked transactional mail continues normally so login/reset flows stay online.

## Alert email channel

Alerts always appear in `c7send alerts` and `GET /admin/overview`. When `ALERT_EMAIL_TO`, `ALERT_EMAIL_FROM`, and the secret `ALERT_EMAIL_TOKEN` (a live `messages:send` token for your operator project) are configured, new alerts are emailed through Core7 Send itself under deterministic idempotency keys (`core7send-alert-<id>`), carrying only IDs, counts, and recovery commands.

## Operating it

```sh
# 1. Start in observe mode to audit verdicts on live traffic without holding anything
pnpm c7send project screen <prj_id> observe
pnpm c7send messages list --project <prj_id>
pnpm c7send messages show <msg_id>

# 2. Enforce holds and automatic visitor-mail circuit breaking
pnpm c7send project screen <prj_id> hold

# 3. Inspect, release false positives, or resume after a breaker pause
pnpm c7send messages list --project <prj_id> --state held
pnpm c7send messages release <msg_id>
pnpm c7send project screen-resume <prj_id> [--release-held]
```

Note that `project screen-resume` restarts the baseline window so an already-counted surge does not re-trigger immediately; `--release-held` queues surge-held messages (not `screen_spam` holds).

## Cost notes

Deterministic rules run locally at no AI cost. On Cloudflare Workers Paid, the free Workers AI allocation covers 10,000 neurons/day (~2.6 neurons for a 1,000-character notice, or ~8.2 neurons at the 6,000-character cap), making typical small-site traffic effectively $0/month unless shared with heavy account-wide AI workloads.
