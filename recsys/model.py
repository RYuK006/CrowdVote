"""
CrowdVote AI — Two-Tower Neural Recommender Architecture
=========================================================
Dual-encoder retrieval & ranking architecture mapping users and polls
into a shared 128-dimensional L2-normalized embedding space.

- PollTower: Fuses 384-d all-MiniLM-L6-v2 text semantics with learned
  category & poll-format embeddings.
- UserTower: Attention-pools the user's recent voting history (384-d)
  alongside historical category affinity and explicit cold-start interests.
"""

from __future__ import annotations

from typing import Tuple
import torch
import torch.nn as nn
import torch.nn.functional as F

from features import (
    CATEGORIES,
    FORMATS,
    CAT_TO_IDX,
    FMT_TO_IDX,
    map_category_idx,
    map_format_idx,
    build_poll_text,
)


class PollTower(nn.Module):
    """Encodes poll semantic embedding + categorical structure -> 128-d L2 unit vector."""

    def __init__(
        self,
        text_dim: int = 384,
        num_categories: int = len(CATEGORIES),
        num_formats: int = len(FORMATS),
        hidden_dim: int = 256,
        embed_dim: int = 128,
        dropout: float = 0.1,
    ) -> None:
        super().__init__()
        self.cat_emb = nn.Embedding(num_categories, 16)
        self.fmt_emb = nn.Embedding(num_formats, 8)
        in_dim = text_dim + 16 + 8
        self.net = nn.Sequential(
            nn.Linear(in_dim, hidden_dim),
            nn.LayerNorm(hidden_dim),
            nn.GELU(),
            nn.Dropout(dropout),
            nn.Linear(hidden_dim, embed_dim),
        )
        # Residual linear shortcut from semantic text space so cold polls stay grounded
        self.text_proj = nn.Linear(text_dim, embed_dim, bias=False)

    def forward(
        self,
        text_emb: torch.Tensor,
        cat_id: torch.Tensor,
        fmt_id: torch.Tensor,
    ) -> torch.Tensor:
        x = torch.cat([text_emb, self.cat_emb(cat_id), self.fmt_emb(fmt_id)], dim=-1)
        out = self.net(x) + 0.35 * self.text_proj(text_emb)
        return F.normalize(out, p=2, dim=-1)


class UserTower(nn.Module):
    """
    Encodes variable-length user vote history + category affinity + cold-start interests
    into the exact 128-d shared metric space. Export-safe for ONNX Runtime.
    """

    def __init__(
        self,
        text_dim: int = 384,
        num_categories: int = len(CATEGORIES),
        hidden_dim: int = 256,
        embed_dim: int = 128,
        dropout: float = 0.1,
    ) -> None:
        super().__init__()
        self.attn_query = nn.Linear(text_dim, text_dim)
        self.attn_score = nn.Linear(text_dim, 1, bias=False)
        in_dim = text_dim + num_categories * 2
        self.net = nn.Sequential(
            nn.Linear(in_dim, hidden_dim),
            nn.LayerNorm(hidden_dim),
            nn.GELU(),
            nn.Dropout(dropout),
            nn.Linear(hidden_dim, embed_dim),
        )
        self.hist_proj = nn.Linear(text_dim, embed_dim, bias=False)

    def forward(
        self,
        history_embs: torch.Tensor,  # (B, H, 384)
        history_mask: torch.Tensor,  # (B, H) float in {0.0, 1.0}
        cat_hist: torch.Tensor,      # (B, C) normalized histogram
        interest_vec: torch.Tensor,  # (B, C) explicit cold-start multi-hot
    ) -> torch.Tensor:
        # Masked dot-product attention pooling (zero NaNs even when mask is all zeros)
        transformed = torch.tanh(self.attn_query(history_embs))
        raw_scores = self.attn_score(transformed).squeeze(-1)  # (B, H)
        masked_scores = raw_scores.masked_fill(history_mask < 0.5, -1e4)
        attn_weights = F.softmax(masked_scores, dim=-1) * history_mask
        attn_weights = attn_weights / attn_weights.sum(dim=-1, keepdim=True).clamp(min=1e-6)
        pooled_hist = torch.bmm(attn_weights.unsqueeze(1), history_embs).squeeze(1)

        x = torch.cat([pooled_hist, cat_hist, interest_vec], dim=-1)
        out = self.net(x) + 0.35 * self.hist_proj(pooled_hist)
        return F.normalize(out, p=2, dim=-1)


class TwoTowerRecSys(nn.Module):
    """Joint Dual-Encoder trained with temperature-scaled In-Batch InfoNCE loss."""

    def __init__(self, text_dim: int = 384, embed_dim: int = 128) -> None:
        super().__init__()
        self.poll_tower = PollTower(text_dim=text_dim, embed_dim=embed_dim)
        self.user_tower = UserTower(text_dim=text_dim, embed_dim=embed_dim)
        # Initialize logit_scale = ln(1 / 0.07) ~= 2.66 (CLIP / Two-Tower standard)
        self.logit_scale = nn.Parameter(torch.tensor(2.659))

    def encode_poll(
        self, text_emb: torch.Tensor, cat_id: torch.Tensor, fmt_id: torch.Tensor
    ) -> torch.Tensor:
        return self.poll_tower(text_emb, cat_id, fmt_id)

    def encode_user(
        self,
        history_embs: torch.Tensor,
        history_mask: torch.Tensor,
        cat_hist: torch.Tensor,
        interest_vec: torch.Tensor,
    ) -> torch.Tensor:
        return self.user_tower(history_embs, history_mask, cat_hist, interest_vec)

    def forward(
        self,
        history_embs: torch.Tensor,
        history_mask: torch.Tensor,
        cat_hist: torch.Tensor,
        interest_vec: torch.Tensor,
        text_emb: torch.Tensor,
        cat_id: torch.Tensor,
        fmt_id: torch.Tensor,
    ) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        user_vec = self.encode_user(history_embs, history_mask, cat_hist, interest_vec)
        poll_vec = self.encode_poll(text_emb, cat_id, fmt_id)
        scale = self.logit_scale.clamp(max=4.6052).exp()  # Cap temperature^-1 at 100
        logits = scale * (user_vec @ poll_vec.T)
        return logits, user_vec, poll_vec
