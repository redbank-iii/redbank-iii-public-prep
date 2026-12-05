// 导出逐帧校准帧（默认不做 cosmetic，COSMETIC=1 打开）：node tools/calib-validate/export-frames.mjs <数据目录> <输出目录> [calibrated|registered]
import fs from "node:fs";
import path from "node:path";
import * as core from "../../public/core.js";
import { listFits, makeLoad, groupFiles } from "../../test/lib/load.mjs";
const [root, outDir, kind = "calibrated"] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const groups = groupFiles(listFits(root), core, root);
const r = await core.runPipeline(groups, makeLoad(), {
  previewRaw: false, denoise: 0, exportFrames: kind, exportCosmetic: process.env.COSMETIC === "1",
  segments: process.env.SEG ? JSON.parse(process.env.SEG) : null,
  onFrame: (f) => { fs.writeFileSync(path.join(outDir, f.kind + "_" + f.name), core.writeFITS(f.planes, f.w, f.h)); },
  onSegment: (s) => { fs.writeFileSync(path.join(outDir, `segment_${s.index}.fits`), core.writeFITS(s.linear, s.w, s.h)); },
}, (m) => console.log("·", m), () => {});
fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(r.report, null, 1));
fs.writeFileSync(path.join(outDir, "stack.fits"), core.writeFITS(r.linear, r.w, r.h));
console.log("done", r.report.used, r.report.segments?.length);
