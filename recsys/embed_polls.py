"""
CrowdVote AI — Poll Semantic Embedding Pipeline (RTX 3050 / CPU)
================================================================
Encodes active CrowdVote polls with `sentence-transformers/all-MiniLM-L6-v2`
into 384-d unit vectors, caches them locally for Two-Tower training & evaluation,
and optionally pushes `polls.embedding` back into Supabase pgvector via REST.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
from typing import Any, Dict, List

import httpx
import numpy as np
import torch
from dotenv import load_dotenv
from sentence_transformers import SentenceTransformer

from model import build_poll_text, map_category_idx, map_format_idx

ROOT_DIR = Path(__file__).resolve().parent.parent
ARTIFACTS_DIR = Path(__file__).resolve().parent / "artifacts"
MODEL_NAME = "sentence-transformers/all-MiniLM-L6-v2"


def load_polls_from_local() -> List[Dict[str, Any]]:
    merged: Dict[str, Dict[str, Any]] = {}
    for rel in ("server/data/polls.json", "server/data/reddit_polls_300.json"):
        path = ROOT_DIR / rel
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, list):
                for item in data:
                    if item.get("id"):
                        merged[item["id"]] = {**merged.get(item["id"], {}), **item}
    return list(merged.values())


def load_polls_from_supabase(url: str, key: str) -> List[Dict[str, Any]]:
    headers = {
        "apikey": key,
        "Authorization": f"Bearer {key}",
    }
    resp = httpx.get(
        f"{url.rstrip('/')}/rest/v1/polls?select=*&limit=2000",
        headers=headers,
        timeout=20.0,
    )
    resp.raise_for_status()
    rows = resp.json()
    out: List[Dict[str, Any]] = []
    for r in rows:
        out.append(
            {
                "id": r["id"],
                "title": r["title"],
                "description": r.get("description"),
                "category": r.get("category") or "General",
                "format": r.get("format") or "choice",
                "status": r.get("status") or "open",
                "options": r.get("options") or [],
                "versusLeft": r.get("versus_left"),
                "versusRight": r.get("versus_right"),
                "totalVotes": int(r.get("total_votes") or 0),
                "createdBy": r.get("created_by"),
                "createdAt": r.get("created_at"),
            }
        )
    return out


def push_embeddings_to_supabase(
    url: str, key: str, poll_ids: List[str], embeddings: np.ndarray
) -> int:
    headers = {
        "apikey": key,
        "Authorization": f"Bearer {key}",
        "Content-Type": "application/json",
        "Prefer": "return=minimal",
    }
    updated = 0
    with httpx.Client(timeout=15.0) as client:
        for pid, vec in zip(poll_ids, embeddings):
            resp = client.patch(
                f"{url.rstrip('/')}/rest/v1/polls?id=eq.{pid}",
                headers=headers,
                json={"embedding": vec.tolist()},
            )
            if resp.status_code in (200, 204):
                updated += 1
    return updated


def main() -> None:
    load_dotenv(ROOT_DIR / ".env")
    parser = argparse.ArgumentParser(description="Embed CrowdVote polls with MiniLM-L6-v2")
    parser.add_argument("--device", default="auto", choices=["auto", "cuda", "cpu"])
    parser.add_argument("--sync-supabase", action="store_true", help="Push 384-d vectors to Supabase pgvector")
    parser.add_argument("--batch-size", type=int, default=64)
    args = parser.parse_args()

    device = "cuda" if (args.device == "auto" and torch.cuda.is_available()) else ("cpu" if args.device == "auto" else args.device)
    supa_url = os.getenv("SUPABASE_URL") or os.getenv("VITE_SUPABASE_URL") or ""
    supa_key = os.getenv("SUPABASE_SERVICE_ROLE_KEY") or ""

    if supa_url and supa_key:
        try:
            polls = load_polls_from_supabase(supa_url, supa_key)
            source = "supabase"
        except Exception as exc:
            print(f"⚠️ Could not fetch polls from Supabase ({exc}); falling back to local JSON.")
            polls = load_polls_from_local()
            source = "local_json"
    else:
        polls = load_polls_from_local()
        source = "local_json"

    if not polls:
        raise RuntimeError("No polls found to embed!")

    texts = [build_poll_text(p) for p in polls]
    poll_ids = np.array([str(p["id"]) for p in polls])
    cat_ids = np.array([map_category_idx(p.get("category") or ("Sports" if p.get("matchTime") else "General")) for p in polls], dtype=np.int64)
    fmt_ids = np.array([map_format_idx(p.get("format")) for p in polls], dtype=np.int64)
    total_votes = np.array([int(p.get("totalVotes") or 0) for p in polls], dtype=np.int64)
    categories = np.array([str(p.get("category") or ("Sports" if p.get("matchTime") else "General")) for p in polls])
    titles = np.array([str(p.get("title") or "") for p in polls])

    print(f"🚀 Encoding {len(polls)} polls ({source}) on device={device} using {MODEL_NAME}...")
    encoder = SentenceTransformer(MODEL_NAME, device=device)
    embeddings = encoder.encode(
        texts,
        batch_size=args.batch_size,
        normalize_embeddings=True,
        show_progress_bar=True,
    ).astype(np.float32)

    ARTIFACTS_DIR.mkdir(parents=True, exist_ok=True)
    out_path = ARTIFACTS_DIR / "poll_embeddings.npz"
    np.savez(
        out_path,
        poll_ids=poll_ids,
        embeddings=embeddings,
        cat_ids=cat_ids,
        fmt_ids=fmt_ids,
        total_votes=total_votes,
        categories=categories,
        titles=titles,
    )
    print(f"✅ Saved {embeddings.shape} embeddings cache -> {out_path}")

    if args.sync_supabase and supa_url and supa_key:
        count = push_embeddings_to_supabase(supa_url, supa_key, poll_ids.tolist(), embeddings)
        print(f"⚡ Synchronized {count}/{len(polls)} embeddings into Supabase pgvector.")


if __name__ == "__main__":
    main()
