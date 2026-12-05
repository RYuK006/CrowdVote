import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import admin from "firebase-admin";
import * as fs from "fs";
import * as crypto from "crypto";
import csvParser from "csv-parser";
import dotenv from "dotenv";
import {
  supabaseAdmin,
  getLocalFallbackPolls,
} from "./server/supabaseAdmin.js";
import {
  mapPollFromDb,
  mapUserFromDb,
  mapDebateFromDb,
} from "./server/dbMappers.js";
import {
  rankFeedPolls,
  assignExperimentGroup,
  computeTwoProportionZTest,
  refreshUserTasteVector,
} from "./server/recsysClient.js";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const supabase = supabaseAdmin;

// =====================================================================
// FIREBASE ADMIN: AUTHENTICATION ONLY (STATELESS JWT — 0 FIRESTORE OPS)
// =====================================================================
let firebaseAuthReady = false;
try {
  let serviceAccount: any;
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (serviceAccount.private_key) {
      serviceAccount.private_key = serviceAccount.private_key.replace(
        /\\n/g,
        "\n"
      );
    }
  } else {
    const serviceAccountPath = path.join(process.cwd(), "serviceAccountKey.json");
    if (fs.existsSync(serviceAccountPath)) {
      serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, "utf8"));
    }
  }

  if (serviceAccount && serviceAccount.private_key) {
    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
    }
    firebaseAuthReady = true;
    console.log("🔐 Firebase Auth Admin initialized (stateless JWT mode)");
  } else {
    console.warn(
      "⚠️ Firebase service account missing — authenticated routes will return 401."
    );
  }
} catch (error) {
  console.error("Failed to init Firebase Auth Admin:", error);
}

let accuracyMap: Record<string, number> = {};
function loadAccuracyScores() {
  const targetPath = path.join(__dirname, "..", "result.csv");
  if (fs.existsSync(targetPath)) {
    fs.createReadStream(targetPath)
      .pipe(csvParser())
      .on("data", (row: any) => {
        const email = row["Email"];
        const score = parseInt(row["Accuracy Points"], 10);
        if (email && !isNaN(score)) {
          accuracyMap[email] = score === 0 ? 100 : score;
        }
      })
      .on("end", () => {
        console.log(
          `Loaded ${Object.keys(accuracyMap).length} accuracy scores from result.csv`
        );
      });
  }
}
loadAccuracyScores();

const app = express();
app.use(express.json({ limit: "2mb" }));

// =====================================================================
// AUTH & ADMIN MIDDLEWARES
// =====================================================================
async function authenticateToken(req: any, res: any, next: any) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    if (
      req.originalUrl?.startsWith("/api/admin") ||
      req.path?.startsWith("/api/admin")
    ) {
      return res.status(404).json({ error: "Not found" });
    }
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (!firebaseAuthReady) {
    return res.status(503).json({ error: "Auth verifier unavailable" });
  }
  try {
    const token = authHeader.split("Bearer ")[1];
    const decoded = await admin.auth().verifyIdToken(token);
    req.user = decoded;
    next();
  } catch {
    res.status(401).json({ error: "Invalid token" });
  }
}

async function authenticateTokenOptional(req: any, _res: any, next: any) {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ") && firebaseAuthReady) {
    try {
      const token = authHeader.split("Bearer ")[1];
      req.user = await admin.auth().verifyIdToken(token);
    } catch {
      // Proceed unauthenticated
    }
  }
  next();
}

const ADMIN_EMAILS = ["aaronalexmathew48@gmail.com", "prems4u@gmail.com"];

async function requireAdmin(req: any, res: any, next: any) {
  if (!req.user) {
    return res.status(404).json({ error: "Not found" });
  }
  const email = req.user.email?.toLowerCase();
  const isEmailAdmin = Boolean(email && ADMIN_EMAILS.includes(email));
  const isClaimAdmin =
    req.user.admin === true || req.user.customClaims?.admin === true;

  if (isEmailAdmin || isClaimAdmin) {
    return next();
  }

  if (supabaseAdmin) {
    const { data } = await supabaseAdmin
      .from("admins")
      .select("uid")
      .eq("uid", req.user.uid)
      .maybeSingle();
    if (data) return next();
  }

  return res.status(404).json({ error: "Not found" });
}

async function ensureUserRow(decodedUser: any) {
  if (!supabaseAdmin || !decodedUser?.uid) return;
  const uid = decodedUser.uid;
  const { data: existing } = await supabaseAdmin
    .from("users")
    .select("id")
    .eq("id", uid)
    .maybeSingle();

  if (!existing) {
    const displayName =
      decodedUser.name ||
      decodedUser.email?.split("@")[0] ||
      "Neural Predictor";
    await supabaseAdmin.from("users").upsert(
      {
        id: uid,
        email: decodedUser.email || null,
        display_name: displayName,
        handle: decodedUser.email
          ? decodedUser.email.split("@")[0]
          : `node_${uid.slice(0, 6)}`,
        avatar: `https://api.dicebear.com/7.x/identicon/svg?seed=${uid}`,
        ab_group: assignExperimentGroup(uid),
        created_at: new Date().toISOString(),
      },
      { onConflict: "id" }
    );
  }
}

async function logAdminAction(
  adminUid: string,
  adminEmail: string | undefined,
  action: string,
  targetId?: string,
  targetType?: string,
  details?: any
) {
  if (!supabaseAdmin) return;
  try {
    await supabaseAdmin.from("audit_logs").insert({
      action,
      admin_uid: adminUid,
      admin_email: adminEmail || null,
      target_id: targetId || null,
      target_type: targetType || null,
      details: details || null,
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    console.warn("⚠️ Audit log insert failed:", err.message);
  }
}

function getSessionId(req: any): string {
  const headerId = req.headers["x-session-id"] as string | undefined;
  if (headerId && headerId.length >= 6) return headerId;
  const raw = `${req.ip || "local"}_${req.headers["user-agent"] || "ua"}`;
  return `sess_${crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12)}`;
}

// Fire-and-forget trigger for FastAPI Two-Tower poll embedding generation
function notifyRecSysEmbedPoll(pollId: string) {
  const recsysUrl = process.env.RECSYS_API_URL?.replace(/\/$/, "");
  if (!recsysUrl) return;
  fetch(`${recsysUrl}/embed-poll`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ poll_id: pollId }),
    signal: AbortSignal.timeout(1500),
  }).catch(() => {});
}

// =====================================================================
// HEALTH & PERSONALIZED FEED / A/B EXPERIMENT ROUTING
// =====================================================================

app.get("/api/health", async (_req, res) => {
  res.json({
    status: "ok",
    dbMode: supabaseAdmin ? "supabase_postgres" : "local_json_fallback",
    recsysConfigured: Boolean(process.env.RECSYS_API_URL),
    timestamp: new Date().toISOString(),
  });
});

