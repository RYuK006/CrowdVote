import * as crypto from "crypto";
import { SupabaseClient } from "@supabase/supabase-js";
import { applyBlindMasking, mapPollFromDb } from "./dbMappers.js";
import { getLocalFallbackPolls } from "./supabaseAdmin.js";

export type ExperimentGroup = "control" | "treatment";

export type SourceAlgo =
  | "trending_baseline"
  | "cold_start_topic"
  | "affinity_hybrid"
  | "pgvector_hybrid"
  | "two_tower_onnx";

/**
 * Deterministic 50/50 SHA-256 A/B bucketing so a user or anonymous session
 * consistently sees either Control or Treatment across page reloads.
 */
export function assignExperimentGroup(identifier: string): ExperimentGroup {
  const hash = crypto.createHash("sha256").update(identifier || "anon").digest("hex");
  const bucket = parseInt(hash.slice(0, 8), 16) % 2;
  return bucket === 0 ? "control" : "treatment";
}

function scoreTrending(poll: any): number {
  const votes = Number(poll.totalVotes ?? poll.total_votes ?? 0);
  const createdMs = poll.createdAt
    ? new Date(poll.createdAt).getTime()
    : poll.created_at
    ? new Date(poll.created_at).getTime()
    : Date.now() - 86400000;
  const ageHours = Math.max(0, (Date.now() - createdMs) / 3600000);
  // Time-decayed engagement velocity (HN / Reddit style)
  return Math.log1p(votes) / Math.pow(ageHours + 2, 0.85);
}

/**
 * Approximate standard normal CDF using Abramowitz & Stegun formula 7.1.26.
 */
function normalCdf(z: number): number {
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1.0 / (1.0 + 0.3275911 * x);
  const y =
    1.0 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
      t +
      0.254829592) *
      t *
      Math.exp(-x * x);
  return 0.5 * (1.0 + sign * y);
}

/**
 * Two-proportion Z-test comparing Treatment CTR vs Control CTR.
 * Returns { zScore, pValue, significant }.
 */
export function computeTwoProportionZTest(
  nControl: number,
  xControl: number,
  nTreatment: number,
  xTreatment: number
) {
  if (nControl < 10 || nTreatment < 10) {
    return { zScore: 0, pValue: 1, significant: false };
  }
  const p1 = xControl / nControl;
  const p2 = xTreatment / nTreatment;
  const pooled = (xControl + xTreatment) / (nControl + nTreatment);
  const se = Math.sqrt(Math.max(1e-9, pooled * (1 - pooled) * (1 / nControl + 1 / nTreatment)));
  const z = (p2 - p1) / se;
  const pValue = Math.min(1, Math.max(0, 2 * (1 - normalCdf(Math.abs(z)))));
  return {
    zScore: Number(z.toFixed(3)),
    pValue: Number(pValue.toFixed(4)),
    significant: pValue < 0.05 && z > 0,
  };
}

/**
 * Phase 1 Online Taste Update: computes normalized mean of user's voted poll vectors
 * directly in PostgreSQL so pgvector treatment adapts instantaneously on every vote.
 */
