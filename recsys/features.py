"""
Zero-dependency shared feature vocabularies & text builders used across
PyTorch training (`model.py`), embedding (`embed_polls.py`), and pure-ONNX serving (`app.py`).
"""

from __future__ import annotations

from typing import Any, Dict, List

CATEGORIES: List[str] = [
    "General",
    "AI",
    "Startups",
    "Crypto",
    "Politics",
    "Science",
    "Sports",
    "Finance",
    "Tech & AI",
    "Pop Culture",
]

FORMATS: List[str] = ["choice", "versus", "scale", "rank", "open"]

CAT_TO_IDX: Dict[str, int] = {c.lower(): i for i, c in enumerate(CATEGORIES)}
FMT_TO_IDX: Dict[str, int] = {f.lower(): i for i, f in enumerate(FORMATS)}


def map_category_idx(category: str | None) -> int:
    if not category:
        return 0
    low = category.strip().lower()
    if low in CAT_TO_IDX:
        return CAT_TO_IDX[low]
    if "ai" in low or "tech" in low:
        return CAT_TO_IDX["ai"]
    if "startup" in low or "roast" in low:
        return CAT_TO_IDX["startups"]
    if "crypto" in low:
        return CAT_TO_IDX["crypto"]
    if "finance" in low:
        return CAT_TO_IDX["finance"]
    if "politic" in low:
        return CAT_TO_IDX["politics"]
    if "science" in low or "hardware" in low:
        return CAT_TO_IDX["science"]
    if "sport" in low:
        return CAT_TO_IDX["sports"]
    return 0


def map_format_idx(fmt: str | None) -> int:
    if not fmt:
        return 0
    return FMT_TO_IDX.get(fmt.strip().lower(), 0)


def build_poll_text(poll: Dict[str, Any]) -> str:
    """Builds a compact, information-dense string for semantic embedding."""
    title = str(poll.get("title") or "").strip()
    desc = str(poll.get("description") or "").strip()
    cat = str(poll.get("category") or "General").strip()
    fmt = str(poll.get("format") or "choice").strip()

    opt_parts: List[str] = []
    for opt in poll.get("options") or []:
        if isinstance(opt, dict):
            txt = opt.get("name") or opt.get("text")
            if txt:
                opt_parts.append(str(txt))
        elif isinstance(opt, str):
            opt_parts.append(opt)

    v_l = poll.get("versusLeft") or poll.get("versus_left")
    v_r = poll.get("versusRight") or poll.get("versus_right")
    if isinstance(v_l, dict) and isinstance(v_r, dict):
        left_txt = v_l.get("label") or v_l.get("text") or ""
        right_txt = v_r.get("label") or v_r.get("text") or ""
        opt_parts.append(f"{left_txt} vs {right_txt}")

    opts_str = " | ".join(opt_parts[:6])
    return f"[{cat} | {fmt}] {title}. {desc} Options: {opts_str}".strip()
