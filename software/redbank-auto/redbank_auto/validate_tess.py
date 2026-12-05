"""Validation on public archive data: TESS FFI cutouts (TESScut) of a known transiting planet.

Runs the same ensemble differential photometry as the morning pipeline, then
  1. finds the period blind with BLS over the whole sector,
  2. fits a transit model (Rp/R*, a/R*, i, Tc) to the phase-folded light curve,
  3. picks one transit as 'last night' and produces the single-night product
     (light curve, mid-time O-C, AAVSO exoplanet file),
and compares everything with literature values.
"""
from __future__ import annotations

import glob
import json
import urllib.request
import zipfile
from pathlib import Path

import numpy as np
import sep
from astropy.io import fits
from astropy.wcs import WCS

from .config import ROOT
from .photometry import Frame, Star, aavso_exoplanet, bls_period, differential, fit_transit

KNOWN = {
    "HD 189733": dict(
        ra=300.18213, dec=22.71086, planet="HD 189733 b",
        # Winn et al. 2007, AJ 133, 1828 (TLC V), Table 3 and Eq. 5; Agol et al. 2010 period
        lit=dict(P=2.21857567, P_err=0.00000015, P_ref="Agol et al. 2010",
                 rp=0.1575, rp_err=0.0017, a=8.90, a_err=0.27, inc=85.76, inc_err=0.29, T14_h=1.827, T14_err_h=0.029,
                 Tc=2460484.791432, Tc_err=0.00010, Tc_ref="NASA Exoplanet Watch O-C ephemeris (AAVSO + TESS), "
                 "P = 2.218574943 d", P_eph=2.218574943,
                 ref="Winn et al. 2007, AJ 133, 1828, Table 3"),
        u=(0.45, 0.18),  # quadratic LD, TESS band, Teff~5050 K logg 4.6 (Claret 2017)
    ),
}


def tic_contamination(ra, dec, radius_arcsec):
    """Flux ratio of TIC neighbours within radius to the target (TESS band). Cached; falls back to TIC contratio."""
    cache = ROOT / "data" / "tess" / f"tic_{ra:.4f}_{dec:.4f}_{radius_arcsec:.0f}.json"
    if cache.exists():
        d = json.loads(cache.read_text())
        return d["ratio"], d["source"]
    try:
        from astroquery.mast import Catalogs
        t = Catalogs.query_region(f"{ra} {dec}", radius=radius_arcsec / 3600, catalog="TIC")
        t.sort("dstArcSec")
        tm = np.array(t["Tmag"], float)
        ratio = float(np.nansum(10 ** (-0.4 * (tm[1:] - tm[0]))))
        src = f"TIC v8，{len(t) - 1} 颗邻星在 {radius_arcsec:.0f}″ 内（未按 PSF 加权，是上限）"
    except Exception as e:  # noqa: BLE001
        ratio, src = 0.0, f"未能查询 TIC（{e}），未校正"
    cache.write_text(json.dumps(dict(ratio=ratio, source=src)))
    return ratio, src


def fetch_cutout(ra, dec, sector, size, d: Path) -> Path:
    d.mkdir(parents=True, exist_ok=True)
    have = glob.glob(str(d / f"tess-s{sector:04d}-*_{ra:.6f}_{dec:.6f}_{size}x{size}_astrocut.fits"))
    if have:
        return Path(have[0])
    url = f"https://mast.stsci.edu/tesscut/api/v0.1/astrocut?ra={ra}&dec={dec}&y={size}&x={size}&sector={sector}"
    zp = d / "cut.zip"
    urllib.request.urlretrieve(url, zp)
    with zipfile.ZipFile(zp) as z:
        name = z.namelist()[0]
        z.extractall(d)
    zp.unlink()
    return d / name


