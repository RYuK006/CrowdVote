"""
CrowdVote AI — Two-Tower Training, Validation & ONNX Quantization Pipeline
=========================================================================
Trains UserTower + PollTower with temperature-scaled In-Batch InfoNCE Loss
on local RTX 3050 CUDA (or CPU fallback), evaluates full-catalog Recall@5
& NDCG@5 each epoch, exports verified ONNX graphs (+ INT8 dynamic quantization),
and builds the precomputed 128-d `poll_index.npz` artifact for FastAPI serving.
"""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path
from typing import Dict, List, Tuple

import numpy as np
import onnxruntime as ort
import torch
import torch.nn.functional as F
from dotenv import load_dotenv
from torch.utils.data import DataLoader

from dataset import MAX_HIST, NUM_CATS, TwoTowerDataset, load_poll_catalog, load_temporal_splits
from model import TwoTowerRecSys

ROOT_DIR = Path(__file__).resolve().parent.parent
ARTIFACTS_DIR = Path(__file__).resolve().parent / "artifacts"


def compute_ranking_metrics(
    user_vecs: np.ndarray,
    poll_vecs: np.ndarray,
    val_samples,
    k: int = 5,
) -> Dict[str, float]:
    scores_mat = user_vecs @ poll_vecs.T  # (U, N)
    recalls: List[float] = []
    ndcgs: List[float] = []
    mrrs: List[float] = []

    for i, sample in enumerate(val_samples):
        scores = scores_mat[i].copy()
        # Mask already-voted history items so evaluation measures true discovery
        for seen_idx in sample.history_indices:
            scores[seen_idx] = -1e9
        ranked = np.argsort(-scores)
        target = sample.target_idx
        rank_pos = int(np.where(ranked == target)[0][0])

        mrrs.append(1.0 / (rank_pos + 1.0))
        if rank_pos < k:
            recalls.append(1.0)
            ndcgs.append(1.0 / np.log2(rank_pos + 2.0))
        else:
            recalls.append(0.0)
            ndcgs.append(0.0)

    return {
        f"recall@{k}": float(np.mean(recalls)),
        f"ndcg@{k}": float(np.mean(ndcgs)),
        "mrr": float(np.mean(mrrs)),
    }


@torch.no_grad()
def evaluate_epoch(
    model: TwoTowerRecSys,
    val_loader: DataLoader,
    val_samples,
    catalog,
    device: str,
) -> Dict[str, float]:
    model.eval()
    all_text = torch.from_numpy(catalog.embeddings).to(device)
    all_cat = torch.from_numpy(catalog.cat_ids).to(device)
    all_fmt = torch.from_numpy(catalog.fmt_ids).to(device)
    poll_vecs = model.encode_poll(all_text, all_cat, all_fmt).cpu().numpy()

    u_chunks = []
    for batch in val_loader:
        u = model.encode_user(
            batch["history_embs"].to(device),
            batch["history_mask"].to(device),
            batch["cat_hist"].to(device),
            batch["interest_vec"].to(device),
        )
        u_chunks.append(u.cpu().numpy())
    user_vecs = np.concatenate(u_chunks, axis=0)
    return compute_ranking_metrics(user_vecs, poll_vecs, val_samples, k=5)


