"""Differential aperture photometry, light-curve fitting and AAVSO export.

Works on any set of frames that carry a WCS (Redbank stamps, archive images) or on a
fixed-pixel image cube (TESS cutouts).
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
import astropy.units as u
from astropy.coordinates import EarthLocation, SkyCoord
from astropy.time import Time

GAIN_E_PER_ADU = 1.0


@dataclass
class Frame:
    data: np.ndarray
    jd: float                  # JD UTC mid-exposure
    wcs: object = None
    airmass: float = float("nan")
    meta: dict = field(default_factory=dict)


@dataclass
class Star:
    name: str
    ra: float
    dec: float
    mag: float | None = None   # catalogue V (comparisons)


def _centroid(img, x, y, box=5):
    iy, ix = int(round(y)), int(round(x))
    y0, y1, x0, x1 = iy - box, iy + box + 1, ix - box, ix + box + 1
    if y0 < 0 or x0 < 0 or y1 > img.shape[0] or x1 > img.shape[1]:
        return x, y
    sub = img[y0:y1, x0:x1].astype(float)
    sub = sub - np.median(sub)
    sub[sub < 0] = 0
    s = sub.sum()
    if s <= 0:
        return x, y
    yy, xx = np.mgrid[y0:y1, x0:x1]
    cx, cy = (xx * sub).sum() / s, (yy * sub).sum() / s
    if abs(cx - x) > box or abs(cy - y) > box:
        return x, y
    return cx, cy


def aperture(img, x, y, r, r_in, r_out):
    """Circular aperture sum with annulus median sky. Returns (flux, err, sky, peak)."""
    h, w = img.shape
    R = int(np.ceil(r_out)) + 1
    ix, iy = int(round(x)), int(round(y))
    y0, y1, x0, x1 = max(0, iy - R), min(h, iy + R + 1), max(0, ix - R), min(w, ix + R + 1)
    if y1 - y0 < 3 or x1 - x0 < 3:
        return np.nan, np.nan, np.nan, np.nan
    sub = img[y0:y1, x0:x1].astype(float)
    yy, xx = np.mgrid[y0:y1, x0:x1]
    d = np.hypot(xx - x, yy - y)
    # sub-pixel aperture by 5x5 supersampling of edge pixels
    wgt = np.clip(r + 0.5 - d, 0, 1)
    ann = (d >= r_in) & (d <= r_out)
    if ann.sum() < 8:
        return np.nan, np.nan, np.nan, np.nan
    sk = sub[ann]
    med = np.median(sk)
    sd = 1.4826 * np.median(np.abs(sk - med))
    sk = sk[np.abs(sk - med) < 3 * max(sd, 1e-6)]
    sky = float(np.median(sk)) if sk.size else float(med)
    sky_sd = float(np.std(sk)) if sk.size > 1 else 0.0
    npix = wgt.sum()
    flux = float((sub * wgt).sum() - sky * npix)
    err = float(np.sqrt(max(flux, 0) / GAIN_E_PER_ADU + npix * sky_sd ** 2 * (1 + npix / max(ann.sum(), 1))))
    peak = float(sub[d <= r].max()) if (d <= r).any() else np.nan
    return flux, err, sky, peak


@dataclass
class LightCurve:
    target: str
    jd: np.ndarray
    mag: np.ndarray
    err: np.ndarray
    airmass: np.ndarray
    kmag: np.ndarray
    comps: list
    check: Star | None
    ens_mag: float
    flags: np.ndarray
    rel_flux: np.ndarray
    rel_err: np.ndarray
    info: dict

    def good(self):
        return self.flags == 0


def differential(frames: list[Frame], target: Star, comps: list[Star], check: Star | None = None,
                 r_ap: float = 5.0, r_in: float = 9.0, r_out: float = 14.0, maxval: float = 60000,
                 pixel_positions: dict | None = None, recentroid: bool = True, reject_sigma: float = 3.0) -> LightCurve:
    """Ensemble differential photometry.

    pixel_positions: optional {name: (x, y)} for fixed-pointing data without per-frame WCS.
    """
    stars = [target] + comps + ([check] if check else [])
    n, m = len(frames), len(stars)
    F = np.full((n, m), np.nan)
    E = np.full((n, m), np.nan)
    P = np.full((n, m), np.nan)
    for i, fr in enumerate(frames):
        for j, s in enumerate(stars):
            if pixel_positions is not None:
                x, y = pixel_positions[s.name]
            else:
                x, y = fr.wcs.world_to_pixel(SkyCoord(s.ra * u.deg, s.dec * u.deg))
                x, y = float(x), float(y)
            if recentroid:
                x, y = _centroid(fr.data, x, y)
            F[i, j], E[i, j], _, P[i, j] = aperture(fr.data, x, y, r_ap, r_in, r_out)
    nc = len(comps)
    ci = np.arange(1, 1 + nc)
    # drop saturated / missing comps
    use = np.ones(nc, bool)
    for k in range(nc):
        col = F[:, ci[k]]
        if np.nanmedian(P[:, ci[k]]) > maxval or np.mean(~np.isfinite(col) | (col <= 0)) > 0.2:
            use[k] = False
    # iterative rejection of variable / noisy comps
    for _ in range(5):
        if use.sum() < 2:
            break
        cols = ci[use]
        norm = F[:, cols] / np.nanmedian(F[:, cols], axis=0)
        rms = np.zeros(len(cols))
        for k in range(len(cols)):
            others = np.delete(norm, k, axis=1)
            ref = np.nanmean(others, axis=1)
            r = norm[:, k] / ref
            rms[k] = np.nanstd(r[np.isfinite(r)])
        med = np.median(rms)
        bad = rms > reject_sigma * med
        if not bad.any():
            break
        idx_use = np.nonzero(use)[0]
        use[idx_use[np.argmax(rms)]] = False
    cols = ci[use]
    ens_flux = np.nansum(F[:, cols], axis=1)
    ens_err = np.sqrt(np.nansum(E[:, cols] ** 2, axis=1))
    vmags = np.array([comps[k].mag for k in range(nc)], float)[use]
    ens_mag = float(-2.5 * np.log10(np.sum(10 ** (-0.4 * vmags)))) if np.all(np.isfinite(vmags)) else 0.0
    rel = F[:, 0] / ens_flux
    rel_err = np.abs(rel) * np.sqrt((E[:, 0] / F[:, 0]) ** 2 + (ens_err / ens_flux) ** 2)
    mag = ens_mag - 2.5 * np.log10(rel)
    err = 1.0857 * rel_err / np.abs(rel)
    kmag = np.full(n, np.nan)
    if check:
        kmag = ens_mag - 2.5 * np.log10(F[:, -1] / ens_flux)
    # frame flags: transparency (ensemble flux) and invalid values
    flags = np.zeros(n, int)
    tr = ens_flux / np.nanmedian(ens_flux)
    flags[~np.isfinite(mag)] |= 1
    flags[tr < 0.5] |= 2   # clouds: ensemble lost > 50% of flux
    if np.nanmedian(P[:, 0]) > maxval:
        flags |= 4         # target saturated
    jd = np.array([f.jd for f in frames])
    am = np.array([f.airmass for f in frames])
    info = dict(n_frames=n, n_comps_used=int(use.sum()), n_comps_offered=nc, transparency=tr,
                comps_rejected=[comps[k].name for k in range(nc) if not use[k]])
    return LightCurve(target.name, jd, mag, err, am, kmag, [comps[k] for k in range(nc) if use[k]], check, ens_mag,
                      flags, rel, rel_err, info)


def select_comparisons(cat, target: Star, wcs, shape, vt: float, n_max: int = 12, dv=(-1.5, 2.0),
                       min_sep_px: float = 15, edge: int = 20):
    """Pick catalogue comparison stars in the field of a reference frame."""
    idx = cat.cone(target.ra, target.dec, 5.0, vmax=vt + dv[1] + 2.5)
    ra, dec, v = cat.ra[idx], cat.dec[idx], cat.v[idx]
    x, y = wcs.world_to_pixel(SkyCoord(ra * u.deg, dec * u.deg))
    inside = (x > edge) & (y > edge) & (x < shape[1] - edge) & (y < shape[0] - edge)
    tx, ty = wcs.world_to_pixel(SkyCoord(target.ra * u.deg, target.dec * u.deg))
    out = []
    for k in np.argsort(np.abs(v - vt)):
        if not inside[k] or not (vt + dv[0] <= v[k] <= vt + dv[1]):
            continue
        if np.hypot(x[k] - tx, y[k] - ty) < min_sep_px:
            continue
        d = np.hypot(x - x[k], y - y[k])
        crowd = (d > 0.5) & (d < min_sep_px) & (v < v[k] + 3)
        if crowd.any():
            continue
        out.append(Star(f"TYC {cat.id[idx][k]}", float(ra[k]), float(dec[k]), float(v[k])))
        if len(out) >= n_max:
            break
    return out


# ---------------------------------------------------------------------- time
def bjd_tdb(jd_utc: np.ndarray, ra: float, dec: float, loc: EarthLocation | None) -> np.ndarray:
    t = Time(jd_utc, format="jd", scale="utc", location=loc)
    c = SkyCoord(ra * u.deg, dec * u.deg)
    if loc is None:
        return t.tdb.jd
    return (t.tdb + t.light_travel_time(c)).jd


def hjd(jd_utc, ra, dec, loc):
    t = Time(jd_utc, format="jd", scale="utc", location=loc)
    return (t.utc + t.light_travel_time(SkyCoord(ra * u.deg, dec * u.deg), kind="heliocentric")).jd


# ---------------------------------------------------------------------- fitting
def fit_transit(t_bjd, flux, ferr, airmass, P, t0_guess, a, inc, rp0=0.1, u=(0.4, 0.25), fit_geometry=False,
                exp_time_d=0.0):
    """Transit model x baseline (quadratic in time, + linear airmass term when airmass is given)."""
    from scipy.optimize import least_squares
    from .variability import transit_flux

    tm = float(np.median(t_bjd))
    use_am = airmass is not None and np.nanstd(airmass) > 1e-4
    am = np.nan_to_num(np.asarray(airmass) - np.nanmedian(airmass)) if use_am else np.zeros_like(t_bjd)
    names = ["dtc", "rp", "c0", "c1", "c2"] + (["ca"] if use_am else []) + (["a", "inc"] if fit_geometry else [])
    init = dict(dtc=0.0, rp=rp0, c0=1.0, c1=0.0, c2=0.0, ca=0.0, a=a, inc=inc)
    lo_ = dict(dtc=-0.1, rp=0.01, c0=0.5, c1=-1, c2=-10, ca=-1, a=1.5, inc=70)
    hi_ = dict(dtc=0.1, rp=0.4, c0=1.5, c1=1, c2=10, ca=1, a=30, inc=90)
    steps = dict(dtc=1e-4, rp=1e-4, c0=1e-5, c1=1e-5, c2=1e-5, ca=1e-5, a=1e-3, inc=1e-3)

    def unpack(p):
        d = dict(init)
        d.update(zip(names, p))
        return d

    def parts(p):
        d = unpack(p)
        tr = transit_flux(t_bjd, t0_guess + d["dtc"], P, d["rp"], d["a"], d["inc"], u, exp_time_d)
        x = t_bjd - tm
        base = d["c0"] + d["c1"] * x + d["c2"] * x * x + d["ca"] * am
        return tr, base

    def resid(p):
        tr, base = parts(p)
        return (flux - tr * base) / ferr

    p0 = np.array([init[n] for n in names])
    r = least_squares(resid, p0, bounds=([lo_[n] for n in names], [hi_[n] for n in names]),
                      diff_step=np.array([steps[n] for n in names]) / np.maximum(1, np.abs(p0)), x_scale="jac")
    J = r.jac
    dof = max(1, len(flux) - len(names))
    chi2 = float(np.sum(r.fun ** 2) / dof)
    try:
        cov = np.linalg.inv(J.T @ J) * max(chi2, 1.0)
        perr = dict(zip(names, np.sqrt(np.clip(np.diag(cov), 0, None))))
    except np.linalg.LinAlgError:
        perr = {n: np.nan for n in names}
    d = unpack(r.x)
    tr, base = parts(r.x)
    out = dict(tc=float(t0_guess + d["dtc"]), tc_err=float(perr["dtc"]), rp=float(d["rp"]), rp_err=float(perr["rp"]),
               depth=float(d["rp"] ** 2), depth_err=float(2 * d["rp"] * perr["rp"]), red_chi2=chi2,
               detrended=flux / base, model=tr, rms=float(np.std(flux / base - tr)))
    if fit_geometry:
        out.update(a=float(d["a"]), a_err=float(perr["a"]), inc=float(d["inc"]), inc_err=float(perr["inc"]))
    return out


def fit_minimum(t, mag, err):
    """Time of minimum light: Kwee & van Woerden (1956) on the lower part of the eclipse."""
    o = np.argsort(t)
    t, mag, err = t[o], mag[o], err[o]
    depth = np.nanmax(mag) - np.nanmin(mag)
    sel = mag > np.nanmax(mag) - 0.6 * depth   # deepest 60% of the eclipse (mag increases when fainter)
    tt, mm = t[sel], mag[sel]
    if tt.size < 7:
        raise ValueError("too few points in eclipse")
    # interpolate onto a uniform grid
    grid = np.linspace(tt.min(), tt.max(), 2 * tt.size + 1)
    mg = np.interp(grid, tt, mm)
    dt = grid[1] - grid[0]

    def S(k):
        n = min(k, len(grid) - 1 - k)
        if n < 3:
            return np.inf
        return np.sum((mg[k - n:k][::-1] - mg[k + 1:k + 1 + n]) ** 2) / n

    ks = np.arange(3, len(grid) - 3)
    s = np.array([S(k) for k in ks])
    k0 = ks[np.argmin(s)]
    a, b, c = np.polyfit(grid[k0 - 2:k0 + 3] - grid[k0], [S(k) for k in range(k0 - 2, k0 + 3)], 2)
    t0 = grid[k0] - b / (2 * a)
    Z = len(grid) // 4
    smin = c - b * b / (4 * a)
    sig = np.sqrt(max(smin, 1e-12) * (4 * a * c - b * b) / (4 * a * a * max(Z - 1, 1))) / 4 if a > 0 else dt
    # parabola fit as a cross-check
    pc = np.polyfit(tt - tt.mean(), mm, 2)
    t_par = tt.mean() - pc[1] / (2 * pc[0])
    return dict(t_min=float(t0), t_min_err=float(abs(sig)) if np.isfinite(sig) else float(dt), t_parabola=float(t_par),
                depth_mag=float(depth), min_mag=float(np.nanmax(mag)))


def bls_period(t, flux, pmin=0.5, pmax=10, durations=(0.04, 0.06, 0.08, 0.1, 0.12), dy=None):
    """BLS period search. With dy given, 'snr' is the true depth signal-to-noise (depth / depth_err)."""
    from astropy.timeseries import BoxLeastSquares
    b = BoxLeastSquares(t, flux, dy=dy)
    periods = np.exp(np.linspace(np.log(pmin), np.log(pmax), 20000))
    r = b.power(periods, list(durations), objective="snr")
    k = int(np.argmax(r.power))
    # refine
    fine = np.linspace(periods[k] * 0.998, periods[k] * 1.002, 4000)
    r2 = b.power(fine, list(durations), objective="snr")
    k2 = int(np.argmax(r2.power))
    half = r2.power >= r2.power[k2] - 1.0          # delta-SNR = 1 interval as a 1-sigma proxy
    width = float(fine[half].max() - fine[half].min()) / 2 if half.sum() > 1 else float(fine[1] - fine[0])
    return dict(period=float(fine[k2]), period_err=width, t0=float(r2.transit_time[k2]), depth=float(r2.depth[k2]),
                duration=float(r2.duration[k2]), snr=float(r2.depth_snr[k2]), periods=periods, power=r.power)


# ---------------------------------------------------------------------- export
def aavso_extended(lc: LightCurve, path, obscode="XXXX", filt="TG", chart="na", notes="redbank-auto", hjd_vals=None):
    lines = ["#TYPE=EXTENDED", f"#OBSCODE={obscode}", "#SOFTWARE=redbank-auto 0.1 (ensemble aperture photometry)",
             "#DELIM=,", "#DATE=JD" if hjd_vals is None else "#DATE=HJD", "#OBSTYPE=CCD",
             "#NAME,DATE,MAG,MERR,FILT,TRANS,MTYPE,CNAME,CMAG,KNAME,KMAG,AMASS,GROUP,CHART,NOTES"]
    dates = lc.jd if hjd_vals is None else hjd_vals
    kname = lc.check.name if lc.check else "na"
    for i in np.nonzero(lc.good())[0]:
        km = f"{lc.kmag[i]:.3f}" if np.isfinite(lc.kmag[i]) else "na"
        lines.append(",".join([lc.target, f"{dates[i]:.5f}", f"{lc.mag[i]:.3f}", f"{lc.err[i]:.3f}", filt, "NO", "STD",
                               "ENSEMBLE", "na", kname, km, f"{lc.airmass[i]:.3f}" if np.isfinite(lc.airmass[i]) else "na",
                               "na", chart, notes]))
    open(path, "w").write("\n".join(lines) + "\n")
    return path


def aavso_exoplanet(target, bjd, flux, ferr, airmass, path, obscode="XXXX", filt="TG", comps=(), exptime=60,
                    priors=None, results=None):
    """AAVSO Exoplanet Database upload format (#TYPE=EXOPLANET), normalised flux."""
    hdr = ["#TYPE=EXOPLANET", f"#OBSCODE={obscode}", "#SOFTWARE=redbank-auto 0.1", "#DELIM=,", "#DATE_TYPE=BJD_TDB",
           "#OBSTYPE=CCD", f"#STAR_NAME={target}", f"#EXOPLANET_NAME={target}", "#BINNING=1x1",
           f"#EXPOSURE_TIME={exptime}", f"#FILTER={filt}", "#DETREND_PARAMETERS=AIRMASS,TIME,TIME^2",
           "#MEASUREMENT_TYPE=Rnflux"]
    if comps:
        hdr.append("#COMP_STAR-XC=" + ";".join(c.name for c in comps))
    if priors:
        hdr.append("#PRIORS=" + ",".join(f"{k}={v}" for k, v in priors.items()))
    if results:
        hdr.append("#RESULTS=" + ",".join(f"{k}={v}" for k, v in results.items()))
    hdr.append("#DATE,DIFF,ERR,DETREND_1")
    rows = [f"{t:.6f},{f:.6f},{e:.6f},{a:.4f}" for t, f, e, a in zip(bjd, flux, ferr, airmass)]
    open(path, "w").write("\n".join(hdr + rows) + "\n")
    return path
