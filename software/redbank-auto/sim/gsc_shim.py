#!/usr/bin/env python3
"""Drop-in replacement for the `gsc` binary that INDI's CCD simulator calls.

    gsc -c RA DEC -r RADIUS_ARCMIN -m MIN MAX -n N

Stars come from the cached Tycho-2 fields (redbank_auto.catalog). The simulation
state file ($REDBANK_SIM_STATE, JSON) supplies the virtual time, a cloud
extinction (mag) and variable-star injections, so the simulated sky changes
during an accelerated night.
"""
import json, math, os, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import numpy as np  # noqa: E402
from redbank_auto.catalog import Catalog  # noqa: E402
from redbank_auto.variability import delta_mag  # noqa: E402


def main(argv):
    a = dict(ra=0.0, dec=0.0, r=10.0, mmin=0.0, mmax=11.0, n=3000)
    i = 0
    while i < len(argv):
        if argv[i] == "-c":
            a["ra"], a["dec"] = float(argv[i + 1]), float(argv[i + 2]); i += 3
        elif argv[i] == "-r":
            a["r"] = float(argv[i + 1]); i += 2
        elif argv[i] == "-m":
            a["mmin"], a["mmax"] = float(argv[i + 1]), float(argv[i + 2]); i += 3
        elif argv[i] == "-n":
            a["n"] = int(argv[i + 1]); i += 2
        else:
            i += 1
    state = {}
    sp = os.environ.get("REDBANK_SIM_STATE")
    if sp and os.path.exists(sp):
        try:
            state = json.load(open(sp))
        except Exception:
            state = {}
    ext = float(state.get("extinction_mag", 0.0))
    cat = Catalog()
    idx = cat.cone(a["ra"], a["dec"], a["r"] / 60.0)
    mags = cat.v[idx].copy()
    jd = state.get("jd")
    for inj in state.get("inject", []):
        d = np.hypot((cat.ra[idx] - inj["ra"]) * math.cos(math.radians(inj["dec"])), cat.dec[idx] - inj["dec"])
        j = np.nonzero(d < 20 / 3600)[0]
        if j.size and jd is not None:
            mags[j] = inj.get("mag", mags[j]) + delta_mag(inj, jd)
    mags = mags + ext
    keep = (mags >= a["mmin"]) & (mags <= a["mmax"])
    idx, mags = idx[keep], mags[keep]
    order = np.argsort(mags)[: a["n"]]
    out = sys.stdout
    for k in order:
        j = idx[k]
        # %10s %f %f %f %f %f %d %d %4s %2s %f %d
        out.write(f"{('T' + str(j))[:10]:>10s} {cat.ra[j]:10.6f} {cat.dec[j]:+10.6f} 0.1 {mags[k]:6.3f} 0.05 0 0 XXXX 00 0.0 0\n")


if __name__ == "__main__":
    main(sys.argv[1:])
