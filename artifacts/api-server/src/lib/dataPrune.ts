import { db } from "@workspace/db";
import {
  trackingEventsTable,
  whispsTable,
  visitorSessionsTable,
  deliveryAttemptsTable,
  featureEventsTable,
  notificationsTable,
  notificationReadsTable,
  bugOccurrencesTable,
  bugIssuesTable,
  circleCommentsTable,
  debateTopicCommentsTable,
  debateTopicsTable,
} from "@workspace/db";
import { sql, type SQL } from "drizzle-orm";
import { deleteObject } from "./objectStorage";
import { forgetCachedObject } from "./mediaServe";
import { logger } from "./logger";

const DAY_MS = 24 * 60 * 60 * 1000;

// How long each append-only table keeps its rows. Production Postgres is
// billed per GiB stored, and every one of these tables otherwise grows
// forever. Each window is chosen against what actually READS the table, so
// nothing a person can see today changes:
//
// - tracking_events back a sender's per-whisp delivery timeline
//   (routes/whisps.ts) and the admin whisp detail. Only rows whose whisp no
//   longer exists (nothing can ever show them) or that are over a year old
//   (long past the 48h link window and any reminder) go.
// - delivery_attempts back the admin whisp detail ("did it go out?") and
//   the admin funnel's per-channel success / in-app-vs-Twilio tiles, which
//   are computed over the WHOLE table. A year keeps "did it go out" answerable
//   for any whisp anyone still asks about; those funnel tiles become
//   trailing-12-month figures rather than all-time. They also hold the
//   recipient's raw email/phone (toAddress), so a bounded window is a
//   privacy win on top of the storage one.
// - feature_events back admin usage-stats/usage-insights, whose ?days= is
//   capped at 365 (routes/admin.ts) — 400 days keeps the widest window the
//   admin UI can ask for fully intact.
// - visitor_sessions is a "who's here right now" roster (a few minutes'
//   window — routes/adminVisitors.ts); a row unpinged for 90 days is dead.
// - notifications: only rows that are both old AND finished with — read by
//   their single target, or a broadcast (shared, per-user read state, and
//   nobody is still waiting on a 90-day-old announcement). Unread targeted
//   rows are kept however old, and a still-deferred row (deliverAfter set)
//   is never touched — lib/replyNotificationScheduler.ts owns those. The
//   reply-email throttle (lib/replyEmail.ts) only looks back minutes.
// - bug_occurrences of a RESOLVED issue older than 90 days. The issue row
//   itself (occurrenceCount, first/last seen) is kept, so a regression still
//   groups onto its history.
export const TRACKING_EVENT_RETENTION_DAYS = 365;
export const DELIVERY_ATTEMPT_RETENTION_DAYS = 365;
export const FEATURE_EVENT_RETENTION_DAYS = 400;
export const VISITOR_SESSION_RETENTION_DAYS = 90;
export const NOTIFICATION_RETENTION_DAYS = 90;
export const BUG_OCCURRENCE_RETENTION_DAYS = 90;
// Comment images that can never be served again (see pruneCommentImages)
// are kept this long first — a grace window for moderation review and for
// any report/escalation about the content to still have the evidence.
export const DEAD_COMMENT_IMAGE_GRACE_DAYS = 30;

// Bounded work per run: each statement deletes at most BATCH_SIZE rows and
// a table gets at most MAX_BATCHES_PER_TABLE statements per run. A backlog
// bigger than that (the very first run on a long-lived database) just
// drains over the following days instead of one giant delete holding locks.
const BATCH_SIZE = 2000;
const MAX_BATCHES_PER_TABLE = 10;
const COMMENT_IMAGE_BATCH = 100;

async function deleteInBatches(statement: () => SQL): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_BATCHES_PER_TABLE; i++) {
    const result = await db.execute(statement());
    const deleted = result.rowCount ?? 0;
    total += deleted;
    if (deleted < BATCH_SIZE) break;
  }
  return total;
}

function cutoff(days: number, now: Date): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

export type PruneResult = {
  trackingEvents: number;
  deliveryAttempts: number;
  featureEvents: number;
  visitorSessions: number;
  notifications: number;
  bugOccurrences: number;
  commentImages: number;
};

/**
 * Comment images (Circle + Debate) were never deleted from App Storage, even
 * once nothing could ever serve them again. Deliberately NOT done inline on
 * takedown: a removal is exactly when a moderator or a report escalation may
 * still need the evidence, so this only clears images that have been
 * unservable for DEAD_COMMENT_IMAGE_GRACE_DAYS — the comment was removed by
 * an admin, its image was flagged by moderation (never shown again; nothing
 * flips it back), its Circle post was hard-deleted or taken down / deleted
 * by its sender, or its debate topic was retracted or taken down. The
 * comment row itself stays; only the object and its key go.
 */
