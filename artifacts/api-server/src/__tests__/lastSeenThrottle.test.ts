import { describe, it, expect } from "vitest";
import request from "supertest";
import { randomUUID } from "crypto";
import app from "../app";
import { db, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { TEST_USER_HEADER } from "./setup";
import { LAST_SEEN_WRITE_INTERVAL_MS, shouldWriteLastSeen, resetLastSeenThrottleForTests } from "../lib/ensureUser";
import { ONLINE_WINDOW_MS, isOnline } from "../lib/presence";

// lib/ensureUser.ts used to UPDATE users.lastSeenAt on every authenticated
// request (every badge poll). It now writes only once the stored value is
// LAST_SEEN_WRITE_INTERVAL_MS old, and lib/presence.ts's window is widened
// to match so an active user never reads as offline between writes.

function asUser(userId: string) {
  return { [TEST_USER_HEADER]: userId };
}

async function lastSeen(clerkId: string): Promise<Date | null> {
  return db.select({ at: usersTable.lastSeenAt }).from(usersTable).where(eq(usersTable.clerkId, clerkId)).then((r) => r[0]?.at ?? null);
}

async function setLastSeen(clerkId: string, at: Date) {
  await db.update(usersTable).set({ lastSeenAt: at }).where(eq(usersTable.clerkId, clerkId));
}

// The write is fire-and-forget, so give it a moment to land (or not).
async function settle() {
  await new Promise((r) => setTimeout(r, 150));
}

describe("lastSeenAt write throttle", () => {
  it("does not rewrite a fresh lastSeenAt on every request", async () => {
    const clerkId = `clerk_last_seen_${randomUUID()}`;
    expect((await request(app).get("/api/user/profile").set(asUser(clerkId))).status).toBe(200);

    const recent = new Date(Date.now() - 2 * 60_000);
    await setLastSeen(clerkId, recent);
    resetLastSeenThrottleForTests();

    for (let i = 0; i < 3; i++) await request(app).get("/api/user/profile").set(asUser(clerkId));
    await settle();
    expect((await lastSeen(clerkId))?.getTime()).toBe(recent.getTime());
  });

  it("refreshes it once it's older than the write interval", async () => {
    const clerkId = `clerk_last_seen_stale_${randomUUID()}`;
    await request(app).get("/api/user/profile").set(asUser(clerkId));

    const stale = new Date(Date.now() - LAST_SEEN_WRITE_INTERVAL_MS - 60_000);
    await setLastSeen(clerkId, stale);
    resetLastSeenThrottleForTests();

    await request(app).get("/api/user/profile").set(asUser(clerkId));
    await settle();
    expect((await lastSeen(clerkId))!.getTime()).toBeGreaterThan(Date.now() - 10_000);
  });

  it("collapses a burst of concurrent requests on a stale row into one write decision per instance", () => {
    resetLastSeenThrottleForTests();
    const stale = new Date(Date.now() - LAST_SEEN_WRITE_INTERVAL_MS - 1);
    expect(shouldWriteLastSeen("u1", stale)).toBe(true);
    // Same stale row read by the next parallel request — no second write.
    expect(shouldWriteLastSeen("u1", stale)).toBe(false);
    expect(shouldWriteLastSeen("u2", null)).toBe(true);
  });

  it("the online window covers the throttle, so an active user never drops offline between writes", () => {
    expect(ONLINE_WINDOW_MS).toBeGreaterThanOrEqual(LAST_SEEN_WRITE_INTERVAL_MS + 5 * 60_000);
    // Stored value is at most just under the write interval old while active.
    expect(isOnline(new Date(Date.now() - LAST_SEEN_WRITE_INTERVAL_MS + 1000))).toBe(true);
  });
});

describe("requireAuth + ensureUser share one users lookup", () => {
  it("still refuses a banned account (the ban check runs on requireAuth's own read)", async () => {
    const clerkId = `clerk_banned_shared_${randomUUID()}`;
    await request(app).get("/api/user/profile").set(asUser(clerkId));
    await db.update(usersTable).set({ banned: true }).where(eq(usersTable.clerkId, clerkId));

    const res = await request(app).get("/api/user/profile").set(asUser(clerkId));
    expect(res.status).toBe(403);
  });

  it("returns the same, current profile through the preloaded row", async () => {
    const clerkId = `clerk_preloaded_${randomUUID()}`;
    const first = await request(app).get("/api/user/profile").set(asUser(clerkId));
    await db.update(usersTable).set({ fullName: "Renamed Person" }).where(eq(usersTable.clerkId, clerkId));
    const second = await request(app).get("/api/user/profile").set(asUser(clerkId));
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    expect(second.body.fullName).toBe("Renamed Person");
  });
});
