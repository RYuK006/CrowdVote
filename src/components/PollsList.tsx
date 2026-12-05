import React, { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  Sparkles,
  Flame,
  Search,
  RefreshCw,
  Cpu,
  Check,
  X,
} from "lucide-react";
import { Layout } from "./Layout";
import { auth } from "../firebase";
import { Poll } from "../types";
import { cn } from "../lib/utils";
import { PredictionMarketCard } from "./PredictionMarketCard";
import { GrandmasterRadar } from "./GrandmasterRadar";
import { MarketSideRail } from "./MarketSideRail";
import {
  getOrCreateSessionId,
  useImpressionTracker,
} from "../hooks/useImpressionTracker";

const CATEGORIES = [
  "All",
  "Bounties",
  "AI",
  "Startups",
  "Crypto",
  "Politics",
  "Science",
  "Sports",
];

const TOPIC_CHOICES = ["AI", "Startups", "Crypto", "Politics", "Science", "Sports"];

const ALGO_LABELS: Record<string, string> = {
  trending_baseline: "Control • Trending",
  cold_start_topic: "Treatment • Cold-Start Topics",
  affinity_hybrid: "Treatment • Affinity Hybrid",
  pgvector_hybrid: "Treatment • pgvector Cosine",
  two_tower_onnx: "Treatment • Two-Tower ONNX",
};

interface FeedMeta {
  requestId: string;
  experimentGroup: "control" | "treatment";
  sourceAlgo: string;
  latencyMs: number;
  coldStart?: boolean;
  userVoteCount?: number;
  userInterestTags?: string[];
}

