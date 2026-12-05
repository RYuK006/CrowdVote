/**
 * Bidirectional mappers between Supabase snake_case rows and CrowdVote frontend camelCase contracts.
 */

export function mapPollFromDb(row: any): any {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    description: row.description ?? undefined,
    category: row.category || "General",
    format: row.format || "choice",
    status: row.status || "open",
    blind: row.blind !== false,
    changeable: row.changeable !== false,
    anonymous: Boolean(row.anonymous),
    lockAt: row.lock_at ?? undefined,
    matchTime: row.match_time ?? undefined,
    createdBy: row.created_by ?? undefined,
    createdByName: row.created_by_name ?? undefined,
    authorHandle: row.author_handle ?? undefined,
    authorAvatar: row.author_avatar ?? undefined,
    authorAccuracy:
      row.author_accuracy !== undefined ? Number(row.author_accuracy) : undefined,
    isSponsored: Boolean(row.is_sponsored),
    sponsorName: row.sponsor_name ?? undefined,
    sponsorLogo: row.sponsor_logo ?? undefined,
    sponsorUrl: row.sponsor_url ?? undefined,
    sponsorReward: row.sponsor_reward ?? undefined,
    bountyDistributed: Boolean(row.bounty_distributed),
    bountyDistributedAt: row.bounty_distributed_at ?? undefined,
    councilVerdict: row.council_verdict ?? undefined,
    councilConsensus: row.council_consensus ?? undefined,
    winningOptionId: row.winning_option_id ?? undefined,
    resolvedAt: row.resolved_at ?? undefined,
    tags: Array.isArray(row.tags) ? row.tags : [],
    totalVotes: Number(row.total_votes ?? 0),
    options: Array.isArray(row.options) ? row.options : [],
    versusLeft: row.versus_left ?? undefined,
    versusRight: row.versus_right ?? undefined,
    scaleMin: row.scale_min !== undefined ? Number(row.scale_min) : undefined,
    scaleMax: row.scale_max !== undefined ? Number(row.scale_max) : undefined,
    scaleUnit: row.scale_unit ?? undefined,
    scaleAverage:
      row.scale_average !== undefined ? Number(row.scale_average) : undefined,
    scaleVotesCount:
      row.scale_votes_count !== undefined
        ? Number(row.scale_votes_count)
        : undefined,
    rankedItems: row.ranked_items ?? undefined,
    openSubmissions: row.open_submissions ?? undefined,
    optionScores: row.option_scores ?? {},
    createdAt: row.created_at ?? undefined,
    updatedAt: row.updated_at ?? undefined,
  };
}

export function mapUserFromDb(row: any): any {
  if (!row) return null;
  return {
    uid: row.id,
    email: row.email || "",
    displayName: row.display_name || "Prediction Node",
    handle:
      row.handle ||
      (row.email ? row.email.split("@")[0] : `node_${String(row.id).slice(0, 6)}`),
    accuracy: Number(row.accuracy ?? row.accuracy_score ?? 95),
    accuracyScore: Number(row.accuracy_score ?? row.accuracy ?? 95),
    points: Number(row.points ?? 0),
    score: Number(row.score ?? 0),
    predictionCount: Number(row.prediction_count ?? 0),
    correctPredictions: Number(row.correct_predictions ?? 0),
    role: row.role || "user",
    tier: row.tier || "Analyst",
    avatar:
      row.avatar ||
      row.photo_url ||
      `https://api.dicebear.com/7.x/identicon/svg?seed=${row.id}`,
    photoURL: row.photo_url || row.avatar || null,
    bio: row.bio || "",
    isBanned: Boolean(row.is_banned),
    isShadowbanned: Boolean(row.is_shadowbanned),
    verified: Boolean(row.verified),
    interestTags: Array.isArray(row.interest_tags) ? row.interest_tags : [],
    abGroup: row.ab_group ?? undefined,
    createdAt: row.created_at ?? undefined,
    updatedAt: row.updated_at ?? undefined,
  };
}

export function mapDebateFromDb(row: any): any {
  return {
    id: row.id,
    pollId: row.poll_id,
    userId: row.user_id,
    userName: row.user_name || "Neural Forecaster",
    userAvatar: row.user_avatar || undefined,
    userFaction: row.user_faction || "Observer",
    factionId: row.faction_id || "observer",
    text: row.text,
    upvotes: Number(row.upvotes ?? 0),
    upvotedBy: Array.isArray(row.upvoted_by) ? row.upvoted_by : [],
    createdAt: row.created_at,
  };
}

/**
 * Applies blind-voting consensus masking so unvoted users do not get anchored
 * by existing crowd percentages before submitting their own signal.
 */
export function applyBlindMasking(poll: any, userVote?: any): any {
  const hasVoted = Boolean(userVote);
  const isBlind = poll.blind !== false;
  const isClosed = poll.status === "closed";

  const enriched: any = {
    ...poll,
    hasVoted,
    votedOption: userVote?.selected_option ?? userVote?.selectedOption,
    votedFaction: userVote?.faction,
    isBlindMasked: isBlind && !hasVoted && !isClosed,
  };

  if (enriched.isBlindMasked) {
    if (Array.isArray(enriched.options)) {
      enriched.options = enriched.options.map((opt: any) => ({
        ...opt,
        votes: undefined,
        percentage: undefined,
      }));
    }
    if (enriched.versusLeft && enriched.versusRight) {
      enriched.versusLeft = {
        ...enriched.versusLeft,
        votes: undefined,
        percentage: undefined,
      };
      enriched.versusRight = {
        ...enriched.versusRight,
        votes: undefined,
        percentage: undefined,
      };
    }
    if (enriched.scaleAverage !== undefined) {
      enriched.scaleAverage = undefined;
    }
    if (Array.isArray(enriched.rankedItems)) {
      enriched.rankedItems = enriched.rankedItems.map((item: any) => ({
        ...item,
        score: undefined,
      }));
    }
  }

  return enriched;
}
