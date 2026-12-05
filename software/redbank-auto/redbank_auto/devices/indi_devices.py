"""INDI implementations of Mount and Camera (simulators, AZ-GTi, EQMod, ZWO ASI)."""
from __future__ import annotations

import time

from ..indi import IndiClient, IndiError, IndiTimeout
from .base import Camera, DeviceError, Mount


def _connect(c: IndiClient, dev: str, timeout: float = 20.0, need=()):
    try:
        c.wait_prop(dev, "CONNECTION", timeout)
        p = c.get(dev, "CONNECTION")
        if not (p.values.get("CONNECT") and p.state == "Ok"):
            c.set_switch(dev, "CONNECTION", "CONNECT")
            c.wait(lambda: c.get(dev, "CONNECTION") and c.get(dev, "CONNECTION").values.get("CONNECT")
                   and c.get(dev, "CONNECTION").state == "Ok", timeout, f"{dev} connected")
        for n in need:
            c.wait_prop(dev, n, timeout)
    except IndiError as e:
        raise DeviceError(f"{dev}: connect failed: {e}") from e


class IndiMount(Mount):
    def __init__(self, client: IndiClient, device: str):
        self.c, self.dev = client, device
        self.name = device

    def connect(self):
        _connect(self.c, self.dev, need=("EQUATORIAL_EOD_COORD", "TELESCOPE_PARK", "ON_COORD_SET"))

    def disconnect(self):
        try:
            self.c.set_switch(self.dev, "CONNECTION", "DISCONNECT")
        except IndiError:
            pass

    def position(self):
        p = self.c.get(self.dev, "EQUATORIAL_EOD_COORD")
        if p is None:
            raise DeviceError("mount position unavailable")
        return float(p.values["RA"]), float(p.values["DEC"])

    def _set_coord(self, mode: str, ra_h: float, dec: float, timeout: float):
        try:
            self.c.set_switch(self.dev, "ON_COORD_SET", mode)
            p = self.c.get(self.dev, "EQUATORIAL_EOD_COORD")
            seq = p.seq if p else 0
            self.c.set_number(self.dev, "EQUATORIAL_EOD_COORD", {"RA": ra_h % 24, "DEC": dec})
            # first wait for Busy (or a direct update), then for settle
            self.c.wait_state(self.dev, "EQUATORIAL_EOD_COORD", seq, timeout)
        except IndiTimeout as e:
            p = self.c.get(self.dev, "EQUATORIAL_EOD_COORD")
            raise DeviceError(f"mount {mode.lower()} timed out (coord={p.values if p else None}, state="
                              f"{p.state if p else None}, msgs={[m[2] for m in self.c.messages[-3:]]})") from e
        except IndiError as e:
            raise DeviceError(f"mount {mode.lower()} failed: {e}") from e

    def goto(self, ra_h, dec_deg, timeout):
        if self.is_parked():
            self.unpark()
        self._set_coord("TRACK", ra_h, dec_deg, timeout)

    def sync(self, ra_h, dec_deg):
        before = self.position()
        self._set_coord("SYNC", ra_h, dec_deg, 10)
        time.sleep(0.5)
        after = self.position()
        moved = abs(after[0] - before[0]) * 15 + abs(after[1] - before[1])
        target = abs(after[0] - ra_h) * 15 + abs(after[1] - dec_deg)
        return target < 0.05 or moved > 0.01

    def set_tracking(self, on):
        try:
            if self.c.get(self.dev, "TELESCOPE_TRACK_STATE") is None:
                return
            self.c.set_switch(self.dev, "TELESCOPE_TRACK_STATE", "TRACK_ON" if on else "TRACK_OFF")
            self.c.wait(lambda: self.tracking() == on, 10, "tracking state")
        except IndiError as e:
            raise DeviceError(f"set tracking {on} failed: {e}") from e

    def tracking(self):
        p = self.c.get(self.dev, "TELESCOPE_TRACK_STATE")
        return bool(p and p.values.get("TRACK_ON"))

    def park(self, timeout):
        if self.is_parked():
            return
        try:
            deadline = time.time() + timeout
            for attempt in range(3):
                self.c.set_switch(self.dev, "TELESCOPE_PARK", "PARK")
                time.sleep(1.0)

                def done():
                    p = self.c.get(self.dev, "TELESCOPE_PARK")
                    return self.is_parked() or (p is not None and p.state == "Alert")
                self.c.wait(done, max(1.0, deadline - time.time()), "park")
                if self.is_parked():
                    return
                time.sleep(2.0)  # driver refused (Alert): retry
            raise IndiTimeout("park refused 3 times")
        except IndiError as e:
            p = self.c.get(self.dev, "TELESCOPE_PARK")
            raise DeviceError(f"park failed: {e} (park={p.values if p else None}, state={p.state if p else None}, "
                              f"last msgs={[m[2] for m in self.c.messages[-3:]]})") from e

    def unpark(self):
        try:
            self.c.set_switch(self.dev, "TELESCOPE_PARK", "UNPARK")
            self.c.wait(lambda: not self.is_parked(), 15, "unpark")
        except IndiError as e:
            raise DeviceError(f"unpark failed: {e}") from e

    def is_parked(self):
        p = self.c.get(self.dev, "TELESCOPE_PARK")
        return bool(p and p.values.get("PARK") and p.state != "Busy")

    def abort(self):
        try:
            self.c.set_switch(self.dev, "TELESCOPE_ABORT_MOTION", "ABORT")
        except IndiError:
            pass


