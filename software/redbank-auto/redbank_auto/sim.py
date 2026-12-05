"""Simulation harness: INDI simulators configured as a Redbank node + a 'world' that
injects clouds, variable-star signals and device faults on the observatory clock.

The observatory code never sees this module; it only sees INDI devices and images.
"""
from __future__ import annotations

import json
import os
import signal
import subprocess
import threading
import time
from pathlib import Path

import numpy as np
import astropy.units as u
from astropy.time import Time

from .config import ROOT
from .indi import IndiClient, IndiError

KSTARS_BIN = Path(os.environ.get("REDBANK_INDI_BIN", "/Applications/KStars.app/Contents/MacOS"))
TEL, CCD, FOC = "Telescope Simulator", "CCD Simulator", "Focuser Simulator"


class IndiServer:
    def __init__(self, port: int, state_file: Path, log_file: Path):
        self.port, self.state_file, self.log_file = port, state_file, log_file
        self.proc: subprocess.Popen | None = None

    def start(self):
        env = dict(os.environ)
        env["PATH"] = f"{ROOT / 'sim' / 'bin'}:{KSTARS_BIN}:{env.get('PATH', '')}"
        env["REDBANK_SIM_STATE"] = str(self.state_file)
        # isolate simulator config/park files (~/.indi) per run so parallel runs cannot interfere
        home = self.state_file.parent / "indi_home"
        home.mkdir(exist_ok=True)
        env["HOME"] = str(home)
        self.proc = subprocess.Popen(
            [str(KSTARS_BIN / "indiserver"), "-p", str(self.port), "-r", "5",
             "indi_simulator_telescope", "indi_simulator_ccd", "indi_simulator_focus"],
            stdout=open(self.log_file, "a"), stderr=subprocess.STDOUT, env=env, start_new_session=True)
        time.sleep(1.0)

    def driver_pid(self, exe: str) -> int | None:
        """PID of one of *our* indiserver's driver children (looked up by parent PID)."""
        if not self.proc:
            return None
        out = subprocess.run(["pgrep", "-P", str(self.proc.pid)], capture_output=True, text=True).stdout.split()
        for pid in out:
            comm = subprocess.run(["ps", "-o", "comm=", "-p", pid], capture_output=True, text=True).stdout.strip()
            if comm.endswith(exe):
                return int(pid)
        return None

    def stop(self):
        if self.proc and self.proc.poll() is None:
            os.killpg(self.proc.pid, signal.SIGTERM)  # our own process group only
            try:
                self.proc.wait(5)
            except subprocess.TimeoutExpired:
                os.killpg(self.proc.pid, signal.SIGKILL)


