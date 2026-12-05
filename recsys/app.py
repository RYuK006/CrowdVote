"""
CrowdVote AI — FastAPI Two-Tower Feature Store & ONNX Inference Service
=======================================================================
Supports Hugging Face Spaces (ZeroGPU Gradio SDK or Docker) and local Uvicorn.
Runs quantized/FP32 ONNX Runtime inference in <15ms on CPU with an in-memory
128-d poll index, Supabase feature caching, and @spaces.GPU text encoding.
"""

from __future__ import annotations

import asyncio
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import httpx
import numpy as np
import onnxruntime as ort
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

try:
    import spaces  # type: ignore[import-not-found]
except Exception:
    spaces = None  # type: ignore[assignment]

try:
    import gradio as gr  # type: ignore[import-not-found]
except Exception:
    gr = None  # type: ignore[assignment]

from features import CATEGORIES, build_poll_text, map_category_idx, map_format_idx

ARTIFACTS_DIR = Path(__file__).resolve().parent / "artifacts"
ROOT_DIR = Path(__file__).resolve().parent.parent
MAX_HIST = 20
NUM_CATS = len(CATEGORIES)

load_dotenv(ROOT_DIR / ".env")


def _zero_gpu(duration: int = 20):
    """Apply Hugging Face @spaces.GPU decorator when running on ZeroGPU, else no-op."""
    if spaces is not None and hasattr(spaces, "GPU"):
        return spaces.GPU(duration=duration)
    return lambda fn: fn


@_zero_gpu(duration=20)
def _encode_poll_text_zero_gpu(text: str) -> List[float]:
    """Encode poll text with MiniLM-L6-v2 inside an isolated ZeroGPU worker or CPU fallback."""
    from sentence_transformers import SentenceTransformer

    dev = "cpu"
    try:
        import torch

        if torch.cuda.is_available():
            dev = "cuda"
    except Exception:
        dev = "cpu"
    encoder = SentenceTransformer("sentence-transformers/all-MiniLM-L6-v2", device=dev)
    vec = encoder.encode([text], normalize_embeddings=True)[0]
    return vec.astype(np.float32).tolist()


def _encode_poll_text(text: str) -> np.ndarray:
    """Return L2-normalized 384-d text vector using ZeroGPU when active or cached CPU encoder."""
    if spaces is not None:
        return np.array(_encode_poll_text_zero_gpu(text), dtype=np.float32)
    if state.text_encoder is None:
        from sentence_transformers import SentenceTransformer

        state.text_encoder = SentenceTransformer("sentence-transformers/all-MiniLM-L6-v2", device="cpu")
    return state.text_encoder.encode([text], normalize_embeddings=True)[0].astype(np.float32)


class RecommendRequest(BaseModel):
    user_id: str
    category: Optional[str] = None
    only_sponsored: bool = False
    exclude_poll_ids: List[str] = []
    interest_tags: List[str] = []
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
    titles: Dict[str, str] = {}                     # pid -> title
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
        titles_arr = emb_npz["titles"] if "titles" in emb_npz.files else []
        for idx, (pid, vec) in enumerate(zip(emb_npz["poll_ids"], emb_npz["embeddings"])):
            pid_str = str(pid)
            state.raw_text_384[pid_str] = vec.astype(np.float32)
            if idx < len(titles_arr):
                state.titles[pid_str] = str(titles_arr[idx])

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


def ensure_index_loaded() -> None:
    """Lazy-load ONNX sessions and poll index if lifespan was bypassed."""
    if state.user_session is None or state.poll_vectors_128 is None:
        load_artifacts_and_index()


