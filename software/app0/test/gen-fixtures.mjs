// 生成兼容性矩阵用的数据集（符号链接真实数据 + 从真实帧裁剪/转换的合成数据）
// 输出到 test/out/matrix-data/<用例>/，不进 git。原始数据只读。
// 用法：node test/gen-fixtures.mjs [--force]
import fs from "node:fs";
import path from "node:path";
import { readFITSFile, writeFITS, card } from "./lib/fits.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const AT = path.resolve(HERE, "../../astro-trial/data");
const EO = `${AT}/Everything_Open_2026_Siril_Tutorial`;
const OUT = path.join(HERE, "out", "matrix-data");
const force = process.argv.includes("--force");

const ls = (d, re = /\.(fits?|fts)$/i) => fs.readdirSync(d).filter((f) => re.test(f)).sort().map((f) => path.join(d, f));
const SRC = {
  lights2264: ls(`${EO}/Narrowband/NGC 2264`), lights292: ls(`${EO}/Narrowband/NGC 292`),
  darks: ls(`${EO}/Narrowband/darks`), flats: ls(`${EO}/Narrowband/flats`), biases: ls(`${EO}/Narrowband/biases`),
  seestar2244: ls(`${EO}/Seestar - Mosaic/NGC 2244`), alnilam: ls(`${EO}/Seestar - Mosaic/Anilam`),
  wasp: ls(`${AT}/aij/WASP-12b`), phd2: [path.resolve(AT, "../out/phd2_sim_frame.fits")],
};

