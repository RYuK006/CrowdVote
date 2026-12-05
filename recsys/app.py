"""
CrowdVote AI — FastAPI Two-Tower Feature Store & ONNX Inference Service
=======================================================================
Designed for free-tier Hugging Face Spaces (Docker SDK, 2 vCPU / 16GB RAM).
Runs quantized/FP32 ONNX Runtime inference in <15ms with an in-memory 128-d
poll index and Supabase feature caching.
"""

from __future__ import annotations

import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import httpx
import numpy as np
import onnxruntime as ort
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from features import CATEGORIES, build_poll_text, map_category_idx, map_format_idx

ARTIFACTS_DIR = Path(__file__).resolve().parent / "artifacts"
ROOT_DIR = Path(__file__).resolve().parent.parent
MAX_HIST = 20
NUM_CATS = len(CATEGORIES)

load_dotenv(ROOT_DIR / ".env")


class RecommendRequest(BaseModel):
    user_id: str
    category: Optional[str] = None
    only_sponsored: bool = False
    exclude_poll_ids: List[str] = []
    top_k: int = 24


class EmbedPollRequest(BaseModel):
    poll_id: str


class State:
    user_session: Optional[ort.InferenceSession] = None
    poll_session: Optional[ort.InferenceSession] = None
    quant_mode: str = "fp32"

    # In-memory aligned catalog arrays
    poll_ids: List[str] = []
    id_to_idx: Dict[str, int] = {}
    poll_vectors_128: Optional[np.ndarray] = None  # (N, 128)
    raw_text_384: Dict[str, np.ndarray] = {}        # pid -> (384,)
    cat_ids: Optional[np.ndarray] = None
    categories: List[str] = []
    sponsored_flags: Optional[np.ndarray] = None
    pop_scores: Optional[np.ndarray] = None

    # Lazy sentence encoder only loaded when /embed-poll needs to encode a brand-new poll
    text_encoder = None
    # Short 30s TTL cache for user history & interest tags
    user_cache: Dict[str, Tuple[float, List[str], List[str]]] = {}


state = State()


def _supabase_cfg() -> Tuple[str, str]:
    url = (os.getenv("SUPABASE_URL") or os.getenv("VITE_SUPABASE_URL") or "").rstrip("/")
    key = os.getenv("SUPABASE_SERVICE_ROLE_KEY") or ""
    return url, key


def load_artifacts_and_index() -> None:
    int8_path = ARTIFACTS_DIR / "user_tower.int8.onnx"
    fp32_path = ARTIFACTS_DIR / "user_tower.onnx"
    poll_onnx_path = ARTIFACTS_DIR / "poll_tower.onnx"

    if os.getenv("USE_INT8", "0") == "1" and int8_path.exists():
        state.user_session = ort.InferenceSession(str(int8_path), providers=["CPUExecutionProvider"])
        state.quant_mode = "int8"
    elif fp32_path.exists():
        state.user_session = ort.InferenceSession(str(fp32_path), providers=["CPUExecutionProvider"])
        state.quant_mode = "fp32"

    if poll_onnx_path.exists():
        state.poll_session = ort.InferenceSession(str(poll_onnx_path), providers=["CPUExecutionProvider"])

    emb_path = ARTIFACTS_DIR / "poll_embeddings.npz"
    if emb_path.exists():
        emb_npz = np.load(emb_path, allow_pickle=False)
        for pid, vec in zip(emb_npz["poll_ids"], emb_npz["embeddings"]):
            state.raw_text_384[str(pid)] = vec.astype(np.float32)

    idx_path = ARTIFACTS_DIR / "poll_index.npz"
    if idx_path.exists():
        idx_npz = np.load(idx_path, allow_pickle=False)
        pids = [str(p) for p in idx_npz["poll_ids"]]
        state.poll_ids = pids
        state.id_to_idx = {p: i for i, p in enumerate(pids)}
        state.poll_vectors_128 = idx_npz["poll_vectors"].astype(np.float32)
        state.cat_ids = idx_npz["cat_ids"].astype(np.int64)
        state.categories = [CATEGORIES[min(NUM_CATS - 1, int(c))] for c in state.cat_ids]
        state.sponsored_flags = np.zeros((len(pids),), dtype=bool)
        votes = idx_npz["total_votes"].astype(np.float32)
        log_v = np.log1p(votes)
        state.pop_scores = log_v / max(1.0, float(log_v.max()) if len(log_v) else 1.0)

    refresh_from_supabase_sync()


