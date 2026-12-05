#!/usr/bin/env python3
"""端到端浏览器测试：在本地 Chrome（通过 CDP 连接）新标签页里跑一遍完整出片流程。

  python3 test/e2e.py            默认子集：6 亮 + 4 暗 + 4 平 + 4 偏置（约 420MB）
  python3 test/e2e.py --full     full55 全部 143 个文件（约 3.3GB，慢）
  python3 test/e2e.py --data DIR 指定数据目录（默认 test/full55）
  python3 test/e2e.py --keep     测完不关标签页（调试用）

步骤：起 python3 -m http.server（绑 127.0.0.1，记录 PID，测完只杀这个 PID）→ daemon 里 ctx.new_page()
→ 页面内 fetch 数据文件，用 DataTransfer 构造 File，对 [data-testid=drop] dispatch 'drop' 事件
→ 点 [data-testid=start] → 等 body[data-state] 变成 done/error → 截图 → 检查控制台错误
→ 拦截 <a download>.click()（不真正下载到 ~/Downloads），检查 PNG/FITS/报告 下载产物大小 → 关闭自己的标签页。
结果写到 test/out/e2e.md、test/out/e2e.json、test/out/e2e/*.png。
"""
import argparse, json, os, pathlib, socket, subprocess, sys, time, urllib.request, urllib.error

HERE = pathlib.Path(__file__).resolve().parent
APP = HERE.parent
OUT = HERE / "out"
CDP = pathlib.Path.home() / ".agents/chrome-cdp"

ap = argparse.ArgumentParser()
ap.add_argument("--full", action="store_true")
ap.add_argument("--data", default=str(HERE / "full55"))
ap.add_argument("--keep", action="store_true")
ap.add_argument("--timeout", type=int, default=0, help="处理超时秒数（默认子集 600，全量 1800）")
args = ap.parse_args()
TIMEOUT = args.timeout or (1800 if args.full else 600)


def cdp(code):
    """在 daemon 里执行片段；片段最后 print(json.dumps(...))，这里解析返回。"""
    tok = (CDP / "token").read_text()
    req = urllib.request.Request("http://127.0.0.1:9333/", data=code.encode(), headers={"X-Token": tok})
    try:
        body = urllib.request.urlopen(req, timeout=620).read().decode()
    except urllib.error.HTTPError as e:
        raise RuntimeError("daemon 执行出错：\n" + e.read().decode())
    lines = [l for l in body.strip().splitlines() if l.strip()]
    return json.loads(lines[-1]) if lines else None


def daemon_ok():
    try:
        return cdp("import json\nprint(json.dumps(browser.is_connected()))") is True
    except Exception as e:
        print("daemon 不可用：", e)
        return False


# ---------- 选文件 ----------
data = pathlib.Path(args.data).resolve()
files = sorted(p for p in data.iterdir() if p.suffix.lower() in (".fit", ".fits", ".fts"))
if not args.full:
    pick = {"NGC": 6, "dar": 4, "fla": 4, "bia": 4}
    sel, cnt = [], {}
    for p in files:
        k = next((k for k in pick if p.name.lower().startswith(k.lower())), None)
        if k is None:
            k = "NGC" if "light" in p.name.lower() else None
        if k and cnt.get(k, 0) < pick[k]:
            sel.append(p); cnt[k] = cnt.get(k, 0) + 1
    files = sel
try:
    rel = [str(p.relative_to(APP)) for p in files]
except ValueError:
    sys.exit("数据目录必须在 app0 目录下（静态服务以 app0 为根）")
total_mb = sum(p.stat().st_size for p in files) / 1e6
print(f"[e2e] {len(files)} 个文件，{total_mb:.0f} MB")

if not daemon_ok():
    sys.exit("Chrome daemon 没在跑或没连上。请先启动本地 Chrome CDP 服务，并在 Chrome 里允许连接。")

# ---------- 静态服务 ----------
s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
OUT.mkdir(exist_ok=True); (OUT / "e2e").mkdir(exist_ok=True)
srv_log = open(OUT / "e2e" / "server.log", "w")
srv = subprocess.Popen([sys.executable, "-m", "http.server", str(port), "--bind", "127.0.0.1", "--directory", str(APP)], stdout=srv_log, stderr=subprocess.STDOUT)
SRV_PID = srv.pid
print(f"[e2e] 静态服务 PID {SRV_PID} 端口 {port}")
base = f"http://127.0.0.1:{port}"
for _ in range(50):
    try:
        urllib.request.urlopen(base + "/public/index.html", timeout=1); break
    except Exception:
        time.sleep(0.1)

