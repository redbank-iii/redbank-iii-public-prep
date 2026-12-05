"""Minimal pure-Python INDI client (protocol 1.7).

Only what an unattended observatory needs: property cache, number/switch/text
updates, BLOB reception, waiting for property state changes.
"""
from __future__ import annotations

import base64
import socket
import threading
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from typing import Callable
from xml.sax.saxutils import escape, quoteattr


class IndiError(RuntimeError):
    pass


class IndiTimeout(IndiError):
    pass


@dataclass
class Prop:
    device: str
    name: str
    kind: str  # Number / Switch / Text / Light / BLOB
    state: str = "Idle"
    perm: str = "rw"
    values: dict = field(default_factory=dict)
    rule: str = ""
    updated: float = 0.0
    seq: int = 0


class IndiClient:
    def __init__(self, host: str = "127.0.0.1", port: int = 7624, log: Callable[[str], None] | None = None):
        self.host, self.port = host, port
        self.props: dict[tuple[str, str], Prop] = {}
        self.blobs: dict[tuple[str, str], tuple[bytes, str, float]] = {}
        self.messages: list[tuple[float, str, str]] = []
        self.cv = threading.Condition()
        self.sock: socket.socket | None = None
        self.reader: threading.Thread | None = None
        self.alive = False
        self.log = log or (lambda s: None)

    # ---------------------------------------------------------------- connection
    def connect(self, timeout: float = 10.0):
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            try:
                self.sock = socket.create_connection((self.host, self.port), timeout=5)
                break
            except OSError as e:  # server not up yet
                last = e
                time.sleep(0.3)
        else:
            raise IndiError(f"cannot connect to indiserver {self.host}:{self.port}: {last}")
        self.sock.settimeout(None)
        self.alive = True
        self.reader = threading.Thread(target=self._read_loop, daemon=True)
        self.reader.start()
        self._send("<getProperties version='1.7'/>")

    def close(self):
        self.alive = False
        try:
            if self.sock:
                self.sock.shutdown(socket.SHUT_RDWR)
                self.sock.close()
        except OSError:
            pass

    def _send(self, xml: str):
        if not self.sock or not self.alive:
            raise IndiError("not connected")
        try:
            self.sock.sendall(xml.encode())
        except OSError as e:
            self.alive = False
            raise IndiError(f"send failed: {e}") from e

    def _read_loop(self):
        parser = ET.XMLPullParser(events=("start", "end"))
        parser.feed("<stream>")
        depth = 0
        try:
            while self.alive:
                data = self.sock.recv(1 << 20)
                if not data:
                    break
                parser.feed(data)
                for ev, el in parser.read_events():
                    if ev == "start":
                        depth += 1
                    else:
                        depth -= 1
                        if depth == 1:  # top-level element finished (stream is depth 1)
                            self._handle(el)
                            el.clear()
        except Exception as e:  # noqa: BLE001
            self.log(f"indi reader stopped: {e!r}")
        finally:
            self.alive = False
            with self.cv:
                self.cv.notify_all()

    # ---------------------------------------------------------------- parsing
    def _handle(self, el: ET.Element):
        tag = el.tag
        dev = el.get("device", "")
        name = el.get("name", "")
        now = time.time()
        if tag == "message":
            msg = el.get("message", "")
            with self.cv:
                self.messages.append((now, dev, msg))
                self.messages = self.messages[-500:]
            return
        if tag == "delProperty":
            with self.cv:
                for k in [k for k in self.props if k[0] == dev and (not name or k[1] == name)]:
                    del self.props[k]
                self.cv.notify_all()
            return
        kind = None
        for k in ("Number", "Switch", "Text", "Light", "BLOB"):
            if tag in (f"def{k}Vector", f"set{k}Vector"):
                kind = k
        if kind is None:
            return
        with self.cv:
            p = self.props.get((dev, name))
            if p is None or tag.startswith("def"):
                p = Prop(dev, name, kind, perm=el.get("perm", "rw"), rule=el.get("rule", ""))
                if (dev, name) in self.props:  # re-definition: keep values and the update counter monotonic
                    p.values = self.props[(dev, name)].values
                    p.seq = self.props[(dev, name)].seq
                self.props[(dev, name)] = p
            if el.get("state"):
                p.state = el.get("state")
            for child in el:
                cname = child.get("name")
                text = (child.text or "").strip()
                if kind == "Number":
                    try:
                        p.values[cname] = parse_sexa(text)
                    except ValueError:
                        p.values[cname] = text
                elif kind == "Switch":
                    p.values[cname] = text == "On"
                elif kind == "BLOB":
                    if text:
                        raw = base64.b64decode(text)
                        fmt = child.get("format", "")
                        self.blobs[(dev, name)] = (raw, fmt, now)
                        p.values[cname] = len(raw)
                else:
                    p.values[cname] = text
            p.updated = now
            p.seq += 1
            self.cv.notify_all()

    # ---------------------------------------------------------------- access
    def get(self, dev: str, name: str) -> Prop | None:
        with self.cv:
            return self.props.get((dev, name))

    def value(self, dev: str, name: str, elem: str):
        p = self.get(dev, name)
        if p is None:
            raise IndiError(f"property {dev}.{name} not defined")
        return p.values.get(elem)

    def wait_prop(self, dev: str, name: str, timeout: float = 15.0) -> Prop:
        return self.wait(lambda: self.props.get((dev, name)), timeout, f"{dev}.{name} defined")

    def wait(self, pred: Callable[[], object], timeout: float, what: str = "condition"):
        deadline = time.time() + timeout
        with self.cv:
            while True:
                r = pred()
                if r:
                    return r
                left = deadline - time.time()
                if left <= 0:
                    raise IndiTimeout(f"timeout waiting for {what}")
                if not self.alive:
                    raise IndiError(f"connection lost while waiting for {what}")
                self.cv.wait(min(left, 0.5))

    # ---------------------------------------------------------------- commands
    def set_number(self, dev: str, name: str, values: dict[str, float]):
        body = "".join(f"<oneNumber name={quoteattr(k)}>{v:.10g}</oneNumber>" for k, v in values.items())
        self._send(f"<newNumberVector device={quoteattr(dev)} name={quoteattr(name)}>{body}</newNumberVector>")

    def set_switch(self, dev: str, name: str, on: list[str] | str, off: list[str] = ()):  # type: ignore[assignment]
        if isinstance(on, str):
            on = [on]
        p = self.get(dev, name)
        vals = {}
        if p and p.rule == "OneOfMany":
            vals = {k: False for k in p.values}
        for k in off:
            vals[k] = False
        for k in on:
            vals[k] = True
        body = "".join(f"<oneSwitch name={quoteattr(k)}>{'On' if v else 'Off'}</oneSwitch>" for k, v in vals.items())
        self._send(f"<newSwitchVector device={quoteattr(dev)} name={quoteattr(name)}>{body}</newSwitchVector>")

    def set_text(self, dev: str, name: str, values: dict[str, str]):
        body = "".join(f"<oneText name={quoteattr(k)}>{escape(v)}</oneText>" for k, v in values.items())
        self._send(f"<newTextVector device={quoteattr(dev)} name={quoteattr(name)}>{body}</newTextVector>")

    def enable_blob(self, dev: str, mode: str = "Also"):
        self._send(f"<enableBLOB device={quoteattr(dev)}>{mode}</enableBLOB>")

    def wait_state(self, dev: str, name: str, after_seq: int, timeout: float, ok=("Ok", "Idle")) -> Prop:
        """Wait until property updates past after_seq and leaves Busy."""
        def done():
            p = self.props.get((dev, name))
            if p and p.seq > after_seq and p.state != "Busy":
                return p
            return None
        p = self.wait(done, timeout, f"{dev}.{name} to settle")
        if p.state not in ok:
            raise IndiError(f"{dev}.{name} ended in state {p.state}")
        return p


def parse_sexa(text: str) -> float:
    text = text.strip()
    if ":" not in text and " " not in text:
        return float(text)
    sign = -1.0 if text.startswith("-") else 1.0
    parts = [abs(float(x)) for x in text.replace(" ", ":").split(":") if x]
    v = 0.0
    for i, x in enumerate(parts):
        v += x / (60 ** i)
    return sign * v
