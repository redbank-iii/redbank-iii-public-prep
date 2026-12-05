"""Unattended night: state machine that executes a plan on a Mount + Camera.

States: STARTUP -> WAIT_DARK -> SLEW/CENTER -> EXPOSE <-> WEATHER_HOLD (-> PARKED_HOLD)
        -> IDLE (gaps) -> SHUTDOWN.  Any unrecoverable problem -> SAFE_STOP -> SHUTDOWN.
"""
from __future__ import annotations

import io
import json
import queue
import threading
import time
import traceback
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import astropy.units as u
from astropy.io import fits
from astropy.nddata import Cutout2D
from astropy.time import Time
from astropy.wcs import WCS

from .astrometry import SolveError, Solver
from .config import Target
from .coords import airmass, altaz, j2000_to_jnow, jnow_to_j2000, sep_arcmin
from .devices.base import DeviceError
from .planner import location
from .quality import debayer_green, measure


class SafeStop(Exception):
    pass


@dataclass
class BlockResult:
    target: str
    kind: str
    planned: tuple
    frames: int = 0
    frames_ok: int = 0
    centered: bool = False
    pointing_err_arcmin: list = field(default_factory=list)
    holds: list = field(default_factory=list)
    errors: list = field(default_factory=list)
    status: str = "pending"
    baseline_stars: float | None = None


