/** Bindings, vars, and secrets the Worker reads. See wrangler.jsonc and docs/SELF_HOSTING.md. */
export interface Env {
  DB: D1Database;
  /** "ses" sends through Amazon SES. Any other value captures mail without sending it. */
  DELIVERY_MODE?: string;
  AWS_REGION: string;
  /** When set, provider events from any other AWS account are refused. */
  AWS_ACCOUNT_ID?: string;
  SES_CONFIGURATION_SET: string;
  /** The bootstrap stack's EventBridge dead-letter queue, drained by the scheduled task. */
  SES_EVENTS_DLQ_URL?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  /** Operator credential for /admin routes. */
  ADMIN_TOKEN?: string;
  /** Shared secret EventBridge sends on /ingress/ses. */
  INGRESS_KEY?: string;
  /** Seals webhook signing secrets at rest: base64 of 32 random bytes. */
  WEBHOOK_SECRET_KEY?: string;
  /** The key before the last rotation, until the cron has resealed everything. */
  WEBHOOK_SECRET_KEY_PREVIOUS?: string;
  /** Comma-separated ports webhook URLs may use besides 443, such as `8443`. Empty by default. */
  WEBHOOK_PORTS?: string;
  /**
   * Cloudflare Access for /admin. With all three set, /admin also requires a valid Access JWT
   * from one of ACCESS_ALLOWED; with only some set, /admin is refused. The team domain is like
   * `example.cloudflareaccess.com`.
   */
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  /** Comma-separated emails, or Access service token client ids, allowed to use /admin. */
  ACCESS_ALLOWED?: string;
  /**
   * Workers AI, for the content screen's classifier. Optional: without it the screen applies its
   * rules alone. Called only for marked mail of projects whose screen is observe or hold.
   */
  AI?: Ai;
  /**
   * Operator alert mail. With all three set, new volume and screen alerts are mailed to
   * ALERT_EMAIL_TO from ALERT_EMAIL_FROM, accepted with ALERT_EMAIL_TOKEN (a secret: a live
   * messages:send token of the operator's own project, whose domain ALERT_EMAIL_FROM is on).
   */
  ALERT_EMAIL_TO?: string;
  ALERT_EMAIL_FROM?: string;
  ALERT_EMAIL_TOKEN?: string;
  /** Internal provisioning service; its credentials are never held by this Worker. */
  PROVISIONER?: Fetcher;
}