result = {"time": time.strftime("%Y-%m-%dT%H:%M:%S"), "files": len(files), "MB": round(total_mb), "full": args.full, "checks": {}}
stamp = time.strftime("%Y%m%d-%H%M%S")
try:
    # ---------- 打开新标签页 ----------
    cdp(f"""
import json, time
E2E = {{"console": [], "pageerrors": [], "failed": []}}
E2E_PAGE = ctx.new_page()
E2E_PAGE.set_viewport_size({{"width": 1366, "height": 900}})
def _con(m):
    if m.type in ("error", "warning"): E2E["console"].append({{"type": m.type, "text": m.text[:400]}})
E2E_PAGE.on("console", _con)
E2E_PAGE.on("pageerror", lambda e: E2E["pageerrors"].append(str(e)[:400]))
E2E_PAGE.on("requestfailed", lambda r: E2E["failed"].append(r.url[:200]))
E2E_PAGE.goto({json.dumps(base + "/public/index.html#/process")}, wait_until="load")  # 出片页；首页现在是网络首页
E2E_PAGE.wait_for_selector("[data-testid=drop]", timeout=20000)
print(json.dumps({{"title": E2E_PAGE.title()}}))
""")
    print("[e2e] 页面已打开")
    cdp(f"""
import json
E2E_PAGE.screenshot(path={json.dumps(str(OUT / "e2e" / f"{stamp}-0-idle.png"))})
print(json.dumps(1))
""")
    # ---------- 页面内拉取文件（后台进行，轮询） ----------
    urls = [base + "/" + r.replace(" ", "%20") for r in rel]
    names = [p.name for p in files]
    cdp(f"""
import json
E2E_PAGE.evaluate('''([urls, names]) => {{
  window.__e2e = {{ done: 0, err: null, files: [] }};
  (async () => {{
    try {{
      for (let i = 0; i < urls.length; i++) {{
        const r = await fetch(urls[i]); if (!r.ok) throw new Error(urls[i] + " " + r.status);
        const b = await r.blob();
        window.__e2e.files.push(new File([b], names[i], {{ type: "application/fits" }}));
        window.__e2e.done = i + 1;
      }}
    }} catch (e) {{ window.__e2e.err = String(e); }}
  }})();
}}''', [{json.dumps(urls)}, {json.dumps(names)}])
print(json.dumps(1))
""")
    t0 = time.time()
    while True:
        st = cdp("import json\nprint(json.dumps(E2E_PAGE.evaluate('() => ({done: window.__e2e.done, err: window.__e2e.err})')))")
        if st["err"]:
            raise RuntimeError("页面内拉取文件失败：" + st["err"])
        if st["done"] >= len(urls):
            break
        if time.time() - t0 > 900:
            raise RuntimeError("拉取文件超时")
        time.sleep(1)
    result["fetchSeconds"] = round(time.time() - t0, 1)
    print(f"[e2e] 文件已载入页面（{result['fetchSeconds']}s），模拟拖入")

    # ---------- 模拟拖入 ----------
    r = cdp("""
import json
r = E2E_PAGE.evaluate('''() => {
  const dt = new DataTransfer();
  for (const f of window.__e2e.files) dt.items.add(f);
  const el = document.querySelector("[data-testid=drop]");
  el.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
  el.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
  el.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  return dt.files.length;
}''')
print(json.dumps(r))
""")
    result["dropped"] = r
    # 等识别完成、开始按钮可用
    t1 = time.time()
    while True:
        st = cdp("""
import json
print(json.dumps(E2E_PAGE.evaluate('''() => {
  const b = document.querySelector("[data-testid=start]");
  return { state: document.body.dataset.state || "", start: !!b && !b.disabled, status: (document.querySelector("[data-testid=status]")||{}).textContent || "",
           err: (document.querySelector("[data-testid=error]")||{}).innerText || "" };
}''')))
""")
        if st["start"] or st["state"] == "error" or time.time() - t1 > 120:
            break
        time.sleep(0.5)
    result["scanSeconds"] = round(time.time() - t1, 1)
    result["checks"]["识别后开始按钮可用"] = st["start"]
    cdp(f"""
import json
E2E_PAGE.screenshot(path={json.dumps(str(OUT / "e2e" / f"{stamp}-1-ready.png"))}, full_page=True)
print(json.dumps(1))
""")
    if not st["start"]:
        raise RuntimeError(f"识别后没有可用的开始按钮：state={st['state']} status={st['status']} err={st['err'][:200]}")
    print(f"[e2e] 识别完成（{result['scanSeconds']}s），点击开始")

    # ---------- 开始处理 ----------
    cdp("""
import json
E2E_PAGE.click("[data-testid=start]")
print(json.dumps(1))
""")
    t2 = time.time(); last = ""; trace = []
    while True:
        st = cdp("""
import json
print(json.dumps(E2E_PAGE.evaluate('''() => ({ state: document.body.dataset.state || "", status: (document.querySelector("[data-testid=status]")||{}).textContent || "",
  mem: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1e6) : null })''')))
""")
        if st["status"] != last:
            last = st["status"]; trace.append([round(time.time() - t2, 1), st["state"], st["status"][:60]])
            print(f"  {trace[-1][0]:7.1f}s  {st['state']:8s} {st['status'][:60]}")
        if st["state"] in ("done", "error"):
            break
        if time.time() - t2 > TIMEOUT:
            st["state"] = "timeout"; break
        time.sleep(1)
    result["processSeconds"] = round(time.time() - t2, 1)
    if st["state"] == "done":
        time.sleep(4)  # 等揭晓动画结束
        view = cdp("""
import json
print(json.dumps(E2E_PAGE.evaluate('''() => {
  // 成片画布：优先 [data-testid=result]，否则取页面上面积最大的 canvas
  let el = document.querySelector("[data-testid=result]");
  if (el && el.tagName !== "CANVAS") el = el.querySelector("canvas") || el;
  if (!el) el = [...document.querySelectorAll("canvas")].sort((a, b) => b.width * b.height - a.width * a.height)[0];
  if (!el) return { found: false };
  const r = el.getBoundingClientRect();
  let mean = null;
  try {
    if (el.tagName === "CANVAS") {
      const c = document.createElement("canvas"); c.width = 64; c.height = 64;
      const g = c.getContext("2d"); g.drawImage(el, 0, 0, 64, 64);
      const d = g.getImageData(0, 0, 64, 64).data; let s = 0; for (let i = 0; i < d.length; i += 4) s += (d[i] + d[i + 1] + d[i + 2]) / 3;
      mean = s / (64 * 64);
    }
  } catch (e) { mean = "err:" + e.message; }
  return { scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth, found: true, byTestId: !!document.querySelector("[data-testid=result]"), tag: el.tagName, cssW: Math.round(r.width), cssH: Math.round(r.height), w: el.width, h: el.height, mean };
}''')))
""")
        result["viewer"] = view
        result["checks"]["成片画布可见（显示宽度 ≥ 400px）"] = bool(view.get("found")) and view.get("cssW", 0) >= 400
        result["checks"]["结果页无横向溢出（scrollWidth ≤ clientWidth）"] = view.get("scrollW", 0) <= view.get("clientW", 0) + 1
        result["checks"]["成片画布内容非全黑（缩略均值 > 5/255）"] = isinstance(view.get("mean"), (int, float)) and view["mean"] > 5
    result["finalState"] = st["state"]
    result["trace"] = trace
    result["pageHeapMB"] = st.get("mem")
    shot = OUT / "e2e" / f"{stamp}-2-{st['state']}.png"
    cdp(f"""
import json
E2E_PAGE.screenshot(path={json.dumps(str(shot))}, full_page=True)
print(json.dumps(1))
""")
    result["screenshot"] = str(shot.relative_to(APP))
    result["checks"]["处理完成（state=done）"] = st["state"] == "done"
    if st["state"] == "error":
        result["errorText"] = cdp("import json\nprint(json.dumps(E2E_PAGE.evaluate('() => (document.querySelector(\"[data-testid=error]\")||{}).innerText || \"\"')))")[:500]

    # ---------- 下载按钮：拦截 a.click，检查产物 ----------
    if st["state"] == "done":
        dl = cdp("""
import json
E2E_PAGE.evaluate('''() => {
  window.__dl = [];
  const orig = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (this.download) { window.__dl.push({ name: this.download, href: this.href }); return; }
    return orig.call(this);
  };
}''')
out = {}
for tid in ("download-png", "download-fits", "download-report", "download-jpg"):
    info = E2E_PAGE.evaluate('''(tid) => { const b = document.querySelector(`[data-testid=${tid}]`);
      if (!b) return { exists: false };
      const r = b.getBoundingClientRect();
      return { exists: true, disabled: !!b.disabled, visible: r.width > 0 && r.height > 0 }; }''', tid)
    if info.get("exists") and not info.get("disabled"):
        n0 = E2E_PAGE.evaluate("() => window.__dl.length")
        E2E_PAGE.evaluate('''(tid) => document.querySelector(`[data-testid=${tid}]`).click()''', tid)
        for _ in range(100):
            if E2E_PAGE.evaluate("() => window.__dl.length") > n0: break
            E2E_PAGE.wait_for_timeout(100)
        got = E2E_PAGE.evaluate('''async (n0) => { const d = window.__dl[n0]; if (!d) return null;
          const b = await (await fetch(d.href)).blob(); const head = new Uint8Array(await b.slice(0, 16).arrayBuffer());
          return { name: d.name, size: b.size, head: Array.from(head) }; }''', n0)
        info["download"] = got
    out[tid] = info
print(json.dumps(out))
""")
        result["downloads"] = dl
        png = (dl.get("download-png") or {}).get("download") or {}
        fits = (dl.get("download-fits") or {}).get("download") or {}
        result["checks"]["下载 PNG 按钮可见可用"] = bool(dl.get("download-png", {}).get("visible")) and not dl.get("download-png", {}).get("disabled", True)
        result["checks"]["PNG 产物有效（PNG 签名，>100KB）"] = png.get("head", [])[:4] == [137, 80, 78, 71] and png.get("size", 0) > 100e3
        result["checks"]["FITS 产物有效（SIMPLE 开头，2880 对齐）"] = bytes(fits.get("head", [])[:6]) == b"SIMPLE" and fits.get("size", 1) % 2880 == 0
        result["checks"]["质检报告可下载"] = bool((dl.get("download-report") or {}).get("download"))

    ev = cdp("import json\nprint(json.dumps(E2E))")
    result["console"] = ev["console"]; result["pageerrors"] = ev["pageerrors"]; result["requestfailed"] = ev["failed"]
    errs = [c for c in ev["console"] if c["type"] == "error"]
    result["checks"]["无控制台错误"] = not errs
    result["checks"]["无未捕获异常"] = not ev["pageerrors"]
