// 单元测试（node:test）：node --test test/unit.mjs  或  npm test
// 覆盖：FITS 读写往返、头解析边界、帧分类、找星与匹配（合成星场，已知平移旋转，误差 < 0.1px）、确定性（两次逐位一致）
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as core from "../public/core.js";
import * as tf from "./lib/fits.mjs";
import * as S from "./lib/stars.mjs";
import * as M from "./lib/metrics.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const TMP = path.join(HERE, "out", "unit-tmp");
const ab = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);

// ---------- 合成数据工具 ----------
function rng(seed) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }
function gauss(r) { return () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r()); }
function erf(x) { const t = 1 / (1 + 0.3275911 * Math.abs(x)); const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x); return x >= 0 ? y : -y; }
const Phi = (x, s) => 0.5 * (1 + erf(x / (s * Math.SQRT2)));
// 像素积分的高斯星（避免点采样带来的质心偏差）
function renderStars(w, h, stars, { bg = 1000, noise = 10, fwhm = 3, seed = 1 } = {}) {
  const s = fwhm / 2.3548, img = new Float32Array(w * h), g = gauss(rng(seed));
  for (let i = 0; i < img.length; i++) img[i] = bg + noise * g();
  for (const st of stars) {
    const R = Math.ceil(5 * s), x0 = Math.floor(st.x), y0 = Math.floor(st.y);
    for (let y = y0 - R; y <= y0 + R; y++) {
      if (y < 0 || y >= h) continue;
      const fy = Phi(y + 0.5 - st.y, s) - Phi(y - 0.5 - st.y, s);
      for (let x = x0 - R; x <= x0 + R; x++) {
        if (x < 0 || x >= w) continue;
        img[y * w + x] += st.flux * fy * (Phi(x + 0.5 - st.x, s) - Phi(x - 0.5 - st.x, s));
      }
    }
  }
  return img;
}
function starField(n, w, h, seed) {
  const r = rng(seed), out = [];
  while (out.length < n) {
    const s = { x: 20 + r() * (w - 40), y: 20 + r() * (h - 40), flux: 3000 * Math.pow(30, r()) };
    if (out.every((o) => Math.hypot(o.x - s.x, o.y - s.y) > 12)) out.push(s);
  }
  return out;
}
// 真值变换：cur = Rot(θ)·(ref − c) + c + t
function truthT(theta, tx, ty, cx, cy) {
  const c = Math.cos(theta), s = Math.sin(theta);
  return (x, y) => [c * (x - cx) - s * (y - cy) + cx + tx, s * (x - cx) + c * (y - cy) + cy + ty];
}
const kApply = (T, x, y) => (Array.isArray(T) ? S.applyA(T, x, y) : [T.a * x + T.b * y + T.c, T.d * x + T.e * y + T.f]);

// ---------- 1. FITS 读写往返 ----------
test("FITS：内核 writeFITS → parseFITS 往返逐值一致（单平面/三平面）", () => {
  const w = 37, h = 23; // 非 2880 对齐尺寸
  for (const np of [1, 3]) {
    const planes = Array.from({ length: np }, (_, p) => Float32Array.from({ length: w * h }, (_, i) => Math.fround(Math.sin(i * 0.37 + p) * 1e4 + i / 7)));
    const buf = core.writeFITS(planes, w, h, { OBJECT: "M 42 'Orion'", EXPTIME: 300 });
    assert.equal(buf.byteLength % 2880, 0, "文件长度应为 2880 的整数倍");
    const f = core.parseFITS(ab(buf));
    assert.equal(f.w, w); assert.equal(f.h, h); assert.equal(f.planes.length, np);
    assert.equal(f.hdr.OBJECT, "M 42 'Orion'");
    assert.equal(f.hdr.EXPTIME, 300);
    // 内核可能按 ROWORDER 翻转存储，这里不带 meta，应原样
    for (let p = 0; p < np; p++) assert.deepEqual(f.planes[p], planes[p], `平面 ${p} 不一致`);
    // 测试侧独立读取器也能读内核写的文件
    const g = tf.readFITS(Buffer.from(buf));
    for (let p = 0; p < np; p++) assert.deepEqual(g.planes[p], planes[p]);
  }
});

