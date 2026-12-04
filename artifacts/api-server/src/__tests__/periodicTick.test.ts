import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { randomUUID } from "crypto";
import { db, usersTable, textWhispsTable, notificationsTable } from "@workspace/db";
import { eq } from "drizzle-orm";

// The daily prune and hourly retention sweep are counted, not run, here —
// dataPrune.test.ts covers what the prune actually deletes.
const pruneMock = vi.hoisted(() => vi.fn(async () => ({})));
const retentionMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../lib/dataPrune", () => ({ pruneOldData: pruneMock }));
vi.mock("../lib/mediaRetentionScheduler", () => ({ runMediaRetentionSweep: retentionMock }));

const { dueWork, runPeriodicTick, resetPeriodicTickForTests, MEDIA_RETENTION_INTERVAL_MS, PRUNE_INTERVAL_MS } = await import("../lib/periodicTick");
const { startMatchScheduler } = await import("../lib/matchScheduler");
const { startSuggestionAgentScheduler, suggestionAgentEnabled } = await import("../lib/suggestionAgentScheduler");

async function insertUser() {
  const id = randomUUID();
  await db.insert(usersTable).values({ id, clerkId: `clerk_tick_${id}`, email: `${id}@example.com`, plan: "free", boostCredits: 0, whisperLinksUsed: 0 });
  return id;
}

const ORIGINAL_APP_URL = process.env.PUBLIC_APP_URL;

beforeEach(() => {
  pruneMock.mockClear();
  retentionMock.mockClear();
  resetPeriodicTickForTests();
  process.env.PUBLIC_APP_URL = "https://app.example.com";
});

afterEach(() => {
  if (ORIGINAL_APP_URL === undefined) delete process.env.PUBLIC_APP_URL;
  else process.env.PUBLIC_APP_URL = ORIGINAL_APP_URL;
});

describe("dueWork probe", () => {
  it("reports nothing due on an empty database — the one query a quiet minute costs", async () => {
    expect(await dueWork()).toEqual({
      scheduledWhisps: false,
      scheduledTextWhisps: false,
      reminders: false,
      replyNotifications: false,
      videoReplyRequests: false,
      deferredNotifications: false,
    });
  });

  it("flags a due scheduled Text Whisp and a due deferred notification, but not future ones", async () => {
    const senderId = await insertUser();
    const now = Date.now();
    await db.insert(textWhispsTable).values({
      id: randomUUID(), senderId, recipientPhone: "+15551119999", publicToken: randomUUID(),
      messageText: "later", status: "scheduled", scheduledAt: new Date(now + 10 * 60_000),
    });
    await db.insert(notificationsTable).values({
      id: randomUUID(), targetUserId: senderId, title: "t", body: "b", kind: "opened", deliverAfter: new Date(now + 5 * 60_000),
    });
    let due = await dueWork();
    expect(due.scheduledTextWhisps).toBe(false);
    expect(due.deferredNotifications).toBe(false);

    await db.insert(textWhispsTable).values({
      id: randomUUID(), senderId, recipientPhone: "+15551119998", publicToken: randomUUID(),
      messageText: "now", status: "scheduled", scheduledAt: new Date(now - 60_000),
    });
    await db.insert(notificationsTable).values({
      id: randomUUID(), targetUserId: senderId, title: "t", body: "b", kind: "opened", deliverAfter: new Date(now - 1000),
    });
    due = await dueWork();
    expect(due.scheduledTextWhisps).toBe(true);
    expect(due.deferredNotifications).toBe(true);
  });
});

describe("runPeriodicTick", () => {
  it("dispatches due rows within the one tick (scheduled Text Whisp sent, deferred notification released)", async () => {
    const senderId = await insertUser();
    const recipientId = await insertUser();
    const textWhispId = randomUUID();
    const notificationId = randomUUID();
    await db.insert(textWhispsTable).values({
      id: textWhispId, senderId, recipientUserId: recipientId, recipientPhone: "+15551119997", publicToken: randomUUID(),
      messageText: "due", status: "scheduled", scheduledAt: new Date(Date.now() - 60_000),
    });
    await db.insert(notificationsTable).values({
      id: notificationId, targetUserId: recipientId, title: "t", body: "b", kind: "opened", deliverAfter: new Date(Date.now() - 1000),
    });

    await runPeriodicTick();

    const tw = await db.select().from(textWhispsTable).where(eq(textWhispsTable.id, textWhispId)).then((r) => r[0]!);
    expect(tw.status).toBe("sent");
    const n = await db.select().from(notificationsTable).where(eq(notificationsTable.id, notificationId)).then((r) => r[0]!);
    expect(n.deliverAfter).toBeNull();
  });

  it("runs media retention at most hourly and the data prune at most daily (first prune deferred after start)", async () => {
    const t0 = Date.now();
    await runPeriodicTick(new Date(t0));
    expect(retentionMock).toHaveBeenCalledTimes(1);
    expect(pruneMock).not.toHaveBeenCalled(); // first prune waits a few minutes past start

    await runPeriodicTick(new Date(t0 + 60_000));
    expect(retentionMock).toHaveBeenCalledTimes(1);

    await runPeriodicTick(new Date(t0 + 11 * 60_000));
    expect(pruneMock).toHaveBeenCalledTimes(1);

    await runPeriodicTick(new Date(t0 + MEDIA_RETENTION_INTERVAL_MS + 1000));
    expect(retentionMock).toHaveBeenCalledTimes(2);
    expect(pruneMock).toHaveBeenCalledTimes(1);

    await runPeriodicTick(new Date(t0 + 11 * 60_000 + PRUNE_INTERVAL_MS));
    expect(pruneMock).toHaveBeenCalledTimes(2);
  });

  it("keeps going when one sweep throws", async () => {
    retentionMock.mockRejectedValueOnce(new Error("storage down"));
    await expect(runPeriodicTick(new Date(Date.now() + 11 * 60_000))).resolves.toBeUndefined();
    expect(pruneMock).toHaveBeenCalledTimes(1);
  });
});

describe("feature-gated schedulers", () => {
  it("never starts Ghost Boost matching while Ghost Boost is disabled", () => {
    const spy = vi.spyOn(globalThis, "setInterval");
    try {
      expect(startMatchScheduler()).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps the suggestion agent off unless SUGGESTIONS_AGENT_ENABLED=true", () => {
    const original = process.env.SUGGESTIONS_AGENT_ENABLED;
    const spy = vi.spyOn(globalThis, "setInterval").mockImplementation((() => ({ unref() {} })) as any);
    try {
      delete process.env.SUGGESTIONS_AGENT_ENABLED;
      expect(suggestionAgentEnabled()).toBe(false);
      expect(startSuggestionAgentScheduler()).toBe(false);
      process.env.SUGGESTIONS_AGENT_ENABLED = "1";
      expect(startSuggestionAgentScheduler()).toBe(false);
      expect(spy).not.toHaveBeenCalled();

      process.env.SUGGESTIONS_AGENT_ENABLED = "true";
      expect(startSuggestionAgentScheduler()).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      if (original === undefined) delete process.env.SUGGESTIONS_AGENT_ENABLED;
      else process.env.SUGGESTIONS_AGENT_ENABLED = original;
    }
  });
});
