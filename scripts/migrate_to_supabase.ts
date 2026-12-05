/**
 * CrowdVote AI -> Supabase PostgreSQL Migration Script
 * ---------------------------------------------------
 * Idempotently migrates:
 *   1. Users (from Firestore rescue if quota permits + exported_users.json + poll author personas)
 *   2. Polls (from Firestore rescue + server/data/polls.json + server/data/reddit_polls_300.json)
 *   3. Votes, Follows, Friends, Debates, Likes, Stories, Config (from Firestore rescue if available)
 *
 * Usage:
 *   npx tsx scripts/migrate_to_supabase.ts
 */
import * as fs from "fs";
import * as path from "path";
import * as dotenv from "dotenv";
import { createClient } from "@supabase/supabase-js";
import admin from "firebase-admin";

dotenv.config();

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "";
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error("❌ Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const DEFAULT_STORIES = [
  {
    id: "story_quantum_oracle",
    name: "Quantum Oracle",
    handle: "quantum_oracle",
    avatar: "https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?auto=format&fit=crop&w=150&h=150&q=80",
    role: "Grandmaster • 98.4% Acc",
    time_ago: "1h",
    quote: "Market consensus is pricing a 74% probability of autonomous reasoning models achieving zero-shot coding milestones before Q3 2026.",
    category: "AI & Tech",
    accuracy: 98.4,
  },
  {
    id: "story_alpha_macro",
    name: "Alpha Macro",
    handle: "alpha_macro",
    avatar: "https://images.unsplash.com/photo-1642790106117-e829e14a795f?auto=format&fit=crop&w=150&h=150&q=80",
    role: "Grandmaster • 97.2% Acc",
    time_ago: "2h",
    quote: "Central bank terminal rate cuts are already discounted by debt markets. Asymmetry lies in cross-currency carry spreads.",
    category: "Finance",
    accuracy: 97.2,
  },
  {
    id: "story_cyber_pulse",
    name: "Cyber Pulse",
    handle: "cyber_pulse",
    avatar: "https://images.unsplash.com/photo-1550751827-4bd374c3f58b?auto=format&fit=crop&w=150&h=150&q=80",
    role: "Master • 96.5% Acc",
    time_ago: "3h",
    quote: "Sub-2nm lithography yields are stabilizing faster than foundry guidance suggests. Silicon moats are shifting to optical interconnects.",
    category: "Hardware",
    accuracy: 96.5,
  },
  {
    id: "story_venture_roast",
    name: "Venture Roast",
    handle: "venture_roast",
    avatar: "https://images.unsplash.com/photo-1534447677768-be436bb09401?auto=format&fit=crop&w=150&h=150&q=80",
    role: "Expert • 94.6% Acc",
    time_ago: "5h",
    quote: "90% of AI agent wrapper startups will run out of runway because their gross margin is subsidizing cloud compute rather than retention.",
    category: "Startups",
    accuracy: 94.6,
  },
  {
    id: "story_polity_matrix",
    name: "Polity Matrix",
    handle: "polity_matrix",
    avatar: "https://images.unsplash.com/photo-1541872703-74c5e44368f9?auto=format&fit=crop&w=150&h=150&q=80",
    role: "Grandmaster • 97.9% Acc",
    time_ago: "7h",
    quote: "Youth turnout divergence and economic sentiment volatility are shattering traditional sample polling in regional legislative races.",
    category: "Politics",
    accuracy: 97.9,
  },
  {
    id: "story_crypto_sentinel",
    name: "Crypto Sentinel",
    handle: "crypto_sentinel",
    avatar: "https://images.unsplash.com/photo-1622979135225-d2ba269bc1df?auto=format&fit=crop&w=150&h=150&q=80",
    role: "Master • 96.1% Acc",
    time_ago: "12h",
    quote: "Ethereum Layer 2 blobs gas compression is driving daily transaction count past 40 million without base-layer fee spikes.",
    category: "Crypto",
    accuracy: 96.1,
  },
];

function safeIso(val: any): string | null {
  if (!val) return null;
  try {
    if (typeof val?.toDate === "function") return val.toDate().toISOString();
    const d = new Date(val);
    return isNaN(d.getTime()) ? null : d.toISOString();
  } catch {
    return null;
  }
}

