import { describe, it, expect } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import app from "../app";
import { db, usersTable, whispsTable, notificationsTable, notificationReadsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { TEST_USER_HEADER } from "./setup";

// GET /api/user/badges is the ONE badge poll current clients run (lib/
// badges.ts on the frontend) in place of three separate ones. Its whole
// contract is "same numbers as the three old endpoints, in one request" —
// older cached bundles still poll those directly, so the two must never
// disagree. These pin that, across every input each count looks at.

function asUser(clerkId: string) {
  return { [TEST_USER_HEADER]: clerkId };
}

// Fresh ids per test: several limiters are in-memory and keyed per user for
// the lifetime of this file.
function freshClerkId(label: string) {
  return `clerk_badges_${label}_${randomUUID()}`;
}

async function ensure(clerkId: string) {
  await request(app).get("/api/user/profile").set(asUser(clerkId));
  return db.select().from(usersTable).where(eq(usersTable.clerkId, clerkId)).then((r) => r[0]!);
}

async function sendMatchedWhisp(senderClerkId: string, recipientClerkId: string) {
  const res = await request(app)
    .post("/api/whisps")
    .set(asUser(senderClerkId))
    .send({
      videoUrl: "https://youtu.be/dQw4w9WgXcQ",
      deliveryMethod: "whisper_link",
      whisperChannel: "email",
      recipientEmail: `${recipientClerkId}@blindwhisper.com`,
    });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

async function individualCounts(clerkId: string) {
  const [notifications, whisperBox, received] = await Promise.all([
    request(app).get("/api/user/notifications/unread-count").set(asUser(clerkId)),
    request(app).get("/api/whisper-box/unread-count").set(asUser(clerkId)),
    request(app).get("/api/whisps/received-unread-count").set(asUser(clerkId)),
  ]);
  expect(notifications.status).toBe(200);
  expect(whisperBox.status).toBe(200);
  expect(received.status).toBe(200);
  return {
    notificationUnreadCount: notifications.body.unreadCount,
    unreadReplyCount: notifications.body.unreadReplyCount,
    whisperBoxUnreadCount: whisperBox.body.unreadCount,
    receivedWhispUnreadCount: received.body.unreadCount,
  };
}

describe("GET /api/user/badges", () => {
  it("requires auth", async () => {
    const res = await request(app).get("/api/user/badges");
    expect(res.status).toBe(401);
  });

  it("is all zeros for a fresh account", async () => {
    const clerkId = freshClerkId("fresh");
    await ensure(clerkId);
    const res = await request(app).get("/api/user/badges").set(asUser(clerkId));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      notificationUnreadCount: 0,
      unreadReplyCount: 0,
      whisperBoxUnreadCount: 0,
      receivedWhispUnreadCount: 0,
    });
  });

  it("matches the three individual unread-count endpoints exactly", async () => {
    const senderClerkId = freshClerkId("sender");
    const recipientClerkId = freshClerkId("recipient");
    await ensure(senderClerkId);
    const recipient = await ensure(recipientClerkId);

    // Received whisps: two delivered to the recipient, one of them opened —
    // so exactly one counts. (Each matched delivery also drops its own
    // notification row, which the notification counts pick up.)
    const first = await sendMatchedWhisp(senderClerkId, recipientClerkId);
    await sendMatchedWhisp(senderClerkId, recipientClerkId);
    await db.update(whispsTable).set({ openedAt: new Date() }).where(eq(whispsTable.id, first.id));

    // Notifications: an unread reply, a read reply, and a still-deferred
    // reply (deliverAfter set — hidden until the scheduler releases it, so
    // it must not count anywhere).
    const unreadReplyId = randomUUID();
    const readReplyId = randomUUID();
    await db.insert(notificationsTable).values([
      { id: unreadReplyId, targetUserId: recipient.id, title: "Reply", body: "b", url: null, createdByAdminId: null, kind: "reply" },
      { id: readReplyId, targetUserId: recipient.id, title: "Reply", body: "b", url: null, createdByAdminId: null, kind: "reply" },
      {
        id: randomUUID(),
        targetUserId: recipient.id,
        title: "Deferred",
        body: "b",
        url: null,
        createdByAdminId: null,
        kind: "reply",
        deliverAfter: new Date(Date.now() + 5 * 60_000),
      },
    ]);
    await db.insert(notificationReadsTable).values({ id: randomUUID(), notificationId: readReplyId, userId: recipient.id, readAt: new Date() });

    // Whisper Box: two anonymous messages, one then marked read.
    const enable = await request(app).post("/api/whisper-box/enable").set(asUser(recipientClerkId));
    const handle = enable.body.handle as string;
    for (const messageText of ["You are kind.", "You are funny."]) {
      const send = await request(app).post(`/api/public/whisper-box/${handle}`).send({ messageText });
      expect(send.status).toBe(201);
    }
    const inbox = await request(app).get("/api/whisper-box").set(asUser(recipientClerkId));
    const markRead = await request(app).post(`/api/whisper-box/${inbox.body.items[0].id}/read`).set(asUser(recipientClerkId));
    expect(markRead.status).toBe(204);

    const badges = await request(app).get("/api/user/badges").set(asUser(recipientClerkId));
    expect(badges.status).toBe(200);
    const individual = await individualCounts(recipientClerkId);
    expect(badges.body).toEqual(individual);

    // And the numbers are the ones the seeding above implies, so the
    // equality isn't just two endpoints agreeing on zero.
    expect(badges.body.receivedWhispUnreadCount).toBe(1);
    expect(badges.body.whisperBoxUnreadCount).toBe(1);
    expect(badges.body.unreadReplyCount).toBe(1);
    expect(badges.body.notificationUnreadCount).toBeGreaterThanOrEqual(2);
    expect(badges.body.notificationUnreadCount).toBe(individual.notificationUnreadCount);
  });

  it("only counts the caller's own items", async () => {
    const senderClerkId = freshClerkId("sender2");
    const recipientClerkId = freshClerkId("recipient2");
    await ensure(senderClerkId);
    await ensure(recipientClerkId);
    await sendMatchedWhisp(senderClerkId, recipientClerkId);

    const senderBadges = await request(app).get("/api/user/badges").set(asUser(senderClerkId));
    expect(senderBadges.status).toBe(200);
    expect(senderBadges.body.receivedWhispUnreadCount).toBe(0);
    expect(senderBadges.body).toEqual(await individualCounts(senderClerkId));

    const recipientBadges = await request(app).get("/api/user/badges").set(asUser(recipientClerkId));
    expect(recipientBadges.body.receivedWhispUnreadCount).toBe(1);
  });
});