def validate(out: Path, target: str = "HD 189733", sector: int | None = 41, size: int = 41, ap=(2.5, 7, 12)):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    k = KNOWN[target]
    lit = k["lit"]
    out.mkdir(parents=True, exist_ok=True)
    sector = sector or 41
    f = fetch_cutout(k["ra"], k["dec"], sector, size, ROOT / "data" / "tess")
    hd = fits.open(f)
    tab = hd[1].data
    w = WCS(hd[2].header)
    good = (tab["QUALITY"] == 0) & np.isfinite(tab["TIME"]) & np.all(np.isfinite(tab["FLUX"]), axis=(1, 2))
    cube = tab["FLUX"][good].astype(np.float32)
    btjd = tab["TIME"][good]
    bjd = btjd + 2457000.0  # TESS TIME is BJD_TDB - 2457000 for the target position
    med = np.median(cube, axis=0)

    # stars: target from WCS, comparisons = brightest isolated stars detected in the median image
    tx, ty = (float(v) for v in w.world_to_pixel_values(k["ra"], k["dec"]))
    bkg = sep.Background(np.ascontiguousarray(med))
    obj = sep.extract(np.ascontiguousarray(med) - bkg.back(), 10, err=bkg.globalrms, minarea=3)
    obj = obj[np.argsort(-obj["flux"])]
    pos = {target: (tx, ty)}
    comps = []
    for o in obj:
        x, y = float(o["x"]), float(o["y"])
        if np.hypot(x - tx, y - ty) < 8 or x < 8 or y < 8 or x > size - 9 or y > size - 9:
            continue
        if any(np.hypot(x - px, y - py) < 6 for px, py in pos.values()):
            continue
        name = f"C{len(comps) + 1}"
        pos[name] = (x, y)
        comps.append(Star(name, 0, 0, None))
        if len(comps) >= 8:
            break
    frames = [Frame(cube[i], float(bjd[i])) for i in range(len(bjd))]
    lc = differential(frames, Star(target, k["ra"], k["dec"]), comps, pixel_positions=pos, recentroid=False,
                      r_ap=ap[0], r_in=ap[1], r_out=ap[2], maxval=1e9)
    flux = lc.rel_flux / np.nanmedian(lc.rel_flux)
    ferr = lc.rel_err / np.nanmedian(lc.rel_flux)
    ok = np.isfinite(flux) & np.isfinite(ferr)
    t, flux, ferr = bjd[ok], flux[ok], ferr[ok]
    # 1-day running median detrend (transit lasts 1.8 h), clip outliers
    trend = np.array([np.median(flux[np.abs(t - ti) < 0.5]) for ti in t])
    fd = flux / trend
    clip = np.abs(fd - 1) < 5 * 1.4826 * np.median(np.abs(fd - 1))
    clip |= fd < 1  # never clip in-transit points
    t, fd, ferr, flux, trend = t[clip], fd[clip], ferr[clip], flux[clip], trend[clip]

    # 1) blind period search
    sig0 = 1.4826 * np.median(np.abs(fd - np.median(fd)))
    bls = bls_period(t, fd, pmin=0.8, pmax=8.0, dy=np.full_like(fd, sig0))
    P = bls["period"]
    # 2) re-detrend with transits masked, then fit the folded light curve
    ph = ((t - bls["t0"]) / P + 0.5) % 1 - 0.5
    intr = np.abs(ph * P) < 0.06
    trend2 = np.array([np.median(flux[(np.abs(t - ti) < 0.5) & ~intr]) for ti in t])
    fd2 = flux / trend2
    # empirical per-point error (TESS fluxes are e-/s, so photon-noise estimates from counts do not apply)
    sig = 1.4826 * np.median(np.abs(fd2[~intr] - np.median(fd2[~intr])))
    ferr = np.full_like(fd2, sig)
    n0 = np.round((t - bls["t0"]) / P)
    tref_epoch = int(np.median(n0))
    t0_guess = bls["t0"] + tref_epoch * P
    fit = fit_transit(t, fd2, ferr, None, P, t0_guess, lit["a"], lit["inc"], rp0=np.sqrt(max(bls["depth"], 1e-4)),
                      u=k["u"], fit_geometry=True, exp_time_d=600 / 86400)
    from .variability import transit_duration
    T14 = transit_duration(P, fit["rp"], fit["a"], fit["inc"]) * 24
    # transit times per epoch -> refined linear ephemeris
    tcs = []
    for n in sorted(set(n0.astype(int))):
        sel = (np.abs(t - (bls["t0"] + n * P)) < 0.15)
        if sel.sum() < 15 or (np.abs(ph[sel] * P) < 0.03).sum() < 4:
            continue
        try:
            fn = fit_transit(t[sel], fd2[sel], ferr[sel], None, P, bls["t0"] + n * P, fit["a"], fit["inc"],
                             rp0=fit["rp"], u=k["u"], exp_time_d=600 / 86400)
            if fn["tc_err"] < 0.01:
                tcs.append((n, fn["tc"], fn["tc_err"]))
        except Exception:  # noqa: BLE001
            pass
    tcs = np.array(tcs)
    A = np.vstack([np.ones(len(tcs)), tcs[:, 0]]).T
    W = 1 / tcs[:, 2] ** 2
    cov = np.linalg.inv(A.T @ (A * W[:, None]))
    sol = cov @ (A.T @ (W * tcs[:, 1]))
    P_lin, P_lin_err = sol[1], np.sqrt(cov[1, 1])
    # literature prediction of a TESS-epoch transit (Winn 2007 epoch propagated with Agol 2010 period)
    n_lit = np.round((fit["tc"] - lit["Tc"]) / lit["P_eph"])
    tc_pred = lit["Tc"] + n_lit * lit["P_eph"]
    tc_pred_err = lit["Tc_err"]

    # 3) one transit = "last night"
    night_n, night_tc, _ = tcs[len(tcs) // 2]
    sel = np.abs(t - night_tc) < 0.25
    nfit = fit_transit(t[sel], flux[sel], ferr[sel], None, P_lin, night_tc, fit["a"], fit["inc"], rp0=fit["rp"], u=k["u"], exp_time_d=600 / 86400)
    n_lit1 = np.round((nfit["tc"] - lit["Tc"]) / lit["P_eph"])
    oc_min = (nfit["tc"] - (lit["Tc"] + n_lit1 * lit["P_eph"])) * 1440
    aavso_exoplanet(k["planet"], t[sel], nfit["detrended"], ferr[sel], np.ones(sel.sum()),
                    out / "aavso_exoplanet_single_night.txt", filt="TESS", exptime=600,
                    priors=dict(Period=f"{P_lin:.7f}", a_Rs=f"{fit['a']:.2f}", inc=f"{fit['inc']:.2f}",
                                u1=k["u"][0], u2=k["u"][1]),
                    results=dict(Tc=f"{nfit['tc']:.5f}+-{nfit['tc_err']:.5f}", RpRs=f"{nfit['rp']:.4f}+-{nfit['rp_err']:.4f}"))

    # dilution by neighbours inside the aperture (TESS pixels are 21"): sum TIC fluxes within r_ap
    contam, contam_src = tic_contamination(k["ra"], k["dec"], ap[0] * 21.0)
    corr = np.sqrt(1 + contam)
    rp_c, rp_c_err = fit["rp"] * corr, fit["rp_err"] * corr

    def cmp(name, val, err, lv, le, unit=""):
        diff = val - lv
        sig = abs(diff) / np.hypot(err, le) if np.hypot(err, le) > 0 else np.inf
        return dict(quantity=name, measured=val, err=err, literature=lv, lit_err=le, diff=diff, sigma=sig, unit=unit)

    rows = [
        cmp("Period, BLS blind (d)", P, bls["period_err"], lit["P"], lit["P_err"]),
        cmp("Period, transit timing (d)", P_lin, P_lin_err, lit["P"], lit["P_err"]),
        cmp("Rp/R* (no dilution correction)", fit["rp"], fit["rp_err"], lit["rp"], lit["rp_err"]),
        cmp(f"Rp/R* (dilution-corrected, contamination {contam:.3f})", rp_c, rp_c_err, lit["rp"], lit["rp_err"]),
        cmp("Depth (Rp/R*)^2, corrected", rp_c ** 2, 2 * rp_c * rp_c_err, lit["rp"] ** 2, 2 * lit["rp"] * lit["rp_err"]),
        cmp("a/R*", fit["a"], fit["a_err"], lit["a"], lit["a_err"]),
        cmp("Inclination (deg)", fit["inc"], fit["inc_err"], lit["inc"], lit["inc_err"]),
        cmp("T14 (h)", T14, 0.0, lit["T14_h"], lit["T14_err_h"]),
        cmp("Mid-transit O-C vs ephemeris (min)", (fit["tc"] - tc_pred) * 1440, fit["tc_err"] * 1440, 0.0, tc_pred_err * 1440),
    ]
    summary = dict(target=k["planet"], sector=sector, cutout=f.name, n_cadences=int(len(t)), n_comps=lc.info["n_comps_used"],
                   comps_rejected=lc.info["comps_rejected"], bls=dict(period=P, depth=bls["depth"], depth_snr=bls["snr"]),
                   contamination=dict(ratio=contam, source=contam_src, aperture_arcsec=ap[0] * 21.0),
                   n_transits_timed=int(len(tcs)), literature=lit, comparison=rows,
                   single_night=dict(epoch=int(night_n), tc=nfit["tc"], tc_err=nfit["tc_err"], rp=nfit["rp"],
                                     rp_err=nfit["rp_err"], depth=nfit["depth"], oc_min=float(oc_min),
                                     rms_ppm=nfit["rms"] * 1e6, n_points=int(sel.sum())))
    (out / "validation.json").write_text(json.dumps(summary, indent=1, default=float))

    # ---- plots
    fig, ax = plt.subplots(3, 1, figsize=(10, 11))
    ax[0].plot(t - 2457000, flux, ".", ms=1.5, color="0.5", label="differential flux")
    ax[0].plot(t - 2457000, trend2, "-", color="C0", lw=1, label="1-d running median (transits masked)")
    ax[0].set_xlabel("BTJD"); ax[0].set_ylabel("rel. flux"); ax[0].legend(fontsize=8)  # noqa: E702
    ax[0].set_title(f"{k['planet']} · TESS sector {sector} FFI cutout · ensemble differential photometry")
    ax[1].plot(bls["periods"], bls["power"], lw=0.6)
    ax[1].axvline(lit["P"], color="C3", ls="--", lw=0.8, label=f"literature P = {lit['P']:.5f} d")
    ax[1].set_xscale("log"); ax[1].set_xlabel("period (d)"); ax[1].set_ylabel("BLS depth S/N"); ax[1].legend(fontsize=8)  # noqa: E702
    phd = (((t - fit["tc"]) / P_lin + 0.5) % 1 - 0.5) * P_lin * 24
    s = np.abs(phd) < 4
    ax[2].plot(phd[s], fd2[s], ".", ms=2, color="0.6", label="folded data")
    order = np.argsort(phd[s])
    ax[2].plot(phd[s][order], fit["model"][s][order], "-", color="C3", lw=1.5,
               label=f"fit Rp/R*={fit['rp']:.4f}±{fit['rp_err']:.4f} (lit {lit['rp']}±{lit['rp_err']})")
    ax[2].set_xlabel("hours from mid-transit"); ax[2].set_ylabel("detrended flux"); ax[2].legend(fontsize=8)  # noqa: E702
    fig.tight_layout(); fig.savefig(out / "tess_validation.png", dpi=110); plt.close(fig)  # noqa: E702

    fig, a = plt.subplots(figsize=(8, 4.5))
    hrs = (t[sel] - nfit["tc"]) * 24
    a.errorbar(hrs, nfit["detrended"], ferr[sel], fmt=".", ms=4, color="0.4", elinewidth=0.5, label="TESS 10-min FFI")
    a.plot(hrs, nfit["model"], "-", color="C3", label=f"depth {nfit['depth'] * 100:.2f}% · O−C {oc_min:+.1f} min")
    a.set_xlabel("hours from fitted mid-transit"); a.set_ylabel("relative flux")  # noqa: E702
    a.set_title(f"{k['planet']} single transit (epoch {int(night_n)}) — 'morning product'")
    a.legend(fontsize=8); fig.tight_layout(); fig.savefig(out / "single_night.png", dpi=110); plt.close(fig)  # noqa: E702

    lines = [f"# 存档验证：{k['planet']}（TESS 第 {sector} 扇区 FFI，{len(t)} 个 10 分钟采样）", "",
             f"方法：TESScut 41×41 像素切图 → 与早晨流水线相同的集合差分孔径测光（目标 + {lc.info['n_comps_used']} 颗比较星）"
             " → 1 天滑动中值去趋势 → BLS 盲搜周期 → batman 凌星模型拟合（二次临边昏暗 u=0.45, 0.18）。",
             f"BLS 盲搜：周期 {P:.5f} d，深度信噪比 S/N = {bls['snr']:.0f}（BLS 带逐点误差计算的 depth/σ_depth）。",
             f"混光：孔径半径 {ap[0]} 像素 = {ap[0] * 21:.0f}″，HD 189733 B（11.3″，Tmag 11.86）等邻星必然落在孔径内。"
             f"按 TIC v8 求和得到混光比 {contam:.3f}（{contam_src}），稀释校正为 Rp/R* × √(1+c)；下表两行分别列出校正前和校正后的值。",
             f"文献：几何参数 {lit['ref']}；周期 {lit['P_ref']}；中心时刻星历 {lit['Tc_ref']}。", "",
             "| 量 | 本流程 | 文献 | 差 / σ |", "|---|---|---|---|"]
    for r in rows:
        lines.append(f"| {r['quantity']} | {r['measured']:.6g} ± {r['err']:.2g} | {r['literature']:.6g} ± {r['lit_err']:.2g} | "
                     f"{r['diff']:+.3g} / {r['sigma']:.1f}σ |")
    sn = summary["single_night"]
    lines += ["", f"单夜产品（第 {sn['epoch']} 个凌星）：中心时刻 BJD_TDB {sn['tc']:.5f} ± {sn['tc_err'] * 1440:.1f} min，"
              f"相对文献星历 O−C = {sn['oc_min']:+.1f} min；Rp/R* = {sn['rp']:.4f} ± {sn['rp_err']:.4f}；"
              f"残差 {sn['rms_ppm']:.0f} ppm/10 min。AAVSO 系外行星格式：aavso_exoplanet_single_night.txt。", "",
              "![](tess_validation.png)", "", "![](single_night.png)", ""]
    (out / "VALIDATION.md").write_text("\n".join(lines))
    print("\n".join(lines))
    return summary
