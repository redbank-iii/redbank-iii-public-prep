"""ASCOM Alpaca implementations (SynScan App / ASCOM Remote / indi_alpaca_server / ZWO ASIAIR-less setups).

Telescope: https://ascom-standards.org/api/  (v1). Camera images via ImageBytes when offered, else JSON.
"""
from __future__ import annotations

import io
import itertools
import json
import struct
import time
import urllib.parse
import urllib.request

import numpy as np
from astropy.io import fits

from .base import Camera, DeviceError, Mount

_tx = itertools.count(1)
CLIENT_ID = 4242


class _Alpaca:
    def __init__(self, host: str, port: int, kind: str, number: int = 0, timeout: float = 30):
        self.base = f"http://{host}:{port}/api/v1/{kind}/{number}/"
        self.timeout = timeout

    def _check(self, body: dict):
        if body.get("ErrorNumber", 0):
            raise DeviceError(f"Alpaca error {body['ErrorNumber']}: {body.get('ErrorMessage')}")
        return body.get("Value")

    def get(self, method: str, **params):
        q = urllib.parse.urlencode(dict(params, ClientID=CLIENT_ID, ClientTransactionID=next(_tx)))
        try:
            with urllib.request.urlopen(self.base + method + "?" + q, timeout=self.timeout) as r:
                return self._check(json.loads(r.read()))
        except (OSError, ValueError) as e:
            raise DeviceError(f"Alpaca GET {method}: {e}") from e

    def put(self, method: str, **params):
        data = urllib.parse.urlencode(dict(params, ClientID=CLIENT_ID, ClientTransactionID=next(_tx))).encode()
        req = urllib.request.Request(self.base + method, data=data, method="PUT")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                return self._check(json.loads(r.read()))
        except (OSError, ValueError) as e:
            raise DeviceError(f"Alpaca PUT {method}: {e}") from e


class AlpacaMount(Mount):
    def __init__(self, host, port, number=0):
        self.a = _Alpaca(host, port, "telescope", number)
        self.name = f"alpaca telescope {host}:{port}/{number}"
        self.j2000 = False

    def connect(self):
        self.a.put("connected", Connected="true")
        try:
            self.j2000 = self.a.get("equatorialsystem") == 2
        except DeviceError:
            self.j2000 = False

    def disconnect(self):
        try:
            self.a.put("connected", Connected="false")
        except DeviceError:
            pass

    def _to_mount(self, ra_h, dec):
        if not self.j2000:
            return ra_h, dec
        from ..coords import jnow_to_j2000
        from astropy.time import Time
        r, d = jnow_to_j2000(ra_h, dec, Time.now())
        return r / 15.0, d

    def position(self):
        ra, dec = float(self.a.get("rightascension")), float(self.a.get("declination"))
        if self.j2000:
            from ..coords import j2000_to_jnow
            from astropy.time import Time
            return j2000_to_jnow(ra * 15, dec, Time.now())
        return ra, dec

    def goto(self, ra_h, dec_deg, timeout):
        if self.is_parked():
            self.unpark()
        if not self.tracking():
            self.set_tracking(True)
        r, d = self._to_mount(ra_h % 24, dec_deg)
        self.a.put("slewtocoordinatesasync", RightAscension=f"{r:.6f}", Declination=f"{d:.6f}")
        t0 = time.time()
        time.sleep(0.5)
        while self.a.get("slewing"):
            if time.time() - t0 > timeout:
                self.abort()
                raise DeviceError("mount slew timed out")
            time.sleep(0.5)

    def sync(self, ra_h, dec_deg):
        before = self.position()
        r, d = self._to_mount(ra_h % 24, dec_deg)
        try:
            self.a.put("synctocoordinates", RightAscension=f"{r:.6f}", Declination=f"{d:.6f}")
        except DeviceError:
            return False
        after = self.position()
        return abs(after[0] - ra_h) * 15 + abs(after[1] - dec_deg) < 0.05 or \
            abs(after[0] - before[0]) * 15 + abs(after[1] - before[1]) > 0.01

    def set_tracking(self, on):
        self.a.put("tracking", Tracking="true" if on else "false")

    def tracking(self):
        return bool(self.a.get("tracking"))

    def park(self, timeout):
        if self.is_parked():
            return
        self.a.put("park")
        t0 = time.time()
        while not self.is_parked():
            if time.time() - t0 > timeout:
                raise DeviceError("park timed out")
            time.sleep(0.5)

    def unpark(self):
        self.a.put("unpark")

    def is_parked(self):
        try:
            return bool(self.a.get("atpark"))
        except DeviceError:
            return False

    def abort(self):
        try:
            self.a.put("abortslew")
        except DeviceError:
            pass


