-- ==============================================================================
-- CrowdVote AI: Complete Supabase PostgreSQL + pgvector Schema (v2)
-- Replaces all Cloud Firestore collections to eliminate daily read/write caps
-- Includes Two-Tower vector columns, Impressions telemetry & Online A/B SQL Views
-- ==============================================================================

-- 1. EXTENSIONS (isolated in extensions schema per Supabase security best practices)
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;

-- 2. USERS TABLE
CREATE TABLE IF NOT EXISTS public.users (
    id TEXT PRIMARY KEY, -- Firebase Auth UID (zero-disruption auth)
    email TEXT UNIQUE,
    display_name TEXT DEFAULT 'Prediction Node',
    handle TEXT,
    accuracy_score NUMERIC DEFAULT 95.0,
    accuracy NUMERIC DEFAULT 95.0,
    points INT DEFAULT 0,
    score INT DEFAULT 0,
    prediction_count INT DEFAULT 0,
    correct_predictions INT DEFAULT 0,
    role TEXT DEFAULT 'user', -- 'user', 'admin', 'demo_curator'
    tier TEXT DEFAULT 'Analyst',
    avatar TEXT,
    photo_url TEXT,
    bio TEXT,
    is_banned BOOLEAN DEFAULT FALSE,
    is_shadowbanned BOOLEAN DEFAULT FALSE,
    verified BOOLEAN DEFAULT FALSE,
    interest_tags TEXT[] DEFAULT ARRAY[]::TEXT[],
    ab_group TEXT, -- Deterministic assignment ('control' | 'treatment')
    embedding extensions.vector(384), -- User taste vector for Two-Tower / pgvector retrieval
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_accuracy ON public.users(accuracy DESC);
CREATE INDEX IF NOT EXISTS idx_users_points ON public.users(points DESC);

-- 3. ADMINS TABLE
CREATE TABLE IF NOT EXISTS public.admins (
    uid TEXT PRIMARY KEY,
    email TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 4. POLLS TABLE (Supports all 5 formats: choice, versus, scale, rank, open)
CREATE TABLE IF NOT EXISTS public.polls (
    id TEXT PRIMARY KEY DEFAULT ('poll_' || replace(extensions.uuid_generate_v4()::TEXT, '-', '')),
    title TEXT NOT NULL,
    description TEXT,
    category TEXT NOT NULL DEFAULT 'General',
    format TEXT NOT NULL DEFAULT 'choice', -- 'choice' | 'versus' | 'scale' | 'rank' | 'open'
    status TEXT NOT NULL DEFAULT 'open', -- 'open' | 'active' | 'closed' | 'pending_approval' | 'rejected'
    blind BOOLEAN DEFAULT TRUE,
    changeable BOOLEAN DEFAULT TRUE,
    anonymous BOOLEAN DEFAULT FALSE,
    lock_at TIMESTAMPTZ,
    match_time TEXT,
    created_by TEXT REFERENCES public.users(id) ON DELETE SET NULL,
    created_by_name TEXT,
    author_handle TEXT,
    author_avatar TEXT,
    author_accuracy NUMERIC DEFAULT 95.0,

    -- Sponsored / Bounty Metadata
    is_sponsored BOOLEAN DEFAULT FALSE,
    sponsor_name TEXT,
    sponsor_logo TEXT,
    sponsor_url TEXT,
    sponsor_reward TEXT,
    bounty_distributed BOOLEAN DEFAULT FALSE,
    bounty_distributed_at TIMESTAMPTZ,

    -- Moderation & Resolution
    council_verdict TEXT,
    council_consensus TEXT,
    winning_option_id TEXT,
    resolved_at TIMESTAMPTZ,
    moderated_at TIMESTAMPTZ,
    moderated_by TEXT,
    moderation_reason TEXT,

    -- Format-specific JSON payloads & Counters (O(1) single-query fetch)
    tags TEXT[] DEFAULT ARRAY[]::TEXT[],
    total_votes INT DEFAULT 0,
    options JSONB DEFAULT '[]'::jsonb,
    versus_left JSONB,
    versus_right JSONB,
    scale_min NUMERIC DEFAULT 0,
    scale_max NUMERIC DEFAULT 100,
    scale_unit TEXT DEFAULT '%',
    scale_average NUMERIC DEFAULT 50,
    scale_votes_count INT DEFAULT 0,
    ranked_items JSONB,
    open_submissions JSONB,
    option_scores JSONB DEFAULT '{}'::jsonb,

    -- AI / RecSys 384-dim semantic embedding (all-MiniLM-L6-v2)
    embedding extensions.vector(384),

    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_polls_category ON public.polls(category);
CREATE INDEX IF NOT EXISTS idx_polls_status ON public.polls(status);
CREATE INDEX IF NOT EXISTS idx_polls_is_sponsored ON public.polls(is_sponsored);
CREATE INDEX IF NOT EXISTS idx_polls_total_votes ON public.polls(total_votes DESC);
CREATE INDEX IF NOT EXISTS idx_polls_created_at ON public.polls(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_polls_created_by ON public.polls(created_by);
CREATE INDEX IF NOT EXISTS idx_polls_embedding_hnsw
    ON public.polls USING hnsw (embedding extensions.vector_cosine_ops);

-- 5. VOTES TABLE
CREATE TABLE IF NOT EXISTS public.votes (
    id TEXT PRIMARY KEY, -- '{user_id}_{poll_id}'
    poll_id TEXT NOT NULL REFERENCES public.polls(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    selected_option JSONB NOT NULL, -- string, number, or string[] for Rank
    confidence NUMERIC DEFAULT 100,
    faction TEXT,
    accuracy_score_at_vote NUMERIC DEFAULT 100,
    experiment_group TEXT, -- 'control' | 'treatment'
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT unique_user_poll_vote UNIQUE(poll_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_votes_poll_id ON public.votes(poll_id);
CREATE INDEX IF NOT EXISTS idx_votes_user_id ON public.votes(user_id);
CREATE INDEX IF NOT EXISTS idx_votes_created_at ON public.votes(created_at DESC);

-- 6. IMPRESSIONS TABLE (Closed-Loop RecSys & A/B Telemetry)
CREATE TABLE IF NOT EXISTS public.impressions (
    id UUID PRIMARY KEY DEFAULT extensions.uuid_generate_v4(),
    request_id TEXT NOT NULL,
    user_id TEXT,
    session_id TEXT NOT NULL,
    poll_id TEXT NOT NULL REFERENCES public.polls(id) ON DELETE CASCADE,
    rank_position INT NOT NULL, -- 0-indexed position in feed/swipe
    experiment_group TEXT NOT NULL CHECK (experiment_group IN ('control', 'treatment')),
    source_algo TEXT NOT NULL DEFAULT 'trending_baseline',
    score NUMERIC,
    latency_ms NUMERIC DEFAULT 0,
    dwell_ms INT DEFAULT 0,
    voted BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT unique_request_poll_impression UNIQUE(request_id, poll_id)
);

CREATE INDEX IF NOT EXISTS idx_impressions_group_date ON public.impressions(experiment_group, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_impressions_user_date ON public.impressions(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_impressions_poll_id ON public.impressions(poll_id);

-- 7. SOCIAL GRAPH: FOLLOWS, FRIENDS, FRIEND REQUESTS
CREATE TABLE IF NOT EXISTS public.follows (
    id TEXT PRIMARY KEY, -- '{follower_id}_{following_id}'
    follower_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    following_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT unique_follow_pair UNIQUE(follower_id, following_id)
);

CREATE INDEX IF NOT EXISTS idx_follows_follower ON public.follows(follower_id);
CREATE INDEX IF NOT EXISTS idx_follows_following ON public.follows(following_id);

CREATE TABLE IF NOT EXISTS public.friends (
    id TEXT PRIMARY KEY, -- sorted '{uid1}_{uid2}'
    user1 TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    user2 TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT unique_friend_pair UNIQUE(user1, user2)
);

CREATE INDEX IF NOT EXISTS idx_friends_user2 ON public.friends(user2);

CREATE TABLE IF NOT EXISTS public.friend_requests (
    id TEXT PRIMARY KEY, -- '{from_uid}_{to_uid}'
    from_uid TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    from_name TEXT,
    from_email TEXT,
    to_uid TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'accepted' | 'declined'
    created_at TIMESTAMPTZ DEFAULT NOW(),
    responded_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON public.friend_requests(to_uid, status);
CREATE INDEX IF NOT EXISTS idx_friend_requests_from ON public.friend_requests(from_uid, status);

-- 8. GRANDMASTER STORIES CAROUSEL
CREATE TABLE IF NOT EXISTS public.stories (
    id TEXT PRIMARY KEY,
    handle TEXT NOT NULL,
    name TEXT NOT NULL,
    avatar TEXT,
    role TEXT,
    category TEXT DEFAULT 'AI',
    quote TEXT NOT NULL,
    time_ago TEXT DEFAULT '2h',
    poll_id TEXT,
    accuracy NUMERIC DEFAULT 96.0,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 9. LIKES & FACTION DEBATE COMMENTS
CREATE TABLE IF NOT EXISTS public.poll_likes (
    id TEXT PRIMARY KEY, -- '{uid}_{poll_id}'
    uid TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    poll_id TEXT NOT NULL REFERENCES public.polls(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT unique_poll_like UNIQUE(uid, poll_id)
);

CREATE INDEX IF NOT EXISTS idx_poll_likes_poll_id ON public.poll_likes(poll_id);

CREATE TABLE IF NOT EXISTS public.poll_debates (
    id TEXT PRIMARY KEY DEFAULT ('deb_' || replace(extensions.uuid_generate_v4()::TEXT, '-', '')),
    poll_id TEXT NOT NULL REFERENCES public.polls(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    user_name TEXT,
    user_avatar TEXT,
    user_faction TEXT DEFAULT 'Observer',
    faction_id TEXT DEFAULT 'observer',
    text TEXT NOT NULL,
    upvotes INT DEFAULT 0,
    upvoted_by TEXT[] DEFAULT ARRAY[]::TEXT[],
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_poll_debates_poll_id ON public.poll_debates(poll_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_poll_debates_user_id ON public.poll_debates(user_id);

-- 10. ROAST ROOM COUNCIL DEBATES
CREATE TABLE IF NOT EXISTS public.council_debates (
    id TEXT PRIMARY KEY DEFAULT extensions.uuid_generate_v4()::TEXT,
    poll_id TEXT NOT NULL REFERENCES public.polls(id) ON DELETE CASCADE,
    seat_key TEXT NOT NULL,
    seat_name TEXT NOT NULL,
    avatar TEXT,
    roast_quote TEXT NOT NULL,
    recommended_option TEXT,
    confidence NUMERIC DEFAULT 85,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_council_debates_poll_id ON public.council_debates(poll_id);

-- 11. ZERO-KNOWLEDGE E2EE CHAT RELAY
CREATE TABLE IF NOT EXISTS public.user_public_keys (
    uid TEXT PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
    display_name TEXT,
    email TEXT,
    identity_key TEXT NOT NULL,
    signed_pre_key JSONB,
    registration_id INT DEFAULT 1,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.encrypted_messages (
    id TEXT PRIMARY KEY DEFAULT ('msg_' || replace(extensions.uuid_generate_v4()::TEXT, '-', '')),
    sender_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    recipient_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    ciphertext TEXT NOT NULL,
    iv TEXT NOT NULL,
    ephemeral_public_key TEXT NOT NULL,
    sender_ciphertext TEXT,
    sender_iv TEXT,
    sender_ephemeral_public_key TEXT,
    timestamp TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_encrypted_messages_pair ON public.encrypted_messages(sender_id, recipient_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_encrypted_messages_recipient ON public.encrypted_messages(recipient_id, timestamp);

-- 12. GOVERNANCE: REPORTS, AUDIT LOGS, GLOBAL CONFIG
CREATE TABLE IF NOT EXISTS public.reports (
    id TEXT PRIMARY KEY DEFAULT ('rep_' || replace(extensions.uuid_generate_v4()::TEXT, '-', '')),
    poll_id TEXT NOT NULL,
    poll_title TEXT,
    reason TEXT,
    reporter_uid TEXT,
    reporter_name TEXT,
    status TEXT DEFAULT 'pending', -- 'pending' | 'resolved' | 'dismissed'
    resolved_by TEXT,
    resolved_at TIMESTAMPTZ,
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.audit_logs (
    id TEXT PRIMARY KEY DEFAULT ('log_' || replace(extensions.uuid_generate_v4()::TEXT, '-', '')),
    action TEXT NOT NULL,
    admin_uid TEXT NOT NULL,
    admin_email TEXT,
    target_id TEXT,
    target_type TEXT,
    details JSONB,
    timestamp TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.app_config (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    updated_by TEXT
);

INSERT INTO public.app_config (key, value)
VALUES
  ('global', '{"phase": "live_consensus", "maintenanceMode": false, "minAccountAgeDays": 0, "maxDailyPollsPerUser": 10}'::jsonb),
  ('safety', '{"prohibitedWords": ["scam", "phishing", "hate", "malware", "ponzi"], "toxicityThreshold": 0.85, "rateLimitPerMinute": 60, "spamFilterEnabled": true}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- ==============================================================================
-- 13. PGVECTOR HYBRID CANDIDATE RETRIEVAL RPC & ONLINE A/B METRICS VIEWS
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.match_polls_hybrid(
    query_embedding extensions.vector(384),
    filter_category TEXT DEFAULT NULL,
    only_sponsored BOOLEAN DEFAULT FALSE,
    exclude_poll_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
    match_count INT DEFAULT 24
)
RETURNS TABLE (
    id TEXT,
    title TEXT,
    description TEXT,
    category TEXT,
    format TEXT,
    status TEXT,
    blind BOOLEAN,
    changeable BOOLEAN,
    anonymous BOOLEAN,
    lock_at TIMESTAMPTZ,
    match_time TEXT,
    created_by TEXT,
    created_by_name TEXT,
    author_handle TEXT,
    author_avatar TEXT,
    author_accuracy NUMERIC,
    is_sponsored BOOLEAN,
    sponsor_name TEXT,
    sponsor_logo TEXT,
    sponsor_url TEXT,
    sponsor_reward TEXT,
    tags TEXT[],
    total_votes INT,
    options JSONB,
    versus_left JSONB,
    versus_right JSONB,
    scale_min NUMERIC,
    scale_max NUMERIC,
    scale_unit TEXT,
    scale_average NUMERIC,
    scale_votes_count INT,
    ranked_items JSONB,
    open_submissions JSONB,
    created_at TIMESTAMPTZ,
    similarity FLOAT
)
LANGUAGE sql STABLE
SET search_path = public, extensions
AS $$
    SELECT
        p.id, p.title, p.description, p.category, p.format, p.status,
        p.blind, p.changeable, p.anonymous, p.lock_at, p.match_time,
        p.created_by, p.created_by_name, p.author_handle, p.author_avatar, p.author_accuracy,
        p.is_sponsored, p.sponsor_name, p.sponsor_logo, p.sponsor_url, p.sponsor_reward,
        p.tags, p.total_votes, p.options, p.versus_left, p.versus_right,
        p.scale_min, p.scale_max, p.scale_unit, p.scale_average, p.scale_votes_count,
        p.ranked_items, p.open_submissions, p.created_at,
        (
            0.75 * (1 - (p.embedding <=> query_embedding)) +
            0.25 * LEAST(1.0, LN(1 + COALESCE(p.total_votes, 0)) / 10.0)
        )::FLOAT AS similarity
    FROM public.polls p
    WHERE p.status IN ('open', 'active')
      AND p.embedding IS NOT NULL
      AND (filter_category IS NULL OR filter_category = 'All' OR p.category = filter_category)
      AND (NOT only_sponsored OR p.is_sponsored = TRUE)
      AND (array_length(exclude_poll_ids, 1) IS NULL OR NOT (p.id = ANY(exclude_poll_ids)))
    ORDER BY similarity DESC
    LIMIT match_count;
$$;

-- Online A/B Evaluation View (security_invoker + restricted to backend service_role)
CREATE OR REPLACE VIEW public.recsys_ab_metrics_daily
WITH (security_invoker = true) AS
WITH request_ndcg AS (
    SELECT
        request_id,
        experiment_group,
        DATE_TRUNC('day', created_at)::DATE AS day,
        SUM(
            CASE
                WHEN rank_position < 5 AND voted THEN 1.0 / (LN(rank_position + 2.0) / LN(2.0))
                ELSE 0.0
            END
        ) AS dcg_5,
        LEAST(5, COUNT(*) FILTER (WHERE voted)) AS k_voted_ideal
    FROM public.impressions
    GROUP BY request_id, experiment_group, DATE_TRUNC('day', created_at)::DATE
),
request_idcg AS (
    SELECT
        r.request_id,
        r.experiment_group,
        r.day,
        r.dcg_5,
        CASE
            WHEN r.k_voted_ideal = 0 THEN 0.0
            ELSE (
                SELECT SUM(1.0 / (LN(idx + 1.0) / LN(2.0)))
                FROM generate_series(1, r.k_voted_ideal::INT) AS idx
            )
        END AS idcg_5
    FROM request_ndcg r
)
SELECT
    i.experiment_group,
    DATE_TRUNC('day', i.created_at)::DATE AS day,
    COUNT(*)::INT AS impressions,
    COUNT(*) FILTER (WHERE i.voted)::INT AS votes,
    ROUND(
        CASE WHEN COUNT(*) > 0 THEN (COUNT(*) FILTER (WHERE i.voted)::NUMERIC / COUNT(*)::NUMERIC) * 100 ELSE 0 END,
        3
    ) AS ctr_pct,
    ROUND(
        AVG(CASE WHEN ri.idcg_5 > 0 THEN (ri.dcg_5 / ri.idcg_5) ELSE NULL END)::NUMERIC,
        4
    ) AS avg_ndcg_at_5,
    ROUND(AVG(i.latency_ms)::NUMERIC, 2) AS avg_latency_ms,
    ROUND(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY i.latency_ms)::NUMERIC, 2) AS p95_latency_ms
FROM public.impressions i
LEFT JOIN request_idcg ri
  ON ri.request_id = i.request_id
 AND ri.experiment_group = i.experiment_group
GROUP BY i.experiment_group, DATE_TRUNC('day', i.created_at)::DATE
ORDER BY day DESC, i.experiment_group;

REVOKE ALL ON public.recsys_ab_metrics_daily FROM anon, authenticated;
GRANT SELECT ON public.recsys_ab_metrics_daily TO service_role;

-- ==============================================================================
-- 14. ROW LEVEL SECURITY (RLS) POLICIES ON ALL PUBLIC TABLES
-- Express backend uses service_role key; anon access limited strictly to public feed reads
-- ==============================================================================
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.polls ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.votes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.impressions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.poll_debates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.council_debates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.poll_likes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.follows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.friends ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.friend_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_public_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.encrypted_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_config ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public read polls" ON public.polls;
CREATE POLICY "Public read polls" ON public.polls FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "Public read stories" ON public.stories;
CREATE POLICY "Public read stories" ON public.stories FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "Public read poll_debates" ON public.poll_debates;
CREATE POLICY "Public read poll_debates" ON public.poll_debates FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "Public read council_debates" ON public.council_debates;
CREATE POLICY "Public read council_debates" ON public.council_debates FOR SELECT TO anon, authenticated USING (true);
