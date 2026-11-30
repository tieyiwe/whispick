import { useState } from "react";
import { Link } from "wouter";
import { useTranslation } from "react-i18next";
import {
  useGetFollowStats,
  useGetMyDebateTopicStats,
  useListFollowingDebateTopics,
  useGetFollowedOnlineStatus,
  getGetFollowedOnlineStatusQueryKey,
} from "@workspace/api-client-react";
import { AppLayout } from "@/components/layout/AppLayout";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { DebateTopicCard } from "@/components/shared/DebateTopicCard";
import {
  ArrowLeft,
  Loader2,
  Swords,
  Users,
  UserPlus,
  MessageCircle,
  MessageSquare,
  Repeat2,
  ThumbsUp,
} from "lucide-react";

export function DebateFollowing() {
  const { t } = useTranslation("debateTopics");
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors[cursors.length - 1];

  const { data: followStats, isLoading: followStatsLoading } = useGetFollowStats();
  const { data: engagementStats, isLoading: engagementStatsLoading } = useGetMyDebateTopicStats();
  const { data, isLoading: feedLoading, isFetching } = useListFollowingDebateTopics(cursor ? { cursor } : undefined);
  const items = data?.items ?? [];
  const statsLoading = followStatsLoading || engagementStatsLoading;

  // Every author on this feed is, by definition, someone the viewer follows
  // — exactly the relationship GET /follows/online-status is scoped to (see
  // docs/security-auth.md's "Online presence" section). Polled like
  // the nav badges' own freshness checks rather than pushed — every 2
  // minutes, visible tab only. Presence is itself a 5-minute window
  // server-side (lib/presence.ts's ONLINE_WINDOW_MS), so a faster poll (it
  // was 60s) couldn't make a dot meaningfully fresher, only cost requests.
  const { data: onlineStatus } = useGetFollowedOnlineStatus({
    query: {
      queryKey: getGetFollowedOnlineStatusQueryKey(),
      refetchInterval: 120_000,
      refetchIntervalInBackground: false,
    },
  });
  const onlineMap = onlineStatus?.online ?? {};

  // `key` is a stable, language-independent id used only for the
  // data-testid below — `title` is the translated display text, so the
  // testid stays the same across locales instead of shifting with it.
  const statCards = [
    { key: "followers", title: t("debateFollowing.stats.followers"), value: followStats?.followerCount ?? 0, icon: Users, color: "text-primary", bg: "bg-primary/10" },
    { key: "following", title: t("debateFollowing.stats.following"), value: followStats?.followingCount ?? 0, icon: UserPlus, color: "text-secondary", bg: "bg-secondary/10" },
    { key: "topics-posted", title: t("debateFollowing.stats.topicsPosted"), value: engagementStats?.topicsPosted ?? 0, icon: Swords, color: "text-blue-400", bg: "bg-blue-500/10" },
    { key: "comments-received", title: t("debateFollowing.stats.commentsReceived"), value: engagementStats?.commentsReceived ?? 0, icon: MessageCircle, color: "text-amber-400", bg: "bg-amber-500/10" },
    { key: "rewhisps-received", title: t("debateFollowing.stats.rewhispsReceived"), value: engagementStats?.rewhispsReceived ?? 0, icon: Repeat2, color: "text-emerald-400", bg: "bg-emerald-500/10" },
    { key: "comments-posted", title: t("debateFollowing.stats.commentsPosted"), value: engagementStats?.commentsPosted ?? 0, icon: MessageSquare, color: "text-[#EC4899]", bg: "bg-[#EC4899]/10" },
    {
      key: "comment-likes-received",
      title: t("debateFollowing.stats.commentLikesReceived"),
      value: engagementStats?.commentLikesReceived ?? 0,
      icon: ThumbsUp,
      color: "text-gilded",
      bg: "bg-gilded/10",
      highlight: true,
    },
  ];

  return (
    <AppLayout>
      <div className="space-y-8">
        <div>
          <Link href="/debate-topics">
            <Button variant="ghost" size="sm" className="-ml-2 text-muted-foreground hover:text-foreground" data-testid="button-back-debate-topics">
              <ArrowLeft className="w-4 h-4 mr-1.5 rtl:-scale-x-100" /> {t("debateFollowing.backButton")}
            </Button>
          </Link>
          <h1 className="text-3xl font-serif font-bold text-foreground mt-2">{t("debateFollowing.title")}</h1>
          <p className="text-muted-foreground mt-1">{t("debateFollowing.description")}</p>
        </div>

        {statsLoading ? (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {[1, 2, 3, 4, 5, 6, 7].map((i) => (
              <Skeleton key={i} className="h-28 rounded-2xl" />
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {statCards.map((stat, i) => (
              <Card
                key={i}
                className={`bg-card shadow-sm overflow-hidden relative ${
                  stat.highlight ? "border-gilded/25 shadow-[0_0_20px_rgba(232,200,110,0.08)]" : "border-border/50"
                }`}
                data-testid={`card-stat-${stat.key}`}
              >
                <div className={`absolute top-0 right-0 w-20 h-20 rounded-full ${stat.bg} blur-2xl -mr-8 -mt-8 pointer-events-none`} />
                <CardContent className="p-5">
                  <div className="flex justify-between items-start gap-2">
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-muted-foreground leading-tight">{stat.title}</p>
                      <h3 className={`text-2xl font-bold mt-1.5 ${stat.highlight ? "text-gilded" : "text-foreground"}`}>
                        {stat.value}
                      </h3>
                    </div>
                    <div className={`p-2.5 rounded-xl shrink-0 ${stat.bg}`}>
                      <stat.icon className={`w-4 h-4 ${stat.color}`} />
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}

        <div className="space-y-4">
          <h2 className="text-xl font-serif font-bold text-foreground">{t("debateFollowing.feedTitle")}</h2>

          {feedLoading ? (
            <div className="space-y-4">
              {[1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-28 rounded-2xl" />
              ))}
            </div>
          ) : items.length ? (
            <div className="space-y-4">
              {items.map((topic) => (
                <DebateTopicCard key={topic.id} topic={topic} authorOnline={!!onlineMap[topic.authorHandle]} />
              ))}
            </div>
          ) : (
            <div className="rounded-2xl border border-dashed border-border py-16 text-center bg-card/50">
              <Users className="w-8 h-8 text-muted-foreground mx-auto mb-3" />
              <h3 className="text-xl font-medium text-foreground mb-2">{t("debateFollowing.emptyTitle")}</h3>
              <p className="text-muted-foreground max-w-md mx-auto">{t("debateFollowing.emptyDescription")}</p>
              <Link href="/debate-topics">
                <Button variant="outline" size="sm" className="rounded-full mt-4">
                  {t("debateFollowing.browseButton")}
                </Button>
              </Link>
            </div>
          )}

          {items.length > 0 && (
            <div className="flex items-center justify-center gap-3 pt-2">
              {cursors.length > 0 && (
                <Button variant="outline" size="sm" className="rounded-full" onClick={() => setCursors((c) => c.slice(0, -1))}>
                  {t("debateFollowing.newerButton")}
                </Button>
              )}
              {data?.nextCursor && (
                <Button
                  variant="outline"
                  size="sm"
                  className="rounded-full"
                  disabled={isFetching}
                  onClick={() => setCursors((c) => [...c, data.nextCursor!])}
                >
                  {isFetching ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : null}
                  {t("debateFollowing.moreButton")}
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    </AppLayout>
  );
}
