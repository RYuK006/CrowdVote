import sys
from pathlib import Path
import numpy as np
import torch
import torch.nn.functional as F

RECSYS_DIR = Path(__file__).resolve().parent.parent
if str(RECSYS_DIR) not in sys.path:
    sys.path.insert(0, str(RECSYS_DIR))

from features import CATEGORIES, build_poll_text, map_category_idx, map_format_idx
from model import TwoTowerRecSys


def test_feature_mappers_and_text_builder():
    assert map_category_idx("Tech & AI") == map_category_idx("AI")
    assert map_category_idx("Startups & Roasts") == map_category_idx("Startups")
    assert map_format_idx("versus") == 1
    assert map_format_idx(None) == 0

    text = build_poll_text(
        {
            "title": "Will local quantized LLMs beat GPT-4o?",
            "category": "AI",
            "format": "choice",
            "options": [{"text": "Yes"}, {"text": "No"}],
        }
    )
    assert "[AI | choice]" in text
    assert "Yes | No" in text


def test_two_tower_shapes_normalization_and_cold_start_no_nan():
    model = TwoTowerRecSys(text_dim=384, embed_dim=128)
    model.eval()

    b, h = 4, 20
    hist_embs = torch.randn(b, h, 384)
    hist_mask = torch.ones(b, h)
    # Row 0 = completely cold-start (all zeros history mask)
    hist_mask[0] = 0.0
    cat_hist = torch.rand(b, len(CATEGORIES))
    interest = torch.zeros(b, len(CATEGORIES))
    interest[0, 1] = 1.0

    text_emb = torch.randn(b, 384)
    cat_id = torch.tensor([1, 2, 3, 0], dtype=torch.long)
    fmt_id = torch.tensor([0, 1, 2, 4], dtype=torch.long)

    logits, u_vec, p_vec = model(
        hist_embs, hist_mask, cat_hist, interest, text_emb, cat_id, fmt_id
    )
    assert logits.shape == (b, b)
    assert u_vec.shape == (b, 128)
    assert p_vec.shape == (b, 128)
    assert not torch.isnan(logits).any()
    assert not torch.isnan(u_vec).any()

    # Check unit L2 normalization on both towers
    u_norms = torch.norm(u_vec, p=2, dim=-1)
    p_norms = torch.norm(p_vec, p=2, dim=-1)
    assert torch.allclose(u_norms, torch.ones(b), atol=1e-5)
    assert torch.allclose(p_norms, torch.ones(b), atol=1e-5)


def test_infonce_loss_decreases_on_batch():
    torch.manual_seed(7)
    model = TwoTowerRecSys(text_dim=384, embed_dim=128)
    opt = torch.optim.AdamW(model.parameters(), lr=5e-3)

    b, h = 8, 20
    base = F.normalize(torch.randn(b, 384), dim=-1)
    hist_embs = base.unsqueeze(1).repeat(1, h, 1)
    hist_mask = torch.ones(b, h)
    cat_hist = torch.eye(b, len(CATEGORIES))
    interest = torch.zeros(b, len(CATEGORIES))
    cat_id = torch.arange(b) % len(CATEGORIES)
    fmt_id = torch.zeros(b, dtype=torch.long)
    labels = torch.arange(b)

    losses = []
    for _ in range(8):
        opt.zero_grad()
        logits, _, _ = model(hist_embs, hist_mask, cat_hist, interest, base, cat_id, fmt_id)
        loss = F.cross_entropy(logits, labels)
        loss.backward()
        opt.step()
        losses.append(float(loss.item()))

    assert losses[-1] < losses[0]