def export_verified_onnx(model: TwoTowerRecSys, catalog) -> Tuple[float, float]:
    model_cpu = model.cpu().eval()
    ARTIFACTS_DIR.mkdir(parents=True, exist_ok=True)

    # 1. Export UserTower
    user_onnx_path = ARTIFACTS_DIR / "user_tower.onnx"
    dummy_hist = torch.randn(2, MAX_HIST, 384, dtype=torch.float32)
    dummy_mask = torch.ones(2, MAX_HIST, dtype=torch.float32)
    dummy_mask[1, :5] = 0.0
    dummy_cat = torch.rand(2, NUM_CATS, dtype=torch.float32)
    dummy_interest = torch.zeros(2, NUM_CATS, dtype=torch.float32)

    torch.onnx.export(
        model_cpu.user_tower,
        (dummy_hist, dummy_mask, dummy_cat, dummy_interest),
        str(user_onnx_path),
        input_names=["history_embs", "history_mask", "cat_hist", "interest_vec"],
        output_names=["user_vec"],
        dynamic_axes={
            "history_embs": {0: "batch"},
            "history_mask": {0: "batch"},
            "cat_hist": {0: "batch"},
            "interest_vec": {0: "batch"},
            "user_vec": {0: "batch"},
        },
        opset_version=17,
        dynamo=False,
    )

    with torch.no_grad():
        pt_user = model_cpu.user_tower(dummy_hist, dummy_mask, dummy_cat, dummy_interest).numpy()

    sess_user = ort.InferenceSession(str(user_onnx_path), providers=["CPUExecutionProvider"])
    ort_user = sess_user.run(
        ["user_vec"],
        {
            "history_embs": dummy_hist.numpy(),
            "history_mask": dummy_mask.numpy(),
            "cat_hist": dummy_cat.numpy(),
            "interest_vec": dummy_interest.numpy(),
        },
    )[0]
    user_diff = float(np.max(np.abs(pt_user - ort_user)))

    # 2. Export PollTower
    poll_onnx_path = ARTIFACTS_DIR / "poll_tower.onnx"
    dummy_text = torch.randn(4, 384, dtype=torch.float32)
    dummy_cat_id = torch.zeros(4, dtype=torch.long)
    dummy_fmt_id = torch.zeros(4, dtype=torch.long)

    torch.onnx.export(
        model_cpu.poll_tower,
        (dummy_text, dummy_cat_id, dummy_fmt_id),
        str(poll_onnx_path),
        input_names=["text_emb", "cat_id", "fmt_id"],
        output_names=["poll_vec"],
        dynamic_axes={
            "text_emb": {0: "batch"},
            "cat_id": {0: "batch"},
            "fmt_id": {0: "batch"},
            "poll_vec": {0: "batch"},
        },
        opset_version=17,
        dynamo=False,
    )

    with torch.no_grad():
        pt_poll = model_cpu.poll_tower(dummy_text, dummy_cat_id, dummy_fmt_id).numpy()

    sess_poll = ort.InferenceSession(str(poll_onnx_path), providers=["CPUExecutionProvider"])
    ort_poll = sess_poll.run(
        ["poll_vec"],
        {
            "text_emb": dummy_text.numpy(),
            "cat_id": dummy_cat_id.numpy(),
            "fmt_id": dummy_fmt_id.numpy(),
        },
    )[0]
    poll_diff = float(np.max(np.abs(pt_poll - ort_poll)))

    # 3. Precompute full 128-d poll index via exported ONNX PollTower
    all_vecs = sess_poll.run(
        ["poll_vec"],
        {
            "text_emb": catalog.embeddings,
            "cat_id": catalog.cat_ids,
            "fmt_id": catalog.fmt_ids,
        },
    )[0].astype(np.float32)

    np.savez(
        ARTIFACTS_DIR / "poll_index.npz",
        poll_ids=catalog.poll_ids,
        poll_vectors=all_vecs,
        cat_ids=catalog.cat_ids,
        fmt_ids=catalog.fmt_ids,
        total_votes=catalog.total_votes,
    )

    # 4. Dynamic INT8 quantization for lightweight edge/CPU serving
    try:
        from onnxruntime.quantization import QuantType, quantize_dynamic

        quantize_dynamic(
            str(user_onnx_path),
            str(ARTIFACTS_DIR / "user_tower.int8.onnx"),
            weight_type=QuantType.QUInt8,
        )
    except Exception as exc:
        print(f"⚠️ Optional INT8 quantization skipped: {exc}")

    return user_diff, poll_diff


