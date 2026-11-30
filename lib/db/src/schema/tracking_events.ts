import { pgTable, text, timestamp, index } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const trackingEventsTable = pgTable("tracking_events", {
  id: text("id").primaryKey(),
  whispId: text("whisp_id").notNull(),
  eventType: text("event_type").notNull(), // 'opened' | 'clicked' | 'watched_10s' | 'watched_50pct' | 'watched_complete'
  userAgent: text("user_agent"),
  ipHash: text("ip_hash"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("tracking_events_whisp_id_idx").on(table.whispId),
  // lib/dataPrune.ts's retention window scan (created_at < cutoff).
  index("tracking_events_created_at_idx").on(table.createdAt),
]);

export const insertTrackingEventSchema = createInsertSchema(trackingEventsTable).omit({ createdAt: true });
export type InsertTrackingEvent = z.infer<typeof insertTrackingEventSchema>;
export type TrackingEvent = typeof trackingEventsTable.$inferSelect;
