import { lookupGeoIp } from "./geoip";

// A ping older than this no longer counts as "currently on the platform".
// The frontend (components/shared/VisitorPing.tsx) pings on mount, whenever
// the tab becomes visible again, and every 2 minutes while it stays visible
// — a deliberately slow heartbeat, because every ping is a billed request
// that also wakes the production database, and a 20s heartbeat from every
// open tab kept both awake around the clock. So this window has to cover
// one full PING_INTERVAL_MS plus margin for a slow request / timer drift:
// 3 minutes means a visible tab never flickers out of the count between two
// pings, while a tab that was closed or backgrounded drops out within ~3
// minutes of its last ping (backgrounded tabs stop pinging entirely). Keep
// the two in step — if PING_INTERVAL_MS goes up, this must go up with it.
export const VISITOR_ONLINE_WINDOW_MS = 3 * 60 * 1000;

// A stable key a ping upserts onto, so one visitor's row updates in place
// instead of the table growing one row per ping forever (see
// visitor_sessions.ts's own comment). Exactly one of userId/visitorId is
// ever passed — the caller (routes/visitorPing.ts) already enforces that.
export function sessionKeyFor(userId: string | null, visitorId: string | null): string {
  return userId ? `u:${userId}` : `v:${visitorId}`;
}

// ip-api.com's free tier (lib/geoip.ts) has no API key and is rate-limited
// — fine for a lookup once per signup, not for a lookup on every heartbeat
// ping from a live-visitor roster. This cache is what makes the two
// compatible: a repeat ping from the same IP within TTL never leaves the
// process. In-memory and per-instance is an accepted tradeoff (same as
// every other "best effort, never blocks anything" geo lookup in this
// codebase) — a cache miss after a restart or on another instance just
// costs one more real lookup, not a correctness problem.
const GEO_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
// Bounded: this is fed by an unauthenticated ping, so without a cap anyone
// rotating source addresses (trivial over IPv6) could grow it until the
// process runs out of memory. A Map iterates in insertion order and a hit is
// re-inserted below, so evicting from the front drops the least recently
// used entry.
export const GEO_CACHE_MAX_ENTRIES = 10_000;
const geoCache = new Map<string, { country: string | null; expiresAt: number }>();

export async function cachedCountryForIp(ip: string | undefined): Promise<string | null> {
  if (!ip) return null;

  const cached = geoCache.get(ip);
  if (cached && cached.expiresAt > Date.now()) {
    geoCache.delete(ip);
    geoCache.set(ip, cached);
    return cached.country;
  }

  const location = await lookupGeoIp(ip);
  const country = location?.country ?? null;
  geoCache.delete(ip);
  geoCache.set(ip, { country, expiresAt: Date.now() + GEO_CACHE_TTL_MS });
  while (geoCache.size > GEO_CACHE_MAX_ENTRIES) {
    const oldest = geoCache.keys().next().value;
    if (oldest === undefined) break;
    geoCache.delete(oldest);
  }
  return country;
}

export function geoCacheSizeForTests(): number {
  return geoCache.size;
}
