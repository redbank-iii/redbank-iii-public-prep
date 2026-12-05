// 校准与校准帧体检、时间解析的单元/合成用例：node --test test/calib.mjs
import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../public/core.js";
import { frameMeta, frameTime, chooseDark, healthChecks } from "../public/kernel/calplan.js";
import { buildWCS, planSegments } from "../public/kernel/meta.js";

// ---------- 时间 ----------
test("时间：DATE-OBS（ISO，曝光开始）+ EXPTIME → 曝光中点 UTC", () => {
  const t = frameTime({ "DATE-OBS": "2025-12-14T13:09:58.945525", EXPTIME: 300 });
  assert.equal(t.start, "2025-12-14T13:09:58.946Z");
  assert.equal(t.mid, "2025-12-14T13:12:28.946Z");
  assert.equal(t.end, "2025-12-14T13:14:58.946Z");
  assert.ok(Math.abs(t.jdMid - 2461024.050335) < 1e-5);
  assert.equal(t.source, "DATE-OBS");
});
test("时间：日期与 TIME-OBS 分开、MJD-OBS、JD、DATE-AVG、带时区", () => {
  assert.equal(frameTime({ "DATE-OBS": "2024-03-01", "TIME-OBS": "22:00:00", EXPOSURE: 60 }).mid, "2024-03-01T22:00:30.000Z");
  assert.equal(frameTime({ "MJD-OBS": 60000.5, EXPTIME: 120 }).mid, "2023-02-25T12:01:00.000Z");
  assert.equal(frameTime({ JD: 2460000.5, EXPTIME: 0 }).mid, "2023-02-25T00:00:00.000Z");
  const avg = frameTime({ "DATE-AVG": "2024-01-01T00:05:00", EXPTIME: 600 });
  assert.equal(avg.mid, "2024-01-01T00:05:00.000Z"); assert.equal(avg.start, "2024-01-01T00:00:00.000Z");
  assert.equal(frameTime({ "DATE-OBS": "2024-01-01T08:00:00+08:00", EXPTIME: 2 }).start, "2024-01-01T00:00:00.000Z");
  const se = frameTime({ EXPSTART: 2461024.0, EXPEND: 2461024.0 + 300 / 86400 });
  assert.ok(Math.abs(se.exp - 300) < 1e-3);
});
test("时间：缺失或只有本地时间时给出明确代码", () => {
  assert.equal(frameTime({}).warn, "MISSING");
  assert.equal(frameTime({ "DATE-LOC": "2024-01-01T20:00:00" }).warn, "LOCAL_ONLY");
  assert.equal(frameTime({ "DATE-OBS": "2024-01-01T20:00:00" }).warn, "NO_EXPTIME");
});
test("分段：每 N 帧 / 每 M 分钟（按曝光中点排序）", () => {
  const fr = Array.from({ length: 10 }, (_, k) => ({ item: { name: `f${k}` }, rec: { time: { mid: new Date(Date.UTC(2024, 0, 1, 0, k * 5)).toISOString() } } }));
  assert.deepEqual(planSegments(fr, { frames: 4 }).map((s) => s.length), [4, 4, 2]);
  assert.deepEqual(planSegments(fr, { minutes: 15 }).map((s) => s.length), [3, 3, 3, 1]);
  assert.deepEqual(planSegments(fr, { minutes: 15, minFrames: 2 }).map((s) => s.length), [3, 3, 3]);
});

// ---------- 暗场匹配 ----------
const G = (exp, temp, gain = 120, offset = 30, n = 20) => ({ idx: Array.from({ length: n }, (_, i) => i), exp, temp, gain, offset });
test("暗场匹配：同曝光直接减；曝光不同且有偏置时按曝光换算；无偏置时只能直接减最接近的", () => {
  const L = { exp: 300, temp: 0, gain: 120, offset: 30 };
  assert.equal(chooseDark(L, [G(300, 0), G(60, 0)], true).mode, "direct");
  const s = chooseDark(L, [G(600, 0), G(60, 0)], true);
  assert.equal(s.mode, "scaled"); assert.equal(s.group.exp, 600); assert.equal(s.ratio, 0.5);
  const n = chooseDark(L, [G(600, 0), G(120, 0)], false);
  assert.equal(n.mode, "nearest"); assert.equal(n.group.exp, 120);
  // 同曝光多组：选温度最近的
  assert.equal(chooseDark(L, [G(300, -10), G(300, 1)], true).group.temp, 1);
  // 增益不同：仍给出结果但标记
  assert.equal(chooseDark(L, [G(300, 0, 200)], true).gainMismatch, true);
});

