"""Night report (Markdown)."""
from __future__ import annotations

from pathlib import Path

from astropy.time import Time


def _hm(iso):
    return iso[11:16] if iso else "—"


def write_report(run: Path, plan, blocks, frames, events, results, monitor_png, tmap) -> Path:
    ev = lambda name: [e for e in events if e.get("event") == name]  # noqa: E731
    sim = bool(ev("sim"))
    outcome = (ev("outcome") or [{"msg": "night outcome: unknown"}])[-1]["msg"].replace("night outcome: ", "")
    dusk, dawn = plan["dusk"], plan["dawn"]
    n_frames = len(frames)
    n_usable = sum(1 for f in frames if f.get("file"))
    holds = [h for b in blocks for h in b.get("holds", [])]
    hold_min = sum((Time(h["end"]) - Time(h["start"])).to_value("min") for h in holds if h.get("end"))
    exp_s = sum(f.get("exptime", 0) for f in frames)
    dark_h = (Time(dawn) - Time(dusk)).to_value("hour")
    L = []
    L.append(f"# 夜间报告 · {plan['site']} · {plan['local_date']} 夜{'（模拟）' if sim else ''}")
    L.append("")
    L.append(f"- 结果：**{outcome}**")
    L.append(f"- 暗夜窗口（太阳 < −12°）：{_hm(dusk)}–{_hm(dawn)} UTC，共 {dark_h:.1f} 小时")
    L.append(f"- 曝光：{n_frames} 帧，可用 {n_usable} 帧，累计积分 {exp_s / 3600:.1f} 小时（占暗夜 {exp_s / 3600 / dark_h:.0%}）")
    L.append(f"- 天气停拍：{len(holds)} 次，共 {hold_min:.0f} 分钟；其中停放 {sum(1 for h in holds if h.get('parked'))} 次")
    errs = ev("error")
    L.append(f"- 设备错误：{len(errs)} 次，自动恢复 {len(ev('recovered'))} 次，安全停机 {len(ev('safe_stop'))} 次")
    if sim:
        L.append(f"- 注入故障：{', '.join(e['data']['fault'] for e in ev('sim_fault')) or '无'}")
    L.append("")
    L.append("## 计划与执行")
    L.append("")
    L.append("| 目标 | 类型 | 计划 (UTC) | 帧 / 可用 | 指向误差 (′) 首次→最终 | 停拍 | 状态 |")
    L.append("|---|---|---|---|---|---|---|")
    usable = {}
    for f in frames:
        if f.get("file"):
            usable[f["target"]] = usable.get(f["target"], 0) + 1
    for b in blocks:
        if b["status"] == "pending":  # block interrupted by SAFE_STOP before its summary was written
            b["status"] = "interrupted (safe stop)"
            b["frames_ok"] = usable.get(b["target"], 0)
        pe = b.get("pointing_err_arcmin") or []
        pes = f"{pe[0]:.1f} → {pe[-1]:.1f}" if pe else "—"
        L.append(f"| {b['target']} | {b['kind']} | {_hm(b['planned'][0])}–{_hm(b['planned'][1])} | "
                 f"{b['frames']} / {b['frames_ok']} | {pes} | {len(b.get('holds', []))} | {b['status']} |")
    for s in plan.get("skipped", []):
        L.append(f"| {s.split(' event')[0]} | — | 未排入：{s.split(': ', 1)[-1]} | | | | |")
    L.append("")
    if monitor_png:
        L.append(f"![云监测与指向](products/{monitor_png})")
        L.append("")
    L.append("## 天气")
    L.append("")
    if holds:
        for h in holds:
            L.append(f"- {_hm(h['start'])}–{_hm(h.get('end'))} UTC 停拍{'，转停放位' if h.get('parked') else '，停跟踪待机'}")
        probes = ev("probe")
        if probes:
            L.append(f"- 停拍期间试拍 {len(probes)} 次（星数：{', '.join(str(p['data']['n_stars']) for p in probes)}）")
    else:
        L.append("- 全夜晴好，未停拍。")
    L.append("")
    L.append("## 指向")
    L.append("")
    sm = ev("sync_mode")
    if sm:
        L.append(f"- {sm[0]['msg']}")
    solved = ev("solved")
    if solved:
        secs = [float(e["msg"].split("solved in ")[1].split("s")[0]) for e in solved]
        L.append(f"- 底片解算 {len(solved)} 次（居中用），平均 {sum(secs) / len(secs):.1f} 秒；失败 {len(ev('solve_fail'))} 次")
    drift = [f.get("drift_arcmin") for f in frames if f.get("drift_arcmin") is not None]
    if drift:
        drift.sort()
        L.append(f"- 拍摄中逐帧解算 {len(drift)} 帧，视场中心偏离目标中位数 {drift[len(drift) // 2]:.1f}′，最大 {drift[-1]:.1f}′")
    L.append("")
    L.append("## 错误与恢复")
    L.append("")
    if errs or ev("safe_stop") or ev("sim_fault"):
        for e in events:
            if e.get("event") in ("sim_fault", "error", "recover_reconnect", "recovered", "safe_stop", "connect_fail",
                                  "shutdown_fail", "center_fail"):
                L.append(f"- {e['t'][11:19]} {e['msg']}")
    else:
        L.append("- 无。")
    L.append("")
    L.append("## 光变曲线")
    L.append("")
    prio = sorted(results, key=lambda r: -(tmap[r["target"]].raw.get("priority", 0) if r["target"] in tmap else 0))
    for r in prio:
        t = tmap.get(r["target"])
        L.append(f"### {r['target']}（{r['type']}）")
        L.append("")
        L.append(f"- {r['n_good']}/{r['n_frames']} 帧进入光变曲线；集合比较星 {r['n_comps']} 颗，检验星 {r['check']}"
                 f"（检验星离散 {r['check_rms_mag'] * 1000:.1f} mmag）；被剔除的比较星：{', '.join(r['comps_rejected']) or '无'}")
        if r["type"] == "transit":
            L.append(f"- 凌星中心 BJD_TDB {r['tc_bjd']:.5f} ± {r['tc_err_min']:.1f} min；O−C = {r['oc_min']:+.1f} min")
            L.append(f"- 深度 {r['depth'] * 100:.3f} ± {r['depth_err'] * 100:.3f}%（Rp/R* = {r['rp']:.4f} ± {r['rp_err']:.4f}）；"
                     f"残差 {r['rms_ppm']:.0f} ppm/帧")
            if sim:
                L.append(f"- 模拟注入真值：Rp/R* = {r['rp_catalog']}，中心时刻 = 星历预报（O−C = 0）")
        elif r["type"] == "eclipsing" and "t_min_hjd" in r:
            L.append(f"- 极小时刻 HJD {r['t_min_hjd']:.5f} ± {r['t_min_err_min']:.1f} min，O−C = {r['oc_min']:+.1f} min，"
                     f"食深 {r['depth_mag']:.2f} mag")
        else:
            L.append(f"- 中位星等 {r['mean_mag']:.3f}，离散 {r['rms_mag'] * 1000:.1f} mmag")
        L.append(f"- 文件：{', '.join(f'`products/{v}`' for k, v in r['files'].items() if k != 'plot')}")
        L.append("")
        L.append(f"![{r['target']}](products/{r['files']['plot']})")
        L.append("")
    if not results:
        L.append("- 没有足够数据生成光变曲线。")
    L.append("## 文件")
    L.append("")
    L.append("- `night.log` 可读日志；`night.jsonl` 结构化事件；`frames.jsonl` 逐帧质量与解算；`plan.json` 计划；`blocks.json` 执行汇总")
    L.append("- `frames/<目标>/*.fits` 目标附近裁切图（Rice 压缩，含 WCS、DATE-OBS、JD-MID、AIRMASS）")
    p = run / "REPORT.md"
    p.write_text("\n".join(L) + "\n")
    return p