function mk(name) {
  const d = path.join(OUT, name);
  if (fs.existsSync(d) && !force) return null;
  fs.rmSync(d, { recursive: true, force: true }); // 只删自己生成的目录
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function link(d, files, sub = "") {
  const t = sub ? path.join(d, sub) : d; fs.mkdirSync(t, { recursive: true });
  for (const f of files) fs.symlinkSync(f, path.join(t, path.basename(f).replace(/ /g, "_")));
}
const done = [];

// ---------- 真实数据（符号链接） ----------
let d;
if ((d = mk("color_cmos_calibrated"))) { link(d, SRC.lights2264.slice(0, 8), "lights"); link(d, SRC.darks.slice(0, 6), "darks"); link(d, SRC.flats.slice(0, 6), "flats"); link(d, SRC.biases.slice(0, 6), "biases"); done.push(d); }
if ((d = mk("color_cmos_ngc292"))) { link(d, SRC.lights292.slice(0, 8), "lights"); link(d, SRC.darks.slice(0, 6), "darks"); link(d, SRC.biases.slice(0, 6), "biases"); done.push(d); }
if ((d = mk("lights_only"))) { link(d, SRC.lights2264.slice(0, 8)); done.push(d); }
if ((d = mk("mono_cmos_wasp12"))) { link(d, SRC.wasp.slice(0, 8)); done.push(d); }
if ((d = mk("seestar_ngc2244"))) { link(d, SRC.seestar2244.slice(0, 10)); done.push(d); }
if ((d = mk("seestar_alnilam"))) { link(d, SRC.alnilam.slice(0, 10)); done.push(d); }
if ((d = mk("mixed_targets"))) { link(d, [...SRC.lights2264.slice(0, 6), ...SRC.lights292.slice(0, 6)]); done.push(d); }
if ((d = mk("single_light"))) { link(d, SRC.lights2264.slice(0, 1)); done.push(d); }
if ((d = mk("single_mono_phd2"))) { link(d, SRC.phd2); done.push(d); }

// ---------- 合成：从真实帧裁剪 800×600（偶数偏移保持 RGGB），再转换 ----------
const CX = 1600, CY = 1000, CW = 800, CH = 600;
const cache = new Map();
function crop(file, ox = 0, oy = 0, w = CW, h = CH) {
  const key = `${file}|${ox}|${oy}|${w}|${h}`;
  if (cache.has(key)) return cache.get(key);
  const f = readFITSFile(file), src = f.planes[0], out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = src[(CY + oy + y) * f.w + CX + ox + x];
  const r = { hdr: f.hdr, data: out, w, h };
  cache.set(key, r);
  return r;
}
const keep = ["IMAGETYP", "EXPTIME", "OBJECT", "INSTRUME", "FILTER", "BAYERPAT", "XBAYROFF", "YBAYROFF", "DATE-OBS", "GAIN", "CCD-TEMP"];
function hdrOf(src, over = {}) {
  const e = {}; for (const k of keep) if (src.hdr[k] != null) e[k] = src.hdr[k];
  return Object.assign(e, over);
}
function put(dir, name, planes, w, h, opts) { fs.writeFileSync(path.join(dir, name), writeFITS(planes, w, h, opts)); }

const L5 = SRC.lights2264.slice(0, 5), D5 = SRC.darks.slice(0, 5), F5 = SRC.flats.slice(0, 5), B5 = SRC.biases.slice(0, 5);
function cropSet(dir, conv = (x) => x, opts = {}, hdrOver = {}, ox = 0, oy = 0) {
  const groups = [["light", L5], ["dark", D5], ["flat", F5], ["bias", B5]];
  for (const [t, files] of groups) files.forEach((f, i) => {
    const c = crop(f, ox, oy);
    put(dir, `${t}_${String(i + 1).padStart(3, "0")}.fits`, [conv(c.data)], CW, CH, { ...opts, extra: hdrOf(c, hdrOver) });
  });
}

// BITPIX 变体（物理值相同或等比缩放）
const BP = [
  ["bitpix_16_bzero", { bitpix: 16, bzero: 32768 }, (x) => x],
  ["bitpix_32", { bitpix: 32 }, (x) => x],
  ["bitpix_32_bscale", { bitpix: 32, bzero: 0, bscale: 0.5 }, (x) => x],
  ["bitpix_-32", { bitpix: -32 }, (x) => x],
  ["bitpix_-32_normalized", { bitpix: -32 }, (x) => x.map((v) => v / 65535)],
  ["bitpix_-64", { bitpix: -64 }, (x) => x],
];
for (const [name, opts, conv] of BP) if ((d = mk(name))) { cropSet(d, conv, opts); done.push(d); }
// 8 位：真实 8 位相机每类帧各自调曝光，跨类型无法共用一条映射，所以只做亮场：
// 所有亮场共用一条仿射映射（第 1 张的最小值–99.9% 映射到 0–250），对照组是同样的 16 位亮场
{
  const ref = crop(L5[0]).data, s2 = Float64Array.from(ref).sort();
  const lo = s2[0] - 1, hi = s2[Math.floor(s2.length * 0.999)], k = (hi - lo) / 250; // 下限取最小值，避免把暗像素截到 0
  if ((d = mk("bitpix_8"))) { L5.forEach((f, i) => { const c = crop(f); put(d, `light_${i + 1}.fits`, [c.data.map((v) => (v - lo) / k)], CW, CH, { bitpix: 8, extra: hdrOf(c) }); }); done.push(d); }
  if ((d = mk("bitpix_16_lights"))) { L5.forEach((f, i) => { const c = crop(f); put(d, `light_${i + 1}.fits`, [c.data], CW, CH, { bitpix: 16, bzero: 32768, extra: hdrOf(c) }); }); done.push(d); }
}

// 拜耳排列：裁剪起点偏 1 像素即得到另外三种排列
for (const [name, ox, oy, pat] of [["bayer_RGGB", 0, 0, "RGGB"], ["bayer_GRBG", 1, 0, "GRBG"], ["bayer_GBRG", 0, 1, "GBRG"], ["bayer_BGGR", 1, 1, "BGGR"]])
  if ((d = mk(name))) { cropSet(d, (x) => x, { bitpix: 16, bzero: 32768 }, { BAYERPAT: pat }, ox, oy); done.push(d); }
// 拜耳偏移关键字：数据偏 1 列，但 BAYERPAT 仍写 RGGB，用 XBAYROFF=1 声明
if ((d = mk("bayer_xbayroff"))) { cropSet(d, (x) => x, { bitpix: 16, bzero: 32768 }, { BAYERPAT: "RGGB", XBAYROFF: 1 }, 1, 0); done.push(d); }

// 已去拜耳的 RGB 三平面 FITS（超像素 2×2 → 400×300×3，float）
if ((d = mk("rgb_3plane"))) {
  L5.forEach((f, i) => {
    const c = crop(f), w2 = CW / 2, h2 = CH / 2, P = [0, 1, 2].map(() => new Float32Array(w2 * h2));
    for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) {
      const i0 = 2 * y * CW + 2 * x, o = y * w2 + x;
      P[0][o] = c.data[i0]; P[1][o] = (c.data[i0 + 1] + c.data[i0 + CW]) / 2; P[2][o] = c.data[i0 + CW + 1];
    }
    const e = hdrOf(c); delete e.BAYERPAT;
    put(d, `rgb_${i + 1}.fits`, P, w2, h2, { bitpix: -32, extra: e });
  });
  done.push(d);
}