test("FITS：内核能读各种 BITPIX / BZERO / BSCALE，物理值正确", () => {
  const w = 16, h = 9;
  const vals = Float32Array.from({ length: w * h }, (_, i) => (i * 97) % 250);
  for (const opts of [{ bitpix: 8 }, { bitpix: 16 }, { bitpix: 16, bzero: 32768 }, { bitpix: 32 }, { bitpix: 32, bscale: 0.5 }, { bitpix: -32 }, { bitpix: -64 }]) {
    const buf = tf.writeFITS([vals], w, h, opts);
    const f = core.parseFITS(ab(buf));
    for (let i = 0; i < vals.length; i++) assert.ok(Math.abs(f.planes[0][i] - vals[i]) < 1e-6, `BITPIX ${JSON.stringify(opts)} 第 ${i} 个像素 ${f.planes[0][i]} ≠ ${vals[i]}`);
  }
});

test("FITS：截断的数据给出人话错误，不是 JS 内部错误", () => {
  const buf = tf.writeFITS([new Float32Array(100 * 100)], 100, 100, { bitpix: 16 });
  assert.throws(() => core.parseFITS(ab(buf.subarray(0, 2880 + 1000))), (e) => /[一-龥]/.test(e.message) && !/undefined|TypeError/.test(e.message));
});

// ---------- 2. 头解析边界 ----------
function headerBuf(cards, { end = true } = {}) {
  const all = [tf.card("SIMPLE", true), tf.card("BITPIX", 16), tf.card("NAXIS", 2), tf.card("NAXIS1", 4), tf.card("NAXIS2", 4), ...cards.map((c) => c.padEnd(80).slice(0, 80))];
  if (end) all.push("END".padEnd(80));
  const n = Math.ceil(all.length / 36) * 2880, s = all.join("").padEnd(n);
  const u = new Uint8Array(n + 2880); for (let i = 0; i < n; i++) u[i] = s.charCodeAt(i);
  return u.buffer;
}
test("头解析：字符串里的转义引号和斜杠", () => {
  const { hdr } = core.parseHeader(headerBuf(["OBJECT  = 'NGC 2264 ''Cone'' / Xmas' / comment", "OBSERVER= 'O''Brien'"]));
  assert.equal(hdr.OBJECT, "NGC 2264 'Cone' / Xmas");
  assert.equal(hdr.OBSERVER, "O'Brien");
});
test("头解析：数值后带注释、布尔、科学计数、负数", () => {
  const { hdr } = core.parseHeader(headerBuf(["EXPTIME =                300.5 / [s] exposure", "FLAG    =                    T", "SCALE   =            1.5E-03", "TEMP    =                 -9.8 / C"]));
  assert.equal(hdr.EXPTIME, 300.5); assert.equal(hdr.FLAG, true); assert.equal(hdr.SCALE, 0.0015); assert.equal(hdr.TEMP, -9.8);
});
test("头解析：CONTINUE 长字符串拼接", () => {
  const { hdr } = core.parseHeader(headerBuf(["LONGSTR = 'first part &'", "CONTINUE  'second part'"]));
  assert.equal(hdr.LONGSTR, "first part second part", `得到 ${JSON.stringify(hdr.LONGSTR)}`);
});
test("头解析：COMMENT/HISTORY 里的引号和等号不影响后续关键字", () => {
  const { hdr } = core.parseHeader(headerBuf(["COMMENT   it's = weird '", "HISTORY   = not a value", "IMAGETYP= 'Light Frame'"]));
  assert.equal(hdr.IMAGETYP, "Light Frame");
});
test("头解析：跨多个 2880 块的长头", () => {
  const cards = Array.from({ length: 80 }, (_, i) => tf.card(`KEY${i}`, i));
  cards.push(tf.card("OBJECT", "deep"));
  const { hdr, dataOffset } = core.parseHeader(headerBuf(cards));
  assert.equal(hdr.KEY79, 79); assert.equal(hdr.OBJECT, "deep"); assert.equal(dataOffset % 2880, 0); assert.ok(dataOffset >= 2880 * 3);
});
test("头解析：缺 END 时抛人话错误", () => {
  const buf = headerBuf(["OBJECT  = 'x'"], { end: false });
  assert.throws(() => core.parseHeader(buf.slice(0, 2880)), (e) => /[一-龥]/.test(e.message));
});
test("头解析：重复关键字取第一个（FITS 惯例）", () => {
  const { hdr } = core.parseHeader(headerBuf(["OBJECT  = 'first'", "OBJECT  = 'second'"]));
  assert.equal(hdr.OBJECT, "first");
});

