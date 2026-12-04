import { db } from "@workspace/db";
import { whispsTable, textWhispsTable, whispRepliesTable, notificationsTable } from "@workspace/db";
import { sql } from "drizzle-orm";
import { dispatchScheduledWhisps } from "./scheduler";
import { dispatchScheduledTextWhisps } from "./textWhispScheduler";
import { dispatchDueReminders } from "./reminderScheduler";
import { dispatchDueReplyNotifications, dispatchDueVideoReplyRequests, dispatchDueDeferredNotifications } from "./replyNotificationScheduler";
import { runMediaRetentionSweep } from "./mediaRetentionScheduler";
import { pruneOldData } from "./dataPrune";
import { logger } from "./logger";
import { reportSystemError } from "./bugRabbit";

// The single 60-second heartbeat that replaced four independent 60s
// setInterval loops (scheduled whisps, scheduled Text Whisps, reminders,
// deferred reply/notification release). Each of those used to run its own
// "what's due?" SELECT every minute on every Autoscale instance — 5-6
// queries a minute, per instance, almost always returning nothing. Now one
// tick asks a single question first (dueWork below: one round trip of
// indexed EXISTS probes) and only runs the sweeps that actually have
// something due, sequentially. Timing accuracy is unchanged: a due row is
// still picked up within ~one minute, which is all the deferred-notification
// 3/5/9-minute anti-correlation delay or a scheduled send ever needed.
//
// The hourly media-retention sweep and the daily data prune ride the same
// tick (gated below) instead of their own long timers. On Autoscale an
// instance idles out 15 minutes after its last request, so a 1-hour (let
// alone 24-hour) setInterval almost never got to fire at all — expired
// uploads were sitting in App Storage, billed, well past their retention.
export const TICK_INTERVAL_MS = 60_000;
export const MEDIA_RETENTION_INTERVAL_MS = 60 * 60 * 1000;
export const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
// The first prune on a fresh instance waits this long, so a burst of cold
// starts doesn't all prune in their first minute; after that, once a day.
const PRUNE_FIRST_DELAY_MS = 10 * 60 * 1000;

type DueWork = {
  scheduledWhisps: boolean;
  scheduledTextWhisps: boolean;
  reminders: boolean;
  replyNotifications: boolean;
  videoReplyRequests: boolean;
  deferredNotifications: boolean;
};

// Each probe mirrors its sweep's own due-row predicate (kept in that
// sweep's module) closely enough to never say "nothing due" when the sweep
// would find something — it may say "due" for a row the sweep then skips
// (e.g. a soft-deleted scheduled whisp), which costs one extra query, never
// a missed send. Every probe is served by an index (see the schema files:
// whisps_scheduled_due_idx, text_whisps_status_scheduled_at_idx,
// whisps_next_reminder_at_idx, whisp_replies_notify_sender_at_idx,
// whisps_video_reply_request_notify_at_idx, notifications_deliver_after_idx).
export async function dueWork(now: Date = new Date()): Promise<DueWork> {
  const result = await db.execute<{ [K in keyof DueWork]: boolean }>(sql`
    SELECT
      EXISTS (SELECT 1 FROM ${whispsTable} WHERE status = 'scheduled' AND scheduled_at <= ${now}) AS "scheduledWhisps",
      EXISTS (SELECT 1 FROM ${textWhispsTable} WHERE status = 'scheduled' AND scheduled_at <= ${now}) AS "scheduledTextWhisps",
      EXISTS (SELECT 1 FROM ${whispsTable} WHERE next_reminder_at <= ${now}) AS "reminders",
      EXISTS (SELECT 1 FROM ${whispRepliesTable} WHERE notify_sender_at <= ${now} AND sender_notified_at IS NULL) AS "replyNotifications",
      EXISTS (SELECT 1 FROM ${whispsTable} WHERE video_reply_request_notify_at <= ${now} AND video_reply_request_notified_at IS NULL) AS "videoReplyRequests",
      EXISTS (SELECT 1 FROM ${notificationsTable} WHERE deliver_after <= ${now}) AS "deferredNotifications"
  `);
  const row = result.rows[0]!;
  return {
    scheduledWhisps: !!row.scheduledWhisps,
    scheduledTextWhisps: !!row.scheduledTextWhisps,
    reminders: !!row.reminders,
    replyNotifications: !!row.replyNotifications,
    videoReplyRequests: !!row.videoReplyRequests,
    deferredNotifications: !!row.deferredNotifications,
  };
}

