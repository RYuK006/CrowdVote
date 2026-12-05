"""
CrowdVote AI — Temporal Leave-Last-Out RecSys Dataset & Loader
===============================================================
Constructs strictly leakage-free (history_t -> target_{t+1}) training,
validation, and test pairs from:
  1. Live Supabase PostgreSQL (`votes`, `users`, `impressions`), OR
  2. Deterministic offline bootstrap interaction sequences built over the
     real local CrowdVote poll catalog (`poll_embeddings.npz`) when live
     votes are sparse (< 50). Always logs data_source transparently.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import httpx
import numpy as np
import torch
from torch.utils.data import Dataset

from model import CATEGORIES, map_category_idx

MAX_HIST = 20
NUM_CATS = len(CATEGORIES)
ARTIFACTS_DIR = Path(__file__).resolve().parent / "artifacts"


@dataclass
class PollCatalog:
    poll_ids: np.ndarray
    embeddings: np.ndarray  # (N, 384)
    cat_ids: np.ndarray     # (N,)
    fmt_ids: np.ndarray     # (N,)
    total_votes: np.ndarray # (N,)
    id_to_idx: Dict[str, int]


def load_poll_catalog(npz_path: Optional[Path] = None) -> PollCatalog:
    path = npz_path or (ARTIFACTS_DIR / "poll_embeddings.npz")
    if not path.exists():
        raise FileNotFoundError(
            f"Poll embeddings cache missing at {path}. Run `python embed_polls.py` first."
        )
    data = np.load(path, allow_pickle=False)
    poll_ids = data["poll_ids"]
    id_to_idx = {str(pid): idx for idx, pid in enumerate(poll_ids)}
    return PollCatalog(
        poll_ids=poll_ids,
        embeddings=data["embeddings"].astype(np.float32),
        cat_ids=data["cat_ids"].astype(np.int64),
        fmt_ids=data["fmt_ids"].astype(np.int64),
        total_votes=data["total_votes"].astype(np.int64),
        id_to_idx=id_to_idx,
    )


@dataclass
class InteractionSample:
    user_id: str
    history_indices: List[int]
    target_idx: int
    interest_vec: np.ndarray
    is_cold_start: bool


class TwoTowerDataset(Dataset):
    def __init__(self, samples: List[InteractionSample], catalog: PollCatalog) -> None:
        self.samples = samples
        self.catalog = catalog

    def __len__(self) -> int:
        return len(self.samples)

    def __getitem__(self, idx: int) -> Dict[str, torch.Tensor]:
        s = self.samples[idx]
        hist_embs = np.zeros((MAX_HIST, 384), dtype=np.float32)
        hist_mask = np.zeros((MAX_HIST,), dtype=np.float32)
        cat_hist = np.zeros((NUM_CATS,), dtype=np.float32)

        recent = s.history_indices[-MAX_HIST:]
        for pos, pidx in enumerate(recent):
            hist_embs[pos] = self.catalog.embeddings[pidx]
            hist_mask[pos] = 1.0
            cat_hist[self.catalog.cat_ids[pidx]] += 1.0

        if cat_hist.sum() > 0:
            cat_hist = cat_hist / cat_hist.sum()

        return {
            "history_embs": torch.from_numpy(hist_embs),
            "history_mask": torch.from_numpy(hist_mask),
            "cat_hist": torch.from_numpy(cat_hist),
            "interest_vec": torch.from_numpy(s.interest_vec.astype(np.float32)),
            "target_idx": torch.tensor(s.target_idx, dtype=torch.long),
            "text_emb": torch.from_numpy(self.catalog.embeddings[s.target_idx]),
            "cat_id": torch.tensor(self.catalog.cat_ids[s.target_idx], dtype=torch.long),
            "fmt_id": torch.tensor(self.catalog.fmt_ids[s.target_idx], dtype=torch.long),
            "is_cold_start": torch.tensor(1 if s.is_cold_start else 0, dtype=torch.long),
        }


def fetch_live_supabase_interactions(
    catalog: PollCatalog,
) -> Optional[Tuple[Dict[str, List[int]], Dict[str, np.ndarray]]]:
    url = os.getenv("SUPABASE_URL") or os.getenv("VITE_SUPABASE_URL") or ""
    key = os.getenv("SUPABASE_SERVICE_ROLE_KEY") or ""
    if not url or not key:
        return None

    try:
        headers = {"apikey": key, "Authorization": f"Bearer {key}"}
        votes_resp = httpx.get(
            f"{url.rstrip('/')}/rest/v1/votes?select=user_id,poll_id,created_at&order=created_at.asc&limit=50000",
            headers=headers,
            timeout=15.0,
        )
        votes_resp.raise_for_status()
        vote_rows = votes_resp.json()
        if len(vote_rows) < 50:
            return None

        users_resp = httpx.get(
            f"{url.rstrip('/')}/rest/v1/users?select=id,interest_tags&limit=10000",
            headers=headers,
            timeout=15.0,
        )
        users_resp.raise_for_status()
        user_rows = users_resp.json()

        user_histories: Dict[str, List[int]] = {}
        for v in vote_rows:
            uid = str(v["user_id"])
            pid = str(v["poll_id"])
            if pid in catalog.id_to_idx:
                user_histories.setdefault(uid, []).append(catalog.id_to_idx[pid])

        # Require at least 4 votes per user for clean temporal leave-2-out evaluation
        user_histories = {u: seq for u, seq in user_histories.items() if len(seq) >= 4}
        if len(user_histories) < 10:
            return None

        interests: Dict[str, np.ndarray] = {}
        for u in user_rows:
            vec = np.zeros((NUM_CATS,), dtype=np.float32)
            for tag in u.get("interest_tags") or []:
                vec[map_category_idx(tag)] = 1.0
            interests[str(u["id"])] = vec

        return user_histories, interests
    except Exception:
        return None


def build_offline_bootstrap_interactions(
    catalog: PollCatalog,
    num_users: int = 240,
    seed: int = 42,
) -> Tuple[Dict[str, List[int]], Dict[str, np.ndarray]]:
    """
    Deterministic pre-launch behavioral simulation grounded in CrowdVote's real
    poll catalog (`poll_embeddings.npz`) so model training, ONNX export, and
    regression tests can execute before live Supabase interaction volume grows.
    """
    rng = np.random.default_rng(seed)
    n_polls = len(catalog.poll_ids)
    # Precompute poll similarity matrix in MiniLM space for realistic latent topic preferences
    sim_mat = catalog.embeddings @ catalog.embeddings.T

    user_histories: Dict[str, List[int]] = {}
    interests: Dict[str, np.ndarray] = {}
    unique_cats = np.unique(catalog.cat_ids)

    for u_idx in range(num_users):
        uid = f"bootstrap_user_{u_idx:03d}"
        # Each persona has 1 primary category and 1 secondary category
        chosen = rng.choice(unique_cats, size=min(2, len(unique_cats)), replace=False)
        primary_cat, secondary_cat = int(chosen[0]), int(chosen[-1])

        interest_vec = np.zeros((NUM_CATS,), dtype=np.float32)
        interest_vec[primary_cat] = 1.0
        if rng.random() < 0.7:
            interest_vec[secondary_cat] = 1.0
        interests[uid] = interest_vec

        # Anchor persona around a random poll in primary_cat to capture fine semantic sub-interests
        primary_pool = np.where(catalog.cat_ids == primary_cat)[0]
        anchor_idx = int(rng.choice(primary_pool)) if len(primary_pool) > 0 else int(rng.integers(0, n_polls))

        cat_match = (catalog.cat_ids == primary_cat).astype(np.float32) * 1.4 + (
            catalog.cat_ids == secondary_cat
        ).astype(np.float32) * 0.7
        pop_boost = np.log1p(catalog.total_votes.astype(np.float32)) * 0.15
        affinity_logits = (2.2 * sim_mat[anchor_idx] + cat_match + pop_boost) * 2.0

        # Softmax sample chronological sequence without replacement (8 to 16 votes per user)
        probs = np.exp(affinity_logits - np.max(affinity_logits))
        probs = probs / probs.sum()
        seq_len = int(rng.integers(8, 17))
        seq = rng.choice(n_polls, size=min(seq_len, n_polls), replace=False, p=probs).tolist()

        user_histories[uid] = seq

    return user_histories, interests


def load_temporal_splits(
    catalog: PollCatalog,
    seed: int = 42,
) -> Tuple[List[InteractionSample], List[InteractionSample], List[InteractionSample], str]:
    live = fetch_live_supabase_interactions(catalog)
    if live is not None:
        user_histories, interests = live
        data_source = "live_supabase"
    else:
        user_histories, interests = build_offline_bootstrap_interactions(catalog, seed=seed)
        data_source = "offline_bootstrap"

    train_samples: List[InteractionSample] = []
    val_samples: List[InteractionSample] = []
    test_samples: List[InteractionSample] = []

    rng = np.random.default_rng(seed)

    for uid, seq in user_histories.items():
        if len(seq) < 4:
            continue
        interest_vec = interests.get(uid, np.zeros((NUM_CATS,), dtype=np.float32))

        # Expanding sliding window up to seq[-3] for training
        train_seq = seq[:-2]
        for t in range(1, len(train_seq)):
            # Mix 15% masked-history cold-start samples during training so UserTower learns to rely on interest_vec
            drop_hist = rng.random() < 0.15
            train_samples.append(
                InteractionSample(
                    user_id=uid,
                    history_indices=[] if drop_hist else train_seq[:t],
                    target_idx=train_seq[t],
                    interest_vec=interest_vec,
                    is_cold_start=drop_hist,
                )
            )

        # Leave-last-2-out strictly chronological validation & test
        val_samples.append(
            InteractionSample(
                user_id=uid,
                history_indices=seq[:-2],
                target_idx=seq[-2],
                interest_vec=interest_vec,
                is_cold_start=False,
            )
        )
        # Include 20% designated cold-start test users (empty history, explicit interest tags only)
        force_cold = (hash(uid) % 5) == 0 and float(interest_vec.sum()) > 0
        test_samples.append(
            InteractionSample(
                user_id=uid,
                history_indices=[] if force_cold else seq[:-1],
                target_idx=seq[-1],
                interest_vec=interest_vec,
                is_cold_start=force_cold,
            )
        )

    return train_samples, val_samples, test_samples, data_source