// ---------- 3. 帧分类 ----------
test("分类：IMAGETYP 各种写法", () => {
  const C = (t, name = "x.fits") => core.classify(name, { IMAGETYP: t });
  assert.equal(C("Light Frame"), "light"); assert.equal(C("LIGHT"), "light"); assert.equal(C("Light"), "light");
  assert.equal(C("Dark Frame"), "dark"); assert.equal(C("DARK"), "dark"); assert.equal(C("Master Dark"), "dark");
  assert.equal(C("Flat Field"), "flat"); assert.equal(C("FLAT"), "flat");
  assert.equal(C("Bias Frame"), "bias"); assert.equal(C("BIAS"), "bias"); assert.equal(C("Offset"), "bias"); assert.equal(C("zero"), "bias");
});
test("分类：FRAME 关键字", () => { assert.equal(core.classify("a.fit", { FRAME: "Dark" }), "dark"); });
test("分类：无头信息时看路径/文件名", () => {
  assert.equal(core.classify("night1/darks/0001.fit", {}), "dark");
  assert.equal(core.classify("Flat_001.fits", {}), "flat");
  assert.equal(core.classify("calib/bias/b1.fit", {}), "bias");
  assert.equal(core.classify("M31_0001.fit", {}), "light");
});
test("分类：IMAGETYP 优先于文件名（目标名里带 Dark 的亮场）", () => {
  assert.equal(core.classify("Dark_Nebula_LDN1622_001.fits", { IMAGETYP: "Light Frame" }), "light");
  assert.equal(core.classify("lights/flatfield_test.fits", { IMAGETYP: "Flat Field" }), "flat");
});