// ---------- 体检（合成头信息 + 统计量） ----------
function mk({ L = {}, darks = [], flats = [], biases = [], plan = {}, stats = {}, size = [100, 80] } = {}) {
  const lm = frameMeta({ EXPTIME: 300, "CCD-TEMP": 0, GAIN: 120, OFFSET: 30, FILTER: "L", BAYERPAT: "RGGB", ...L });
  const grp = (hs) => ({ metas: hs.map((h) => frameMeta(h)), infos: hs.map((h) => ({ w: h._w ?? size[0], h: h._h ?? size[1] })), names: hs.map((_, i) => `f${i}.fit`) });
  return healthChecks({ lights: { metas: [lm], ref: lm, w: size[0], h: size[1] }, darks: grp(darks), flats: grp(flats), biases: grp(biases), plan, stats });
}
const codes = (cs) => cs.map((c) => c.code);
const D300 = { EXPTIME: 300, "CCD-TEMP": 0, GAIN: 120, OFFSET: 30, IMAGETYP: "Dark" };
const F = { EXPTIME: 0.5, GAIN: 120, OFFSET: 30, FILTER: "L", BAYERPAT: "RGGB", IMAGETYP: "Flat" };
const BI = { EXPTIME: 0.001, GAIN: 120, OFFSET: 30, IMAGETYP: "Bias" };
const many = (h, n) => Array.from({ length: n }, () => ({ ...h }));
test("体检：缺暗场/平场给提示；帧数太少", () => {
  assert.deepEqual(codes(mk()).sort(), ["NO_DARK", "NO_FLAT"]);
  const c = mk({ darks: many(D300, 3), flats: many(F, 7), biases: many(BI, 5), stats: { flat: { medianFrac: 0.4, satFrac: 0 } } });
  assert.ok(codes(c).includes("FEW_DARKS")); assert.ok(codes(c).includes("FEW_FLATS")); assert.ok(codes(c).includes("FEW_BIASES"));
  assert.equal(c.find((x) => x.code === "FEW_DARKS").severity, "warn");
});
test("体检：暗场温度/增益/曝光不匹配", () => {
  const lmeta = frameMeta({ EXPTIME: 300, "CCD-TEMP": 0, GAIN: 120, OFFSET: 30 });
  const hot = { meta: lmeta, dark: { group: G(300, 12), mode: "direct", ratio: 1 } };
  assert.equal(mk({ darks: many(D300, 20), plan: { lightGroups: [hot] } }).find((c) => c.code === "DARK_TEMP_MISMATCH").severity, "warn");
  const gain = { meta: lmeta, dark: { group: G(300, 0, 300), mode: "direct", ratio: 1, gainMismatch: true } };
  assert.equal(mk({ darks: many(D300, 20), plan: { lightGroups: [gain] } }).find((c) => c.code === "DARK_GAIN_MISMATCH").severity, "error");
  const near = { meta: lmeta, dark: { group: G(120, 0), mode: "nearest", ratio: 1 } };
  assert.ok(codes(mk({ darks: many(D300, 20), plan: { lightGroups: [near] } })).includes("DARK_EXPTIME_MISMATCH"));
  const sc = { meta: lmeta, dark: { group: G(600, 0), mode: "scaled", ratio: 0.5 } };
  assert.ok(codes(mk({ darks: many(D300, 20), plan: { lightGroups: [sc] } })).includes("DARK_EXPTIME_SCALED"));
});
test("体检：平场过曝 / 欠曝 / 滤镜不一致", () => {
  const f = (st) => mk({ flats: many(F, 20), biases: many(BI, 30), stats: { flat: st } });
  assert.ok(codes(f({ medianFrac: 0.93, satFrac: 0.2 })).includes("FLAT_OVEREXPOSED"));
  assert.ok(codes(f({ medianFrac: 0.8, satFrac: 0 })).includes("FLAT_BRIGHT"));
  assert.ok(codes(f({ medianFrac: 0.02, satFrac: 0 })).includes("FLAT_UNDEREXPOSED"));
  assert.ok(codes(f({ medianFrac: 0.1, satFrac: 0 })).includes("FLAT_DIM"));
  assert.ok(!codes(f({ medianFrac: 0.45, satFrac: 0 })).some((c) => /^FLAT_/.test(c)));
  assert.ok(codes(mk({ flats: many({ ...F, FILTER: "Ha" }, 20), stats: { flat: { medianFrac: 0.4, satFrac: 0 } } })).includes("FLAT_FILTER_MISMATCH"));
});
test("体检：偏置异常（offset 不同、电平高于亮场背景、曝光过长）", () => {
  assert.ok(codes(mk({ biases: many({ ...BI, OFFSET: 50 }, 30) })).includes("BIAS_OFFSET_MISMATCH"));
  assert.ok(codes(mk({ biases: many(BI, 30), stats: { bias: { median: 2000, noise: 2 }, lightBg: 1500 } })).includes("BIAS_ABOVE_LIGHT"));
  assert.ok(codes(mk({ biases: many({ ...BI, EXPTIME: 5 }, 30) })).includes("BIAS_LONG_EXPOSURE"));
});
test("体检：尺寸 / 合并 / 拜耳 / 行序不一致", () => {
  const c = mk({ darks: [...many(D300, 18), { ...D300, _w: 50, _h: 40 }], flats: [...many(F, 19), { ...F, BAYERPAT: "GRBG" }, { ...F, ROWORDER: "BOTTOM-UP" }], L: { ROWORDER: "TOP-DOWN" }, stats: { flat: { medianFrac: 0.4, satFrac: 0 } } });
  assert.ok(codes(c).includes("SIZE_MISMATCH"));
  assert.ok(codes(c).includes("BAYER_MISMATCH"));
  assert.ok(codes(c).includes("ROWORDER_MISMATCH"));
  assert.ok(codes(mk({ darks: many({ ...D300, XBINNING: 2 }, 20) })).includes("BINNING_MISMATCH"));
});