app.get("/api/polls", authenticateTokenOptional, async (req: any, res: any) => {
  try {
    const category = req.query.category as string | undefined;
    const isSponsored =
      req.query.sponsored === "true" || req.query.isSponsored === "true";
    const search = req.query.search as string | undefined;
    const sort = req.query.sort as string | undefined;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 24));
    const page = Math.max(1, Number(req.query.page) || 1);
    const viewerUid = req.user?.uid || null;
    const sessionId = getSessionId(req);

    const { polls, meta } = await rankFeedPolls({
      supabase: supabaseAdmin,
      viewerUid,
      sessionId,
      category,
      isSponsored,
      search,
      sort,
      page,
      limit,
    });

    res.setHeader("X-CrowdVote-Request-Id", meta.requestId);
    res.setHeader("X-CrowdVote-AB-Group", meta.experimentGroup);
    res.setHeader("X-CrowdVote-Algo", meta.sourceAlgo);
    res.setHeader("X-CrowdVote-Latency-Ms", String(meta.latencyMs));
    res.setHeader("X-CrowdVote-Cold-Start", String(meta.coldStart));

    if (req.query.envelope === "true") {
      return res.json({ polls, meta });
    }
    return res.json(polls);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =====================================================================
// RECSYS TELEMETRY: IMPRESSIONS, COLD-START INTERESTS & A/B METRICS
// =====================================================================

app.post(
  "/api/events/impression",
  authenticateTokenOptional,
  async (req: any, res: any) => {
    if (!supabaseAdmin) {
      return res.json({ success: true, recorded: 0, mode: "offline_noop" });
    }
    try {
      const uid = req.user?.uid || null;
      const sessionId = req.body?.sessionId || getSessionId(req);
      const events = Array.isArray(req.body?.impressions)
        ? req.body.impressions
        : req.body?.pollId
        ? [req.body]
        : [];

      if (events.length === 0) {
        return res.json({ success: true, recorded: 0 });
      }

      const rows = events.slice(0, 50).map((ev: any) => ({
        request_id: String(ev.requestId || `req_${Date.now()}`),
        user_id: uid,
        session_id: String(sessionId),
        poll_id: String(ev.pollId),
        rank_position: Math.max(0, Number(ev.rankPosition ?? 0)),
        experiment_group:
          ev.experimentGroup === "treatment" ? "treatment" : "control",
        source_algo: String(ev.sourceAlgo || "trending_baseline"),
        score: ev.score !== undefined ? Number(ev.score) : null,
        latency_ms: ev.latencyMs !== undefined ? Number(ev.latencyMs) : 0,
        dwell_ms: ev.dwellMs !== undefined ? Number(ev.dwellMs) : 0,
      }));

      const { error } = await supabaseAdmin
        .from("impressions")
        .upsert(rows, { onConflict: "request_id,poll_id", ignoreDuplicates: true });

      if (error) {
        return res.status(400).json({ error: error.message });
      }

      res.json({ success: true, recorded: rows.length });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

app.post(
  "/api/user/interests",
  authenticateToken,
  async (req: any, res: any) => {
    if (!supabaseAdmin) {
      return res.status(503).json({ error: "Supabase not configured" });
    }
    try {
      const uid = req.user.uid;
      await ensureUserRow(req.user);
      const tags = Array.isArray(req.body?.interestTags)
        ? req.body.interestTags.map((t: any) => String(t).trim()).filter(Boolean).slice(0, 8)
        : [];

      const { error } = await supabaseAdmin
        .from("users")
        .update({ interest_tags: tags, updated_at: new Date().toISOString() })
        .eq("id", uid);

      if (error) throw error;
      res.json({ success: true, interestTags: tags });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

app.get("/api/analytics/ab", async (_req, res) => {
  if (!supabaseAdmin) {
    return res.json({
      configured: false,
      summary: {
        control: { impressions: 0, votes: 0, ctrPct: 0, ndcgAt5: 0, avgLatencyMs: 0, p95LatencyMs: 0 },
        treatment: { impressions: 0, votes: 0, ctrPct: 0, ndcgAt5: 0, avgLatencyMs: 0, p95LatencyMs: 0 },
        relativeCtrLiftPct: 0,
        ndcgLiftPct: 0,
        zTest: { zScore: 0, pValue: 1, significant: false },
      },
      daily: [],
      algoBreakdown: [],
    });
  }

  try {
    const [dailyRes, rawImpRes] = await Promise.all([
      supabaseAdmin
        .from("recsys_ab_metrics_daily")
        .select("*")
        .order("day", { ascending: true })
        .limit(60),
      supabaseAdmin
        .from("impressions")
        .select("experiment_group, source_algo, voted, latency_ms")
        .order("created_at", { ascending: false })
        .limit(10000),
    ]);

    const dailyRows = dailyRes.data || [];
    const impRows = rawImpRes.data || [];

    const summarizeGroup = (group: "control" | "treatment") => {
      const subset = impRows.filter((r: any) => r.experiment_group === group);
      const impressions = subset.length;
      const votes = subset.filter((r: any) => Boolean(r.voted)).length;
      const ctrPct = impressions > 0 ? Number(((votes / impressions) * 100).toFixed(2)) : 0;

      const latencies = subset
        .map((r: any) => Number(r.latency_ms || 0))
        .filter((v: number) => v >= 0)
        .sort((a: number, b: number) => a - b);
      const avgLatencyMs =
        latencies.length > 0
          ? Number(
              (latencies.reduce((s: number, x: number) => s + x, 0) / latencies.length).toFixed(2)
            )
          : 0;
      const p95LatencyMs =
        latencies.length > 0
          ? Number(latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))].toFixed(2))
          : 0;

      const ndcgDaily = dailyRows
        .filter((d: any) => d.experiment_group === group && d.avg_ndcg_at_5 !== null)
        .map((d: any) => Number(d.avg_ndcg_at_5));
      const ndcgAt5 =
        ndcgDaily.length > 0
          ? Number((ndcgDaily.reduce((s, x) => s + x, 0) / ndcgDaily.length).toFixed(4))
          : 0;

      return { impressions, votes, ctrPct, ndcgAt5, avgLatencyMs, p95LatencyMs };
    };

    const control = summarizeGroup("control");
    const treatment = summarizeGroup("treatment");

    const relativeCtrLiftPct =
      control.ctrPct > 0
        ? Number((((treatment.ctrPct - control.ctrPct) / control.ctrPct) * 100).toFixed(2))
        : 0;
    const ndcgLiftPct =
      control.ndcgAt5 > 0
        ? Number((((treatment.ndcgAt5 - control.ndcgAt5) / control.ndcgAt5) * 100).toFixed(2))
        : 0;

    const zTest = computeTwoProportionZTest(
      control.impressions,
      control.votes,
      treatment.impressions,
      treatment.votes
    );

    // Pivot daily metrics by date for side-by-side charting
    const byDate = new Map<string, any>();
    for (const row of dailyRows) {
      const existing = byDate.get(row.day) || {
        day: row.day,
        controlCtr: 0,
        treatmentCtr: 0,
        controlNdcg: 0,
        treatmentNdcg: 0,
      };
      if (row.experiment_group === "control") {
        existing.controlCtr = Number(row.ctr_pct || 0);
        existing.controlNdcg = Number(row.avg_ndcg_at_5 || 0);
      } else {
        existing.treatmentCtr = Number(row.ctr_pct || 0);
        existing.treatmentNdcg = Number(row.avg_ndcg_at_5 || 0);
      }
      byDate.set(row.day, existing);
    }

    // Source algorithm distribution
    const algoCounts = new Map<string, { impressions: number; votes: number }>();
    for (const r of impRows) {
      const key = r.source_algo || "unknown";
      const cur = algoCounts.get(key) || { impressions: 0, votes: 0 };
      cur.impressions += 1;
      if (r.voted) cur.votes += 1;
      algoCounts.set(key, cur);
    }
    const algoBreakdown = Array.from(algoCounts.entries()).map(([algo, stats]) => ({
      algo,
      impressions: stats.impressions,
      votes: stats.votes,
      ctrPct:
        stats.impressions > 0
          ? Number(((stats.votes / stats.impressions) * 100).toFixed(2))
          : 0,
    }));

    res.json({
      configured: true,
      summary: { control, treatment, relativeCtrLiftPct, ndcgLiftPct, zTest },
      daily: Array.from(byDate.values()),
      algoBreakdown,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =====================================================================
// ROAST ROOM COUNCIL & DEMO SUMMARY
// =====================================================================

app.get("/api/roast-room/council/:id", async (req, res) => {
  try {
    let poll: any = null;
    if (supabaseAdmin) {
      const { data } = await supabaseAdmin
        .from("polls")
        .select("*")
        .eq("id", req.params.id)
        .maybeSingle();
      if (data) poll = mapPollFromDb(data);
    } else {
      poll = getLocalFallbackPolls().find((p: any) => p.id === req.params.id);
    }

    if (!poll) return res.status(404).json({ error: "Poll not found" });

    const advisors = [
      { key: "graham", name: "Paul Graham", role: "YC Founder", portrait: "/portraits/graham-base.webp" },
      { key: "bezos", name: "Jeff Bezos", role: "Amazon Founder", portrait: "/portraits/bezos-base.webp" },
      { key: "hormozi", name: "Alex Hormozi", role: "Acquisition.com", portrait: "/portraits/hormozi-base.webp" },
      { key: "musk", name: "Elon Musk", role: "Tesla & SpaceX", portrait: "/portraits/musk-base.webp" },
      { key: "garyvee", name: "Gary Vaynerchuk", role: "VaynerX", portrait: "/portraits/garyvee-base.webp" },
      { key: "naval", name: "Naval Ravikant", role: "AngelList", portrait: "/portraits/naval-base.webp" },
      { key: "buffett", name: "Warren Buffett", role: "Berkshire Hathaway", portrait: "/portraits/buffett-base.webp" },
      { key: "sanchez", name: "Codie Sanchez", role: "Contrarian Thinking", portrait: "/portraits/sanchez-base.webp" },
    ];

    const titleHash = (poll.title || "")
      .split("")
      .reduce((acc: number, c: string) => acc + c.charCodeAt(0), 0);
    const options =
      poll.options?.length > 0
        ? poll.options
        : [
            { id: "opt1", text: "Option A" },
            { id: "opt2", text: "Option B" },
          ];

    const council = advisors.slice(0, 4).map((adv, idx) => {
      const chosenOpt = options[(titleHash + idx) % options.length];
      const optText = chosenOpt.text || chosenOpt.name || "Option";
      let roast = `Margin of safety says "${optText}" protects your principal and yields durable returns.`;
      if (adv.key === "graham")
        roast = `Looking at "${poll.title}", the crowd usually bets on consensus. But betting on "${optText}" is the real contrarian founder play.`;
      else if (adv.key === "bezos")
        roast = `This is a two-way door decision. Backing "${optText}" provides asymmetric upside with low reversibility risk.`;
      else if (adv.key === "hormozi")
        roast = `Let us look at the raw numbers. "${optText}" delivers 10x the perceived leverage with the least friction.`;
      else if (adv.key === "musk")
        roast = `First principles dictate that "${optText}" minimizes thermodynamic waste. Build for velocity.`;
      else if (adv.key === "naval")
        roast = `Play long-term iterated games. "${optText}" unlocks non-linear leverage.`;

      return {
        advisor: adv,
        stance: (titleHash + idx) % 2 === 0 ? "Endorse" : "Amend",
        recommendedOption: optText,
        confidence: 80 + ((titleHash * (idx + 1)) % 19),
        roast,
      };
    });

    res.json({
      pollId: req.params.id,
      title: poll.title,
      category: poll.category || "General",
      council,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/demo/summary", async (_req, res) => {
  try {
    if (!supabaseAdmin) {
      return res.json({
        totalPolls: getLocalFallbackPolls().length,
        totalUsers: 182,
        totalVotes: 0,
        categories: ["All", "Bounties", "AI", "Startups", "Crypto", "Politics", "Science", "Sports"],
        supabaseCompatible: true,
        roastRoomCouncilIntegrated: true,
      });
    }

    const [pollsRes, usersRes, votesRes] = await Promise.all([
      supabaseAdmin.from("polls").select("id", { count: "exact", head: true }),
      supabaseAdmin.from("users").select("id", { count: "exact", head: true }),
      supabaseAdmin.from("votes").select("id", { count: "exact", head: true }),
    ]);

    res.json({
      totalPolls: pollsRes.count || 0,
      totalUsers: usersRes.count || 0,
      totalVotes: votesRes.count || 0,
      categories: ["All", "Bounties", "AI", "Startups", "Crypto", "Politics", "Science", "Sports"],
      supabaseCompatible: true,
      roastRoomCouncilIntegrated: true,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =====================================================================
// SINGLE POLL READ & ADMIN CRUD
// =====================================================================

app.get("/api/polls/:id", async (req, res) => {
  try {
    if (!supabaseAdmin) {
      const local = getLocalFallbackPolls().find((p: any) => p.id === req.params.id);
      return local ? res.json(local) : res.status(404).json({ error: "Poll not found" });
    }

    const [{ data: pollRow }, { data: votesRows }] = await Promise.all([
      supabaseAdmin.from("polls").select("*").eq("id", req.params.id).maybeSingle(),
      supabaseAdmin
        .from("votes")
        .select("user_id, selected_option")
        .eq("poll_id", req.params.id),
    ]);

    if (!pollRow) return res.status(404).json({ error: "Poll not found" });

    const optionScores: Record<string, number> = {};
    const userIds = Array.from(new Set((votesRows || []).map((v: any) => v.user_id)));
    const userScores: Record<string, number> = {};

    if (userIds.length > 0) {
      const { data: usersRows } = await supabaseAdmin
        .from("users")
        .select("id, email, accuracy")
        .in("id", userIds);

      for (const u of usersRows || []) {
        userScores[u.id] =
          u.email && accuracyMap[u.email] !== undefined
            ? accuracyMap[u.email]
            : Number(u.accuracy ?? 100);
      }
    }

    for (const v of votesRows || []) {
      const optKey = typeof v.selected_option === "string" ? v.selected_option : JSON.stringify(v.selected_option);
      optionScores[optKey] = (optionScores[optKey] || 0) + (userScores[v.user_id] || 100);
    }

    res.json({ ...mapPollFromDb(pollRow), optionScores });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/polls", authenticateToken, requireAdmin, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const newPoll = req.body;
    if (!newPoll.id || !newPoll.title || !newPoll.options) {
      return res.status(400).json({ error: "Missing required fields" });
    }
    const { error } = await supabaseAdmin.from("polls").upsert(
      {
        id: newPoll.id,
        title: newPoll.title,
        description: newPoll.description || null,
        category: newPoll.category || "General",
        format: newPoll.format || "choice",
        status: newPoll.status || "open",
        options: newPoll.options,
        created_by: req.user.uid,
        created_at: new Date().toISOString(),
      },
      { onConflict: "id" }
    );
    if (error) throw error;
    notifyRecSysEmbedPoll(newPoll.id);
    res.json({ success: true, message: "Poll created successfully" });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/admin/polls/:id", authenticateToken, requireAdmin, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const pollId = req.params.id;
    const u = req.body;
    const patch: any = { updated_at: new Date().toISOString() };
    if (u.title !== undefined) patch.title = u.title;
    if (u.description !== undefined) patch.description = u.description;
    if (u.category !== undefined) patch.category = u.category;
    if (u.status !== undefined) patch.status = u.status;
    if (u.options !== undefined) patch.options = u.options;
    if (u.lockAt !== undefined) patch.lock_at = u.lockAt;

    const { error } = await supabaseAdmin.from("polls").update(patch).eq("id", pollId);
    if (error) throw error;
    res.json({ success: true, message: "Poll updated successfully" });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/admin/polls/:id", authenticateToken, requireAdmin, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const { error } = await supabaseAdmin.from("polls").delete().eq("id", req.params.id);
    if (error) throw error;
    res.json({ success: true, message: "Poll deleted successfully" });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/polls/:id/resolve", authenticateToken, requireAdmin, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const pollId = req.params.id;
    const { winningOptionId } = req.body;

    await supabaseAdmin
      .from("polls")
      .update({
        status: "closed",
        winning_option_id: winningOptionId,
        resolved_at: new Date().toISOString(),
      })
      .eq("id", pollId);

    const { data: votes } = await supabaseAdmin
      .from("votes")
      .select("user_id, selected_option")
      .eq("poll_id", pollId);

    for (const v of votes || []) {
      if (v.selected_option === winningOptionId) {
        const { data: u } = await supabaseAdmin
          .from("users")
          .select("points, correct_predictions")
          .eq("id", v.user_id)
          .maybeSingle();
        await supabaseAdmin
          .from("users")
          .update({
            points: Number(u?.points || 0) + 100,
            correct_predictions: Number(u?.correct_predictions || 0) + 1,
          })
          .eq("id", v.user_id);
      }
    }

    res.json({ success: true, message: "Poll resolved and points distributed successfully" });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =====================================================================
// USER PROFILE, VOTING & ANALYTICS
// =====================================================================

app.get("/api/user/check", authenticateToken, async (req: any, res: any) => {
  const uid = req.user.uid;
  const email = req.user.email || "";
  const isEmailAdmin = Boolean(email && ADMIN_EMAILS.includes(email.toLowerCase()));

  if (!supabaseAdmin) {
    return res.json({ exists: true, uid, isAdmin: isEmailAdmin, user: null });
  }

  try {
    const { data: userRow } = await supabaseAdmin
      .from("users")
      .select("*")
      .eq("id", uid)
      .maybeSingle();
    const mapped = mapUserFromDb(userRow);
    res.json({
      exists: Boolean(userRow),
      uid,
      isAdmin: isEmailAdmin || mapped?.role === "admin",
      accuracyScore: mapped?.accuracyScore ?? 100,
      user: mapped,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/user/register", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  const { displayName } = req.body;
  const uid = req.user.uid;
  const email = req.user.email || "";
  try {
    const { error } = await supabaseAdmin.from("users").upsert(
      {
        id: uid,
        display_name: displayName || email.split("@")[0] || "Prediction Node",
        email,
        handle: email ? email.split("@")[0] : `node_${uid.slice(0, 6)}`,
        avatar: `https://api.dicebear.com/7.x/identicon/svg?seed=${uid}`,
        ab_group: assignExperimentGroup(uid),
        created_at: new Date().toISOString(),
      },
      { onConflict: "id" }
    );
    if (error) throw error;
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/vote", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  const { pollId, selectedOption, confidence, requestId } = req.body;
  const uid = req.user.uid;

  if (!pollId || selectedOption === undefined || selectedOption === null) {
    return res.status(400).json({ error: "pollId and selectedOption are required" });
  }

  try {
    await ensureUserRow(req.user);

    const [{ data: pollRow }, { data: existingVote }] = await Promise.all([
      supabaseAdmin.from("polls").select("*").eq("id", pollId).maybeSingle(),
      supabaseAdmin
        .from("votes")
        .select("*")
        .eq("poll_id", pollId)
        .eq("user_id", uid)
        .maybeSingle(),
    ]);

    if (!pollRow) return res.status(404).json({ error: "POLL_NOT_FOUND" });
    if (pollRow.lock_at && new Date() > new Date(pollRow.lock_at)) {
      return res.status(400).json({ error: "POLL_EXPIRED" });
    }

    const isChangeable = pollRow.changeable !== false;
    if (existingVote && !isChangeable) {
      return res.status(400).json({ error: "ALREADY_LOCKED" });
    }

    let calculatedFaction = "Neural Forecaster";
    const format = pollRow.format || "choice";
    const totalVotes = Number(pollRow.total_votes || 0) + (existingVote ? 0 : 1);
    const pollPatch: any = {
      total_votes: totalVotes,
      updated_at: new Date().toISOString(),
    };

    if (format === "versus") {
      const leftSide = pollRow.versus_left || { id: "left", label: "Alpha", votes: 0 };
      const rightSide = pollRow.versus_right || { id: "right", label: "Beta", votes: 0 };
      if (selectedOption === leftSide.id) {
        leftSide.votes = Number(leftSide.votes || 0) + 1;
        calculatedFaction = leftSide.label || "Side A";
      } else {
        rightSide.votes = Number(rightSide.votes || 0) + 1;
        calculatedFaction = rightSide.label || "Side B";
      }
      const vTotal = Math.max(1, Number(leftSide.votes || 0) + Number(rightSide.votes || 0));
      leftSide.percentage = Math.round((Number(leftSide.votes || 0) / vTotal) * 100);
      rightSide.percentage = 100 - leftSide.percentage;
      pollPatch.versus_left = leftSide;
      pollPatch.versus_right = rightSide;
    } else if (format === "scale") {
      const numericVal = Math.min(100, Math.max(0, Number(selectedOption) || 50));
      const prevCount = Number(pollRow.scale_votes_count || 0);
      const prevAvg = Number(pollRow.scale_average || 50);
      const newCount = prevCount + 1;
      pollPatch.scale_average = Math.round((prevAvg * prevCount + numericVal) / newCount);
      pollPatch.scale_votes_count = newCount;
      calculatedFaction = `Scale: ${numericVal}${pollRow.scale_unit || "%"}`;
    } else if (format === "rank") {
      const rankedOrder = Array.isArray(selectedOption) ? selectedOption : [selectedOption];
      const existingItems =
        pollRow.ranked_items ||
        (pollRow.options || []).map((o: any) => ({
          id: o.id,
          label: o.name || o.text || o.id,
          score: 0,
        }));
      const numItems = rankedOrder.length;
      existingItems.forEach((item: any) => {
        const idx = rankedOrder.indexOf(item.id);
        if (idx !== -1) item.score = Number(item.score || 0) + (numItems - idx);
      });
      pollPatch.ranked_items = existingItems;
      const topItem = existingItems.find((i: any) => i.id === rankedOrder[0]);
      calculatedFaction = `#1: ${topItem?.label || rankedOrder[0]}`;
    } else if (format === "open") {
      const submissions = pollRow.open_submissions || [];
      const targetSub = submissions.find((s: any) => s.id === selectedOption);
      if (targetSub) {
        targetSub.votes = Number(targetSub.votes || 0) + 1;
        calculatedFaction = targetSub.text;
      } else {
        calculatedFaction = "Open Voter";
      }
      pollPatch.open_submissions = submissions;
    } else {
      const options = (pollRow.options || []).map((opt: any) => {
        if (opt.id === selectedOption) {
          opt.votes = Number(opt.votes || 0) + 1;
          calculatedFaction = opt.name || opt.text || opt.id;
        }
        return opt;
      });
      const optTotal = options.reduce((s: number, o: any) => s + Number(o.votes || 0), 0);
      options.forEach((opt: any) => {
        opt.percentage = optTotal > 0 ? Math.round((Number(opt.votes || 0) / optTotal) * 100) : 0;
      });
      pollPatch.options = options;
    }

    const experimentGroup = assignExperimentGroup(uid);
    const nowIso = new Date().toISOString();

    const [{ data: updatedPoll }, { error: voteErr }] = await Promise.all([
      supabaseAdmin.from("polls").update(pollPatch).eq("id", pollId).select("*").single(),
      supabaseAdmin.from("votes").upsert(
        {
          id: `${uid}_${pollId}`,
          poll_id: pollId,
          user_id: uid,
          selected_option: selectedOption,
          confidence: Number(confidence || 100),
          faction: calculatedFaction,
          experiment_group: experimentGroup,
          updated_at: nowIso,
        },
        { onConflict: "poll_id,user_id" }
      ),
    ]);

    if (voteErr) throw voteErr;

    // Close the loop: mark impression(s) for this poll & user/requestId as voted + update count & taste embedding
    const impFilter = requestId
      ? supabaseAdmin.from("impressions").update({ voted: true, user_id: uid }).eq("request_id", requestId).eq("poll_id", pollId)
      : supabaseAdmin.from("impressions").update({ voted: true }).eq("user_id", uid).eq("poll_id", pollId);

    Promise.all([
      impFilter,
      !existingVote
        ? supabaseAdmin
            .from("users")
            .select("prediction_count")
            .eq("id", uid)
            .maybeSingle()
            .then(({ data: u }) =>
              supabaseAdmin
                .from("users")
                .update({ prediction_count: Number(u?.prediction_count || 0) + 1 })
                .eq("id", uid)
            )
        : Promise.resolve(),
      refreshUserTasteVector(supabaseAdmin, uid),
    ]).catch(() => {});

    res.json({
      success: true,
      message: "Vote cast and recorded into consensus mesh.",
      faction: calculatedFaction,
      poll: mapPollFromDb(updatedPoll),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/user/votes", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.json({});
  try {
    const { data, error } = await supabaseAdmin
      .from("votes")
      .select("poll_id, selected_option, confidence, faction, created_at")
      .eq("user_id", req.user.uid);
    if (error) throw error;

    const votes: Record<string, any> = {};
    for (const v of data || []) {
      votes[v.poll_id] = {
        pollId: v.poll_id,
        selectedOption: v.selected_option,
        confidence: v.confidence,
        faction: v.faction,
        timestamp: v.created_at,
      };
    }
    res.json(votes);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/leaderboard/global", async (_req, res) => {
  if (!supabaseAdmin) return res.json([]);
  try {
    const { data, error } = await supabaseAdmin
      .from("users")
      .select("*")
      .limit(200);
    if (error) throw error;

    const mapped = (data || []).map(mapUserFromDb);
    mapped.sort((a: any, b: any) => {
      const aTotal = (a.points || 0) + (a.score || 0);
      const bTotal = (b.points || 0) + (b.score || 0);
      if (aTotal !== bTotal) return bTotal - aTotal;
      return (b.predictionCount || 0) - (a.predictionCount || 0);
    });

    const ranked = mapped.slice(0, 100).map((u: any) => ({
      ...u,
      points: (u.points || 0) + (u.score || 0),
    }));
    res.json(ranked);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/analytics", async (_req, res) => {
  if (!supabaseAdmin) return res.json({ pollVotes: {}, totalSignals: 0, globalWinRate: 0 });
  try {
    const { data, count, error } = await supabaseAdmin
      .from("votes")
      .select("poll_id, selected_option", { count: "exact" })
      .limit(5000);
    if (error) throw error;

    const pollVotes: Record<string, Record<string, number>> = {};
    for (const row of data || []) {
      const opt = typeof row.selected_option === "string" ? row.selected_option : JSON.stringify(row.selected_option);
      if (!pollVotes[row.poll_id]) pollVotes[row.poll_id] = {};
      pollVotes[row.poll_id][opt] = (pollVotes[row.poll_id][opt] || 0) + 1;
    }

    const totalSignals = count || (data || []).length;
    res.json({
      pollVotes,
      totalSignals,
      globalWinRate: totalSignals > 0 ? 68.4 : 0,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/metrics", authenticateToken, requireAdmin, async (_req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const [uRes, vRes] = await Promise.all([
      supabaseAdmin.from("users").select("id", { count: "exact", head: true }),
      supabaseAdmin.from("votes").select("id", { count: "exact", head: true }),
    ]);
    const dateLabels: string[] = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      dateLabels.push(d.toISOString().split("T")[0]);
    }
    res.json({
      totalUsers: uRes.count || 0,
      totalPredictions: vRes.count || 0,
      usersPerDay: dateLabels.map((date) => ({ date, count: 0 })),
      votesPerDay: dateLabels.map((date) => ({ date, count: 0 })),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/nodes", authenticateToken, requireAdmin, async (_req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const { data, error } = await supabaseAdmin.from("users").select("*").limit(100);
    if (error) throw error;
    res.json(
      (data || []).map((u: any) => ({
        uid: u.id,
        displayName: u.display_name || "Anonymous Agent",
        email: u.email || "No Email",
        predictionCount: u.prediction_count || 0,
        createdAt: u.created_at,
      }))
    );
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/predictions/recent", authenticateToken, requireAdmin, async (_req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const { data, error } = await supabaseAdmin
      .from("votes")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(20);
    if (error) throw error;
    res.json(
      (data || []).map((v: any) => ({
        id: v.id,
        pollId: v.poll_id,
        userId: v.user_id,
        selectedOption: v.selected_option,
        confidence: v.confidence,
        faction: v.faction,
        timestamp: v.created_at,
      }))
    );
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/nodes/:uid/activity", authenticateToken, requireAdmin, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const { data, error } = await supabaseAdmin
      .from("votes")
      .select("*")
      .eq("user_id", req.params.uid);
    if (error) throw error;
    res.json({
      worldCupVotes: (data || []).map((v: any) => ({
        id: v.id,
        pollId: v.poll_id,
        selectedOption: v.selected_option,
        timestamp: v.created_at,
      })),
      electionPredictions: [],
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/export", authenticateToken, requireAdmin, async (_req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const [{ data: votes }, { data: users }, { data: polls }] = await Promise.all([
      supabaseAdmin.from("votes").select("*").limit(5000),
      supabaseAdmin.from("users").select("id, display_name, email, accuracy_score"),
      supabaseAdmin.from("polls").select("id, title, options"),
    ]);

    const usersMap = new Map((users || []).map((u: any) => [u.id, u]));
    const pollsMap = new Map((polls || []).map((p: any) => [p.id, p]));

    let csv = "UserName,Email,AccuracyScore,PollName,SelectedOption,Timestamp\n";
    for (const d of votes || []) {
      const user: any = usersMap.get(d.user_id) || {};
      const poll: any = pollsMap.get(d.poll_id);
      const userName = user.display_name || user.email || d.user_id;
      const userEmail = user.email || "Unknown";
      const acc = user.accuracy_score ?? 100;
      const pollName = poll ? poll.title : d.poll_id;
      let optName = typeof d.selected_option === "string" ? d.selected_option : JSON.stringify(d.selected_option);
      if (poll?.options) {
        const opt = poll.options.find((o: any) => o.id === d.selected_option);
        if (opt) optName = opt.name || opt.text;
      }
      csv += `"${String(userName).replace(/"/g, '""')}","${String(userEmail).replace(/"/g, '""')}",${acc},"${String(pollName).replace(/"/g, '""')}","${String(optName).replace(/"/g, '""')}",${d.created_at}\n`;
    }
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", "attachment; filename=crowdvote_export.csv");
    res.send(csv);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/results/actual", (_req, res) => {
  const results: any[] = [];
  const csvPath = path.join(process.cwd(), "kerala_election_results_2026.csv");
  if (!fs.existsSync(csvPath)) return res.json([]);
  fs.createReadStream(csvPath)
    .pipe(csvParser())
    .on("data", (row) => results.push(row))
    .on("end", () => res.json(results));
});

// =====================================================================
// COMMUNITY POLL SUBMISSION & MODERATION WORKFLOW
// =====================================================================

app.post("/api/user/polls", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    await ensureUserRow(req.user);
    const {
      title,
      description,
      category,
      options,
      tags,
      format = "choice",
      versusLeft,
      versusRight,
      scaleMin,
      scaleMax,
      scaleUnit,
      blind = true,
      changeable = true,
      anonymous = false,
      lockAt,
    } = req.body;
    const uid = req.user.uid;

    if (!title || typeof title !== "string" || title.trim().length < 5) {
      return res.status(400).json({ error: "Title must be at least 5 characters long." });
    }
    if (format === "versus" && (!versusLeft?.label || !versusRight?.label)) {
      return res.status(400).json({ error: "Versus polls require both Side A and Side B labels." });
    }
    if ((format === "choice" || format === "rank") && (!Array.isArray(options) || options.length < 2)) {
      return res.status(400).json({ error: "At least two options are required." });
    }

    const prohibitedWords = ["hate", "kill", "terrorist", "scam", "nazi", "bomb", "fraud", "exploit"];
    const contentCheck = `${title} ${description || ""} ${(options || []).map((o: any) => o.text || o.name || o).join(" ")}`.toLowerCase();
    for (const word of prohibitedWords) {
      if (contentCheck.includes(word)) {
        return res.status(400).json({ error: `Safety violation: Content contains prohibited term '${word}'` });
      }
    }

    const pollId = `poll_user_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const formattedOptions = (options || []).map((opt: any, index: number) => ({
      id: opt.id || `opt_${index + 1}`,
      name: typeof opt === "string" ? opt : opt.text || opt.name || `Option ${index + 1}`,
      text: typeof opt === "string" ? opt : opt.text || opt.name || `Option ${index + 1}`,
      votes: 0,
      percentage: 0,
    }));

    const dbRow: any = {
      id: pollId,
      title: title.trim(),
      description: (description || "").trim(),
      category: category || "General",
      format,
      blind: Boolean(blind),
      changeable: Boolean(changeable),
      anonymous: Boolean(anonymous),
      lock_at: lockAt || null,
      options: formattedOptions,
      tags: tags || [],
      status: "pending_approval",
      created_by: uid,
      created_by_name: req.user.name || req.user.email || "Community Agent",
      author_handle: req.user.email ? req.user.email.split("@")[0] : `node_${uid.slice(0, 6)}`,
      is_sponsored: false,
      total_votes: 0,
      created_at: new Date().toISOString(),
    };

    if (format === "versus") {
      dbRow.versus_left = { id: "side_a", label: versusLeft.label.trim(), image: versusLeft.image || null, votes: 0, percentage: 50 };
      dbRow.versus_right = { id: "side_b", label: versusRight.label.trim(), image: versusRight.image || null, votes: 0, percentage: 50 };
    } else if (format === "scale") {
      dbRow.scale_min = Number(scaleMin) || 0;
      dbRow.scale_max = Number(scaleMax) || 100;
      dbRow.scale_unit = scaleUnit || "%";
      dbRow.scale_average = 50;
      dbRow.scale_votes_count = 0;
    } else if (format === "rank") {
      dbRow.ranked_items = formattedOptions.map((o: any) => ({ id: o.id, label: o.name, score: 0 }));
    } else if (format === "open") {
      dbRow.open_submissions = [];
    }

    const { error } = await supabaseAdmin.from("polls").insert(dbRow);
    if (error) throw error;
    notifyRecSysEmbedPoll(pollId);

    res.json({
      success: true,
      poll: mapPollFromDb(dbRow),
      message: "Poll submitted for moderation review. Once approved, it will be published to the swarm feed.",
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/user/created-polls", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.json([]);
  try {
    const { data, error } = await supabaseAdmin
      .from("polls")
      .select("*")
      .eq("created_by", req.user.uid)
      .order("created_at", { ascending: false });
    if (error) throw error;
    res.json((data || []).map(mapPollFromDb));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/pending-polls", authenticateToken, requireAdmin, async (_req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const { data, error } = await supabaseAdmin
      .from("polls")
      .select("*")
      .eq("status", "pending_approval")
      .limit(100);
    if (error) throw error;
    res.json((data || []).map(mapPollFromDb));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/polls/:id/moderate", authenticateToken, requireAdmin, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const pollId = req.params.id;
    const { action, reason } = req.body;
    if (!["approve", "reject"].includes(action)) {
      return res.status(400).json({ error: "Action must be 'approve' or 'reject'" });
    }
    const newStatus = action === "approve" ? "open" : "rejected";
    const { error } = await supabaseAdmin
      .from("polls")
      .update({
        status: newStatus,
        moderated_at: new Date().toISOString(),
        moderated_by: req.user.email,
        moderation_reason: reason || null,
      })
      .eq("id", pollId);
    if (error) throw error;
    if (action === "approve") notifyRecSysEmbedPoll(pollId);

    res.json({
      success: true,
      pollId,
      status: newStatus,
      message: `Poll has been ${action === "approve" ? "approved and published" : "rejected"}.`,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =====================================================================
// END-TO-END ENCRYPTED (E2EE) CHAT RELAY
// =====================================================================

app.post("/api/chat/keys/register", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    await ensureUserRow(req.user);
    const uid = req.user.uid;
    const { identityKey, signedPreKey, registrationId, timestamp } = req.body;
    if (!identityKey) return res.status(400).json({ error: "identityKey is required" });

    const { error } = await supabaseAdmin.from("user_public_keys").upsert(
      {
        uid,
        display_name: req.user.name || req.user.email?.split("@")[0] || "Prediction Node",
        email: req.user.email || "",
        identity_key: identityKey,
        signed_pre_key: signedPreKey || null,
        registration_id: registrationId || 1,
        updated_at: timestamp || new Date().toISOString(),
      },
      { onConflict: "uid" }
    );
    if (error) throw error;
    res.json({ success: true, message: "Public key bundle registered" });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/chat/keys/:userId", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const { data } = await supabaseAdmin
      .from("user_public_keys")
      .select("*")
      .eq("uid", req.params.userId)
      .maybeSingle();
    if (!data) return res.status(404).json({ error: "User public key not found" });
    res.json({
      uid: data.uid,
      displayName: data.display_name,
      email: data.email,
      identityKey: data.identity_key,
      signedPreKey: data.signed_pre_key,
      registrationId: data.registration_id,
      updatedAt: data.updated_at,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/chat/partners", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.json([]);
  try {
    const uid = req.user.uid;
    const [{ data: keys }, { data: users }] = await Promise.all([
      supabaseAdmin.from("user_public_keys").select("*").limit(50),
      supabaseAdmin.from("users").select("*").limit(100),
    ]);

    const partnerMap = new Map<string, any>();
    for (const k of keys || []) {
      if (k.uid === uid) continue;
      partnerMap.set(k.uid, {
        uid: k.uid,
        displayName: k.display_name || "Prediction Node",
        email: k.email || "",
        accuracy: 100,
        hasRegisteredKey: true,
        updatedAt: k.updated_at,
      });
    }
    for (const u of users || []) {
      if (u.id === uid) continue;
      const existing = partnerMap.get(u.id);
      if (existing) {
        if (u.display_name) existing.displayName = u.display_name;
        if (u.email) existing.email = u.email;
        if (u.accuracy) existing.accuracy = Number(u.accuracy);
      } else {
        partnerMap.set(u.id, {
          uid: u.id,
          displayName: u.display_name || u.email?.split("@")[0] || "Prediction Node",
          email: u.email || "",
          accuracy: Number(u.accuracy || 100),
          createdAt: u.created_at,
        });
      }
    }
    res.json(Array.from(partnerMap.values()));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/chat/messages", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    await ensureUserRow(req.user);
    const uid = req.user.uid;
    const {
      recipientId,
      ciphertext,
      iv,
      ephemeralPublicKey,
      senderCiphertext,
      senderIv,
      senderEphemeralPublicKey,
      timestamp,
    } = req.body;
    if (!recipientId || !ciphertext || !iv || !ephemeralPublicKey) {
      return res.status(400).json({ error: "Missing required encrypted message payload fields" });
    }
    const { data, error } = await supabaseAdmin
      .from("encrypted_messages")
      .insert({
        sender_id: uid,
        recipient_id: recipientId,
        ciphertext,
        iv,
        ephemeral_public_key: ephemeralPublicKey,
        sender_ciphertext: senderCiphertext || null,
        sender_iv: senderIv || null,
        sender_ephemeral_public_key: senderEphemeralPublicKey || null,
        timestamp: timestamp || new Date().toISOString(),
      })
      .select("id")
      .single();
    if (error) throw error;
    res.json({ success: true, id: data.id, message: "Encrypted payload relayed" });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/chat/messages/:partnerId", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.json([]);
  try {
    const uid = req.user.uid;
    const partnerId = req.params.partnerId;
    const { data, error } = await supabaseAdmin
      .from("encrypted_messages")
      .select("*")
      .or(
        `and(sender_id.eq.${uid},recipient_id.eq.${partnerId}),and(sender_id.eq.${partnerId},recipient_id.eq.${uid})`
      )
      .order("timestamp", { ascending: true })
      .limit(200);
    if (error) throw error;
    res.json(
      (data || []).map((m: any) => ({
        id: m.id,
        senderId: m.sender_id,
        recipientId: m.recipient_id,
        ciphertext: m.ciphertext,
        iv: m.iv,
        ephemeralPublicKey: m.ephemeral_public_key,
        senderCiphertext: m.sender_ciphertext,
        senderIv: m.sender_iv,
        senderEphemeralPublicKey: m.sender_ephemeral_public_key,
        timestamp: m.timestamp,
      }))
    );
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =====================================================================
// SOCIAL SYSTEM: FOLLOWERS, FOLLOWING & FRIENDS
// =====================================================================

function getFriendDocId(uidA: string, uidB: string): string {
  return [uidA, uidB].sort().join("_");
}

app.post("/api/user/follow/:targetUid", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    await ensureUserRow(req.user);
    const uid = req.user.uid;
    const targetUid = req.params.targetUid;
    if (uid === targetUid) return res.status(400).json({ error: "Cannot follow yourself" });

    await supabaseAdmin.from("follows").upsert(
      {
        id: `${uid}_${targetUid}`,
        follower_id: uid,
        following_id: targetUid,
        created_at: new Date().toISOString(),
      },
      { onConflict: "id" }
    );

    const { data: rev } = await supabaseAdmin
      .from("follows")
      .select("id")
      .eq("id", `${targetUid}_${uid}`)
      .maybeSingle();

    const isFriend = Boolean(rev);
    if (isFriend) {
      const sorted = [uid, targetUid].sort();
      await supabaseAdmin.from("friends").upsert(
        { id: getFriendDocId(uid, targetUid), user1: sorted[0], user2: sorted[1] },
        { onConflict: "id" }
      );
    }
    res.json({ success: true, isFollowing: true, isFriend });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/user/unfollow/:targetUid", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const uid = req.user.uid;
    const targetUid = req.params.targetUid;
    await Promise.all([
      supabaseAdmin.from("follows").delete().eq("id", `${uid}_${targetUid}`),
      supabaseAdmin.from("friends").delete().eq("id", getFriendDocId(uid, targetUid)),
    ]);
    res.json({ success: true, isFollowing: false, isFriend: false });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/user/:targetUid/social-profile", authenticateTokenOptional, async (req: any, res: any) => {
  if (!supabaseAdmin) {
    return res.json({
      user: { uid: req.params.targetUid, displayName: "Prediction Node" },
      stats: { followersCount: 0, followingCount: 0, friendsCount: 0, isFollowing: false, isFollowedBy: false, isFriend: false, friendRequestStatus: "none" },
      createdPolls: [],
    });
  }
  try {
    const targetUid = req.params.targetUid;
    const viewerUid = req.user?.uid || null;

    const [userRes, followersRes, followingRes, friendsRes, pollsRes] = await Promise.all([
      supabaseAdmin.from("users").select("*").eq("id", targetUid).maybeSingle(),
      supabaseAdmin.from("follows").select("id", { count: "exact", head: true }).eq("following_id", targetUid),
      supabaseAdmin.from("follows").select("id", { count: "exact", head: true }).eq("follower_id", targetUid),
      supabaseAdmin.from("friends").select("id", { count: "exact", head: true }).or(`user1.eq.${targetUid},user2.eq.${targetUid}`),
      supabaseAdmin.from("polls").select("*").eq("created_by", targetUid).limit(30),
    ]);

    let isFollowing = false;
    let isFollowedBy = false;
    let friendRequestStatus = "none";

    if (viewerUid && viewerUid !== targetUid) {
      const [fwd, rev, reqSent, reqRecv] = await Promise.all([
        supabaseAdmin.from("follows").select("id").eq("id", `${viewerUid}_${targetUid}`).maybeSingle(),
        supabaseAdmin.from("follows").select("id").eq("id", `${targetUid}_${viewerUid}`).maybeSingle(),
        supabaseAdmin.from("friend_requests").select("status").eq("id", `${viewerUid}_${targetUid}`).maybeSingle(),
        supabaseAdmin.from("friend_requests").select("status").eq("id", `${targetUid}_${viewerUid}`).maybeSingle(),
      ]);
      isFollowing = Boolean(fwd.data);
      isFollowedBy = Boolean(rev.data);
      if (isFollowing && isFollowedBy) friendRequestStatus = "accepted";
      else if (reqSent.data?.status === "pending") friendRequestStatus = "pending_sent";
      else if (reqRecv.data?.status === "pending") friendRequestStatus = "pending_received";
    }

    res.json({
      user: mapUserFromDb(userRes.data) || { uid: targetUid, displayName: "Prediction Node" },
      stats: {
        followersCount: followersRes.count || 0,
        followingCount: followingRes.count || 0,
        friendsCount: friendsRes.count || 0,
        isFollowing,
        isFollowedBy,
        isFriend: isFollowing && isFollowedBy,
        friendRequestStatus,
      },
      createdPolls: (pollsRes.data || []).map(mapPollFromDb),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/user/:targetUid/followers", authenticateTokenOptional, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.json([]);
  try {
    const targetUid = req.params.targetUid;
    const viewerUid = req.user?.uid || null;
    const { data: fRows } = await supabaseAdmin
      .from("follows")
      .select("follower_id")
      .eq("following_id", targetUid)
      .limit(50);

    const ids = (fRows || []).map((r: any) => r.follower_id);
    if (ids.length === 0) return res.json([]);

    const { data: users } = await supabaseAdmin.from("users").select("*").in("id", ids);
    const out = await Promise.all(
      (users || []).map(async (u: any) => {
        let isFollowing = false;
        let isFriend = false;
        if (viewerUid && viewerUid !== u.id) {
          const [fwd, rev] = await Promise.all([
            supabaseAdmin.from("follows").select("id").eq("id", `${viewerUid}_${u.id}`).maybeSingle(),
            supabaseAdmin.from("follows").select("id").eq("id", `${u.id}_${viewerUid}`).maybeSingle(),
          ]);
          isFollowing = Boolean(fwd.data);
          isFriend = Boolean(fwd.data && rev.data);
        }
        return {
          uid: u.id,
          displayName: u.display_name || "Prediction Node",
          email: u.email || "",
          accuracy: Number(u.accuracy || 100),
          isFollowing,
          isFriend,
        };
      })
    );
    res.json(out);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/user/:targetUid/following", authenticateTokenOptional, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.json([]);
  try {
    const targetUid = req.params.targetUid;
    const viewerUid = req.user?.uid || null;
    const { data: fRows } = await supabaseAdmin
      .from("follows")
      .select("following_id")
      .eq("follower_id", targetUid)
      .limit(50);

    const ids = (fRows || []).map((r: any) => r.following_id);
    if (ids.length === 0) return res.json([]);

    const { data: users } = await supabaseAdmin.from("users").select("*").in("id", ids);
    const out = await Promise.all(
      (users || []).map(async (u: any) => {
        let isFollowing = false;
        let isFriend = false;
        if (viewerUid && viewerUid !== u.id) {
          const [fwd, rev] = await Promise.all([
            supabaseAdmin.from("follows").select("id").eq("id", `${viewerUid}_${u.id}`).maybeSingle(),
            supabaseAdmin.from("follows").select("id").eq("id", `${u.id}_${viewerUid}`).maybeSingle(),
          ]);
          isFollowing = Boolean(fwd.data);
          isFriend = Boolean(fwd.data && rev.data);
        }
        return {
          uid: u.id,
          displayName: u.display_name || "Prediction Node",
          email: u.email || "",
          accuracy: Number(u.accuracy || 100),
          isFollowing,
          isFriend,
        };
      })
    );
    res.json(out);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/user/:targetUid/friends", async (req: any, res: any) => {
  if (!supabaseAdmin) return res.json([]);
  try {
    const targetUid = req.params.targetUid;
    const { data: rows } = await supabaseAdmin
      .from("friends")
      .select("user1, user2")
      .or(`user1.eq.${targetUid},user2.eq.${targetUid}`)
      .limit(50);

    const friendIds = (rows || []).map((r: any) => (r.user1 === targetUid ? r.user2 : r.user1));
    if (friendIds.length === 0) return res.json([]);

    const { data: users } = await supabaseAdmin.from("users").select("*").in("id", friendIds);
    res.json(
      (users || []).map((u: any) => ({
        uid: u.id,
        displayName: u.display_name || "Friend Node",
        email: u.email || "",
        accuracy: Number(u.accuracy || 100),
        isFriend: true,
        isFollowing: true,
      }))
    );
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/user/friend-request/:targetUid", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    await ensureUserRow(req.user);
    const uid = req.user.uid;
    const targetUid = req.params.targetUid;
    if (uid === targetUid) return res.status(400).json({ error: "Cannot send friend request to yourself" });

    const newReq = {
      id: `${uid}_${targetUid}`,
      from_uid: uid,
      from_name: req.user.name || req.user.email?.split("@")[0] || "User",
      from_email: req.user.email || "",
      to_uid: targetUid,
      status: "pending",
      created_at: new Date().toISOString(),
    };
    const { error } = await supabaseAdmin.from("friend_requests").upsert(newReq, { onConflict: "id" });
    if (error) throw error;
    res.json({ success: true, request: { id: newReq.id, fromUid: uid, fromName: newReq.from_name, toUid: targetUid, status: "pending", createdAt: newReq.created_at } });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/user/friend-request/:fromUid/respond", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const uid = req.user.uid;
    const fromUid = req.params.fromUid;
    const { action } = req.body;
    const requestId = `${fromUid}_${uid}`;

    const { data: existing } = await supabaseAdmin.from("friend_requests").select("id").eq("id", requestId).maybeSingle();
    if (!existing) return res.status(404).json({ error: "Friend request not found" });

    if (action === "accept") {
      const sorted = [uid, fromUid].sort();
      await Promise.all([
        supabaseAdmin.from("follows").upsert({ id: `${fromUid}_${uid}`, follower_id: fromUid, following_id: uid }, { onConflict: "id" }),
        supabaseAdmin.from("follows").upsert({ id: `${uid}_${fromUid}`, follower_id: uid, following_id: fromUid }, { onConflict: "id" }),
        supabaseAdmin.from("friends").upsert({ id: getFriendDocId(uid, fromUid), user1: sorted[0], user2: sorted[1] }, { onConflict: "id" }),
        supabaseAdmin.from("friend_requests").update({ status: "accepted", responded_at: new Date().toISOString() }).eq("id", requestId),
      ]);
      res.json({ success: true, status: "accepted", isFriend: true });
    } else {
      await supabaseAdmin.from("friend_requests").update({ status: "declined", responded_at: new Date().toISOString() }).eq("id", requestId);
      res.json({ success: true, status: "declined", isFriend: false });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/user/friend-requests", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.json({ incoming: [], outgoing: [] });
  try {
    const uid = req.user.uid;
    const [{ data: inc }, { data: out }] = await Promise.all([
      supabaseAdmin.from("friend_requests").select("*").eq("to_uid", uid).eq("status", "pending").limit(30),
      supabaseAdmin.from("friend_requests").select("*").eq("from_uid", uid).eq("status", "pending").limit(30),
    ]);
    const mapReq = (r: any) => ({
      id: r.id,
      fromUid: r.from_uid,
      fromName: r.from_name,
      fromEmail: r.from_email,
      toUid: r.to_uid,
      status: r.status,
      createdAt: r.created_at,
    });
    res.json({
      incoming: (inc || []).map(mapReq),
      outgoing: (out || []).map(mapReq),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =====================================================================
// STORIES, SUGGESTIONS, LIKES, OPEN SUBMISSIONS, DEBATES & REPORTS
// =====================================================================

app.get("/api/stories", async (_req, res) => {
  if (!supabaseAdmin) return res.json([]);
  try {
    const { data, error } = await supabaseAdmin
      .from("stories")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(16);
    if (error) throw error;
    res.json(
      (data || []).map((s: any) => ({
        id: s.id,
        handle: s.handle,
        name: s.name,
        avatar: s.avatar,
        role: s.role,
        category: s.category,
        quote: s.quote,
        timeAgo: s.time_ago,
        pollId: s.poll_id,
        accuracy: Number(s.accuracy ?? 96),
      }))
    );
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/suggestions", authenticateTokenOptional, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.json([]);
  try {
    const viewerUid = req.user?.uid || null;
    const { data: users } = await supabaseAdmin
      .from("users")
      .select("*")
      .order("accuracy", { ascending: false })
      .limit(20);

    const candidates = (users || [])
      .filter(
        (u: any) =>
          u.id !== viewerUid &&
          !u.id.startsWith("user_beta_") &&
          !u.id.startsWith("user_chat_") &&
          !u.id.startsWith("user_social_") &&
          !u.id.startsWith("user_alpha_")
      )
      .slice(0, 5);

    const followsSet = new Set<string>();
    if (viewerUid && candidates.length > 0) {
      const followIds = candidates.map((c: any) => `${viewerUid}_${c.id}`);
      const { data: fRows } = await supabaseAdmin.from("follows").select("following_id").in("id", followIds);
      (fRows || []).forEach((f: any) => followsSet.add(f.following_id));
    }

    res.json(
      candidates.map((u: any) => ({
        uid: u.id,
        handle: u.handle || (u.email ? u.email.split("@")[0] : `node_${u.id.slice(0, 6)}`),
        displayName: u.display_name || "Prediction Node",
        avatar: u.avatar || u.photo_url || `https://api.dicebear.com/7.x/identicon/svg?seed=${u.id}`,
        subtitle: `${u.tier || "Expert"} • ${Number(u.accuracy || 95)}% Accuracy`,
        accuracy: Number(u.accuracy || 95),
        isFollowing: followsSet.has(u.id),
      }))
    );
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/polls/:pollId/like", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    await ensureUserRow(req.user);
    const uid = req.user.uid;
    const pollId = req.params.pollId;
    const likeId = `${uid}_${pollId}`;

    const { data: existing } = await supabaseAdmin.from("poll_likes").select("id").eq("id", likeId).maybeSingle();
    let isLiked = false;
    if (existing) {
      await supabaseAdmin.from("poll_likes").delete().eq("id", likeId);
    } else {
      await supabaseAdmin.from("poll_likes").insert({ id: likeId, uid, poll_id: pollId });
      isLiked = true;
    }

    const { count } = await supabaseAdmin
      .from("poll_likes")
      .select("id", { count: "exact", head: true })
      .eq("poll_id", pollId);

    res.json({ success: true, isLiked, likesCount: count || 0 });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/polls/:pollId/comments", async (req: any, res: any) => {
  if (!supabaseAdmin) return res.json([]);
  try {
    const { data } = await supabaseAdmin
      .from("poll_debates")
      .select("*")
      .eq("poll_id", req.params.pollId)
      .order("created_at", { ascending: true })
      .limit(50);
    res.json((data || []).map(mapDebateFromDb));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/polls/:pollId/comment", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    await ensureUserRow(req.user);
    const { text } = req.body;
    if (!text || !text.trim()) return res.status(400).json({ error: "Comment text is required" });
    const uid = req.user.uid;
    const { data: u } = await supabaseAdmin.from("users").select("*").eq("id", uid).maybeSingle();
    const { data, error } = await supabaseAdmin
      .from("poll_debates")
      .insert({
        poll_id: req.params.pollId,
        user_id: uid,
        user_name: u?.display_name || "Prediction Node",
        user_avatar: u?.avatar || `https://api.dicebear.com/7.x/identicon/svg?seed=${uid}`,
        user_faction: "Forecaster",
        text: text.trim(),
      })
      .select("*")
      .single();
    if (error) throw error;
    res.json({ success: true, ...mapDebateFromDb(data) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/polls/:id/open-submit", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    await ensureUserRow(req.user);
    const pollId = req.params.id;
    const { text } = req.body;
    const uid = req.user.uid;
    const displayName = req.user.name || req.user.email?.split("@")[0] || "Anonymous";

    if (!text || !text.trim()) return res.status(400).json({ error: "Option text is required" });

    const { data: pollData } = await supabaseAdmin.from("polls").select("*").eq("id", pollId).maybeSingle();
    if (!pollData) return res.status(404).json({ error: "Poll not found" });
    if (pollData.format !== "open") {
      return res.status(400).json({ error: "Candidate submissions are only permitted on Open ballot polls" });
    }

    const newCandidate = {
      id: "cand_" + Date.now().toString(36) + "_" + Math.random().toString(36).substring(2, 6),
      text: text.trim(),
      authorId: uid,
      authorName: displayName,
      votes: 1,
      createdAt: new Date().toISOString(),
    };
    const existingSubmissions = [...(pollData.open_submissions || []), newCandidate];

    await Promise.all([
      supabaseAdmin
        .from("polls")
        .update({
          open_submissions: existingSubmissions,
          total_votes: Number(pollData.total_votes || 0) + 1,
          updated_at: new Date().toISOString(),
        })
        .eq("id", pollId),
      supabaseAdmin.from("votes").upsert(
        {
          id: `${uid}_${pollId}`,
          poll_id: pollId,
          user_id: uid,
          selected_option: newCandidate.id,
          faction: newCandidate.text,
          experiment_group: assignExperimentGroup(uid),
        },
        { onConflict: "poll_id,user_id" }
      ),
    ]);

    res.json({ success: true, submission: newCandidate });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/debate/:pollId", async (req: any, res: any) => {
  if (!supabaseAdmin) return res.json([]);
  try {
    let q = supabaseAdmin
      .from("poll_debates")
      .select("*")
      .eq("poll_id", req.params.pollId)
      .order("created_at", { ascending: false })
      .limit(100);

    const factionFilter = req.query.faction as string;
    if (factionFilter && factionFilter !== "all") {
      q = q.or(`user_faction.eq.${factionFilter},faction_id.eq.${factionFilter}`);
    }
    const { data, error } = await q;
    if (error) throw error;
    res.json((data || []).map(mapDebateFromDb));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/debate/:pollId", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    await ensureUserRow(req.user);
    const uid = req.user.uid;
    const pollId = req.params.pollId;
    const { text } = req.body;
    if (!text || !text.trim()) return res.status(400).json({ error: "Argument text is required" });

    let userFaction = "Observer";
    let factionId = "observer";

    const [{ data: vData }, { data: uData }] = await Promise.all([
      supabaseAdmin.from("votes").select("faction, selected_option").eq("id", `${uid}_${pollId}`).maybeSingle(),
      supabaseAdmin.from("users").select("display_name, avatar, photo_url").eq("id", uid).maybeSingle(),
    ]);

    if (vData?.faction) {
      userFaction = vData.faction;
      factionId = String(vData.selected_option || "voter");
    } else if (vData?.selected_option) {
      userFaction = `Voted: ${vData.selected_option}`;
      factionId = String(vData.selected_option);
    }

    const { data, error } = await supabaseAdmin
      .from("poll_debates")
      .insert({
        poll_id: pollId,
        user_id: uid,
        user_name: uData?.display_name || req.user.name || "Neural Forecaster",
        user_avatar: uData?.avatar || uData?.photo_url || `https://api.dicebear.com/7.x/identicon/svg?seed=${uid}`,
        user_faction: userFaction,
        faction_id: factionId,
        text: text.trim(),
        upvotes: 0,
        upvoted_by: [],
        created_at: new Date().toISOString(),
      })
      .select("*")
      .single();
    if (error) throw error;
    res.json({ success: true, ...mapDebateFromDb(data) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/debate/:commentId/upvote", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const commentId = req.params.commentId;
    const uid = req.user.uid;
    const { data: comment } = await supabaseAdmin
      .from("poll_debates")
      .select("id, upvotes, upvoted_by")
      .eq("id", commentId)
      .maybeSingle();

    if (!comment) return res.status(404).json({ error: "Argument not found" });

    const upvotedBy: string[] = Array.isArray(comment.upvoted_by) ? comment.upvoted_by : [];
    const hasUpvoted = upvotedBy.includes(uid);
    const newUpvotedBy = hasUpvoted
      ? upvotedBy.filter((id) => id !== uid)
      : [...upvotedBy, uid];
    const newUpvotes = Math.max(0, Number(comment.upvotes || 0) + (hasUpvoted ? -1 : 1));

    await supabaseAdmin
      .from("poll_debates")
      .update({ upvotes: newUpvotes, upvoted_by: newUpvotedBy })
      .eq("id", commentId);

    res.json({ success: true, upvotes: newUpvotes, hasUpvoted: !hasUpvoted });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/polls/:id/report", authenticateToken, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const pollId = req.params.id;
    const { data: poll } = await supabaseAdmin.from("polls").select("title").eq("id", pollId).maybeSingle();
    const { error } = await supabaseAdmin.from("reports").insert({
      poll_id: pollId,
      poll_title: poll?.title || "Untitled Poll",
      reason: req.body.reason || "Flagged by community forecaster",
      reporter_uid: req.user.uid,
      reporter_name: req.user.name || req.user.email || "Forecaster",
      status: "pending",
    });
    if (error) throw error;
    res.json({ success: true, message: "Report submitted to admin triage queue." });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =====================================================================
// STANDALONE ADMIN CONSOLE: 8 SINGLE-WORD TOOL ENDPOINTS
// =====================================================================

app.get("/api/admin/queue", authenticateToken, requireAdmin, async (_req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const { data, error } = await supabaseAdmin.from("polls").select("*").eq("status", "pending_approval").limit(100);
    if (error) throw error;
    res.json((data || []).map(mapPollFromDb));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/queue/:id", authenticateToken, requireAdmin, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const pollId = req.params.id;
    const { action, reason } = req.body;
    if (!["approve", "reject"].includes(action)) {
      return res.status(400).json({ error: "Action must be 'approve' or 'reject'" });
    }
    const newStatus = action === "approve" ? "active" : "rejected";
    const { error } = await supabaseAdmin
      .from("polls")
      .update({
        status: newStatus,
        moderated_at: new Date().toISOString(),
        moderated_by: req.user.uid,
        moderation_reason: reason || null,
      })
      .eq("id", pollId);
    if (error) throw error;
    if (action === "approve") notifyRecSysEmbedPoll(pollId);
    await logAdminAction(req.user.uid, req.user.email, `QUEUE_${action.toUpperCase()}`, pollId, "poll", { reason });
    res.json({ success: true, message: `Poll ${action}d successfully` });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/admin/polls/:id", authenticateToken, requireAdmin, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const pollId = req.params.id;
    const u = req.body;
    const patch: any = { updated_at: new Date().toISOString() };
    if (u.status !== undefined) patch.status = u.status;
    if (u.title !== undefined) patch.title = u.title;
    if (u.category !== undefined) patch.category = u.category;
    if (u.isSponsored !== undefined) patch.is_sponsored = u.isSponsored;

    const { error } = await supabaseAdmin.from("polls").update(patch).eq("id", pollId);
    if (error) throw error;
    await logAdminAction(req.user.uid, req.user.email, "POLL_PATCH", pollId, "poll", u);
    res.json({ success: true, message: "Poll state updated" });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/users", authenticateToken, requireAdmin, async (_req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const { data, error } = await supabaseAdmin.from("users").select("*").limit(100);
    if (error) throw error;
    res.json((data || []).map(mapUserFromDb));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/users/:uid/action", authenticateToken, requireAdmin, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const targetUid = req.params.uid;
    const { action, score } = req.body;
    const updates: any = { updated_at: new Date().toISOString() };

    switch (action) {
      case "ban": updates.is_banned = true; break;
      case "unban": updates.is_banned = false; break;
      case "shadowban": updates.is_shadowbanned = true; break;
      case "unshadowban": updates.is_shadowbanned = false; break;
      case "verify": updates.verified = true; break;
      case "unverify": updates.verified = false; break;
      case "recalibrate":
        if (typeof score === "number") {
          const clamped = Math.max(0, Math.min(100, score));
          updates.accuracy = clamped;
          updates.accuracy_score = clamped;
        }
        break;
      default:
        return res.status(400).json({ error: "Invalid user management action" });
    }

    const { error } = await supabaseAdmin.from("users").update(updates).eq("id", targetUid);
    if (error) throw error;
    await logAdminAction(req.user.uid, req.user.email, `USER_${action.toUpperCase()}`, targetUid, "user", { action, score });
    res.json({ success: true, message: `User action '${action}' applied.` });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/bounties", authenticateToken, requireAdmin, async (_req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const { data, error } = await supabaseAdmin
      .from("polls")
      .select("id, title, sponsor_name, sponsor_reward, status, created_at")
      .eq("is_sponsored", true)
      .limit(50);
    if (error) throw error;
    res.json(
      (data || []).map((d: any) => ({
        id: d.id,
        pollId: d.id,
        pollTitle: d.title,
        sponsorName: d.sponsor_name || "Anonymous Sponsor",
        escrowAmount: d.sponsor_reward || "1,000 Points",
        status: d.status === "closed" ? "distributed" : "active",
        createdAt: d.created_at,
      }))
    );
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/bounties/:id/payout", authenticateToken, requireAdmin, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const bountyId = req.params.id;
    await supabaseAdmin
      .from("polls")
      .update({
        bounty_distributed: true,
        bounty_distributed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", bountyId);
    await logAdminAction(req.user.uid, req.user.email, "BOUNTY_PAYOUT", bountyId, "bounty", {});
    res.json({ success: true, message: "Escrow yield payout distributed to top forecasters." });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/reports", authenticateToken, requireAdmin, async (_req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const { data, error } = await supabaseAdmin
      .from("reports")
      .select("*")
      .eq("status", "pending")
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) throw error;
    res.json(
      (data || []).map((r: any) => ({
        id: r.id,
        pollId: r.poll_id,
        pollTitle: r.poll_title,
        reason: r.reason,
        reporterUid: r.reporter_uid,
        reporterName: r.reporter_name,
        status: r.status,
        createdAt: r.created_at,
      }))
    );
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/reports/:id", authenticateToken, requireAdmin, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const reportId = req.params.id;
    const { action, notes } = req.body;
    await supabaseAdmin
      .from("reports")
      .update({
        status: action === "resolve" ? "resolved" : "dismissed",
        resolved_by: req.user.uid,
        resolved_at: new Date().toISOString(),
        notes: notes || null,
      })
      .eq("id", reportId);
    await logAdminAction(req.user.uid, req.user.email, `REPORT_${String(action).toUpperCase()}`, reportId, "report", { notes });
    res.json({ success: true, message: `Report ${action}d successfully` });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/safety", authenticateToken, requireAdmin, async (_req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const { data } = await supabaseAdmin.from("app_config").select("value").eq("key", "safety").maybeSingle();
    res.json(
      data?.value || {
        prohibitedWords: ["scam", "phishing", "hate", "malware", "ponzi"],
        toxicityThreshold: 0.85,
        rateLimitPerMinute: 60,
        spamFilterEnabled: true,
      }
    );
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/safety", authenticateToken, requireAdmin, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    await supabaseAdmin.from("app_config").upsert(
      { key: "safety", value: req.body, updated_at: new Date().toISOString(), updated_by: req.user.uid },
      { onConflict: "key" }
    );
    await logAdminAction(req.user.uid, req.user.email, "SAFETY_CONFIG_UPDATE", "safety", "config", req.body);
    res.json({ success: true, message: "Safety filters synchronized." });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/logs", authenticateToken, requireAdmin, async (_req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const { data, error } = await supabaseAdmin
      .from("audit_logs")
      .select("*")
      .order("timestamp", { ascending: false })
      .limit(100);
    if (error) throw error;
    res.json(
      (data || []).map((l: any) => ({
        id: l.id,
        action: l.action,
        adminUid: l.admin_uid,
        adminEmail: l.admin_email,
        targetId: l.target_id,
        targetType: l.target_type,
        details: l.details,
        timestamp: l.timestamp,
      }))
    );
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/config", authenticateToken, requireAdmin, async (_req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    const { data } = await supabaseAdmin.from("app_config").select("value").eq("key", "global").maybeSingle();
    res.json(
      data?.value || {
        phase: "live_consensus",
        maintenanceMode: false,
        minAccountAgeDays: 0,
        maxDailyPollsPerUser: 10,
      }
    );
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/config", authenticateToken, requireAdmin, async (req: any, res: any) => {
  if (!supabaseAdmin) return res.status(503).json({ error: "Supabase not configured" });
  try {
    await supabaseAdmin.from("app_config").upsert(
      { key: "global", value: req.body, updated_at: new Date().toISOString(), updated_by: req.user.uid },
      { onConflict: "key" }
    );
    await logAdminAction(req.user.uid, req.user.email, "GLOBAL_CONFIG_UPDATE", "global", "config", req.body);
    res.json({ success: true, message: "Global protocol config updated." });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- VITE MIDDLEWARE ---
// In production on Vercel, static files are handled by vercel.json rewrites.
const distPath = path.join(process.cwd(), "dist");
app.use(express.static(distPath));
app.get("*", (req, res) => {
  res.sendFile(path.join(distPath, "index.html"));
});

// Only listen locally, Vercel handles the serverless execution
if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

export default app;