class Observatory:
    def __init__(self, site: dict, equip: dict, targets: list[Target], plan: dict, devices_factory, clock,
                 run_dir: Path, log, keep_full_every: int = 0, stamp_size: int = 1000):
        self.site, self.eq, self.plan = site, equip, plan
        self.targets = {t.name: t for t in targets}
        self.factory = devices_factory
        self.clock = clock
        self.dir = Path(run_dir)
        self.log = log
        self.loc = location(site)
        px = equip["camera"]["pixel_um"]
        self.scale = 206.265 * px / equip["optics"]["focal_mm"]
        self.bayer = equip["camera"].get("bayer")
        self.solver = Solver(equip["astrometry"]["index_dir"], self.scale)
        self.wx = equip["weather"]
        self.keep_full_every = keep_full_every
        self.stamp_size = stamp_size
        self.offset = [0.0, 0.0]  # learned pointing offset (RA deg, Dec deg) when sync is not honoured
        self.sync_works: bool | None = None
        self.client = self.mount = self.camera = None
        self.results: list[BlockResult] = []
        self.frames_dir = self.dir / "frames"
        self.frames_dir.mkdir(parents=True, exist_ok=True)
        self.frame_index = open(self.dir / "frames.jsonl", "a", buffering=1)
        self.q: queue.Queue = queue.Queue(maxsize=3)
        self.recent: list[dict] = []  # processed frames of current block
        self.recent_lock = threading.Lock()
        self.worker = threading.Thread(target=self._worker, daemon=True)
        self.worker.start()
        self.consecutive_failures = 0
        self.failed_blocks_in_row = 0
        self.dawn = Time(plan["dawn"])
        self.dusk = Time(plan["dusk"])
        self.nframe = 0
        self.last_baseline: float | None = None

    # ------------------------------------------------------------------ devices
    def connect(self, attempts: int = 5):
        for k in range(attempts):
            try:
                if self.client is not None:
                    try:
                        self.client.close()
                    except Exception:  # noqa: BLE001
                        pass
                self.client, self.mount, self.camera = self.factory()
                self.mount.connect()
                self.camera.connect()
                self.log("devices connected", event="connect", mount=self.mount.name, camera=self.camera.name)
                return
            except Exception as e:  # noqa: BLE001
                wait = [5, 15, 30, 60, 120][min(k, 4)]
                self.log(f"connect attempt {k + 1} failed: {e}; retry in {wait}s", level="WARN", event="connect_fail")
                self.clock.sleep(wait)
        raise SafeStop("devices unreachable")

    def recover(self, what: str, err: Exception):
        """Escalating recovery: retry -> reconnect device -> reconnect server -> safe stop."""
        self.consecutive_failures += 1
        n = self.consecutive_failures
        self.log(f"{what} failed ({err}); recovery step {n}", level="WARN", event="error", what=what)
        if n >= 6:
            raise SafeStop(f"{what}: {n} consecutive failures")
        try:
            if self.camera:
                self.camera.abort()
        except Exception:  # noqa: BLE001
            pass
        if n == 1:
            self.clock.sleep(10)
        elif n in (2, 3):
            self.log("reconnecting devices", event="recover_reconnect")
            self.clock.sleep(15 * n)
            try:
                if self.client is None or not self.client.alive:
                    raise DeviceError("INDI connection lost")
                self.camera.disconnect(); self.mount.disconnect()  # noqa: E702
                time.sleep(0.5)
                self.mount.connect(); self.camera.connect()  # noqa: E702
            except Exception as e:  # noqa: BLE001
                self.log(f"device reconnect failed ({e}); reconnecting to server", level="WARN")
                self.connect()
        else:
            self.log("full reconnect to INDI server", event="recover_reconnect")
            self.clock.sleep(60)
            self.connect()

    def ok(self):
        if self.consecutive_failures:
            self.log(f"recovered after {self.consecutive_failures} failure(s)", event="recovered")
        self.consecutive_failures = 0

    # ------------------------------------------------------------------ pointing
    def _command(self, ra, dec):
        """J2000 deg -> mount JNow with learned offset."""
        ra_h, dec_d = j2000_to_jnow(ra, dec, self.clock.now())
        return ra_h + self.offset[0] / 15.0, dec_d + self.offset[1]

    def slew(self, ra, dec):
        ra_h, dec_d = self._command(ra, dec)
        self.log(f"slew to RA {ra_h:.4f}h Dec {dec_d:+.3f} (JNow, incl. offset)", event="slew")
        self.mount.goto(ra_h, dec_d, timeout=self.eq["mount"]["slew_timeout_s"])
        if not self.mount.tracking():
            self.mount.set_tracking(True)
        time.sleep(min(2.0, self.clock.wall(self.eq["mount"].get("settle_s", 3)) + 1.0))

    def snapshot(self, seconds: float):
        t0 = self.clock.now()
        raw = self.camera.expose(seconds, timeout=self.clock.wall(seconds) + self.eq["camera"]["exposure_timeout_pad_s"])
        left = seconds - (self.clock.now() - t0).to_value(u.s)
        if left > 0:  # simulator may return early; keep the real cadence on the observatory clock
            self.clock.sleep(left)
        return raw

    def _load(self, raw: bytes):
        with fits.open(io.BytesIO(raw)) as hd:
            data = hd[0].data
            hdr = hd[0].header.copy()
        pat = hdr.get("BAYERPAT")
        if pat:
            data = debayer_green(data, pat)
        return np.asarray(data, dtype=np.float32), hdr, bool(pat)

    def solve_raw(self, raw: bytes, ra_hint, dec_hint, tag: str):
        data, hdr, _ = self._load(raw)
        p = self.dir / "tmp" / f"{tag}.fits"
        p.parent.mkdir(exist_ok=True)
        fits.writeto(p, data.astype(np.float32), overwrite=True)
        try:
            try:
                return self.solver.solve(p, ra_hint, dec_hint, 15), data
            except SolveError:
                self.log("hinted solve failed, trying blind solve", level="WARN", event="solve_retry")
                return self.solver.solve(p), data
        finally:
            p.unlink(missing_ok=True)

    def center(self, t: Target, res: BlockResult) -> bool:
        tol = self.eq["astrometry"]["max_pointing_err_arcmin"]
        ra, dec = t.coord.ra.deg, t.coord.dec.deg
        self.log.set_state("CENTER")
        for it in range(self.eq["astrometry"]["max_center_iterations"] + 1):
            self.slew(ra, dec)
            raw = self.snapshot(min(10.0, t.exposure_s))
            try:
                sol, data = self.solve_raw(raw, ra, dec, f"center_{it}")
            except SolveError as e:
                q = measure(self._load(raw)[0])
                self.log(f"plate solve failed ({e}); {q.n_stars} stars in frame", level="WARN", event="solve_fail",
                         n_stars=q.n_stars)
                if q.n_stars < 15:
                    return False  # probably clouds; caller decides
                continue
            err = sep_arcmin(ra, dec, sol.ra, sol.dec)
            res.pointing_err_arcmin.append(round(err, 2))
            self.log(f"solved in {sol.seconds:.1f}s: centre {sol.ra:.3f} {sol.dec:+.3f}, error {err:.1f}' "
                     f"(scale {sol.scale:.2f}\"/px, rot {sol.rotation:.1f})", event="solved", err_arcmin=round(err, 2),
                     iteration=it)
            if err <= tol:
                res.centered = True
                return True
            # correct: try sync first, else learn offset
            mra, mdec = j2000_to_jnow(sol.ra, sol.dec, self.clock.now())
            honoured = False
            if self.sync_works is not False:
                try:
                    honoured = self.mount.sync(mra, mdec)
                except DeviceError:
                    honoured = False
                if self.sync_works is None:
                    self.sync_works = honoured
                    self.log(f"mount sync {'honoured' if honoured else 'ignored'}; "
                             f"{'using sync' if honoured else 'falling back to offset slews'}", event="sync_mode")
            if not honoured:
                dra = (ra - sol.ra + 180) % 360 - 180
                self.offset[0] += dra
                self.offset[1] += dec - sol.dec
                self.log(f"pointing offset now RA {self.offset[0] * 60:+.1f}' Dec {self.offset[1] * 60:+.1f}'",
                         event="offset_update")
        return bool(res.pointing_err_arcmin and res.pointing_err_arcmin[-1] <= 3 * tol)

    # ------------------------------------------------------------------ frames
    def _worker(self):
        while True:
            item = self.q.get()
            if item is None:
                break
            try:
                self._process(*item)
            except Exception as e:  # noqa: BLE001
                self.log(f"frame processing error: {e!r}", level="WARN", event="process_error",
                         tb=traceback.format_exc()[-400:])
            finally:
                self.q.task_done()

    def _process(self, raw: bytes, meta: dict):
        t: Target = self.targets[meta["target"]]
        data, hdr, osc = self._load(raw)
        q = measure(data)
        rec = dict(meta, n_stars=q.n_stars, fwhm_px=round(q.fwhm_px, 2), background=round(q.background, 1),
                   saturated_frac=q.saturated_frac)
        sol = None
        if q.n_stars >= 15:
            p = self.dir / "tmp" / f"f{meta['seq']}.fits"
            p.parent.mkdir(exist_ok=True)
            fits.writeto(p, data, overwrite=True)
            try:
                sol = self.solver.solve(p, t.coord.ra.deg, t.coord.dec.deg, 15)
                rec["drift_arcmin"] = round(sep_arcmin(t.coord.ra.deg, t.coord.dec.deg, sol.ra, sol.dec), 2)
            except SolveError:
                rec["solve"] = "failed"
            finally:
                p.unlink(missing_ok=True)
        out_hdr = fits.Header()
        for k in ("EXPTIME", "GAIN", "OFFSET", "XPIXSZ", "YPIXSZ", "XBINNING", "YBINNING", "INSTRUME", "TELESCOP",
                  "CCD-TEMP", "BAYERPAT"):
            if k in hdr:
                out_hdr[k] = hdr[k]
        tstart = Time(meta["t_start"])
        out_hdr["DATE-OBS"] = (tstart.isot, "UTC exposure start (observatory clock)")
        out_hdr["EXPTIME"] = meta["exptime"]
        out_hdr["JD-MID"] = (tstart.jd + meta["exptime"] / 2 / 86400, "JD UTC mid-exposure")
        out_hdr["OBJECT"] = t.name
        out_hdr["AIRMASS"] = round(meta["airmass"], 4)
        out_hdr["FOCALLEN"] = self.eq["optics"]["focal_mm"]
        out_hdr["NSTARS"] = q.n_stars
        out_hdr["FWHMPX"] = round(q.fwhm_px, 2)
        out_hdr["SITELAT"] = round(self.site["lat"], 1)
        out_hdr["SITELONG"] = round(self.site["lon"], 1)
        out_hdr["CHANNEL"] = "G" if osc else "MONO"
        tdir = self.frames_dir / t.name.replace(" ", "_")
        tdir.mkdir(exist_ok=True)
        if sol is not None:
            w = WCS(sol.wcs_header)
            ny, nx = data.shape
            x, y = w.world_to_pixel(t.coord)
            size = self.stamp_size
            if -size / 2 < x < nx + size / 2 and -size / 2 < y < ny + size / 2:
                cut = Cutout2D(data, (float(x), float(y)), (size, size), wcs=w, mode="partial", fill_value=0)
                h2 = out_hdr.copy()
                h2.update(cut.wcs.to_header(relax=True))
                h2["STAMP"] = (True, "cutout around target")
                fn = tdir / f"{meta['seq']:05d}.fits"
                hdu = fits.CompImageHDU(np.round(cut.data).astype(np.int32), header=h2, compression_type="RICE_1")
                hdu.writeto(fn, overwrite=True)
                rec["file"] = str(fn.relative_to(self.dir))
            if self.keep_full_every and (meta["block_frame"] % self.keep_full_every == 0):
                h3 = out_hdr.copy()
                h3.update(w.to_header(relax=True))
                fn = tdir / f"{meta['seq']:05d}_full.fits"
                fits.CompImageHDU(np.round(data).astype(np.int32), header=h3, compression_type="RICE_1").writeto(fn, overwrite=True)
                rec["full_file"] = str(fn.relative_to(self.dir))
        self.frame_index.write(json.dumps(rec, default=str) + "\n")
        with self.recent_lock:
            self.recent.append(rec)

    # ------------------------------------------------------------------ weather
    def cloudy_now(self, res: BlockResult) -> bool:
        with self.recent_lock:
            recs = [r for r in self.recent if r.get("kind") == "science"]
        if not recs:
            return False
        counts = [r["n_stars"] for r in recs]
        nb = self.wx["baseline_frames"]
        if res.baseline_stars is None:
            if len(counts) >= nb and min(counts[:nb]) > 30:
                res.baseline_stars = float(np.median(counts[:nb]))
                self.last_baseline = res.baseline_stars
                self.log(f"clear-sky baseline {res.baseline_stars:.0f} stars", event="baseline")
            elif counts[-1] < 15:
                return True
            return False
        k = self.wx["cloudy_frames"]
        last = counts[-k:]
        return len(last) == k and all(c < self.wx["cloud_ratio"] * res.baseline_stars for c in last)

    def weather_hold(self, t: Target, res: BlockResult, b_end: Time, reason: str = "clouds") -> bool:
        """Returns True if sky cleared and we should resume, False if block time ran out."""
        self.log.set_state("WEATHER_HOLD")
        start = self.clock.now()
        hold = {"start": start.isot[:19], "end": None, "parked": False}
        res.holds.append(hold)
        last_counts = [r["n_stars"] for r in self.recent[-3:]] if reason == "clouds" else []
        self.log(f"hold ({reason}): star count {last_counts or 'n/a'} vs baseline {res.baseline_stars}; stop tracking",
                 level="WARN", event="weather_hold")
        try:
            self.mount.set_tracking(False)
        except DeviceError as e:
            self.log(f"could not stop tracking: {e}", level="WARN")
        parked = False
        base = res.baseline_stars or self.last_baseline or 50
        while True:
            now = self.clock.now()
            if now >= b_end or now >= self.dawn:
                hold["end"] = now.isot[:19]
                self.log("block ended during weather hold", event="hold_timeout")
                return False
            held_min = (now - start).to_value(u.min)
            if not parked and held_min >= self.wx["park_after_min"]:
                self.log(f"hold > {self.wx['park_after_min']} min: parking", event="park")
                self.log.set_state("PARKED_HOLD")
                self.mount.park(self.eq["mount"]["slew_timeout_s"])
                parked = hold["parked"] = True
            left = (min(b_end, self.dawn) - self.clock.now()).to_value(u.s)
            self.clock.sleep(max(1.0, min(self.wx["probe_interval_min"] * 60 * (2 if parked else 1), left)))
            if self.clock.now() >= min(b_end, self.dawn):
                continue
            # probe
            try:
                if parked:
                    self.mount.unpark()
                self.slew(t.coord.ra.deg, t.coord.dec.deg)
                raw = self.snapshot(t.exposure_s)  # same exposure as the baseline frames, so star counts compare
                n = measure(self._load(raw)[0]).n_stars
                self.ok()
            except DeviceError as e:
                self.recover("probe", e)
                continue
            clear = n >= self.wx["clear_ratio"] * base
            self.log(f"probe: {n} stars ({n / base:.0%} of baseline) -> {'clear' if clear else 'still cloudy'}",
                     event="probe", n_stars=n)
            if clear:
                hold["end"] = self.clock.now().isot[:19]
                self.log(f"sky clear again after {(self.clock.now() - start).to_value(u.min):.0f} min", event="weather_clear")
                with self.recent_lock:
                    self.recent.clear()
                return True
            if parked:
                self.mount.park(self.eq["mount"]["slew_timeout_s"])
            else:
                self.mount.set_tracking(False)

    # ------------------------------------------------------------------ blocks
    def run_block(self, b: dict):
        t = self.targets[b["target"]]
        res = BlockResult(t.name, b["kind"], (b["start"], b["end"]))
        self.results.append(res)
        b_end = min(Time(b["end"]), self.dawn)
        with self.recent_lock:
            self.recent.clear()
        self.log(f"block {t.name} ({b['kind']}: {b['reason']}) until {b_end.isot[11:16]}Z", event="block_start",
                 target=t.name)
        need_center = True
        block_frame = 0
        while self.clock.now() < b_end:
            try:
                if need_center:
                    self.log.set_state("SLEW")
                    ok = self.center(t, res)
                    self.ok()
                    if not ok:
                        self.log("could not centre target (clouds or solve failure); treating as weather", level="WARN",
                                 event="center_fail")
                        if not self.weather_hold(t, res, b_end, reason="cannot centre"):
                            break
                        continue
                    need_center = False
                    self.log.set_state("EXPOSE")
                alt, _ = altaz(t.coord.ra.deg, t.coord.dec.deg, self.clock.now(), self.loc)
                if alt < self.site["min_alt_deg"] - 3:
                    self.log(f"{t.name} below altitude limit ({alt:.1f} deg); ending block", event="low_alt")
                    break
                t_start = self.clock.now()
                raw = self.snapshot(t.exposure_s)
                self.ok()
                self.nframe += 1
                block_frame += 1
                res.frames += 1
                meta = dict(seq=self.nframe, target=t.name, kind="science", t_start=t_start.isot,
                            exptime=t.exposure_s, airmass=airmass(alt), alt=round(alt, 2), block_frame=block_frame)
                self.q.put((raw, meta))
                if self.cloudy_now(res):
                    self.q.join()
                    if not self.weather_hold(t, res, b_end):
                        break
                    need_center = True
                    continue
                with self.recent_lock:
                    last = self.recent[-1] if self.recent else {}
                if last.get("drift_arcmin", 0) > 2 * self.eq["astrometry"]["max_pointing_err_arcmin"]:
                    self.log(f"field drifted {last['drift_arcmin']}' -> re-centre", level="WARN", event="drift")
                    need_center = True
            except DeviceError as e:
                res.errors.append(f"{self.clock.now().isot[11:19]} {e}")
                self.recover(f"{t.name} {self.log.state.lower()}", e)
                need_center = True
        self.q.join()
        with self.recent_lock:
            res.frames_ok = sum(1 for r in self.recent if r.get("file"))
        if res.frames_ok == 0 and res.frames == 0:
            res.status = "no data"
            self.failed_blocks_in_row += 1
        else:
            res.status = "done"
            self.failed_blocks_in_row = 0
        if self.failed_blocks_in_row >= 3:
            raise SafeStop("three blocks in a row without data")
        self.log(f"block {t.name} finished: {res.frames} frames, {res.frames_ok} usable", event="block_end",
                 frames=res.frames, usable=res.frames_ok)

    # ------------------------------------------------------------------ night
    def run(self):
        self.log.set_state("STARTUP")
        self.log(f"night {self.plan['local_date']} at {self.site['name']}: dusk {self.plan['dusk'][11:16]}Z "
                 f"dawn {self.plan['dawn'][11:16]}Z, {len(self.plan['blocks'])} blocks", event="night_start")
        outcome = "completed"
        try:
            self.connect()
            if not self.mount.is_parked():
                self.log("mount not parked at startup; parking first", event="park")
                self.mount.park(self.eq["mount"]["slew_timeout_s"])
            for b in self.plan["blocks"]:
                start = Time(b["start"])
                if self.clock.now() >= min(Time(b["end"]), self.dawn):
                    self.log(f"skip {b['target']}: block already over", event="skip")
                    continue
                if self.clock.now() < start:
                    self.log.set_state("WAIT_DARK" if not self.results else "IDLE")
                    if self.results and not self.mount.is_parked():
                        try:
                            self.mount.set_tracking(False)
                        except DeviceError:
                            pass
                    self.log(f"waiting until {start.isot[11:16]}Z for {b['target']}", event="wait")
                    while self.clock.now() < start:
                        self.clock.sleep(min(300, (start - self.clock.now()).to_value(u.s) + 1))
                self.run_block(b)
        except SafeStop as e:
            outcome = f"safe stop: {e}"
            self.log.set_state("SAFE_STOP")
            self.log(f"SAFE STOP: {e}", level="ERROR", event="safe_stop")
        except Exception as e:  # noqa: BLE001
            outcome = f"safe stop: unexpected {e!r}"
            self.log.set_state("SAFE_STOP")
            self.log(f"unexpected error {e!r}; safe stop", level="ERROR", event="safe_stop",
                     tb=traceback.format_exc()[-800:])
        finally:
            self.shutdown()
        return outcome

    def shutdown(self):
        self.log.set_state("SHUTDOWN")
        self.q.join()
        for attempt in range(3):
            try:
                if self.mount is None:
                    self.connect(attempts=2)
                self.mount.abort()
                self.mount.set_tracking(False)
                self.mount.park(self.eq["mount"]["slew_timeout_s"])
                self.log("mount parked, tracking off", event="parked_final")
                break
            except Exception as e:  # noqa: BLE001
                self.log(f"shutdown attempt {attempt + 1} failed: {e}", level="ERROR", event="shutdown_fail")
                try:
                    self.connect(attempts=1)
                except SafeStop:
                    pass
        try:
            self.camera.disconnect(); self.mount.disconnect()  # noqa: E702
        except Exception:  # noqa: BLE001
            pass
        self.q.put(None)
        summary = [r.__dict__ for r in self.results]
        (self.dir / "blocks.json").write_text(json.dumps(summary, indent=1, default=str))
        self.log("night finished", event="night_end")
