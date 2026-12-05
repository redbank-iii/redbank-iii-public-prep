"""Minimal ASCOM Alpaca server backed by INDI devices, for testing redbank_auto.devices.alpaca.

Implements only the endpoints the observatory uses. Not for production.
    python tests/alpaca_bridge.py --indi-port 7641 --port 11131
"""
from __future__ import annotations

import argparse
import io
import json
import struct
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
from astropy.io import fits

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from redbank_auto.devices.indi_devices import IndiCamera, IndiMount  # noqa: E402
from redbank_auto.indi import IndiClient  # noqa: E402

STX = [0]


class State:
    mount: IndiMount
    cam: IndiCamera
    image: np.ndarray | None = None
    exposing = False
    lock = threading.Lock()


def expose_bg(dur):
    try:
        raw = State.cam.expose(dur, dur + 60)
        State.image = fits.getdata(io.BytesIO(raw)).astype(np.int32)
    finally:
        State.exposing = False


def slew_bg(ra, dec):
    State.mount.goto(ra, dec, 300)


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, value=None, err=0, msg=""):
        STX[0] += 1
        body = json.dumps({"Value": value, "ErrorNumber": err, "ErrorMessage": msg, "ClientTransactionID": 0,
                           "ServerTransactionID": STX[0]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def route(self):
        u = urllib.parse.urlparse(self.path)
        parts = u.path.strip("/").split("/")  # api v1 kind n method
        return parts[2], parts[4].lower()

    def do_GET(self):  # noqa: N802
        kind, m = self.route()
        M, C = State.mount, State.cam
        try:
            if kind == "telescope":
                v = {"connected": True, "rightascension": lambda: M.position()[0], "declination": lambda: M.position()[1],
                     "slewing": lambda: (M.c.get(M.dev, "EQUATORIAL_EOD_COORD").state == "Busy"),
                     "tracking": lambda: M.tracking(), "atpark": lambda: M.is_parked(), "equatorialsystem": 1}[m]
                return self.reply(v() if callable(v) else v)
            if m == "imageready":
                return self.reply(State.image is not None and not State.exposing)
            if m in ("sensortype",):
                return self.reply(0)
            if m == "connected":
                return self.reply(True)
            if m == "imagearray":
                img = State.image.T  # Alpaca order [x][y]
                if "imagebytes" in self.headers.get("Accept", ""):
                    a = np.ascontiguousarray(img.astype("<i4"))
                    hdr = struct.pack("<11i", 1, 0, 0, STX[0], 44, 2, 2, 2, a.shape[0], a.shape[1], 0)
                    body = hdr + a.tobytes(order="C")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/imagebytes")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                return self.reply(img.tolist())
            return self.reply(None, 0x400, f"not implemented: {m}")
        except Exception as e:  # noqa: BLE001
            return self.reply(None, 0x500, repr(e))

    def do_PUT(self):  # noqa: N802
        kind, m = self.route()
        n = int(self.headers.get("Content-Length", 0))
        f = dict(urllib.parse.parse_qsl(self.rfile.read(n).decode()))
        M, C = State.mount, State.cam
        try:
            if kind == "telescope":
                if m == "slewtocoordinatesasync":
                    threading.Thread(target=slew_bg, args=(float(f["RightAscension"]), float(f["Declination"])),
                                     daemon=True).start()
                    time.sleep(0.6)
                elif m == "synctocoordinates":
                    M.sync(float(f["RightAscension"]), float(f["Declination"]))
                elif m == "tracking":
                    M.set_tracking(f["Tracking"].lower() == "true")
                elif m == "park":
                    M.park(300)
                elif m == "unpark":
                    M.unpark()
                elif m == "abortslew":
                    M.abort()
                return self.reply()
            if m == "startexposure":
                State.image = None
                State.exposing = True
                threading.Thread(target=expose_bg, args=(float(f["Duration"]),), daemon=True).start()
            elif m == "abortexposure":
                C.abort()
            return self.reply()
        except Exception as e:  # noqa: BLE001
            return self.reply(None, 0x500, repr(e))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--indi-port", type=int, default=7641)
    ap.add_argument("--port", type=int, default=11131)
    a = ap.parse_args()
    c = IndiClient(port=a.indi_port)
    c.connect()
    State.mount = IndiMount(c, "Telescope Simulator")
    State.cam = IndiCamera(c, "CCD Simulator")
    State.mount.connect()
    State.cam.connect()
    ThreadingHTTPServer(("127.0.0.1", a.port), H).serve_forever()


if __name__ == "__main__":
    main()