// ---------- 4. 找星与匹配 ----------
const W = 1024, H = 768;
const REF = starField(160, W, H, 7);
const TH = (0.7 * Math.PI) / 180, TX = 12.3, TY = -7.8;
const truth = truthT(TH, TX, TY, W / 2, H / 2);
const CUR = REF.map((s) => { const [x, y] = truth(s.x, s.y); return { ...s, x, y }; }).filter((s) => s.x > 15 && s.y > 15 && s.x < W - 15 && s.y < H - 15);
const imgRef = renderStars(W, H, REF, { seed: 11 }), imgCur = renderStars(W, H, CUR, { seed: 12 });
function maxErr(T) {
  let m = 0;
  for (let y = 50; y < H; y += 100) for (let x = 50; x < W; x += 100) {
    const [u, v] = kApply(T, x, y), [tu, tv] = truth(x, y);
    m = Math.max(m, Math.hypot(u - tu, v - tv));
  }
  return m;
}
test("找星：内核 detectStars 在合成星场上的质心精度 < 0.1px", () => {
  const d = core.detectStars(imgRef, W, H, { maxStars: 400 });
  const stars = d.stars ?? d;
  assert.ok(stars.length >= 100, `只找到 ${stars.length} 颗`);
  const errs = [];
  for (const s of stars.slice(0, 100)) {
    const t = REF.reduce((b, r) => (Math.hypot(r.x - s.x, r.y - s.y) < Math.hypot(b.x - s.x, b.y - s.y) ? r : b));
    errs.push(Math.hypot(t.x - s.x, t.y - s.y));
  }
  const med = S.medianOf(errs);
  assert.ok(med < 0.1, `质心误差中位数 ${med.toFixed(3)}px`);
});
test("匹配：内核 matchStars 恢复平移+旋转，全图最大误差 < 0.1px", () => {
  const a = core.detectStars(imgRef, W, H, { maxStars: 400 }), b = core.detectStars(imgCur, W, H, { maxStars: 400 });
  const m = core.matchStars(a.stars ?? a, b.stars ?? b);
  assert.ok(m, "匹配失败");
  const e = maxErr(m.T);
  assert.ok(e < 0.1, `最大误差 ${e.toFixed(3)}px（matched ${m.matched}，rms ${m.rms?.toFixed(3)}）`);
});
test("匹配：测试侧匹配器（bench 用）同样 < 0.1px，且能识别镜像", () => {
  const a = S.detect(imgRef, W, H), b = S.detect(imgCur, W, H);
  const m = S.matchStars(a.stars, b.stars);
  assert.ok(m, "匹配失败");
  assert.ok(maxErr(m.T) < 0.1, `最大误差 ${maxErr(m.T).toFixed(3)}px`);
  // 上下镜像 + 0.5 倍缩放
  const mir = (x, y) => [x * 0.5 + 3, (H - 1 - y) * 0.5 + 2];
  const R2 = REF.map((s) => { const [x, y] = mir(s.x, s.y); return { ...s, x, y, flux: s.flux / 4 }; });
  const img2 = renderStars(W / 2, H / 2, R2, { seed: 13, fwhm: 2, noise: 5 });
  const c = S.detect(img2, W / 2, H / 2);
  const m2 = S.matchStars(a.stars, c.stars);
  assert.ok(m2, "镜像匹配失败");
  const d = S.decompose(m2.T);
  assert.ok(d.mirror, "没识别出镜像"); assert.ok(Math.abs(d.scale - 0.5) < 0.002, `缩放 ${d.scale}`);
  let e = 0; for (const [x, y] of [[100, 100], [900, 700], [500, 400]]) { const [u, v] = S.applyA(m2.T, x, y), [tu, tv] = mir(x, y); e = Math.max(e, Math.hypot(u - tu, v - tv)); }
  assert.ok(e < 0.1, `镜像缩放最大误差 ${e.toFixed(3)}px`);
});
test("指标：卫星轨迹检测器能找到 2.4σ 的直线、无轨迹时不误报", () => {
  const w = 1200, h = 900, img = renderStars(w, h, starField(400, w, h, 3), { noise: 5, bg: 100, seed: 5 });
  const rect = { x0: 0, y0: 0, x1: w - 1, y1: h - 1 };
  assert.equal(M.satelliteTrails(img, w, h, rect).count, 0);
  for (let t = 0; t < 1100; t++) { const x = 50 + t, y = Math.round(100 + t * 0.6); for (let d = -1; d <= 1; d++) img[(y + d) * w + x] += 12 * Math.exp(-d * d / 1.5); }
  assert.equal(M.satelliteTrails(img, w, h, rect).count, 1);
});

