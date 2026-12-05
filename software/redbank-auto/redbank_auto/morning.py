"""Morning pipeline: photometry of last night's frames, light curves, AAVSO files, night report."""
from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path

import numpy as np
from astropy.io import fits
from astropy.time import Time
from astropy.wcs import WCS

from .catalog import Catalog
from .photometry import (Frame, Star, aavso_exoplanet, aavso_extended, bjd_tdb, differential, fit_minimum,
                         fit_transit, hjd, select_comparisons)
from .planner import location
from .variability import delta_mag


def _read_jsonl(p: Path):
    if not p.exists():
        return []
    return [json.loads(x) for x in p.read_text().splitlines() if x.strip()]


def load_frames(run: Path, recs: list[dict]) -> list[Frame]:
    out = []
    for r in recs:
        f = run / r["file"]
        with fits.open(f) as hd:
            h = hd[1].header if len(hd) > 1 else hd[0].header
            d = (hd[1].data if len(hd) > 1 else hd[0].data).astype(np.float32)
        out.append(Frame(d, float(h["JD-MID"]), WCS(h), float(h.get("AIRMASS", np.nan)),
                         dict(n_stars=r.get("n_stars"), file=r["file"])))
    return out


def analyse_target(run: Path, t, recs, site, log, cat: Catalog, outdir: Path):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    frames = load_frames(run, recs)
    if len(frames) < 10:
        return None
    ref = max(frames, key=lambda f: f.meta.get("n_stars") or 0)
    vt = float(t.raw.get("mag", 8))
    target = Star(t.name, t.coord.ra.deg, t.coord.dec.deg, vt)
    comps = select_comparisons(cat, target, ref.wcs, ref.data.shape, vt)
    if len(comps) < 3:
        log(f"{t.name}: only {len(comps)} comparison stars", level="WARN")
        return None
    check = comps.pop(len(comps) // 2)
    lc = differential(frames, target, comps, check=check, r_ap=4.0, r_in=8, r_out=13)
    loc = location(site)
    g = lc.good()
    res = dict(target=t.name, type=t.raw.get("type"), n_frames=len(frames), n_good=int(g.sum()),
               n_comps=len(lc.comps), comps=[c.name for c in lc.comps], check=check.name,
               comps_rejected=lc.info["comps_rejected"],
               check_rms_mag=float(np.nanstd(lc.kmag[g])), flagged_clouds=int(((lc.flags & 2) > 0).sum()))
    safe = t.name.replace(" ", "_")
    files = {}
    hj = hjd(lc.jd, target.ra, target.dec, loc)
    files["aavso_extended"] = aavso_extended(lc, outdir / f"{safe}_aavso_extended.txt", hjd_vals=hj).name
    fig, ax = plt.subplots(2, 1, figsize=(9, 7), sharex=True, gridspec_kw=dict(height_ratios=[3, 1]))
    tt = (lc.jd - lc.jd[0]) * 24
    if t.raw.get("type") == "transit":
        bjd = bjd_tdb(lc.jd, target.ra, target.dec, loc)
        flux = lc.rel_flux / np.nanmedian(lc.rel_flux[g])
        ferr = lc.rel_err / np.nanmedian(lc.rel_flux[g])
        n = np.round((np.median(bjd) - t.epoch) / t.period)
        tc_pred = t.epoch + n * t.period
        fit = fit_transit(bjd[g], flux[g], ferr[g], lc.airmass[g], t.period, tc_pred, t.a, t.inc, rp0=t.rp,
                          exp_time_d=float(t.raw.get("exposure_s", 60)) / 86400)
        oc = (fit["tc"] - tc_pred) * 1440
        res.update(tc_bjd=fit["tc"], tc_err_min=fit["tc_err"] * 1440, tc_pred=tc_pred, oc_min=oc, rp=fit["rp"],
                   rp_err=fit["rp_err"], depth=fit["depth"], depth_err=fit["depth_err"], rms_ppm=fit["rms"] * 1e6,
                   rp_catalog=t.rp)
        files["aavso_exoplanet"] = aavso_exoplanet(
            t.name, bjd[g], fit["detrended"], ferr[g], lc.airmass[g], outdir / f"{safe}_aavso_exoplanet.txt",
            comps=lc.comps, exptime=t.raw.get("exposure_s", 60),
            priors=dict(Period=t.period, a_Rs=t.a, inc=t.inc),
            results=dict(Tc=f"{fit['tc']:.5f}+-{fit['tc_err']:.5f}", RpRs=f"{fit['rp']:.4f}+-{fit['rp_err']:.4f}")).name
        hrs = (bjd[g] - tc_pred) * 24
        ax[0].errorbar(hrs, fit["detrended"], ferr[g], fmt=".", ms=3, color="0.45", elinewidth=0.4, label="detrended flux")
        ax[0].plot(hrs, fit["model"], "-", color="C3",
                   label=f"fit: depth {fit['depth'] * 100:.2f}±{fit['depth_err'] * 100:.2f}%, O−C {oc:+.1f}±{fit['tc_err'] * 1440:.1f} min")
        ax[0].axvline(0, color="C0", ls=":", lw=0.8, label="predicted mid-transit")
        ax[0].set_ylabel("relative flux")
        ax[1].plot(hrs, lc.kmag[g] - np.nanmedian(lc.kmag[g]), ".", ms=2, color="C2")
        ax[1].set_ylabel("check Δmag")
        ax[1].set_xlabel("hours from predicted mid-transit (BJD_TDB)")
    else:
        ax[0].errorbar(tt[g], lc.mag[g], lc.err[g], fmt=".", ms=3, color="0.4", elinewidth=0.4)
        ax[0].invert_yaxis()
        ax[0].set_ylabel("V (ensemble, TG)")
        if t.raw.get("type") == "eclipsing":
            try:
                m = fit_minimum(hj[g], lc.mag[g], lc.err[g])
                n = np.round((m["t_min"] - t.epoch) / t.period)
                pred = t.epoch + n * t.period
                res.update(t_min_hjd=m["t_min"], t_min_err_min=m["t_min_err"] * 1440, pred_hjd=pred,
                           oc_min=(m["t_min"] - pred) * 1440, depth_mag=m["depth_mag"])
                ax[0].axvline((m["t_min"] - hj[0]) * 24, color="C3", ls="--",
                              label=f"Min I HJD {m['t_min']:.4f}, O−C {(m['t_min'] - pred) * 1440:+.1f} min")
                ax[0].legend(fontsize=8)
            except ValueError as e:
                res["minimum"] = f"not covered: {e}"
        res.update(mean_mag=float(np.nanmedian(lc.mag[g])), rms_mag=float(np.nanstd(lc.mag[g])))
        ax[1].plot(tt[g], lc.kmag[g] - np.nanmedian(lc.kmag[g]), ".", ms=2, color="C2")
        ax[1].set_ylabel("check Δmag")
        ax[1].set_xlabel(f"hours since {Time(lc.jd[0], format='jd').isot[:16]} UTC")
    ax[0].set_title(f"{t.name} — {Time(lc.jd[0], format='jd').isot[:10]} — {len(lc.comps)} comps, check {check.name}")
    if t.raw.get("type") == "transit":
        ax[0].legend(fontsize=8)
    fig.tight_layout()
    files["plot"] = f"{safe}_lightcurve.png"
    fig.savefig(outdir / files["plot"], dpi=110)
    plt.close(fig)
    # machine-readable light curve
    np.savetxt(outdir / f"{safe}_lightcurve.csv",
               np.c_[lc.jd, hj, lc.mag, lc.err, lc.kmag, lc.airmass, lc.flags],
               delimiter=",", header="jd_utc_mid,hjd,mag,err,check_mag,airmass,flags", fmt="%.6f", comments="")
    files["csv"] = f"{safe}_lightcurve.csv"
    res["files"] = files
    return res


def night_plots(run: Path, frames: list[dict], events: list[dict], outdir: Path):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    if not frames:
        return None
    t = Time([f["t_start"] for f in frames]).datetime
    fig, ax = plt.subplots(2, 1, figsize=(10, 5.5), sharex=True)
    by = defaultdict(list)
    for i, f in enumerate(frames):
        by[f["target"]].append(i)
    for name, idx in by.items():
        ax[0].plot([t[i] for i in idx], [frames[i]["n_stars"] for i in idx], ".", ms=3, label=name)
        ax[1].plot([t[i] for i in idx], [frames[i].get("drift_arcmin", np.nan) for i in idx], ".", ms=3)
    for e in events:
        if e.get("event") == "weather_hold":
            ax[0].axvline(Time(e["t"]).datetime, color="C3", lw=0.8, ls="--")
        if e.get("event") == "weather_clear":
            ax[0].axvline(Time(e["t"]).datetime, color="C2", lw=0.8, ls="--")
        if e.get("event") == "sim_fault":
            ax[0].axvline(Time(e["t"]).datetime, color="k", lw=0.8, ls=":")
    ax[0].set_ylabel("stars detected")
    ax[0].set_yscale("symlog", linthresh=10)
    ax[0].legend(fontsize=7, ncol=3)
    ax[0].set_title("Cloud monitor (red = hold, green = clear, dotted = injected fault)")
    ax[1].set_ylabel("pointing offset (')")
    ax[1].set_xlabel("UTC")
    fig.autofmt_xdate()
    fig.tight_layout()
    fig.savefig(outdir / "night_monitor.png", dpi=110)
    plt.close(fig)
    return "night_monitor.png"


def morning(run: Path, site, equip, targets, log):
    run = Path(run)
    log.set_state("MORNING")
    log("morning pipeline: photometry + report", event="morning_start")
    outdir = run / "products"
    outdir.mkdir(exist_ok=True)
    frames = [f for f in _read_jsonl(run / "frames.jsonl") if f.get("kind") == "science"]
    events = _read_jsonl(run / "night.jsonl")
    plan = json.loads((run / "plan.json").read_text())
    blocks = json.loads((run / "blocks.json").read_text()) if (run / "blocks.json").exists() else []
    tmap = {t.name: t for t in targets}
    cat = Catalog()
    results = []
    by = defaultdict(list)
    for f in frames:
        if f.get("file"):
            by[f["target"]].append(f)
    for name, recs in by.items():
        try:
            r = analyse_target(run, tmap[name], recs, site, log, cat, outdir)
            if r:
                results.append(r)
                log(f"photometry {name}: {r['n_good']}/{r['n_frames']} frames, {r['n_comps']} comps, "
                    f"check rms {r['check_rms_mag']:.3f} mag", event="photometry")
        except Exception as e:  # noqa: BLE001
            import traceback
            log(f"photometry {name} failed: {e!r}", level="WARN", event="photometry_fail", tb=traceback.format_exc()[-600:])
    monitor = night_plots(run, frames, events, outdir)
    (outdir / "results.json").write_text(json.dumps(results, indent=1, default=float))
    from .report import write_report
    rp = write_report(run, plan, blocks, frames, events, results, monitor, tmap)
    log(f"night report written: {rp}", event="report")
    return results
