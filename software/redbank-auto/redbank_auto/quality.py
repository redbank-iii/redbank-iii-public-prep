"""Frame quality: star count, FWHM, background. Star count drives the cloud monitor."""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import sep


@dataclass
class Quality:
    n_stars: int
    fwhm_px: float
    background: float
    rms: float
    saturated_frac: float


def debayer_green(data: np.ndarray, pattern: str | None) -> np.ndarray:
    """Return a half-resolution green image from an OSC frame (mean of the two G sites)."""
    if not pattern:
        return data
    p = pattern.upper()
    g = [(i // 2, i % 2) for i, ch in enumerate(p) if ch == "G"]
    a = data[g[0][0]::2, g[0][1]::2].astype(np.float32)
    b = data[g[1][0]::2, g[1][1]::2].astype(np.float32)
    h, w = min(a.shape[0], b.shape[0]), min(a.shape[1], b.shape[1])
    return 0.5 * (a[:h, :w] + b[:h, :w])


def measure(data: np.ndarray, thresh_sigma: float = 5.0, maxval: float = 65000) -> Quality:
    d = np.ascontiguousarray(data, dtype=np.float32)
    bk = sep.Background(d, bw=128, bh=128)
    s = d - bk.back()
    sep.set_extract_pixstack(2_000_000)
    try:
        obj = sep.extract(s, thresh_sigma, err=bk.globalrms, minarea=4)
    except Exception:  # noqa: BLE001  (too many objects etc.)
        obj = np.zeros(0, dtype=[("a", float), ("flux", float), ("peak", float)])
    good = obj[(obj["flux"] > 0)] if len(obj) else obj
    fwhm = float(np.median(2.3548 * good["a"])) if len(good) else float("nan")
    sat = float((d >= 0.98 * maxval).mean())
    return Quality(int(len(good)), fwhm, float(bk.globalback), float(bk.globalrms), sat)
