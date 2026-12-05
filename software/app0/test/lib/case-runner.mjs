// 子进程：对一个数据目录跑内核，写出 <prefix>.json（结果摘要）、<prefix>.png（缩略图）、小图时 <prefix>.fits（线性结果）
import fs from "node:fs";
import * as core from "../../public/core.js";
import { listFits, makeLoad, groupFiles } from "./load.mjs";
import { encodePNG } from "./png.mjs";
import { writeFITS } from "./fits.mjs";

const [dir, prefix] = process.argv.slice(2);
const out = { dir, ok: false };
const t0 = performance.now();
try {
  const groups = groupFiles(listFits(dir), core, dir);
  out.counts = Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.length]));
  const load = makeLoad();
  const logs = [];
  const r = await core.runPipeline(groups, load, {}, (m) => logs.push(String(m)), () => {});
  out.ok = true;
  out.logs = logs;
  out.loadStats = load.stats;
  const planes = r.linear || [];
  let fin = 0, n = 0;
  for (const p of planes) for (let i = 0; i < p.length; i += 7) { n++; if (Number.isFinite(p[i])) fin++; }
  const med = planes.map((p) => { const s = []; for (let i = 0; i < p.length; i += 13) if (Number.isFinite(p[i]) && p[i] !== 0) s.push(p[i]); s.sort((a, b) => a - b); return s[s.length >> 1] ?? NaN; });
  let sum = 0; for (let i = 0; i < r.rgba.length; i += 4) sum += r.rgba[i] + r.rgba[i + 1] + r.rgba[i + 2];
  Object.assign(out, { w: r.w, h: r.h, channels: planes.length, used: r.report?.used, rejected: r.report?.rejected, object: r.object, refName: r.refName,
    frames: r.report?.frames, finiteFrac: n ? fin / n : 0, linMedian: med, rgbaMean: sum / (r.rgba.length * 0.75) });
  // 缩略图（最长边 480）
  const s = Math.max(1, Math.ceil(Math.max(r.w, r.h) / 480)), tw = Math.floor(r.w / s), th = Math.floor(r.h / s), t = new Uint8Array(tw * th * 4);
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) { const i = ((y * s) * r.w + x * s) * 4, o = (y * tw + x) * 4; t[o] = r.rgba[i]; t[o + 1] = r.rgba[i + 1]; t[o + 2] = r.rgba[i + 2]; t[o + 3] = 255; }
  fs.writeFileSync(prefix + ".png", encodePNG(tw, th, t));
  if (r.w * r.h <= 2e6) fs.writeFileSync(prefix + ".fits", writeFITS(planes, r.w, r.h));
} catch (e) {
  out.error = e?.message || String(e);
  out.errorType = e?.constructor?.name;
  out.stack = String(e?.stack || "").split("\n").slice(0, 4).join(" | ");
}
out.seconds = +((performance.now() - t0) / 1000).toFixed(2);
out.maxRSS_MB = Math.round(process.resourceUsage().maxRSS / 1024);
fs.writeFileSync(prefix + ".json", JSON.stringify(out, null, 1));