except Exception as e:
    result["exception"] = str(e)[:2000]
    print("[e2e] 异常：", str(e)[:2000])
    try:
        cdp(f"""
import json
E2E_PAGE.screenshot(path={json.dumps(str(OUT / "e2e" / f"{stamp}-x-exception.png"))}, full_page=True)
print(json.dumps(1))
""")
    except Exception:
        pass
finally:
    if not args.keep:
        try:
            cdp("import json\nE2E_PAGE.close()\nprint(json.dumps(1))")
            print("[e2e] 已关闭自己的标签页")
        except Exception as e:
            print("[e2e] 关闭标签页失败：", e)
    srv.terminate()  # 只杀自己启动的这个 PID
    try:
        srv.wait(5)
    except subprocess.TimeoutExpired:
        os.kill(SRV_PID, 9)
    srv_log.close()
    print(f"[e2e] 已停止静态服务 PID {SRV_PID}")

ok = bool(result["checks"]) and all(result["checks"].values()) and "exception" not in result
L = [f"# 端到端浏览器测试", "", f"时间：{result['time']} · 数据：{result['files']} 个文件 / {result['MB']} MB{'（全量）' if args.full else '（子集）'} · 浏览器：本地 Chrome（CDP，新标签页）", ""]
L += [f"结论：{'✅ 全部通过' if ok else '❌ 有失败'}", "", "| 检查 | 结果 |", "|---|---|"]
for k, v in result["checks"].items():
    L.append(f"| {k} | {'✅' if v else '❌'} |")
