import { useEffect } from "react";
import { useSendVisitorPing } from "@workspace/api-client-react";
import { getVisitorId } from "@/lib/anonymousVisitor";

// How often each open tab pings while it stays visible. Deliberately slow:
// every ping is a billed API request that also wakes the production
// database (which bills for every hour it's awake), and this runs in every
// open tab including anonymous visitors — at the old 20s cadence a single
// idle tab kept both awake around the clock. 2 minutes is paired with
// VISITOR_ONLINE_WINDOW_MS (3 min) server-side in lib/visitorTracking.ts,
// which covers one full interval plus margin so a visible tab never
// flickers out of the live count between pings. Keep the two in step. Not
// the same knob as how fast the admin dashboard itself refreshes (that's
// its own polling on the read side) — this is purely how fresh each
// visitor's own row stays.
const PING_INTERVAL_MS = 2 * 60_000;

// Mounted once, unconditionally, at the app's top level (see App.tsx) — not
// gated by sign-in, since the whole point is a live count that includes
// anonymous visitors too (see routes/visitorPing.ts). Renders nothing.
//
// The visitorId is always sent, even when signed in: the backend ignores it
// in that case (an authenticated ping keys on the account instead — see
// that route's own comment), so there's no need to conditionally omit it
// here.
//
// Timer lifecycle: ping once on mount (if visible), then an interval runs
// ONLY while the tab is visible. On hide the interval is cleared outright —
// not just skipped inside the callback — so a backgrounded tab does no
// timer work at all and simply ages out of the live count server-side. On
// becoming visible again we ping immediately (so a returning visitor shows
// up straight away rather than up to 2 minutes later) and restart the
// interval from that point.
export function VisitorPing() {
  const ping = useSendVisitorPing();

  useEffect(() => {
    let interval: ReturnType<typeof setInterval> | null = null;

    function sendPing() {
      // Fire-and-forget — a failed ping just means this visitor drops out
      // of the live count a little early, never worth surfacing to anyone.
      ping.mutate({ data: { visitorId: getVisitorId() } });
    }

    function stop() {
      if (interval !== null) {
        clearInterval(interval);
        interval = null;
      }
    }

    function start() {
      stop();
      sendPing();
      interval = setInterval(sendPing, PING_INTERVAL_MS);
    }

    function onVisibilityChange() {
      if (document.visibilityState === "visible") start();
      else stop();
    }

    if (document.visibilityState === "visible") start();
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return null;
}
