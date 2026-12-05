"""Night planner: twilight, visibility, event windows, greedy schedule."""
from __future__ import annotations

from dataclasses import dataclass, asdict

import numpy as np
import astropy.units as u
from astropy.coordinates import AltAz, EarthLocation, get_body, get_sun
from astropy.time import Time

from .config import Target
from .variability import event_duration_d, next_events

STEP_MIN = 5
import warnings
from astropy.coordinates import NonRotationTransformationWarning
warnings.filterwarnings("ignore", category=NonRotationTransformationWarning)


@dataclass
class Block:
    target: str
    start: str   # ISO UTC
    end: str
    kind: str    # event | monitor
    reason: str
    exposure_s: float
    event_center: str | None = None

    def t_start(self):
        return Time(self.start)

    def t_end(self):
        return Time(self.end)


def location(site: dict) -> EarthLocation:
    return EarthLocation(lat=site["lat"] * u.deg, lon=site["lon"] * u.deg, height=site.get("elev", 0) * u.m)


def night_window(site: dict, local_date: str):
    """Dark window for the night starting on local_date (evening), as (dusk, dawn) Time."""
    loc = location(site)
    tz_h = site["lon"] / 15.0
    noon_utc = Time(f"{local_date}T12:00:00") - tz_h * u.hour
    grid = noon_utc + np.arange(0, 24 * 60, 2) * u.min
    sun = get_sun(grid).transform_to(AltAz(obstime=grid, location=loc)).alt.deg
    dark = sun < site.get("sun_alt_dark_deg", -12)
    if not dark.any():
        raise ValueError("no dark time")
    i0 = int(np.argmax(dark))
    i1 = len(dark) - 1 - int(np.argmax(dark[::-1]))
    return grid[i0], grid[i1]


def altitudes(coord, times, loc):
    return coord.transform_to(AltAz(obstime=times, location=loc)).alt.deg


def plan_night(site: dict, targets: list[Target], local_date: str, log=print):
    loc = location(site)
    dusk, dawn = night_window(site, local_date)
    n = int((dawn - dusk).to_value(u.min) // STEP_MIN) + 1
    grid = dusk + np.arange(n) * STEP_MIN * u.min
    moon = get_body("moon", grid, loc)
    min_alt = site.get("min_alt_deg", 25)
    vis = {}
    info = []
    for t in targets:
        alt = altitudes(t.coord, grid, loc)
        sep = moon.separation(t.coord).deg
        ok = (alt > min_alt) & (sep > site.get("moon_min_sep_deg", 20))
        vis[t.name] = (ok, alt)
        info.append(dict(target=t.name, max_alt=round(float(alt.max()), 1), observable_h=round(ok.sum() * STEP_MIN / 60, 2)))

    busy = np.zeros(n, bool)
    blocks: list[Block] = []
    skipped = []
    # 1) events, by priority
    events = []
    for t in targets:
        if t.raw.get("type") not in ("eclipsing", "transit"):
            continue
        dur = event_duration_d(t.raw)
        for tc in next_events((dusk - 1 * u.day).jd, (dawn + 1 * u.day).jd, t.epoch, t.period):
            margin = max(0.75 / 24, 0.5 * dur)  # out-of-event baseline
            w0, w1 = Time(tc - dur / 2 - margin, format="jd"), Time(tc + dur / 2 + margin, format="jd")
            if w1 < dusk or w0 > dawn:
                continue
            events.append((t.priority, t, tc, dur, w0, w1))
    for prio, t, tc, dur, w0, w1 in sorted(events, key=lambda e: -e[0]):
        ok, _ = vis[t.name]
        idx = np.nonzero((grid >= w0) & (grid <= w1))[0]
        core = np.nonzero((grid >= Time(tc - dur / 2, format="jd")) & (grid <= Time(tc + dur / 2, format="jd")))[0]
        cover = ok[core].mean() if core.size else 0.0
        if cover < 0.9 or ok[idx].mean() < 0.7:
            skipped.append(f"{t.name} event {Time(tc, format='jd').iso[:16]} UTC: in-event visibility {cover:.0%}")
            continue
        if busy[idx].any():
            skipped.append(f"{t.name} event {Time(tc, format='jd').iso[:16]} UTC: overlaps higher-priority event")
            continue
        idx = idx[ok[idx]]
        busy[idx] = True
        blocks.append(Block(t.name, grid[idx[0]].isot, (grid[idx[-1]] + STEP_MIN * u.min).isot, "event",
                            f"{t.raw['type']} centre {Time(tc, format='jd').iso[:16]} UTC, priority {prio}",
                            t.exposure_s, Time(tc, format="jd").isot))
    # 2) fill gaps with monitor targets (highest priority, then highest altitude), 30-min chunks min
    monitors = [t for t in targets if t.raw.get("type") == "monitor"]
    i = 0
    while i < n:
        if busy[i]:
            i += 1
            continue
        j = i
        while j < n and not busy[j]:
            j += 1
        k = i
        while k < j:
            best, score = None, -1e9
            for t in monitors:
                ok, alt = vis[t.name]
                run = 0
                while k + run < j and ok[k + run] and run < 12:
                    run += 1
                if run >= 6:
                    s = t.priority * 100 + alt[k]
                    if s > score:
                        best, score, brun = t, s, run
            if best is None:
                k += 1
                continue
            blocks.append(Block(best.name, grid[k].isot, (grid[k + brun - 1] + STEP_MIN * u.min).isot, "monitor",
                                f"fill, alt {vis[best.name][1][k]:.0f} deg, priority {best.priority}", best.exposure_s))
            busy[k:k + brun] = True
            k += brun
        i = j
    blocks.sort(key=lambda b: b.start)
    # merge adjacent blocks of same target
    merged: list[Block] = []
    for b in blocks:
        if merged and merged[-1].target == b.target and merged[-1].kind == b.kind == "monitor" and merged[-1].end >= b.start:
            merged[-1].end = b.end
        else:
            merged.append(b)
    return dict(site=site["name"], local_date=local_date, dusk=dusk.isot, dawn=dawn.isot,
                blocks=[asdict(b) for b in merged], visibility=info, skipped=skipped)


def find_event_nights(site, targets, name, start_date, days=30):
    """Local dates in the next `days` where `name` has a fully observable event."""
    from datetime import date, timedelta
    d0 = date.fromisoformat(start_date)
    out = []
    for k in range(days):
        ds = (d0 + timedelta(days=k)).isoformat()
        p = plan_night(site, targets, ds, log=lambda *_: None)
        if any(b["target"] == name and b["kind"] == "event" for b in p["blocks"]):
            out.append(ds)
    return out