// ---------- 5. 确定性 ----------
// 合成一组小数据：6 张拜耳亮场（每帧抖动），3 暗 3 平 3 偏置；写到 test/out/unit-tmp 以便内核多线程按路径读取
function makeDataset() {
  const dir = path.join(TMP, "det");
  if (fs.existsSync(path.join(dir, "done"))) return dir;
  fs.mkdirSync(dir, { recursive: true });
  const w = 640, h = 480, base = starField(120, w + 60, h + 60, 21);
  const hdr = (t, e = {}) => ({ IMAGETYP: t, BAYERPAT: "RGGB", EXPTIME: t === "Light" ? 120 : t === "Dark" ? 120 : 0.001, OBJECT: "SYNTH", ...e });
  const bias = Float32Array.from({ length: w * h }, (_, i) => 500 + ((i * 7919) % 13));
  for (let k = 0; k < 6; k++) {
    const T = truthT((k - 3) * 0.002, 30 - k * 2.7, 30 + k * 1.9, w / 2, h / 2);
    const st = base.map((s) => { const [x, y] = T(s.x - 30, s.y - 30); return { ...s, x, y }; });
    const img = renderStars(w, h, st, { bg: 800, noise: 12, fwhm: 3.2, seed: 100 + k });
    for (let i = 0; i < img.length; i++) img[i] += bias[i] - 500 + ((i % 2) + ((i / w) | 0) % 2) * 40; // 拜耳通道差
    fs.writeFileSync(path.join(dir, `light_${k}.fits`), tf.writeFITS([img], w, h, { bitpix: 16, bzero: 32768, extra: hdr("Light") }));
  }
  for (let k = 0; k < 3; k++) {
    const g = gauss(rng(200 + k));
    fs.writeFileSync(path.join(dir, `dark_${k}.fits`), tf.writeFITS([bias.map((v) => v + 20 + 3 * g())], w, h, { bitpix: 16, bzero: 32768, extra: hdr("Dark") }));
    fs.writeFileSync(path.join(dir, `bias_${k}.fits`), tf.writeFITS([bias.map((v) => v + 3 * g())], w, h, { bitpix: 16, bzero: 32768, extra: hdr("Bias") }));
    fs.writeFileSync(path.join(dir, `flat_${k}.fits`), tf.writeFITS([Float32Array.from({ length: w * h }, (_, i) => 20000 * (1 - 0.2 * (((i % w) - w / 2) ** 2 + (((i / w) | 0) - h / 2) ** 2) / (w * w / 4)) + bias[i] + 30 * g())], w, h, { bitpix: 16, bzero: 32768, extra: hdr("Flat") }));
  }
  fs.writeFileSync(path.join(dir, "done"), "");
  return dir;
}
async function runOnce(dir, opts = {}) {
  const { listFits, makeLoad, groupFiles } = await import("./lib/load.mjs");
  const groups = groupFiles(listFits(dir), core, dir);
  return core.runPipeline(groups, makeLoad(), opts, () => {}, () => {});
}
const sameBits = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.byteLength), Buffer.from(b.buffer, b.byteOffset, b.byteLength)) === 0;

test("确定性：同输入同参数跑两次，线性结果和成片逐位一致", { timeout: 300000 }, async () => {
  const dir = makeDataset();
  const a = await runOnce(dir), b = await runOnce(dir);
  assert.equal(a.w, b.w); assert.equal(a.h, b.h);
  assert.equal(a.linear.length, b.linear.length);
  for (let c = 0; c < a.linear.length; c++) assert.ok(sameBits(a.linear[c], b.linear[c]), `线性通道 ${c} 不一致`);
  assert.ok(sameBits(a.rgba, b.rgba), "成片 RGBA 不一致");
});
test("确定性：单线程与多线程结果逐位一致", { timeout: 300000 }, async () => {
  const dir = makeDataset();
  const a = await runOnce(dir, { threads: 1 }), b = await runOnce(dir, { threads: 4 });
  for (let c = 0; c < a.linear.length; c++) assert.ok(sameBits(a.linear[c], b.linear[c]), `线性通道 ${c} 不一致`);
  assert.ok(sameBits(a.rgba, b.rgba), "成片 RGBA 不一致");
});
test("流水线：合成数据能出彩色图，6 张全用上", { timeout: 300000 }, async () => {
  const r = await runOnce(makeDataset());
  assert.equal(r.linear.length, 3, "应为三通道");
  assert.equal(r.report.used, 6, `用了 ${r.report.used} 张：${JSON.stringify(r.report.frames.filter((f) => !f.ok))}`);
  for (const p of r.linear) for (let i = 0; i < p.length; i += 101) assert.ok(Number.isFinite(p[i]), "线性结果含非有限值");
});
test("流水线：没有亮场时给人话错误", async () => {
  await assert.rejects(core.runPipeline({ lights: [], darks: [], flats: [], biases: [] }, async () => new ArrayBuffer(0)), (e) => /[一-龥]/.test(e.message));
});
