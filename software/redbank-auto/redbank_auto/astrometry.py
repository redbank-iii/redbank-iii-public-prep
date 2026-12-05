"""Plate solving with astrometry.net solve-field (offline, local index files)."""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path

from astropy.io import fits
from astropy.wcs import WCS

from .config import ROOT


@dataclass
class Solution:
    ra: float      # J2000 field centre, deg
    dec: float
    scale: float   # arcsec/pix
    rotation: float
    wcs_header: fits.Header
    seconds: float


class SolveError(RuntimeError):
    pass


class Solver:
    def __init__(self, index_dir: str, scale_arcsec: float, cpulimit: float = 30):
        self.index_dir = str((ROOT / index_dir).resolve()) if not os.path.isabs(index_dir) else index_dir
        self.scale = scale_arcsec
        self.cpulimit = cpulimit
        self.exe = shutil.which("solve-field") or "/opt/homebrew/bin/solve-field"
        self.cfg = Path(tempfile.gettempdir()) / f"redbank_astrometry_{os.getpid()}.cfg"
        self.cfg.write_text(f"add_path {self.index_dir}\nautoindex\ninparallel\n")

    def solve(self, fits_path: str | Path, ra_hint: float | None = None, dec_hint: float | None = None,
              radius: float = 15.0) -> Solution:
        import time
        t0 = time.time()
        with tempfile.TemporaryDirectory(prefix="rb_solve_") as td:
            cmd = [self.exe, "--config", str(self.cfg), "--no-plots", "--overwrite", "--downsample", "2",
                   "--scale-units", "arcsecperpix", "--scale-low", f"{self.scale * 0.85:.2f}",
                   "--scale-high", f"{self.scale * 1.15:.2f}", "--cpulimit", str(self.cpulimit),
                   "--new-fits", "none", "--dir", td, "--no-remove-lines", "--uniformize", "0",
                   "--objs", "300", str(fits_path)]
            if ra_hint is not None:
                cmd[1:1] = ["--ra", f"{ra_hint:.4f}", "--dec", f"{dec_hint:.4f}", "--radius", f"{radius}"]
            try:
                out = subprocess.run(cmd, capture_output=True, text=True, timeout=self.cpulimit * 3 + 30).stdout
            except subprocess.TimeoutExpired as e:
                raise SolveError("solve-field timed out") from e
            stem = Path(fits_path).stem
            wcsf = Path(td) / f"{stem}.wcs"
            if not wcsf.exists():
                raise SolveError("no solution" + (" (hinted)" if ra_hint is not None else " (blind)"))
            hdr = fits.getheader(wcsf)
            m = re.search(r"Field rotation angle: up is ([-\d.]+) degrees", out)
            rot = float(m.group(1)) if m else 0.0
            data_hdr = fits.getheader(fits_path)
            w = WCS(hdr)
            nx, ny = data_hdr.get("NAXIS1"), data_hdr.get("NAXIS2")
            c = w.pixel_to_world((nx - 1) / 2, (ny - 1) / 2)
            scale = abs(hdr.get("CD1_1", 0) ** 2 + hdr.get("CD2_1", 0) ** 2) ** 0.5 * 3600
        return Solution(float(c.ra.deg), float(c.dec.deg), scale, rot, hdr, time.time() - t0)