if "exception" in result:
    L.append(f"| 运行异常 | ❌ {result['exception'][:300]} |")
L += ["", f"- 页面内拉取文件：{result.get('fetchSeconds')} s；识别：{result.get('scanSeconds')} s；处理（点开始→完成）：{result.get('processSeconds')} s；页面 JS 堆：{result.get('pageHeapMB')} MB（不含 Worker）",
      f"- 截图：`{result.get('screenshot')}`"]
if result.get("errorText"):
    L.append(f"- 页面错误：{result['errorText']}")
if result.get("console"):
    L += ["", "## 控制台错误/警告", ""] + [f"- [{c['type']}] {c['text']}" for c in result["console"][:30]]
if result.get("pageerrors"):
    L += ["", "## 未捕获异常", ""] + [f"- {e}" for e in result["pageerrors"][:20]]
if result.get("trace"):
    L += ["", "## 进度轨迹", "", "| 秒 | 状态 | 文案 |", "|---|---|---|"] + [f"| {t} | {s} | {m} |" for t, s, m in result["trace"]]
(OUT / "e2e.md").write_text("\n".join(L) + "\n")
(OUT / "e2e.json").write_text(json.dumps(result, ensure_ascii=False, indent=1))
print(f"[e2e] {'通过' if ok else '失败'}，写出 test/out/e2e.md")
sys.exit(0 if ok else 1)
