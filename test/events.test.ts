import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { acceptMessage } from "../src/core/accept.ts";
import { dispatchMessage } from "../src/core/dispatch.ts";
import { ingestSesEvent } from "../src/core/events.ts";
import { fakeTransport, getMessage, seed, sendBody, sesEvent } from "./helpers.ts";

const expect_ = { accountId: "123456789012", region: "us-east-1" };

async function sentMessage(providerMessageId = "ses-provider-id-1") {
  const s = await seed();
  const { row } = await acceptMessage(
    env.DB,
    s.principal,
    crypto.randomUUID(),
    sendBody(s.domain),
    Date.now(),
  );
  await dispatchMessage(
    { db: env.DB, live: fakeTransport({ kind: "accepted", providerMessageId }), now: Date.now },
    row.id,
  );
  return { s, id: row.id };
}

describe("SES events", () => {
  it("resolves an uncertain attempt when SES reports the send", async () => {
    const s = await seed();
    const { row } = await acceptMessage(env.DB, s.principal, "k", sendBody(s.domain), Date.now());
    await dispatchMessage(
      { db: env.DB, live: fakeTransport({ kind: "unknown", code: "timeout" }), now: Date.now },
      row.id,
    );
    expect((await getMessage(row.id))?.state).toBe("uncertain");

    const outcome = await ingestSesEvent(
      env.DB,
      sesEvent("Send", { messageId: row.id }),
      Date.now(),
      expect_,
    );
    expect(outcome).toBe("applied");
    const resolved = await getMessage(row.id);
    expect(resolved?.state).toBe("sent");
    expect(resolved?.provider_message_id).toBe("ses-provider-id-1");
  });

  it("applies a delivery once, however many times it arrives", async () => {
    const { id } = await sentMessage();
    const event = sesEvent("Delivery", { messageId: id, id: `evt-${id}` });
    expect(await ingestSesEvent(env.DB, event, Date.now(), expect_)).toBe("applied");
    expect(await ingestSesEvent(env.DB, event, Date.now(), expect_)).toBe("duplicate");
    expect((await getMessage(id))?.delivery).toBe("delivered");
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM provider_events WHERE id = ?")
      .bind(`evt-${id}`)
      .first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("suppresses a hard-bounced recipient, including their queued mail", async () => {
    const { s, id } = await sentMessage();
    const { row: waiting } = await acceptMessage(
      env.DB,
      s.principal,
      "later",
      sendBody(s.domain),
      Date.now(),
    );
    const bounce = sesEvent("Bounce", {
      messageId: id,
      extra: { bounce: { bounceType: "Permanent", bounceSubType: "General" } },
    });
    expect(await ingestSesEvent(env.DB, bounce, Date.now(), expect_)).toBe("applied");
    expect((await getMessage(id))?.delivery).toBe("bounced");
    expect((await getMessage(waiting.id))?.state).toBe("suppressed");
    const suppression = await env.DB.prepare(
      "SELECT reason FROM suppressions WHERE tenant_id = ? AND address = ?",
    )
      .bind(s.tenantId, "visitor@example.org")
      .first<{ reason: string }>();
    expect(suppression?.reason).toBe("bounce");
  });

  it("does not suppress on a transient bounce", async () => {
    const { s, id } = await sentMessage();
    const bounce = sesEvent("Bounce", {
      messageId: id,
      extra: { bounce: { bounceType: "Transient" } },
    });
    await ingestSesEvent(env.DB, bounce, Date.now(), expect_);
    const suppression = await env.DB.prepare("SELECT 1 FROM suppressions WHERE tenant_id = ?")
      .bind(s.tenantId)
      .first();
    expect(suppression).toBeNull();
  });

  it("keeps a complaint even if a delivery arrives after it", async () => {
    const { s, id } = await sentMessage();
    await ingestSesEvent(
      env.DB,
      sesEvent("Complaint", {
        messageId: id,
        extra: { complaint: { complaintFeedbackType: "abuse" } },
      }),
      Date.now(),
      expect_,
    );
    await ingestSesEvent(env.DB, sesEvent("Delivery", { messageId: id }), Date.now(), expect_);
    expect((await getMessage(id))?.delivery).toBe("complained");
    const suppression = await env.DB.prepare("SELECT reason FROM suppressions WHERE tenant_id = ?")
      .bind(s.tenantId)
      .first<{ reason: string }>();
    expect(suppression?.reason).toBe("complaint");
  });

  it("ignores events that disagree with the stored message", async () => {
    const { s, id } = await sentMessage("real-id");
    const wrongProvider = sesEvent("Bounce", {
      messageId: id,
      providerMessageId: "forged-id",
      extra: { bounce: { bounceType: "Permanent" } },
    });
    expect(await ingestSesEvent(env.DB, wrongProvider, Date.now(), expect_)).toBe("mismatch");
    const wrongRecipient = sesEvent("Complaint", {
      messageId: id,
      providerMessageId: "real-id",
      to: "someone-else@example.org",
    });
    expect(await ingestSesEvent(env.DB, wrongRecipient, Date.now(), expect_)).toBe("mismatch");
    expect((await getMessage(id))?.delivery).toBeNull();
    const suppression = await env.DB.prepare("SELECT 1 FROM suppressions WHERE tenant_id = ?")
      .bind(s.tenantId)
      .first();
    expect(suppression).toBeNull();
  });

  it("keeps unmatched and foreign events out of message state", async () => {
    expect(
      await ingestSesEvent(
        env.DB,
        sesEvent("Delivery", { messageId: "msg_unknown" }),
        Date.now(),
        expect_,
      ),
    ).toBe("unmatched");
    const { id } = await sentMessage();
    expect(
      await ingestSesEvent(
        env.DB,
        sesEvent("Delivery", { messageId: id, account: "999999999999" }),
        Date.now(),
        expect_,
      ),
    ).toBe("foreign");
    expect(await ingestSesEvent(env.DB, { hello: "world" }, Date.now(), expect_)).toBe("invalid");
    expect((await getMessage(id))?.delivery).toBeNull();
  });

  it("ignores events for mail that was never handed to SES", async () => {
    const s = await seed({ mode: "test" });
    const { row } = await acceptMessage(env.DB, s.principal, "t", sendBody(s.domain), Date.now());
    await dispatchMessage({ db: env.DB, live: fakeTransport(), now: Date.now }, row.id);
    expect((await getMessage(row.id))?.state).toBe("captured");
    expect(
      await ingestSesEvent(
        env.DB,
        sesEvent("Delivery", { messageId: row.id }),
        Date.now(),
        expect_,
      ),
    ).toBe("mismatch");
    expect((await getMessage(row.id))?.delivery).toBeNull();

    const live = await seed();
    const queued = await acceptMessage(
      env.DB,
      live.principal,
      "q",
      sendBody(live.domain),
      Date.now(),
    );
    expect(
      await ingestSesEvent(
        env.DB,
        sesEvent("Send", { messageId: queued.row.id }),
        Date.now(),
        expect_,
      ),
    ).toBe("mismatch");
    expect((await getMessage(queued.row.id))?.state).toBe("queued");
  });

  it("fails a message SES rejected after accepting it", async () => {
    const { id } = await sentMessage();
    await ingestSesEvent(
      env.DB,
      sesEvent("Reject", { messageId: id, extra: { reject: { reason: "Bad content" } } }),
      Date.now(),
      expect_,
    );
    const row = await getMessage(id);
    expect(row?.state).toBe("failed");
    expect(row?.last_error).toBe("ses_rejected");
  });
});