// ---------- WCS 传递 ----------
test("WCS：裁边 + 上下翻转后，同一天体的 CRPIX/CD/SIP 换算正确", () => {
  const h = { CTYPE1: "RA---TAN-SIP", CTYPE2: "DEC--TAN-SIP", CRVAL1: 100, CRVAL2: 10, CRPIX1: 1835.6, CRPIX2: 1768.7, CD1_1: 7e-5, CD1_2: 8.85e-4, CD2_1: -8.84e-4, CD2_2: 7.07e-5, A_ORDER: 2, B_ORDER: 2, A_1_1: -1.67e-7, A_0_2: -6.2e-8, B_0_2: 2.6e-7, B_1_1: 1.66e-7, AP_0_1: 4.6e-9, BP_0_0: 7.1e-5 };
  const { cards } = buildWCS(h, { box: { x0: 0, y0: 0, x1: 4144, y1: 2822 }, flip: false });
  // 与 Siril 对同一帧上下翻转后写出的值一致
  assert.ok(Math.abs(cards.CRPIX2 - 1054.3) < 1e-9);
  assert.equal(cards.CD1_2, -8.85e-4); assert.equal(cards.CD2_2, -7.07e-5); assert.equal(cards.CD1_1, 7e-5);
  assert.equal(cards.A_1_1, 1.67e-7); assert.equal(cards.A_0_2, -6.2e-8); assert.equal(cards.B_0_2, -2.6e-7); assert.equal(cards.B_1_1, 1.66e-7);
  assert.equal(cards.AP_0_1, -4.6e-9); assert.equal(cards.BP_0_0, -7.1e-5);
  const c2 = buildWCS(h, { box: { x0: 30, y0: 20, x1: 4100, y1: 2800 }, flip: false }).cards;
  assert.ok(Math.abs(c2.CRPIX1 - 1805.6) < 1e-9); assert.ok(Math.abs(c2.CRPIX2 - (2780 + 1 - 1748.7)) < 1e-9);
  assert.equal(buildWCS({ RA: 10, DEC: 20, XPIXSZ: 3.76, FOCALLEN: 400 }, { box: { x0: 0, y0: 0, x1: 10, y1: 10 }, flip: false }).report.source, "none");
});

