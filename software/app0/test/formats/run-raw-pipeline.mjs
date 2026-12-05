// 手动检查：一组文件（RAW/DNG/TIFF/XISF/.fz，或混合 FITS）→ prepareGroups → runPipeline，输出 PNG 与报告。
// 用法：node test/formats/run-raw-pipeline.mjs <输出前缀> <文件...>
import { writeFileSync } from "node:fs";
import path from "node:path";
import { prepareGroups } from "../../public/kernel/formats/index.js";
import { runPipeline, friendlyError, classify } from "../../public/core.js";
import { encodePNG } from "../lib/png.mjs";

const [out, ...files] = process.argv.slice(2);
async function load(item, start, end) {
  if (item.file) return start === undefined ? item.file.arrayBuffer() : item.file.slice(start, end).arrayBuffer();
  const fs = await import("node:fs/promises");
  const b = await fs.readFile(item.path);
  const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  return start === undefined ? ab : ab.slice(start, end);
}
const groups = { lights: [], darks: [], flats: [], biases: [] };
const KEY = { light: "lights", dark: "darks", flat: "flats", bias: "biases" };
for (const p of files) groups[KEY[classify(p, {})]].push({ name: path.basename(p), path: p });
const t0 = Date.now();
const logs = [];
try {
  const g2 = await prepareGroups(groups, load, { log: (m) => { logs.push(m); console.log(m); } });
  const tConv = (Date.now() - t0) / 1000;
  const r = await runPipeline(g2, load, {}, (m) => { logs.push(m); console.log(m); }, () => {});
  writeFileSync(out + ".png", encodePNG(r.w, r.h, r.rgba));
  writeFileSync(out + ".json", JSON.stringify({ convertSec: tConv, totalSec: (Date.now() - t0) / 1000, w: r.w, h: r.h, report: r.report, history: r.history, logs }, null, 1));
  console.log("OK", r.w, r.h, "used", r.report.used, "rejected", r.report.rejected, "convert", tConv, "s total", (Date.now() - t0) / 1000, "s");
} catch (e) {
  const f = friendlyError(e);
  writeFileSync(out + ".json", JSON.stringify({ error: f, logs }, null, 1));
  console.log("FAIL", f.code, f.msg, e.stack);
  process.exitCode = 1;
}
