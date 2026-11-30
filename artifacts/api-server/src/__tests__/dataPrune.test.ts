import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { randomUUID } from "crypto";
import {
  db,
  pool,
  usersTable,
  whispsTable,
  trackingEventsTable,
  deliveryAttemptsTable,
  featureEventsTable,
  visitorSessionsTable,
  notificationsTable,
  notificationReadsTable,
  bugIssuesTable,
  bugOccurrencesTable,
  circleCommentsTable,
  debateTopicsTable,
  debateTopicCommentsTable,
} from "@workspace/db";
import { inArray } from "drizzle-orm";

const objectStorageMock = vi.hoisted(() => ({
  uploadObject: vi.fn(async () => true),
  downloadObject: vi.fn(async () => null),
  deleteObject: vi.fn(async (_key: string) => undefined),
}));
vi.mock("../lib/objectStorage", () => objectStorageMock);

const { pruneOldData, DEAD_COMMENT_IMAGE_GRACE_DAYS } = await import("../lib/dataPrune");

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

async function ids<T extends { id: any }>(table: any): Promise<string[]> {
  return (await db.select({ id: table.id }).from(table)).map((r: { id: string }) => r.id);
}

// setup.ts's truncate list doesn't cover these tables (other suites never
// write them directly) — clean up what this file inserts.
const bugIssueIds: string[] = [];
const visitorIds: string[] = [];
afterEach(async () => {
  if (bugIssueIds.length) {
    await db.delete(bugOccurrencesTable).where(inArray(bugOccurrencesTable.issueId, bugIssueIds));
    await db.delete(bugIssuesTable).where(inArray(bugIssuesTable.id, bugIssueIds));
    bugIssueIds.length = 0;
  }
  if (visitorIds.length) {
    await db.delete(visitorSessionsTable).where(inArray(visitorSessionsTable.id, visitorIds));
    visitorIds.length = 0;
  }
});

beforeEach(() => {
  objectStorageMock.deleteObject.mockClear();
});

async function insertUser() {
  const id = randomUUID();
  await db.insert(usersTable).values({ id, clerkId: `clerk_prune_${id}`, email: `${id}@example.com`, plan: "free", boostCredits: 0, whisperLinksUsed: 0 });
  return id;
}

async function insertWhisp(senderId: string, extra: Partial<typeof whispsTable.$inferInsert> = {}) {
  const id = randomUUID();
  await db.insert(whispsTable).values({ id, senderId, videoUrl: "https://example.com/v", deliveryMethod: "circle_drop", publicToken: randomUUID(), status: "delivered", ...extra });
  return id;
}

