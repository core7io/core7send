import { describe, expect, it } from "vitest";
import { verifyWebhook } from "../packages/client/src/webhooks.ts";
import { newWebhookSecret, signWebhook } from "../src/core/webhooks.ts";

describe("webhook interoperability", () => {
  it("the client verifies exactly what the service signs", async () => {
    const secret = newWebhookSecret();
    const body = JSON.stringify({ type: "message.sent", timestamp: "t", data: { id: "msg_1" } });
    const ts = Math.floor(Date.now() / 1000);
    const headers = {
      "webhook-id": "whd_1",
      "webhook-timestamp": String(ts),
      "webhook-signature": await signWebhook(secret, "whd_1", ts, body),
    };
    expect((await verifyWebhook(secret, headers, body)).type).toBe("message.sent");
    await expect(verifyWebhook(newWebhookSecret(), headers, body)).rejects.toThrow(/signature/);
  });
});