def refresh_from_supabase_sync() -> None:
    url, key = _supabase_cfg()
    if not url or not key or state.poll_session is None:
        return
    try:
        headers = {"apikey": key, "Authorization": f"Bearer {key}"}
        resp = httpx.get(
            f"{url}/rest/v1/polls?select=id,category,format,status,is_sponsored,total_votes,embedding&status=in.(open,active)&limit=2000",
            headers=headers,
            timeout=10.0,
        )
        if resp.status_code != 200:
            return
        rows = resp.json()
        valid_rows = [r for r in rows if r.get("embedding") or r["id"] in state.raw_text_384]
        if not valid_rows:
            return

        pids: List[str] = []
        text_vecs: List[np.ndarray] = []
        cat_ids: List[int] = []
        fmt_ids: List[int] = []
        cats: List[str] = []
        sponsored: List[bool] = []
        votes: List[float] = []

        for r in valid_rows:
            pid = str(r["id"])
            raw = r.get("embedding")
            if isinstance(raw, list) and len(raw) == 384:
                vec = np.array(raw, dtype=np.float32)
                state.raw_text_384[pid] = vec
            elif isinstance(raw, str):
                import json

                vec = np.array(json.loads(raw), dtype=np.float32)
                state.raw_text_384[pid] = vec
            else:
                vec = state.raw_text_384.get(pid)

            if vec is None or vec.shape[0] != 384:
                continue

            pids.append(pid)
            text_vecs.append(vec)
            cat_str = str(r.get("category") or "General")
            cats.append(cat_str)
            cat_ids.append(map_category_idx(cat_str))
            fmt_ids.append(map_format_idx(r.get("format")))
            sponsored.append(bool(r.get("is_sponsored")))
            votes.append(float(r.get("total_votes") or 0))

        if not pids:
            return

        vecs_128 = state.poll_session.run(
            ["poll_vec"],
            {
                "text_emb": np.stack(text_vecs).astype(np.float32),
                "cat_id": np.array(cat_ids, dtype=np.int64),
                "fmt_id": np.array(fmt_ids, dtype=np.int64),
            },
        )[0].astype(np.float32)

        state.poll_ids = pids
        state.id_to_idx = {p: i for i, p in enumerate(pids)}
        state.poll_vectors_128 = vecs_128
        state.cat_ids = np.array(cat_ids, dtype=np.int64)
        state.categories = cats
        state.sponsored_flags = np.array(sponsored, dtype=bool)
        log_v = np.log1p(np.array(votes, dtype=np.float32))
        state.pop_scores = log_v / max(1.0, float(log_v.max()))
    except Exception as exc:
        print(f"⚠️ Supabase sync skipped: {exc}")


async def fetch_user_features(user_id: str) -> Tuple[List[str], List[str]]:
    now = time.time()
    cached = state.user_cache.get(user_id)
    if cached and (now - cached[0]) < 30.0:
        return cached[1], cached[2]

    url, key = _supabase_cfg()
    if not url or not key:
        return [], []

    headers = {"apikey": key, "Authorization": f"Bearer {key}"}
    voted_pids: List[str] = []
    tags: List[str] = []

    async with httpx.AsyncClient(timeout=2.0) as client:
        v_resp = await client.get(
            f"{url}/rest/v1/votes?select=poll_id&user_id=eq.{user_id}&order=created_at.desc&limit={MAX_HIST}",
            headers=headers,
        )
        if v_resp.status_code == 200:
            voted_pids = [str(r["poll_id"]) for r in v_resp.json()]

        u_resp = await client.get(
            f"{url}/rest/v1/users?select=interest_tags&id=eq.{user_id}",
            headers=headers,
        )
        if u_resp.status_code == 200 and u_resp.json():
            tags = u_resp.json()[0].get("interest_tags") or []

    state.user_cache[user_id] = (now, voted_pids, tags)
    return voted_pids, tags


@asynccontextmanager
async def lifespan(_app: FastAPI):
    load_artifacts_and_index()
    yield


app = FastAPI(title="CrowdVote Two-Tower RecSys Feature Store", version="0.2.0", lifespan=lifespan)


@app.get("/health")
def health():
    return {
        "status": "ok",
        "model_loaded": state.user_session is not None and state.poll_session is not None,
        "quant_mode": state.quant_mode,
        "indexed_polls": len(state.poll_ids),
    }