// 只有亮场的小裁剪（以下损坏类用例的"好帧"）
function goodLights(dir, n = 6) {
  SRC.lights2264.slice(0, n).forEach((f, i) => { const c = crop(f); put(dir, `light_${i + 1}.fits`, [c.data], CW, CH, { bitpix: 16, bzero: 32768, extra: hdrOf(c) }); });
}
const goodBytes = () => { const c = crop(SRC.lights2264[7]); return writeFITS([c.data], CW, CH, { bitpix: 16, bzero: 32768, extra: hdrOf(c) }); };
if ((d = mk("corrupt_truncated_one"))) { goodLights(d); const b = goodBytes(); fs.writeFileSync(path.join(d, "light_truncated.fits"), b.subarray(0, Math.floor(b.length / 2))); done.push(d); }
if ((d = mk("corrupt_header_only"))) { goodLights(d); fs.writeFileSync(path.join(d, "light_headeronly.fits"), goodBytes().subarray(0, 2880)); done.push(d); }
if ((d = mk("corrupt_garbage"))) {
  goodLights(d);
  let s = 12345; const g = Buffer.alloc(100000); for (let i = 0; i < g.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; g[i] = s & 255; }
  fs.writeFileSync(path.join(d, "light_garbage.fits"), g);
  fs.writeFileSync(path.join(d, "empty.fits"), Buffer.alloc(0));
  done.push(d);
}
if ((d = mk("corrupt_no_end"))) {
  goodLights(d);
  const c = crop(SRC.lights2264[7]);
  fs.writeFileSync(path.join(d, "light_noend.fits"), writeFITS([c.data], CW, CH, { bitpix: 16, bzero: 32768, extra: hdrOf(c), noEnd: true }));
  done.push(d);
}
if ((d = mk("corrupt_all_truncated"))) { for (let i = 0; i < 3; i++) { const b = goodBytes(); fs.writeFileSync(path.join(d, `light_${i}.fits`), b.subarray(0, 5000 + i * 1000)); } done.push(d); }
if ((d = mk("mixed_sizes"))) {
  goodLights(d, 5);
  SRC.lights2264.slice(5, 7).forEach((f, i) => { const c = crop(f, 0, 0, 640, 480); put(d, `light_small_${i}.fits`, [c.data], 640, 480, { bitpix: 16, bzero: 32768, extra: hdrOf(c) }); });
  done.push(d);
}
// 含 NaN 的浮点帧（部分一体机/软件导出的图在边缘写 NaN）
if ((d = mk("float_with_nan"))) {
  SRC.lights2264.slice(0, 5).forEach((f, i) => {
    const c = crop(f), a = c.data.slice();
    for (let y = 0; y < CH; y++) for (let x = 0; x < 24 + 4 * i; x++) a[y * CW + x] = NaN;
    put(d, `light_${i + 1}.fits`, [a], CW, CH, { bitpix: -32, extra: hdrOf(c) });
  });
  done.push(d);
}
// 混合曝光暗场：正确的 300s 暗场 + 伪造的 30s 暗场（偏置 + 0.1×暗电流），参考用例为只有 300s
if ((d = mk("darks_300_only"))) { cropSet(d, (x) => x, { bitpix: 16, bzero: 32768 }); for (const f of fs.readdirSync(d)) if (/^(flat|bias)/.test(f)) fs.rmSync(path.join(d, f)); done.push(d); }
if ((d = mk("darks_mixed_exposure"))) {
  cropSet(d, (x) => x, { bitpix: 16, bzero: 32768 });
  for (const f of fs.readdirSync(d)) if (/^(flat|bias)/.test(f)) fs.rmSync(path.join(d, f));
  const bias = crop(B5[0]).data;
  D5.forEach((f, i) => {
    const c = crop(f), a = c.data.map((v, k) => bias[k] + 0.1 * (v - bias[k]));
    put(d, `dark30_${i + 1}.fits`, [a], CW, CH, { bitpix: 16, bzero: 32768, extra: hdrOf(c, { EXPTIME: 30 }) });
  });
  done.push(d);
}
// 头里有 CONTINUE 长字符串、带引号的 OBJECT、HIERARCH 关键字
if ((d = mk("header_quirks"))) {
  SRC.lights2264.slice(0, 5).forEach((f, i) => {
    const c = crop(f), e = hdrOf(c); delete e.OBJECT;
    const raw = [card("OBJECT", "NGC 2264 'Cone' / Christmas Tree"), "LONGSTR = 'A long string value that continues via the &'",
      "CONTINUE  'CONTINUE convention.'", "HIERARCH ESO DET CHIP NAME = 'test'", "COMMENT   ' a quote in a comment", "HISTORY   = not a value"];
    put(d, `light_${i + 1}.fits`, [c.data], CW, CH, { bitpix: 16, bzero: 32768, extra: e, rawCards: raw });
  });
  done.push(d);
}

console.log(`生成 ${done.length} 个数据集到 ${OUT}${done.length ? "" : "（已存在，--force 重建）"}`);