// ---------- 合成数据端到端：校准数值正确、体检检出 ----------
function rng(seed) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }
function gauss(r) { return () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r()); }
const W = 240, H = 180;
// 真值：偏置 500、暗电流 0.1 ADU/s（每像素随机 0.5–1.5 倍）、平场 = 暗角（左右不对称，能看出行序错误）× 拜耳通道增益
const truth = (() => {
  const r = rng(7), bias = new Float32Array(W * H), dc = new Float32Array(W * H), flat = new Float32Array(W * H);
  const cg = [0.8, 1.0, 1.0, 0.6];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    bias[i] = 500 + 3 * (r() - 0.5);
    dc[i] = 0.1 * (0.5 + r());
    const dx = (x - W * 0.45) / W, dy = (y - H * 0.6) / H;
    flat[i] = (1 - 0.6 * (dx * dx + dy * dy)) * cg[(y & 1) * 2 + (x & 1)];
  }
  return { bias, dc, flat };
})();
const STARS = (() => { const r = rng(3), s = []; while (s.length < 70) s.push({ x: 15 + r() * (W - 30), y: 15 + r() * (H - 30), f: 2000 + 20000 * r() }); return s; })();
function frame(kind, { exp = kind === "bias" ? 0.001 : 300, seed = 1, dx = 0, dy = 0, temp = 0, gain = 120, flatLevel = 20000, flip = false, sky = 200, filter = "L" } = {}) {
  const r = gauss(rng(seed)), d = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    let sig = 0;
    if (kind === "light") {
      sig = sky;
      for (const s of STARS) { const ddx = x - s.x - dx, ddy = y - s.y - dy, rr = ddx * ddx + ddy * ddy; if (rr < 64) sig += s.f / (2 * Math.PI * 1.7 * 1.7) * Math.exp(-rr / (2 * 1.7 * 1.7)); }
      sig *= truth.flat[i];
    } else if (kind === "flat") sig = flatLevel * truth.flat[i];
    const dark = kind === "bias" ? 0 : truth.dc[i] * exp;
    let v = truth.bias[i] + dark + sig;
    v += r() * Math.sqrt(9 + Math.max(0, dark + sig));
    d[i] = Math.min(65535, Math.max(0, Math.round(v)));
  }
  let data = d;
  if (flip) { data = new Float32Array(W * H); for (let y = 0; y < H; y++) data.set(d.subarray((H - 1 - y) * W, (H - y) * W), y * W); }
  const hdr = { IMAGETYP: { light: "Light", dark: "Dark", flat: "Flat", bias: "Bias" }[kind], EXPTIME: exp, "CCD-TEMP": temp, GAIN: gain, OFFSET: 30, BAYERPAT: "RGGB", FILTER: kind === "light" || kind === "flat" ? filter : undefined, "DATE-OBS": new Date(Date.UTC(2025, 0, 1, 20, seed)).toISOString().slice(0, 19) };
  if (flip) hdr.ROWORDER = "BOTTOM-UP"; else hdr.ROWORDER = "TOP-DOWN";
  const u8 = core.writeFITS([data], W, H, hdr);
  // 内核 writeFITS 不写调用方给的 ROWORDER：在 END 前补一张卡片
  let end = -1;
  for (let i = 0; i < 2880 * 4; i += 80) if (String.fromCharCode(...u8.subarray(i, i + 3)) === "END" && u8[i + 3] === 32) { end = i; break; }
  const cardRow = ("ROWORDER= '" + hdr.ROWORDER + "'").padEnd(80) + "END".padEnd(80);
  for (let k = 0; k < 160; k++) u8[end + k] = cardRow.charCodeAt(k);
  return { name: `${kind}_${seed}.fit`, buf: u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) };
}
const load = async (it, a, b) => (a === undefined ? it.buf : it.buf.slice(a, Math.min(b, it.buf.byteLength)));
async function run(groups, extra = {}) {
  const frames = [];
  const r = await core.runPipeline(groups, load, { threads: 1, previewRaw: false, denoise: 0, exportFrames: "calibrated", exportCosmetic: false, onFrame: (f) => frames.push(f), ...extra }, () => {}, () => {});
  return { r, frames };
}
const lightsOf = (n, o = {}) => Array.from({ length: n }, (_, k) => frame("light", { seed: 100 + k, dx: (k % 3) * 1.3, dy: (k % 2) * 0.7, ...o }));
// 校准后背景应 ≈ 天空真值（sky，平场已除）；按拜耳四个位置看（各自归一化后通道增益被除掉，比较通道内相对值）
function bgError(f) {
  const d = f.planes[0], vals = [];
  for (let y = 10; y < H - 10; y++) for (let x = 10; x < W - 10; x++) {
    let near = false; for (const s of STARS) if (Math.abs(x - s.x) < 8 && Math.abs(y - s.y) < 8) { near = true; break; }
    if (!near) vals.push(d[y * W + x]);
  }
  vals.sort((a, b) => a - b);
  return vals[vals.length >> 1];
}
// 背景"平"：左右两半的背景中位数之比（平场校正正确时 ≈ 1，行序/平场错时偏离）
function flatness(f) {
  const d = f.planes[0], L = [], R = [], T = [], B = [];
  for (let y = 10; y < H - 10; y += 2) for (let x = 10; x < W - 10; x += 2) {
    let near = false; for (const s of STARS) if (Math.abs(x - s.x) < 8 && Math.abs(y - s.y) < 8) { near = true; break; }
    if (near) continue;
    (x < W / 2 ? L : R).push(d[y * W + x]); (y < H / 2 ? T : B).push(d[y * W + x]);
  }
  const med = (a) => { a.sort((p, q) => p - q); return a[a.length >> 1]; };
  return Math.max(Math.abs(med(L) / med(R) - 1), Math.abs(med(T) / med(B) - 1));
}