export function PollsList() {
  const [polls, setPolls] = useState<Poll[]>([]);
  const [loading, setLoading] = useState(true);
  const [votes, setVotes] = useState<Record<string, any>>({});
  const [selectedCategory, setSelectedCategory] = useState<string>("All");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [page, setPage] = useState<number>(1);
  const [hasMore, setHasMore] = useState<boolean>(true);
  const [isFetchingMore, setIsFetchingMore] = useState<boolean>(false);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const [sortBy, setSortBy] = useState<"personalized" | "volume" | "newest">("personalized");
  const [feedMeta, setFeedMeta] = useState<FeedMeta | null>(null);

  // Cold-start interest onboarding state
  const [selectedInterests, setSelectedInterests] = useState<string[]>([]);
  const [savingInterests, setSavingInterests] = useState(false);
  const [dismissOnboarding, setDismissOnboarding] = useState(false);

  const { observePollElement } = useImpressionTracker();

  const fetchPolls = async (
    cat: string,
    search: string,
    sort: string,
    pageNum: number,
    replace: boolean = true
  ) => {
    if (replace) {
      setLoading(true);
    } else {
      setIsFetchingMore(true);
    }

    const params = new URLSearchParams();
    if (cat !== "All") {
      if (cat === "Bounties") {
        params.set("sponsored", "true");
      } else {
        params.set("category", cat);
      }
    }
    if (search.trim()) params.set("search", search.trim());
    params.set("sort", sort);
    params.set("page", String(pageNum));
    params.set("limit", "24");
    params.set("envelope", "true");

    try {
      const headers: Record<string, string> = {
        "X-Session-Id": getOrCreateSessionId(),
      };
      if (auth.currentUser) {
        try {
          const token = await auth.currentUser.getIdToken();
          headers["Authorization"] = `Bearer ${token}`;
        } catch {
          // continue unauthenticated
        }
      }

      const res = await fetch(`/api/polls?${params.toString()}`, { headers });
      const data = await res.json();
      const list = Array.isArray(data) ? data : Array.isArray(data?.polls) ? data.polls : [];

      if (data?.meta) {
        setFeedMeta(data.meta);
        if (
          Array.isArray(data.meta.userInterestTags) &&
          data.meta.userInterestTags.length > 0 &&
          selectedInterests.length === 0
        ) {
          setSelectedInterests(data.meta.userInterestTags);
        }
      }

      if (replace) {
        setPolls(list);
      } else {
        setPolls((prev) => [...prev, ...list]);
      }
      setHasMore(list.length === 24);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
      setIsFetchingMore(false);
    }
  };

  useEffect(() => {
    setPage(1);
    fetchPolls(selectedCategory, searchQuery, sortBy, 1, true);
  }, [selectedCategory, searchQuery, sortBy]);

  // Infinite scroll observer: automatically loads more polls when reaching bottom
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const [entry] = entries;
        if (entry.isIntersecting && hasMore && !loading && !isFetchingMore) {
          setIsFetchingMore(true);
          setPage((prevPage) => {
            const nextPage = prevPage + 1;
            fetchPolls(selectedCategory, searchQuery, sortBy, nextPage, false);
            return nextPage;
          });
        }
      },
      { root: null, rootMargin: "300px", threshold: 0.01 }
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loading, isFetchingMore, selectedCategory, searchQuery, sortBy]);

  useEffect(() => {
    if (!auth.currentUser) return;
    auth.currentUser.getIdToken().then((token) => {
      fetch("/api/user/votes", {
        headers: { Authorization: `Bearer ${token}` },
      })
        .then((res) => res.json())
        .then((data) => setVotes(data || {}))
        .catch(console.error);
    });
  }, [auth.currentUser]);

  const handleVote = async (pollId: string, optionId: any) => {
    // PredictionMarketCard already sends POST /api/vote; sync local lookup map cleanly
    setVotes((prev) => ({
      ...prev,
      [pollId]: { selectedOption: optionId, votedAt: new Date().toISOString() },
    }));
  };

  const toggleInterestTag = (tag: string) => {
    setSelectedInterests((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]
    );
  };

  const handleSaveInterests = async () => {
    if (selectedInterests.length === 0) return;
    if (!auth.currentUser) {
      // Guest convenience: focus top selected category directly
      setSelectedCategory(selectedInterests[0]);
      setDismissOnboarding(true);
      return;
    }

    setSavingInterests(true);
    try {
      const token = await auth.currentUser.getIdToken();
      await fetch("/api/user/interests", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ interestTags: selectedInterests }),
      });
      setDismissOnboarding(true);
      fetchPolls(selectedCategory, searchQuery, sortBy, 1, true);
    } catch (err) {
      console.error("Failed to save interests:", err);
    } finally {
      setSavingInterests(false);
    }
  };

  return (
    <Layout user={auth.currentUser}>
      <div className="max-w-[1400px] mx-auto px-3 sm:px-6 lg:px-8 py-5 space-y-6">
        {/* 1. Live Consensus Market Ticker with Frosted Glassmorphism */}
        <div className="w-full py-2.5 px-3 sm:px-4 rounded-2xl bg-white/75 dark:bg-[#0c1017]/75 backdrop-blur-2xl border border-emerald-500/20 dark:border-emerald-500/25 overflow-hidden flex items-center gap-3 text-xs font-mono transition-colors shadow-sm shadow-emerald-500/5">
          <div className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 font-extrabold shrink-0 tracking-wider">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shadow-[0_0_8px_rgba(52,211,153,0.9)]" />
            <span className="whitespace-nowrap text-[11px] sm:text-xs">LIVE CONSENSUS</span>
          </div>

          <div className="overflow-x-auto scrollbar-hide flex items-center gap-5 text-slate-700 dark:text-slate-300 whitespace-nowrap text-xs">
            <span className="hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors">
              Autonomous AI Parity: <strong className="text-slate-900 dark:text-white font-bold">74% Yes</strong> <span className="text-emerald-600 dark:text-emerald-400 font-bold">▲ +3.2%</span>
            </span>
            <span className="text-emerald-500/30 dark:text-emerald-500/30">•</span>
            <span className="hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors">
              Fed Terminal Rate Cuts: <strong className="text-slate-900 dark:text-white font-bold">46% ≥3 Cuts</strong> <span className="text-rose-500 dark:text-rose-400 font-semibold">▼ -1.5%</span>
            </span>
            <span className="text-emerald-500/30 dark:text-emerald-500/30">•</span>
            <span className="hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors">
              Bitcoin $150k Q4: <strong className="text-slate-900 dark:text-white font-bold">63% Yes</strong> <span className="text-emerald-600 dark:text-emerald-400 font-bold">▲ +4.8%</span>
            </span>
            <span className="text-emerald-500/30 dark:text-emerald-500/30">•</span>
            <span className="hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors">
              Kerala Assembly 2026: <strong className="text-slate-900 dark:text-white font-bold">LDF 51% | UDF 43%</strong>
            </span>
            <span className="text-emerald-500/30 dark:text-emerald-500/30">•</span>
            <span className="hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors">
              In-Vivo CRISPR Approval: <strong className="text-slate-900 dark:text-white font-bold">68% Accelerated</strong>
            </span>
          </div>
        </div>

        {/* 2. Hero & Command Bar */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 py-1 border-b border-slate-200/80 dark:border-emerald-500/15 pb-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl sm:text-2xl font-black tracking-tight text-slate-900 dark:text-white flex items-center gap-2">
                <span>Feed</span>
                <span className="text-emerald-700 dark:text-emerald-300 font-mono text-[10px] font-bold px-2.5 py-0.5 rounded-lg bg-emerald-500/15 border border-emerald-500/35 backdrop-blur-md shadow-sm">
                  ACTIVE
                </span>
              </h1>
              {feedMeta && (
                <Link
                  to="/analytics"
                  className="inline-flex items-center gap-1.5 text-[10px] sm:text-[11px] font-mono px-2.5 py-0.5 rounded-lg bg-white/70 dark:bg-[#121722]/70 border border-slate-200/80 dark:border-emerald-500/25 text-slate-600 dark:text-slate-300 hover:border-emerald-500/50 transition-colors"
                  title="Inspect live Two-Tower RecSys & A/B Telemetry"
                >
                  <Cpu className="w-3 h-3 text-emerald-500" />
                  <span>{ALGO_LABELS[feedMeta.sourceAlgo] || feedMeta.sourceAlgo}</span>
                  <span className="text-emerald-600 dark:text-emerald-400 font-bold">
                    {feedMeta.latencyMs}ms
                  </span>
                </Link>
              )}
            </div>
            <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400 mt-1 max-w-xl leading-relaxed">
              Cast calibrated signals across decentralized forecasting topics. Signal consensus shifts in real-time.
            </p>
          </div>

          {/* Quick Search with Frosted Glass */}
          <div className="relative w-full md:w-auto min-w-[260px] sm:min-w-[320px]">
            <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-emerald-500/70" />
            <input
              type="text"
              placeholder="Search markets or topics..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-10 pr-4 py-2 rounded-xl bg-white/75 dark:bg-[#0e1219]/75 backdrop-blur-xl border border-slate-200/80 dark:border-emerald-500/25 text-xs sm:text-sm text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500/25 transition-all shadow-sm"
            />
          </div>
        </div>

        {/* Cold-Start Onboarding Strip (shown when user has < 3 votes and hasn't dismissed) */}
        {feedMeta?.coldStart && !dismissOnboarding && (
          <div className="p-3.5 sm:p-4 rounded-2xl bg-emerald-500/10 dark:bg-emerald-950/25 backdrop-blur-xl border border-emerald-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-sm">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-xs font-mono font-bold text-emerald-700 dark:text-emerald-300 uppercase tracking-wider">
                <Sparkles className="w-3.5 h-3.5 text-emerald-500" />
                <span>Cold-Start Calibrator • Pick 2+ Topics</span>
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Help the Two-Tower neural ranker initialize your taste vector before your first 3 votes.
              </p>
              <div className="flex flex-wrap gap-1.5 pt-1">
                {TOPIC_CHOICES.map((topic) => {
                  const picked = selectedInterests.includes(topic);
                  return (
                    <button
                      key={topic}
                      type="button"
                      onClick={() => toggleInterestTag(topic)}
                      className={cn(
                        "px-2.5 py-1 rounded-lg text-xs font-mono font-semibold border transition-all flex items-center gap-1",
                        picked
                          ? "bg-emerald-500 text-slate-950 border-emerald-400 shadow-sm"
                          : "bg-white/70 dark:bg-[#0e1219]/70 text-slate-700 dark:text-slate-300 border-slate-200/80 dark:border-emerald-500/20 hover:border-emerald-500/50"
                      )}
                    >
                      {picked && <Check className="w-3 h-3" />}
                      {topic}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
              <button
                type="button"
                disabled={selectedInterests.length === 0 || savingInterests}
                onClick={handleSaveInterests}
                className="px-3.5 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 text-slate-950 font-bold text-xs shadow-sm transition-all"
              >
                {savingInterests ? "Tuning..." : "Tune My Feed"}
              </button>
              <button
                type="button"
                onClick={() => setDismissOnboarding(true)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white transition-colors"
                title="Dismiss"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        {/* 3. Grandmaster Forecasting Radar Strip */}
        <GrandmasterRadar />

        {/* 4. Category Filter Deck & View Controls */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 py-1">
          {/* Category Pills with Frosted Glass & Emerald Luminous Focus */}
          <div className="flex items-center gap-2 overflow-x-auto pb-1 sm:pb-0 scrollbar-hide">
            {CATEGORIES.map((cat) => {
              const isActive = selectedCategory === cat;
              const isSponsored = cat === "Bounties";
              return (
                <button
                  key={cat}
                  onClick={() => setSelectedCategory(cat)}
                  className={cn(
                    "px-3 sm:px-3.5 py-1.5 rounded-xl text-xs sm:text-sm font-semibold whitespace-nowrap transition-all flex items-center gap-1.5 backdrop-blur-md",
                    isActive
                      ? isSponsored
                        ? "bg-amber-500 text-black shadow-md shadow-amber-500/25 font-bold border border-amber-400"
                        : "bg-emerald-500 text-slate-950 shadow-md shadow-emerald-500/25 font-bold border border-emerald-400"
                      : isSponsored
                      ? "bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/30 hover:bg-amber-500/20"
                      : "bg-white/70 hover:bg-white/90 text-slate-700 border border-slate-200/80 hover:text-emerald-700 hover:border-emerald-500/40 dark:bg-[#0e1219]/70 dark:text-slate-300 dark:border-emerald-500/15 dark:hover:text-emerald-300 dark:hover:border-emerald-500/40 dark:hover:bg-[#141923]/90 shadow-sm"
                  )}
                >
                  {isSponsored && <Sparkles className="w-3.5 h-3.5" />}
                  {cat === "Startups" && <Flame className="w-3.5 h-3.5 text-orange-400" />}
                  {cat}
                </button>
              );
            })}
          </div>

          {/* Sort Controls */}
          <div className="flex items-center gap-2 shrink-0 self-end sm:self-auto text-xs text-slate-600 dark:text-slate-400">
            <span className="font-mono text-[11px] font-semibold">SORT:</span>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as any)}
              className="bg-white/75 dark:bg-[#0e1219]/75 backdrop-blur-xl border border-slate-200/80 dark:border-emerald-500/25 rounded-xl px-2.5 py-1.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-emerald-500 shadow-sm"
            >
              <option value="personalized">⚡ AI Personalized (A/B Live)</option>
              <option value="volume">📊 Signal Volume</option>
              <option value="newest">🕒 Newest Listings</option>
            </select>
          </div>
        </div>

        {/* 5. Main Responsive Grid & Side Rail Layout */}
        <div className="flex flex-col xl:flex-row gap-6 lg:gap-8 items-start">
          {/* Main Markets Feed (Left Column) */}
          <div className="flex-1 w-full space-y-6">
            {loading && polls.length === 0 ? (
              <div className="py-24 text-center text-xs sm:text-sm font-mono text-slate-600 dark:text-slate-400 uppercase tracking-widest animate-pulse flex items-center justify-center gap-2">
                <RefreshCw className="w-4 h-4 animate-spin text-emerald-500" />
                <span>Calibrating Neural Prediction Matrix...</span>
              </div>
            ) : polls.length === 0 ? (
              <div className="py-24 text-center text-slate-600 dark:text-slate-400 text-sm bg-white/75 dark:bg-[#0e1219]/75 backdrop-blur-xl border border-slate-200/80 dark:border-emerald-500/20 rounded-2xl p-8">
                No prediction markets found matching your filters.
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {polls.map((poll, idx) => {
                  const userVote = votes[poll.id];
                  const votedOption =
                    userVote?.selectedOption ?? userVote?.optionId ?? poll.votedOption;
                  return (
                    <PredictionMarketCard
                      key={poll.id}
                      poll={poll}
                      currentUser={auth.currentUser}
                      hasVoted={Boolean(userVote || poll.hasVoted)}
                      userVoteOption={votedOption}
                      rankPosition={idx}
                      feedMeta={feedMeta}
                      observePollElement={observePollElement}
                      onVote={handleVote}
                    />
                  );
                })}
              </div>
            )}

            {/* Infinite Scroll Sentinel */}
            <div ref={sentinelRef} className="w-full py-8 flex items-center justify-center min-h-[60px]">
              {isFetchingMore && (
                <div className="text-xs sm:text-sm font-mono text-slate-600 dark:text-slate-400 animate-pulse flex items-center gap-2">
                  <RefreshCw className="w-4 h-4 animate-spin text-emerald-500" />
                  <span>Loading more markets...</span>
                </div>
              )}
              {!hasMore && polls.length > 0 && (
                <span className="text-xs font-mono text-slate-500 dark:text-slate-500 tracking-wider">
                  — All prediction markets loaded ({polls.length}) —
                </span>
              )}
            </div>
          </div>

          {/* Right Rail: Forecasters, Bounties, and Protocol Metrics */}
          <MarketSideRail currentUser={auth.currentUser} />
        </div>
      </div>
    </Layout>
  );
}