class IndiCamera(Camera):
    def __init__(self, client: IndiClient, device: str, gain: float | None = None, offset: float | None = None):
        self.c, self.dev = client, device
        self.name = device
        self.gain, self.offset = gain, offset

    def connect(self):
        _connect(self.c, self.dev, need=("CCD_EXPOSURE", "CCD1"))
        self.c.enable_blob(self.dev, "Also")
        try:
            self.c.set_switch(self.dev, "CCD_FRAME_TYPE", "FRAME_LIGHT")
            if self.c.get(self.dev, "UPLOAD_MODE"):
                self.c.set_switch(self.dev, "UPLOAD_MODE", "UPLOAD_CLIENT")
            if self.c.get(self.dev, "CCD_TRANSFER_FORMAT"):
                self.c.set_switch(self.dev, "CCD_TRANSFER_FORMAT", "FORMAT_FITS")
            if self.gain is not None and self.c.get(self.dev, "CCD_GAIN"):
                self.c.set_number(self.dev, "CCD_GAIN", {"GAIN": self.gain})
            if self.offset is not None and self.c.get(self.dev, "CCD_OFFSET"):
                self.c.set_number(self.dev, "CCD_OFFSET", {"OFFSET": self.offset})
        except IndiError as e:
            raise DeviceError(f"camera setup failed: {e}") from e

    def disconnect(self):
        try:
            self.c.set_switch(self.dev, "CONNECTION", "DISCONNECT")
        except IndiError:
            pass

    def expose(self, seconds, timeout):
        key = (self.dev, "CCD1")
        try:
            prev = self.c.blobs.get(key, (None, None, 0.0))[2]
            self.c.set_number(self.dev, "CCD_EXPOSURE", {"CCD_EXPOSURE_VALUE": seconds})

            def got():
                b = self.c.blobs.get(key)
                if b and b[2] > prev:
                    return b
                p = self.c.get(self.dev, "CCD_EXPOSURE")
                if p is None:
                    raise DeviceError("camera driver disappeared (crash?)")
                if not self.c.alive:
                    raise DeviceError("INDI connection lost")
                if p.state == "Alert":
                    raise DeviceError("camera reported exposure failure")
                return None
            raw, fmt, _ = self.c.wait(got, timeout, "image")
        except IndiTimeout as e:
            self.abort()
            raise DeviceError(f"exposure timed out after {timeout:.0f}s") from e
        except IndiError as e:
            raise DeviceError(f"exposure failed: {e}") from e
        if not fmt.startswith(".fits"):
            raise DeviceError(f"unexpected image format {fmt}")
        return raw

    def abort(self):
        try:
            self.c.set_switch(self.dev, "CCD_ABORT_EXPOSURE", "ABORT")
        except IndiError:
            pass