async function pruneCommentImages(now: Date): Promise<number> {
  const graceCutoff = cutoff(DEAD_COMMENT_IMAGE_GRACE_DAYS, now);
  let deleted = 0;

  const circle = await db.execute<{ id: string; key: string }>(sql`
    SELECT c.id AS id, c.image_object_key AS key
    FROM ${circleCommentsTable} c
    LEFT JOIN ${whispsTable} w ON w.id = c.whisp_id
    WHERE c.image_object_key IS NOT NULL
      AND c.created_at < ${graceCutoff}
      AND (
        c.removed_by_admin_at < ${graceCutoff}
        OR c.image_moderation_status = 'flagged'
        OR w.id IS NULL
        OR w.removed_by_admin_at < ${graceCutoff}
        OR w.deleted_by_sender_at < ${graceCutoff}
      )
    LIMIT ${COMMENT_IMAGE_BATCH}`);
  for (const row of circle.rows) {
    await deleteObject(row.key);
    forgetCachedObject(row.key);
    await db.execute(sql`UPDATE ${circleCommentsTable} SET image_object_key = NULL WHERE id = ${row.id}`);
    deleted++;
  }

  const debate = await db.execute<{ id: string; key: string }>(sql`
    SELECT c.id AS id, c.image_object_key AS key
    FROM ${debateTopicCommentsTable} c
    LEFT JOIN ${debateTopicsTable} t ON t.id = c.topic_id
    WHERE c.image_object_key IS NOT NULL
      AND c.created_at < ${graceCutoff}
      AND (
        c.removed_by_admin_at < ${graceCutoff}
        OR c.image_moderation_status = 'flagged'
        OR t.id IS NULL
        OR t.removed_by_admin_at < ${graceCutoff}
        OR t.deleted_by_author_at < ${graceCutoff}
      )
    LIMIT ${COMMENT_IMAGE_BATCH}`);
  for (const row of debate.rows) {
    await deleteObject(row.key);
    forgetCachedObject(row.key);
    await db.execute(sql`UPDATE ${debateTopicCommentsTable} SET image_object_key = NULL WHERE id = ${row.id}`);
    deleted++;
  }

  return deleted;
}

/**
 * One bounded retention pass over every append-only table above. Run at
 * most once a day per instance from lib/periodicTick.ts. Each table is its
 * own try/catch-free step on purpose: the caller wraps the whole pass, and a
 * failure halfway just means the rest waits for tomorrow's run.
 */
export async function pruneOldData(now: Date = new Date()): Promise<PruneResult> {
  const trackingCutoff = cutoff(TRACKING_EVENT_RETENTION_DAYS, now);
  const trackingEvents = await deleteInBatches(() => sql`
    DELETE FROM ${trackingEventsTable} WHERE id IN (
      SELECT t.id FROM ${trackingEventsTable} t
      WHERE t.created_at < ${trackingCutoff}
         OR NOT EXISTS (SELECT 1 FROM ${whispsTable} w WHERE w.id = t.whisp_id)
      LIMIT ${BATCH_SIZE})`);

  const deliveryCutoff = cutoff(DELIVERY_ATTEMPT_RETENTION_DAYS, now);
  const deliveryAttempts = await deleteInBatches(() => sql`
    DELETE FROM ${deliveryAttemptsTable} WHERE id IN (
      SELECT id FROM ${deliveryAttemptsTable} WHERE created_at < ${deliveryCutoff} LIMIT ${BATCH_SIZE})`);

  const featureCutoff = cutoff(FEATURE_EVENT_RETENTION_DAYS, now);
  const featureEvents = await deleteInBatches(() => sql`
    DELETE FROM ${featureEventsTable} WHERE id IN (
      SELECT id FROM ${featureEventsTable} WHERE created_at < ${featureCutoff} LIMIT ${BATCH_SIZE})`);

  const visitorCutoff = cutoff(VISITOR_SESSION_RETENTION_DAYS, now);
  const visitorSessions = await deleteInBatches(() => sql`
    DELETE FROM ${visitorSessionsTable} WHERE id IN (
      SELECT id FROM ${visitorSessionsTable} WHERE last_ping_at < ${visitorCutoff} LIMIT ${BATCH_SIZE})`);

  // Read rows go with their notification in the same statement (a
  // data-modifying CTE), so a pruned notification never leaves orphaned
  // read markers behind.
  const notificationCutoff = cutoff(NOTIFICATION_RETENTION_DAYS, now);
  const notifications = await deleteInBatches(() => sql`
    WITH doomed AS (
      SELECT n.id FROM ${notificationsTable} n
      WHERE n.created_at < ${notificationCutoff}
        AND n.deliver_after IS NULL
        AND (
          n.target_user_id IS NULL
          OR EXISTS (
            SELECT 1 FROM ${notificationReadsTable} r
            WHERE r.notification_id = n.id AND r.user_id = n.target_user_id
          )
        )
      LIMIT ${BATCH_SIZE}
    ), reads AS (
      DELETE FROM ${notificationReadsTable} WHERE notification_id IN (SELECT id FROM doomed)
    )
    DELETE FROM ${notificationsTable} WHERE id IN (SELECT id FROM doomed)`);

  const bugCutoff = cutoff(BUG_OCCURRENCE_RETENTION_DAYS, now);
  const bugOccurrences = await deleteInBatches(() => sql`
    DELETE FROM ${bugOccurrencesTable} WHERE id IN (
      SELECT o.id FROM ${bugOccurrencesTable} o
      JOIN ${bugIssuesTable} i ON i.id = o.issue_id
      WHERE i.resolved AND o.created_at < ${bugCutoff}
      LIMIT ${BATCH_SIZE})`);

  const commentImages = await pruneCommentImages(now);

  const result = { trackingEvents, deliveryAttempts, featureEvents, visitorSessions, notifications, bugOccurrences, commentImages };
  if (Object.values(result).some((n) => n > 0)) logger.info(result, "Pruned old rows");
  return result;
}
