/** Builds the runtime dependencies from the Worker environment. */

import type { AlertMailConfig } from "./core/alert-mail.ts";
import type { ScheduledDeps } from "./core/maintenance.ts";
import { type AiRunner, type Classifier, workersAiClassifier } from "./core/screen.ts";
import { WORKER_CREDENTIAL_REF } from "./core/tenants.ts";
import { captureTransport, sesTransport, type Transport } from "./core/transport.ts";
import type { Env } from "./env.ts";
import { SesClient } from "./providers/ses.ts";
import { SqsClient } from "./providers/sqs.ts";
import { parsePorts } from "./shared/netguard.ts";
import type { SecretKeys } from "./shared/secretbox.ts";

export function sesClientFor(env: Env): SesClient | null {
  if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) return null;
  return new SesClient({
    accessKeyId: env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    region: env.AWS_REGION,
  });
}

/**
 * Refuses every send, definitely, so messages wait instead of becoming uncertain. It stands in
 * for SES, so it claims only what SES would be sent.
 */
const unconfiguredTransport: Transport = {
  name: "unconfigured",
  tenanted: true,
  send: async () => ({
    kind: "not_accepted",
    code: "ses_not_configured",
    retryable: true,
    retryAfterMs: 5 * 60_000,
  }),
};

/** Live mail is sent only when DELIVERY_MODE is exactly "ses". Everything else captures. */
export function liveTransportFor(env: Env): Transport {
  if (env.DELIVERY_MODE !== "ses") return captureTransport;
  const ses = sesClientFor(env);
  return ses
    ? sesTransport(ses, {
        accountId: env.AWS_ACCOUNT_ID || undefined,
        region: env.AWS_REGION,
        credentialRef: WORKER_CREDENTIAL_REF,
      })
    : unconfiguredTransport;
}

export function webhookKeysFor(env: Env): SecretKeys {
  return {
    current: env.WEBHOOK_SECRET_KEY || undefined,
    previous: env.WEBHOOK_SECRET_KEY_PREVIOUS || undefined,
  };
}

/** Ports webhooks may use besides 443, from WEBHOOK_PORTS. */
export function webhookPortsFor(env: Env): number[] {
  return parsePorts(env.WEBHOOK_PORTS);
}

export function expectationsFor(env: Env) {
  return { accountId: env.AWS_ACCOUNT_ID || undefined, region: env.AWS_REGION || undefined };
}

/** The content screen's model, when the Worker has a Workers AI binding. */
export function classifierFor(env: Env): Classifier | null {
  return env.AI ? workersAiClassifier(env.AI as unknown as AiRunner) : null;
}

/** Operator alert mail, when all three settings are present. */
export function alertMailFor(env: Env): AlertMailConfig | null {
  return env.ALERT_EMAIL_TO && env.ALERT_EMAIL_FROM && env.ALERT_EMAIL_TOKEN
    ? { to: env.ALERT_EMAIL_TO, from: env.ALERT_EMAIL_FROM, token: env.ALERT_EMAIL_TOKEN }
    : null;
}

export function scheduledDepsFor(env: Env): ScheduledDeps {
  const ses = sesClientFor(env);
  const sqs =
    env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY && env.SES_EVENTS_DLQ_URL
      ? new SqsClient({
          accessKeyId: env.AWS_ACCESS_KEY_ID,
          secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
          region: env.AWS_REGION,
        })
      : null;
  return {
    db: env.DB,
    live: liveTransportFor(env),
    ses,
    sqs,
    deadLetterQueueUrl: env.SES_EVENTS_DLQ_URL || null,
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    expect: expectationsFor(env),
    webhookKeys: webhookKeysFor(env),
    webhookPorts: webhookPortsFor(env),
    classifier: classifierFor(env),
    alertMail: alertMailFor(env),
    requireBinding: env.DELIVERY_MODE === "ses",
  };
}