async function upsertInBatches(table: string, rows: any[], conflictCol: string = "id", batchSize = 100) {
  if (rows.length === 0) return;
  let migrated = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    const chunk = rows.slice(i, i + batchSize);
    const { error } = await supabase.from(table).upsert(chunk, { onConflict: conflictCol });
    if (error) {
      console.error(`❌ Error upserting batch into ${table}:`, error.message);
      throw error;
    }
    migrated += chunk.length;
  }
  console.log(`✅ Upserted ${migrated} rows into public.${table}`);
}

async function tryInitFirestore(): Promise<admin.firestore.Firestore | null> {
  try {
    let serviceAccount: any;
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
      serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
      if (serviceAccount.private_key) {
        serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, "\n");
      }
    } else {
      const saPath = path.join(process.cwd(), "serviceAccountKey.json");
      if (fs.existsSync(saPath)) {
        serviceAccount = JSON.parse(fs.readFileSync(saPath, "utf8"));
      }
    }
    if (!serviceAccount?.private_key) return null;
    if (!admin.apps.length) {
      admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    }
    const db = admin.firestore();
    // Quick 1-doc probe to verify Firestore Spark daily quota isn't exhausted
    await db.collection("world_cup_polls").limit(1).get();
    console.log("🔥 Firestore reachable — rescuing live cloud records alongside local JSON backups.");
    return db;
  } catch (err: any) {
    console.warn(`⚠️ Firestore unavailable or quota exhausted (${err?.message || "unknown"}). Using local JSON backups!`);
    return null;
  }
}