@app.post("/recommend")
async def recommend(req: RecommendRequest):
    t0 = time.perf_counter()
    if state.user_session is None or state.poll_vectors_128 is None or len(state.poll_ids) == 0:
        raise HTTPException(status_code=503, detail="Two-Tower ONNX index not initialized")

    voted_pids, interest_tags = await fetch_user_features(req.user_id)

    hist_embs = np.zeros((1, MAX_HIST, 384), dtype=np.float32)
    hist_mask = np.zeros((1, MAX_HIST), dtype=np.float32)
    cat_hist = np.zeros((1, NUM_CATS), dtype=np.float32)
    interest_vec = np.zeros((1, NUM_CATS), dtype=np.float32)

    valid_idx = 0
    for pid in reversed(voted_pids[:MAX_HIST]):
        vec = state.raw_text_384.get(pid)
        if vec is None:
            continue
        hist_embs[0, valid_idx] = vec
        hist_mask[0, valid_idx] = 1.0
        p_pos = state.id_to_idx.get(pid)
        if p_pos is not None and state.cat_ids is not None:
            cat_hist[0, int(state.cat_ids[p_pos])] += 1.0
        valid_idx += 1

    if cat_hist.sum() > 0:
        cat_hist /= cat_hist.sum()
    for tag in interest_tags:
        interest_vec[0, map_category_idx(tag)] = 1.0

    user_vec = state.user_session.run(
        ["user_vec"],
        {
            "history_embs": hist_embs,
            "history_mask": hist_mask,
            "cat_hist": cat_hist,
            "interest_vec": interest_vec,
        },
    )[0][0]  # (128,)

    # Dot product in 128-d L2 space + slight normalized popularity tie-breaker
    sim = state.poll_vectors_128 @ user_vec
    scores = 0.85 * sim + (0.15 * state.pop_scores if state.pop_scores is not None else 0.0)

    exclude_set = set(req.exclude_poll_ids)
    # Apply filters cleanly
    if req.category and req.category != "All":
        cat_mask = np.array([c == req.category for c in state.categories], dtype=bool)
        scores = np.where(cat_mask, scores, -1e9)
    if req.only_sponsored and state.sponsored_flags is not None:
        scores = np.where(state.sponsored_flags, scores, -1e9)
    for ex_id in exclude_set:
        idx = state.id_to_idx.get(ex_id)
        if idx is not None:
            scores[idx] = -1e9

    k = min(req.top_k, len(state.poll_ids))
    top_indices = np.argsort(-scores)[:k]
    ranked_ids = [state.poll_ids[int(i)] for i in top_indices if scores[int(i)] > -1e8]

    return {
        "poll_ids": ranked_ids,
        "algo": f"two_tower_onnx_{state.quant_mode}",
        "latency_ms": round((time.perf_counter() - t0) * 1000.0, 2),
    }


@app.post("/embed-poll")
async def embed_poll(req: EmbedPollRequest):
    url, key = _supabase_cfg()
    if not url or not key or state.poll_session is None:
        return {"updated": False}

    headers = {"apikey": key, "Authorization": f"Bearer {key}"}
    async with httpx.AsyncClient(timeout=10.0) as client:
        resp = await client.get(f"{url}/rest/v1/polls?id=eq.{req.poll_id}&select=*", headers=headers)
        if resp.status_code != 200 or not resp.json():
            raise HTTPException(status_code=404, detail="Poll not found in Supabase")
        poll_row = resp.json()[0]

        if state.text_encoder is None:
            from sentence_transformers import SentenceTransformer

            state.text_encoder = SentenceTransformer("sentence-transformers/all-MiniLM-L6-v2", device="cpu")

        text = build_poll_text(poll_row)
        vec_384 = state.text_encoder.encode([text], normalize_embeddings=True)[0].astype(np.float32)

        await client.patch(
            f"{url}/rest/v1/polls?id=eq.{req.poll_id}",
            headers={**headers, "Content-Type": "application/json", "Prefer": "return=minimal"},
            json={"embedding": vec_384.tolist()},
        )

    state.raw_text_384[req.poll_id] = vec_384
    refresh_from_supabase_sync()
    return {"updated": True, "poll_id": req.poll_id}


@app.post("/reload-index")
def reload_index():
    load_artifacts_and_index()
    return {"reloaded": True, "indexed_polls": len(state.poll_ids)}
