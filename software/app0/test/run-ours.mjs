// 子进程：跑一遍内核，写出线性 FITS、成片 PNG、报告和耗时/峰值内存。
// node test/run-ours.mjs <数据目录> <输出目录> [亮场上限]
// 单独进程运行，峰值内存（maxRSS）只算内核本身。
import fs from "node:fs";
import path from "node:path";
import * as core from "../public/core.js";
import { listFits, makeLoad, groupFiles } from "./lib/load.mjs";
import { encodePNG } from "./lib/png.mjs";

const [root, outDir, lim] = process.argv.slice(2);
const limit = +lim || Infinity;
fs.mkdirSync(outDir, { recursive: true });
const groups = groupFiles(listFits(root), core, root);
groups.lights = groups.lights.slice(0, limit);
const load = makeLoad();
const logs = [];
const t0 = performance.now();
let r, err = null;
try {
  r = await core.runPipeline(groups, load, {}, (m) => logs.push(String(m)), () => {});
} catch (e) { err = e.message || String(e); }
const secs = (performance.now() - t0) / 1000;
const meta = {
  ok: !err, error: err, seconds: +secs.toFixed(2), maxRSS_MB: Math.round(process.resourceUsage().maxRSS / 1024),
  counts: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.length])),
  loadStats: load.stats, logs, node: process.version,
};
if (r) {
  const planes = r.linear || [];
  Object.assign(meta, { w: r.w, h: r.h, channels: planes.length, refName: r.refName, object: r.object, used: r.report?.used, rejected: r.report?.rejected });
  fs.writeFileSync(path.join(outDir, "ours_linear.fits"), core.writeFITS(planes, r.w, r.h, { OBJECT: r.object || "" }));
  fs.writeFileSync(path.join(outDir, "ours_final.png"), encodePNG(r.w, r.h, r.rgba));
  fs.writeFileSync(path.join(outDir, "ours_report.json"), JSON.stringify(r.report, null, 1));
}
// 记录产物指纹：bench --reuse 时核对，防止被别的进程改写后误用
meta.files = Object.fromEntries(["ours_linear.fits", "ours_final.png"].filter((f) => fs.existsSync(path.join(outDir, f)))
  .map((f) => { const st = fs.statSync(path.join(outDir, f)); return [f, { size: st.size, mtimeMs: st.mtimeMs }]; }));
fs.writeFileSync(path.join(outDir, "ours_meta.json"), JSON.stringify(meta, null, 1));
console.log(JSON.stringify({ ok: meta.ok, error: err, seconds: meta.seconds, maxRSS_MB: meta.maxRSS_MB, w: meta.w, h: meta.h, used: meta.used }));