class SimWorld:
    def __init__(self, server: IndiServer, clock, site: dict, equip: dict, targets, scenario: dict, log):
        self.server, self.clock, self.site, self.eq = server, clock, site, equip
        self.targets = targets
        self.sc = scenario
        self.log = log
        self.c = IndiClient(port=server.port)
        self.stop_flag = threading.Event()
        self.fired: set[int] = set()
        self.thread = threading.Thread(target=self._loop, daemon=True)
        self.injections = [dict(t.raw, ra=t.coord.ra.deg, dec=t.coord.dec.deg) for t in targets
                           if t.raw.get("type") in ("eclipsing", "transit") and scenario.get("inject_variables", True)]
        self.hang_until: Time | None = None
        self.camera_dead_until: Time | None = None
        self.last_kill = 0.0

    # -------------------------------------------------------------- setup
    def configure_hardware(self):
        c = self.c
        c.connect()
        for d in (TEL, CCD, FOC):
            c.wait_prop(d, "CONNECTION", 20)
            c.set_switch(d, "CONNECTION", "CONNECT")
        c.wait_prop(TEL, "MOUNT_MODEL", 20)
        c.wait_prop(CCD, "SIMULATOR_SETTINGS", 20)
        c.wait_prop(FOC, "ABS_FOCUS_POSITION", 20)
        lon = self.site["lon"] % 360
        c.set_number(TEL, "GEOGRAPHIC_COORD", {"LAT": self.site["lat"], "LONG": lon, "ELEV": self.site.get("elev", 0)})
        mm = self.sc.get("mount_model_arcmin", {"MM_IH": 55, "MM_ID": -38})
        full = {k: 0.0 for k in ("MM_IH", "MM_ID", "MM_CH", "MM_NP", "MM_MA", "MM_ME")}
        full.update(mm)
        c.set_number(TEL, "MOUNT_MODEL", full)
        self.apply_camera()
        c.set_switch(TEL, "TELESCOPE_PARK", "PARK")
        time.sleep(0.5)
        self.log(f"simulated hardware configured: mount model {mm} arcmin, sensor "
                 f"{self.eq['camera']['width']}x{self.eq['camera']['height']} @ {self.eq['camera']['pixel_um']}um, "
                 f"f={self.eq['optics']['focal_mm']}mm, time factor 1/{self.clock.factor:g}", event="sim")

    def apply_camera(self):
        c, cam = self.c, self.eq["camera"]
        lim = 12.05  # saturation = lim - 2.5 log10(65000) = 0.01 >= 0 (driver range), so 1 mag = 2.512x in flux
        c.set_number(CCD, "SIMULATOR_SETTINGS", dict(
            SIM_XRES=cam["width"], SIM_YRES=cam["height"], SIM_XSIZE=cam["pixel_um"], SIM_YSIZE=cam["pixel_um"],
            SIM_LIMITINGMAG=lim, SIM_SATURATION=lim - 2.5 * np.log10(65000), SIM_SKYGLOW=19.5, SIM_NOISE=10,
            SIM_TIME_FACTOR=max(0.01, 1.0 / self.clock.factor)))
        c.set_number(CCD, "SCOPE_INFO", {"FOCAL_LENGTH": self.eq["optics"]["focal_mm"],
                                         "APERTURE": self.eq["optics"]["aperture_mm"]})
        # PSF: 50mm camera lenses give ~2.5 px FWHM; the simulator takes seeing from the focuser snoop
        c.set_number(CCD, "SIM_FOCUSING", {"SIM_SEEING": self.sc.get("psf_fwhm_arcsec", 30.0)})
        time.sleep(0.3)
        for p in (36800, 36700):
            c.set_number(FOC, "ABS_FOCUS_POSITION", {"FOCUS_ABSOLUTE_POSITION": p})
            time.sleep(1.2)

    # -------------------------------------------------------------- world loop
    def extinction(self, t: Time) -> float:
        ext = 0.0
        for cl in self.sc.get("clouds", []):
            a, b = Time(cl["start"]), Time(cl["end"])
            if a <= t <= b:
                ramp = min((t - a).sec, (b - t).sec) / max(1.0, cl.get("ramp_min", 5) * 60)
                ext = max(ext, cl["mag"] * min(1.0, ramp))
        return ext

    def write_state(self):
        t = self.clock.now()
        st = {"jd": t.jd, "extinction_mag": self.extinction(t), "inject": self.injections, "utc": t.isot}
        tmp = self.server.state_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(st))
        tmp.replace(self.server.state_file)

    def _loop(self):
        last_cam_check = 0.0
        while not self.stop_flag.is_set():
            try:
                self.write_state()
                now = self.clock.now()
                for i, f in enumerate(self.sc.get("faults", [])):
                    if i not in self.fired and now >= Time(f["at"]):
                        self.fired.add(i)
                        self.fire(f)
                if self.hang_until is not None and now >= self.hang_until:
                    self.c.set_switch(CCD, "SIM_TESTS", [], off=["TIMEOUT"])
                    self.hang_until = None
                    self.log("[world] camera hang cleared", event="sim")
                if self.camera_dead_until is not None and now < self.camera_dead_until and time.time() - self.last_kill > 1.0:
                    pid = self.server.driver_pid("indi_simulator_ccd")
                    if pid:
                        os.kill(pid, signal.SIGKILL)
                        self.last_kill = time.time()
                        self.log("[world] camera driver killed again (dead camera)", event="sim", level="DEBUG")
                if time.time() - last_cam_check > 1.0:
                    last_cam_check = time.time()
                    self.keep_camera_configured()
            except Exception as e:  # noqa: BLE001
                self.log(f"[world] {e!r}", level="DEBUG")
                if not self.c.alive:
                    try:
                        self.c = IndiClient(port=self.server.port)
                        self.c.connect(5)
                    except Exception:  # noqa: BLE001
                        pass
            time.sleep(0.2)

    def keep_camera_configured(self):
        """A restarted simulator driver comes back with default settings (focal length, PSF); real hardware
        keeps its optics. Detect a restart by the driver PID and re-apply everything once it is connected."""
        pid = self.server.driver_pid("indi_simulator_ccd")
        if pid is None:
            return
        if getattr(self, "ccd_pid", None) is None:
            self.ccd_pid = pid
            return
        conn = self.c.get(CCD, "CONNECTION")
        if pid != self.ccd_pid and conn and conn.values.get("CONNECT") and self.c.get(CCD, "SIMULATOR_SETTINGS"):
            self.apply_camera()
            self.ccd_pid = pid
            self.log("[world] camera driver restarted: re-applied sensor/optics settings", event="sim")

    def fire(self, f: dict):
        kind = f["type"]
        self.log(f"[world] injecting fault: {kind}", level="WARN", event="sim_fault", fault=kind)
        if kind == "camera_crash":
            pid = self.server.driver_pid("indi_simulator_ccd")
            if pid:
                os.kill(pid, signal.SIGKILL)  # our own child, by PID
        elif kind == "camera_hang":
            self.c.set_switch(CCD, "SIM_TESTS", ["TIMEOUT"])
            self.hang_until = self.clock.now() + f.get("minutes", 15) * u.min
        elif kind == "camera_dead":
            # keep killing the camera driver until indiserver gives up restarting it (permanent hardware loss)
            self.camera_dead_until = self.clock.now() + f.get("minutes", 600) * u.min
        elif kind == "mount_disconnect":
            self.c.set_switch(TEL, "CONNECTION", "DISCONNECT")
        elif kind == "server_crash":
            self.server.stop()
            time.sleep(self.clock.wall(f.get("down_s", 120)))
            self.server.start()
            try:
                self.c = IndiClient(port=self.server.port)
                self.c.connect(10)
                time.sleep(1)
                self.c.set_switch(FOC, "CONNECTION", "CONNECT")
                self.c.set_switch(TEL, "CONNECTION", "CONNECT")
                time.sleep(1)
                mm = self.sc.get("mount_model_arcmin", {"MM_IH": 55, "MM_ID": -38})
                self.c.wait_prop(TEL, "MOUNT_MODEL", 10)
                self.c.set_number(TEL, "MOUNT_MODEL", dict({k: 0.0 for k in ("MM_CH", "MM_NP", "MM_MA", "MM_ME")}, **mm))
            except IndiError as e:
                self.log(f"[world] reconnect after server restart: {e}", level="WARN")

    def start(self):
        self.write_state()
        self.thread.start()

    def stop(self):
        self.stop_flag.set()
        self.thread.join(2)
        self.c.close()
