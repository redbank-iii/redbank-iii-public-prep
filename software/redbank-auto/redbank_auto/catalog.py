"""Offline star catalogue (Tycho-2 via VizieR, cached per field as .npz).

Used by (a) the simulator gsc shim to draw the star field and (b) photometry to
pick comparison stars. On a real node the cache is prefetched while online.
"""
from __future__ import annotations

import glob
import os
from pathlib import Path

import numpy as np

DEFAULT_DIR = Path(os.environ.get("REDBANK_CATALOG_DIR", Path(__file__).resolve().parents[1] / "data" / "catalog"))


def _field_file(ra: float, dec: float, radius: float, d: Path) -> Path:
    return d / f"tyc2_{ra:07.3f}_{dec:+07.3f}_r{radius:04.1f}.npz"


def fetch_field(ra: float, dec: float, radius: float = 10.0, vmax: float = 11.5, d: Path = DEFAULT_DIR) -> Path:
    """Download Tycho-2 stars within radius (deg) of (ra, dec) and cache."""
    d.mkdir(parents=True, exist_ok=True)
    f = _field_file(ra, dec, radius, d)
    if f.exists():
        return f
    import urllib.parse, urllib.request
    server = os.environ.get("REDBANK_VIZIER", "vizier.cfa.harvard.edu")
    q = urllib.parse.urlencode({"-source": "I/259/tyc2", "-c": f"{ra:.5f} {dec:+.5f}", "-c.rd": f"{radius}",
                                "-out": "TYC1,TYC2,TYC3,RAmdeg,DEmdeg,BTmag,VTmag", "VTmag": f"<{vmax}",
                                "-out.max": "unlimited"})
    with urllib.request.urlopen(f"https://{server}/viz-bin/asu-tsv?{q}", timeout=120) as r:
        lines = r.read().decode().splitlines()
    rows = []
    for ln in lines:
        if not ln or ln.startswith("#"):
            continue
        f_ = ln.split("\t")
        if len(f_) < 7 or not f_[0].strip().isdigit():
            continue
        rows.append(f_)
    def num(x):
        try:
            return float(x)
        except ValueError:
            return np.nan
    ids = np.array([f"{int(a)}-{int(b)}-{int(c)}" for a, b, c, *_ in rows])
    rr = np.array([num(f_[3]) for f_ in rows]); dd = np.array([num(f_[4]) for f_ in rows])
    bt = np.array([num(f_[5]) for f_ in rows]); vt = np.array([num(f_[6]) for f_ in rows])
    v_j = np.where(np.isfinite(bt), vt - 0.090 * (bt - vt), vt)  # Johnson V (ESA 1997)
    bv = np.where(np.isfinite(bt), 0.850 * (bt - vt), np.nan)
    ok = np.isfinite(v_j) & np.isfinite(rr)
    np.savez_compressed(f, ra=rr[ok], dec=dd[ok],
                        v=v_j[ok], bv=bv[ok], id=ids[ok])
    return f


class Catalog:
    def __init__(self, d: Path = DEFAULT_DIR):
        ras, decs, vs, bvs, ids = [], [], [], [], []
        for f in sorted(glob.glob(str(Path(d) / "tyc2_*.npz"))):
            z = np.load(f)
            ras.append(z["ra"]); decs.append(z["dec"]); vs.append(z["v"]); bvs.append(z["bv"]); ids.append(z["id"])
        if ras:
            ra, dec, v, bv, idd = map(np.concatenate, (ras, decs, vs, bvs, ids))
            _, uniq = np.unique(idd, return_index=True)
            self.ra, self.dec, self.v, self.bv, self.id = ra[uniq], dec[uniq], v[uniq], bv[uniq], idd[uniq]
        else:
            self.ra = self.dec = self.v = self.bv = np.zeros(0)
            self.id = np.zeros(0, dtype=str)

    def cone(self, ra: float, dec: float, radius: float, vmax: float = 99.0):
        if self.ra.size == 0:
            return np.zeros(0, dtype=int)
        r0, d0 = np.radians(ra), np.radians(dec)
        r, d = np.radians(self.ra), np.radians(self.dec)
        cosd = np.sin(d0) * np.sin(d) + np.cos(d0) * np.cos(d) * np.cos(r - r0)
        sel = (cosd >= np.cos(np.radians(radius))) & (self.v <= vmax)
        return np.nonzero(sel)[0]
