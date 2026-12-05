"""Offline unit tests (no INDI, no network)."""
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from redbank_auto.config import load_targets, load_yaml  # noqa: E402
from redbank_auto.indi import parse_sexa  # noqa: E402
from redbank_auto.photometry import Frame, Star, differential, fit_minimum, fit_transit  # noqa: E402
from redbank_auto.planner import plan_night  # noqa: E402
from redbank_auto.variability import eclipse_dmag, transit_flux  # noqa: E402


def test_sexa():
    assert abs(parse_sexa("-12:30:00") + 12.5) < 1e-9
    assert abs(parse_sexa("2.5") - 2.5) < 1e-12


def test_plan_has_event_and_is_dark():
    site = load_yaml(ROOT / "configs/site_shenzhen.yaml")
    t = load_targets(ROOT / "configs/targets.yaml")
    p = plan_night(site, t, "2026-11-30")
    assert any(b["kind"] == "event" and b["target"] == "WASP-33 b" for b in p["blocks"])
    for b in p["blocks"]:
        assert p["dusk"] <= b["start"] < b["end"] <= p["dawn"][:19] + "9"
    # blocks do not overlap
    s = sorted(p["blocks"], key=lambda b: b["start"])
    assert all(a["end"] <= b["start"] for a, b in zip(s, s[1:]))


def _synthetic(n=150, depth=0.012, noise=0.0015, seed=1):
    """Fixed-pointing frames with a transiting target and 6 constant comparison stars."""
    rng = np.random.default_rng(seed)
    t = 2460000.5 + np.linspace(-0.12, 0.12, n)
    f = transit_flux(t, 2460000.5, 1.2198669, np.sqrt(depth), 3.69, 86.6)
    pos = {"T": (30.0, 30.0)}
    stars = [Star("T", 0, 0, 8.0)]
    comps = []
    for k in range(6):
        nm = f"C{k}"
        pos[nm] = (10.0 + 10 * k, 52.0)
        comps.append(Star(nm, 0, 0, 8.0 + 0.2 * k))
    yy, xx = np.mgrid[0:64, 0:64]
    frames = []
    for i in range(n):
        img = np.full((64, 64), 100.0)
        transp = 1 - 0.1 * np.sin(i / 20)  # common-mode transparency change, must cancel
        for s in stars + comps:
            x, y = pos[s.name]
            amp = 1e5 * 10 ** (-0.4 * (s.mag - 8)) * transp * (f[i] if s.name == "T" else 1)
            img += amp / (2 * np.pi * 1.2 ** 2) * np.exp(-((xx - x) ** 2 + (yy - y) ** 2) / (2 * 1.2 ** 2))
        img *= 1 + rng.normal(0, noise, img.shape) * 0  # keep deterministic shape
        img += rng.normal(0, 3, img.shape)
        frames.append(Frame(img, t[i], airmass=1.2))
    return frames, stars[0], comps, pos, t


def test_differential_recovers_transit():
    frames, tgt, comps, pos, t = _synthetic()
    lc = differential(frames, tgt, comps, pixel_positions=pos, recentroid=False, r_ap=4, r_in=6, r_out=8)
    flux = lc.rel_flux / np.median(lc.rel_flux)
    fit = fit_transit(t, flux, np.full_like(flux, 1e-3), None, 1.2198669, 2460000.5 + 0.002, 3.69, 86.6, rp0=0.1)
    assert abs(fit["depth"] - 0.012) < 0.0015
    assert abs(fit["tc"] - 2460000.5) * 1440 < 2.0


def test_minimum_timing():
    t = 2443200.3063 + np.linspace(-0.12, 0.12, 200)
    m = 7.0 + eclipse_dmag(t, 2443200.3063 + 0.003, 1.1952499, 1.5, 4.3 / 24)
    r = fit_minimum(t, m, np.full_like(t, 0.01))
    assert abs(r["t_min"] - (2443200.3063 + 0.003)) * 1440 < 1.0