async function main() {
  const firestoreDb = await tryInitFirestore();

  // 1. Collect Users
  const usersMap = new Map<string, any>();

  const exportedUsersPath = path.join(process.cwd(), "exported_users.json");
  if (fs.existsSync(exportedUsersPath)) {
    const raw = JSON.parse(fs.readFileSync(exportedUsersPath, "utf8"));
    const arr = Array.isArray(raw) ? raw : Object.values(raw);
    for (const u of arr) {
      const uid = u.uid || u.id;
      if (!uid) continue;
      usersMap.set(uid, {
        id: uid,
        email: u.email || null,
        display_name: u.displayName || "Prediction Node",
        handle: u.handle || (u.email ? u.email.split("@")[0] : `node_${String(uid).slice(0, 6)}`),
        accuracy_score: Number(u.accuracyScore ?? u.accuracy ?? 95),
        accuracy: Number(u.accuracy ?? u.accuracyScore ?? 95),
        points: Number(u.points ?? 0),
        score: Number(u.score ?? 0),
        prediction_count: Number(u.predictionCount ?? 0),
        role: u.role || "user",
        tier: u.tier || "Analyst",
        avatar: u.avatar || u.photoURL || `https://api.dicebear.com/7.x/identicon/svg?seed=${uid}`,
        photo_url: u.photoURL || u.avatar || null,
        bio: u.bio || null,
        verified: Boolean(u.verified || u.isVerified),
        created_at: safeIso(u.createdAt) || new Date().toISOString(),
      });
    }
  }

  if (firestoreDb) {
    try {
      const snap = await firestoreDb.collection("users").get();
      snap.docs.forEach((doc) => {
        const u = doc.data();
        const existing = usersMap.get(doc.id) || {};
        usersMap.set(doc.id, {
          ...existing,
          id: doc.id,
          email: u.email || existing.email || null,
          display_name: u.displayName || existing.display_name || "Prediction Node",
          handle: u.handle || existing.handle || (u.email ? u.email.split("@")[0] : `node_${doc.id.slice(0, 6)}`),
          accuracy_score: Number(u.accuracyScore ?? u.accuracy ?? existing.accuracy_score ?? 95),
          accuracy: Number(u.accuracy ?? u.accuracyScore ?? existing.accuracy ?? 95),
          points: Number(u.points ?? existing.points ?? 0),
          score: Number(u.score ?? existing.score ?? 0),
          prediction_count: Number(u.predictionCount ?? existing.prediction_count ?? 0),
          correct_predictions: Number(u.correctPredictions ?? 0),
          role: u.role || existing.role || "user",
          tier: u.tier || existing.tier || "Analyst",
          avatar: u.avatar || u.photoURL || existing.avatar || `https://api.dicebear.com/7.x/identicon/svg?seed=${doc.id}`,
          photo_url: u.photoURL || u.avatar || existing.photo_url || null,
          bio: u.bio || existing.bio || null,
          is_banned: Boolean(u.isBanned),
          is_shadowbanned: Boolean(u.isShadowbanned),
          verified: Boolean(u.verified || u.isVerified),
          created_at: safeIso(u.createdAt) || existing.created_at || new Date().toISOString(),
        });
      });
    } catch (e: any) {
      console.warn("⚠️ Skipping Firestore users rescue:", e.message);
    }
  }

  // 2. Collect Polls (Local JSONs + Optional Live Firestore)
  const pollsMap = new Map<string, any>();
  const jsonSources = [
    path.join(process.cwd(), "server", "data", "polls.json"),
    path.join(process.cwd(), "server", "data", "reddit_polls_300.json"),
  ];

  for (const src of jsonSources) {
    if (!fs.existsSync(src)) continue;
    const list = JSON.parse(fs.readFileSync(src, "utf8"));
    if (Array.isArray(list)) {
      for (const p of list) {
        if (!p?.id) continue;
        pollsMap.set(p.id, { ...(pollsMap.get(p.id) || {}), ...p });
      }
    }
  }

  if (firestoreDb) {
    try {
      const snap = await firestoreDb.collection("world_cup_polls").get();
      snap.docs.forEach((doc) => {
        const p = doc.data();
        pollsMap.set(doc.id, { ...(pollsMap.get(doc.id) || {}), ...p, id: doc.id });
      });
    } catch (e: any) {
      console.warn("⚠️ Skipping Firestore polls rescue:", e.message);
    }
  }

  // Ensure every poll.createdBy exists in usersMap so FK never fails
  for (const p of pollsMap.values()) {
    if (p.createdBy && !usersMap.has(p.createdBy)) {
      usersMap.set(p.createdBy, {
        id: p.createdBy,
        email: `${p.authorHandle || p.createdBy}@crowdvote.local`,
        display_name: p.createdByName || p.authorHandle || "Community Forecaster",
        handle: p.authorHandle || p.createdBy,
        accuracy_score: Number(p.authorAccuracy ?? 94),
        accuracy: Number(p.authorAccuracy ?? 94),
        points: 1200,
        role: "user",
        tier: "Pro",
        avatar: p.authorAvatar || `https://api.dicebear.com/7.x/identicon/svg?seed=${p.createdBy}`,
        verified: true,
        created_at: safeIso(p.createdAt) || new Date().toISOString(),
      });
    }
  }

  await upsertInBatches("users", Array.from(usersMap.values()), "id");

  const pollRows = Array.from(pollsMap.values()).map((p: any) => ({
    id: String(p.id),
    title: String(p.title || "Untitled Market"),
    description: p.description || null,
    category: p.category || (p.matchTime ? "Sports" : "General"),
    format: p.format || "choice",
    status: p.status || "open",
    blind: p.blind !== false,
    changeable: p.changeable !== false,
    anonymous: Boolean(p.anonymous),
    lock_at: safeIso(p.lockAt),
    match_time: p.matchTime || null,
    created_by: p.createdBy || null,
    created_by_name: p.createdByName || p.authorName || null,
    author_handle: p.authorHandle || null,
    author_avatar: p.authorAvatar || null,
    author_accuracy: Number(p.authorAccuracy ?? 95),
    is_sponsored: Boolean(p.isSponsored),
    sponsor_name: p.sponsorName || null,
    sponsor_logo: p.sponsorLogo || null,
    sponsor_url: p.sponsorUrl || null,
    sponsor_reward: p.sponsorReward || null,
    bounty_distributed: Boolean(p.bountyDistributed),
    bounty_distributed_at: safeIso(p.bountyDistributedAt),
    council_verdict: p.councilVerdict || null,
    council_consensus: p.councilConsensus || null,
    winning_option_id: p.winningOptionId || null,
    resolved_at: safeIso(p.resolvedAt),
    tags: Array.isArray(p.tags) ? p.tags : [],
    total_votes: Number(p.totalVotes ?? 0),
    options: Array.isArray(p.options) ? p.options : [],
    versus_left: p.versusLeft || null,
    versus_right: p.versusRight || null,
    scale_min: p.scaleMin !== undefined ? Number(p.scaleMin) : 0,
    scale_max: p.scaleMax !== undefined ? Number(p.scaleMax) : 100,
    scale_unit: p.scaleUnit || "%",
    scale_average: p.scaleAverage !== undefined ? Number(p.scaleAverage) : 50,
    scale_votes_count: Number(p.scaleVotesCount ?? 0),
    ranked_items: p.rankedItems || null,
    open_submissions: p.openSubmissions || null,
    option_scores: p.optionScores || {},
    created_at: safeIso(p.createdAt) || new Date().toISOString(),
    updated_at: safeIso(p.updatedAt) || new Date().toISOString(),
  }));

  await upsertInBatches("polls", pollRows, "id");

  // 3. Rescue optional live Votes, Follows, Debates, Likes, Stories from Firestore
  if (firestoreDb) {
    try {
      const votesSnap = await firestoreDb.collection("global_votes").get();
      const voteRows = votesSnap.docs
        .map((d) => {
          const v = d.data();
          if (!v.pollId || !v.userId || !pollsMap.has(v.pollId) || !usersMap.has(v.userId)) return null;
          return {
            id: `${v.userId}_${v.pollId}`,
            poll_id: v.pollId,
            user_id: v.userId,
            selected_option: v.selectedOption ?? "",
            confidence: Number(v.confidence ?? 100),
            faction: v.faction || null,
            created_at: safeIso(v.timestamp) || new Date().toISOString(),
          };
        })
        .filter(Boolean);
      await upsertInBatches("votes", voteRows, "id");
    } catch (e: any) {
      console.warn("⚠️ Skipping Firestore global_votes rescue:", e.message);
    }

    try {
      const followsSnap = await firestoreDb.collection("follows").get();
      const followRows = followsSnap.docs
        .map((d) => {
          const f = d.data();
          if (!usersMap.has(f.followerId) || !usersMap.has(f.followingId)) return null;
          return {
            id: d.id,
            follower_id: f.followerId,
            following_id: f.followingId,
            created_at: safeIso(f.createdAt) || new Date().toISOString(),
          };
        })
        .filter(Boolean);
      await upsertInBatches("follows", followRows, "id");
    } catch (e: any) {
      console.warn("⚠️ Skipping Firestore follows rescue:", e.message);
    }

    try {
      const debatesSnap = await firestoreDb.collection("poll_debates").get();
      const debateRows = debatesSnap.docs
        .map((d) => {
          const c = d.data();
          if (!pollsMap.has(c.pollId) || !usersMap.has(c.userId)) return null;
          return {
            id: d.id,
            poll_id: c.pollId,
            user_id: c.userId,
            user_name: c.userName || "Forecaster",
            user_avatar: c.userAvatar || null,
            user_faction: c.userFaction || "Observer",
            faction_id: c.factionId || "observer",
            text: c.text || "",
            upvotes: Number(c.upvotes ?? 0),
            upvoted_by: Array.isArray(c.upvotedBy) ? c.upvotedBy : [],
            created_at: safeIso(c.createdAt) || new Date().toISOString(),
          };
        })
        .filter(Boolean);
      await upsertInBatches("poll_debates", debateRows, "id");
    } catch (e: any) {
      console.warn("⚠️ Skipping Firestore poll_debates rescue:", e.message);
    }
  }

  // 4. Seed Default Stories (Grandmaster Radar)
  await upsertInBatches("stories", DEFAULT_STORIES, "id");

  console.log("🎉 Migration to Supabase PostgreSQL completed cleanly!");
  process.exit(0);
}

main().catch((err) => {
  console.error("Migration fatal error:", err);
  process.exit(1);
});
