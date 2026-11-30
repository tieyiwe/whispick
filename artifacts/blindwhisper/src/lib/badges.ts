import type { QueryClient } from "@tanstack/react-query";
import { useGetMyBadges, getGetMyBadgesQueryKey, type BadgeCountsResponse } from "@workspace/api-client-react";

// Every nav badge in the signed-in app (bell, Replies, Whisper Box, My
// Whisps, the OS home-screen badge, the Dashboard's Whisper Box card) reads
// from this ONE query against GET /api/user/badges. It replaced three
// separate 60s polls (notifications/unread-count, whisper-box/unread-count,
// whisps/received-unread-count) — three billed requests a minute from
// every open signed-in tab, each one waking the metered production
// database, which was most of the app's idle cost.
//
// Cadence: every 2 minutes, and ONLY while the tab is visible
// (refetchIntervalInBackground: false — a hidden tab does no polling at
// all). The things that change a badge because of something the user did
// themselves (opening a whisp, reading a notification, archiving, deleting
// a Whisper Box message) don't wait for the poll: every one of those call
// sites calls invalidateBadges()/patchBadges() below, so the badge clears
// instantly. The poll only exists to surface things that arrive from
// someone else (a new reply, a new Whisper Box message), where up to 2
// minutes is fine — there's no realtime infra in this app anyway (see
// NotificationBell's note).
//
// staleTime is shorter than the global 2 minutes (lib/queryClient.ts) so
// that coming BACK to the tab (refetchOnWindowFocus) refreshes the badges
// if they're more than 30s old — returning to the app is exactly when a
// user glances at them — while rapid app-switching on a phone still
// doesn't fire a request on every single return.
export const BADGES_POLL_MS = 2 * 60_000;
const BADGES_STALE_MS = 30_000;

export function useBadges() {
  const query = useGetMyBadges({
    query: {
      queryKey: getGetMyBadgesQueryKey(),
      refetchInterval: BADGES_POLL_MS,
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: true,
      staleTime: BADGES_STALE_MS,
    },
  });
  const data = query.data;
  return {
    ...query,
    notificationUnreadCount: data?.notificationUnreadCount ?? 0,
    unreadReplyCount: data?.unreadReplyCount ?? 0,
    whisperBoxUnreadCount: data?.whisperBoxUnreadCount ?? 0,
    receivedWhispUnreadCount: data?.receivedWhispUnreadCount ?? 0,
  };
}

// Refetch the badges now — call after any server-side change that moves a
// count (mark read, archive, delete, open).
export function invalidateBadges(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: getGetMyBadgesQueryKey() });
}

// Optimistic, synchronous badge update for flows that navigate away (and so
// may unmount before a mutation's onSuccess fires) — see NotificationBell's
// markOneReadInCache and PublicWhispPage's open tracking. A no-op when the
// badges haven't been fetched yet (e.g. an anonymous visitor). Always pair
// with an invalidateBadges() once the server round trip lands, to reconcile.
export function patchBadges(
  queryClient: QueryClient,
  update: (old: BadgeCountsResponse) => BadgeCountsResponse,
): void {
  queryClient.setQueryData<BadgeCountsResponse>(getGetMyBadgesQueryKey(), (old) => (old ? update(old) : old));
}