def refresh_from_supabase_sync() -> None:
    url, key = _supabase_cfg()
    if not url or not key or state.poll_session is None:
        return
    try:
        headers = {"apikey": key, "Authorization": f"Bearer {key}"}
        resp = httpx.get(
            f"{url}/rest/v1/polls?select=id,title,category,format,status,is_sponsored,total_votes,embedding&status=in.(open,active)&limit=2000",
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
            if r.get("title"):
                state.titles[pid] = str(r["title"])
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

    async with httpx.AsyncClient(timeout=1.5) as client:
        v_req = client.get(
            f"{url}/rest/v1/votes?select=poll_id&user_id=eq.{user_id}&order=created_at.desc&limit={MAX_HIST}",
            headers=headers,
        )
        u_req = client.get(
            f"{url}/rest/v1/users?select=interest_tags&id=eq.{user_id}",
            headers=headers,
        )
        v_res, u_res = await asyncio.gather(v_req, u_req, return_exceptions=True)

        if isinstance(v_res, httpx.Response) and v_res.status_code == 200:
            voted_pids = [str(r["poll_id"]) for r in v_res.json()]
        if isinstance(u_res, httpx.Response) and u_res.status_code == 200 and u_res.json():
            tags = u_res.json()[0].get("interest_tags") or []

    if isinstance(v_res, httpx.Response) and v_res.status_code == 200:
        state.user_cache[user_id] = (now, voted_pids, tags)
    return voted_pids, tags


@asynccontextmanager
async def lifespan(_app: FastAPI):
    load_artifacts_and_index()
    yield


app = FastAPI(title="CrowdVote Two-Tower RecSys Feature Store", version="0.2.0", lifespan=lifespan)


@app.get("/health")
def health():
    ensure_index_loaded()
    return {
        "status": "ok",
        "model_loaded": state.user_session is not None and state.poll_session is not None,
        "quant_mode": state.quant_mode,
        "indexed_polls": len(state.poll_ids),
    }


async def _rank_with_two_tower(
    user_id: str,
    category: Optional[str] = None,
    only_sponsored: bool = False,
    exclude_poll_ids: Optional[List[str]] = None,
    top_k: int = 24,
    extra_interests: Optional[List[str]] = None,
) -> Dict[str, Any]:
    ensure_index_loaded()
    t0 = time.perf_counter()
    if state.user_session is None or state.poll_vectors_128 is None or len(state.poll_ids) == 0:
        raise HTTPException(status_code=503, detail="Two-Tower ONNX index not initialized")

    voted_pids, interest_tags = await fetch_user_features(user_id)
    if extra_interests:
        interest_tags = list(dict.fromkeys([*interest_tags, *extra_interests]))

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

    exclude_set = set(exclude_poll_ids or [])
    if category and category != "All":
        cat_mask = np.array([c == category for c in state.categories], dtype=bool)
        scores = np.where(cat_mask, scores, -1e9)
    if only_sponsored and state.sponsored_flags is not None:
        scores = np.where(state.sponsored_flags, scores, -1e9)
    for ex_id in exclude_set:
        idx = state.id_to_idx.get(ex_id)
        if idx is not None:
            scores[idx] = -1e9

    k = min(max(1, top_k), len(state.poll_ids))
    top_indices = np.argsort(-scores)[:k]
    kept = [int(i) for i in top_indices if scores[int(i)] > -1e8]

    return {
        "poll_ids": [state.poll_ids[i] for i in kept],
        "scores": [float(scores[i]) for i in kept],
        "algo": f"two_tower_onnx_{state.quant_mode}",
        "latency_ms": round((time.perf_counter() - t0) * 1000.0, 2),
    }


@app.post("/recommend")
async def recommend(req: RecommendRequest):
    ranked = await _rank_with_two_tower(
        user_id=req.user_id,
        category=req.category,
        only_sponsored=req.only_sponsored,
        exclude_poll_ids=req.exclude_poll_ids,
        top_k=req.top_k,
        extra_interests=req.interest_tags,
    )
    return {
        "poll_ids": ranked["poll_ids"],
        "algo": ranked["algo"],
        "latency_ms": ranked["latency_ms"],
    }


@app.post("/embed-poll")
async def embed_poll(req: EmbedPollRequest):
    ensure_index_loaded()
    url, key = _supabase_cfg()
    if not url or not key or state.poll_session is None:
        return {"updated": False}

    headers = {"apikey": key, "Authorization": f"Bearer {key}"}
    async with httpx.AsyncClient(timeout=10.0) as client:
        resp = await client.get(f"{url}/rest/v1/polls?id=eq.{req.poll_id}&select=*", headers=headers)
        if resp.status_code != 200 or not resp.json():
            raise HTTPException(status_code=404, detail="Poll not found in Supabase")
        poll_row = resp.json()[0]

        text = build_poll_text(poll_row)
        vec_384 = _encode_poll_text(text)

        await client.patch(
            f"{url}/rest/v1/polls?id=eq.{req.poll_id}",
            headers={**headers, "Content-Type": "application/json", "Prefer": "return=minimal"},
            json={"embedding": vec_384.tolist()},
        )

    state.raw_text_384[req.poll_id] = vec_384
    if poll_row.get("title"):
        state.titles[req.poll_id] = str(poll_row["title"])
    refresh_from_supabase_sync()
    return {"updated": True, "poll_id": req.poll_id}


@app.post("/reload-index")
def reload_index():
    load_artifacts_and_index()
    return {"reloaded": True, "indexed_polls": len(state.poll_ids)}


def _build_gradio_demo():
    if gr is None:
        return None

    async def ui_recommend(user_id: str, category: str, interests: List[str], top_k: int):
        res = await _rank_with_two_tower(
            user_id=(user_id or "").strip() or "cold_start_demo",
            category=None if category == "All" else category,
            top_k=int(top_k),
            extra_interests=interests or [],
        )
        rows = [
            [
                rank,
                pid,
                state.titles.get(pid, pid),
                state.categories[state.id_to_idx[pid]] if pid in state.id_to_idx else "",
                round(score, 4),
            ]
            for rank, (pid, score) in enumerate(zip(res["poll_ids"], res["scores"]), start=1)
        ]
        meta = f"**Algo:** `{res['algo']}` | **Latency:** `{res['latency_ms']} ms` | **Indexed Polls:** `{len(state.poll_ids)}`"
        return meta, rows

    def ui_semantic_probe(poll_text: str, top_k: int):
        ensure_index_loaded()
        query = (poll_text or "").strip()
        if not query or not state.raw_text_384:
            return "Enter a poll thesis to search the 383-poll index.", []
        q = _encode_poll_text(query)
        q_norm = np.linalg.norm(q)
        if q_norm > 0:
            q = q / q_norm
        scored = [
            (float(np.dot(q, state.raw_text_384[pid])), pid)
            for pid in state.poll_ids
            if pid in state.raw_text_384
        ]
        scored.sort(reverse=True)
        rows = [
            [
                rank,
                pid,
                state.titles.get(pid, pid),
                state.categories[state.id_to_idx[pid]] if pid in state.id_to_idx else "",
                round(sim, 4),
            ]
            for rank, (sim, pid) in enumerate(scored[: int(top_k)], start=1)
        ]
        mode = "ZeroGPU" if spaces is not None else "CPU"
        return f"Encoded 384-d MiniLM vector ({mode}) across `{len(state.raw_text_384)}` polls.", rows

    with gr.Blocks(title="CrowdVote AI — Two-Tower ONNX Recommender") as blocks:
        gr.Markdown(
            "# CrowdVote AI — Two-Tower ONNX Recommender\n"
            "API endpoints `/health`, `/recommend`, and `/embed-poll` run on FastAPI + ONNX Runtime CPU (`0` GPU quota used per feed fetch)."
        )
        with gr.Tab("Two-Tower ONNX Feed"):
            with gr.Row():
                uid_in = gr.Textbox(value="cold_start_demo", label="User ID (Supabase UID or cold-start ID)")
                cat_in = gr.Dropdown(choices=["All", *CATEGORIES], value="All", label="Category Filter")
                topk_in = gr.Slider(minimum=3, maximum=24, step=1, value=8, label="Top K")
            int_in = gr.CheckboxGroup(choices=list(CATEGORIES), value=["AI", "Startups"], label="Cold-Start Interest Tags")
            run_btn = gr.Button("Rank Feed with Two-Tower ONNX", variant="primary")
            meta_out = gr.Markdown()
            tbl_out = gr.Dataframe(headers=["Rank", "Poll ID", "Title", "Category", "Score"], interactive=False)
            run_btn.click(fn=ui_recommend, inputs=[uid_in, cat_in, int_in, topk_in], outputs=[meta_out, tbl_out])
        with gr.Tab("ZeroGPU Semantic Probe"):
            probe_in = gr.Textbox(label="Custom Poll Thesis", placeholder="Will open-weight models beat proprietary APIs?")
            probe_k = gr.Slider(minimum=3, maximum=15, step=1, value=5, label="Top Matches")
            probe_btn = gr.Button("Encode & Search via MiniLM-384")
            probe_meta = gr.Markdown()
            probe_tbl = gr.Dataframe(headers=["Rank", "Poll ID", "Title", "Category", "Cosine Sim"], interactive=False)
            probe_btn.click(fn=ui_semantic_probe, inputs=[probe_in, probe_k], outputs=[probe_meta, probe_tbl])
    return blocks


demo = _build_gradio_demo()
if demo is not None and gr is not None:
    try:
        app = gr.mount_gradio_app(app, demo, path="/", ssr_mode=False)
    except TypeError:
        app = gr.mount_gradio_app(app, demo, path="/")


if __name__ == "__main__":
    import uvicorn

    if spaces is not None:
        cfg = getattr(getattr(spaces, "config", None), "Config", None)
        if getattr(cfg, "zero_gpu", False) and hasattr(spaces, "zero") and hasattr(spaces.zero, "startup"):
            try:
                spaces.zero.startup()
            except Exception as exc:
                print(f"⚠️ ZeroGPU startup hook warning: {exc}")

    port = int(os.getenv("PORT", "7860"))
    uvicorn.run(app, host="0.0.0.0", port=port)