test("合成：同曝光暗场 + 偏置 + 平场，校准后背景平、无体检告警", { timeout: 120000 }, async () => {
  const groups = { lights: lightsOf(5), darks: Array.from({ length: 12 }, (_, k) => frame("dark", { seed: 200 + k })), flats: Array.from({ length: 12 }, (_, k) => frame("flat", { seed: 300 + k })), biases: Array.from({ length: 16 }, (_, k) => frame("bias", { seed: 400 + k })) };
  const { r, frames } = await run(groups);
  const cal = r.report.calibration;
  assert.equal(cal.plan[0].dark.mode, "direct");
  assert.deepEqual(cal.checks.filter((c) => c.severity !== "info"), []);
  assert.equal(frames.length, 5);
  assert.ok(flatness(frames[0]) < 0.02, `背景不平 ${flatness(frames[0])}`);
  assert.ok(frames[0].time?.mid, "逐帧时间");
});
test("合成：暗场 600s、亮场 300s + 偏置 → 按曝光换算，背景与同曝光暗场结果一致", { timeout: 120000 }, async () => {
  const base = { lights: lightsOf(4), flats: Array.from({ length: 10 }, (_, k) => frame("flat", { seed: 300 + k })), biases: Array.from({ length: 16 }, (_, k) => frame("bias", { seed: 400 + k })) };
  const a = await run({ ...base, darks: Array.from({ length: 12 }, (_, k) => frame("dark", { seed: 200 + k, exp: 600 })) });
  const b = await run({ ...base, darks: Array.from({ length: 12 }, (_, k) => frame("dark", { seed: 200 + k, exp: 300 })) });
  assert.equal(a.r.report.calibration.plan[0].dark.mode, "scaled");
  assert.equal(a.r.report.calibration.plan[0].dark.ratio, 0.5);
  assert.ok(a.r.report.calibration.checks.some((c) => c.code === "DARK_EXPTIME_SCALED"));
  const ea = bgError(a.frames[0]), eb = bgError(b.frames[0]);
  assert.ok(Math.abs(ea - eb) < 1.0, `换算暗场背景 ${ea} vs 同曝光 ${eb}`);
  // 没有偏置时不能换算：提示曝光不匹配
  const c = await run({ ...base, biases: [], darks: Array.from({ length: 12 }, (_, k) => frame("dark", { seed: 200 + k, exp: 600 })) });
  assert.ok(c.r.report.calibration.checks.some((x) => x.code === "DARK_EXPTIME_MISMATCH"));
});
test("合成：混合曝光暗场（300s + 30s 平场暗场）→ 亮场用 300s，平场用 30s", { timeout: 120000 }, async () => {
  const groups = { lights: lightsOf(4), darks: [...Array.from({ length: 10 }, (_, k) => frame("dark", { seed: 200 + k })), ...Array.from({ length: 10 }, (_, k) => frame("dark", { seed: 500 + k, exp: 30 }))], flats: Array.from({ length: 10 }, (_, k) => frame("flat", { seed: 300 + k, exp: 30 })), biases: [] };
  const { r, frames } = await run(groups);
  const m = r.report.calibration.masters;
  assert.equal(r.report.calibration.plan[0].dark.exp, 300);
  assert.ok(m.darks.some((d) => d.role === "flat-dark" && d.exp === 30));
  assert.equal(m.flat.base, "flat-dark");
  assert.ok(flatness(frames[0]) < 0.02);
});
test("合成：平场过曝、暗场温度差 10°C、增益不同、平场行序相反 → 全部检出，且行序已自动翻转", { timeout: 120000 }, async () => {
  const lights = lightsOf(4);
  const over = await run({ lights, darks: Array.from({ length: 10 }, (_, k) => frame("dark", { seed: 200 + k, temp: 10 })), flats: Array.from({ length: 10 }, (_, k) => frame("flat", { seed: 300 + k, flatLevel: 90000 })), biases: Array.from({ length: 10 }, (_, k) => frame("bias", { seed: 400 + k })) });
  const oc = codes(over.r.report.calibration.checks);
  assert.ok(oc.includes("FLAT_OVEREXPOSED"), oc.join());
  assert.ok(oc.includes("DARK_TEMP_MISMATCH"), oc.join());
  const g = await run({ lights, darks: Array.from({ length: 10 }, (_, k) => frame("dark", { seed: 200 + k, gain: 200 })), flats: [], biases: [] });
  assert.ok(codes(g.r.report.calibration.checks).includes("DARK_GAIN_MISMATCH"));
  const fl = await run({ lights, darks: Array.from({ length: 10 }, (_, k) => frame("dark", { seed: 200 + k })), biases: Array.from({ length: 10 }, (_, k) => frame("bias", { seed: 400 + k })), flats: Array.from({ length: 10 }, (_, k) => frame("flat", { seed: 300 + k, flip: true })) });
  assert.ok(codes(fl.r.report.calibration.checks).includes("ROWORDER_MISMATCH"));
  assert.ok(flatness(fl.frames[0]) < 0.02, `翻转后的平场没有对齐：${flatness(fl.frames[0])}`);
  const under = await run({ lights, darks: [], biases: Array.from({ length: 10 }, (_, k) => frame("bias", { seed: 400 + k })), flats: Array.from({ length: 10 }, (_, k) => frame("flat", { seed: 300 + k, flatLevel: 1500 })) });
  assert.ok(codes(under.r.report.calibration.checks).includes("FLAT_UNDEREXPOSED"));
  const fm = await run({ lights, darks: [], biases: [], flats: Array.from({ length: 10 }, (_, k) => frame("flat", { seed: 300 + k, filter: "Ha" })) });
  assert.ok(codes(fm.r.report.calibration.checks).includes("FLAT_FILTER_MISMATCH"));
});
test("合成：分段叠加带中点时间；逐帧配准帧尺寸与叠加一致", { timeout: 120000 }, async () => {
  const segs = [], frames = [];
  const r = await core.runPipeline({ lights: lightsOf(6), darks: [], flats: [], biases: [] }, load, { threads: 1, previewRaw: false, denoise: 0, segments: { frames: 3 }, onSegment: (s) => segs.push(s), exportFrames: "registered", onFrame: (f) => frames.push(f) }, () => {}, () => {});
  assert.equal(segs.length, 2);
  assert.ok(segs.every((s) => s.mid && s.n === 3 && s.w === r.w && s.h === r.h));
  assert.equal(r.report.segments.length, 2);
  assert.equal(frames.length, 6);
  assert.ok(frames.every((f) => f.w === r.w && f.h === r.h && f.planes.length === 3 && f.T && f.time.mid));
  assert.ok(r.linear.meta.header["DATE-AVG"] && r.linear.meta.header.TIMESYS === "UTC");
});
