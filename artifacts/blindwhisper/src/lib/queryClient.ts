import { QueryCache, MutationCache, QueryClient } from "@tanstack/react-query";
import { adminMfaStateFromError, markAdminMfaState } from "./adminMfaGate";

function handlePossibleAdminMfaError(error: unknown): void {
  const state = adminMfaStateFromError(error);
  if (state) markAdminMfaState(state);
}

export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: handlePossibleAdminMfaError }),
  mutationCache: new MutationCache({ onError: handlePossibleAdminMfaError }),
  defaultOptions: {
    queries: {
      // 2 minutes (was 1). refetchOnWindowFocus stays at React Query's
      // default (true), and it refetches every ACTIVE query that's stale
      // the moment the tab regains focus — on a phone that's every single
      // app switch back, a burst of billed requests each time (and each
      // one wakes the metered database). A longer staleTime keeps that
      // "fresh data when you come back" behaviour for anyone who was away
      // a while, without re-fetching the whole page for a 30-second
      // detour. Doesn't weaken writes: mutations call invalidateQueries,
      // which refetches regardless of staleTime. Queries that need to be
      // fresher set their own staleTime (e.g. lib/badges.ts, the admin
      // live tiles) or poll.
      staleTime: 2 * 60_000,
      retry: 1,
    },
  },
});