class AlpacaCamera(Camera):
    def __init__(self, host, port, number=0, gain=None, offset=None):
        self.a = _Alpaca(host, port, "camera", number, timeout=120)
        self.name = f"alpaca camera {host}:{port}/{number}"
        self.gain, self.offset = gain, offset
        self.bayer = None

    def connect(self):
        self.a.put("connected", Connected="true")
        try:
            if self.gain is not None:
                self.a.put("gain", Gain=int(self.gain))
            if self.offset is not None:
                self.a.put("offset", Offset=int(self.offset))
        except DeviceError:
            pass
        try:
            if int(self.a.get("sensortype")) == 2:  # RGGB family; offsets tell which
                ox, oy = int(self.a.get("bayeroffsetx")), int(self.a.get("bayeroffsety"))
                self.bayer = {(0, 0): "RGGB", (1, 0): "GRBG", (0, 1): "GBRG", (1, 1): "BGGR"}[(ox % 2, oy % 2)]
        except DeviceError:
            self.bayer = None

    def disconnect(self):
        try:
            self.a.put("connected", Connected="false")
        except DeviceError:
            pass

    def _image(self) -> np.ndarray:
        url = self.a.base + "imagearray?" + urllib.parse.urlencode(dict(ClientID=CLIENT_ID, ClientTransactionID=next(_tx)))
        req = urllib.request.Request(url, headers={"Accept": "application/imagebytes"})
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                ctype = r.headers.get("Content-Type", "")
                raw = r.read()
        except OSError as e:
            raise DeviceError(f"image download failed: {e}") from e
        if "imagebytes" in ctype:
            (ver, err, _, _, start, img_t, tx_t, rank, d1, d2, d3) = struct.unpack("<11i", raw[:44])
            if err:
                raise DeviceError(f"ImageBytes error {err}")
            dt = {1: "<i2", 2: "<i4", 3: "<f8", 4: "<f4", 6: "u1", 8: "<u2"}[tx_t]
            arr = np.frombuffer(raw[start:], dtype=dt)
            arr = arr.reshape((d1, d2) if rank == 2 else (d1, d2, d3))
        else:
            body = json.loads(raw)
            self.a._check(body)
            arr = np.asarray(body["Value"])
        return arr.T if arr.ndim == 2 else arr[..., 1].T   # Alpaca is [x][y]; use G plane of colour images

    def expose(self, seconds, timeout):
        self.a.put("startexposure", Duration=f"{seconds:.3f}", Light="true")
        t0 = time.time()
        while not self.a.get("imageready"):
            if time.time() - t0 > timeout:
                self.abort()
                raise DeviceError(f"exposure timed out after {timeout:.0f}s")
            time.sleep(0.2)
        data = self._image()
        hdr = fits.Header()
        hdr["EXPTIME"] = seconds
        if self.bayer:
            hdr["BAYERPAT"] = self.bayer
        if data.dtype.kind in "iu" and data.max(initial=0) <= 65535 and data.min(initial=0) >= 0:
            data = data.astype(np.uint16)
        buf = io.BytesIO()
        fits.PrimaryHDU(data, hdr).writeto(buf)
        return buf.getvalue()

    def abort(self):
        try:
            self.a.put("abortexposure")
        except DeviceError:
            pass


def alpaca_factory(equip):
    m, c = equip["mount"]["alpaca"], equip["camera"]["alpaca"]

    def make():
        mount = AlpacaMount(m["host"], m["port"], m.get("device_number", 0))
        cam = AlpacaCamera(c["host"], c["port"], c.get("device_number", 0), equip["camera"].get("gain"),
                           equip["camera"].get("offset"))
        return None, mount, cam
    return make
