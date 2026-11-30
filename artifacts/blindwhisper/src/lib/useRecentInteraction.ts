import { useCallback, useEffect, useRef, useState } from "react";

// "Has the viewer done anything on this page in the last `idleAfterMs`?" —
// the signal pages use to back their polling off when nobody's actually
// there. Every poll is a billed API request that also wakes the metered
// production database, so a chat or reply page left open on a desk (or a
// phone face-down with the screen on) shouldn't keep polling at the
// "someone is actively chatting" rate forever.
//
// Interaction = pointer/touch, key, scroll or wheel anywhere in the
// document, plus the tab becoming visible again (coming back to the tab is
// the clearest "I'm here" there is). Pages can also call markActive()
// themselves, e.g. when new content arrives in a live thread — the other
// party replying means the conversation is live even if this viewer hasn't
// touched anything yet.
//
// Cheap by construction: listeners are passive and only write a ref; the
// component re-renders only when the active/idle state actually flips, and
// the one pending timer exists only while active (a pure UI timer — it
// never makes a request itself).
export function useRecentInteraction(idleAfterMs: number): { isActive: boolean; markActive: () => void } {
  const [isActive, setIsActive] = useState(true);
  const lastInteractionAtRef = useRef(Date.now());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleIdleCheck = useCallback(
    (delay: number) => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        const idleFor = Date.now() - lastInteractionAtRef.current;
        if (idleFor >= idleAfterMs) setIsActive(false);
        else scheduleIdleCheck(idleAfterMs - idleFor);
      }, delay);
    },
    [idleAfterMs],
  );

  const markActive = useCallback(() => {
    lastInteractionAtRef.current = Date.now();
    // While active the pending check just re-arms itself from the updated
    // ref when it fires, so there's no need to reset the timer on every
    // single scroll/key event — only on the idle → active transition.
    if (timerRef.current === null) {
      setIsActive(true);
      scheduleIdleCheck(idleAfterMs);
    }
  }, [idleAfterMs, scheduleIdleCheck]);

  useEffect(() => {
    scheduleIdleCheck(idleAfterMs);
    const events = ["pointerdown", "keydown", "scroll", "wheel", "touchstart"] as const;
    const onVisibility = () => {
      if (document.visibilityState === "visible") markActive();
    };
    events.forEach((e) => window.addEventListener(e, markActive, { passive: true, capture: true }));
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = null;
      events.forEach((e) => window.removeEventListener(e, markActive, { capture: true }));
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [idleAfterMs, markActive, scheduleIdleCheck]);

  return { isActive, markActive };
}
