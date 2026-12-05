"""End-to-end check of the Alpaca device path: INDI simulators <- test bridge <- AlpacaMount/AlpacaCamera.

    .venv/bin/python tests/test_alpaca_path.py
"""
import io
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from astropy.io import fits  # noqa: E402

from redbank_auto.astrometry import Solver  # noqa: E402
from redbank_auto.clock import SimClock  # noqa: E402
from redbank_auto.config import load_targets, load_yaml  # noqa: E402
from redbank_auto.devices.alpaca import AlpacaCamera, AlpacaMount  # noqa: E402
from redbank_auto.quality import measure  # noqa: E402
from redbank_auto.sim import IndiServer, SimWorld  # noqa: E402
from astropy.time import Time  # noqa: E402


def main():
    run = ROOT / "runs" / "alpaca-test"
    run.mkdir(parents=True, exist_ok=True)
    site = load_yaml(ROOT / "configs/site_shenzhen.yaml")
    eq = load_yaml(ROOT / "configs/equipment_node1.yaml")
    targets = load_targets(ROOT / "configs/targets.yaml")
    srv = IndiServer(7641, run / "state.json", run / "indi.log")
    srv.start()
    clock = SimClock(Time("2026-11-30T12:00:00"), 20)
    world = SimWorld(srv, clock, site, eq, targets, {}, lambda m, **k: print("[world]", m))
    bridge = None
    try:
        world.configure_hardware()
        world.start()
        bridge = subprocess.Popen([sys.executable, str(ROOT / "tests/alpaca_bridge.py"), "--indi-port", "7641",
                                   "--port", "11131"])
        time.sleep(3)
        world.apply_camera()  # the simulator reloads its saved config on connect; make sure the sensor is right
        time.sleep(1)
        m = AlpacaMount("127.0.0.1", 11131)
        c = AlpacaCamera("127.0.0.1", 11131)
        m.connect(); c.connect()  # noqa: E702
        print("parked:", m.is_parked())
        m.unpark()
        t0 = time.time()
        m.goto(2.4756, 37.675, 120)
        print(f"goto done in {time.time() - t0:.1f}s, position {m.position()}, tracking {m.tracking()}")
        raw = c.expose(30, 60)
        d = fits.getdata(io.BytesIO(raw))
        q = measure(d)
        print(f"image {d.shape} {d.dtype}, {q.n_stars} stars, FWHM {q.fwhm_px:.2f}px")
        p = run / "alpaca.fits"
        p.write_bytes(raw)
        s = Solver(eq["astrometry"]["index_dir"], 206.265 * 2.9 / 50).solve(p, 36.7, 37.5, 15)
        print(f"solved: {s.ra:.3f} {s.dec:+.3f} scale {s.scale:.2f}\"/px in {s.seconds:.1f}s")
        print("sync honoured:", m.sync(*m.position()))
        m.set_tracking(False)
        m.park(120)
        print("parked again:", m.is_parked())
        ok = q.n_stars > 100 and m.is_parked()
        print("ALPACA PATH OK" if ok else "ALPACA PATH FAILED")
        return 0 if ok else 1
    finally:
        if bridge:
            bridge.terminate()
        world.stop()
        srv.stop()


if __name__ == "__main__":
    sys.exit(main())