export async function refreshUserTasteVector(
  supabase: SupabaseClient,
  userId: string
): Promise<void> {
  try {
    const { data: userVotes } = await supabase
      .from("votes")
      .select("poll_id, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(20);

    if (!userVotes || userVotes.length === 0) return;
    const pollIds = userVotes.map((v: any) => v.poll_id);

    const { data: votedPolls } = await supabase
      .from("polls")
      .select("id, embedding")
      .in("id", pollIds)
      .not("embedding", "is", null);

    if (!votedPolls || votedPolls.length === 0) return;

    const embByPoll = new Map<string, number[]>();
    for (const row of votedPolls) {
      let vec: number[] | null = null;
      if (Array.isArray(row.embedding)) {
        vec = row.embedding;
      } else if (typeof row.embedding === "string") {
        try {
          vec = JSON.parse(row.embedding);
        } catch {
          vec = null;
        }
      }
      if (vec && vec.length === 384) embByPoll.set(row.id, vec);
    }

    if (embByPoll.size === 0) return;

    const accum = new Array<number>(384).fill(0);
    let totalWeight = 0;

    // Exponentially decay older votes so recent interests steer the feed faster
    userVotes.forEach((v: any, idx: number) => {
      const vec = embByPoll.get(v.poll_id);
      if (!vec) return;
      const w = Math.pow(0.85, idx);
      totalWeight += w;
      for (let i = 0; i < 384; i++) {
        accum[i] += vec[i] * w;
      }
    });

    if (totalWeight <= 0) return;
    let norm = 0;
    for (let i = 0; i < 384; i++) {
      accum[i] /= totalWeight;
      norm += accum[i] * accum[i];
    }
    norm = Math.sqrt(norm) || 1;
    const normalized = accum.map((val) => Number((val / norm).toFixed(6)));

    await supabase
      .from("users")
      .update({
        embedding: JSON.stringify(normalized),
        updated_at: new Date().toISOString(),
      })
      .eq("id", userId);
  } catch (err: any) {
    console.warn("⚠️ Taste vector refresh skipped:", err?.message || err);
  }
}

export interface RankFeedParams {
  supabase: SupabaseClient | null;
  viewerUid?: string | null;
  sessionId: string;
  category?: string;
  isSponsored?: boolean;
  search?: string;
  sort?: string;
  page?: number;
  limit?: number;
}

export async function rankFeedPolls(params: RankFeedParams) {
  const t0 = performance.now();
  const requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const page = Math.max(1, params.page || 1);
  const limit = Math.min(100, Math.max(1, params.limit || 24));
  const category = params.category && params.category !== "All" ? params.category : undefined;
  const search = (params.search || "").trim().toLowerCase();
  const sort = params.sort || "personalized";

  const identifier = params.viewerUid || params.sessionId || "anonymous";
  const experimentGroup: ExperimentGroup = assignExperimentGroup(identifier);

  // Offline / Unconfigured fallback
  if (!params.supabase) {
    let localPolls = getLocalFallbackPolls().filter(
      (p: any) => !p.status || p.status === "open" || p.status === "active"
    );
    if (category) {
      localPolls = localPolls.filter((p: any) => (p.category || "Sports") === category);
    }
    if (params.isSponsored) {
      localPolls = localPolls.filter((p: any) => Boolean(p.isSponsored));
    }
    if (search) {
      localPolls = localPolls.filter(
        (p: any) =>
          p.title?.toLowerCase().includes(search) ||
          p.category?.toLowerCase().includes(search)
      );
    }
    localPolls.sort((a: any, b: any) => scoreTrending(b) - scoreTrending(a));
    const sliced = localPolls
      .slice((page - 1) * limit, page * limit)
      .map((p: any) => applyBlindMasking(p));

    return {
      polls: sliced,
      meta: {
        requestId,
        experimentGroup,
        sourceAlgo: "trending_baseline" as SourceAlgo,
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        coldStart: true,
        userVoteCount: 0,
        userInterestTags: [] as string[],
      },
    };
  }

  const supabase = params.supabase;

  // Fetch user profile + vote history in parallel when signed in
  const userVotedMap = new Map<string, any>();
  let userRow: any = null;

  if (params.viewerUid) {
    const [userRes, votesRes] = await Promise.all([
      supabase
        .from("users")
        .select("id, embedding, interest_tags, prediction_count, ab_group")
        .eq("id", params.viewerUid)
        .maybeSingle(),
      supabase
        .from("votes")
        .select("poll_id, selected_option, faction, created_at")
        .eq("user_id", params.viewerUid),
    ]);

    userRow = userRes.data;
    if (votesRes.data) {
      for (const v of votesRes.data) {
        userVotedMap.set(v.poll_id, v);
      }
    }

    // Persist deterministic group on user row asynchronously if missing
    if (userRow && userRow.ab_group !== experimentGroup) {
      supabase
        .from("users")
        .update({ ab_group: experimentGroup })
        .eq("id", params.viewerUid)
        .then(() => {});
    }
  }

  const userVoteCount = userVotedMap.size;
  const userInterestTags: string[] = Array.isArray(userRow?.interest_tags)
    ? userRow.interest_tags
    : [];
  const isColdStart = userVoteCount < 3;

  let sourceAlgo: SourceAlgo = "trending_baseline";
  let candidatePolls: any[] = [];

  // Fetch candidates from PostgreSQL cleanly
  const buildBaseQuery = () => {
    let q = supabase
      .from("polls")
      .select(
        "id, title, description, category, format, status, blind, changeable, anonymous, lock_at, match_time, created_by, created_by_name, author_handle, author_avatar, author_accuracy, is_sponsored, sponsor_name, sponsor_logo, sponsor_url, sponsor_reward, tags, total_votes, options, versus_left, versus_right, scale_min, scale_max, scale_unit, scale_average, scale_votes_count, ranked_items, open_submissions, created_at"
      )
      .in("status", ["open", "active"]);

    if (category) q = q.eq("category", category);
    if (params.isSponsored) q = q.eq("is_sponsored", true);
    if (search) q = q.ilike("title", `%${search}%`);
    return q;
  };

  // Explicit user-selected sort overrides A/B experiment ranking
  if (sort === "newest") {
    const { data } = await buildBaseQuery()
      .order("created_at", { ascending: false })
      .range((page - 1) * limit, page * limit - 1);
    candidatePolls = (data || []).map(mapPollFromDb);
    sourceAlgo = "trending_baseline";
  } else if (sort === "volume") {
    const { data } = await buildBaseQuery()
      .order("total_votes", { ascending: false })
      .range((page - 1) * limit, page * limit - 1);
    candidatePolls = (data || []).map(mapPollFromDb);
    sourceAlgo = "trending_baseline";
  } else if (experimentGroup === "control") {
    // Group A (Control): Non-personalized Trending + Recency baseline
    const { data } = await buildBaseQuery()
      .order("total_votes", { ascending: false })
      .limit(200);
    const mapped = (data || []).map(mapPollFromDb);
    mapped.sort((a, b) => scoreTrending(b) - scoreTrending(a));
    candidatePolls = mapped.slice((page - 1) * limit, page * limit);
    sourceAlgo = "trending_baseline";
  } else {
    // Group B (Treatment): Personalized RecSys
    const votedIds = Array.from(userVotedMap.keys());
    const recsysUrl = process.env.RECSYS_API_URL?.replace(/\/$/, "");

    // B.1: Warm user -> Try FastAPI Two-Tower ONNX microservice first (250ms circuit breaker)
    if (!isColdStart && params.viewerUid && recsysUrl && page === 1 && !search) {
      try {
        const resp = await fetch(`${recsysUrl}/recommend`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            user_id: params.viewerUid,
            category: category || null,
            only_sponsored: Boolean(params.isSponsored),
            exclude_poll_ids: votedIds,
            top_k: limit,
          }),
          signal: AbortSignal.timeout(250),
        });

        if (resp.ok) {
          const recData = await resp.json();
          const rankedIds: string[] = Array.isArray(recData?.poll_ids) ? recData.poll_ids : [];
          if (rankedIds.length > 0) {
            const { data: rows } = await supabase
              .from("polls")
              .select("*")
              .in("id", rankedIds);
            const rowById = new Map((rows || []).map((r: any) => [r.id, mapPollFromDb(r)]));
            candidatePolls = rankedIds.map((id) => rowById.get(id)).filter(Boolean);
            sourceAlgo = "two_tower_onnx";
          }
        }
      } catch {
        // Silent circuit-breaker fallback to pgvector / affinity hybrid
      }
    }

    // B.2: pgvector Hybrid SQL Retrieval if user has a 384-d vector and FastAPI wasn't used
    if (candidatePolls.length === 0 && !isColdStart && userRow?.embedding && page === 1 && !search) {
      try {
        const { data: rpcRows, error: rpcErr } = await supabase.rpc("match_polls_hybrid", {
          query_embedding: userRow.embedding,
          filter_category: category || null,
          only_sponsored: Boolean(params.isSponsored),
          exclude_poll_ids: votedIds,
          match_count: limit,
        });
        if (!rpcErr && Array.isArray(rpcRows) && rpcRows.length > 0) {
          candidatePolls = rpcRows.map(mapPollFromDb);
          sourceAlgo = "pgvector_hybrid";
        }
      } catch {
        // Fallback cleanly to category affinity hybrid
      }
    }

    // B.3: Cold-Start Topic Boost OR Category Affinity Hybrid fallback
    if (candidatePolls.length === 0) {
      const { data } = await buildBaseQuery().limit(250);
      const mapped = (data || []).map(mapPollFromDb);

      // Build user's preferred category weights from past votes & explicit onboarding tags
      const categoryAffinity = new Map<string, number>();
      userInterestTags.forEach((tag) =>
        categoryAffinity.set(tag.toLowerCase(), (categoryAffinity.get(tag.toLowerCase()) || 0) + 1.5)
      );
      if (votedIds.length > 0) {
        mapped.forEach((p) => {
          if (userVotedMap.has(p.id) && p.category) {
            const key = p.category.toLowerCase();
            categoryAffinity.set(key, (categoryAffinity.get(key) || 0) + 1.0);
          }
        });
      }

      const maxAffinity = Math.max(1, ...Array.from(categoryAffinity.values()));

      mapped.sort((a, b) => {
        const aVotedPenalty = userVotedMap.has(a.id) ? -5.0 : 0.0;
        const bVotedPenalty = userVotedMap.has(b.id) ? -5.0 : 0.0;
        const aCatBoost =
          (categoryAffinity.get((a.category || "").toLowerCase()) || 0) / maxAffinity;
        const bCatBoost =
          (categoryAffinity.get((b.category || "").toLowerCase()) || 0) / maxAffinity;

        const aScore = aVotedPenalty + 0.6 * aCatBoost + 0.4 * scoreTrending(a);
        const bScore = bVotedPenalty + 0.6 * bCatBoost + 0.4 * scoreTrending(b);
        return bScore - aScore;
      });

      candidatePolls = mapped.slice((page - 1) * limit, page * limit);
      sourceAlgo = isColdStart ? "cold_start_topic" : "affinity_hybrid";
    }
  }

  const processed = candidatePolls.map((poll) =>
    applyBlindMasking(poll, userVotedMap.get(poll.id))
  );
  const latencyMs = Number((performance.now() - t0).toFixed(2));

  return {
    polls: processed,
    meta: {
      requestId,
      experimentGroup,
      sourceAlgo,
      latencyMs,
      coldStart: isColdStart,
      userVoteCount,
      userInterestTags,
    },
  };
}