describe("pruneOldData", () => {
  it("deletes only rows past each table's window (or orphaned), keeping everything still readable", async () => {
    const userId = await insertUser();
    const liveWhisp = await insertWhisp(userId);
    const goneWhisp = randomUUID(); // never inserted: tracking rows pointing at it are orphans

    // tracking_events: old (>1y) and orphaned go; a recent row on a live whisp stays.
    await db.insert(trackingEventsTable).values([
      { id: "te_keep", whispId: liveWhisp, eventType: "opened", createdAt: ago(30) },
      { id: "te_keep_200d", whispId: liveWhisp, eventType: "opened", createdAt: ago(200) },
      { id: "te_old", whispId: liveWhisp, eventType: "opened", createdAt: ago(400) },
      { id: "te_orphan", whispId: goneWhisp, eventType: "opened", createdAt: ago(1) },
    ]);

    // delivery_attempts: kept a year.
    await db.insert(deliveryAttemptsTable).values([
      { id: "da_keep", whispId: liveWhisp, channel: "email", purpose: "whisper_link", toAddress: "a@example.com", success: true, createdAt: ago(100) },
      { id: "da_old", whispId: liveWhisp, channel: "email", purpose: "whisper_link", toAddress: "a@example.com", success: true, createdAt: ago(370) },
    ]);

    // feature_events: kept 400 days, past the admin UI's 365-day max window.
    await db.insert(featureEventsTable).values([
      { id: "fe_keep", feature: "x", count: 1, createdAt: ago(364) },
      { id: "fe_old", feature: "x", count: 1, createdAt: ago(401) },
    ]);

    // visitor_sessions: unpinged for 90 days.
    visitorIds.push("v:prune-keep", "v:prune-old");
    await db.insert(visitorSessionsTable).values([
      { id: "v:prune-keep", visitorId: "prune-keep", deviceType: "desktop", lastPingAt: ago(10) },
      { id: "v:prune-old", visitorId: "prune-old", deviceType: "desktop", lastPingAt: ago(91) },
    ]);

    // notifications: old AND finished-with (read by target, or broadcast) go
    // along with their read rows; old-but-unread, recent, and still-deferred stay.
    await db.insert(notificationsTable).values([
      { id: "n_old_read", targetUserId: userId, title: "t", body: "b", createdAt: ago(100) },
      { id: "n_old_broadcast", targetUserId: null, title: "t", body: "b", createdAt: ago(100) },
      { id: "n_old_unread", targetUserId: userId, title: "t", body: "b", createdAt: ago(100) },
      { id: "n_recent_read", targetUserId: userId, title: "t", body: "b", createdAt: ago(10) },
      { id: "n_old_deferred", targetUserId: userId, title: "t", body: "b", createdAt: ago(100), deliverAfter: new Date(Date.now() + 60_000) },
    ]);
    await db.insert(notificationReadsTable).values([
      { id: "nr_old_read", notificationId: "n_old_read", userId },
      { id: "nr_broadcast", notificationId: "n_old_broadcast", userId },
      { id: "nr_recent", notificationId: "n_recent_read", userId },
    ]);

    // bug occurrences: old occurrences of a RESOLVED issue go; the issue row,
    // and every occurrence of an unresolved issue, stay.
    const resolved = randomUUID();
    const open = randomUUID();
    bugIssueIds.push(resolved, open);
    await db.insert(bugIssuesTable).values([
      { id: resolved, fingerprint: `fp_${resolved}`, source: "backend", message: "m", resolved: true },
      { id: open, fingerprint: `fp_${open}`, source: "backend", message: "m", resolved: false },
    ]);
    await db.insert(bugOccurrencesTable).values([
      { id: "bo_resolved_old", issueId: resolved, createdAt: ago(100) },
      { id: "bo_resolved_recent", issueId: resolved, createdAt: ago(5) },
      { id: "bo_open_old", issueId: open, createdAt: ago(100) },
    ]);

    const result = await pruneOldData();

    expect(await ids(trackingEventsTable)).toEqual(expect.arrayContaining(["te_keep", "te_keep_200d"]));
    expect(await ids(trackingEventsTable)).toHaveLength(2);
    expect(await ids(deliveryAttemptsTable)).toEqual(["da_keep"]);
    expect(await ids(featureEventsTable)).toEqual(["fe_keep"]);
    const visitors = await ids(visitorSessionsTable);
    expect(visitors).toContain("v:prune-keep");
    expect(visitors).not.toContain("v:prune-old");
    expect((await ids(notificationsTable)).sort()).toEqual(["n_old_deferred", "n_old_unread", "n_recent_read"]);
    expect(await ids(notificationReadsTable)).toEqual(["nr_recent"]);
    expect((await db.select({ id: bugOccurrencesTable.id }).from(bugOccurrencesTable).where(inArray(bugOccurrencesTable.issueId, [resolved, open]))).map((r) => r.id).sort()).toEqual(["bo_open_old", "bo_resolved_recent"]);
    expect((await db.select({ id: bugIssuesTable.id }).from(bugIssuesTable).where(inArray(bugIssuesTable.id, [resolved, open]))).length).toBe(2);

    expect(result).toMatchObject({ trackingEvents: 2, deliveryAttempts: 1, featureEvents: 1, visitorSessions: 1, notifications: 2, bugOccurrences: 1 });

    // Idempotent: a second run finds nothing more to do.
    const again = await pruneOldData();
    expect(again).toMatchObject({ trackingEvents: 0, deliveryAttempts: 0, featureEvents: 0, notifications: 0, bugOccurrences: 0, commentImages: 0 });
  });

  it("deletes comment images only once unservable past the grace window, and never a live one", async () => {
    const userId = await insertUser();
    const liveWhisp = await insertWhisp(userId);
    const takenDownWhisp = await insertWhisp(userId, { removedByAdminAt: ago(DEAD_COMMENT_IMAGE_GRACE_DAYS + 5) });
    const old = ago(DEAD_COMMENT_IMAGE_GRACE_DAYS + 10);

    await db.insert(circleCommentsTable).values([
      { id: "cc_live", whispId: liveWhisp, visitorId: "v", commentText: "c", imageObjectKey: "comment-images/live.jpg", imageModerationStatus: "ok", createdAt: old },
      { id: "cc_removed_old", whispId: liveWhisp, visitorId: "v", commentText: "c", imageObjectKey: "comment-images/removed-old.jpg", removedByAdminAt: old, createdAt: old },
      { id: "cc_removed_recent", whispId: liveWhisp, visitorId: "v", commentText: "c", imageObjectKey: "comment-images/removed-recent.jpg", removedByAdminAt: ago(2), createdAt: old },
      { id: "cc_flagged", whispId: liveWhisp, visitorId: "v", commentText: "c", imageObjectKey: "comment-images/flagged.jpg", imageModerationStatus: "flagged", createdAt: old },
      { id: "cc_post_down", whispId: takenDownWhisp, visitorId: "v", commentText: "c", imageObjectKey: "comment-images/post-down.jpg", createdAt: old },
      { id: "cc_post_gone", whispId: randomUUID(), visitorId: "v", commentText: "c", imageObjectKey: "comment-images/post-gone.jpg", createdAt: old },
    ]);

    const liveTopic = randomUUID();
    const retractedTopic = randomUUID();
    await db.insert(debateTopicsTable).values([
      { id: liveTopic, authorId: userId, topicText: "live" },
      { id: retractedTopic, authorId: userId, topicText: "retracted", deletedByAuthorAt: old },
    ]);
    await db.insert(debateTopicCommentsTable).values([
      { id: "dc_live", topicId: liveTopic, visitorId: "v", commentText: "c", imageObjectKey: "comment-images/d-live.jpg", imageModerationStatus: "ok", createdAt: old },
      { id: "dc_retracted", topicId: retractedTopic, visitorId: "v", commentText: "c", imageObjectKey: "comment-images/d-retracted.jpg", createdAt: old },
    ]);

    const result = await pruneOldData();
    expect(result.commentImages).toBe(5);

    const deletedKeys = objectStorageMock.deleteObject.mock.calls.map((c) => c[0]).sort();
    expect(deletedKeys).toEqual([
      "comment-images/d-retracted.jpg",
      "comment-images/flagged.jpg",
      "comment-images/post-down.jpg",
      "comment-images/post-gone.jpg",
      "comment-images/removed-old.jpg",
    ]);

    const circleKeys = Object.fromEntries(
      (await db.select({ id: circleCommentsTable.id, key: circleCommentsTable.imageObjectKey }).from(circleCommentsTable)).map((r) => [r.id, r.key]),
    );
    expect(circleKeys["cc_live"]).toBe("comment-images/live.jpg");
    expect(circleKeys["cc_removed_recent"]).toBe("comment-images/removed-recent.jpg");
    expect(circleKeys["cc_removed_old"]).toBeNull();
    // The comment row itself is kept.
    expect(Object.keys(circleKeys)).toHaveLength(6);

    const debateKeys = Object.fromEntries(
      (await db.select({ id: debateTopicCommentsTable.id, key: debateTopicCommentsTable.imageObjectKey }).from(debateTopicCommentsTable)).map((r) => [r.id, r.key]),
    );
    expect(debateKeys["dc_live"]).toBe("comment-images/d-live.jpg");
    expect(debateKeys["dc_retracted"]).toBeNull();
  });

  it("uses the created_at indexes it relies on", async () => {
    const { rows } = await pool.query(
      "select indexname from pg_indexes where indexname in ('tracking_events_created_at_idx','delivery_attempts_created_at_idx','notifications_created_at_idx','feature_events_created_at_idx','visitor_sessions_last_ping_at_idx')",
    );
    expect(rows).toHaveLength(5);
  });
});
