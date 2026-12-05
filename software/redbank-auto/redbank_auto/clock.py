"""Clocks. SimClock runs N times faster than wall time from a chosen start."""
from __future__ import annotations

import time

from astropy.time import Time
import astropy.units as u


class RealClock:
    factor = 1.0

    def now(self) -> Time:
        return Time.now()

    def sleep(self, seconds: float):
        time.sleep(max(0.0, seconds))

    def wall(self, seconds: float) -> float:
        """Wall-clock seconds corresponding to `seconds` of observatory time."""
        return seconds


class SimClock:
    def __init__(self, start: Time, factor: float = 60.0):
        self.start = start
        self.factor = factor
        self.t0 = time.monotonic()
        self.offset = 0.0  # extra virtual seconds from skips

    def now(self) -> Time:
        return self.start + ((time.monotonic() - self.t0) * self.factor + self.offset) * u.s

    def sleep(self, seconds: float):
        time.sleep(max(0.0, seconds) / self.factor)

    def wall(self, seconds: float) -> float:
        return seconds / self.factor

    def skip_to(self, t: Time):
        """Jump forward (used while waiting for dusk so the demo does not idle)."""
        dt = (t - self.now()).to_value(u.s)
        if dt > 0:
            self.offset += dt
