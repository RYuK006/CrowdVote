import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  Activity,
  BarChart3,
  Cpu,
  Gauge,
  Layers,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  Zap,
} from "lucide-react";
import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  BarChart,
  Bar,
  Legend,
} from "recharts";
import { Layout } from "./Layout";
import { auth } from "../firebase";
import { cn } from "../lib/utils";

interface GroupMetrics {
  impressions: number;
  votes: number;
  ctrPct: number;
  ndcgAt5: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
}

interface AbTelemetryResponse {
  configured: boolean;
  summary: {
    control: GroupMetrics;
    treatment: GroupMetrics;
    relativeCtrLiftPct: number;
    ndcgLiftPct: number;
    zTest: {
      zScore: number;
      pValue: number;
      significant: boolean;
    };
  };
  daily: Array<{
    day: string;
    controlCtr: number;
    treatmentCtr: number;
    controlNdcg: number;
    treatmentNdcg: number;
  }>;
  algoBreakdown: Array<{
    algo: string;
    impressions: number;
    votes: number;
    ctrPct: number;
  }>;
}

const EMPTY_RESPONSE: AbTelemetryResponse = {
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
};

export function Analytics() {
  const [data, setData] = useState<AbTelemetryResponse>(EMPTY_RESPONSE);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const fetchMetrics = async (isManual = false) => {
    if (isManual) setRefreshing(true);
    try {
      const res = await fetch("/api/analytics/ab");
      if (res.ok) {
        const json = await res.json();
        setData(json);
      }
    } catch (err) {
      console.error("Failed to fetch A/B telemetry:", err);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    fetchMetrics();
  }, []);

  const { control, treatment, relativeCtrLiftPct, ndcgLiftPct, zTest } = data.summary;
  const totalImpressions = control.impressions + treatment.impressions;

  return (
    <Layout user={auth.currentUser}>
      <div className="max-w-[1400px] mx-auto px-3 sm:px-6 lg:px-8 py-6 space-y-6 pb-20">
        {/* 1. Header Banner */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-200/80 dark:border-emerald-500/20 pb-5">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2 text-emerald-600 dark:text-emerald-400 font-mono text-xs font-bold uppercase tracking-widest">
              <Cpu className="w-4 h-4" />
              <span>Closed-Loop ML Evaluation Console</span>
              <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/35 text-[10px]">
                50/50 Online A/B
              </span>
            </div>
            <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-slate-900 dark:text-white">
              Two-Tower RecSys & <span className="text-emerald-500 italic">A/B Telemetry</span>
            </h1>
            <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400 max-w-2xl">
              Live comparison between <strong>Group A (Control: Time-Decayed Trending)</strong> and{" "}
              <strong>Group B (Treatment: Two-Tower Neural Ranker + pgvector Hybrid)</strong> measured directly from production feed impressions & votes.
            </p>
          </div>

          <div className="flex items-center gap-2.5 self-start md:self-auto">
            <button
              onClick={() => fetchMetrics(true)}
              disabled={refreshing}
              className="px-3.5 py-2 rounded-xl bg-white/75 dark:bg-[#0e1219]/75 backdrop-blur-xl border border-slate-200/80 dark:border-emerald-500/25 hover:border-emerald-500/50 text-xs font-mono font-bold text-slate-700 dark:text-slate-200 flex items-center gap-2 shadow-sm transition-all"
            >
              <RefreshCw className={cn("w-3.5 h-3.5 text-emerald-500", refreshing && "animate-spin")} />
              <span>{refreshing ? "Refreshing..." : "Refresh Telemetry"}</span>
            </button>

            <Link
              to="/feed"
              className="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs font-mono shadow-md shadow-emerald-500/20 transition-all"
            >
              Open Live Feed →
            </Link>
          </div>
        </div>

        {/* Status Callout when waiting for Supabase config or initial traffic */}
        {(!data.configured || totalImpressions === 0) && !loading && (
          <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 backdrop-blur-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
            <div className="space-y-0.5">
              <div className="font-mono font-bold text-amber-700 dark:text-amber-300 uppercase flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5" />
                <span>
                  {!data.configured
                    ? "Supabase Credentials Not Configured Yet"
                    : "Zero Live Impressions Logged So Far"}
                </span>
              </div>
              <p className="text-slate-700 dark:text-slate-300">
                {!data.configured
                  ? "Configure SUPABASE_URL & SUPABASE_SERVICE_ROLE_KEY in .env / Vercel to activate persistent impression logging and live CTR/NDCG@5 analytics."
                  : "Browse the Feed or Swipe deck and cast a few votes — impressions flush automatically every 2.5 seconds."}
              </p>
            </div>
            <Link
              to="/feed"
              className="px-3 py-1.5 rounded-lg bg-amber-500 text-black font-bold font-mono shrink-0 self-start sm:self-center"
            >
              Generate Traffic
            </Link>
          </div>
        )}

        {/* 2. Primary 4 KPI Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {/* Card 1: Control CTR */}
          <div className="p-5 rounded-2xl bg-white/75 dark:bg-[#0e1219]/75 backdrop-blur-xl border border-slate-200/80 dark:border-emerald-500/20 shadow-sm space-y-2">
            <div className="flex items-center justify-between text-xs font-mono text-slate-500 dark:text-slate-400 font-semibold">
              <span>GROUP A • CONTROL CTR</span>
              <BarChart3 className="w-4 h-4 text-slate-400" />
            </div>
            <div className="text-3xl font-black font-mono text-slate-900 dark:text-white">
              {control.ctrPct}%
            </div>
            <div className="text-xs font-mono text-slate-500 dark:text-slate-400">
              {control.votes.toLocaleString()} votes / {control.impressions.toLocaleString()} impr.
            </div>
          </div>

          {/* Card 2: Treatment CTR & Lift */}
          <div className="p-5 rounded-2xl bg-white/75 dark:bg-[#0e1219]/75 backdrop-blur-xl border border-emerald-500/35 shadow-sm shadow-emerald-500/5 space-y-2">
            <div className="flex items-center justify-between text-xs font-mono text-emerald-600 dark:text-emerald-400 font-bold">
              <span>GROUP B • RECSYS CTR</span>
              <TrendingUp className="w-4 h-4 text-emerald-500" />
            </div>
            <div className="flex items-baseline gap-2.5">
              <span className="text-3xl font-black font-mono text-emerald-600 dark:text-emerald-400">
                {treatment.ctrPct}%
              </span>
              <span
                className={cn(
                  "px-2 py-0.5 rounded-md text-xs font-mono font-bold",
                  relativeCtrLiftPct >= 0
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30"
                    : "bg-rose-500/15 text-rose-600 dark:text-rose-400 border border-rose-500/30"
                )}
              >
                {relativeCtrLiftPct >= 0 ? "+" : ""}
                {relativeCtrLiftPct}% Lift
              </span>
            </div>
            <div className="text-xs font-mono text-slate-500 dark:text-slate-400">
              {treatment.votes.toLocaleString()} votes / {treatment.impressions.toLocaleString()} impr.
            </div>
          </div>

          {/* Card 3: NDCG@5 Quality */}
          <div className="p-5 rounded-2xl bg-white/75 dark:bg-[#0e1219]/75 backdrop-blur-xl border border-slate-200/80 dark:border-emerald-500/20 shadow-sm space-y-2">
            <div className="flex items-center justify-between text-xs font-mono text-slate-500 dark:text-slate-400 font-semibold">
              <span>RANKING QUALITY (NDCG@5)</span>
              <Layers className="w-4 h-4 text-teal-500" />
            </div>
            <div className="flex items-baseline gap-2.5">
              <span className="text-3xl font-black font-mono text-slate-900 dark:text-white">
                {treatment.ndcgAt5.toFixed(3)}
              </span>
              <span className="text-xs font-mono text-teal-600 dark:text-teal-400 font-bold">
                vs {control.ndcgAt5.toFixed(3)} ({ndcgLiftPct >= 0 ? "+" : ""}
                {ndcgLiftPct}%)
              </span>
            </div>
            <div className="text-xs font-mono text-slate-500 dark:text-slate-400">
              Top-5 position-discounted vote utility
            </div>
          </div>

          {/* Card 4: Latency & Z-Test Significance */}
          <div className="p-5 rounded-2xl bg-white/75 dark:bg-[#0e1219]/75 backdrop-blur-xl border border-slate-200/80 dark:border-emerald-500/20 shadow-sm space-y-2">
            <div className="flex items-center justify-between text-xs font-mono text-slate-500 dark:text-slate-400 font-semibold">
              <span>P95 LATENCY & Z-TEST</span>
              <Gauge className="w-4 h-4 text-emerald-500" />
            </div>
            <div className="flex items-baseline gap-2.5">
              <span className="text-3xl font-black font-mono text-slate-900 dark:text-white">
                {treatment.p95LatencyMs}ms
              </span>
              <span
                className={cn(
                  "px-2 py-0.5 rounded-md text-[11px] font-mono font-bold",
                  zTest.significant
                    ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30"
                    : "bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                )}
              >
                {zTest.significant ? "Stat. Sig." : `p = ${zTest.pValue}`}
              </span>
            </div>
            <div className="text-xs font-mono text-slate-500 dark:text-slate-400">
              Mean: {treatment.avgLatencyMs}ms • z = {zTest.zScore}
            </div>
          </div>
        </div>

        {/* 3. Charts Row */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Daily CTR Trend */}
          <div className="p-5 sm:p-6 rounded-2xl bg-white/75 dark:bg-[#0e1219]/75 backdrop-blur-xl border border-slate-200/80 dark:border-emerald-500/20 shadow-sm space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <Activity className="w-4 h-4 text-emerald-500" />
                  <span>Daily Vote CTR (%): Control vs. RecSys</span>
                </h3>
                <p className="text-xs font-mono text-slate-500 dark:text-slate-400">
                  Votes / Viewport Impressions per experiment cohort
                </p>
              </div>
            </div>

            <div className="h-64 w-full">
              {data.daily.length === 0 ? (
                <div className="h-full flex items-center justify-center text-xs font-mono text-slate-400 border border-dashed border-slate-200 dark:border-slate-800 rounded-xl">
                  Daily trend points populate automatically once traffic arrives
                </div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={data.daily}>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.15)" />
                    <XAxis dataKey="day" tick={{ fontSize: 11 }} stroke="#64748b" />
                    <YAxis tick={{ fontSize: 11 }} stroke="#64748b" unit="%" />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: "rgba(12, 16, 23, 0.92)",
                        border: "1px solid rgba(16, 185, 129, 0.35)",
                        borderRadius: "12px",
                        fontSize: "12px",
                      }}
                    />
                    <Legend />
                    <Line
                      type="monotone"
                      dataKey="controlCtr"
                      name="Control (Trending)"
                      stroke="#94a3b8"
                      strokeWidth={2}
                      dot={{ r: 3 }}
                    />
                    <Line
                      type="monotone"
                      dataKey="treatmentCtr"
                      name="Treatment (Two-Tower)"
                      stroke="#10b981"
                      strokeWidth={3}
                      dot={{ r: 4 }}
                    />
                  </LineChart>
                </ResponsiveContainer>
              )}
            </div>
          </div>

          {/* Model Serving Tier Breakdown */}
          <div className="p-5 sm:p-6 rounded-2xl bg-white/75 dark:bg-[#0e1219]/75 backdrop-blur-xl border border-slate-200/80 dark:border-emerald-500/20 shadow-sm space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <Zap className="w-4 h-4 text-emerald-500" />
                  <span>Serving Tier & Fallback Telemetry</span>
                </h3>
                <p className="text-xs font-mono text-slate-500 dark:text-slate-400">
                  Real traffic distribution across ranking engines & cold-start paths
                </p>
              </div>
            </div>

            {data.algoBreakdown.length === 0 ? (
              <div className="h-64 flex items-center justify-center text-xs font-mono text-slate-400 border border-dashed border-slate-200 dark:border-slate-800 rounded-xl">
                Serving path telemetry populates once impressions are recorded
              </div>
            ) : (
              <div className="space-y-4">
                <div className="h-40 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data.algoBreakdown}>
                      <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.15)" />
                      <XAxis dataKey="algo" tick={{ fontSize: 10 }} stroke="#64748b" />
                      <YAxis tick={{ fontSize: 11 }} stroke="#64748b" unit="%" />
                      <Tooltip
                        contentStyle={{
                          backgroundColor: "rgba(12, 16, 23, 0.92)",
                          border: "1px solid rgba(16, 185, 129, 0.35)",
                          borderRadius: "12px",
                          fontSize: "12px",
                        }}
                      />
                      <Bar dataKey="ctrPct" name="CTR %" fill="#10b981" radius={[6, 6, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs font-mono">
                    <thead>
                      <tr className="border-b border-slate-200/80 dark:border-white/10 text-slate-500 dark:text-slate-400">
                        <th className="py-1.5">Serving Path</th>
                        <th className="py-1.5 text-right">Impressions</th>
                        <th className="py-1.5 text-right">Votes</th>
                        <th className="py-1.5 text-right text-emerald-500">CTR</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                      {data.algoBreakdown.map((row) => (
                        <tr key={row.algo}>
                          <td className="py-2 font-semibold text-slate-900 dark:text-white">{row.algo}</td>
                          <td className="py-2 text-right text-slate-600 dark:text-slate-300">{row.impressions}</td>
                          <td className="py-2 text-right text-slate-600 dark:text-slate-300">{row.votes}</td>
                          <td className="py-2 text-right font-bold text-emerald-600 dark:text-emerald-400">
                            {row.ctrPct}%
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* 4. Production ML Architecture Spec Card */}
        <div className="p-5 sm:p-6 rounded-2xl bg-white/75 dark:bg-[#0e1219]/75 backdrop-blur-xl border border-slate-200/80 dark:border-emerald-500/20 shadow-sm grid grid-cols-1 md:grid-cols-3 gap-5 text-xs">
          <div className="space-y-1.5">
            <div className="font-mono font-bold text-emerald-600 dark:text-emerald-400 uppercase flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4" />
              <span>Two-Tower Architecture</span>
            </div>
            <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
              Dual PyTorch encoders map poll semantic vectors (<code>all-MiniLM-L6-v2</code> 384-d + format/category embeddings) and attention-pooled user voting histories into a shared 128-d L2-normalized latent space via InfoNCE contrastive loss.
            </p>
          </div>

          <div className="space-y-1.5">
            <div className="font-mono font-bold text-emerald-600 dark:text-emerald-400 uppercase flex items-center gap-1.5">
              <Cpu className="w-4 h-4" />
              <span>Sub-50ms Resilience Chain</span>
            </div>
            <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
              Express queries the Hugging Face Spaces FastAPI ONNX Runtime ranker with a strict 250ms circuit-breaker, falling back seamlessly to in-DB Supabase <code>pgvector</code> HNSW cosine retrieval and cold-start topic diversity.
            </p>
          </div>

          <div className="space-y-1.5">
            <div className="font-mono font-bold text-emerald-600 dark:text-emerald-400 uppercase flex items-center gap-1.5">
              <TrendingUp className="w-4 h-4" />
              <span>Zero-Cost Scaling Stack</span>
            </div>
            <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
              Stateless Firebase JWT Auth (0 Firestore reads) + Supabase PostgreSQL <code>pgvector</code> + local RTX 3050 GPU offline training + GitHub Actions regression gates &amp; keep-alive crons.
            </p>
          </div>
        </div>
      </div>
    </Layout>
  );
}
