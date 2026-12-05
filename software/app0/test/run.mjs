// 用本地真实数据跑一遍内核：node test/run.mjs <数据目录> [亮场上限]
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { parseHeader, classify, runPipeline, writeFITS } from "../public/core.js";

const root = process.argv[2];
const limit = +process.argv[3] || Infinity;
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(fits?|fts)$/i.test(e.name)) files.push(p);
  }
})(root);

// load(item, start?, end?)：返回文件 [start, end) 字节区间的 ArrayBuffer（省略则整个文件）
const load = async (it, start, end) => {
  const fd = fs.openSync(it.path, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const a = start ?? 0, b = Math.min(end ?? size, size);
    const buf = Buffer.alloc(Math.max(0, b - a));
    let off = 0;
    while (off < buf.length) { const n = fs.readSync(fd, buf, off, buf.length - off, a + off); if (!n) break; off += n; }
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + off);
  } finally { fs.closeSync(fd); }
};
const groups = { lights: [], darks: [], flats: [], biases: [] };
for (const p of files.sort()) {
  const fd = fs.openSync(p, "r"), buf = Buffer.alloc(2880 * 4);
  fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
  let hdr = {};
  try { hdr = parseHeader(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length)).hdr; } catch {}
  const t = classify(path.relative(root, p), hdr);
  const key = { light: "lights", dark: "darks", flat: "flats", bias: "biases" }[t];
  groups[key].push({ name: path.basename(p), path: p });
}
groups.lights = groups.lights.slice(0, limit);
console.log(Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.length])));

const t0 = Date.now();
const r = await runPipeline(groups, load, {}, (m) => console.log("·", m), (f, m) => process.stdout.write(`\r${(f * 100).toFixed(0)}% ${m}        `));
console.log(`\n用时 ${((Date.now() - t0) / 1000).toFixed(1)}s，${r.w}x${r.h}`);
for (const f of r.report.frames) if (!f.ok) console.log("剔除", f.name, f.why);

function png(w, h, rgba) {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; Buffer.from(rgba.buffer, y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const outDir = path.join(path.dirname(new URL(import.meta.url).pathname), "out");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "result.png"), png(r.w, r.h, r.rgba));
fs.writeFileSync(path.join(outDir, "stack.fits"), writeFITS(r.linear, r.w, r.h));
fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(r.report, null, 1));
console.log("写出", outDir);
