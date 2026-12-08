/** The seam between the dispatch engine and a provider. */
import type { SendOutcome, SesClient } from "../providers/ses.ts";
import type { BindingRow, MessageBody, MessageRow } from "./rows.ts";

/** Where a message goes in SES: its binding's SES tenant, configuration set and connection. */
export interface SesTenantTarget {
  bindingId: string;
  tenantName: string;
  configurationSet: string;
  accountId: string;
  region: string;
  credentialRef: string;
}

export interface PreparedMessage {
  messageId: string;
  projectId: string;
  tenantId: string;
  /** Absent when the message was accepted without a binding, which SES mail never is. */
  sesTenant?: SesTenantTarget;
  from: string;
  to: string;
  replyTo: string[];
  subject: string;
  text?: string;
  html?: string;
  headers: Array<[string, string]>;
  tags: Array<[string, string]>;
}

export type TransportOutcome = SendOutcome | { kind: "captured" };

export interface Transport {
  readonly name: string;
  /**
   * True when the transport sends through SES as the message's SES tenant. Live mail is then
   * claimed only from a domain associated with the message's binding, so mail SES would refuse
   * waits in the queue instead of being sent to be refused.
   */
  readonly tenanted?: boolean;
  send(message: PreparedMessage): Promise<TransportOutcome>;
}

/** Records the message instead of sending it. Used for test tokens and any non-production run. */
export const captureTransport: Transport = {
  name: "capture",
  send: async () => ({ kind: "captured" }),
};

/** The connection the Worker's credential sends through. */
export interface SesConnection {
  accountId: string | undefined;
  region: string;
  credentialRef: string;
}

/**
 * Sends through SES as the message's SES tenant. A message without a binding (accepted while the
 * deployment only captured) is put back without calling SES, to wait for its deadline; the claim
 * doesn't take such mail in the first place. A binding for another account, region or credential
 * holds the tenant, so mail is never sent through a connection it was not accepted for.
 */
export function sesTransport(ses: SesClient, connection: SesConnection): Transport {
  return {
    name: "ses",
    tenanted: true,
    send: async (message) => {
      const target = message.sesTenant;
      if (!target) {
        return {
          kind: "not_accepted",
          code: "tenant_binding_missing",
          retryable: true,
          hold: "binding_missing",
        };
      }
      if (
        target.region !== connection.region ||
        target.region !== ses.region ||
        target.accountId !== connection.accountId ||
        target.credentialRef !== connection.credentialRef
      ) {
        return {
          kind: "not_accepted",
          code: "binding_mismatch",
          retryable: true,
          hold: "binding_mismatch",
        };
      }
      return ses.sendEmail({
        FromEmailAddress: message.from,
        Destination: { ToAddresses: [message.to] },
        ...(message.replyTo.length > 0 ? { ReplyToAddresses: message.replyTo } : {}),
        Content: {
          Simple: {
            Subject: { Data: message.subject, Charset: "UTF-8" },
            Body: {
              ...(message.text !== undefined
                ? { Text: { Data: message.text, Charset: "UTF-8" } }
                : {}),
              ...(message.html !== undefined
                ? { Html: { Data: message.html, Charset: "UTF-8" } }
                : {}),
            },
            ...(message.headers.length > 0
              ? { Headers: message.headers.map(([Name, Value]) => ({ Name, Value })) }
              : {}),
          },
        },
        ConfigurationSetName: target.configurationSet,
        TenantName: target.tenantName,
        EmailTags: [
          { Name: "c7s_msg", Value: message.messageId },
          { Name: "c7s_project", Value: message.projectId },
          { Name: "c7s_tenant", Value: message.tenantId },
          ...message.tags.map(([Name, Value]) => ({ Name, Value })),
        ],
      });
    },
  };
}

export function prepare(
  row: MessageRow,
  binding: BindingRow | null = null,
): PreparedMessage | null {
  if (!row.body_json) return null;
  const body = JSON.parse(row.body_json) as MessageBody;
  const prepared: PreparedMessage = {
    messageId: row.id,
    projectId: row.project_id,
    tenantId: row.tenant_id,
    from: body.from,
    to: row.to_address,
    replyTo: body.reply_to,
    subject: row.subject,
    headers: body.headers,
    tags: body.tags,
  };
  if (body.text !== undefined) prepared.text = body.text;
  if (body.html !== undefined) prepared.html = body.html;
  if (binding) {
    prepared.sesTenant = {
      bindingId: binding.id,
      tenantName: binding.ses_tenant_name,
      configurationSet: binding.configuration_set,
      accountId: binding.aws_account_id,
      region: binding.region,
      credentialRef: binding.credential_ref,
    };
  }
  return prepared;
}
