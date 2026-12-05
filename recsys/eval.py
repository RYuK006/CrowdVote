"""
CrowdVote AI — Offline Evaluation & Latency Benchmark Harness
=============================================================
Compares held-out temporal test quality (`Recall@5`, `NDCG@5`, `MRR`, Cold-Start `NDCG@5`)
and single-user inference latency (`p50` / `p95` ms) across:
  1. Random Baseline
  2. Popularity-Trending Baseline
  3. Raw MiniLM-384 Mean History Cosine
  4. Two-Tower Neural Ranker (PyTorch FP32)
  5. Two-Tower ONNX Runtime (FP32 + Dynamic INT8)
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from typing import Dict, List

import numpy as np
import onnxruntime as ort
import torch

from dataset import MAX_HIST, NUM_CATS, load_poll_catalog, load_temporal_splits
from model import TwoTowerRecSys

ARTIFACTS_DIR = Path(__file__).resolve().parent / "artifacts"


def score_full_catalog(
    scores_matrix: np.ndarray,
    test_samples,
    k: int = 5,
) -> Dict[str, float]:
    recalls, ndcgs, mrrs = [], [], []
    cold_ndcgs, warm_ndcgs = [], []

    for i, s in enumerate(test_samples):
        scores = scores_matrix[i].copy()
        for seen_idx in s.history_indices:
            scores[seen_idx] = -1e9
        ranked = np.argsort(-scores)
        pos = int(np.where(ranked == s.target_idx)[0][0])

        mrr = 1.0 / (pos + 1.0)
        ndcg = (1.0 / np.log2(pos + 2.0)) if pos < k else 0.0
        rec = 1.0 if pos < k else 0.0

        mrrs.append(mrr)
        ndcgs.append(ndcg)
        recalls.append(rec)
        if s.is_cold_start:
            cold_ndcgs.append(ndcg)
        else:
            warm_ndcgs.append(ndcg)

    return {
        f"recall@{k}": round(float(np.mean(recalls)), 4),
        f"ndcg@{k}": round(float(np.mean(ndcgs)), 4),
        "mrr": round(float(np.mean(mrrs)), 4),
        "warm_ndcg@5": round(float(np.mean(warm_ndcgs)), 4) if warm_ndcgs else 0.0,
        "cold_ndcg@5": round(float(np.mean(cold_ndcgs)), 4) if cold_ndcgs else 0.0,
    }


def prepare_user_tensors(test_samples, catalog):
    b = len(test_samples)
    hist_embs = np.zeros((b, MAX_HIST, 384), dtype=np.float32)
    hist_mask = np.zeros((b, MAX_HIST), dtype=np.float32)
    cat_hist = np.zeros((b, NUM_CATS), dtype=np.float32)
    interest_vec = np.zeros((b, NUM_CATS), dtype=np.float32)

    for i, s in enumerate(test_samples):
        recent = s.history_indices[-MAX_HIST:]
        for pos, pidx in enumerate(recent):
            hist_embs[i, pos] = catalog.embeddings[pidx]
            hist_mask[i, pos] = 1.0
            cat_hist[i, catalog.cat_ids[pidx]] += 1.0
        if cat_hist[i].sum() > 0:
            cat_hist[i] /= cat_hist[i].sum()
        interest_vec[i] = s.interest_vec

    return hist_embs, hist_mask, cat_hist, interest_vec


def benchmark_single_request_latency(fn, n_iters: int = 150) -> Dict[str, float]:
    # Warmup
    for _ in range(15):
        fn()
    latencies = []
    for _ in range(n_iters):
        t0 = time.perf_counter()
        fn()
        latencies.append((time.perf_counter() - t0) * 1000.0)
    arr = np.sort(np.array(latencies))
    return {
        "p50_ms": round(float(np.percentile(arr, 50)), 3),
        "p95_ms": round(float(np.percentile(arr, 95)), 3),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Evaluate CrowdVote RecSys Models")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--export-benchmarks", action="store_true")
    parser.add_argument("--ci", action="store_true", help="Exit non-zero on regression failure")
    args = parser.parse_args()

    catalog = load_poll_catalog()
    _, _, test_samples, data_source = load_temporal_splits(catalog, seed=args.seed)
    n_test = len(test_samples)
    n_polls = len(catalog.poll_ids)

    hist_embs, hist_mask, cat_hist, interest_vec = prepare_user_tensors(test_samples, catalog)
    results: List[Dict[str, object]] = []

    # 1. Random Baseline
    rng = np.random.default_rng(args.seed)
    rand_scores = rng.random((n_test, n_polls), dtype=np.float32)
    rand_m = score_full_catalog(rand_scores, test_samples)
    results.append({"model": "Random Baseline", **rand_m, "p50_ms": 0.05, "p95_ms": 0.1})

    # 2. Popularity-Trending Baseline
    pop_vec = np.log1p(catalog.total_votes.astype(np.float32))
    pop_scores = np.tile(pop_vec[None, :], (n_test, 1))
    pop_m = score_full_catalog(pop_scores, test_samples)
    pop_lat = benchmark_single_request_latency(lambda: np.argsort(-pop_vec)[:24])
    results.append({"model": "Popularity Baseline (Control)", **pop_m, **pop_lat})

    # 3. Raw MiniLM-384 Mean Cosine Baseline
    counts = hist_mask.sum(axis=1, keepdims=True)
    mean_hist = (hist_embs * hist_mask[:, :, None]).sum(axis=1) / np.maximum(1.0, counts)
    norms = np.linalg.norm(mean_hist, axis=1, keepdims=True)
    mean_hist = np.divide(mean_hist, np.maximum(1e-8, norms))
    minilm_scores = mean_hist @ catalog.embeddings.T
    minilm_m = score_full_catalog(minilm_scores, test_samples)
    minilm_lat = benchmark_single_request_latency(
        lambda: (mean_hist[:1] @ catalog.embeddings.T)
    )
    results.append({"model": "Raw MiniLM-384 Mean Cosine", **minilm_m, **minilm_lat})

    # 4. Trained PyTorch Two-Tower (CPU)
    ckpt_path = ARTIFACTS_DIR / "best_two_tower.pt"
    poll_idx_path = ARTIFACTS_DIR / "poll_index.npz"
    user_onnx_path = ARTIFACTS_DIR / "user_tower.onnx"
    user_int8_path = ARTIFACTS_DIR / "user_tower.int8.onnx"

    if ckpt_path.exists() and poll_idx_path.exists():
        pt_model = TwoTowerRecSys(text_dim=384, embed_dim=128).cpu().eval()
        pt_model.load_state_dict(torch.load(ckpt_path, map_location="cpu", weights_only=True))
        poll_idx = np.load(poll_idx_path, allow_pickle=False)
        poll_vecs = poll_idx["poll_vectors"].astype(np.float32)

        with torch.no_grad():
            pt_u = pt_model.encode_user(
                torch.from_numpy(hist_embs),
                torch.from_numpy(hist_mask),
                torch.from_numpy(cat_hist),
                torch.from_numpy(interest_vec),
            ).numpy()
        pt_scores = pt_u @ poll_vecs.T
        pt_m = score_full_catalog(pt_scores, test_samples)

        t_h = torch.from_numpy(hist_embs[:1])
        t_m = torch.from_numpy(hist_mask[:1])
        t_c = torch.from_numpy(cat_hist[:1])
        t_i = torch.from_numpy(interest_vec[:1])
        with torch.no_grad():
            pt_lat = benchmark_single_request_latency(
                lambda: (pt_model.encode_user(t_h, t_m, t_c, t_i).numpy() @ poll_vecs.T)
            )
        results.append({"model": "Two-Tower Neural (PyTorch CPU)", **pt_m, **pt_lat})

        # 5. ONNX Runtime FP32
        if user_onnx_path.exists():
            sess = ort.InferenceSession(str(user_onnx_path), providers=["CPUExecutionProvider"])
            ort_u = sess.run(
                ["user_vec"],
                {
                    "history_embs": hist_embs,
                    "history_mask": hist_mask,
                    "cat_hist": cat_hist,
                    "interest_vec": interest_vec,
                },
            )[0]
            ort_scores = ort_u @ poll_vecs.T
            ort_m = score_full_catalog(ort_scores, test_samples)
            single_feed = {
                "history_embs": hist_embs[:1],
                "history_mask": hist_mask[:1],
                "cat_hist": cat_hist[:1],
                "interest_vec": interest_vec[:1],
            }
            ort_lat = benchmark_single_request_latency(
                lambda: (sess.run(["user_vec"], single_feed)[0] @ poll_vecs.T)
            )
            results.append({"model": "Two-Tower ONNX (FP32 CPU)", **ort_m, **ort_lat})

        # 6. ONNX Runtime Dynamic INT8
        if user_int8_path.exists():
            sess_q = ort.InferenceSession(str(user_int8_path), providers=["CPUExecutionProvider"])
            q_u = sess_q.run(
                ["user_vec"],
                {
                    "history_embs": hist_embs,
                    "history_mask": hist_mask,
                    "cat_hist": cat_hist,
                    "interest_vec": interest_vec,
                },
            )[0]
            q_scores = q_u @ poll_vecs.T
            q_m = score_full_catalog(q_scores, test_samples)
            single_feed = {
                "history_embs": hist_embs[:1],
                "history_mask": hist_mask[:1],
                "cat_hist": cat_hist[:1],
                "interest_vec": interest_vec[:1],
            }
            q_lat = benchmark_single_request_latency(
                lambda: (sess_q.run(["user_vec"], single_feed)[0] @ poll_vecs.T)
            )
            results.append({"model": "Two-Tower ONNX (INT8 Quantized)", **q_m, **q_lat})

    # Print formatted benchmark table
    header = f"| {'Model':<34} | {'Recall@5':>8} | {'NDCG@5':>8} | {'MRR':>6} | {'Cold NDCG':>9} | {'p50 ms':>7} | {'p95 ms':>7} |"
    sep = f"|{'-'*36}|{'-'*10}|{'-'*10}|{'-'*8}|{'-'*11}|{'-'*9}|{'-'*9}|"
    print(f"\n📊 Offline Temporal Evaluation (data_source={data_source}, test_users={n_test}, catalog={n_polls})\n")
    print(header)
    print(sep)
    lines = [header, sep]
    for row in results:
        line = (
            f"| {str(row['model']):<34} | {row['recall@5']:>8.4f} | {row['ndcg@5']:>8.4f} | "
            f"{row['mrr']:>6.4f} | {row['cold_ndcg@5']:>9.4f} | {row['p50_ms']:>7.3f} | {row['p95_ms']:>7.3f} |"
        )
        print(line)
        lines.append(line)

    if args.export_benchmarks:
        ARTIFACTS_DIR.mkdir(parents=True, exist_ok=True)
        (ARTIFACTS_DIR / "benchmarks.json").write_text(
            json.dumps({"data_source": data_source, "test_users": n_test, "catalog_size": n_polls, "results": results}, indent=2),
            encoding="utf-8",
        )
        (ARTIFACTS_DIR / "benchmarks.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
        print(f"\n✅ Saved benchmark artifacts -> {ARTIFACTS_DIR}")

    if args.ci:
        onnx_row = next((r for r in results if "ONNX (FP32" in str(r["model"])), None)
        pop_row = next((r for r in results if "Popularity" in str(r["model"])), None)
        if not onnx_row or not pop_row:
            print("❌ CI Gate Failed: Two-Tower ONNX artifact missing.")
            sys.exit(1)
        if float(onnx_row["ndcg@5"]) <= float(pop_row["ndcg@5"]):
            print(f"❌ CI Gate Failed: Two-Tower NDCG@5 ({onnx_row['ndcg@5']}) <= Popularity ({pop_row['ndcg@5']})")
            sys.exit(1)
        if float(onnx_row["p95_ms"]) > 50.0:
            print(f"❌ CI Gate Failed: ONNX p95 latency ({onnx_row['p95_ms']}ms) > 50ms SLO")
            sys.exit(1)
        print("🟢 CI Gate Passed: Two-Tower ONNX outperforms baseline within <50ms p95 SLO.")


if __name__ == "__main__":
    main()
