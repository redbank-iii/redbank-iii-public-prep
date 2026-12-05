"""Night log: JSONL (machine) + text (human). Every line carries observatory time and wall time."""
from __future__ import annotations

import json
import threading
import time
from pathlib import Path


class NightLog:
    def __init__(self, run_dir: Path, clock, echo: bool = True):
        self.dir = Path(run_dir)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.clock = clock
        self.jsonl = open(self.dir / "night.jsonl", "a", buffering=1)
        self.text = open(self.dir / "night.log", "a", buffering=1)
        self.echo = echo
        self.lock = threading.Lock()
        self.state = "INIT"
        self.counts: dict[str, int] = {}

    def __call__(self, msg: str, level: str = "INFO", event: str | None = None, **data):
        t = self.clock.now()
        rec = {"t": t.isot[:23], "wall": time.strftime("%H:%M:%S"), "level": level, "state": self.state,
               "event": event, "msg": msg}
        if data:
            rec["data"] = data
        line = f"{rec['t'][:19]}Z [{level:5s}] {self.state:13s} {msg}"
        if data:
            short = ", ".join(f"{k}={v}" for k, v in data.items() if not isinstance(v, (list, dict)))
            if short:
                line += f"  ({short})"
        with self.lock:
            self.jsonl.write(json.dumps(rec, ensure_ascii=False, default=str) + "\n")
            self.text.write(line + "\n")
            if event:
                self.counts[event] = self.counts.get(event, 0) + 1
            if self.echo:
                print(line, flush=True)

    def set_state(self, s: str):
        if s != self.state:
            old = self.state
            self.state = s
            self(f"state {old} -> {s}", event="state")
