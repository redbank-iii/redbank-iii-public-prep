"""Command line: plan / sim-night / night / morning / validate-tess."""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import astropy.units as u
from astropy.time import Time

from .config import ROOT, load_targets, load_yaml
from .planner import plan_night


def _load(args):
    site = load_yaml(args.site)
    equip = load_yaml(args.equipment)
    targets = load_targets(args.targets)
    return site, equip, targets


def cmd_plan(args):
    site, equip, targets = _load(args)
    p = plan_night(site, targets, args.date)
    print(json.dumps(p, indent=1, ensure_ascii=False))


def _indi_factory(equip, port):
    from .indi import IndiClient
    from .devices.indi_devices import IndiCamera, IndiMount

    def make():
        c = IndiClient(port=port)
        c.connect()
        m = IndiMount(c, equip["mount"]["indi_device"])
        cam = IndiCamera(c, equip["camera"]["indi_device"], equip["camera"].get("gain"), equip["camera"].get("offset"))
        return c, m, cam
    return make


def _device_factory(equip, host, port):
    if equip["mount"]["driver"] == "alpaca":
        from .devices.alpaca import alpaca_factory
        return alpaca_factory(equip)
    from .indi import IndiClient
    from .devices.indi_devices import IndiCamera, IndiMount

    def make():
        c = IndiClient(host=host, port=port)
        c.connect()
        return (c, IndiMount(c, equip["mount"]["indi_device"]),
                IndiCamera(c, equip["camera"]["indi_device"], equip["camera"].get("gain"), equip["camera"].get("offset")))
    return make


def cmd_sim_night(args):
    from .catalog import fetch_field
    from .clock import SimClock
    from .log import NightLog
    from .observatory import Observatory
    from .sim import IndiServer, SimWorld

    site, equip, targets = _load(args)
    scenario = load_yaml(args.scenario) if args.scenario else {}
    equip["camera"]["exposure_timeout_pad_s"] = scenario.get("exposure_timeout_pad_s", 20)
    run = Path(args.out or ROOT / "runs" / f"sim-{args.date}")
    run.mkdir(parents=True, exist_ok=True)
    plan = plan_night(site, targets, args.date)
    if args.end:
        plan["dawn"] = min(Time(plan["dawn"]), Time(args.end)).isot
    (run / "plan.json").write_text(json.dumps(plan, indent=1, ensure_ascii=False))
    for t in targets:
        fetch_field(t.coord.ra.deg, t.coord.dec.deg, 10.0)
    start = Time(args.start) if args.start else Time(plan["dusk"]) - 20 * u.min
    clock = SimClock(start, args.factor)
    log = NightLog(run, clock)
    log(f"SIMULATION: night {args.date}, clock x{args.factor:g} from {start.isot[:16]}Z", event="sim")
    for b in plan["blocks"]:
        log(f"plan: {b['start'][11:16]}-{b['end'][11:16]}Z {b['target']:12s} {b['kind']:7s} {b['reason']}", event="plan")
    for s in plan["skipped"]:
        log(f"plan: skipped {s}", event="plan")
    server = IndiServer(args.port, run / "sim_state.json", run / "indiserver.log")
    server.start()
    world = SimWorld(server, clock, site, equip, targets, scenario, log)
    try:
        world.configure_hardware()
        world.start()
        obs = Observatory(site, equip, targets, plan, _device_factory(equip, "127.0.0.1", args.port), clock, run, log,
                          keep_full_every=scenario.get("keep_full_every", 0))
        outcome = obs.run()
        log(f"night outcome: {outcome}", event="outcome")
    finally:
        world.stop()
        server.stop()
    if not args.no_morning:
        from .morning import morning
        morning(run, site, equip, targets, log)


def cmd_night(args):
    from .clock import RealClock
    from .log import NightLog
    from .observatory import Observatory
    site, equip, targets = _load(args)
    date = args.date or Time.now().strftime("%Y-%m-%d")
    plan = plan_night(site, targets, date)
    run = Path(args.out or ROOT / "runs" / f"night-{date}")
    run.mkdir(parents=True, exist_ok=True)
    (run / "plan.json").write_text(json.dumps(plan, indent=1, ensure_ascii=False))
    clock = RealClock()
    log = NightLog(run, clock)
    obs = Observatory(site, equip, targets, plan, _device_factory(equip, args.host, args.port), clock, run, log,
                      keep_full_every=1)
    log(f"night outcome: {obs.run()}", event="outcome")
    from .morning import morning
    morning(run, site, equip, targets, log)


def cmd_morning(args):
    from .clock import RealClock
    from .log import NightLog
    from .morning import morning
    site, equip, targets = _load(args)
    run = Path(args.run)
    morning(run, site, equip, targets, NightLog(run, RealClock()))


def cmd_validate(args):
    from .validate_tess import validate
    validate(Path(args.out), args.target, args.sector, args.size)


def main(argv=None):
    import warnings
    warnings.filterwarnings("ignore", category=RuntimeWarning)
    warnings.filterwarnings("ignore", module="erfa")
    ap = argparse.ArgumentParser(prog="redbank")
    ap.add_argument("--site", default=str(ROOT / "configs" / "site_shenzhen.yaml"))
    ap.add_argument("--equipment", default=str(ROOT / "configs" / "equipment_node1.yaml"))
    ap.add_argument("--targets", default=str(ROOT / "configs" / "targets.yaml"))
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("plan"); p.add_argument("--date", required=True); p.set_defaults(f=cmd_plan)  # noqa: E702
    p = sub.add_parser("sim-night")
    p.add_argument("--date", required=True)
    p.add_argument("--factor", type=float, default=20)
    p.add_argument("--scenario")
    p.add_argument("--start")
    p.add_argument("--end")
    p.add_argument("--port", type=int, default=7630)
    p.add_argument("--out")
    p.add_argument("--no-morning", action="store_true")
    p.set_defaults(f=cmd_sim_night)
    p = sub.add_parser("night"); p.add_argument("--date"); p.add_argument("--host", default="127.0.0.1")  # noqa: E702
    p.add_argument("--port", type=int, default=7624); p.add_argument("--out"); p.set_defaults(f=cmd_night)  # noqa: E702
    p = sub.add_parser("morning"); p.add_argument("run"); p.set_defaults(f=cmd_morning)  # noqa: E702
    p = sub.add_parser("validate-tess")
    p.add_argument("--target", default="HD 189733")
    p.add_argument("--sector", type=int)
    p.add_argument("--size", type=int, default=41)
    p.add_argument("--out", default=str(ROOT / "runs" / "validate-tess"))
    p.set_defaults(f=cmd_validate)
    args = ap.parse_args(argv)
    args.f(args)


if __name__ == "__main__":
    main()
