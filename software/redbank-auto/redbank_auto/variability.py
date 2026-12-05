"""Light-curve models for known periodic targets (eclipsing binaries, transits).

Used by the planner (event windows), by the simulator (injection) and by the
morning pipeline (predicted event time for O-C).
"""
from __future__ import annotations

import math

import numpy as np


def phase(jd, epoch, period):
    """Phase in [-0.5, 0.5) relative to epoch (primary minimum / mid-transit)."""
    return ((np.asarray(jd) - epoch) / period + 0.5) % 1.0 - 0.5


def next_events(jd_start, jd_end, epoch, period):
    n0 = math.ceil((jd_start - epoch) / period)
    out = []
    n = n0
    while epoch + n * period <= jd_end:
        out.append(epoch + n * period)
        n += 1
    return out


def eclipse_dmag(jd, epoch, period, depth_mag, duration_d, depth2_mag=0.0):
    """Smooth eclipse profile: depth*cos^1.5 shape over the total duration (no secondary by default)."""
    ph = phase(jd, epoch, period)
    w = duration_d / period
    x = np.abs(ph) / (w / 2)
    dm = np.where(x < 1, depth_mag * np.cos(np.clip(x, 0, 1) * math.pi / 2) ** 1.5, 0.0)
    if depth2_mag:
        ph2 = phase(jd, epoch + period / 2, period)
        x2 = np.abs(ph2) / (w / 2)
        dm = dm + np.where(x2 < 1, depth2_mag * np.cos(np.clip(x2, 0, 1) * math.pi / 2) ** 1.5, 0.0)
    return dm


def transit_flux(jd, epoch, period, rp, a, inc, u=(0.4, 0.25), exp_time_d=0.0):
    import batman  # local import: optional dependency
    p = batman.TransitParams()
    p.t0, p.per, p.rp, p.a, p.inc, p.ecc, p.w = 0.0, period, rp, a, inc, 0.0, 90.0
    p.u, p.limb_dark = list(u), "quadratic"
    t = phase(jd, epoch, period) * period
    tt = np.atleast_1d(np.asarray(t, float))
    if exp_time_d > 0:
        m = batman.TransitModel(p, tt, supersample_factor=7, exp_time=exp_time_d)
    else:
        m = batman.TransitModel(p, tt)
    return m.light_curve(p)


def transit_duration(period, rp, a, inc):
    b = a * math.cos(math.radians(inc))
    return period / math.pi * math.asin(math.sqrt((1 + rp) ** 2 - b ** 2) / (a * math.sin(math.radians(inc))))


def delta_mag(t: dict, jd):
    """Magnitude change of a target dict (as in targets.yaml) at jd."""
    kind = t.get("type")
    if kind == "eclipsing":
        return eclipse_dmag(jd, t["epoch"], t["period"], t["depth_mag"], t["duration_h"] / 24, t.get("depth2_mag", 0.0))
    if kind == "transit":
        f = transit_flux(jd, t["epoch"], t["period"], t["rp"], t["a"], t["inc"])
        return -2.5 * np.log10(f)
    return np.zeros_like(np.asarray(jd, float))


def event_duration_d(t: dict) -> float:
    if t.get("type") == "transit":
        return transit_duration(t["period"], t["rp"], t["a"], t["inc"])
    return t.get("duration_h", 0) / 24
