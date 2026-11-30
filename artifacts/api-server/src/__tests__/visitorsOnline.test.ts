import { describe, it, expect, afterEach, beforeEach } from "vitest";
import request from "supertest";
import app from "../app";
import { db, visitorSessionsTable } from "@workspace/db";
import { adminHeaders } from "./adminTestUtils";
import { VISITOR_ONLINE_WINDOW_MS } from "../lib/visitorTracking";

const ADMIN_CLERK_ID = "clerk_admin_visitors_online";
const ADMIN_EMAIL = `${ADMIN_CLERK_ID}@blindwhisper.com`;

// visitor_sessions isn't in setup.ts's per-test TRUNCATE, and other files
// (publicRateLimit.test.ts) ping into it with fresh timestamps — so this
// file owns the table for the duration of each test: emptied before (so
// counts are exact) and after (so nothing leaks into a later file).
beforeEach(async () => {
  await db.delete(visitorSessionsTable);
});

afterEach(async () => {
  delete process.env.ADMIN_EMAILS;
  await db.delete(visitorSessionsTable);
});

function minutesAgo(minutes: number) {
  return new Date(Date.now() - minutes * 60_000);
}

// The frontend heartbeat (components/shared/VisitorPing.tsx) pings every 2
// minutes while a tab is visible, so the live-visitor window has to cover a
// full interval plus margin — otherwise a visitor who's genuinely still
// there drops out of the count between two pings. These pin the 3-minute
// window against both admin read endpoints.
describe("live visitors online window", () => {
  it("is 3 minutes — longer than one 2-minute heartbeat interval", () => {
    expect(VISITOR_ONLINE_WINDOW_MS).toBe(3 * 60_000);
    expect(VISITOR_ONLINE_WINDOW_MS).toBeGreaterThan(2 * 60_000);
  });

  it("counts a visitor whose last ping was 2.5 minutes ago, not one at 3.5 minutes", async () => {
    await db.insert(visitorSessionsTable).values([
      { id: "v:fresh", visitorId: "fresh", deviceType: "desktop", lastPingAt: minutesAgo(0.1) },
      { id: "v:between-pings", visitorId: "between-pings", deviceType: "mobile", lastPingAt: minutesAgo(2.5) },
      { id: "v:gone", visitorId: "gone", deviceType: "mobile", lastPingAt: minutesAgo(3.5) },
    ]);
    const headers = await adminHeaders(ADMIN_CLERK_ID, ADMIN_EMAIL);

    const online = await request(app).get("/api/admin/visitors/online").set(headers);
    expect(online.status).toBe(200);
    // The admin's own requests don't ping (only POST /public/visitor-ping
    // writes this table), so exactly the two seeded fresh rows count.
    expect(online.body).toEqual({ onlineCount: 2, windowSeconds: 180 });

    const roster = await request(app).get("/api/admin/visitors").set(headers);
    expect(roster.status).toBe(200);
    expect(roster.body.windowSeconds).toBe(180);
    expect(roster.body.recent).toHaveLength(2);
    expect(roster.body.byDevice).toEqual(
      expect.arrayContaining([
        { deviceType: "desktop", count: 1 },
        { deviceType: "mobile", count: 1 },
      ]),
    );
  });
});
