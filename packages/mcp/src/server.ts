/** Builds the MCP server: five tools over one authenticated core7send client. */
import type { Core7SendClient } from "@core7send/client";
import { McpServer } from "@modelcontextprotocol/server";
import {
  CancelEmailInput,
  CancelEmailOutput,
  cancelEmail,
  GetEmailStatusInput,
  GetEmailStatusOutput,
  getEmailStatus,
  ListEmailLogsInput,
  ListEmailLogsOutput,
  ListSendingDomainsInput,
  ListSendingDomainsOutput,
  listEmailLogs,
  listSendingDomains,
  RETRY_DELAY_MS,
  SendEmailInput,
  SendEmailOutput,
  sendEmail,
} from "./tools.ts";

const INSTRUCTIONS =
  "Sends transactional email through core7send with one pre-authorized credential. The " +
  "credential, set when this server started, decides the project, the domains mail may come " +
  "from, and the daily limit; no tool argument changes them. Give every email an " +
  "idempotency_key that names its business purpose, such as order-1001-shipped, and reuse it " +
  "on every retry of that email. Accepted means stored for sending, not delivered.";

export function buildServer(
  client: Core7SendClient,
  version: string,
  retryDelayMs = RETRY_DELAY_MS,
): McpServer {
  const server = new McpServer(
    { name: "core7send", version },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  );

  server.registerTool(
    "send_email",
    {
      title: "Send an email",
      description:
        "Send one transactional email to one recipient. idempotency_key names this email's " +
        "purpose and stays the same on every retry: the same key and content return the " +
        "original message instead of sending twice; the same key with other content is " +
        "refused. outcome accepted means core7send stored it for sending, not that it was " +
        "delivered. If outcome is unknown, call again with the same key and content.",
      inputSchema: SendEmailInput,
      outputSchema: SendEmailOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    (input) => sendEmail(client, input, retryDelayMs),
  );

  server.registerTool(
    "get_email_status",
    {
      title: "Get an email's status",
      description:
        "Read an email's status by its message id or by the idempotency_key it was sent with " +
        "(exactly one). status is the handoff to the provider: queued, sent, failed, " +
        "suppressed, uncertain, expired or captured. delivery is what happened at the " +
        "recipient: delayed, delivered, bounced or complained.",
      inputSchema: GetEmailStatusInput,
      outputSchema: GetEmailStatusOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    (input) => getEmailStatus(client, input, retryDelayMs),
  );

  server.registerTool(
    "list_sending_domains",
    {
      title: "List sending domains",
      description:
        "List the domains this credential may send from, and whether it can send from each " +
        "now (sendable).",
      inputSchema: ListSendingDomainsInput,
      outputSchema: ListSendingDomainsOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    () => listSendingDomains(client, retryDelayMs),
  );

  server.registerTool(
    "cancel_email",
    {
      title: "Cancel queued email",
      description:
        "Stop a queued email by id. Cannot recall mail already being dispatched or sent. Requires messages:cancel.",
      inputSchema: CancelEmailInput,
      outputSchema: CancelEmailOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input) => cancelEmail(client, input, retryDelayMs),
  );
  server.registerTool(
    "list_email_logs",
    {
      title: "Read email request logs",
      description:
        "Read redacted request metadata for this credential. Requires logs:read. Use next as before to page backwards.",
      inputSchema: ListEmailLogsInput,
      outputSchema: ListEmailLogsOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    (input) => listEmailLogs(client, input, retryDelayMs),
  );
  return server;
}