def main() -> None:
    load_dotenv(ROOT_DIR / ".env")
    parser = argparse.ArgumentParser(description="Train CrowdVote Two-Tower RecSys")
    parser.add_argument("--epochs", type=int, default=15)
    parser.add_argument("--batch-size", type=int, default=64)
    parser.add_argument("--lr", type=float, default=1.5e-3)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--device", default="auto", choices=["auto", "cuda", "cpu"])
    args = parser.parse_args()

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)

    device = "cuda" if (args.device == "auto" and torch.cuda.is_available()) else ("cpu" if args.device == "auto" else args.device)
    gpu_name = torch.cuda.get_device_name(0) if device == "cuda" else "CPU"
    print(f"🖥️  Training device: {device} ({gpu_name})")

    catalog = load_poll_catalog()
    train_samples, val_samples, test_samples, data_source = load_temporal_splits(catalog, seed=args.seed)
    print(
        f"📊 Dataset source={data_source} | train={len(train_samples)} | val={len(val_samples)} | test={len(test_samples)} | catalog={len(catalog.poll_ids)}"
    )

    train_loader = DataLoader(TwoTowerDataset(train_samples, catalog), batch_size=args.batch_size, shuffle=True, drop_last=True)
    val_loader = DataLoader(TwoTowerDataset(val_samples, catalog), batch_size=128, shuffle=False)

    model = TwoTowerRecSys(text_dim=384, embed_dim=128).to(device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-2)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=args.epochs)

    best_ndcg = -1.0
    best_metrics: Dict[str, float] = {}
    ARTIFACTS_DIR.mkdir(parents=True, exist_ok=True)
    ckpt_path = ARTIFACTS_DIR / "best_two_tower.pt"

    t_start = time.perf_counter()
    for epoch in range(1, args.epochs + 1):
        model.train()
        total_loss = 0.0
        steps = 0
        for batch in train_loader:
            optimizer.zero_grad()
            logits, _, _ = model(
                batch["history_embs"].to(device),
                batch["history_mask"].to(device),
                batch["cat_hist"].to(device),
                batch["interest_vec"].to(device),
                batch["text_emb"].to(device),
                batch["cat_id"].to(device),
                batch["fmt_id"].to(device),
            )
            labels = torch.arange(logits.size(0), device=device)
            # Symmetric In-Batch InfoNCE loss
            loss_u2p = F.cross_entropy(logits, labels)
            loss_p2u = F.cross_entropy(logits.T, labels)
            loss = 0.5 * (loss_u2p + loss_p2u)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optimizer.step()
            total_loss += float(loss.item())
            steps += 1

        scheduler.step()
        avg_loss = total_loss / max(1, steps)
        val_metrics = evaluate_epoch(model, val_loader, val_samples, catalog, device)
        print(
            f"Epoch {epoch:02d}/{args.epochs} | loss={avg_loss:.4f} | "
            f"val_recall@5={val_metrics['recall@5']:.4f} | val_ndcg@5={val_metrics['ndcg@5']:.4f} | mrr={val_metrics['mrr']:.4f}"
        )

        if val_metrics["ndcg@5"] > best_ndcg:
            best_ndcg = val_metrics["ndcg@5"]
            best_metrics = val_metrics
            torch.save(model.state_dict(), ckpt_path)

    train_secs = round(time.perf_counter() - t_start, 2)
    model.load_state_dict(torch.load(ckpt_path, map_location="cpu", weights_only=True))
    user_diff, poll_diff = export_verified_onnx(model, catalog)

    report = {
        "data_source": data_source,
        "device": gpu_name,
        "epochs": args.epochs,
        "train_seconds": train_secs,
        "parameters": sum(p.numel() for p in model.parameters()),
        "best_val_metrics": best_metrics,
        "onnx_user_max_abs_diff": user_diff,
        "onnx_poll_max_abs_diff": poll_diff,
    }
    (ARTIFACTS_DIR / "train_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"🏁 Training complete in {train_secs}s! Best Val NDCG@5={best_ndcg:.4f} | ONNX max diff=({user_diff:.2e}, {poll_diff:.2e})")


if __name__ == "__main__":
    main()
