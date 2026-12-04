import { getAuthToken } from "@workspace/api-client-react";

// Internal product analytics, capture side: which buttons/features actually
// get used. Zero-instrumentation by design — every interactive element in
// this app already carries a data-testid, so a single capture-phase click
// listener turns those ids into feature keys. Volatile id segments (uuids,
// long digit runs) are normalized to "*" so `button-like-<uuid>` counts as
// one feature, not thousands. Counts aggregate locally and flush in small
// batches — one request per window, never one per click, and never
// blocking anything user-facing.
//
// No content, no URLs, no coordinates — feature key counts only.
//
// Timer lifecycle: there is NO standing interval. The first click recorded
// into an empty batch arms a single one-shot flush FLUSH_DELAY_MS later, so
// a tab nobody is clicking in does no timer work and sends nothing — it
// used to tick every 20s for the life of every open tab regardless. The
// delay is a minute (was 20s) because a batch is a billed request that also
// wakes the metered database, and these counts are only ever read in
// aggregate; whatever is still queued when the tab is hidden or closed
// leaves immediately via the keepalive flush below, so the longer window
// doesn't lose anything in the normal case.

const FLUSH_DELAY_MS = 60_000;
const MAX_BATCH = 50;

const pending = new Map<string, number>();
let started = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleFlush(): void {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flush();
  }, FLUSH_DELAY_MS);
}

function cancelScheduledFlush(): void {
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = null;
}

function normalizeFeatureKey(testid: string): string | null {
  const key = testid
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "*")
    .replace(/[0-9a-f]{16,}/g, "*")
    .replace(/\d{4,}/g, "*")
    .replace(/\*(-\*)+/g, "*");
  if (!/^[a-z0-9*][a-z0-9*_.:-]{0,99}$/.test(key)) return null;
  return key;
}

function record(event: Event): void {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const el = target.closest("[data-testid]");
  if (!el) return;
  const key = normalizeFeatureKey(el.getAttribute("data-testid") ?? "");
  if (!key) return;
  pending.set(key, (pending.get(key) ?? 0) + 1);
  scheduleFlush();
}

async function flush(useKeepalive = false): Promise<void> {
  // Whatever triggered this flush (the one-shot timer or the tab hiding),
  // the batch it sends is the whole queue, so a still-pending timer would
  // only fire on an empty map — drop it; the next click re-arms one.
  cancelScheduledFlush();
  if (pending.size === 0) return;
  const events = [...pending.entries()].slice(0, MAX_BATCH).map(([feature, count]) => ({ feature, count: Math.min(count, 500) }));
  pending.clear();

  try {
    const token = await getAuthToken();
    await fetch("/api/public/usage-events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ events }),
      // keepalive lets the tab-close flush actually leave the browser.
      keepalive: useKeepalive,
    });
  } catch {
    // Analytics must never surface an error to the user — dropped events
    // are an acceptable cost.
  }
}

// Idempotent — App.tsx calls this once on mount.
export function initFeatureUsage(): void {
  if (started || typeof document === "undefined") return;
  started = true;
  document.addEventListener("click", record, { capture: true, passive: true });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flush(true);
  });
}

export function stopFeatureUsage(): void {
  if (!started) return;
  started = false;
  document.removeEventListener("click", record, { capture: true } as any);
  cancelScheduledFlush();
}