// Each sweep keeps its own try/catch + BugRabbit context (the same keys the
// separate loops used to report under), so one failing never stops the
// others — same isolation the old per-loop try blocks gave.
async function runIsolated(context: string, label: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    logger.error({ err }, `${label} failed`);
    reportSystemError(err, context);
  }
}

const startedAt = Date.now();
let lastRetentionAt = 0;
let lastPruneAt = startedAt - PRUNE_INTERVAL_MS + PRUNE_FIRST_DELAY_MS;
let running = false;

export function resetPeriodicTickForTests(): void {
  lastRetentionAt = 0;
  lastPruneAt = Date.now() - PRUNE_INTERVAL_MS + PRUNE_FIRST_DELAY_MS;
  running = false;
}

/** One tick. Exported so tests can drive it without a real timer. */
export async function runPeriodicTick(now: Date = new Date()): Promise<void> {
  // A tick that outruns the interval (a backlog of real Twilio/Resend sends)
  // must not overlap the next one. Every sweep's claim-first update already
  // makes overlap safe; this just stops it from piling up work.
  if (running) return;
  running = true;
  try {
    let due: DueWork | null = null;
    try {
      due = await dueWork(now);
    } catch (err) {
      logger.error({ err }, "Periodic due-work probe failed");
      reportSystemError(err, "scheduler:periodicTick");
    }

    if (due?.scheduledWhisps) await runIsolated("scheduler:whispDispatcher", "Scheduled whisp dispatch", dispatchScheduledWhisps);
    if (due?.scheduledTextWhisps) await runIsolated("scheduler:textWhispScheduler", "Scheduled Text Whisp dispatch", dispatchScheduledTextWhisps);
    if (due?.reminders) await runIsolated("scheduler:reminderScheduler", "Reminder dispatch", dispatchDueReminders);
    if (due?.replyNotifications) {
      await runIsolated("scheduler:replyNotificationScheduler:reply", "Deferred reply notification dispatch", dispatchDueReplyNotifications);
    }
    if (due?.videoReplyRequests) {
      await runIsolated("scheduler:replyNotificationScheduler:videoReplyRequest", "Deferred video-reply-request dispatch", dispatchDueVideoReplyRequests);
    }
    if (due?.deferredNotifications) {
      await runIsolated("scheduler:replyNotificationScheduler:deferred", "Deferred notification dispatch", async () => {
        const count = await dispatchDueDeferredNotifications();
        if (count) logger.info({ count }, "Dispatched deferred notifications");
      });
    }

    const nowMs = now.getTime();
    if (nowMs - lastRetentionAt >= MEDIA_RETENTION_INTERVAL_MS) {
      lastRetentionAt = nowMs;
      await runIsolated("scheduler:mediaRetentionScheduler", "Media retention sweep", runMediaRetentionSweep);
    }
    if (nowMs - lastPruneAt >= PRUNE_INTERVAL_MS) {
      lastPruneAt = nowMs;
      await runIsolated("scheduler:dataPrune", "Data prune", () => pruneOldData(now));
    }
  } finally {
    running = false;
  }
}

export function startPeriodicTick(): void {
  // unref: a background timer must never be what keeps the process alive.
  setInterval(() => void runPeriodicTick(), TICK_INTERVAL_MS).unref();
}
